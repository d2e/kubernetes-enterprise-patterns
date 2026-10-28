# Chapter 13 — Engineering for 99.99% Availability

> **Objective:** understand what four nines actually costs, where it is won and lost, and how to
> build a system whose availability you can *defend with arithmetic* rather than hope.

---

## 13.1 The arithmetic

| SLO | Downtime / year | / month | / week | What it means operationally |
|---|---|---|---|---|
| 99% | 3.65 days | 7.2 h | 1.68 h | A long outage per month is survivable |
| 99.9% | 8.77 h | 43.8 min | 10.1 min | Humans can respond manually |
| **99.95%** | 4.38 h | 21.9 min | 5.04 min | Manual response barely fits |
| **99.99%** | **52.6 min** | **4.38 min** | **1.01 min** | **No human is fast enough. Recovery must be automatic** |
| 99.999% | 5.26 min | 26 s | 6 s | Failures must be *invisible*, not recovered from |

> **The defining fact of 99.99%:** your entire monthly budget is **4 minutes 23 seconds**.
> A single human-paged incident — detect (2 min) + acknowledge (3 min) + diagnose (10 min) +
> fix (10 min) — consumes **five months of budget in one event**.
>
> **Therefore: four nines is not an operations target. It is an architecture target.** The
> system must survive failures without anyone noticing, and the pager exists for things that
> already failed over successfully.

### What this implies, concretely

| Requirement | Because |
|---|---|
| Automatic failover, measured in **seconds** | Humans cannot act inside a 4-minute budget |
| **No single points of failure** anywhere in the serving path | One SPOF caps you at its own availability |
| Redundancy across **failure domains**, not just instances | Correlated failure defeats instance redundancy |
| **Changes rolled out progressively** with automatic abort | Change is the dominant cause of outages |
| Degradation instead of failure | Partial service consumes less budget than none |
| Dependencies that are ≥99.99% **or** bypassable | §13.2 |

---

## 13.2 Dependency math: where availability is actually lost

### Serial dependencies multiply (and they multiply *down*)

```
Request → Gateway (99.99%) → Auth (99.95%) → App (99.9%) → Database (99.95%)

Total = 0.9999 × 0.9995 × 0.999 × 0.9995 = 0.9979  →  99.79%
     = 15.3 hours of downtime per year
```

**Four well-run components, each individually "highly available", produce a system that misses
three nines.** This is the most important and most ignored calculation in availability
engineering.

```mermaid
flowchart LR
    A["Gateway<br/>99.99%"] --> B["Auth<br/>99.95%"] --> C["App<br/>99.9%"] --> D["DB<br/>99.95%"]
    D --> E["TOTAL: 99.79%<br/>15.3 h/year"]
```

### Parallel redundancy multiplies *up* — but only if truly independent

```
Two independent replicas, each 99%:
  P(both down) = 0.01 × 0.01 = 0.0001  →  99.99% available

Two replicas on the SAME NODE, each 99%:
  Node failure takes both. Availability ≈ the node's availability. No gain whatsoever.
```

**Redundancy only helps to the extent the failures are uncorrelated.** This single sentence is
why Ch. 01 §1.7 (failure domains) and Ch. 07 §7.10 (topology spread) exist.

### Therefore: the three ways to actually reach 99.99%

| Strategy | How |
|---|---|
| **1. Remove dependencies from the critical path** | Make auth cacheable; make config static; fail open where safe |
| **2. Make each remaining dependency redundant across domains** | Multi-AZ replicas, multi-instance databases with fast failover |
| **3. Degrade instead of failing** | If recommendations are down, serve the page without them |

Strategy 1 is usually the cheapest and is almost always skipped. **Before adding redundancy,
ask whether the dependency needs to be in the request path at all.**

---

## 13.3 Mapping the critical path

