# Chapter 07 — Container and Pod Scaling

> **Objective:** get resource requests right (the single highest-impact tuning action in
> Kubernetes), understand exactly what a limit does to a running process, and automate replica
> count with autoscalers that react on evidence rather than guesswork.

---

## 7.1 Requests and limits are two different things

This is the most misunderstood pair of fields in Kubernetes.

| | **Request** | **Limit** |
|---|---|---|
| Used by | The **scheduler** | The **kernel (cgroups)** on the node |
| Meaning | "Reserve this much for me" | "Never let me exceed this" |
| Affects placement | **Yes — this is the only thing the scheduler looks at** | No |
| Affects runtime | Sets cgroup `cpu.weight` (relative share) | Sets `cpu.max` quota / `memory.max` |
| If omitted | Scheduler assumes 0 → node oversubscribed → chaos | Container can consume the whole node |

```mermaid
flowchart TB
    SCHED["Scheduler sums REQUESTS of all pods on a node<br/>and compares to node allocatable"]
    SCHED -->|"fits?"| BIND["Bind pod to node"]
    BIND --> KUBELET["kubelet writes cgroup values"]
    KUBELET --> CPUW["cpu.weight ← from REQUEST (relative share under contention)"]
    KUBELET --> CPUM["cpu.max ← from LIMIT (hard throttle)"]
    KUBELET --> MEMM["memory.max ← from LIMIT (OOMKill above this)"]
```

**Allocatable, not capacity:**

```
Node allocatable = capacity − kubeReserved − systemReserved − evictionHard
```

A 16-core / 64 GB node with 1 core and 2 GB reserved each way offers ~14 cores / ~59.5 GB to
pods. Schedule against allocatable; `kubectl describe node` shows both.

---

## 7.2 CPU: compressible, throttled, never killed

CPU is **compressible** — exceed your share and you simply run slower.

- `requests.cpu: 500m` → cgroup `cpu.weight` proportional to 500 millicores. Under contention
  you get *at least* your share; when the node is idle you can use more.
- `limits.cpu: 1000m` → CFS quota: **100 ms of CPU time per 100 ms period**. Exceed it and the
  kernel **freezes your threads** until the next period.

### The CPU-limit throttling trap

```
cpu.cfs_period_us = 100000   (100 ms)
limits.cpu = 1 core → quota = 100000 µs per period
```

A multithreaded app with 8 threads can burn 100 ms of quota in **12.5 ms of wall clock**, then
sit frozen for 87.5 ms:

```
ONE 100 ms CFS PERIOD   ·   limits.cpu = 1   ·   8 runnable threads

 0ms        12.5ms                                                      100ms
  |===========|■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■|
  | RUNNING   |            THROTTLED — every thread frozen               |
  | 8 threads |            nothing executes, requests just wait          |
  | × 12.5ms  |
  | = 100ms   |
  |  quota    |
     spent

  What the CPU graph shows:   ~12.5% of one core per 100ms window  →  "only 40% utilised!"
  What the user experiences:  an 87.5 ms stall, repeating, in the latency p99
```

```mermaid
flowchart LR
    Q["Quota refilled<br/>100 ms of CPU time"] --> R["Threads run<br/>burn quota 8× faster"]
    R --> E{"Quota<br/>exhausted?"}
    E -->|"no"| R
    E -->|"yes"| T["THROTTLED<br/>cgroup frozen until<br/>the next period boundary"]
    T -->|"next 100 ms period"| Q
    T -.->|"visible as"| L["p99 latency cliff<br/>+ rising cfs_throttled_periods"]
```

Average utilisation looks like a comfortable 40% while your p99 latency has 80 ms cliffs in it.
This is the #1 cause of "the service is slow but the CPU graph looks fine".

```promql
# The metric that proves it:
rate(container_cpu_cfs_throttled_periods_total[5m])
  / rate(container_cpu_cfs_periods_total[5m])
# > 0.25 sustained on a latency-sensitive service = you are being hurt by your CPU limit
```

### Best practice on CPU limits

> **Set CPU requests always. Omit CPU limits for latency-sensitive services.**

