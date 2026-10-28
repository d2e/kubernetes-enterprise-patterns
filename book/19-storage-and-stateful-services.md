# Chapter 19 — Storage and Stateful Services

> **Objective:** host data on Kubernetes without losing it. Stateless pods are cattle; a volume
> is the one thing in your cluster that cannot be recreated from Git. This chapter covers the
> storage machinery, the StatefulSet operations nobody documents, and the honest answer to
> "should we run our database on Kubernetes?"

---

## 19.1 The rule that governs everything here

> **Kubernetes orchestrates storage. It does not provide durability.**

The cluster schedules a pod next to a volume and mounts it. Whether that volume survives a disk
failure, a zone loss or a fat-fingered `kubectl delete` is a property of the **storage system
underneath**, not of Kubernetes. Three consequences:

| Belief | Reality |
|---|---|
| "It's on a PVC, so it's safe" | A PVC on local NVMe dies with the node |
| "We take volume snapshots, so we have backups" | Snapshots usually share fate with the volume (§19.8) |
| "StatefulSet gives me a highly available database" | It gives you **stable identity and storage**. HA comes from the application's replication |

Everything stateless in this book is recoverable by reconciling from Git (Ch. 14 §14.4). Data is
not. Treat it with a different level of care.

---

## 19.2 CSI and the volume lifecycle

You cannot debug a stuck volume without knowing which component owns which step.

```mermaid
sequenceDiagram
    participant U as User
    participant API as kube-apiserver
    participant PROV as external-provisioner<br/>(controller plugin)
    participant SCHED as Scheduler
    participant ATT as external-attacher
    participant NODE as CSI node plugin<br/>(DaemonSet)
    participant KUBELET as kubelet
    U->>API: Create PVC
    API->>PROV: PVC is Pending
    Note over PROV: With WaitForFirstConsumer,<br/>nothing happens until a pod is scheduled
    SCHED->>API: Bind pod to node-7 (topology now known)
    PROV->>PROV: CreateVolume() → provisions in the storage backend
    PROV->>API: Create PV, bind to PVC
    ATT->>ATT: ControllerPublishVolume() → attach to node-7
    ATT->>API: VolumeAttachment object
    KUBELET->>NODE: NodeStageVolume() → format + mount to a global path
    KUBELET->>NODE: NodePublishVolume() → bind-mount into the pod
    KUBELET->>KUBELET: Apply fsGroup ownership, then start the container
```

| Stage | Owner | Typical failure |
|---|---|---|
| Provision | controller plugin | Quota exceeded, bad StorageClass parameters, backend unreachable |
| **Bind** | PV controller | **Zone mismatch** (§19.3) — the most common |
| Attach | external-attacher | Volume still attached to a dead node (§19.7) |
| Stage / format | node plugin | Filesystem corruption, wrong `fsType` |
| Publish / mount | node plugin | Mount propagation, SELinux |
| Ownership | kubelet | **Slow recursive `chown` on large volumes** (§19.6) |

```bash
# Which stage are you stuck at? Read it top-down.
kubectl get pvc <pvc>                                    # Pending = provision or bind
kubectl describe pvc <pvc> | sed -n '/Events/,$p'
kubectl get volumeattachment | grep <pv>                 # exists but not attached = attach
kubectl describe pod <pod> | grep -A5 -i mount           # attached but not mounted = stage/publish
kubectl -n <csi-ns> logs -l app=csi-controller -c csi-provisioner --tail=100
kubectl -n <csi-ns> logs -l app=csi-node --tail=100 --field-selector spec.nodeName=<node>
```

---

## 19.3 StorageClass design — four fields that matter

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: fast-ssd
  annotations:
    storageclass.kubernetes.io/is-default-class: "false"   # be deliberate about the default
provisioner: ebs.csi.aws.com
parameters:
  type: gp3
  iops: "6000"
  throughput: "500"
  encrypted: "true"                       # encrypt data at rest; pair with a CMK
volumeBindingMode: WaitForFirstConsumer   # ← the one that prevents the classic deadlock
reclaimPolicy: Retain                     # ← Delete is the default and it deletes YOUR DATA
allowVolumeExpansion: true                # ← you cannot enable this retroactively for existing PVs
allowedTopologies:
- matchLabelExpressions:
  - key: topology.kubernetes.io/zone
    values: [eu-west-1a, eu-west-1b, eu-west-1c]
