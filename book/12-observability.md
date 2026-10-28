# Chapter 12 — Observability

> **Objective:** answer three questions fast — *is it broken?*, *is it my fault?*, *what
> changed?* Observability is not "install Prometheus and Grafana". It is a deliberate design
> with a cardinality budget, a signal hierarchy, and alerts that only fire when a human must act.

---

## 12.1 The signals and what each is for

| Signal | Answers | Cost | Cardinality risk |
|---|---|---|---|
| **Metrics** | "Is it broken? How broken? Since when?" | Low, constant | **High — the main failure mode** |
| **Logs** | "What exactly happened to this request?" | High, scales with volume | Medium (index cardinality) |
| **Traces** | "Where in the call graph did the latency come from?" | High (sampled) | Low (usually sampled) |
| **Profiles** | "Which function is burning the CPU/memory?" | Medium | Low |
| **Events** | "What did Kubernetes decide and why?" | Low | Low, but high churn (Ch. 03) |

```mermaid
flowchart LR
    M["METRICS<br/>alert fires: checkout error rate 12%"]
    T["TRACES<br/>exemplar → a slow span in payment-gateway"]
    L["LOGS<br/>that trace's logs: connection pool exhausted"]
    P["PROFILES<br/>goroutines blocked on a mutex"]
    M -->|"drill in"| T -->|"correlate by trace_id"| L -->|"if it's in-process"| P
```

**The design rule:** metrics tell you *that* and *when*; traces tell you *where*; logs tell you
*why*. Make them navigable — metrics carry **exemplars** linking to a trace ID, logs carry the
**trace ID** as a field, and both carry the same `service.name`. Without that linkage you have
three disconnected tools and a slow incident.

---

## 12.2 What to measure: RED and USE

**RED — for every service** (the request-handling view):

| | Metric |
|---|---|
| **R**ate | Requests per second |
| **E**rrors | Failed requests per second (and as a proportion) |
| **D**uration | Latency distribution — p50, p90, **p99** |

**USE — for every resource** (the capacity view):

| | Metric |
|---|---|
| **U**tilisation | % of time the resource was busy |
| **S**aturation | Queue depth / waiting work |
| **E**rrors | Error count |

```promql
# RED, from a standard HTTP histogram
sum by (service) (rate(http_requests_total[5m]))
sum by (service) (rate(http_requests_total{code=~"5.."}[5m]))
  / sum by (service) (rate(http_requests_total[5m]))
histogram_quantile(0.99, sum by (le, service) (rate(http_request_duration_seconds_bucket[5m])))
```

> **Measure saturation, not just utilisation.** 100% CPU utilisation with no queue is a
> perfectly efficient system. 60% utilisation with a growing queue is a system about to fall
> over. Queue depth, connection-pool waits, and CFS throttling (Ch. 07 §7.2) are the signals
> that predict failure; utilisation alone does not.

---

## 12.3 The metrics stack

```mermaid
flowchart TB
    subgraph SRC["Sources"]
        APP["Applications<br/>(/metrics, OTel SDK)"]
        CAD["cAdvisor (in kubelet)<br/>container CPU/memory/network"]
        NE["node-exporter (DaemonSet)<br/>node CPU, disk, network, filesystem"]
        KSM["kube-state-metrics<br/>OBJECT state: replicas, conditions, phases"]
        CP["Control plane<br/>apiserver · etcd · scheduler · kubelet"]
    end
    PROM["Prometheus<br/>scrape · rules · 2h TSDB blocks · alerting"]
    LTS["Long-term storage<br/>Thanos / Mimir / Cortex (object storage)"]
    AM["Alertmanager<br/>group · inhibit · silence · route"]
    GRAF["Grafana"]
    SRC --> PROM --> LTS
    PROM --> AM
    LTS --> GRAF
    PROM --> GRAF
```

**Know which component gives you what** — people reach for the wrong one constantly:

| Component | Provides | Does **not** provide |
|---|---|---|
| **metrics-server** | Live CPU/memory for `kubectl top` and HPA | History. It is **not** a monitoring system |
| **cAdvisor** (in kubelet) | Actual container resource usage | Object state |
| **kube-state-metrics** | Desired/observed object state (replicas, phases, conditions) | Usage |
| **node-exporter** | Node OS-level metrics | Container attribution |

The pair you will use most: `kube_deployment_spec_replicas` vs
`kube_deployment_status_replicas_available` (kube-state-metrics) for "is the deployment healthy",
and `container_memory_working_set_bytes` (cAdvisor) for "is it about to be OOMKilled".

### Long-term storage

Prometheus is intentionally a single-node, short-retention system. For an enterprise:

