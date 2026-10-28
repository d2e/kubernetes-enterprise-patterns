# Chapter 25 — Service Mesh in Depth

> **Objective:** Chapter 5 §5.7 answers *whether* to adopt a mesh. This chapter answers *how* —
> and is equally honest about the cost. A mesh is a distributed proxy fleet in your request
> path. Adopted well it gives uniform mTLS, resilience and observability; adopted carelessly it
> becomes the thing that takes production down.

---

## 25.1 What a mesh actually is

```mermaid
flowchart TB
    subgraph CP["Control plane"]
        XDS["Config server (xDS)<br/>service discovery · policy · routing"]
        CA["Mesh CA<br/>issues SPIFFE identities, rotates certs"]
    end
    subgraph DP["Data plane — where requests actually go"]
        P1["Proxy (service A)"] <-->|"mTLS"| P2["Proxy (service B)"]
        A["App A"] --> P1
        P2 --> B["App B"]
    end
    XDS -.->|"pushes config"| P1 & P2
    CA -.->|"issues SVIDs"| P1 & P2
```

**The control plane is not in the request path; the data plane is.** That single distinction
governs every failure mode in this chapter:

| If this breaks | Effect |
|---|---|
| **Control plane down** | Existing traffic keeps flowing on last-known config. **No new config, no new workloads admitted to the mesh, certs eventually expire** |
| **A proxy misconfigured** | That workload's traffic breaks — immediately |
| **Certificate rotation fails** | Traffic breaks when the current certs expire — a delayed, confusing outage |

> This mirrors Chapter 1 §1.2's control-plane/data-plane split exactly, and the same discipline
> applies: verify the mesh control plane is not a *serving* dependency, then make its failure a
> convergence problem rather than an outage.

---

## 25.2 Sidecar vs ambient — the architectural choice

```mermaid
flowchart LR
    subgraph SC["SIDECAR"]
        direction TB
        POD1["Pod<br/>app + proxy container<br/>(shares netns)"]
    end
    subgraph AM["AMBIENT / SIDECAR-LESS"]
        direction TB
        NODE["Node-level L4 agent<br/>mTLS + identity for every pod"]
        WP["Waypoint proxy (optional, per namespace)<br/>L7 policy, retries, traffic splitting"]
        NODE --> WP
    end
```

| | **Sidecar** | **Ambient / node-level** |
|---|---|---|
| Resource cost | **Per pod** — 50–200 MB and CPU **×** every pod | Per node, plus optional per-namespace L7 proxy |
| Latency added | ~2 hops per call (~0.5–2 ms) | L4 only: lower. L7 waypoint: similar to sidecar |
| Upgrade | **Restarts every pod** | Upgrade the node agent; pods untouched |
| Startup ordering | Needs native sidecars (Ch. 6 §6.5) | Not an issue |
| L7 features | Everywhere, always | Only where you deploy a waypoint |
| Maturity | Long-established | Newer — confirm feature coverage for your version |

**At 5,000 pods a sidecar fleet is 250 GB–1 TB of RAM doing nothing but proxying.** That is the
number that drives most ambient migrations, and it is worth computing for your own fleet before
choosing.

> **Recommendation for new adoption:** start with **mTLS only** — which ambient/L4 mode gives at
> the lowest cost — and add L7 proxies only for the specific namespaces that need traffic
> splitting, retries or per-route policy. Most teams discover that is a small subset.

---

## 25.3 mTLS: rolling it out without an outage

This is the highest-value thing a mesh does and the easiest to break. **Never jump straight to
strict.**

```mermaid
flowchart LR
    S1["1 · Install control plane<br/>no workloads enrolled"]
    S2["2 · Enrol namespaces<br/>proxies injected, mTLS PERMISSIVE"]
    S3["3 · Observe<br/>are any plaintext connections left?"]
    S4["4 · STRICT per namespace<br/>lowest-risk first"]
    S5["5 · STRICT mesh-wide"]
    S1 --> S2 --> S3 --> S4 --> S5
    S3 -.->|"plaintext still present"| S2
```

```yaml
# PERMISSIVE accepts both mTLS and plaintext — the migration mode.
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata: { name: default, namespace: team-payments }
spec:
  mtls: { mode: PERMISSIVE }
---
# Only after metrics prove no plaintext remains:
spec:
  mtls: { mode: STRICT }
```

```promql
# The query that gates step 4: is anything still arriving in plaintext?
sum by (destination_workload, destination_service) (
  rate(istio_requests_total{connection_security_policy!="mutual_tls",
                            reporter="destination"}[5m]))
```

**What breaks when you go strict, and why:**