| Workload | CPU request | CPU limit |
|---|---|---|
| Latency-sensitive online service | Set accurately (p90 of observed usage) | **None** — let it burst into idle capacity |
| Batch / best-effort | Set low | Optional cap to protect neighbours |
| Untrusted / multi-tenant shared node | Set | **Yes** — you need a hard bound (Ch. 09) |
| Guaranteed-QoS / CPU-pinned (`static` CPU manager) | = limit | = request |

The usual objection is "without limits a pod can take the whole node". It cannot take more than
its *share* under contention — `cpu.weight` guarantees that. When the node is idle, letting a
pod use spare cycles is free performance. The exception is genuine multi-tenancy with untrusted
neighbours, where predictability beats throughput.

**Also:** modern kernels support `cpu.cfs_burst`, letting a cgroup accumulate unused quota and
burst briefly. If your platform exposes it, it softens the throttling cliff — but setting the
request correctly remains the real fix.

---

## 7.3 Memory: incompressible, and the OOMKill

There is **no such thing as memory throttling**. Exceed `memory.max` and the kernel's OOM killer
terminates the process — instantly, with no chance to clean up. Exit code **137** (128 + SIGKILL).

```bash
kubectl get pod web-xyz -o jsonpath='{.status.containerStatuses[0].lastState.terminated}'
# {"exitCode":137,"reason":"OOMKilled",...}
```

Two distinct events people confuse:

| Event | Trigger | Scope | Signal |
|---|---|---|---|
| **Container OOMKill** | Container exceeds its own `memory.max` | One container, restarted in place | `reason: OOMKilled` |
| **Node memory pressure eviction** | Node-level free memory below `evictionHard` | kubelet **evicts whole pods**, by QoS order | `reason: Evicted` |

### Best practice on memory

> **Set `requests.memory == limits.memory` for most workloads.**

Rationale: memory you "burst" into is memory the scheduler did not reserve. It is there only
until a neighbour claims it, at which point you are OOMKilled — at an unpredictable time, under
load, when it hurts most. Equal request and limit makes behaviour deterministic and puts the pod
in a better eviction class.

The exceptions are JVM/runtime-heavy workloads with large but rarely-touched heaps, and only if
you accept the risk consciously.

**For the JVM and similar runtimes:** modern JVMs are container-aware
(`-XX:MaxRAMPercentage=75`). Set the heap as a percentage of the container limit, leaving room
for metaspace, thread stacks, direct buffers and the runtime itself. A JVM with
`-Xmx` equal to the container limit **will** be OOMKilled.

---

## 7.4 QoS classes — who dies first

The kubelet derives a QoS class from your requests and limits. You never set it directly.

| Class | Condition | OOM score adj | Evicted |
|---|---|---|---|
| **Guaranteed** | Every container has `requests == limits` for **both** CPU and memory | −997 | **Last** |
| **Burstable** | At least one request set, but not matching limits | 2–999 (scaled by usage/request) | Second |
| **BestEffort** | No requests or limits at all | **1000** | **First** |

```mermaid
flowchart LR
    P["Node under memory pressure"] --> E1["1. BestEffort pods evicted"]
    E1 --> E2["2. Burstable pods using MORE than their request"]
    E2 --> E3["3. Burstable within request"]
    E3 --> E4["4. Guaranteed pods — last resort"]
```

**Best practice:**
- **Never ship BestEffort to production.** It is a volunteer for execution.
- **Guaranteed** for critical infrastructure (ingress controllers, CoreDNS, databases) and for
  anything that needs exclusive CPUs via the `static` CPU manager policy.
- **Burstable with memory request == limit** is the pragmatic sweet spot for most services:
  deterministic memory, elastic CPU.

Also note: within a QoS tier, the kubelet breaks ties by **Pod priority** (§7.9), so a
PriorityClass genuinely affects survival under node pressure, not just scheduling.

---

## 7.5 How to actually choose the numbers

Guessing produces either waste (requests 10× real usage) or incidents (requests too low).
Measure.

