# Chapter 04 — Control Plane High Availability

> **Objective:** make the control plane survive the loss of any single node, degrade predictably
> under overload, and never become a dependency of the application request path.

---

## 4.1 What "HA control plane" actually means

Three different components, three different HA models:

| Component | Model | Loss of one instance |
|---|---|---|
| **etcd** | Quorum (Raft) — all members active | Tolerated if quorum remains (Ch. 03) |
| **kube-apiserver** | **Active/active, stateless** — any instance serves any request | Load balancer removes it; zero impact |
| **kube-controller-manager** | **Active/passive via leader election** | Another instance acquires the lease in ~15 s |
| **kube-scheduler** | **Active/passive via leader election** | Same |

The scheduler and controller-manager are *deliberately* singleton-active: two schedulers binding
pods concurrently would double-schedule. The cost is a **short reconciliation pause** on
failover, which is acceptable because nothing in the serving path depends on them.

```mermaid
flowchart TB
    LB["Load balancer / VIP<br/>k8s-api.corp.internal:6443"]
    subgraph CP1["Control plane 1 — AZ A"]
        A1["apiserver (active)"]
        C1["controller-manager (leader)"]
        S1["scheduler (leader)"]
        E1[("etcd member 1")]
    end
    subgraph CP2["Control plane 2 — AZ B"]
        A2["apiserver (active)"]
        C2["controller-manager (standby)"]
        S2["scheduler (standby)"]
        E2[("etcd member 2")]
    end
    subgraph CP3["Control plane 3 — AZ C"]
        A3["apiserver (active)"]
        C3["controller-manager (standby)"]
        S3["scheduler (standby)"]
        E3[("etcd member 3")]
    end
    LB --> A1 & A2 & A3
    E1 <--> E2 <--> E3 <--> E1
    C1 & C2 & C3 -.->|"Lease: kube-system/kube-controller-manager"| LB
    NODES["kubelets · kube-proxy · controllers · CI"] --> LB
```

---

## 4.2 Leader election — the mechanism

Both the scheduler and controller-manager contend for a **Lease** object in `kube-system`.

```bash
kubectl -n kube-system get lease kube-controller-manager -o yaml
```
```yaml
spec:
  holderIdentity: cp-node-1_8f3c...      # who holds it
  leaseDurationSeconds: 15               # --leader-elect-lease-duration
  renewTime: "2026-10-28T09:14:22Z"      # refreshed every --leader-elect-retry-period (2s)
```

| Flag | Default | Meaning |
|---|---|---|
| `--leader-elect-lease-duration` | 15 s | How long a non-leader waits before considering the lease expired |
| `--leader-elect-renew-deadline` | 10 s | Leader must renew within this or it **voluntarily stops** |
| `--leader-elect-retry-period` | 2 s | Renew/acquire attempt interval |

**Why the renew deadline matters:** a leader that cannot reach the API server stops acting
*before* the lease expires. This prevents split-brain — the old leader has given up before a new
one takes over. Do not shorten these values chasing faster failover; you will cause leadership
flapping under API server load, which is strictly worse than a 15-second pause.

**Observability:** `leader_election_master_status` (1 for the leader) and a rising
`leader_election_slowpath_total` indicates contention. Alert on *frequent* leader changes, not on
leader changes themselves.

---

## 4.3 Load balancing the API server

Every kubelet, every controller, every `kubectl` talks to one endpoint. That endpoint is
infrastructure you must get right.

| Option | Where it fits | Watch out for |
|---|---|---|
| Cloud L4 LB (NLB/ILB) | Managed/cloud clusters | Health check must hit `/readyz` on 6443 over TLS, not TCP-connect |
| **HAProxy + keepalived** | Bare metal, classic | Two more daemons to monitor; VRRP needs L2 adjacency |
| **kube-vip** | Bare metal, elegant | Runs as a static pod; ARP or BGP mode |
| DNS round-robin | Never for production | Clients cache DNS; failover takes minutes |

**Health check must be `/readyz`, not TCP.** An API server can accept TCP connections while
being unable to reach etcd. A TCP health check keeps sending traffic to it; `/readyz` correctly
reports failure.

```bash
# What a correct health check sees
curl -k https://10.0.1.1:6443/readyz?verbose
# [+]ping ok
# [+]log ok
# [+]etcd ok
# [+]poststarthook/start-kube-apiserver-admission-initializer ok
# ...
# readyz check passed
```

