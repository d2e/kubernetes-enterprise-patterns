# Appendix D — Glossary and Numbers to Memorise

---

## D.1 Numbers worth knowing by heart

### Availability

| SLO | Per year | Per month | Per week |
|---|---|---|---|
| 99% | 3.65 d | 7.2 h | 1.68 h |
| 99.9% | 8.77 h | 43.8 min | 10.1 min |
| 99.95% | 4.38 h | 21.9 min | 5.04 min |
| **99.99%** | **52.6 min** | **4.38 min** | **1.01 min** |
| 99.999% | 5.26 min | 26 s | 6 s |

**Burn rates** (30-day window): 14.4× = 2% of budget in 1 h (page) · 6× = 5% in 6 h (page) ·
3× = 10% in 1 day (ticket) · 1× = 10% in 3 days (ticket).

**Serial dependencies multiply.** Four components at 99.99/99.95/99.9/99.95 → **99.79%**.

### etcd

| Thing | Number |
|---|---|
| Quorum | `floor(n/2) + 1` |
| Fault tolerance | 3 members → 1 · 5 → 2 · 7 → 3 |
| Default `--quota-backend-bytes` | 2 GiB |
| Recommended maximum db size | **8 GiB** |
| WAL fsync p99 target | **< 10 ms** |
| Backend commit p99 target | < 25 ms |
| Peer RTT target | < 50 ms (ideally < 10 ms) |
| Heartbeat / election defaults | 100 ms / 1000 ms (ratio 1:10) |
| `--max-request-bytes` | 1.5 MiB |
| apiserver compaction interval | 5 min |
| Memory budget | ≈ 3× db size |

### Cluster limits (upstream-tested)

| Dimension | Limit |
|---|---|
| Nodes | 5,000 |
| Pods | 150,000 |
| Containers | 300,000 |
| Pods per node | 110 default / 256 hard |
| Max object size | 1 MiB |

### Timing defaults

| Thing | Default |
|---|---|
| Node heartbeat (Lease renew) | 10 s |
| `--node-monitor-grace-period` | 40 s |
| Eviction `tolerationSeconds` (not-ready/unreachable) | 300 s |
| `terminationGracePeriodSeconds` | 30 s |
| HPA sync period | 15 s |
| HPA tolerance | **10%** |
| HPA `scaleDown` stabilisation | 300 s |
| HPA `scaleUp` stabilisation | 0 s |
| Leader election lease / renew / retry | 15 s / 10 s / 2 s |
| `progressDeadlineSeconds` | 600 s |
| CFS period | 100 ms |
| Cluster Autoscaler scan | 10 s |
| CA `scale-down-unneeded-time` | 10 min |
| CA utilisation threshold | 0.5 |

### AWS EKS

| Thing | Number |
|---|---|
| EKS control-plane SLA | **99.95%** — a term in your serial dependency math |
| Control-plane cost | ~$0.10/hour/cluster (~$73/month) |
| Standard version support | ~14 months, then **extended support at a higher rate** |
| Default max pods | `(ENIs × (IPs per ENI − 1)) + 2` — e.g. m5.large = **29** |
| With prefix delegation | a **/28 (16 IPs)** per slot — m5.large reaches the 110 kubelet cap |
| Usable IPs in a /24 subnet | ~251 — exhausted by roughly a 5-node cluster at 50 pods |
| Common secondary pod CIDR | `100.64.0.0/10` (CGNAT space) |
| IMDS hop limit to block pods | **1** |
| AWS-reserved IPs per subnet | **5** (a /24 yields 251 usable) |
| VPC peering | **non-transitive**; ~125 peerings per VPC |
| S3 / DynamoDB gateway endpoints | **free** — always create them |
| Spot interruption notice | **2 minutes** (rebalance recommendation comes earlier) |
| EC2 node ready time | 45 s – 3 min; image pull is usually the largest term |
| EC2 service quotas | counted in **vCPUs**, per account per region; raising them is a support ticket |
| Savings Plan commitment target | the **p5 of hourly usage** (the floor), not the average |