```promql
# CPU: the 90th percentile of actual usage over a week → your request
quantile_over_time(0.90,
  rate(container_cpu_usage_seconds_total{container="app"}[5m])[7d:5m])

# Memory: the MAXIMUM working set over a week → your request AND limit
max_over_time(container_memory_working_set_bytes{container="app"}[7d])

# How wrong are you right now? (requests vs usage — the waste report)
sum(kube_pod_container_resource_requests{resource="cpu"}) by (namespace)
  - sum(rate(container_cpu_usage_seconds_total[5m])) by (namespace)
```

| Resource | Rule | Headroom |
|---|---|---|
| CPU request | p90 of observed usage | +20% |
| CPU limit | usually none (see §7.2) | — |
| Memory request | **max** observed working set | +25% |
| Memory limit | = request | — |

Use `container_memory_working_set_bytes`, not `container_memory_usage_bytes`: the latter
includes reclaimable page cache and will make you over-provision substantially. Working set is
also what the OOM killer and the eviction manager actually act on.

**Review quarterly.** Requests set during a 2019 load test and never revisited are the single
largest source of cluster cost waste in most organisations.

---

## 7.6 Horizontal Pod Autoscaler

### The control loop

```mermaid
flowchart TB
    PODS["Pods"] -->|"usage"| MS["metrics-server<br/>or custom/external metrics API"]
    MS --> HPA["HPA controller<br/>wakes every 15 s"]
    HPA --> CALC["desired = ceil(current × actual/target)<br/>(unready pods excluded)"]
    CALC --> TOL{"ratio within<br/>±10% of 1.0?"}
    TOL -->|"yes"| NOOP["do nothing<br/>(tolerance damps flapping)"]
    TOL -->|"no"| DIR{"scale up<br/>or down?"}
    DIR -->|"up"| SU["scaleUp behavior<br/>stabilization 0 s<br/>+ rate policies"]
    DIR -->|"down"| SD["scaleDown behavior<br/>stabilization 300 s<br/>take MAX recommendation<br/>over the window"]
    SU --> PATCH["patch Deployment<br/>.spec.replicas"]
    SD --> PATCH
    PATCH --> RS["ReplicaSet creates<br/>or deletes pods"]
    RS --> PODS
```

### The algorithm — know it exactly

```
desiredReplicas = ceil( currentReplicas × ( currentMetricValue / targetMetricValue ) )
```

With 10 pods at 80% CPU and a 50% target: `ceil(10 × 80/50) = 16` replicas.

Three behaviours that explain most "why didn't it scale?" questions:

1. **Tolerance:** if the ratio is within **±10%** of 1.0, the HPA does nothing. Target 50%,
   current 54% → no action. This damps flapping and is the default.
2. **Sync period:** the controller evaluates every **15 s** by default.
3. **Unready pods are excluded** from the utilisation average, and pods still in their
   initialisation window are ignored for scale-down — otherwise a cold-starting pod's low
   metrics would suppress scale-up.

### Configuring it properly

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata: { name: checkout }
spec:
  scaleTargetRef: { apiVersion: apps/v1, kind: Deployment, name: checkout }
  minReplicas: 3          # NEVER 1 in production — no HA, and no headroom to scale from
  maxReplicas: 50         # must be backed by real cluster capacity (Ch. 08)
  metrics:
  - type: Resource
    resource:
      name: cpu
      target: { type: Utilization, averageUtilization: 60 }   # % OF THE REQUEST, not of the node
  - type: Pods                                   # custom metric — usually far better than CPU
    pods:
      metric: { name: http_requests_per_second }
      target: { type: AverageValue, averageValue: "100" }
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0     # scale up immediately — being slow here costs users
      policies:
      - { type: Percent, value: 100, periodSeconds: 30 }   # at most double every 30s
      - { type: Pods,    value: 10,  periodSeconds: 30 }   # ...and at most +10 pods
      selectPolicy: Max
    scaleDown:
      stabilizationWindowSeconds: 300   # wait 5 min of sustained low load (default)
      policies:
      - { type: Percent, value: 10, periodSeconds: 60 }    # shrink slowly — 10% per minute
      selectPolicy: Min
