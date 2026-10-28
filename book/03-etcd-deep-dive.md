# Chapter 03 — etcd Deep Dive

> **Objective:** etcd is the only stateful, quorum-bound, non-recreatable component in a
> Kubernetes cluster. Every other part can be rebuilt from an image and a Git repo. This chapter
> goes down to Raft, the storage engine, the disk, and the restore procedure — because when etcd
> is sick the cluster is sick, and when etcd is lost the cluster is **gone**.

---

## 3.1 What etcd actually is

A **strongly consistent, distributed, revisioned key-value store** that uses the **Raft**
consensus algorithm for replication and **MVCC over a B+tree (bbolt)** for storage.

```mermaid
flowchart TB
    subgraph M["One etcd member"]
        GRPC["gRPC API (v3)<br/>KV · Watch · Lease · Maintenance"]
        RAFT["Raft module<br/>term · log · leader election"]
        WAL["WAL — write-ahead log<br/>append-only, fsync'd, 64 MB segments"]
        SNAP["Raft snapshots<br/>(log truncation)"]
        MVCC["MVCC layer<br/>revision → key index (in-memory B-tree)"]
        BOLT[("bbolt<br/>B+tree on disk<br/>db file")]
        GRPC --> RAFT
        RAFT --> WAL
        RAFT --> SNAP
        RAFT --> MVCC --> BOLT
    end
    PEER1["peer 2"] <-->|"Raft RPC over mTLS :2380"| RAFT
    PEER2["peer 3"] <-->|"Raft RPC over mTLS :2380"| RAFT
    API["kube-apiserver"] -->|"mTLS :2379"| GRPC
```

Two storage structures, two very different jobs:

| | **WAL** | **db (bbolt)** |
|---|---|---|
| Purpose | Durability of *proposals* before apply | The materialised state |
| Shape | Sequential append-only | Random-access B+tree |
| Written | On every write, **fsync before ack** | Batched commits |
| Hot metric | `etcd_disk_wal_fsync_duration_seconds` | `etcd_disk_backend_commit_duration_seconds` |
| If slow | Writes stall, leader elections flap | Reads/compaction slow, latency spikes |

> **The single most important sentence about etcd performance:**
> every write costs at least **one `fsync` to the WAL on a quorum of members** plus **one
> network round trip** to those members. Your write latency floor is
> `max(disk fsync p99, peer RTT)`. No amount of CPU fixes a slow disk.

---

## 3.2 Raft in the detail you need

### Roles and terms

- **Follower** — default. Applies the leader's log.
- **Candidate** — a follower whose election timer expired; requests votes.
- **Leader** — the only member that accepts writes; replicates to followers, heartbeats them.

A **term** is a monotonically increasing election epoch. Every message carries a term; a member
seeing a higher term immediately steps down. Term churn is therefore a precise instability signal
(`etcd_server_leader_changes_seen_total`).

### A write, step by step

```mermaid
sequenceDiagram
    participant A as kube-apiserver
    participant L as Leader
    participant F1 as Follower 1
    participant F2 as Follower 2
    A->>L: Txn(put /registry/pods/ns/name)
    L->>L: Append entry to local Raft log
    par Replicate
        L->>F1: AppendEntries(term, entry, prevLogIndex)
        L->>F2: AppendEntries(...)
    end
    F1->>F1: Append to WAL + fsync
    F2->>F2: Append to WAL + fsync
    F1-->>L: ack
    F2-->>L: ack
    Note over L: QUORUM REACHED (2 of 3, incl. self)
    L->>L: Commit index advances → apply to MVCC/bbolt
    L-->>A: OK, revision N
    L->>F1: Next heartbeat carries commitIndex → followers apply
```

Note the leader can commit with acks from a **majority including itself** — a follower can lag
and the cluster stays fast. That is also why a *silently lagging* follower is dangerous: it
contributes nothing, and if a second member dies you lose quorum despite "3 members running".
Watch `etcd_network_peer_round_trip_time_seconds` and raft index lag per member.

### Reads

- **Linearizable (default for Kubernetes):** the serving member issues a **ReadIndex** —
  it asks the leader for the current commit index and waits until its own state machine has
  applied at least that far. Cost: one round trip to the leader, no disk write. This is why
  reads are much cheaper than writes but still not free, and why a partitioned member correctly
  *refuses* to serve rather than returning stale data.
