# Chapter 08 — Node and Cluster Scaling

> **Objective:** add and remove compute automatically, safely, and fast enough that users never
> wait for it — while keeping bin-packing tight enough that you are not paying for air.

---

## 8.1 The two-level scaling model

```mermaid
flowchart TB
    LOAD["Load increases"]
    HPA["HPA adds pods (seconds)"]
    PEND["Some pods go Pending — no node has room"]
    CA["Node autoscaler sees Pending pods"]
    PROV["Provision node (1–5 minutes)"]
    JOIN["Node joins, becomes Ready, images pull"]
    SCHED["Pods scheduled"]
    LOAD --> HPA --> PEND --> CA --> PROV --> JOIN --> SCHED
```

**The gap is the problem.** Pod scaling is seconds; node scaling is minutes. Everything in this
chapter is about closing, hiding, or pre-paying for that gap:

| Technique | Closes the gap by |
|---|---|
| **Overprovisioning / balloon pods** (Ch. 07 §7.9) | Pre-paying: capacity is already there |
| Faster node images (pre-pulled images, minimal OS) | Shrinking the provision+join time |
| Karpenter-style just-in-time provisioning | Removing the fixed node-group indirection |
| Warm pools / pre-booted standby nodes | Pre-paying at the infrastructure layer |
| Larger `maxSurge` headroom in node groups | Keeping slack permanently |

**Best practice: do not rely on node autoscaling to absorb a traffic spike.** Use it to track
the *trend*; use overprovisioning to absorb the *spike*.

---

## 8.2 Cluster Autoscaler — how it actually decides

### The decision loop

```mermaid
flowchart TB
    START(["Every ~10 s"]) --> UP{"Any pods<br/>unschedulable?"}
    UP -->|"yes"| SIM["Simulate: would ONE more node<br/>of node-group X let them fit?"]
    SIM --> EXP["Expander picks the group<br/>(least-waste / priority / price)"]
    EXP --> ADD["Increase group size<br/>wait up to max-node-provision-time (15 m)"]
    UP -->|"no"| DOWN{"Any node below<br/>50% requested<br/>for 10 min?"}
    DOWN -->|"no"| START
    DOWN -->|"yes"| MOVE{"Can EVERY pod on it<br/>be moved elsewhere?"}
    MOVE -->|"no — PDB, bare pod,<br/>local storage, safe-to-evict=false"| BLOCK["UNREMOVABLE<br/>node stays, you keep paying"]
    MOVE -->|"yes"| DRAIN["Cordon, drain, terminate"]
    ADD --> START
    BLOCK --> START
    DRAIN --> START
```

### Scale-up

1. Every ~10 s, list **unschedulable** pods.
2. For each node group, **simulate**: would adding one node of this group's shape let the pod
   schedule? (The simulation uses a template node — so node groups must be homogeneous.)
3. Pick a group using the **expander** strategy.
4. Increase that group's size. Wait up to `--max-node-provision-time` (default 15 m).

| Expander | Picks |
|---|---|
| `random` | Any viable group |
| `most-pods` | The group that schedules the most pending pods |
| **`least-waste`** | The group leaving the least idle CPU/memory — **the usual best default** |
| `price` | Cheapest (cloud-specific) |
| `priority` | Your explicit ordering via a ConfigMap — e.g. spot first, on-demand as fallback |

### Scale-down — the part that causes "why won't my cluster shrink?"

A node is removed only when **all** of these hold:

- Total requests on it are below `--scale-down-utilization-threshold` (**default 0.5**),
- it has stayed that way for `--scale-down-unneeded-time` (**default 10 m**),
- every pod on it **can be moved elsewhere**,
- no scale-up happened within `--scale-down-delay-after-add` (**default 10 m**).

**Pods that block scale-down:**