```mermaid
flowchart TB
    U["User"] --> DNS["DNS"] --> GLB["Global LB"] --> REG["Region"]
    REG --> ING["Ingress / Gateway"] --> SVC["Service"] --> POD["Pods"]
    POD --> DB[("Database")]
    POD --> CACHE[("Cache")]
    POD --> EXT["External API"]
    POD -.->|"SHOULD NOT BE HERE"| K8S["kube-apiserver"]
    POD -.->|"SHOULD NOT BE HERE"| CFG["Config service at request time"]
```

For every component on this path, record four things:

| Component | Its SLA | Failure mode | Mitigation | Is it bypassable? |
|---|---|---|---|---|
| DNS | ? | Resolution failure | Multiple providers, long TTL on apex | No |
| Ingress | ? | All traffic lost | Multi-replica, multi-AZ, multi-instance LB | No |
| Database | ? | Writes fail | Replica + automatic failover | Reads, via cache |
| Cache | ? | Latency spike, DB overload | **Must degrade, not fail** | Yes |
| External API | Usually unknown | Timeout, 5xx | Circuit breaker, cached fallback | Should be |

**The audit that finds real problems:** for each component, ask *"if this is completely down for
10 minutes, what does the user see?"* If the answer is "an error page", it is on your critical
path and it caps your availability at its own.

### Hidden control-plane dependencies

From Ch. 01 §1.2: running pods survive a dead control plane. But these patterns secretly put it
back in your request path:

- An **in-path admission webhook** your app calls, or one that must run for a scale-up during a
  traffic spike.
- A sidecar that **fetches config from the API server on every request**.
- **Service discovery done via the Kubernetes API** instead of DNS/Service VIPs.
- An operator that must reconcile before new traffic can be served.
- **DNS that depends on the API server** being up to resolve (mitigated by NodeLocal DNSCache,
  Ch. 05 §5.6).

Find them by actually testing it: block the API server from a node and see what breaks (§13.7).

---

## 13.4 MTTR is half the equation

```
Availability = MTBF / (MTBF + MTTR)
```

You can improve availability by failing less often (MTBF) or recovering faster (MTTR). **MTTR is
usually the cheaper lever**, and at four nines it is the only one that works.

```mermaid
flowchart LR
    F["Failure occurs"] --> D["DETECT"] --> A["ALERT/decide"] --> M["MITIGATE"] --> V["VERIFY"]
    D -.->|"seconds, automated"| D
    M -.->|"seconds, automated"| M
```

| Phase | Manual | **Automated** | How to automate it |
|---|---|---|---|
| Detect | 1–5 min | **5–30 s** | Health checks, SLO burn alerts |
| Decide | 2–10 min | **0 s** | Pre-declared abort criteria |
| Mitigate | 5–30 min | **10–60 s** | Auto-rollback, failover, load shedding |
| Verify | 5 min | **30 s** | Automated post-conditions |
| **Total** | **13–50 min** | **< 2 min** | |

**Automation that directly buys availability:**

| Automation | Removes |
|---|---|
| Readiness probes + endpoint removal (Ch. 06) | Traffic to broken pods — **seconds, free** |
| Automatic canary abort (Ch. 06 §6.8) | The dominant cause of outages: bad deploys |
| Pod/node auto-replacement | Manual node remediation |
| Automatic database failover | The longest manual step in most incidents |
| Circuit breakers (§13.5) | Cascading failure from a slow dependency |
| Load shedding | Total collapse under overload |
| **Pre-provisioned capacity** (Ch. 07 §7.9) | Waiting minutes for nodes during a spike |

---

## 13.5 Resilience patterns in the application

Infrastructure redundancy cannot save an application that collapses when a dependency slows down.

### Timeouts — the one nobody sets

**Every network call needs a timeout.** Without one, a slow dependency exhausts your thread or
connection pool, and your healthy service becomes unavailable because something else got slow.

```
Rule: timeout < the caller's timeout, all the way up the chain.
  user → gateway (30s) → service A (10s) → service B (3s) → DB (1s)
```

If an inner timeout exceeds an outer one, the outer caller gives up while the inner work
continues — you burn capacity on requests nobody is waiting for.

### Retries — necessary, and dangerous