- **Serializable:** served from local state, may be stale, no round trip.
  `kubectl get --raw` and informers with `resourceVersion=0` exploit the API server's watch
  cache for the same reason (Ch. 01 §1.4).

### Quorum arithmetic — memorise this table

| Members | Quorum | Failures tolerated | Notes |
|---:|---:|---:|---|
| 1 | 1 | 0 | Dev only. Any loss = total loss |
| 2 | 2 | **0** | **Strictly worse than 1** — two ways to lose quorum |
| **3** | 2 | **1** | The enterprise default |
| 4 | 3 | 1 | No benefit over 3, higher write cost |
| **5** | 3 | **2** | For clusters that must survive an AZ *plus* a node |
| 7 | 4 | 3 | Rare; write latency and replication cost grow |

**Rules:**
- Always **odd**. Even counts add cost and no fault tolerance.
- More members = **slower writes** (bigger quorum, more fsyncs) but more read capacity.
- Never place two voting members in the same failure domain (Ch. 01 §1.7). A 3-member cluster
  split 2/1 across two AZs dies when the 2-member AZ dies.
- **Stretching etcd across regions is an anti-pattern.** Every write pays the inter-region RTT.
  At 60 ms RTT your cluster's write latency floor is 60 ms and the API server will feel broken.
  Use one cluster per region (Ch. 01 cells) instead.

### Learner members (etcd ≥ 3.4)

A **learner** receives the full Raft log but **does not vote** and is not counted for quorum.

```bash
etcdctl member add etcd-4 --learner --peer-urls=https://10.0.4.4:2380
# ... let it catch up (watch its raft index converge) ...
etcdctl member promote <member-id>
```

**Pattern:** always add a new member as a learner first. Adding a voting member immediately
raises the quorum requirement *before* the new member has data — if it then fails to catch up,
you have degraded a healthy cluster. Learners also make a safe "warm spare" and a safe way to
replace a dead member.

---

## 3.3 MVCC, revisions, and why Kubernetes feels the way it does

etcd never overwrites. Every mutation creates a new **revision** — a cluster-wide, monotonically
increasing 64-bit counter.

```
revision 1001: /registry/pods/prod/web-1  → {...v1...}
revision 1002: /registry/pods/prod/web-1  → {...v2...}
revision 1003: /registry/pods/prod/web-1  → TOMBSTONE (deleted)
```

| etcd concept | Kubernetes surface |
|---|---|
| global `revision` | `metadata.resourceVersion` on list responses |
| `mod_revision` of a key | `metadata.resourceVersion` of an object |
| `Txn(compare mod_revision, then put)` | **Optimistic concurrency** → HTTP 409 Conflict |
| watch from revision N | informer resync / `kubectl get -w` |
| `ErrCompacted` on an old revision | **`"too old resource version"`** → informer re-lists |
| lease | Event TTL, Lease objects for node heartbeats |

Three practical consequences:

1. **409 Conflict is normal.** It means someone else wrote first. Every controller must
   re-read and retry (`RetryOnConflict`), never blindly overwrite.
2. **`resourceVersion` is opaque and global.** Never compare versions across objects, never do
   arithmetic on it, never persist it as business state.
3. **"too old resource version" is a compaction symptom.** If it happens constantly, either your
   watchers are too slow or compaction is too aggressive.

### Leases and node heartbeats — the scaling story

Originally every kubelet updated its full `Node.status` every 10 s. On 5,000 nodes that is a
flood of large writes into etcd. Kubernetes moved heartbeats to tiny **Lease** objects in
`kube-node-lease` (default renew every 10 s), with the full Node status written only every
`node-status-update-frequency` (default 5 min) or on change. This one change is what made
5,000-node clusters viable. If you ever see etcd write volume dominated by `/registry/leases/`,
that is working as intended — but it is also why Lease churn and etcd health are coupled.

---

## 3.4 Compaction — reclaiming revision history

Without compaction the revision history grows forever. **Compaction** discards superseded
revisions below a watermark; keys still present keep their latest value.

```mermaid
flowchart LR
    A["rev 1..1000<br/>full history"] -->|"compact(rev=900)"| B["rev 1..899 discarded<br/>rev 900..1000 retained"]
    B -->|"space is marked free<br/>INSIDE the db file"| C["db file size unchanged!"]
    C -->|"defrag"| D["db file shrinks on disk"]
```