| Blocker | Fix |
|---|---|
| Pod not managed by a controller (bare pod) | Run it under a Deployment/Job |
| Pod with `emptyDir` or local storage | `--skip-nodes-with-local-storage=false` **if** the data is disposable |
| Evicting it would violate a **PDB** | Correct the PDB (Ch. 06 §6.11) |
| `kube-system` pod with no PDB | `--skip-nodes-with-system-pods=false`, or give system pods PDBs |
| `cluster-autoscaler.kubernetes.io/safe-to-evict: "false"` | Remove the annotation if it is cargo-cult |
| Restrictive affinity with nowhere else to go | Loosen the constraint |

```bash
# The autoscaler tells you exactly why — read it before changing flags
kubectl -n kube-system get cm cluster-autoscaler-status -o yaml
kubectl -n kube-system logs deploy/cluster-autoscaler | grep -i "scale.down\|unremovable"
```

```yaml
# Protect a specific pod from autoscaler-driven eviction (use sparingly, and justify it)
metadata:
  annotations:
    cluster-autoscaler.kubernetes.io/safe-to-evict: "false"
```

**The most common real-world cause of a cluster that never shrinks:** one DaemonSet-adjacent or
singleton pod with no PDB, sitting on an otherwise empty node, with `safe-to-evict: false`
copied from a blog post. Audit those annotations.

---

## 8.3 Karpenter-style just-in-time provisioning

Classic Cluster Autoscaler scales **pre-defined node groups**. The newer model removes that
indirection: look at the pending pods, compute the *ideal* instance shape, and launch exactly
that.

| | Cluster Autoscaler | Just-in-time (Karpenter) |
|---|---|---|
| Unit | Node group / ASG, homogeneous | Individual node, chosen per workload |
| Instance choice | You pre-define shapes | Solver picks from a broad allowed set |
| Provision time | Group scaling → slower | Direct instance launch → faster |
| Bin-packing | Limited by group shapes | **Consolidation actively repacks the cluster** |
| Complexity | More config, fewer surprises | Less config, more dynamic behaviour |
| Availability | Any Kubernetes | Primarily cloud-specific implementations |

```yaml
# Representative shape of a just-in-time node pool
apiVersion: karpenter.sh/v1
kind: NodePool
spec:
  template:
    spec:
      requirements:
      - { key: kubernetes.io/arch,            operator: In, values: ["amd64", "arm64"] }
      - { key: karpenter.sh/capacity-type,    operator: In, values: ["spot", "on-demand"] }
      - { key: karpenter.k8s.aws/instance-category, operator: In, values: ["c", "m", "r"] }
      - { key: karpenter.k8s.aws/instance-generation, operator: Gt, values: ["5"] }
      expireAfter: 720h          # force node rotation every 30 days — patching by replacement
  limits: { cpu: 2000, memory: 4000Gi }
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 1m
    budgets:
    - { nodes: "10%" }                                    # never disrupt more than 10% at once
    - { nodes: "0", schedule: "0 9 * * mon-fri", duration: 8h }  # no churn during business hours
```

**The power is `consolidation`:** it continuously asks "could these pods fit on fewer or cheaper
nodes?" and repacks. That is the difference between 40% and 70% cluster utilisation.

**The risk is also `consolidation`:** it will move your pods, frequently. Every workload must
therefore be genuinely disruption-tolerant — correct PDBs, graceful shutdown (Ch. 06 §6.4), no
hidden local state. **Disruption budgets with a business-hours blackout window are not optional**
in an enterprise.

---

## 8.4 Node pool design

> **Pattern: a small number of deliberately different pools, not one pool and not twenty.**

```mermaid
flowchart TB
    SCHED["Scheduler"]
    subgraph POOLS["Node pools — each multi-AZ, each taint-protected"]
        direction LR
        SYS["system<br/>taint: CriticalAddonsOnly<br/>DNS · ingress · monitoring"]
        GEN["general<br/>no taint<br/>the default landing zone"]
        MEM["memory<br/>taint: workload=memory<br/>caches · JVM · analytics"]
        GPU["gpu<br/>taint: nvidia.com/gpu<br/>ML"]
        SPOT["spot<br/>taint: capacity=spot<br/>interruptible batch"]
        SAND["sandbox<br/>taint: runtime=gvisor<br/>untrusted code"]
    end
    SCHED -->|"pods with no selector<br/>land here by default"| GEN
    SCHED -.->|"only pods that BOTH<br/>tolerate the taint AND<br/>select the label"| SYS & MEM & GPU & SPOT & SAND
```