| Need | Solution |
|---|---|
| Retention beyond ~15 days | Thanos / Mimir / Cortex on object storage |
| Global view across clusters | Thanos Query fan-out, or Mimir multi-tenant ingest |
| HA without gaps | Two identical Prometheus replicas + dedup at query time |
| Downsampling for year-long dashboards | Thanos compactor (5m and 1h resolutions) |

**Pattern:** Prometheus per cluster for scraping, alerting and short-term queries (fast, and it
keeps working when the network to the hub is down); remote-write or sidecar-ship to central
storage for the fleet view and long retention.

**Critical property: alerting must stay local.** If alert evaluation happens centrally, a
network partition means you stop being told that you have a network partition.

---

## 12.4 Cardinality — the thing that kills monitoring systems

```mermaid
flowchart LR
    M["http_requests_total"] --> L1["× 5 methods"] --> L2["× 10 statuses"] --> L3["× 50 endpoints"]
    L3 --> L4["× 100 pods"] --> S["= 250,000 series<br/>from ONE metric"]
    L4 -.->|"someone adds user_id"| BOOM["× 500,000 users<br/>= 125,000,000,000 series<br/>💥 the system dies"]
```

```
Active series = metric names × label values (multiplied together)
```

```promql
http_requests_total{method, status, endpoint, pod}
  methods: 5
  statuses: 10
  endpoints: 50
  pods: 100
  = 250,000 series — from ONE metric
```

Now someone adds `user_id` as a label and the system dies.

**Never use as a label:** user ID, request ID, trace ID, email, session ID, full URL path with
IDs in it, timestamps, container ID, raw error messages. Anything unbounded belongs in **logs or
traces**, never in a metric label.

```promql
# Find your worst offenders
topk(20, count by (__name__)({__name__=~".+"}))     # which metrics have the most series
topk(10, count by (job) ({__name__=~".+"}))          # which jobs produce the most
```

```yaml
# Drop high-cardinality labels at scrape time — the earlier the cheaper
metricRelabelings:
- action: labeldrop
  regex: "(id|uuid|user_id|request_id|container_id)"
- action: drop
  sourceLabels: [__name__]
  regex: "(go_gc_.*|promhttp_metric_handler_requests_in_flight)"   # noise nobody queries
```

**Budget it.** Decide an active-series budget per cluster (say 2 million), monitor
`prometheus_tsdb_head_series`, and alert at 80%. Budget a few KB of RAM per active series: 2
million series is roughly 8–16 GB of Prometheus memory before you count queries.

**Use recording rules** for anything queried on a dashboard repeatedly — pre-computing a
dashboard's expensive expression once per interval is far cheaper than recomputing it for every
viewer:

```yaml
groups:
- name: slo-recordings
  interval: 30s
  rules:
  - record: service:http_request_errors:ratio_rate5m
    expr: |
      sum by (service) (rate(http_requests_total{code=~"5.."}[5m]))
        / sum by (service) (rate(http_requests_total[5m]))
```

---

## 12.5 Logging

### Rules for applications

1. **Log to stdout/stderr.** Never to files inside the container — the kubelet already captures,
   rotates and exposes the stream, and files inside a container are lost and fill the disk.
2. **Structured JSON**, one object per line. Unstructured logs cannot be queried; multi-line
   stack traces must be emitted as a single object.
3. **Include correlation fields** on every line: `trace_id`, `span_id`, `service.name`,
   `k8s.pod.name`, `tenant`.
4. **Never log secrets, tokens, PII, or full request bodies.** This is the most common
   compliance finding in log reviews.
5. **Use levels honestly.** If everything is INFO, nothing is. DEBUG should be togglable at
   runtime, not a redeploy.

```json
{"ts":"2026-10-28T09:14:22.441Z","level":"error","service":"checkout",
 "trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","msg":"payment gateway timeout",
 "upstream":"payments-api","duration_ms":3004,"order_id_hash":"a91f..."}
```

### The pipeline

```mermaid
flowchart LR
    POD["Pod stdout"] --> CRI["CRI log files<br/>/var/log/pods/..."]
    CRI --> AGENT["Agent DaemonSet<br/>(Vector / Fluent Bit / OTel Collector)"]
    AGENT --> PROC["Enrich: k8s metadata<br/>Parse · redact · sample · drop"]
    PROC --> STORE["Store<br/>Loki · ClickHouse · OpenSearch"]
    STORE --> UI["Query UI"]
```

```yaml
# kubelet: bound what a single container can write — a noisy pod otherwise fills the node disk
containerLogMaxSize: 50Mi
containerLogMaxFiles: 3
```

**Cost control, in order of effectiveness:**
1. **Drop at the agent**, not at the store. Health-check access logs, debug chatter, and
   successful readiness probes are usually 60–80% of volume and are never queried.