Three distinct endpoints, and they are not interchangeable:

| Endpoint | Means | Use for |
|---|---|---|
| `/livez` | The process is functioning | **Restart** decision (kubelet liveness) |
| `/readyz` | Ready to serve traffic (includes etcd connectivity) | **Load balancer** membership |
| `/healthz` | Legacy, deprecated union of both | Nothing new |

### HTTP/2 connection stickiness — the subtle one

kubelets open long-lived HTTP/2 connections and multiplex everything over them. After a rolling
control-plane restart, every kubelet may end up pinned to whichever API server came back first,
leaving the others idle and the first one overloaded.

```
--goaway-chance=0.001
```

Each request has a 0.1% chance of receiving a GOAWAY, forcing the client to reconnect (through
the LB, which rebalances). Over a few minutes the fleet redistributes. **Set this on every
multi-apiserver cluster**; the default of 0 means permanent imbalance after any restart.

### Graceful shutdown

```
--shutdown-delay-duration=15s      # keep serving but fail /readyz, so the LB drains you
--shutdown-send-retry-after=true   # return 429 + Retry-After to in-flight long polls
```

Without these, terminating an API server drops in-flight watches and requests abruptly; with
them, the LB removes the instance first and clients retry elsewhere. This is what turns a
control-plane upgrade from "a blip of 5xx" into a non-event.

---

## 4.4 API Priority and Fairness (APF)

APF (GA since 1.29) replaced the blunt `--max-requests-inflight` throttle with **per-flow
isolation**: a misbehaving controller gets throttled without starving the kubelets.

```mermaid
flowchart LR
    REQ["Incoming request"] --> FS["FlowSchema<br/>match by user / SA / group / resource"]
    FS --> PL["PriorityLevelConfiguration<br/>concurrency shares + queues"]
    PL --> Q["Queue (shuffle-sharded by flow distinguisher)"]
    Q --> EXEC["Execute"]
    Q -.->|"queue full"| R429["429 Too Many Requests<br/>+ Retry-After"]
```

Built-in priority levels, in effect an availability ranking:

| Priority level | Protects |
|---|---|
| `system` | kubelet/node traffic — **never starve this** |
| `leader-election` | Lease renewals — starving it causes mass leader flapping |
| `node-high` | Node status updates |
| `workload-high` | Core controllers (deployment, replicaset…) |
| `workload-low` | Everything else, including your operators |
| `global-default` | Unmatched traffic |
| `catch-all` | Last resort, tiny share |
| `exempt` | Bypasses APF entirely — use with extreme care |

```yaml
# Pattern: give a critical in-house operator its own protected lane
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: PriorityLevelConfiguration
metadata: { name: platform-operators }
spec:
  type: Limited
  limited:
    nominalConcurrencyShares: 30
    lendablePercent: 50              # lend idle capacity to other levels
    limitResponse:
      type: Queue
      queuing: { queues: 64, handSize: 6, queueLengthLimit: 50 }
---
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: FlowSchema
metadata: { name: platform-operators }
spec:
  priorityLevelConfiguration: { name: platform-operators }
  matchingPrecedence: 500
  distinguisherMethod: { type: ByUser }
  rules:
  - subjects:
    - kind: ServiceAccount
      serviceAccount: { name: tenant-operator, namespace: platform-system }
    resourceRules:
    - verbs: ["*"]
      apiGroups: ["platform.corp.io"]
      resources: ["*"]
      clusterScope: true
      namespaces: ["*"]
```

**Diagnosing throttling:**

```promql
# Who is being rejected?
sum by (priority_level, flow_schema) (rate(apiserver_flowcontrol_rejected_requests_total[5m]))
# Who is waiting?
histogram_quantile(0.99, sum by (le, priority_level)
  (rate(apiserver_flowcontrol_request_wait_duration_seconds_bucket[5m])))
# How saturated is each level?
apiserver_flowcontrol_current_executing_requests
  / apiserver_flowcontrol_nominal_limit_seats
```

**Anti-pattern:** putting a noisy client in `exempt` to "fix" its 429s. You have removed the one
mechanism preventing it from taking down the cluster. Fix the client (use informers, back off,
batch) or give it a bounded lane of its own.

---

## 4.5 Sizing and scaling the control plane

The API server scales **vertically first**. Its memory is dominated by the watch cache, which is
proportional to total object count and object size — not to request rate.

