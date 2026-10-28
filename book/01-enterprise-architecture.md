# Chapter 01 — Enterprise Architecture

> **Objective:** understand Kubernetes as a *distributed database with a reconciliation loop
> attached*, so that every later decision — scaling, isolation, availability — follows from
> how the machine actually works rather than from folklore.

---

## 1.1 The one-sentence model

> **Kubernetes is a replicated key-value store (etcd) fronted by a validating, authorising,
> versioned REST API, around which independent controllers spin level-triggered reconciliation
> loops that drive real-world state toward declared state.**

Everything else is detail. Internalise that sentence and the rest of the system becomes
derivable:

- If it is **declared**, it lives in etcd, and etcd's limits are your platform's limits.
- If it **converges**, there is a controller watching, and controller lag is a real SLI.
- If it is **level-triggered**, a missed event is not fatal — but a missed *resync* is slow.
- If something is **not in etcd** (e.g. actual container state on a node), it is reconstructed
  by a reporting loop (kubelet → API server), and that path has its own latency and failure modes.

### Level-triggered vs edge-triggered — why it matters

Edge-triggered systems act on *events* ("pod deleted"). If the event is lost, the system is
permanently wrong. Kubernetes is **level-triggered**: controllers act on *observed state vs
desired state*, re-derived on every sync. A dropped watch event causes a delay, not corruption,
because the informer re-lists and resyncs.

**Consequence for operators:** when a controller "misses" something, the fix is almost never to
replay an event; it is to make the controller re-observe (restart it, or wait for the resync
period). This is also why Kubernetes tolerates API server restarts so gracefully.

---

## 1.2 Control plane and data plane

```mermaid
flowchart TB
    subgraph CP["CONTROL PLANE (the brain — stateful, quorum-bound)"]
        direction TB
        API["kube-apiserver<br/>auth · admission · validation · watch cache"]
        ETCD[("etcd cluster<br/>Raft · MVCC · the single source of truth")]
        SCHED["kube-scheduler<br/>filter → score → bind"]
        KCM["kube-controller-manager<br/>~40 built-in controllers"]
        CCM["cloud-controller-manager<br/>LB · routes · node lifecycle"]
        API <--> ETCD
        SCHED --> API
        KCM --> API
        CCM --> API
    end

    subgraph DP["DATA PLANE (the muscle — stateless, horizontally scalable)"]
        direction TB
        KUBELET["kubelet<br/>PLEG · syncLoop · probes · eviction"]
        CRI["containerd / CRI-O<br/>→ runc / gVisor / Kata"]
        PROXY["kube-proxy or eBPF dataplane<br/>Service VIP → endpoint"]
        CNI["CNI plugin<br/>Calico / Cilium / Flannel"]
        CSI["CSI driver<br/>attach · mount · snapshot"]
        KUBELET --> CRI
        KUBELET --> CNI
        KUBELET --> CSI
    end

    subgraph EXT["EXTENSION PLANE (your platform's actual value)"]
        ADM["Admission webhooks<br/>Kyverno · Gatekeeper · VAP"]
        OPS["Operators / CRDs<br/>databases · tenancy · certs"]
        AGG["Aggregated APIs<br/>metrics.k8s.io · custom.metrics"]
    end

    KUBELET -->|"watch pods bound to me"| API
    PROXY -->|"watch EndpointSlices"| API
    API --> ADM
    OPS --> API
    API --> AGG
```

| Property | Control plane | Data plane |
|---|---|---|
| State | Stateful (etcd) | Stateless (rebuildable) |
| Scaling | **Vertical first**, then careful horizontal | Horizontal, nearly linear |
| Failure blast radius | Whole cluster | One node's workloads |
| Quorum-bound | Yes (etcd) | No |
| Acceptable to lose briefly | Yes — running pods keep serving | No — traffic drops |

### The most important architectural fact in this book

> **A dead control plane does not stop running traffic.**

If every API server and all of etcd disappears, pods already running keep running, kube-proxy
keeps the Service VIPs programmed with whatever EndpointSlices it last saw, and traffic keeps
flowing. What you lose is **change**: no scheduling, no rollouts, no scale-out, no endpoint
updates, no self-healing, no node-failure recovery, no new certificates, no HPA.

This single fact shapes your availability strategy (Ch. 13): the control plane is a
*convergence* dependency, not a *serving* dependency. The engineering goal is to keep it out of
your application's request path — and to notice when something has sneakily put it there
(in-path admission webhooks, a sidecar that calls the API on every request, a DNS setup that
depends on the API server being reachable).

---

## 1.3 The anatomy of one API request