**Who compacts your cluster?** In Kubernetes, the **kube-apiserver** does, every
`--etcd-compaction-interval` (**default 5 m**). So in a kubeadm cluster compaction is already
happening — you do not normally need etcd's own auto-compaction as well. Configure etcd-side
compaction when etcd serves non-Kubernetes clients, or as a belt-and-braces guard:

```bash
# Revision mode: keep the last 1000 revisions
--auto-compaction-mode=revision --auto-compaction-retention=1000
# Periodic mode: keep one hour of history
--auto-compaction-mode=periodic --auto-compaction-retention=1h
```

**Trade-off:** retention is the window in which a lagging watcher can reconnect without a full
re-list. Compact too aggressively and you cause `ErrCompacted` storms, where every informer in a
5,000-node cluster re-lists simultaneously — a self-inflicted thundering herd that can take the
API server down. One hour (or ~1000 revisions on a quiet cluster) is a sane floor.

---

## 3.5 Defragmentation — reclaiming disk

Compaction frees pages *inside* the bbolt file; it never shrinks the file. Only **defrag**
rebuilds the file and returns space to the filesystem.

```bash
# The gap that tells you defrag is needed:
etcdctl endpoint status -w table   # DB SIZE vs DB SIZE IN USE
# Or from metrics:
#   etcd_mvcc_db_total_size_in_bytes         (file size)
#   etcd_mvcc_db_total_size_in_use_in_bytes  (live data)
```

> **Defrag blocks the member.** The member stops serving for the duration (seconds to minutes,
> proportional to db size). Never defrag all members at once — you will take the cluster down.

```bash
# Safe procedure: ONE MEMBER AT A TIME, followers first, leader last.
for ep in https://10.0.1.1:2379 https://10.0.2.1:2379 https://10.0.3.1:2379; do
  echo "== defrag $ep"
  etcdctl --endpoints="$ep" defrag --command-timeout=120s
  sleep 30                      # let it rejoin and catch up
  etcdctl --endpoints="$ep" endpoint health
done
```

**When to defrag:** when `db_total_size - db_total_size_in_use` exceeds ~30–40% of the quota, or
after any bulk deletion (removing a CRD with 100k objects, purging Events). Automate it as a
monthly maintenance window job with a health gate between members — not a cron that fires blind.

---

## 3.6 The quota, the NOSPACE alarm, and the read-only trap

```
--quota-backend-bytes
  default:            2 GiB  (2147483648)
  recommended max:    8 GiB  (8589934592)
  hard upper bound:   ~8 GiB — beyond this, latency and recovery times degrade badly
```

When the db exceeds the quota, etcd raises a **NOSPACE alarm** and **rejects all writes
cluster-wide**. The cluster becomes read-only. Symptoms in Kubernetes: `kubectl get` works
perfectly, every `kubectl apply` fails with `etcdserver: mvcc: database space exceeded`, nothing
schedules, nothing rolls out. Panic ensues because the cluster "looks fine".

**Recovery:**

```bash
# 1. Confirm
etcdctl alarm list                                   # NOSPACE

# 2. Force compaction to the current revision
rev=$(etcdctl endpoint status --write-out=json | grep -o '"revision":[0-9]*' | head -1 | cut -d: -f2)
etcdctl compact "$rev" --physical

# 3. Defrag each member, one at a time (see §3.5)
etcdctl --endpoints=$EP defrag

# 4. Disarm — the alarm does NOT clear itself
etcdctl alarm disarm

# 5. Verify writes work again
kubectl create configmap canary --from-literal=ok=1 -n default && \
  kubectl delete configmap canary -n default
```

**Prevent it:** raise the quota to 8 GiB at install time (Ch. 02 config), alert at **60% and
80%** of quota, and keep Events out of the main store (§3.8).

### The other alarm: CORRUPT

Run etcd with `--experimental-initial-corrupt-check=true` (hash check at startup) and
`--experimental-corrupt-check-time=1h` (periodic cluster-wide hash comparison). A CORRUPT alarm
means a member's data diverged — usually bad hardware or a bad disk. **Do not restart it hoping
it heals.** Remove the member, wipe its data dir, re-add it as a learner, let it resync.

---

## 3.7 Hardware, tuning, and the numbers

### Disk — the thing that actually decides your cluster's health