### Serving and delivery

| Thing | Number |
|---|---|
| Fast CI gate target | **< 5 minutes** — below this developers stay in flow |
| Lead time (commit → prod) | < 1 day |
| Change failure rate | < 15% |
| Sidecar memory cost | 50–200 MB **per pod** — compute it for your fleet before choosing |
| LLM scale-down window | 10–15 min (every scale-up pays minutes of model load) |
| GPU headroom for KV cache | **10–15%** — OOM is a crash, not degradation |
| `startupProbe` for large models | `failureThreshold` allowing **up to 20 minutes** |

### GPU and ML

| Thing | Number |
|---|---|
| GPU request granularity | **Integers only**; `requests` must equal `limits` |
| MIG instances per GPU | up to **7** (A100/H100 class) |
| Default `/dev/shm` in a container | **64 MiB** — far too small for NCCL/DataLoader |
| Recommended `/dev/shm` for training | 16–64 GB, memory-backed `emptyDir` |
| CPU / RAM per GPU (training) | 4–8 cores / 64–128 GB |
| LLM weights at fp16 | ≈ `params × 2 bytes` (7B ≈ 14 GB, 70B ≈ 140 GB) **plus KV cache** |
| Checkpoint interval | every 10–30 min |
| Notebook idle cull | 2 h |
| Unmanaged GPU fleet utilisation | **15–30%** |
| Model load time (large models) | minutes → `startupProbe failureThreshold` ≥ 60 |
| XIDs meaning hardware failure | **48, 63, 64, 79** |

### Version skew

| Component | Max offset below the API server |
|---|---|
| controller-manager, scheduler | 1 minor |
| **kubelet** | **3 minors** |
| kubectl | ±1 minor |

Never skip a minor version. Control plane upgrades before kubelets, always.

### Sizing rules of thumb

| Rule | Value |
|---|---|
| CPU request | p90 of observed usage + 20% |
| Memory request **and** limit | max observed working set + 25% |
| Surviving one zone of three | **×1.5 capacity** |
| Target cluster utilisation | 70% |
| Prometheus memory | a few KB per active series |
| CoreDNS replicas | ~1 per 256 cores or 8 nodes; min 2 |

---

## D.2 Glossary

**PrivateLink** — exposes a single service, one-way, to a consumer VPC. Needs no CIDR
coordination and **works across overlapping address space** — the smaller blast radius when the
requirement is "team A calls team B's API" rather than network reachability.

**Transit Gateway** — a hub providing transitive routing between many VPCs and on-premises, with
route tables that can enforce trust-zone segmentation at the backbone layer.

**VPC peering** — a 1:1, **non-transitive** connection between two VPCs with non-overlapping
CIDRs. Three VPCs need three peerings; ten need 45.

**Gateway endpoint** — a VPC endpoint for S3 or DynamoDB with **no hourly or per-GB charge**.
Should exist in every VPC; it removes image-layer and object traffic from NAT billing.

**ENI (Elastic Network Interface)** — an AWS virtual NIC. On EKS the VPC CNI gives pods real VPC
IPs from ENIs, so the instance type's ENI and IP-per-ENI limits cap pods per node.

**IRSA (IAM Roles for Service Accounts)** — EKS workload identity via OIDC federation: the
ServiceAccount token is exchanged for AWS credentials. Trust policies are per-cluster, which is
what makes it awkward across a fleet.

**EKS Pod Identity** — the newer EKS workload-identity mechanism: an agent plus a
`(cluster, namespace, serviceaccount)` → role association, with a generic reusable trust policy.

**Prefix delegation** — assigning a /28 of IPs per ENI slot instead of a single address,
dramatically raising pods-per-node on EKS.