2. **Sample** high-volume success paths; keep **100% of errors**.
3. **Tiered retention:** 7 days hot and searchable, 90 days in object storage, 1 year compressed
   archive for compliance.
4. **Charge it back** to teams. Log volume is invisible until someone owns the bill, at which
   point it halves.

| Store | Model | Good at | Weak at |
|---|---|---|---|
| **Loki** | Index labels only, grep the rest | Cheap storage, Kubernetes-native labels | Full-text search at scale |
| **ClickHouse** | Columnar SQL | **Fast analytics over huge volumes**, cheap, flexible | More to operate yourself |
| **OpenSearch/Elastic** | Inverted index | Rich full-text search | Expensive at scale; cluster operations |

---

## 12.6 Tracing

```yaml
# OpenTelemetry Collector: the right default — apps speak OTLP, the collector routes everywhere
receivers:
  otlp: { protocols: { grpc: {}, http: {} } }
processors:
  k8sattributes: {}                     # enrich with namespace/pod/node/deployment
  tail_sampling:
    decision_wait: 10s
    policies:
    - name: errors
      type: status_code
      status_code: { status_codes: [ERROR] }      # keep 100% of failed traces
    - name: slow
      type: latency
      latency: { threshold_ms: 1000 }             # keep 100% of slow traces
    - name: baseline
      type: probabilistic
      probabilistic: { sampling_percentage: 1 }   # keep 1% of everything else
  batch: {}
exporters:
  otlp/tempo: { endpoint: tempo:4317 }
```

**Tail sampling is the key decision.** Head sampling (decide at the start, randomly) throws away
most of the traces you actually want. Tail sampling buffers the whole trace, then keeps it if it
errored or was slow — so you keep **100% of interesting traces and 1% of boring ones**.

**Instrumentation strategy:**
1. **Auto-instrumentation first** (OTel agents/operators) — gets you HTTP, gRPC and DB spans
   across the whole estate for almost no engineering effort.
2. **Manual spans** only for business-meaningful operations ("reserve inventory", "charge card").
3. **Propagate context everywhere**, including through queues and async workers — a trace that
   stops at the message broker is half a trace.

---

## 12.7 Alerting: the discipline, not the tooling

> **Every alert that pages a human must represent a situation that (a) a user is experiencing or
> will soon experience, and (b) a human can do something about, right now.**

Everything else is a dashboard, a ticket, or deleted.

| Alert on | Not on |
|---|---|
| **Symptoms** — error rate, latency, SLO burn | Causes — "CPU is 85%" |
| User-visible unavailability | A single pod restarting |
| Error-budget burn rate (Ch. 13) | Every threshold crossing |
| Capacity exhaustion with lead time | Transient spikes |
| Things that will not self-heal | Things Kubernetes fixes in 30 seconds |

### The two-tier model

```yaml
groups:
- name: service-slo
  rules:
  # PAGE: fast burn — the error budget is being consumed 14.4× faster than sustainable
  - alert: CheckoutErrorBudgetFastBurn
    expr: |
      service:http_request_errors:ratio_rate5m{service="checkout"} > (14.4 * 0.001)
        and
      service:http_request_errors:ratio_rate1h{service="checkout"} > (14.4 * 0.001)
    for: 2m
    labels: { severity: page }
    annotations:
      summary: "Checkout is burning its error budget 14.4x — 2% of the monthly budget in 1 hour"
      runbook_url: "https://runbooks.corp.com/checkout-errors"
      dashboard_url: "https://grafana.corp.com/d/checkout"

  # TICKET: slow burn — real, but nobody needs to wake up
  - alert: CheckoutErrorBudgetSlowBurn
    expr: |
      service:http_request_errors:ratio_rate6h{service="checkout"} > (6 * 0.001)
    for: 15m
    labels: { severity: ticket }
```

### From signal to human

```mermaid
flowchart TB
    SLI["SLI: error ratio, latency"] --> REC["Recording rule<br/>pre-computed every 30 s"]
    REC --> BURN{"Burn rate?"}
    BURN -->|"14.4× over 1 h AND 5 m"| PAGE["severity: page"]
    BURN -->|"6× over 6 h"| PAGE
    BURN -->|"3× or 1× slow burn"| TICK["severity: ticket"]
    BURN -->|"below threshold"| NONE["nothing — it's a dashboard"]
    PAGE --> AM["Alertmanager"]
    TICK --> AM
    AM --> GRP["group by alertname + cluster + service<br/>→ one incident = one notification"]
    GRP --> INH["inhibit: ClusterDown suppresses<br/>the 400 downstream alerts"]
    INH --> ROUTE{"route"}
    ROUTE -->|"page"| PD["Pager → human, with runbook URL"]
    ROUTE -->|"ticket"| JIRA["Backlog"]
```