```

**The asymmetry is the whole point: scale up fast, scale down slowly.** Scaling up late means
dropped requests; scaling down late means a few minutes of extra cost. The default
`scaleDown.stabilizationWindowSeconds: 300` uses the *maximum* recommendation over the last 5
minutes, which is what stops the HPA oscillating.

### Pick the right metric

| Metric | Good for | Problem |
|---|---|---|
| CPU utilisation | CPU-bound services | Useless for I/O-bound apps — they wait, they don't burn CPU |
| Memory utilisation | Almost nothing | Memory rarely falls when load falls → it never scales down |
| **Requests per second** | Most web services | Needs a custom-metrics adapter |
| **Queue depth / lag** | Workers, consumers | The single best signal for async work |
| **Concurrency / in-flight** | Latency-sensitive services | Closest proxy for user-visible saturation |

> **Best practice:** autoscale on the signal that *causes* the saturation, not on a symptom.
> For a queue consumer that is **queue depth**; for an API it is **RPS or concurrency**. CPU is
> the fallback you use when you have nothing better.

### Requirements and failure modes

- **metrics-server must be installed and healthy** for CPU/memory targets. `<unknown>` in
  `kubectl get hpa` almost always means metrics-server is broken or the pods have no requests.
- **HPA requires resource requests to be set** — utilisation is a percentage *of the request*.
  No request, no percentage, no scaling.
- **HPA and VPA must not both act on the same resource** (§7.7).
- **`maxReplicas` must be backed by node capacity.** An HPA that wants 50 pods on a cluster that
  fits 20 just produces `Pending` pods — see Ch. 08.

---

## 7.7 Vertical Pod Autoscaler

VPA recommends (and optionally applies) **requests and limits**, solving the "nobody knows what
to put here" problem.

| Mode | Behaviour |
|---|---|
| `Off` | **Recommendations only** — read them, apply them yourself. Start here |
| `Initial` | Applies at pod creation only; never disrupts a running pod |
| `Recreate` | **Evicts and recreates** pods to apply new values — disruptive |
| `Auto` | Currently equivalent to `Recreate`; will use in-place resize as that matures |

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata: { name: checkout }
spec:
  targetRef: { apiVersion: apps/v1, kind: Deployment, name: checkout }
  updatePolicy: { updateMode: "Off" }     # recommendation mode — safe, informative
  resourcePolicy:
    containerPolicies:
    - containerName: app
      minAllowed: { cpu: 100m, memory: 128Mi }
      maxAllowed: { cpu: 4,    memory: 8Gi }
      controlledResources: ["cpu", "memory"]
```

```bash
kubectl describe vpa checkout     # Target / Lower Bound / Upper Bound per container
```

> **The conflict rule:** never run HPA and VPA on the **same resource**. HPA scales out because
> CPU is high; VPA raises the CPU request, which lowers the utilisation percentage; HPA scales
> in; load returns; they oscillate. **Safe combination:** VPA on *memory*, HPA on *CPU or a
> custom metric*.

**Best practice:** run VPA in `Off` mode across the whole cluster as a permanent
right-sizing advisor, and feed its recommendations into pull requests. Use `Auto` only for
workloads that tolerate restarts.

### In-place pod resizing

Resizing CPU and memory **without restarting the pod** (the `pods/resize` subresource) removes
VPA's core drawback. It is the direction of travel for vertical scaling; check its maturity in
your Kubernetes version before depending on it.

```yaml
spec:
  containers:
  - name: app
    resizePolicy:
    - { resourceName: cpu,    restartPolicy: NotRequired }   # CPU changes live
    - { resourceName: memory, restartPolicy: RestartContainer }  # memory may need a restart
```

---

## 7.8 Event-driven autoscaling (KEDA) and scale-to-zero

The HPA cannot scale to zero and only understands metrics an adapter exposes. KEDA fills both
gaps, acting as an HPA generator driven by external systems.

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata: { name: order-worker }
spec:
  scaleTargetRef: { name: order-worker }
  minReplicaCount: 0          # SCALE TO ZERO when the queue is empty
  maxReplicaCount: 100
  pollingInterval: 15
  cooldownPeriod: 300         # wait 5 min of emptiness before going to zero
  triggers:
  - type: kafka
    metadata:
      bootstrapServers: kafka:9092
      consumerGroup: orders
      topic: orders
      lagThreshold: "100"     # one replica per 100 messages of lag