| Requirement | Value |
|---|---|
| Type | **Local NVMe SSD.** Not network storage, not spinning disk |
| Dedicated | etcd gets its **own device/partition** for `/var/lib/etcd` |
| Sequential IOPS | ≥ 500 sustained writes; NVMe gives orders of magnitude more |
| fsync p99 | **< 10 ms** — this is the number that matters |
| Filesystem | ext4 or xfs, `noatime` |

```bash
# Measure before you trust it (fio simulates etcd's WAL pattern):
fio --name=etcd-wal --filename=/var/lib/etcd/test --rw=write --ioengine=sync \
    --fdatasync=1 --bs=2300 --size=22m --runtime=60 --time_based
# Look at: fsync/fdatasync latency 99.00th percentile -> must be < 10ms
rm -f /var/lib/etcd/test
```

```bash
# Give etcd I/O priority over everything else on the box:
sudo ionice -c2 -n0 -p $(pgrep -x etcd)
```

**Why network storage fails:** EBS/SAN/NFS add tail latency that is invisible at p50 and brutal
at p99. One 2-second fsync stall causes a missed heartbeat, a missed heartbeat causes an
election, an election causes a write pause, and the API server reports 5xx. The classic
"cluster randomly hiccups every few hours" incident is almost always etcd on shared storage.
If you *must* use cloud block storage, use the highest-IOPS provisioned tier and verify the
fio p99 above.

### Network tuning

```
--heartbeat-interval=100      # ms. Should be ≈ the RTT between members
--election-timeout=1000       # ms. Rule: 10 × heartbeat. Max sane: 50000
```

For members within one DC (RTT < 1 ms) the defaults are right. For higher-RTT links raise both,
keeping the 10× ratio: too low → spurious elections; too high → slow failover (you *wait*
`election-timeout` before a new leader exists, and that is downtime for writes).

### Resource tuning

```
--snapshot-count=100000       # Raft entries between snapshots (default 100000 since 3.4)
--max-request-bytes=1572864   # 1.5 MiB. Matches the apiserver's object size ceiling
--max-txn-ops=128
--metrics=extensive           # per-gRPC-method histograms; worth the small cost
```

**Memory:** budget roughly **3× the db size** in RAM (the MVCC key index is in memory, plus page
cache). An 8 GB db wants a 24–32 GB member. **CPU:** 2–4 dedicated cores; etcd is latency-
sensitive and should not share cores with a busy kubelet. On stacked control planes, give etcd
guaranteed CPU via `systemReserved` (Ch. 02) so a runaway pod cannot preempt it.

---

## 3.8 Sizing, and keeping etcd small

What lives in etcd, roughly, per object type:

| Object | Typical size | Churn |
|---|---|---|
| Pod | 4–12 KB | High (create/delete) |
| **Event** | ~1 KB | **Extreme** — and mostly worthless after an hour |
| Secret / ConfigMap | up to 1 MiB | Low, but large |
| Node | 8–20 KB | Medium (status updates) |
| Lease | ~200 B | Very high frequency, tiny |
| CRD instances | varies | **The usual cause of surprise growth** |

**Pattern 1 — split Events into a second etcd cluster.** Events are high-churn, low-value, and
they dominate write volume on a busy cluster.

```yaml
apiServer:
  extraArgs:
    - name: etcd-servers-overrides
      value: "/events#https://etcd-events-0:2379,https://etcd-events-1:2379,https://etcd-events-2:2379"
```

Now Event churn cannot consume your main cluster's quota or compaction budget, and losing the
events cluster is a cosmetic incident rather than a cluster-down one.

**Pattern 2 — cap Event retention:** `--event-ttl=1h` on the API server (default 1 h; some
distros raise it — check yours).

**Pattern 3 — audit what is actually in there.**

```bash
# Count keys by top-level resource — run against a SNAPSHOT, not production
etcdctl get /registry --prefix --keys-only | \
  awk -F/ '{print $3}' | sort | uniq -c | sort -rn | head -30

# Find the biggest single keys
etcdctl get /registry --prefix -w json | \
  jq -r '.kvs[] | "\(.value|length)\t\(.key|@base64d)"' | sort -rn | head -20
```

The answer is nearly always one of: Events, a chatty operator's CRs, Helm release Secrets, or a
controller writing status every second. Fix the writer, not etcd.

**Pattern 4 — never put large blobs in ConfigMaps/Secrets.** The 1 MiB object limit is a
*limit*, not a target. 1,000 pods each mounting a 900 KB ConfigMap is ~900 MB of etcd plus a
watch per pod.