```
retry_delay = min(cap, base × 2^attempt) × random(0.5, 1.5)   ← JITTER IS MANDATORY
```

| Rule | Why |
|---|---|
| **Exponential backoff with jitter** | Synchronised retries are a self-inflicted DDoS |
| **Cap total attempts (2–3)** | Retries multiply load exactly when the system is weakest |
| **Only retry idempotent operations** | Otherwise you double-charge the customer |
| **Retry budget** (e.g. max 10% of requests) | Stops a retry storm from tripling load |
| **Never retry at every layer** | 3 layers × 3 retries = 27× amplification |

> **The retry storm is the classic Kubernetes cascading failure:** a dependency slows → every
> caller retries → load triples → the dependency falls over → retries continue → nothing
> recovers even after the original cause is fixed. Backoff, jitter and retry budgets are what
> break the loop.

### Circuit breakers

```
CLOSED (normal) ──[error rate > 50% over N requests]──> OPEN (fail fast, no calls made)
   ^                                                        │
   └──[probe succeeds]── HALF-OPEN <──[cool-down elapsed]────┘
```

Failing fast protects **both** sides: your threads are not blocked waiting, and the struggling
dependency gets the quiet it needs to recover. A service mesh gives you this without touching
application code (Ch. 05 §5.7).

### Load shedding and graceful degradation

```
When saturated, reject the LOWEST-VALUE work immediately, with a cheap 429.
  Keep: checkout, payments, authentication
  Shed: recommendations, analytics events, non-essential enrichment
```

Serving 70% of users perfectly beats serving 100% of users a timeout. Load shedding must be
*cheap* — a shed request should cost microseconds, or the shedding itself becomes the overload.

### Bulkheads

Separate connection pools, thread pools and even node pools per dependency, so that one slow
downstream cannot consume all the resources that other requests need. The name comes from ship
compartments: a breach floods one compartment, not the hull.

---

## 13.6 Error budgets and burn-rate alerting

```
Error budget (30 days, 99.99%) = 0.01% of requests = 4 min 19 s of total unavailability
```

### Multi-window, multi-burn-rate alerts

A burn rate of 1 consumes the budget exactly over the SLO window. Higher burn rates must page
sooner.

| Burn rate | Budget consumed | Long window | Short window | Action |
|---|---|---|---|---|
| **14.4×** | 2% in 1 hour | 1 h | 5 m | **Page** |
| **6×** | 5% in 6 hours | 6 h | 30 m | **Page** |
| **3×** | 10% in 1 day | 1 d | 2 h | Ticket |
| **1×** | 10% in 3 days | 3 d | 6 h | Ticket |

```yaml
- alert: ErrorBudgetBurnFast
  # Both windows must agree: the long one proves it's real, the short one proves it's ONGOING
  expr: |
    (service:errors:ratio_rate1h{service="checkout"}  > 14.4 * 0.0001)
      and
    (service:errors:ratio_rate5m{service="checkout"}  > 14.4 * 0.0001)
  for: 2m
  labels: { severity: page }
```

**Why two windows:** the long window avoids paging on a momentary blip; the short window ensures
you stop paging once the problem is over (a 1-hour window alone keeps firing for an hour after
recovery).

### The error budget policy — the part that changes behaviour

Write it down, get it agreed by engineering *and* product, before you need it:

```markdown
## Error budget policy — checkout service (SLO 99.99% monthly)

- Budget remaining > 50%:  normal velocity. Ship freely.
- Budget remaining < 50%:  all changes require canary + automated analysis.
- Budget remaining < 25%:  only reliability work and critical security fixes ship.
- Budget EXHAUSTED:        feature freeze until the budget recovers. Mandatory
                           postmortem with reliability action items prioritised
                           above roadmap work.
- Two consecutive months exhausted: the SLO or the architecture is wrong. Formal review.
```

This converts reliability from an argument into a **pre-agreed rule**, which is the entire point.

---

## 13.7 Testing availability: chaos and game days