```

**Where scale-to-zero is right:** batch workers, dev/test environments, infrequent internal
tools, event consumers with bursty traffic.

**Where it is wrong:** anything latency-sensitive. Going from zero costs a scheduling decision,
possibly a node provisioning (minutes), an image pull, and a cold start. The first user after an
idle period pays all of it. Keep `minReplicaCount: 1` or more for anything user-facing.

---

## 7.9 Priority, preemption and overprovisioning

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata: { name: platform-critical }
value: 1000000
globalDefault: false
preemptionPolicy: PreemptLowerPriority
description: "Ingress, CoreDNS, CNI, monitoring. Evicts tenant workloads if needed."
---
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata: { name: best-effort-batch }
value: -10                       # NEGATIVE: always first to be preempted
preemptionPolicy: Never          # and never preempts anything itself
```

Suggested cluster-wide ladder:

| Class | Value | For |
|---|---|---|
| `system-cluster-critical` / `system-node-critical` | 2000000000+ | Built-in; control plane and node agents |
| `platform-critical` | 1,000,000 | Ingress, DNS, CNI, monitoring, secrets |
| `production-high` | 100,000 | Revenue-path services |
| `production-default` | 10,000 | Everything else in prod (`globalDefault: true`) |
| `batch` | 1,000 | Jobs that can wait |
| `overprovisioning` | **−10** | Balloon pods (below) |

### The overprovisioning / balloon-pod pattern

Node provisioning takes minutes. If your traffic can double in 60 seconds, autoscaling nodes is
too slow. The trick: run **placeholder pods at negative priority** that reserve real capacity and
are instantly preempted when a real pod needs the room.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: { name: overprovisioning }
spec:
  replicas: 10
  template:
    spec:
      priorityClassName: overprovisioning   # value: -10
      terminationGracePeriodSeconds: 0      # evict instantly
      containers:
      - name: pause
        image: registry.k8s.io/pause:3.10
        resources:
          requests: { cpu: "1", memory: "4Gi" }   # reserve a real pod's worth of space
```

Result: the cluster autoscaler keeps enough nodes alive to host the balloons; when real demand
arrives, the balloons are preempted in **seconds** and real pods schedule immediately, while the
autoscaler adds nodes in the background to restore the buffer. You are paying for headroom
explicitly — which is honest, and far cheaper than an outage.

---

## 7.10 Spreading replicas — scaling out is pointless if they all land together

```
6 replicas, three zones.  maxSkew = 1 across topology.kubernetes.io/zone

  GOOD — skew 0                        BAD — skew 4 (one zone failure = 67% capacity lost)
  ┌─ zone-a ─┐ ┌─ zone-b ─┐ ┌─ zone-c ─┐   ┌─ zone-a ─┐ ┌─ zone-b ─┐ ┌─ zone-c ─┐
  │  ● ●     │ │  ● ●     │ │  ● ●     │   │ ● ● ● ●  │ │  ●       │ │  ●       │
  └──────────┘ └──────────┘ └──────────┘   └──────────┘ └──────────┘ └──────────┘
   lose a zone → 4/6 still serving          lose zone-a → 2/6 still serving
```

```mermaid
flowchart TB
    S["Scheduler evaluates a new pod"]
    S --> Z{"Which zone has<br/>the fewest matching pods?"}
    Z --> C{"Would placing it elsewhere<br/>push skew above maxSkew?"}
    C -->|"yes, and DoNotSchedule"| P["Pod stays Pending<br/>— capacity is refused<br/>rather than concentrated"]
    C -->|"yes, and ScheduleAnyway"| B["Place it anyway<br/>— skew is only a scoring penalty"]
    C -->|"no"| OK["Place in the emptiest domain"]