| Cluster size | API server (each) | etcd (each) | Count |
|---|---|---|---|
| ≤ 50 nodes | 2 vCPU / 4 GB | 2 vCPU / 8 GB | 3 |
| 50–250 | 4 vCPU / 16 GB | 4 vCPU / 16 GB | 3 |
| 250–1000 | 8 vCPU / 32 GB | 8 vCPU / 32 GB | 3 (consider external etcd) |
| 1000–5000 | 16–32 vCPU / 64–128 GB | 16 vCPU / 64 GB NVMe | 5 apiservers, 5 etcd |

**The memory trap:** an API server restart causes every informer in the cluster to re-list.
With 150k objects that is a simultaneous multi-gigabyte serialisation burst, and the API server
OOMs — which triggers more re-lists. This is the classic control-plane death spiral.

Mitigations, in order of effectiveness:
1. **Streaming list / `WatchList`** (beta 1.32) — serves lists as a stream rather than one giant
   buffered response. The single biggest fix for this failure mode.
2. **Consistent reads from cache** (1.31+) — removes most quorum reads from etcd.
3. Generous memory headroom (2× steady state) and **no memory limit** on the static pod, so the
   kernel does not kill it mid-recovery — rely on `systemReserved` to protect the node instead.
4. Restart API servers **one at a time**, with `--shutdown-delay-duration` set, never in parallel.

### Scheduler throughput

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
percentageOfNodesToScore: 30     # on 1000+ node clusters, scoring every node is wasteful
profiles:
- schedulerName: default-scheduler
```

The scheduler scores a *sample* of feasible nodes rather than all of them. On large clusters,
lowering `percentageOfNodesToScore` trades a little placement quality for a lot of throughput.
Measure with `scheduler_scheduling_attempt_duration_seconds` and
`scheduler_pending_pods`.

---

## 4.6 Node failure handling — the timeline you will be asked about

When a node dies, nothing is instant. Know the actual clock:

```mermaid
timeline
    title From node death to pods rescheduled (defaults)
    t=0s   : Node loses power / network
    t=10s  : kubelet misses its Lease renewal in kube-node-lease
    t=40s  : node-monitor-grace-period elapses → node marked NotReady
    t=40s  : node lifecycle controller adds taint node.kubernetes.io/not-ready:NoExecute
    t=340s : default tolerationSeconds=300 expires → pods evicted (marked for deletion)
    t=345s : replacement pods scheduled; images may need pulling
    t=~6m  : service restored on new nodes
```

| Knob | Default | Effect of lowering |
|---|---|---|
| `--node-monitor-grace-period` (KCM) | 40 s | Faster detection; **false positives during API server hiccups** |
| `tolerationSeconds` for `not-ready`/`unreachable` | 300 s | Faster eviction; risk of evicting during transient partitions |
| `--node-monitor-period` | 5 s | Detection granularity |

**Pattern for latency-sensitive services:** do not globally shorten these — a cluster-wide
15-second eviction turns every brief network blip into mass pod churn. Instead, set per-pod
tolerations on the workloads that genuinely need fast failover:

```yaml
spec:
  tolerations:
  - key: node.kubernetes.io/not-ready
    operator: Exists
    effect: NoExecute
    tolerationSeconds: 30
  - key: node.kubernetes.io/unreachable
    operator: Exists
    effect: NoExecute
    tolerationSeconds: 30