---

## 3.9 Monitoring etcd — the twelve metrics that matter

| Metric | Healthy | Meaning / action if breached |
|---|---|---|
| `etcd_server_has_leader` | `1` | `0` = **cluster is down for writes**. Page immediately |
| `etcd_server_leader_changes_seen_total` | flat | Rising = instability → check disk and peer RTT |
| `etcd_disk_wal_fsync_duration_seconds` p99 | **< 10 ms** | The #1 health signal. Slow = bad disk |
| `etcd_disk_backend_commit_duration_seconds` p99 | **< 25 ms** | Slow = disk or db too large |
| `etcd_network_peer_round_trip_time_seconds` p99 | < 50 ms (ideally < 10) | Slow = network or cross-AZ placement |
| `etcd_server_proposals_failed_total` | 0 | Rising = quorum trouble or overload |
| `etcd_server_proposals_pending` | ~0 | Backlog = etcd cannot keep up with writes |
| `etcd_mvcc_db_total_size_in_bytes` | < 60% quota | Alert at 60%, page at 80% |
| `etcd_mvcc_db_total_size_in_use_in_bytes` | ≈ total | Big gap → defrag needed |
| `etcd_server_slow_apply_total` | flat | Rising = apply loop struggling |
| `etcd_server_slow_read_indexes_total` | flat | Rising = leader round trips are slow |
| `grpc_server_handled_total{grpc_code!="OK"}` | ~0 | Error-rate surface |

```yaml
# PrometheusRule — the four that should wake someone up
groups:
- name: etcd-critical
  rules:
  - alert: EtcdNoLeader
    expr: etcd_server_has_leader == 0
    for: 1m
    labels: { severity: critical }
    annotations:
      summary: "etcd member {{ $labels.instance }} has no leader — cluster cannot accept writes"
  - alert: EtcdHighFsyncLatency
    expr: histogram_quantile(0.99, rate(etcd_disk_wal_fsync_duration_seconds_bucket[5m])) > 0.01
    for: 10m
    labels: { severity: critical }
    annotations:
      summary: "etcd WAL fsync p99 > 10ms — disk is too slow, expect leader elections"
  - alert: EtcdDatabaseQuotaNearlyFull
    expr: (etcd_mvcc_db_total_size_in_bytes / etcd_server_quota_backend_bytes) > 0.80
    for: 10m
    labels: { severity: critical }
    annotations:
      summary: "etcd db at >80% of quota — NOSPACE will make the cluster read-only"
  - alert: EtcdFrequentLeaderElections
    expr: increase(etcd_server_leader_changes_seen_total[30m]) > 3
    labels: { severity: warning }
```

> **Best practice:** etcd exposes these on `--listen-metrics-urls`. Scrape it with a
> ServiceMonitor that presents the etcd **client certificates** — without them the endpoint is
> unreachable and the metrics are silently absent. "We had no etcd dashboards during the
> incident" is an avoidable and very common gap: verify the targets are actually UP, not just
> that the ServiceMonitor exists.

---

## 3.10 Backup — the procedure you will be judged on

```bash
#!/usr/bin/env bash
set -euo pipefail
# Snapshot is a consistent point-in-time copy. It is NOT a file copy of /var/lib/etcd.
TS=$(date +%Y%m%d_%H%M%S)
DEST=/backups/etcd/${TS}
mkdir -p "$DEST"

ETCDCTL_API=3 etcdctl \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  snapshot save "${DEST}/etcd_snapshot.db"

# Integrity check — a snapshot you cannot verify is not a backup
etcdutl snapshot status "${DEST}/etcd_snapshot.db" -w table

# The PKI is equally irreplaceable: without it the snapshot is useless
tar czf "${DEST}/k8s_pki.tar.gz" -C /etc/kubernetes pki

# Encrypt before it leaves the host; ship off-cluster and off-site
age -r "$BACKUP_AGE_PUBKEY" -o "${DEST}.tar.gz.age" <(tar c -C "$DEST" .)
aws s3 cp "${DEST}.tar.gz.age" "s3://corp-k8s-backups/prod-cell-01/" --storage-class STANDARD_IA
```

> **The detail most teams miss:** back up the **PKI alongside the snapshot**. A snapshot
> restored against a different CA is useless — every kubeconfig, every kubelet cert and every
> ServiceAccount token fails to validate. Snapshot and `pki/` are a single atomic artefact.