> **An untested failover does not work.** That is not cynicism; it is the consistent observed
> result. Treat any untested recovery path as broken until proven otherwise.

### Progression

| Level | Experiment | What it proves |
|---|---|---|
| 1 | Kill a pod | Replicas + probes + endpoint removal work |
| 2 | Drain a node | PDBs are correct and do not deadlock (Ch. 06 §6.11) |
| 3 | **Fail an entire zone** | Topology spread and capacity headroom are real |
| 4 | Inject latency/errors in a dependency | Timeouts, retries, circuit breakers work |
| 5 | **Kill the control plane** | Applications truly do not depend on it (§13.3) |
| 6 | Exhaust a resource (CPU, memory, disk, PIDs) | Limits and eviction behave as designed |
| 7 | Network partition between zones | Split-brain handling, etcd quorum behaviour |
| 8 | **Restore etcd from backup** | Your RTO is a measured number, not a guess |
| 9 | Expire a certificate deliberately | Renewal automation and alerting work |
| 10 | Lose a region | DR plan is real |

```yaml
# Example: a zone-failure experiment, run during business hours with everyone watching
apiVersion: chaos-mesh.org/v1alpha1
kind: PodChaos
metadata: { name: zone-a-failure }
spec:
  action: pod-kill
  mode: all
  selector:
    nodeSelectors: { topology.kubernetes.io/zone: us-east-1a }
  duration: "10m"
```

### Game day discipline

1. **Announce it.** A surprise outage during an unrelated incident is reckless.
2. **Write the hypothesis first**: "We expect error rate to stay under 0.1% and latency p99 under
   500 ms when zone A is lost."
3. **Define the abort condition** and who can call it.
4. **Start in staging**, then production during low traffic, then production at peak. Teams that
   never reach step three never find the real problems.
5. **Every surprise becomes an action item.** The value of a game day is the list it produces.

**Run them on a schedule**, not when someone remembers. Quarterly, minimum.

---

## 13.8 Multi-region: when four nines needs it

A single region can realistically deliver **~99.95%**. Pushing to 99.99% within one region means
removing *every* regional single point of failure — including the cloud provider's own regional
services, which you do not control.

| Pattern | RTO | RPO | Cost | Complexity |
|---|---|---|---|---|
| Single region, multi-AZ | min–hours (region loss) | 0 within region | 1× | Low |
| **Active/passive, warm standby** | 5–30 min | seconds–minutes | ~1.5× | Medium |
| **Active/active, regional affinity** | **seconds** | 0 for local, async cross-region | ~2× | **High** |
| Active/active, globally consistent | seconds | 0 | 2×+ | Very high — needs a global database |

**The hard part is never the compute. It is the data.**

```mermaid
flowchart TB
    subgraph R1["Region A — active"]
        A1["Cluster"] --> DB1[("Primary DB")]
    end
    subgraph R2["Region B — active"]
        A2["Cluster"] --> DB2[("Replica / regional primary")]
    end
    GLB["Global LB: latency or geo routing<br/>+ health-based failover"] --> A1 & A2
    DB1 <-->|"async replication<br/>→ RPO > 0, conflict risk"| DB2
```

| Decision | Consequence |
|---|---|
| Synchronous cross-region replication | RPO = 0, but every write pays the inter-region RTT (Ch. 03 §3.2) |
| Asynchronous replication | Fast writes, but **data loss on failover** equal to replication lag |
| Regional data partitioning (users pinned to a home region) | Both fast and consistent — but cross-region users are harder |
| **Never stretch an etcd or quorum cluster across regions** | Ch. 03 — this is a reliability *anti*-pattern |

**Pattern: one Kubernetes cluster per region (Ch. 01 cells), never one cluster spanning regions.**
Global routing sits above the clusters; replication sits below them.

---

## 13.9 Change management: the dominant cause of outages

Industry postmortems consistently attribute the majority of outages to **changes** — deploys,
config changes, certificate changes, infrastructure updates. Hardware failure is a minor
contributor by comparison, because we already engineered for it.