| Breaks | Reason | Fix |
|---|---|---|
| Health checks from outside the mesh | Prober is not a mesh client | Exclude health ports, or use the mesh's prober rewriting |
| Prometheus scraping | Scraper may not be enrolled | Enrol it, or exempt the metrics port |
| Traffic from non-mesh workloads | DaemonSets, jobs, legacy pods | Enrol them or add a targeted `PERMISSIVE` exception |
| **Headless Services / StatefulSet peers** | Pod-to-pod addressing bypasses normal routing (Ch. 5 §5.3, Ch. 19) | Databases and quorum systems often need exemption |
| Non-HTTP protocols | Misdetected protocol | Name ports explicitly (`tcp-postgres`, `grpc-api`) |

> **Name your Service ports by protocol.** A port named `http` behaves completely differently
> from one named `tcp`. Unnamed or wrongly named ports cause the mesh to apply L7 handling to a
> binary protocol and produce baffling corruption. It is the single most common mesh
> onboarding bug.

**Identity is the real prize.** Once strict, every workload has a cryptographic identity
(Ch. 11 §11.4) and you can write authorization policy on *who*, not on IP:

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata: { name: checkout-callers, namespace: team-payments }
spec:
  selector: { matchLabels: { app: checkout } }
  action: ALLOW
  rules:
  - from: [{ source: { principals: ["cluster.local/ns/team-web/sa/frontend"] } }]
    to:   [{ operation: { methods: ["POST"], paths: ["/api/v1/checkout"] } }]
```

This is what NetworkPolicy (Ch. 5 §5.5) cannot express: NetworkPolicy says *where* traffic may
go; this says *who* may call *what*. Enterprises generally need both.

---

## 25.4 Resilience, and the danger of defaults

A mesh makes Chapter 13 §13.5's resilience patterns uniform and language-agnostic.

```yaml
apiVersion: networking.istio.io/v1
kind: DestinationRule
metadata: { name: checkout }
spec:
  host: checkout.team-payments.svc.cluster.local
  trafficPolicy:
    connectionPool:
      tcp:  { maxConnections: 200 }
      http: { http2MaxRequests: 1000, maxRequestsPerConnection: 0 }
    outlierDetection:            # circuit breaking: eject failing endpoints
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50     # NEVER 100 — see below
    loadBalancer:
      localityLbSetting:
        enabled: true            # prefer same-zone (Ch. 5 §5.3) — latency and cross-AZ cost
```

> **Two mesh defaults that cause outages:**
>
> 1. **Automatic retries.** Many meshes retry by default. Combined with application-level
>    retries you get the multiplication from Chapter 13 §13.5 — three layers × three attempts
>    is 27× load on a struggling dependency. **Set retries explicitly and only where they are
>    safe**, i.e. idempotent operations.
> 2. **`maxEjectionPercent: 100`.** Under a dependency-wide fault the mesh ejects every endpoint
>    and the service has nowhere to send traffic — turning a degradation into a total outage.
>    Cap it at 50%.

---

## 25.5 Observability — free signals, real cardinality risk

A mesh gives you RED metrics (Ch. 12 §12.2) for every service without touching application code,
plus a service dependency graph you did not have to draw.

**The cost is cardinality.** Default mesh metrics are labelled with source workload, destination
workload, namespace, response code, protocol and more. On a mesh with 500 services, cross-product
labelling produces millions of series — Chapter 12 §12.4's failure mode at scale.

```yaml
# Drop the dimensions nobody queries, at scrape time
metricRelabelings:
- action: labeldrop
  regex: "(source_version|destination_version|source_canonical_revision|request_protocol)"
- action: drop
  sourceLabels: [__name__]
  regex: "istio_(request|response)_bytes_bucket"     # histograms you never query
```

**Budget the mesh's series count explicitly** before enrolling the whole fleet, and watch
`prometheus_tsdb_head_series` during rollout. Doubling your Prometheus bill to get metrics for
services that already export their own is a bad trade.

---

## 25.6 Upgrades

Mesh upgrades touch every pod. This is the ongoing operational cost people underestimate.

```mermaid
flowchart LR
    I1["Install new control-plane REVISION<br/>alongside the old one"]
    I2["Move one namespace's revision tag<br/>to the new revision"]
    I3["Restart that namespace's pods<br/>→ they pick up the new proxy"]
    I4["Verify: error rate, latency, mTLS status"]
    I5["Repeat namespace by namespace"]
    I6["Remove the old revision"]
    I1-->I2-->I3-->I4-->I5-->I6
    I4 -.->|"regression"| ROLL["Move the tag back<br/>and restart — fast rollback"]
```

**Revision-based (canary) upgrades are the only safe pattern.** In-place control-plane upgrades
reconfigure every proxy simultaneously — a fleet-wide change with no rollback granularity.

| Rule | Why |
|---|---|
| Two revisions coexist during migration | Rollback is moving a label, not reinstalling |
| **Data-plane upgrade requires a pod restart** | Budget the churn; honour PDBs (Ch. 6 §6.11) |
| Namespace by namespace, lowest risk first | Chapter 13 §13.9's progressive rollout |
| Check control/data plane version skew support | Running a far-behind data plane is unsupported |
| **Ambient reduces this pain substantially** | Node agent upgrades do not restart workloads |

---

## 25.7 Debugging a mesh

The mesh makes every request traverse two extra proxies, so "it worked before we enrolled it"
is a real and frequent sentence.

```bash
# 1. Is the config valid and are proxies in sync? Start here, always.
istioctl analyze -n team-payments
istioctl proxy-status                      # SYNCED vs STALE for every proxy