**Backup rules:**

| Rule | Why |
|---|---|
| Snapshot **and** PKI together | Restoring data without the CA means every client cert is invalid |
| **Never** `cp -r /var/lib/etcd` | A live bbolt file copy can be torn and unrestorable |
| Store **off-cluster and off-site** | A backup on the node that died is not a backup |
| **Encrypt at rest** | etcd data is plaintext: every Secret in the cluster is in that file |
| Keep ≥ 7 daily + 4 weekly | Corruption is often discovered days later |
| **Test restores monthly** | An untested backup has a ~50% chance of being useless |
| Record `RPO` | Hourly snapshots = up to 1 h of lost cluster state |

> **Security reality check:** an etcd snapshot contains every Secret, token, and TLS key in the
> cluster, in plaintext unless encryption-at-rest (Ch. 10) is on. Treat the backup bucket with
> the same controls as the cluster's root CA.

---

## 3.11 Restore — the procedure you will perform under pressure

### Scenario A — one member lost, quorum intact (the easy case)

**Do not restore from snapshot.** Replace the member; Raft will resync it.

```bash
etcdctl member list                          # find the dead member's ID
etcdctl member remove <member-id>
# On the replacement host: wipe the data dir completely
rm -rf /var/lib/etcd/*
etcdctl member add etcd-2 --learner --peer-urls=https://10.0.2.5:2380
# Start etcd with --initial-cluster-state=existing and the full peer list
etcdctl member promote <new-member-id>       # once caught up
```

### Scenario B — quorum lost (2 of 3 gone) — full restore

```mermaid
flowchart TB
    S0["0. STOP THE WORLD<br/>stop kube-apiserver on ALL control-plane nodes<br/>(move /etc/kubernetes/manifests/kube-apiserver.yaml aside)"]
    S1["1. Pick ONE snapshot — the same file for every member"]
    S2["2. On each member: etcdutl snapshot restore<br/>with that member's name/peer URL and the FULL --initial-cluster"]
    S3["3. Replace /var/lib/etcd with the restored dir on each member"]
    S4["4. Start all etcd members simultaneously"]
    S5["5. Verify quorum + leader before anything else"]
    S6["6. Restore kube-apiserver static pods"]
    S7["7. Reconcile: controllers will converge the cluster to the snapshot's state"]
    S0-->S1-->S2-->S3-->S4-->S5-->S6-->S7
```

```bash
# Run on EVERY member, changing only --name and --initial-advertise-peer-urls.
# --initial-cluster must be identical and list ALL members.
etcdutl snapshot restore /backups/etcd_snapshot.db \
  --name etcd-1 \
  --initial-cluster "etcd-1=https://10.0.1.1:2380,etcd-2=https://10.0.2.1:2380,etcd-3=https://10.0.3.1:2380" \
  --initial-cluster-token prod-cell-01-restored-20261028 \
  --initial-advertise-peer-urls https://10.0.1.1:2380 \
  --data-dir /var/lib/etcd-restored

systemctl stop kubelet
mv /var/lib/etcd /var/lib/etcd.broken.$(date +%s)
mv /var/lib/etcd-restored /var/lib/etcd
systemctl start kubelet          # static-pod etcd comes back with restored data
```

**The five details that ruin restores:**

1. **Use a new `--initial-cluster-token`.** A restored cluster must have a new cluster ID, or
   surviving stragglers from the old cluster can rejoin and corrupt it.
2. **`etcdutl`, not `etcdctl`.** `etcdctl snapshot restore` is deprecated and removed in newer
   releases; restore is an offline, local operation and lives in `etcdutl`.
3. **All members restore from the *same* snapshot file.** Mixing snapshots creates divergent
   state and a CORRUPT alarm.
4. **Stop every API server first.** An API server writing into a half-restored cluster
   reintroduces the inconsistency you are trying to remove.
5. **Expect to lose everything written after the snapshot.** Pods created since then still exist
   on nodes but are unknown to the control plane — they become orphans the kubelet will
   eventually be told to delete. Plan a post-restore reconciliation (re-sync GitOps, verify
   workloads) as part of the runbook.

### Scenario C — total loss, single-member last resort

```bash
# Only when you have exactly one surviving member and no usable snapshot.
etcd --force-new-cluster --data-dir /var/lib/etcd
# This discards all other members and forms a 1-member cluster from local data.
# Then re-add members one at a time, as learners.
```