You cannot tune, secure, or debug what you cannot trace. This is the full path of a single
`kubectl apply -f deployment.yaml`.

```mermaid
sequenceDiagram
    participant C as Client (kubectl)
    participant LB as Load balancer / VIP
    participant API as kube-apiserver
    participant APF as Priority & Fairness
    participant W as Admission webhooks
    participant E as etcd (Raft)
    participant WC as Watch cache
    participant CTL as Controllers

    C->>LB: HTTPS POST /apis/apps/v1/.../deployments
    LB->>API: TLS terminate at apiserver (mTLS or bearer token)
    Note over API: 1. AUTHENTICATION<br/>x509 · bearer/OIDC · SA token · webhook
    Note over API: 2. AUTHORIZATION<br/>RBAC (+Node, ABAC, webhook) — ordered union
    API->>APF: 3. FLOW CONTROL — classify into PriorityLevel/FlowSchema
    APF-->>API: admit or 429 with Retry-After
    Note over API: 4. MUTATING ADMISSION (built-in, then webhooks)<br/>defaulting · sidecar injection · Kyverno mutate
    Note over API: 5. SCHEMA VALIDATION (OpenAPI) + object validation
    Note over API: 6. VALIDATING ADMISSION<br/>VAP (CEL, in-process) then webhooks
    API->>E: 7. Txn: compare modRevision, then put
    E->>E: Raft append → quorum ack → apply to bbolt → fsync WAL
    E-->>API: success + new revision N
    API->>WC: 8. Update watch cache at revision N
    WC-->>CTL: 9. WATCH event to every informer
    CTL->>API: 10. Deployment ctrl → ReplicaSet → Pods ... (repeat 1–9 each time)
    API-->>C: 201 Created
```

### Cost accounting for that path

| Stage | Typical cost | What makes it explode |
|---|---|---|
| Authentication | <1 ms (x509/SA) · 5–50 ms (OIDC first time) | Unreachable OIDC issuer; no JWKS caching |
| Authorization | <1 ms (RBAC is in-memory) | Thousands of Roles/Bindings; authz webhooks |
| APF | <0.1 ms | Misclassified flows starving a priority level |
| Mutating webhooks | **5–500 ms, serialised per object** | Slow/remote webhook, `failurePolicy: Fail`, broad `rules` |
| etcd write | **2–20 ms** (one fsync + quorum RTT) | Slow disk, cross-AZ/-region peers, large objects |
| Watch fan-out | O(number of watchers) | 5k nodes × every pod = the classic meltdown |

**Pattern:** keep webhooks narrow (`objectSelector`, `namespaceSelector`, exact `rules`),
co-located, replicated, and with a `timeoutSeconds` of 5 or less. Prefer
**ValidatingAdmissionPolicy** (CEL, evaluated in-process, GA since 1.30) over a network webhook
whenever the rule can be expressed in CEL — it removes an entire network hop and an entire
availability dependency from your write path.

**Anti-pattern:** a cluster-wide `failurePolicy: Fail` mutating webhook with a single replica.
That is a single pod that can stop *all* writes to the cluster, including the writes needed to
reschedule the webhook itself. This is the most common self-inflicted total outage in enterprise
Kubernetes.

---

## 1.4 Reads: the watch cache and why it saves you

Most API traffic is **reads**, and most reads never touch etcd.

- The API server maintains a **watch cache** per resource type, populated by a single etcd watch.
- `GET`/`LIST` with `resourceVersion=0` (the default for informers on start) is served from
  cache — cheap.
- `LIST` with no `resourceVersion` requests a **quorum read** — it goes to etcd and is expensive.
- Since 1.31, **consistent reads from cache** (`ConsistentListFromCache`) let the API server
  serve strongly-consistent lists from the watch cache by checking etcd's current revision with a
  cheap `RangeRequest`, dramatically reducing etcd load on large clusters.
- **Streaming list** (`WatchList`, beta 1.32) replaces one giant 100 MB `LIST` response with a
  stream of objects, cutting API server memory spikes that used to OOM control planes on restart.

**Pattern:** every custom controller must use an **informer** (shared cache + watch), never a
polling loop. A controller that does `client.List()` every 10 seconds across 50k pods is an
outage generator.

**Diagnostic:** `apiserver_cache_list_total` vs `etcd_request_duration_seconds` tells you how
much of your read load is actually reaching etcd. If a new controller shipped and etcd
latency doubled, look for an uncached lister.

---

## 1.5 Cluster topology patterns

The single biggest architectural choice in an enterprise is **how many clusters**.

### Pattern A — One big cluster per environment

```
prod-cluster  (500 nodes, 60 teams, 2000 namespaces)
```