```

### `volumeBindingMode` — the zone deadlock

```mermaid
flowchart TB
    subgraph IMM["Immediate (the trap)"]
        I1["PVC created"] --> I2["Volume provisioned NOW<br/>in whatever zone the controller picks — say zone-a"]
        I2 --> I3["Pod scheduled later"]
        I3 --> I4{"Does the pod fit in zone-a?"}
        I4 -->|"no — zone-a is full,<br/>or affinity says zone-b"| I5["DEADLOCK<br/>pod Pending forever"]
    end
    subgraph WFC["WaitForFirstConsumer (correct)"]
        W1["PVC created — stays Pending"] --> W2["Scheduler places the pod<br/>considering CPU, memory, taints, spread"]
        W2 --> W3["Volume provisioned IN THAT ZONE"]
        W3 --> W4["Always fits"]
    end
```

> **Use `WaitForFirstConsumer` on every zonal storage class.** `Immediate` provisions the volume
> before the scheduler has had a say, pins the pod to that zone forever, and produces the
> "volume in zone A, no capacity in zone A" deadlock. The symptom is a pod Pending with
> `node(s) had volume node affinity conflict` — which reads like a scheduling bug and is
> actually a StorageClass bug.

### `reclaimPolicy` — the field that deletes production

| Policy | On PVC deletion | Use for |
|---|---|---|
| `Delete` (**default**) | **The underlying volume is destroyed** | Scratch, CI, caches |
| `Retain` | PV goes `Released`; data remains; manual cleanup | **Anything you would miss** |

**Set `Retain` on every class backing real data.** The recovery story for an accidental
`kubectl delete pvc` with `Delete` is "restore from backup" — if you have one. With `Retain` it
is "re-bind the PV", which takes two minutes.

### Offer few classes, name them by promise

```
fast-ssd      RWO · NVMe-backed · Retain · expansion   → databases
standard      RWO · network block · Delete · expansion → general workloads
shared-files  RWX · network file · Retain              → the rare genuine RWX need
scratch       RWO · local · Delete                     → caches, CI, temp
```

Name classes after the **guarantee** (`fast-ssd`, `shared-files`), not the vendor (`gp3`,
`ceph-rbd`). You will change backends; you do not want to rewrite every manifest when you do.

---

## 19.4 Access modes — the detail that misleads everyone

| Mode | Short | Actually means |
|---|---|---|
| `ReadWriteOnce` | RWO | **One *node*, not one pod.** Several pods on the *same node* can mount it simultaneously |
| `ReadOnlyMany` | ROX | Many nodes, read-only |
| `ReadWriteMany` | RWX | Many nodes, read-write. Requires **file** storage (NFS, CephFS, EFS) — block storage cannot do it |
| `ReadWriteOncePod` | RWOP | **Exactly one pod, cluster-wide.** Enforced by Kubernetes |

> **RWO does not give a database exclusive access.** During a rolling update, the old and new
> pods can briefly land on the same node and both mount the volume read-write. For anything that
> corrupts under concurrent writers — most single-writer databases — use **`ReadWriteOncePod`**.
> It is the mode people assume RWO already is.

**On RWX:** it is the mode teams ask for and rarely need. It means a network filesystem, which
means higher latency, metadata-server bottlenecks, weaker POSIX guarantees and a new HA problem.
Before provisioning RWX, ask whether the real requirement is object storage (artefacts, uploads,
models) — it usually is, and S3-compatible storage is cheaper, faster at scale and genuinely
shared.

---

## 19.5 Choosing storage

```mermaid
flowchart TD
    Q1{"Does the application<br/>replicate its own data?"}
    Q1 -->|"yes — Kafka, Cassandra,<br/>etcd, Elasticsearch"| LOCAL["LOCAL NVMe<br/>fastest · cheapest · node failure = lose one replica,<br/>which the app already tolerates"]
    Q1 -->|"no — Postgres, MySQL,<br/>single-writer stores"| Q2{"Do many pods need<br/>to write the same files?"}
    Q2 -->|"no (almost always)"| BLOCK["NETWORK BLOCK<br/>RWO/RWOP · survives node loss · zone-bound"]
    Q2 -->|"yes, genuinely"| Q3{"Is it really a filesystem,<br/>or just shared blobs?"}
    Q3 -->|"blobs"| OBJ["OBJECT STORAGE (S3)<br/>not a PVC at all"]
    Q3 -->|"real filesystem semantics"| FILE["NETWORK FILE (RWX)<br/>slower · metadata bottleneck"]