### Alert hygiene

```yaml
# Alertmanager: group, inhibit, route — so one incident is one notification
route:
  group_by: ['alertname', 'cluster', 'service']
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
  - matchers: ['severity = page']
    receiver: pagerduty
  - matchers: ['severity = ticket']
    receiver: jira
inhibit_rules:
- source_matchers: ['alertname = ClusterDown']      # don't page 400 times for one cause
  target_matchers: ['severity =~ "page|ticket"']
  equal: ['cluster']
```

**Every alert must have:** an owner, a runbook URL, a dashboard URL, and a clear statement of
user impact in the summary. **An alert without a runbook is an alert nobody can action at 3 a.m.**

**Review alerts monthly** and delete any that: fired and required no action; never fired in a
year; or were silenced more than twice. Alert fatigue is a reliability risk in itself — a team
that ignores pages will ignore the real one.

---

## 12.8 Platform SLIs worth tracking

Beyond application SLOs, the platform itself has users (your developers) and should have SLIs:

| SLI | Target | Why it matters |
|---|---|---|
| API server availability (non-5xx) | 99.95% | The platform's front door |
| API server p99 latency (non-LIST) | < 1 s | Everything slows when this does |
| **Pod scheduling latency p99** | < 10 s | Developer-visible deploy speed |
| **Time from `git push` to running** | < 10 min | The metric developers actually feel |
| Node provisioning time p95 | < 5 min | Bounds autoscaling responsiveness |
| etcd fsync p99 | < 10 ms | The root health signal (Ch. 03) |
| DNS resolution success rate | > 99.99% | Failures here look like everything failing |
| Ingress availability | 99.99% | Shared, so failures are cluster-wide |
| **Certificate expiry margin** | > 14 days | Prevents a predictable, embarrassing outage |

---

## 12.9 Dashboards that work

**Three tiers, and no more:**

1. **Service overview** — one screen per service: RED metrics, SLO budget remaining, recent
   deploys annotated on the time axis, dependency health. This is the one you look at first.
2. **Drill-down** — per-endpoint latency, resource usage, errors by type, queue depths.
3. **Platform** — cluster capacity, control-plane health, etcd, node conditions.

| Do | Don't |
|---|---|
| Put the SLO on the service dashboard | Build 40 panels nobody reads |
| **Annotate deploys** on every chart | Omit the one thing that explains most incidents |
| Use percentiles (p50/p90/p99) | Use averages — they hide every outage |
| Link straight to logs and traces | Make engineers find the right tool manually |
| Generate dashboards as code | Hand-edit and lose them on an upgrade |

> **The single most valuable panel annotation is "a deploy happened here".** Most incidents
> correlate with a change. Wire your CD system to Grafana annotations and you will shorten
> every incident you have.

---

## 12.10 Observability cost control

Observability routinely reaches 10–30% of infrastructure spend. Control it deliberately:

| Lever | Typical saving | Risk |
|---|---|---|
| Drop unqueried metrics at scrape | 30–50% of series | Losing something you later want |
| Drop health-check/debug logs at the agent | 50–80% of log volume | None, if errors are kept |
| Tail-sample traces | 90–99% of trace volume | None — you keep the interesting ones |
| Shorter hot retention + object-storage tier | 60–80% of storage cost | Slower historical queries |
| Downsample old metrics | Large | Loss of fine granularity in old data |
| Per-team chargeback | **The biggest lever of all** | Requires attribution plumbing |

**Measure your own pipeline:** series count per team, log GB per team, trace spans per team.
Make it visible on a dashboard. Teams optimise what they can see is costing them money.

---

## 12.11 Chapter checklist

- [ ] RED metrics for every service; USE metrics for every resource.
- [ ] Saturation measured, not just utilisation (queues, pool waits, CFS throttling).
- [ ] Cardinality budget set, monitored, and enforced with relabel rules.
- [ ] Recording rules back every dashboard and SLO expression.
- [ ] Prometheus per cluster for alerting; central long-term storage for fleet views.
- [ ] Alert evaluation is local, so partitions are still detectable.
- [ ] Logs are structured JSON on stdout, with trace IDs, and no secrets or PII.
- [ ] Log agent drops and samples at the edge; retention is tiered.
- [ ] Traces use tail sampling: 100% of errors/slow, ~1% baseline.
- [ ] Metrics ↔ traces ↔ logs are navigable via exemplars and shared IDs.
- [ ] Every paging alert is symptom-based and has a runbook and an owner.
- [ ] Deploys are annotated on dashboards.
- [ ] Platform SLIs tracked, including time from commit to running.
- [ ] Observability cost attributed per team and reviewed.

**Next:** [Chapter 13 — Engineering for 99.99%](13-availability-engineering.md)