```

| Across | Use | Because |
|---|---|---|
| **zone** | `DoNotSchedule` (hard) | A concentrated zone defeats the whole point of multi-AZ |
| **hostname** | `ScheduleAnyway` (soft) | Hard node spread makes pods unschedulable during rollouts and node loss |

```yaml
topologySpreadConstraints:
- maxSkew: 1
  topologyKey: topology.kubernetes.io/zone
  whenUnsatisfiable: DoNotSchedule     # HARD: never let a zone get 2 pods ahead
  minDomains: 3                        # require 3 zones to be in play
  labelSelector: { matchLabels: { app: checkout } }
  matchLabelKeys: ["pod-template-hash"]  # spread EACH REVISION independently during rollouts
- maxSkew: 1
  topologyKey: kubernetes.io/hostname
  whenUnsatisfiable: ScheduleAnyway    # SOFT: prefer different nodes, but don't block
  labelSelector: { matchLabels: { app: checkout } }
```

| Field | Meaning |
|---|---|
| `maxSkew` | Max difference in pod count between the fullest and emptiest domain |
| `whenUnsatisfiable: DoNotSchedule` | Hard constraint — pod stays `Pending` rather than concentrate |
| `whenUnsatisfiable: ScheduleAnyway` | Soft preference, scored not enforced |
| `minDomains` | Treat missing domains as empty — forces genuine spread across N zones |
| `matchLabelKeys` | Spread **per revision**; without it a rollout's new pods are skewed against the old ones |

**Best practice:** hard spread across **zones**, soft spread across **nodes**. Hard-spreading
across nodes is a common mistake: during a rolling update or a node outage, pods become
unschedulable precisely when you most need them to schedule.

`topologySpreadConstraints` has largely replaced `podAntiAffinity` for this job — it is cheaper
to evaluate (pod anti-affinity is O(pods²)-ish at scale and noticeably slows the scheduler) and
expresses "balance" rather than just "not together".

---

## 7.11 Diagnosing scaling problems

| Symptom | Cause | Check |
|---|---|---|
| HPA shows `<unknown>` | metrics-server down, or no resource requests | `kubectl top pods`; `kubectl describe hpa` |
| HPA won't scale up | Within the 10% tolerance; or already at `maxReplicas` | `kubectl describe hpa` events |
| Pods `Pending` after scale-up | No node capacity, or spread/affinity unsatisfiable | `kubectl describe pod` → scheduler events |
| Service slow, CPU looks low | **CFS throttling** | `container_cpu_cfs_throttled_periods_total` ratio |
| Random exit 137 | Memory limit too low | `lastState.terminated.reason == OOMKilled` |
| Pods `Evicted` in bursts | Node memory pressure | `kubectl describe node` → conditions, eviction events |
| Replicas scale but latency doesn't improve | Bottleneck is downstream (DB, lock, external API) | Scaling out amplifies the real bottleneck |
| Autoscaler oscillates | HPA+VPA conflict, or a noisy metric, or no stabilisation window | Check both controllers; lengthen `scaleDown` window |

**The last one deserves emphasis:** horizontal scaling only helps when the bottleneck is *in
the pod*. If 10 replicas share one database connection pool, going to 50 replicas makes things
worse. Always confirm where the saturation actually is before automating more of it.

---

## 7.12 Chapter checklist

- [ ] Every container sets CPU and memory **requests**; nothing runs BestEffort.
- [ ] Memory `request == limit`; CPU limits omitted on latency-sensitive services.
- [ ] CFS throttling is monitored, not just CPU utilisation.
- [ ] Requests derived from measured p90/max, reviewed quarterly.
- [ ] Critical infrastructure runs at Guaranteed QoS with a high PriorityClass.
- [ ] HPAs have `minReplicas >= 3`, fast scale-up, slow scale-down, and a meaningful metric.
- [ ] VPA runs in `Off` mode as a right-sizing advisor; never on the same resource as an HPA.
- [ ] `maxReplicas` is backed by real cluster capacity.
- [ ] Scale-to-zero only where cold start is acceptable.
- [ ] A PriorityClass ladder exists, with a `globalDefault` and negative-priority balloon pods.
- [ ] Hard zone spread + soft node spread on every multi-replica service.

**Next:** [Chapter 08 — Node and Cluster Scaling](08-node-scaling.md)