| Pros | Cons |
|---|---|
| Highest utilisation / lowest cost | Single blast radius for upgrades and control-plane faults |
| One place to apply policy | etcd and API server become the scaling ceiling |
| Simple service discovery | Soft tenancy only; noisy CRDs affect everyone |
| Fewer things to patch | A bad webhook or CRD takes down 60 teams |

### Pattern B — Cluster per tenant / business unit

| Pros | Cons |
|---|---|
| Hard isolation, independent upgrades | Expensive: 3 control-plane nodes × N clusters |
| Small blast radius | Fleet management becomes the hard problem |
| Per-tenant version choice | Cross-cluster service discovery needed |

### Pattern C — Cell-based architecture (the enterprise default for scale)

```mermaid
flowchart TB
    GTM["Global traffic manager<br/>(DNS / anycast / global LB)"]
    subgraph R1["Region A"]
        C1["Cell A1<br/>cluster · 150 nodes"]
        C2["Cell A2<br/>cluster · 150 nodes"]
    end
    subgraph R2["Region B"]
        C3["Cell B1<br/>cluster · 150 nodes"]
        C4["Cell B2<br/>cluster · 150 nodes"]
    end
    MGMT["Management cluster<br/>ArgoCD · Thanos/Mimir · Vault · Keycloak · fleet CRDs"]
    GTM --> C1 & C2 & C3 & C4
    MGMT -.->|"GitOps reconcile"| C1 & C2 & C3 & C4
```

**The rule:** a cell is a *complete, independent, replaceable copy* of the stack, sized so that
losing one is survivable. Capacity is added by adding cells, not by growing a cell past its
tested limit. Upgrades roll cell by cell. This is how you get both scale **and** blast-radius
control, and it is the only topology in which "99.99%" is a defensible claim (Ch. 13).

**Sizing heuristic:** cap a cell at the point where (a) etcd stays comfortably under ~8 GB,
(b) a full control-plane restart recovers in minutes not tens of minutes, and (c) losing the
cell costs less than `1/N` of total capacity where you have `N+2` cells. In practice, most
enterprises land at **100–300 nodes per cell**.

### Decision table

| If you have… | Choose |
|---|---|
| <50 nodes, one team, one environment | A — one cluster, with namespaces |
| Regulated workloads needing hard isolation (PCI, PHI) | B — separate clusters, separate etcd, separate PKI |
| >300 nodes or an availability target above three nines | C — cells |
| Mixed trust levels on shared hardware | A or C **plus** sandboxed runtimes (Ch. 09) |

**Anti-pattern:** "we'll start with one cluster and split later." Splitting is a migration
project with DNS, identity, storage, and stateful-data components. Decide the topology before
the second team onboards; build fleet tooling (Ch. 14) from day one even if the fleet is size 1.

---

## 1.6 Environment and fleet layout

```
┌──────────────────────────────────────────────────────────────┐
│ MANAGEMENT / HUB CLUSTER  (never runs tenant workloads)       │
│  · ArgoCD (fleet-wide app-of-apps)                            │
│  · Identity: Keycloak / OIDC issuer                           │
│  · Secrets: Vault (+ cluster-local ESO agents)                │
│  · Observability: Thanos / Mimir / Loki / ClickHouse           │
│  · Policy source of truth, image registry, SBOM / attestations │
│  · Cluster API / provisioner controllers                       │
└──────────────────────────────────────────────────────────────┘
        │ GitOps (pull) — never push credentials downward
        ▼
  dev-*        staging-*          prod-cell-01..N
  (loose)      (prod-identical)   (locked, change-controlled)
```

**Rules that save you later:**

1. **Staging must be prod-identical in topology**, not in size. Same CNI, same CSI, same
   admission policies, same identity provider, same ingress stack, same Kubernetes minor
   version — one node pool instead of twenty is fine. Divergence here is where incidents are
   born.
2. **Pull, don't push.** Each cluster's GitOps agent pulls its own desired state. A hub that
   holds kubeconfigs for every prod cluster is a single credential that compromises the fleet.
3. **The management cluster is production.** It needs the same HA, backup, and on-call rigour as
   anything else, because losing it means losing your ability to change the fleet.
4. **No tenant workloads on the hub.** The moment an app team deploys to it, its upgrade cadence
   becomes a negotiation.

---

## 1.7 Failure domains

A failure domain is any unit whose loss correlates. Design so that **no single domain holds a
quorum or a majority of any replica set**.