```

| | Local NVMe | Network block | Network file (RWX) | Object |
|---|---|---|---|---|
| Latency | **~100 µs** | 0.5–2 ms | 1–10 ms | 10–100 ms |
| Survives node loss | **No** | Yes | Yes | Yes |
| Survives zone loss | No | No (zone-bound) | Depends | **Yes** |
| Multi-writer | No | No | Yes | Yes |
| Cost | Lowest | Medium | High | Lowest per GB |
| Good for | Replicated databases, caches | Single-writer databases | Legacy shared-dir apps | Backups, artefacts, models |

**The local-NVMe trade is the important one.** It is dramatically faster and the node becomes a
single point of failure — which is *fine* when the application replicates, because losing a node
costs you one replica that the application rebuilds. It is catastrophic for a single-writer
database. Match the storage's failure model to the application's.

```yaml
# Local PV: the node affinity is what pins the pod to its data
apiVersion: v1
kind: PersistentVolume
metadata: { name: local-nvme-node7-01 }
spec:
  capacity: { storage: 1800Gi }
  accessModes: [ReadWriteOnce]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: local-nvme
  local: { path: /mnt/nvme/pv01 }
  nodeAffinity:
    required:
      nodeSelectorTerms:
      - matchExpressions:
        - { key: kubernetes.io/hostname, operator: In, values: [node-7] }
```

---

## 19.6 Two gotchas that waste whole afternoons

### Slow start from `fsGroup`

When a pod sets `fsGroup`, the kubelet **recursively `chown`s the entire volume** at mount time.
On a 500 GB volume with millions of files this takes many minutes — and the pod looks hung, with
no useful event.

```yaml
securityContext:
  fsGroup: 10001
  fsGroupChangePolicy: OnRootMismatch   # only chown if the ROOT dir's ownership is wrong
```

`OnRootMismatch` turns a ten-minute mount into a millisecond check. Set it on every pod with a
large volume. (The alternative is for the image to own its files correctly and omit `fsGroup`.)

### Generic ephemeral volumes for scratch

`emptyDir` counts against node ephemeral storage and dies with the pod. When you want a *real*
provisioned volume whose lifecycle is tied to the pod:

```yaml
volumes:
- name: scratch
  ephemeral:
    volumeClaimTemplate:
      spec:
        accessModes: [ReadWriteOnce]
        storageClassName: scratch
        resources: { requests: { storage: 200Gi } }
```

Created with the pod, deleted with the pod, no orphan PVCs to clean up. Ideal for shuffle space,
build caches and ML preprocessing (Ch. 17).

---

## 19.7 StatefulSet day-2 operations

Chapter 6 §6.1 covers choosing a StatefulSet. These are the operations that bite afterwards.

### Resizing a volume

```bash
# 1. The StorageClass must already have allowVolumeExpansion: true. You cannot
#    retrofit it to volumes already provisioned under a class that lacked it.
kubectl patch pvc data-postgres-0 -p '{"spec":{"resources":{"requests":{"storage":"500Gi"}}}}'
# Most CSI drivers expand online; some require a pod restart to grow the filesystem.
kubectl get pvc data-postgres-0 -w     # watch for FileSystemResizePending to clear
```

**Volumes grow; they never shrink.** And `volumeClaimTemplates` is **immutable** — patching the
StatefulSet fails. To resize every replica:

```bash
# 1. Patch each PVC individually (above).
# 2. Delete the StatefulSet WITHOUT touching the pods or PVCs:
kubectl delete statefulset postgres --cascade=orphan
# 3. Re-apply the StatefulSet with the new size in volumeClaimTemplates.
#    It adopts the existing pods and PVCs. No data movement, no downtime.
```

That `--cascade=orphan` trick is the standard answer to "`volumeClaimTemplates` is immutable",
and it is worth having in a runbook before you need it at 2 a.m.

### Scale-down leaves the data behind

Scaling a StatefulSet from 5 to 3 deletes two pods and **keeps both PVCs**. That is deliberate —
scale back up and the replicas rejoin with their data. It is also how clusters accumulate
thousands of pounds of orphaned storage.

```bash
kubectl get pvc -A --sort-by=.spec.resources.requests.storage | tail -20   # audit quarterly
```

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenScaled: Delete      # reclaim on scale-down — ONLY if replicas are genuinely disposable
    whenDeleted: Retain     # keep data if the whole StatefulSet is deleted
```

### Safely restarting a quorum system