**ApplicationSet** — an Argo CD controller that *generates* Applications from a data source
(list, cluster, git, matrix, pull request). With `RollingSync`, it is how a cell-based fleet gets
progressive rollout rather than simultaneous updates.

**AppProject** — Argo CD's tenancy boundary: which repos a team may deploy from, to which
clusters and namespaces, and which resource kinds they may create. The `default` project allows
everything.

**Library chart** — a Helm chart of type `library` that renders nothing and only exports named
templates. Where org-wide conventions belong so raising the baseline is one version bump.

**Sync wave** — an integer annotation ordering Argo CD's apply phases (negatives first). CRDs at
−10, namespace scaffolding at −5, workloads at 0, routing at 5.

**`ignoreDifferences`** — tells Argo CD which fields another controller legitimately owns (HPA
replicas, injected sidecars), preventing a permanent `OutOfSync` fight.

**Ambient mesh** — a sidecar-less service mesh: a node-level agent provides mTLS for every pod,
with optional per-namespace L7 proxies. Removes the per-pod memory cost and the pod-restart
upgrade churn of sidecars.

**Continuous batching** — adding and retiring sequences from a running batch each decode step
rather than one forward pass per request. The largest single throughput win in LLM serving,
often 10–20×.

**`envtest`** — a test harness running etcd and kube-apiserver **only**. No kubelet, so **pods
never run**. Ideal for CRD and controller logic; useless for "does my app start" — use `kind`.

**KV cache** — per-sequence attention state held in GPU memory. Scales with **batch × context
length**, and usually decides serving concurrency more than the model weights do.

**Preview environment** — a complete, running environment created per pull request and destroyed
when it closes. The highest-value developer-experience pattern available.

**Prefix-aware routing** — routing requests that share a prompt prefix to the same replica so
its KV cache is reused rather than recomputed. A large TTFT win for chat and RAG.

**Confused deputy** — a component with legitimate authority induced by an attacker to use it on
their behalf. The core agent threat: injected instructions ride the agent's real credentials.

**Egress allowlist (domain-based)** — permitting outbound traffic only to named domains via an
explicit proxy. For agent sandboxes this is the primary security boundary, not a secondary one.

**Prompt injection** — attacker-controlled text in content the model reads, treated as
instruction. Mitigated structurally by narrow tools and credentials held outside the sandbox,
never by asking the model to refuse.

**Sandbox session** — one short-lived, single-use isolated environment per agent task. Never
reused between sessions.

**Tool server** — the trusted service that holds credentials and executes privileged actions on
an agent's behalf, validating every argument. The agent is an untrusted client of it.

**Warm pool** — pre-booted sandboxes held idle to remove cold-start latency; Chapter 7's balloon
pattern applied to sessions.

**Access mode** — how a volume may be mounted: RWO (one *node*), ROX, RWX (many nodes, needs
file storage), **RWOP** (exactly one pod — what single-writer databases actually need).

**CSI** — the Container Storage Interface. A controller plugin provisions and attaches; a node
plugin stages and mounts. Knowing which owns which step is how you debug a stuck volume.

**PITR (point-in-time recovery)** — restoring a database to an exact moment using archived
write-ahead logs plus a base backup. Beats volume snapshots, which are only crash-consistent.

**`reclaimPolicy`** — `Delete` (the default) destroys the underlying volume when the PVC is
deleted; `Retain` keeps it. Use `Retain` for anything you would miss.

**`volumeBindingMode`** — `Immediate` provisions a volume before the pod is scheduled, pinning it
to a zone and causing the classic "volume node affinity conflict" deadlock.
`WaitForFirstConsumer` waits for the scheduler and is almost always correct.

**Concept drift** — the input→output relationship has changed, so a model that was accurate
becomes wrong even though its inputs still look normal. Detected only against ground truth.

**Continuous batching** — serving many LLM requests by adding and retiring sequences from a
running batch each step, rather than one forward pass per request. The largest single throughput
win in LLM serving.