```mermaid
flowchart TD
    REGION["Region — correlated by: power grid, network backbone, cloud control plane"]
    REGION --> AZ1["AZ 1"] & AZ2["AZ 2"] & AZ3["AZ 3"]
    AZ1 --> R1["Rack 1"] --> N1["Node"] --> P1["Pod"]
    AZ2 --> R2["Rack 2"] --> N2["Node"] --> P2["Pod"]
    AZ3 --> R3["Rack 3"] --> N3["Node"] --> P3["Pod"]
```

| Domain | Standard label | What correlates inside it |
|---|---|---|
| Container | — | Process crash, OOM of one container |
| Pod | — | Shared netns/cgroup; one node |
| Node | `kubernetes.io/hostname` | Kernel panic, kubelet bug, disk full, drain |
| Rack / fault domain | `topology.kubernetes.io/zone` (bare metal: a custom label) | ToR switch, PDU |
| Availability zone | `topology.kubernetes.io/zone` | Power, cooling, local network |
| Region | `topology.kubernetes.io/region` | Backbone, cloud regional services |
| **Cluster** | — | **etcd, API server, CNI config, CRDs, admission policies, the upgrade** |
| **Software version** | — | A bad image, a bad chart, a bad kernel — rolls through *everything* unless you stage it |

The last two rows are the ones enterprises forget. Spreading pods across three AZs inside one
cluster does **nothing** for a corrupted CRD, a bad admission policy, or a botched upgrade. The
version domain is why progressive, cell-by-cell rollout (Ch. 14) is an availability control, not
a convenience.

**Hard rules:**
- etcd members: **odd count**, one per AZ, never two members in one failure domain.
- A 2-AZ deployment of a 3-member etcd cluster **cannot survive losing the AZ that holds two
  members**. Three AZs or accept the loss — there is no third option.
- Application replicas: `topologySpreadConstraints` with `maxSkew: 1` across zones, plus a PDB
  (Ch. 07, 13).

---

## 1.8 Scale limits worth knowing

Upstream-tested limits for a single cluster (Kubernetes ≥1.31):

| Dimension | Supported limit | What actually bites first |
|---|---|---|
| Nodes | 5,000 | etcd write load from node heartbeats; watch fan-out |
| Pods total | 150,000 | API server memory; scheduler throughput |
| Pods per node | 110 (default kubelet cap), 256 hard | CNI IPAM, cgroup/PID pressure, image pulls |
| Containers | 300,000 | kubelet PLEG latency on dense nodes |
| Services | ~10,000 | iptables rule count → use IPVS or eBPF |
| Secrets/ConfigMaps watched per node | — | Each mounted object is a watch; thousands → API load |

**These are not targets.** Most enterprises should stop far below them, because the *recovery
time* of a large cluster (Ch. 13) grows faster than its capacity. A 5,000-node cluster whose
control plane needs 25 minutes to re-sync after a restart cannot hold a 4-minute monthly error
budget.

**The real limit is the one you have tested.** Run a `kube-burner`/`clusterloader2` density test
at your intended size once, record the API server p99 latency, etcd fsync p99, and scheduler
throughput, and make *that* your documented ceiling.

---

## 1.9 Architecture decision record template

Every one of these choices should be written down once, with the reasoning, so the next engineer
does not relitigate it. Keep ADRs in the GitOps repo next to the manifests they justify.

```markdown
# ADR-00X: <decision>
Status: proposed | accepted | superseded by ADR-00Y
Date: YYYY-MM-DD

## Context
What forces are at play? Scale, compliance, team structure, existing investment.

## Decision
The choice, stated actively: "We will run three etcd members, one per AZ, on dedicated NVMe."

## Consequences
Positive, negative, and what this forecloses. Include the operational cost.

## Alternatives considered
What was rejected and the specific reason — usually a number.
```

Minimum ADR set before production: cluster topology (1.5), etcd placement (Ch. 03), CNI choice
(Ch. 05), identity provider (Ch. 11), tenancy model (Ch. 09), upgrade strategy (Ch. 14).

---

## 1.10 Chapter checklist

- [ ] The control plane is not in the application serving path (no in-path webhooks or API calls).
- [ ] Topology (single / per-tenant / cells) is decided and recorded as an ADR.
- [ ] etcd members sit in distinct failure domains, odd count.
- [ ] A management/hub cluster exists and runs no tenant workloads.
- [ ] GitOps is pull-based; no hub-held prod credentials.
- [ ] Staging matches prod in topology and versions.
- [ ] Every admission webhook has `failurePolicy`, scope, timeout and replica count reviewed.
- [ ] A tested scale ceiling is documented, not an aspirational one.

**Next:** [Chapter 02 — Cluster Setup and Bootstrap](02-cluster-setup-and-bootstrap.md)