```mermaid
flowchart LR
    S["Start"] --> C1["Check CLUSTER health,<br/>not just pod Ready"]
    C1 --> R["Restart ONE replica"]
    R --> W["Wait for it to rejoin AND<br/>fully catch up / resync"]
    W --> V{"Cluster healthy<br/>and fully replicated?"}
    V -->|"no"| STOP["STOP. Investigate.<br/>Do not proceed"]
    V -->|"yes"| N{"More replicas?"}
    N -->|"yes"| R
    N -->|"no"| D["Done"]
```

**`Ready` is not `in sync`.** A database pod can pass its readiness probe seconds after start
while still replaying its log or rebuilding a replica. Restart the next one then and you lose
quorum. Gate each step on the *application's* health (`rs.status()`, `SHOW REPLICA STATUS`,
`etcdctl endpoint status`), not on Kubernetes readiness. Pair with `maxUnavailable: 1` in a PDB
(Ch. 06 §6.11) and use `updateStrategy.rollingUpdate.partition` to stage the rollout.

### `Multi-Attach error` — recovering from a dead node

Symptom: a pod cannot start with `Multi-Attach error for volume "pvc-..."`. The volume is still
attached to a node that is unreachable. Kubernetes will not force-detach, because if that node is
actually alive and still writing, detaching would corrupt the filesystem.

```bash
# 1. CONFIRM the node is genuinely dead — not merely unreachable from the control plane.
#    Getting this wrong corrupts data. Power state, console, or the cloud API, not a ping.

# 2. Tell Kubernetes it is safe to force-detach:
kubectl taint node node-7 node.kubernetes.io/out-of-service=nodeshutdown:NoExecute

# The volumes detach, pods reschedule, and the data is intact.
# 3. Remove the taint once the node is repaired and back, or delete the Node object.
```

> This taint is the correct, supported recovery path. The folklore alternatives — force-deleting
> pods with `--grace-period=0`, or deleting the `VolumeAttachment` object by hand — skip the
> safety check and can attach a live volume to a second writer. Use the taint.

---

## 19.8 Snapshots are not backups

```mermaid
flowchart TB
    VOL[("Volume")] --> SNAP["VolumeSnapshot<br/>same storage system"]
    VOL --> BK["Backup<br/>different system, different credentials, off-site"]
    FAIL["Storage system fails · array corrupted ·<br/>account compromised · region lost"]
    FAIL -.->|"destroys both"| VOL
    FAIL -.->|"destroys both"| SNAP
    FAIL -.->|"survives"| BK
```

A `VolumeSnapshot` lives in the same storage backend as the volume. It is excellent for *fast
rollback* — "the migration went wrong, restore to five minutes ago" — and it is **not** a
backup, because it shares fate with the thing it protects. Ransomware that reaches your storage
credentials deletes both.

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata: { name: postgres-pre-migration }
spec:
  volumeSnapshotClassName: csi-snapclass
  source: { persistentVolumeClaimName: data-postgres-0 }