```mermaid
flowchart LR
    C["Change"] --> S1["1. Staging<br/>automated test suite"]
    S1 --> S2["2. One cell / canary cluster<br/>bake 24h"]
    S2 --> S3["3. 5% of production cells"]
    S3 --> S4["4. 25%"]
    S4 --> S5["5. 100%"]
    S2 -.->|"SLO regression"| RB["AUTOMATIC ROLLBACK"]
    S3 -.-> RB
```

**Rules that buy availability directly:**

1. **Progressive everything.** Not just app deploys — config, policies, node images, Kubernetes
   versions, CNI upgrades. If it is in Git, it rolls out in stages.
2. **Bake time between stages.** Many bugs only appear under a daily traffic cycle. One hour of
   canary does not find a memory leak.
3. **Automatic rollback on SLO regression**, with criteria written before the deploy.
4. **Freeze windows** for genuinely high-risk periods — but understand that long freezes create
   large, risky batches. Small, frequent, reversible changes are safer than rare, large ones.
5. **Changes must be reversible.** A database migration that cannot roll back is a change that
   cannot be aborted; use expand/contract migrations so schema and code deploy independently.
6. **One change at a time** during high-risk windows, so attribution is unambiguous.

---

## 13.10 The 99.99% scorecard

Score honestly. Any "No" in the first section caps you below four nines.

### Architecture — must all be Yes
- [ ] No single point of failure anywhere in the serving path.
- [ ] Every stateful component has automatic failover, **tested**.
- [ ] Replicas spread across ≥3 failure domains with hard topology constraints.
- [ ] Capacity headroom survives losing a full zone (the `Z/(Z−1)` multiplier, Ch. 08 §8.7).
- [ ] Applications survive a complete control-plane outage — **demonstrated by test**.
- [ ] Every critical-path dependency is ≥99.99% or bypassable/degradable.
- [ ] Serial dependency math has been computed and meets the target.

### Change
- [ ] Progressive rollout across cells with bake time.
- [ ] Automatic rollback on SLO regression, criteria pre-declared.
- [ ] Config, policy, node images and Kubernetes versions all roll progressively.
- [ ] Every change is reversible; migrations use expand/contract.

### Detection and recovery
- [ ] SLO-based burn-rate alerting (multi-window).
- [ ] MTTD < 1 minute, automated.
- [ ] Automated mitigation for the top failure modes.
- [ ] Every paging alert has a tested runbook.

### Resilience
- [ ] Timeouts on every network call, decreasing down the chain.
- [ ] Retries with exponential backoff, jitter and a retry budget.
- [ ] Circuit breakers on all external dependencies.
- [ ] Load shedding by request value under saturation.
- [ ] Graceful degradation paths defined and tested.

### Verification
- [ ] Zone failure tested in production within the last quarter.
- [ ] etcd restore tested within the last quarter, with a measured RTO (Ch. 03).
- [ ] Game days on a schedule; every surprise becomes an action item.
- [ ] Error budget policy agreed, published, and actually enforced.

---

## 13.11 The honest conclusion

**99.99% is achievable. It is not cheap, and it is not an operations problem.**

It requires: multi-domain redundancy at every layer (≈1.5–2× infrastructure cost), automatic
recovery everywhere, progressive delivery with automated abort, disciplined dependency
management, and continuous verification through chaos testing.

The most common failure is **claiming 99.99% while running a single-AZ database with manual
failover.** The arithmetic in §13.2 does not negotiate: your availability is the product of your
dependencies, and no amount of Kubernetes configuration repairs a dependency chain that cannot
deliver the number.

**Ask the question before you promise the number:** *for which specific user journeys, measured
how, is four nines worth 2× the infrastructure cost and a permanent engineering tax?* For a
payment path, obviously yes. For an internal reporting dashboard, obviously not. Set different
SLOs for different journeys and spend the money where it buys something.

**Next:** [Chapter 14 — Platform Operations and DR](14-platform-operations-and-dr.md)