> **A taint repels; a nodeSelector attracts. You need both** — and for real tenant isolation you
> need admission policy on top, because any pod can simply declare the toleration (Ch. 09 §9.6).

| Pool | Taint | For |
|---|---|---|
| `system` | `CriticalAddonsOnly=true:NoSchedule` | CoreDNS, ingress, monitoring, autoscaler itself |
| `general` | none | The bulk of stateless workloads |
| `memory` | `workload=memory:NoSchedule` | Caches, JVM-heavy, analytics |
| `gpu` | `nvidia.com/gpu=true:NoSchedule` | ML training/inference |
| `spot` | `capacity=spot:NoSchedule` | Interruptible batch |
| `isolated` | `tenant=acme:NoSchedule` | Hard-isolated tenants (Ch. 09) |

```yaml
# Workloads opt in explicitly — taints keep everything else out
spec:
  nodeSelector: { workload: memory }
  tolerations:
  - { key: workload, operator: Equal, value: memory, effect: NoSchedule }
```

**Rules:**
- **Taints are how you reserve capacity.** `nodeSelector` alone does not stop other pods landing
  on the pool.
- **Pools must be multi-AZ**, or your zone spread constraints (Ch. 07 §7.10) silently fail.
- **Every pool needs a minimum size ≥ 1 per zone** if anything critical must stay schedulable.
- Keep the count low. Each pool fragments capacity: ten pools each 60% full waste far more than
  three pools each 85% full.

### Node size: few large vs many small

```
THE SAME 64 vCPU OF CAPACITY, TWO WAYS   ( ░ = per-node overhead: OS + kubelet + DaemonSets )

 8 × 8-vCPU nodes                          1 × 64-vCPU node
 ┌──┐┌──┐┌──┐┌──┐┌──┐┌──┐┌──┐┌──┐          ┌──────────────────────────────┐
 │░░││░░││░░││░░││░░││░░││░░││░░│          │░░                            │
 │██││██││██││██││██││██││██││██│          │████████████████████████████  │
 │██││██││██││██││██││██││██││██│          │████████████████████████████  │
 └──┘└──┘└──┘└──┘└──┘└──┘└──┘└──┘          └──────────────────────────────┘
  overhead ≈ 8 × 1 vCPU = 12.5% lost        overhead ≈ 1 × 1 vCPU = 1.5% lost
  lose one node → lose 12.5% of capacity    lose one node → lose 100% of capacity
  stranded space per node is small           one 20-vCPU pod fits easily
```

**The trade is overhead against blast radius**, and the answer is almost always "medium".

| | Few large nodes (e.g. 64 vCPU) | Many small nodes (e.g. 8 vCPU) |
|---|---|---|
| Bin-packing efficiency | **Better** — less stranded capacity per node | Worse — per-node reserved overhead repeats |
| Blast radius of node loss | **Worse** — 100 pods at once | Better |
| Per-node overhead (kubelet, DaemonSets, OS) | Amortised well | **Repeated on every node — can be 10–15%** |
| Scheduling latency | Fewer nodes to score | More nodes to score |
| Pod density limits | Hits the 110-pod cap, IP limits, PLEG pressure | Rarely hit |
| Scale granularity | Coarse and expensive | Fine |

**Best practice: medium nodes (16–32 vCPU) as the default**, sized so that:
- the largest single pod fits comfortably with room to spare,
- losing one node loses **less than ~10%** of a service's replicas,
- you stay under ~110 pods per node.

**Do the DaemonSet maths.** If log agent + node exporter + CNI + CSI + security agent together
need 1 vCPU and 2 GB, that is **12.5% of an 8-core node** and **1.5% of a 64-core node**. On a
large fleet of small nodes, DaemonSets alone can be your biggest "workload".

---

## 8.5 Spot / preemptible capacity