**Data drift** — live inputs no longer resemble the training distribution. Detected without
ground truth (PSI, KL divergence).

**Device plugin** — a DaemonSet that advertises a non-CPU resource (GPUs, FPGAs, RDMA NICs) to
the kubelet as an **extended resource**: integer-only, no overcommit.

**DCGM** — NVIDIA's data-centre GPU manager; its exporter is the standard GPU metrics source.

**Finalizer** — a string on an object that blocks deletion until a controller removes it. Used
to clean up state **outside** the cluster; a classic cause of namespaces stuck `Terminating`.

**Gang scheduling** — admitting all pods of a job together or none, so a multi-GPU job cannot
hold a partial allocation forever.

**GR_ENGINE_ACTIVE** — the fraction of time the GPU's compute engine was genuinely busy. The
honest utilisation number, as opposed to `GPU_UTIL`.

**Kueue** — Kubernetes-native job queueing: holds Jobs `suspend: true` until quota and a full
gang allocation are available; supports cohorts, borrowing and reclaim.

**MIG (Multi-Instance GPU)** — hardware partitioning of one GPU into up to 7 instances with
dedicated SMs, memory and bandwidth. **Real isolation**, unlike time-slicing.

**Operator** — a custom controller plus a CRD, encoding operational knowledge about a specific
workload as a reconciliation loop.

**Reconcile** — the function an operator runs to drive observed state toward declared state.
Must be idempotent, non-blocking, and safe to call at any time.

**Server-Side Apply (SSA)** — declaring only the fields you own, with the API server tracking
per-field ownership. Eliminates read-modify-write conflicts between controllers.

**Time-slicing (GPU)** — advertising one physical GPU as N schedulable units. **No memory or
fault isolation** — an oversubscription trick, not an isolation mechanism.

**Time-to-first-token (TTFT)** — the LLM latency SLI that reflects perceived responsiveness;
request duration is misleading because it scales with output length.

**Training/serving skew** — a feature computed differently offline and online. The most common
cause of "it worked offline and failed in production".

**XID error** — an NVIDIA driver-reported GPU fault. 48/63/64/79 indicate hardware failure and
should cordon the node.

**Allocatable** — node capacity minus `kubeReserved`, `systemReserved` and eviction thresholds.
What the scheduler can actually use.

**AdminNetworkPolicy (ANP)** — cluster-admin network rules evaluated before namespaced
NetworkPolicies; tenants cannot override them.

**APF (API Priority and Fairness)** — per-flow concurrency control in the API server. Classifies
requests via FlowSchemas into PriorityLevelConfigurations so one client cannot starve others.

**Bin-packing** — fitting pods onto as few nodes as possible. The efficiency goal that opposes
blast-radius goals.

**Blast radius** — how much breaks when one thing fails.

**bbolt** — the embedded B+tree key-value store etcd writes its materialised state into.

**Burn rate** — how fast an error budget is being consumed relative to sustainable.

**Cell** — a complete, independent, replaceable copy of the stack, sized so losing one is
survivable. The unit of scaling and of progressive rollout.

**CFS throttling** — the kernel freezing a cgroup's threads once it exhausts its CPU quota in a
100 ms period. Invisible in average CPU graphs; brutal in p99 latency.

**Compaction (etcd)** — discarding superseded MVCC revisions. Frees space *inside* the db file;
does not shrink the file.

**Defragmentation (etcd)** — rebuilding the db file to return freed space to the filesystem.
Blocks the member while it runs.

**EndpointSlice** — the scalable representation of a Service's backends (≤100 endpoints each).

**Error budget** — `1 − SLO`, expressed as allowed failure. The currency of reliability
decisions.

**Failure domain** — a unit whose components fail together: node, rack, zone, region, cluster,
**software version**.

**GitOps** — declarative desired state in Git, pulled and continuously reconciled by an in-cluster
agent.

**Informer** — a client-side cache fed by a watch. The correct way for any controller to read
Kubernetes state.