# 2. What does THIS proxy actually believe?
istioctl proxy-config listeners deploy/checkout -n team-payments
istioctl proxy-config routes    deploy/checkout -n team-payments
istioctl proxy-config endpoints deploy/checkout -n team-payments   # empty = no backends
istioctl proxy-config secret    deploy/checkout -n team-payments   # certs present and valid?

# 3. Why was this specific request rejected?
kubectl logs deploy/checkout -c istio-proxy --tail=100 | grep -v ':15020'
#   RBAC: denied by AuthorizationPolicy   UF/UH: upstream failure/unhealthy
#   UO: overflow — circuit breaker open   NR: no route configured
```

| Symptom | Usual cause |
|---|---|
| 503 immediately after enrolment | Port not named by protocol (§25.3) |
| `RBAC: access denied` | AuthorizationPolicy is more restrictive than intended |
| Works pod-to-pod, fails via Service | Routing/listener config — check `proxy-config routes` |
| Intermittent failures after a deploy | Proxy `STALE` — control plane not pushing |
| Everything breaks at an exact time | **Certificate expiry** — rotation failed |
| App can't reach an external host | Egress policy, or `ServiceEntry` missing |
| Startup failures / races | App started before the proxy — use **native sidecars** (Ch. 6 §6.5) |

> **The response-flag codes in proxy access logs are the fastest diagnosis available** — `UO`
> tells you a circuit breaker opened, `NR` tells you no route matched. Teach the team to read
> them before they learn anything else about the mesh.

---

## 25.8 When not to adopt one

| You want | Lighter alternative |
|---|---|
| mTLS only | **eBPF CNI with transparent encryption**, or ambient L4 mode — no sidecars at all |
| Ingress traffic management | **Gateway API** at the edge (Ch. 5 §5.4) — no mesh needed |
| Golden-signal metrics | An eBPF observability agent gives most of it for far less |
| Retries and timeouts in one service | Fix the client library; a mesh is a large answer to a small question |
| Canary deployments | Gateway API weights + a progressive-delivery controller (Ch. 6 §6.8) |

**Adopt a mesh when you need *uniform* policy across many teams** — mTLS everywhere, consistent
L7 resilience, identity-based authorization — and the alternative is modifying dozens of
applications. Adopting one for observability alone is rarely worth the operational weight.

---

## 25.9 Anti-patterns

| Anti-pattern | Consequence |
|---|---|
| Enabling `STRICT` mTLS mesh-wide on day one | Breaks probes, scrapers, legacy and headless traffic simultaneously |
| Unnamed or mis-named Service ports | L7 handling applied to binary protocols; baffling corruption |
| Leaving default retries on | Retry multiplication (Ch. 13 §13.5) |
| `maxEjectionPercent: 100` | A degradation becomes a full outage |
| In-place control-plane upgrades | Fleet-wide change with no rollback granularity |
| Enrolling everything at once | No blast-radius control, and the cardinality bill arrives at once |
| Ignoring mesh metric cardinality | Prometheus cost doubles (Ch. 12 §12.4) |
| Sidecars without native-sidecar ordering | Startup races and Jobs that never complete (Ch. 6 §6.5) |
| Mesh as a substitute for NetworkPolicy | Different layers; you need both |
| Adopting a mesh to get dashboards | Enormous operational surface for a problem eBPF solves cheaply |

---

## 25.10 Chapter checklist

- [ ] The decision to adopt is recorded as an ADR with the specific capability needed.
- [ ] Sidecar vs ambient chosen with the per-pod memory cost actually computed for your fleet.
- [ ] mTLS rolled out `PERMISSIVE` → observe → `STRICT`, namespace by namespace.
- [ ] A metric query proves no plaintext remains before each `STRICT` cutover.
- [ ] **All Service ports named by protocol.**
- [ ] Probes, scrapers, headless Services and legacy workloads handled explicitly.
- [ ] Retries configured deliberately; never left on by default.
- [ ] `maxEjectionPercent` capped well below 100.
- [ ] Locality-aware load balancing on for multi-AZ (Ch. 5 §5.3).
- [ ] Mesh metric cardinality budgeted and relabelled before fleet-wide enrolment.
- [ ] Revision-based canary upgrades; rollback is moving a tag.
- [ ] Data-plane restart churn budgeted and PDB-safe.
- [ ] Control-plane failure tested — existing traffic must keep flowing.
- [ ] Certificate rotation monitored and alerted **before** expiry.
- [ ] Native sidecars used so startup ordering is deterministic.
- [ ] The team can read proxy response flags and run `proxy-config`.

**Next:** [Chapter 26 — Inference at Scale](26-inference-at-scale.md)