```

**And the real answer:** ~6 minutes of pod-level recovery is irrelevant if the service has
replicas spread across nodes and a readiness-gated load balancer. The surviving replicas absorb
the traffic in **seconds**. Ch. 13 makes this precise — node failure should never be visible to
users, so the recovery timeline should not be on your critical path at all.

### Taint-based eviction nuance

The node controller also protects against mass eviction during large-scale failures: if too many
nodes in a zone go unhealthy at once, it reduces or stops the eviction rate
(`--unhealthy-zone-threshold`, default 55%; `--secondary-node-eviction-rate`). The reasoning is
that if half a zone is "down", the problem is more likely to be the monitoring path than the
nodes — evicting everything would turn a partition into an outage. Know this exists, because
during a big incident "why aren't pods moving?" has this as its answer.

---

## 4.7 Degradation modes — what still works when things break

| Broken | Still works | Broken |
|---|---|---|
| **1 of 3 API servers** | Everything (LB routes around) | Nothing |
| **All API servers** | Running pods, Service routing, DNS for existing records | All changes, HPA, rollouts, node joins, `kubectl` |
| **etcd quorum lost** | Running pods, existing traffic | All writes; reads may fail; cluster is frozen |
| **Scheduler down** | Running pods, existing deployments | New pod placement — pods stay `Pending` |
| **Controller-manager down** | Running pods | ReplicaSet healing, node lifecycle, PV binding, SA token cleanup |
| **CoreDNS down** | Existing connections, IP-based traffic | New service discovery → cascading app failures |
| **CNI control plane down** | Existing pod networking | New pod IP allocation |

Two lessons:

1. **CoreDNS is more critical than the API server** for application availability. Most apps
   resolve names on every new connection. Run node-local DNS cache (Ch. 05) so a CoreDNS
   outage is survivable.
2. **Nothing in that table takes user traffic down except DNS.** If your application *does* go
   down when the control plane goes down, you have an architectural bug — find the hidden
   dependency (an in-path webhook, an init container that calls the API, a sidecar fetching
   config at request time).

---

## 4.8 Control-plane monitoring essentials

```promql
# 1. Availability of the API itself (the SLI you report)
sum(rate(apiserver_request_total{code!~"5.."}[5m])) / sum(rate(apiserver_request_total[5m]))

# 2. Latency by verb — the SLO upstream targets: p99 < 1s for non-LIST
histogram_quantile(0.99, sum by (le, verb, resource)
  (rate(apiserver_request_duration_seconds_bucket{verb!~"WATCH|CONNECT"}[5m])))

# 3. Are we throttling anyone?
sum by (priority_level) (rate(apiserver_flowcontrol_rejected_requests_total[5m]))

# 4. Watch load — the hidden scaling limit
sum by (resource) (apiserver_longrunning_requests{verb="WATCH"})

# 5. Work queue depth per controller — convergence lag
workqueue_depth

# 6. Scheduler end-to-end latency
histogram_quantile(0.99, rate(scheduler_e2e_scheduling_duration_seconds_bucket[5m]))

# 7. Certificate expiry (Ch. 02)
apiserver_client_certificate_expiration_seconds_bucket
```

**Alert on these four:** API server 5xx rate, API server p99 latency by verb, APF rejections by
priority level, and `etcd_server_has_leader == 0` (Ch. 03).

---

## 4.9 Control-plane upgrade pattern

```mermaid
flowchart LR
    P["0. Pre-flight<br/>etcd snapshot · backup PKI · check skew · read release notes"]
    A["1. Drain apiserver-1 from LB<br/>(shutdown-delay does this)"]
    B["2. kubeadm upgrade apply on node 1"]
    C["3. Verify /readyz, watch error rate for 10m"]
    D["4. Repeat for nodes 2, 3 — one at a time"]
    E["5. Upgrade addons/CNI"]
    F["6. Upgrade kubelets, pool by pool, with PDBs enforced"]
    P-->A-->B-->C-->D-->E-->F
```

**Non-negotiables:**
- Take an etcd snapshot **immediately before** starting (Ch. 03 §3.10).
- One control-plane node at a time, with a verification pause between.
- Never cross more than one minor version (Ch. 02 §2.8).
- Have the rollback decision criteria written down *before* you start: what error rate, for how
  long, triggers an abort.
- Do it on a **non-prod cell first**, then prod cells progressively (Ch. 14).

---

## 4.10 Chapter checklist

- [ ] 3 (or 5) control-plane nodes in distinct failure domains.
- [ ] LB health check hits `/readyz` over TLS, not a TCP connect.
- [ ] `--goaway-chance=0.001` set so clients rebalance after restarts.
- [ ] `--shutdown-delay-duration` and `--shutdown-send-retry-after` set.
- [ ] APF lanes defined for in-house operators; nothing parked in `exempt`.
- [ ] API server memory sized at 2× steady state; restarts are serialised.
- [ ] Leader-election timings left at defaults; flapping is alerted on.
- [ ] Node failure timeline understood; fast tolerations applied per-workload, not globally.
- [ ] A documented test proves applications survive a full control-plane outage.
- [ ] Upgrade runbook with rollback criteria, exercised on a non-prod cell.

**Next:** [Chapter 05 — Networking, Ingress and Traffic](05-networking-and-traffic.md)