**Learner (etcd)** — a non-voting member that replicates the log. Always add new members as
learners first.

**Level-triggered** — acting on observed vs desired state rather than on events. Why a dropped
event causes delay, not corruption.

**MVCC** — multi-version concurrency control. Every etcd write creates a new global revision;
`resourceVersion` is that revision.

**NOSPACE alarm** — etcd's response to exceeding the backend quota. Makes the cluster read-only
until compaction, defrag, and `alarm disarm`.

**PDB (PodDisruptionBudget)** — limits **voluntary** disruption (drains, autoscaler scale-down).
Does nothing for node crashes.

**PLEG** — the kubelet's Pod Lifecycle Event Generator. Its latency is the health signal for
dense nodes.

**PSA (Pod Security Admission)** — built-in namespace-level enforcement of `privileged`,
`baseline` or `restricted` pod security standards.

**QoS class** — Guaranteed / Burstable / BestEffort, derived from requests and limits.
Determines eviction order under node pressure.

**Quorum** — `floor(n/2)+1` etcd members. Without it, no writes.

**Raft** — the consensus algorithm etcd uses: leader election, log replication, quorum commit.

**ReadIndex** — the mechanism by which an etcd member serves a linearizable read without a disk
write, by confirming the commit index with the leader.

**RED** — Rate, Errors, Duration. The service-level metric triad.

**RPO / RTO** — Recovery Point Objective (how much data you can lose) / Recovery Time Objective
(how long recovery may take).

**RuntimeClass** — selects the container runtime (runc, gVisor, Kata) and declares its overhead.

**SLI / SLO / SLA** — Indicator (the measurement) / Objective (your internal target) / Agreement
(the contractual promise, always looser than the SLO).

**SPIFFE / SVID** — a universal workload identity standard and the short-lived credential it
issues.

**Static pod** — a pod the kubelet runs from a local manifest directory with no API server.
How the control plane bootstraps itself.

**Tail sampling** — deciding whether to keep a trace *after* seeing the whole thing, so you keep
errors and slow requests rather than a random sample.

**Taint / toleration** — a node repels pods unless they explicitly tolerate the taint. How
capacity is reserved.

**Topology spread constraint** — a scheduling rule that balances pods across a topology key
(zone, hostname). Preferred over pod anti-affinity for spreading.

**USE** — Utilisation, Saturation, Errors. The resource-level metric triad.

**VAP (ValidatingAdmissionPolicy)** — CEL-based admission validation evaluated inside the API
server, with no webhook and no network hop.

**WAL (Write-Ahead Log)** — etcd's append-only durability log. Every write fsyncs here before it
is acknowledged; its latency is your cluster's write-latency floor.

**Watch cache** — the API server's in-memory cache per resource type, fed by one etcd watch, which
serves most reads without touching etcd.

**Workload identity** — a pod's ServiceAccount token, federated to external systems so no static
credentials are stored anywhere.

---

## D.3 The whole book on one page

```mermaid
flowchart TB
    subgraph TRUTH["THE SOURCE OF TRUTH"]
        GIT[("Git<br/>desired state")]
        ETCD[("etcd<br/>declared state · Raft · MVCC<br/>Ch. 03")]
    end
    subgraph BRAIN["THE BRAIN — convergence, not serving"]
        API["kube-apiserver<br/>authn → authz → admission → audit<br/>Ch. 01 · 04 · 10 · 11"]
        CTL["Controllers + scheduler<br/>level-triggered reconciliation"]
    end
    subgraph MUSCLE["THE MUSCLE — this is what serves users"]
        KUBELET["kubelet + runtime<br/>Ch. 02 · 09"]
        POD["Pods<br/>requests · limits · probes · lifecycle<br/>Ch. 06 · 07"]
        NET["Dataplane + DNS + ingress<br/>Ch. 05"]
    end
    subgraph SEE["SEEING AND PROVING IT"]
        OBS["Metrics · logs · traces<br/>Ch. 12"]
        SLO["SLOs · error budgets · chaos<br/>Ch. 13"]
    end
    GIT -->|"GitOps agent pulls<br/>Ch. 14"| API
    API <--> ETCD
    API --> CTL --> API
    API -->|"watch"| KUBELET --> POD --> NET
    NET -->|"user traffic — survives a dead control plane"| USERS["Users"]
    POD --> OBS --> SLO
    SLO -.->|"error budget policy gates change"| GIT
    ETCD -.->|"snapshot + PKI, offsite"| BAK[("Backups<br/>tested restores")]
```