Cheap, interruptible capacity is the largest single cost lever in most clusters — and the fastest
way to cause an incident if applied carelessly.

```yaml
# Spread across capacity types so a spot reclamation event cannot take the whole service
topologySpreadConstraints:
- maxSkew: 1
  topologyKey: karpenter.sh/capacity-type     # or your cloud's equivalent label
  whenUnsatisfiable: ScheduleAnyway
  labelSelector: { matchLabels: { app: web } }
```

**Rules for running on spot:**
1. **Never put a quorum system on spot** — etcd, ZooKeeper, consensus databases.
2. **Always run a node-termination handler** that cordons and drains on the ~2-minute warning.
   Without it, pods are killed with no grace period and you lose in-flight requests.
3. **Diversify instance types.** One instance type in one zone is a single pool that can vanish
   at once; ten types across three zones rarely all reclaim together.
4. **Keep an on-demand floor.** `minReplicas` worth of capacity on on-demand nodes, spot for the
   elastic portion.
5. **Spot requires everything in Ch. 06 §6.4 to be correct** — graceful shutdown is not
   optional when the platform can reclaim a node any minute.

---

## 8.6 Rebalancing with the descheduler

The scheduler places a pod **once**, based on the cluster as it was at that moment. Hours later
the placement may be bad: nodes have drained and refilled, some are hot and some idle, pods that
should be spread are stacked.

```yaml
apiVersion: descheduler/v1alpha2
kind: DeschedulerPolicy
profiles:
- name: rebalance
  pluginConfig:
  - name: RemoveDuplicates                     # same-owner pods stacked on one node
  - name: LowNodeUtilization
    args:
      thresholds:       { cpu: 30, memory: 30, pods: 30 }   # "underutilised" below this
      targetThresholds: { cpu: 70, memory: 70, pods: 70 }   # "overutilised" above this
  - name: RemovePodsViolatingTopologySpreadConstraint
  - name: RemovePodsViolatingInterPodAntiAffinity
  - name: PodLifeTime
    args: { maxPodLifeTimeSeconds: 604800 }    # recycle pods weekly — catches slow leaks
```

The descheduler **evicts**; the scheduler then places the pod again, hopefully better. It
respects PDBs and priorities.

**Warning:** descheduler plus a node autoscaler plus consolidation can produce continuous churn
— evict, repack, evict again. Start with `RemovePodsViolatingTopologySpreadConstraint` only
(fixing a real correctness problem), observe for a few weeks, then add utilisation rebalancing
if you still need it. Always run it with eviction rate limits.

---

## 8.7 Capacity planning

### Headroom: the number you must choose deliberately

```
WHY SURVIVING ONE ZONE OF THREE COSTS 1.5× CAPACITY

  Normal operation                      zone-c is lost
  ┌─ a ──┐ ┌─ b ──┐ ┌─ c ──┐            ┌─ a ──┐ ┌─ b ──┐ ┌─ c ──┐
  │ 67%  │ │ 67%  │ │ 67%  │   ──────▶  │ 100% │ │ 100% │ │  ✗   │
  └──────┘ └──────┘ └──────┘            └──────┘ └──────┘ └──────┘
   total provisioned = 150% of peak      the surviving two absorb 100% of peak

  Run the zones at 100% each and a zone loss drops you to 67% of demand = an outage.
  The 33% you "waste" every day IS the availability. Budget it explicitly.
```

```
Required capacity = peak demand
                  × (1 + growth buffer)      e.g. +20% for the planning horizon
                  × N/(N−1)                  to survive losing one node
                  × Z/(Z−1)                  to survive losing one zone
                  ÷ target utilisation        e.g. ÷0.70
```

For a 3-zone cluster that must survive losing an entire zone, you need **1.5× the peak demand**
in steady-state capacity — the three zones each run at ~67% so that two can absorb 100%. That is
the real price of zone-failure tolerance, and it should be a written, funded decision rather
than a surprise during an incident.

### What to track