### Post-restore checklist

```bash
etcdctl endpoint status --cluster -w table    # one leader, matching revisions
etcdctl endpoint health --cluster
etcdctl alarm list                             # must be empty
kubectl get --raw='/readyz?verbose'
kubectl get nodes                              # all Ready?
kubectl get pods -A | grep -v Running          # orphans / stuck terminating
# Force GitOps to reconcile the gap between snapshot time and now:
argocd app sync --all   # or: kubectl annotate app ... argocd.argoproj.io/refresh=hard
```

> **Best practice:** script Scenario B, and run it **quarterly against a disposable cluster**.
> The drill is the deliverable, not the script — an unrehearsed restore procedure is a wish.
> Time every run; that measured time is the RTO you are allowed to promise.

---

## 3.12 Stacked vs external etcd

```mermaid
flowchart LR
    subgraph ST["STACKED (kubeadm default)"]
        N1["node 1: apiserver + etcd"]
        N2["node 2: apiserver + etcd"]
        N3["node 3: apiserver + etcd"]
    end
    subgraph EX["EXTERNAL"]
        A1["apiserver 1"] & A2["apiserver 2"] & A3["apiserver 3"]
        E1["etcd 1"] & E2["etcd 2"] & E3["etcd 3"]
        A1 --- E1
    end
```

| | Stacked | External |
|---|---|---|
| Nodes needed | 3 | 6 |
| Failure coupling | Losing a node loses an apiserver **and** an etcd member | Independent |
| Resource contention | apiserver CPU/memory spikes can starve etcd | None |
| Operational complexity | Low — kubeadm manages it | Higher — separate lifecycle, separate PKI, separate upgrades |
| Recommended for | Most clusters, including large ones | Very large clusters, regulated environments, or when etcd is shared |

**Default to stacked**, with these mitigations: dedicated NVMe for `/var/lib/etcd`, generous
`systemReserved`, and etcd not sharing cores with a busy kubelet. Move to external when etcd
metrics show contention with the API server, or when compliance demands separate administration.

---

## 3.13 etcd failure modes — a diagnostic table

| Symptom | Likely cause | First action |
|---|---|---|
| `etcdserver: request timed out` | Slow disk; leader election in flight | Check `wal_fsync` p99 and `has_leader` |
| `mvcc: database space exceeded` | NOSPACE alarm | §3.6: compact → defrag → `alarm disarm` |
| `etcdserver: too many requests` | Overload, or a hot controller | Find the writer via audit log / `grpc_server_handled_total` |
| `too old resource version` storms | Over-aggressive compaction, slow watchers | Raise retention; find the lagging informer |
| Leader flapping every few minutes | Disk latency spikes or peer RTT > election timeout | Move to NVMe; verify member placement |
| kubectl reads fine, writes fail | NOSPACE, or quorum lost | `etcdctl alarm list`; `endpoint status --cluster` |
| One member permanently behind | Bad disk, saturated NIC, or a stop-the-world defrag | Remove, wipe, re-add as learner |
| `CORRUPT` alarm | Divergent data, usually hardware | Remove member, wipe, re-add as learner |
| Whole cluster slow after a CRD install | A controller writing status in a hot loop | Audit log by resource; fix the controller |

---

## 3.14 Chapter checklist

- [ ] 3 (or 5) members, odd, one per failure domain, never stretched across regions.
- [ ] `/var/lib/etcd` on dedicated local NVMe; fio fsync p99 measured and < 10 ms.
- [ ] `--quota-backend-bytes` raised to 8 GiB; alerts at 60% and 80%.
- [ ] Compaction interval understood (apiserver's 5 m default) and retention sized for watchers.
- [ ] Defrag is a gated, one-member-at-a-time maintenance job.
- [ ] Corrupt-check flags enabled.
- [ ] The twelve metrics are scraped and the four critical alerts are wired to a pager.
- [ ] Snapshots hourly, verified with `snapshot status`, encrypted, stored off-site with the PKI.
- [ ] A restore drill has been performed in the last 90 days, and timed (that time is your RTO).
- [ ] Events split to a separate etcd (or `--event-ttl` capped) on busy clusters.
- [ ] New members are always added as learners first.

**Next:** [Chapter 04 — Control Plane HA](04-control-plane-ha.md)