**Read it as three claims:**
1. **Git and etcd hold state; everything else is a loop.** If you can rebuild from Git plus data
   backups, most disasters become a provisioning exercise.
2. **The brain converges; the muscle serves.** Users depend on the bottom row. Anything that
   puts the top row into the request path is an availability bug (Ch. 13 §13.3).
3. **The right-hand column is what lets you make a promise.** Without SLOs and tested failure
   drills, an availability number is a wish.

---

## D.4 The twenty rules, condensed

1. The control plane is a convergence dependency, not a serving dependency. Keep it out of the
   request path.
2. A dead control plane does not stop running traffic — if it does, you have a bug.
3. Never let two etcd members share a failure domain.
4. etcd on dedicated local NVMe, fsync p99 < 10 ms. Everything else is downstream of this.
5. A backup you have not restored is not a backup.
6. Never issue client certificates to humans — Kubernetes cannot revoke them.
7. Encrypt etcd at rest, then rewrite existing Secrets.
8. Default-deny network policy, and always ship the DNS allow in the same commit.
9. A namespace is not a security boundary against a determined attacker.
10. Set requests on everything. Nothing runs BestEffort.
11. Memory request equals memory limit. Omit CPU limits on latency-sensitive services.
12. A liveness probe must never check a dependency.
13. `preStop: sleep 15` fixes most deploy-time 502s.
14. Scale up fast, scale down slowly.
15. Redundancy only helps if the failures are uncorrelated.
16. Serial dependencies multiply — compute the number before promising it.
17. Change is the dominant cause of outages, so roll everything out progressively with automatic
    abort.
18. Alert on symptoms a user feels, with a runbook, or do not alert at all.
19. An untested failover does not work.
20. If teams route around your platform, the platform has failed — regardless of its uptime.

### Eleven more, for Parts VII–XII

26. Absence of evidence is not evidence of absence — "nothing in the logs" usually means the
    failing path was never instrumented.
27. Kubernetes orchestrates storage; it does not provide durability. That comes from the
    storage system underneath.
28. A snapshot shares fate with the volume it came from. It is fast rollback, not a backup.
29. Helm installs `crds/` once and never upgrades them. Manage CRDs outside the chart.
30. On managed Kubernetes you lose the etcd restore path — object-level backups stop being
    optional.
31. Overlapping CIDRs cannot be peered, routed or merged — the plan you make on day one is
    the one you live with.
32. An agent runs code nobody reviewed, so the sandbox — not admission control — is the boundary.
33. Treat every model output as untrusted input, including the tool calls it asks you to make.
34. `envtest` has no kubelet — pods never run there. Use `kind` when it must actually start.
35. Never autoscale inference on GPU utilisation; scale on queue depth.
36. Never enable STRICT mTLS mesh-wide on day one — probes and scrapers break first.

### Five more, for Part VI

21. An operator's `Reconcile` will be called again — if calling it twice creates two of
    something, you have a bug that only appears under load.
22. Use `ownerReferences` for cleanup; use finalizers only for state outside the cluster.
23. A GPU allocated to an idle pod is unavailable to everyone else — utilisation management
    *is* the job.
24. Time-slicing is oversubscription, not isolation. MIG is isolation.
25. A broken microservice returns 500s and pages you; a broken model returns confident, wrong
    answers and pages nobody.