```

### Three tiers, and you need all three

| Tier | Mechanism | Recovers from | RPO |
|---|---|---|---|
| **Snapshot** | CSI VolumeSnapshot | Bad migration, bad deploy | Minutes |
| **Backup** | Velero + volume copy, **off-site** (Ch. 14 §14.4) | Storage failure, cluster loss, deletion | Hours |
| **PITR** | Database-native log archiving (WAL/binlog) to object storage | "Restore to 14:32, just before the bad `UPDATE`" | **Seconds** |

**For databases, native PITR beats volume snapshots.** A volume snapshot of a running database
is *crash-consistent* — equivalent to pulling the power cord. It will usually recover; "usually"
is not a recovery plan. Continuous WAL archiving plus a base backup gives true point-in-time
recovery, and it is what every mature database operator implements.

**And the only thing that counts: restore drills.** Ch. 14 §14.4 — the measured time of your
last successful restore *is* your RTO. An untested backup has roughly even odds of being useless.

---

## 19.9 Databases on Kubernetes — the honest answer

### When *not* to

| Situation | Do this instead |
|---|---|
| A good managed service exists and you have no strong reason to avoid it | **Use the managed service.** Nobody gets promoted for self-hosting Postgres |
| Nobody on the team has operated that database at all | Learn the database first; Kubernetes multiplies operational mistakes |
| You would run it without a mature operator | Don't. Hand-rolled StatefulSet + failover scripts is how data is lost |
| It needs exotic kernel tuning, huge pages or specialised hardware | Possible, but weigh the effort honestly |

### When it is a good idea

Many databases (same control plane, same GitOps, same observability, same RBAC); strict data
residency or air-gap requirements; cost at scale; multi-cloud portability; or a mature operator
that genuinely automates failover, backup and PITR.

### If you do it, use an operator — and check its capability level

Against the Ch. 15 §15.8 ladder, the operator must reach at least **Level III (full lifecycle)**:

- [ ] Automated **failover** with fencing, tested under network partition
- [ ] Automated **backup and PITR**, with restore exercised
- [ ] Safe **rolling upgrades**, both minor and major versions
- [ ] Health that reflects **replication lag**, not just process liveness
- [ ] Metrics, alerts and runbooks (Level IV) before you put an SLO on it

Mature examples exist for Postgres, MySQL/Vitess, Kafka, MongoDB and Redis. Prefer a widely used
one with a real community over the one with the nicest README — you are buying someone else's
operational experience, and that is the entire point.

### Connection management — the failure nobody predicts

Kubernetes makes pod counts elastic. Databases have a hard connection ceiling.

```
60 app pods × a pool of 20 connections each = 1,200 connections
Postgres default max_connections = 100        →  the database falls over
```

An HPA scaling your app from 10 to 60 pods during a traffic spike will **take down the database**
at exactly the moment you needed it. Put a pooler (PgBouncer, ProxySQL) in front, size the pools
deliberately, and include "connections" in your capacity math alongside CPU and memory.

---

## 19.10 Storage failure modes

| Symptom | Likely cause | Action |
|---|---|---|
| PVC `Pending`, no events | No default StorageClass, or provisioner down | `kubectl get sc`; check controller plugin logs |
| PVC `Pending` with `WaitForFirstConsumer` | Normal — the pod is Pending for another reason | Fix the pod's scheduling first |
| `volume node affinity conflict` | Zone mismatch from `Immediate` binding | §19.3 — move to `WaitForFirstConsumer` |
| `Multi-Attach error` | Volume still attached to a dead node | §19.7 — `out-of-service` taint |
| Pod stuck `ContainerCreating` for minutes | Recursive `chown` from `fsGroup` | §19.6 — `fsGroupChangePolicy: OnRootMismatch` |
| Pod stuck `Terminating`, volume won't release | Node unreachable, or a finalizer | Confirm node state; then the taint |
| Writes fail, disk "not full" | **Inode exhaustion** | `df -i` on the node |
| Database slow, storage "fine" | Noisy neighbour on shared storage; or fsync latency | Measure fsync p99 (Ch. 03 §3.7); isolate to dedicated disks |
| Data gone after `kubectl delete pvc` | `reclaimPolicy: Delete` | §19.3 — use `Retain`; restore from backup |
| Replica won't rejoin after restart | Restarted before the previous one resynced | §19.7 — gate on application health |
| Storage costs climbing with no new workloads | **Orphaned PVCs from StatefulSet scale-down** | §19.7 — audit quarterly |

---

## 19.11 Chapter checklist

- [ ] Every StorageClass backing real data uses `reclaimPolicy: Retain`.
- [ ] Every zonal StorageClass uses `volumeBindingMode: WaitForFirstConsumer`.
- [ ] `allowVolumeExpansion: true` set at creation — it cannot be retrofitted to existing volumes.
- [ ] Classes are few, named by guarantee, and the default is chosen deliberately.
- [ ] Single-writer databases use **`ReadWriteOncePod`**, not RWO.
- [ ] RWX is used only where genuinely needed; object storage considered first.
- [ ] Storage failure model matches the application's replication model.
- [ ] `fsGroupChangePolicy: OnRootMismatch` on pods with large volumes.
- [ ] Volume resize procedure (including `--cascade=orphan`) is in a runbook.
- [ ] PVC retention policy set; orphaned PVCs audited quarterly.
- [ ] Quorum restarts gated on **application** health, with a PDB and staged `partition`.
- [ ] `out-of-service` taint is the documented dead-node recovery path.
- [ ] Three tiers exist: snapshots, off-site backups, and database-native PITR.
- [ ] **A restore has been performed and timed within the last 90 days.**
- [ ] Databases run under an operator at capability Level III or above.
- [ ] Connection pooling in place; connection count is part of capacity planning.

**Next:** [Appendix A — Reference Architectures and Sizing](A-reference-architectures.md)