```promql
# Allocatable vs requested — how full is the cluster REALLY?
sum(kube_node_status_allocatable{resource="cpu"})
sum(kube_pod_container_resource_requests{resource="cpu"})

# Requested vs actually used — the waste gap (Ch. 07 §7.5)
sum(rate(container_cpu_usage_seconds_total[5m]))

# The leading indicator of capacity exhaustion:
sum(kube_pod_status_phase{phase="Pending"})
count(kube_pod_status_unschedulable == 1)
```

**Alert on sustained Pending pods, not on node count.** A pod pending for 5 minutes is either a
capacity shortfall or an unsatisfiable constraint; both need a human.

**Track three utilisation numbers separately** — they tell different stories:
1. **Requested / allocatable** — how full the *scheduler* thinks you are.
2. **Used / allocatable** — how full you *actually* are.
3. **Used / requested** — how accurate your requests are (Ch. 07).

A cluster at 95% requested and 25% used does not need more nodes. It needs right-sized requests.

---

## 8.8 Hidden ceilings that stop node scaling

| Ceiling | Symptom | Fix |
|---|---|---|
| **IP exhaustion** (pod CIDR or VPC subnets) | Nodes join but pods stay `ContainerCreating`; CNI IPAM errors | Size CIDRs up front (Ch. 05 §5.1); add subnets |
| Cloud API rate limits / quotas | Autoscaler logs provisioning errors; nodes never appear | Raise quotas *before* you need them; stagger scaling |
| **Image pull storms** | New nodes take many minutes to become useful | Registry mirror, pre-baked images, `serializeImagePulls: false` |
| Pods-per-node cap (110) | Node shows plenty of CPU/RAM free but won't take pods | Raise `maxPods` *only* with matching IP and PLEG capacity |
| etcd/API server saturation | Everything slows as node count grows | Ch. 03, Ch. 04 — this is the real cluster ceiling |
| DaemonSet resource floor | Small nodes are mostly DaemonSets | Use larger nodes |
| Licence/agent limits | Security agent fails on node N+1 | Check vendor limits before scaling |

---

## 8.9 Scaling the platform itself

As the data plane grows, platform components must grow with it — this is routinely forgotten
until it breaks.

| Component | Scales with | How |
|---|---|---|
| CoreDNS | Nodes **and** query rate | cluster-proportional autoscaler (Ch. 05 §5.6) |
| metrics-server | Pod count | Vertical: more memory, `--metric-resolution` |
| Prometheus | Active series | Shard by function; remote-write to long-term storage (Ch. 12) |
| Ingress/Gateway proxies | Request rate | HPA on RPS or connections |
| Log agents (DaemonSet) | Log volume per node | Raise per-node limits; cap noisy producers |
| Cluster Autoscaler / Karpenter | Node count | Vertical; increase API QPS limits |
| Admission webhooks | **Write rate** | HPA + tight scoping (Ch. 01 §1.3) |

**Pattern:** every platform component gets a VPA in `Off` mode (Ch. 07 §7.7) and a quarterly
right-sizing review. The failure you are avoiding is a cluster that scaled to 300 nodes with a
CoreDNS deployment still at 2 replicas.

---

## 8.10 Chapter checklist

- [ ] A node autoscaler is deployed and its scale-down blockers are understood.
- [ ] Overprovisioning balloon pods absorb spikes so users never wait for node provisioning.
- [ ] Node pools are few, deliberately shaped, taint-protected and multi-AZ.
- [ ] Node size chosen so losing one node costs <10% of any service's replicas.
- [ ] DaemonSet overhead per node is measured and acceptable.
- [ ] Spot usage is diversified, has a termination handler, and excludes quorum systems.
- [ ] Headroom math is written down and funded (including the zone-failure multiplier).
- [ ] Pending-pod duration is alerted on.
- [ ] Three utilisation ratios tracked separately (requested, used, used/requested).
- [ ] IP space, cloud quotas and image-pull paths verified against the target node count.
- [ ] Platform components scale with the cluster and are reviewed quarterly.

**Next:** [Chapter 09 — Multi-Tenancy and Isolation](09-multi-tenancy-and-isolation.md)
