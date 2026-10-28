# Chapter 14 — Platform Operations and Disaster Recovery

> **Objective:** run the platform as a product with a lifecycle — upgrades that are boring,
> backups that have been restored, capacity that is planned, costs that are attributed, and a
> team that is not woken up for things a machine should handle.

---

## 14.1 The platform is a product

| Product thinking | Project thinking (the failure mode) |
|---|---|
| Has users (developers) and measures their experience | Has tickets |
| Has a roadmap and deprecation policy | Has a go-live date |
| Golden paths: the easy way is the right way | Documentation nobody reads |
| Self-service with guardrails | A queue in front of the platform team |
| Versioned, with migration guides | Breaking changes announced in chat |
| Measured on adoption and lead time | Measured on uptime only |

**The platform's own SLIs** (from Ch. 12 §12.8), restated as the things your users feel:

| Metric | Target | What it tells you |
|---|---|---|
| Time from `git push` to running in prod | < 10 min | Is the paved road fast? |
| Time to onboard a new service | < 1 day | Is self-service real? |
| Time to provision a new environment | < 1 hour | Is it automated? |
| % of workloads on the golden path | > 90% | Are people routing around you? |
| Developer-reported friction (survey) | Trending down | The only honest signal |

> **If teams build their own workarounds, the platform has failed** — regardless of its uptime.
> Track the percentage of workloads using the paved road; a falling number is your most
> important alert.

---

## 14.2 Fleet management with GitOps

```
platform-gitops/
├── bootstrap/
│   └── root-app.yaml                    # the only thing ever applied by hand
├── clusters/
│   ├── prod-eu-cell-01/
│   │   ├── cluster-config.yaml          # size, zones, versions, endpoints
│   │   └── apps.yaml                    # which platform components, which versions
│   ├── prod-eu-cell-02/
│   └── staging-eu/
├── platform/                            # shared component definitions
│   ├── networking/ security/ observability/ identity/ storage/
├── tenants/
│   └── payments/                        # Tenant CRs (Ch. 09 §9.3)
└── policies/                            # cluster-wide policy as code
```

**Fleet rules:**

| Rule | Why |
|---|---|
| **Pull, never push** | A hub holding every cluster's admin credential is one breach away from total compromise |
| Component **versions are explicit per cluster** | Enables progressive rollout across cells (Ch. 13 §13.9) |
| `prune: true`, `selfHeal: true` | Deleting a file must delete the object; manual edits must revert |
| **Sync waves / dependency ordering** | CRDs before CRs, cert-manager before anything wanting a cert |
| Drift is an alert, not a surprise | Manual change in prod should be visible immediately |
| Promotion = a pull request moving a version string | Auditable, reviewable, revertible |

```yaml
# Progressive fleet rollout: the same component, staged across cells
# clusters/staging-eu/apps.yaml      → ingress-controller: 1.12.0   (new)
# clusters/prod-eu-cell-01/apps.yaml → ingress-controller: 1.12.0   (canary cell)
# clusters/prod-eu-cell-02/apps.yaml → ingress-controller: 1.11.4   (stable)
# clusters/prod-us-cell-01/apps.yaml → ingress-controller: 1.11.4
```

```mermaid
flowchart LR
    NEW["New component version<br/>published + tested"]
    NEW --> PR1["PR: bump staging"] --> STG["staging-eu<br/>soak 1 week"]
    STG --> PR2["PR: bump canary cell"] --> C1["prod-eu-cell-01<br/>bake 48 h · watch SLOs"]
    C1 --> PR3["PR: bump 25% of cells"] --> C2["prod-eu-cell-02"]
    C2 --> PR4["PR: bump remaining cells"] --> C3["prod-us-cell-01..N"]
    C1 -.->|"SLO regression"| RB["git revert → agent rolls the cell back"]
    C2 -.->|"SLO regression"| RB
```

**The promotion pipeline is just pull requests**, which is exactly what makes it reviewable and
revertible. Automate the PR creation; keep the merge as a decision. **Version skew across cells
during a rollout is the point, not a problem** — it is what bounds the blast radius of a bad
component.

---

## 14.3 Upgrades

Kubernetes ships ~3 minor releases per year, each supported for roughly 14 months. **You will
upgrade several times a year, forever.** Make it routine or it will become an annual crisis.

### Pre-upgrade

```bash
# 1. Find removed/deprecated APIs in your manifests AND in the live cluster
pluto detect-all-in-cluster
kubent                                    # kube-no-trouble

# 2. Check every addon's compatibility matrix: CNI, CSI, ingress, mesh, operators,
#    policy engine, monitoring agents. The cluster upgrade is usually the easy part.

# 3. Verify backups are current and restorable (Ch. 03 §3.10)
# 4. Read the release notes — specifically "Urgent Upgrade Notes" and removals
# 5. Confirm version skew is legal (Ch. 02 §2.8)
```

### The sequence

```mermaid
flowchart LR
    S["staging cluster<br/>full soak, 1 week"]
    C1["prod canary cell<br/>bake 48h"]
    C2["prod cells, 1 at a time"]
    S --> C1 --> C2
    subgraph PERCELL["Within one cluster"]
        E["etcd snapshot"] --> CP["control plane, node by node"] --> AD["addons / CNI"] --> KL["kubelets, pool by pool, PDBs enforced"]
    end
```

**Rules:**
- **One minor version at a time.** Never skip.
- Control plane before kubelets, always (Ch. 02 §2.8).
- **Snapshot etcd immediately before** each cluster's upgrade.
- Node upgrades = **replace, don't patch** (Ch. 02 §2.7): cordon, drain, terminate, new image.
- Watch SLOs between every stage, with a written abort criterion.
- Keep a **rollback plan for the control plane** (restore the snapshot) and accept that rolling
  back a minor version is painful — which is why staging soak matters.

### API deprecation discipline

```yaml
# Guard against reintroducing removed APIs — a CI gate, not a human review
# Fails the build if any manifest uses an API removed in the target version.
```

Kubernetes guarantees: GA APIs are supported for at least 12 months or 3 releases after
deprecation; beta APIs get 9 months or 3 releases. That is plenty of warning — **the outage
happens when nobody is watching for it**. Put `pluto`/`kubent` in CI and run it against the live
cluster weekly.

---

## 14.4 Backup and disaster recovery

### Which recovery do I reach for?

```mermaid
flowchart TB
    Q0{"What was lost?"}
    Q0 -->|"one namespace / some objects<br/>(fat-finger delete)"| V["Velero restore<br/>of that namespace"]
    Q0 -->|"volume data corrupted"| DB["Database-native restore<br/>(PITR) — NOT a crash-consistent snapshot"]
    Q0 -->|"cluster state corrupted<br/>(bad CRD, mass delete, etcd damage)"| Q1{"Is GitOps the<br/>source of truth?"}
    Q1 -->|"yes — platform + apps all in Git"| REBUILD["REBUILD the cluster<br/>provision → point agent at Git → restore data<br/>(faster, cleaner, no accumulated drift)"]
    Q1 -->|"no, or you need the exact prior state"| ETCD["etcd snapshot restore<br/>Ch. 03 §3.11 Scenario B"]
    Q0 -->|"whole region gone"| DR["Fail over per the workload's RTO/RPO tier"]
```

### Two different backups, two different jobs

| | **etcd snapshot** | **Application/object backup (e.g. Velero)** |
|---|---|---|
| Scope | The entire cluster state, atomically | Selected namespaces, objects, volumes |
| Granularity | All or nothing | Per namespace, per label, per resource |
| Restores to | The same cluster (same PKI) | **Any cluster — it's portable** |
| Includes volume data | No | Yes (CSI snapshots or file-level copy) |
| Use for | Cluster-level disaster, control-plane corruption | Namespace deletion, migration, per-tenant restore |

**You need both.** etcd snapshots for cluster disasters; object backups for the far more common
"someone deleted the wrong namespace" and for cluster migration.

```yaml
apiVersion: velero.io/v1
kind: Schedule
metadata: { name: daily-prod, namespace: velero }
spec:
  schedule: "0 2 * * *"
  template:
    includedNamespaces: ["team-*"]
    excludedResources: ["events", "events.events.k8s.io"]
    snapshotVolumes: true
    defaultVolumesToFsBackup: false      # prefer CSI snapshots; fs backup as fallback
    ttl: 720h                            # 30 days
    storageLocation: offsite-s3
    hooks:
      resources:
      - name: quiesce-db                 # application-consistent, not just crash-consistent
        includedNamespaces: ["team-payments"]
        labelSelector: { matchLabels: { app: postgres } }
        pre:  [{ exec: { container: db, command: ["/bin/sh","-c","pg_backup_start"] } }]
        post: [{ exec: { container: db, command: ["/bin/sh","-c","pg_backup_stop"] } }]
```

> **Crash-consistent is not application-consistent.** A volume snapshot of a running database is
> a snapshot of a database that crashed. It will *usually* recover — "usually" is not a recovery
> plan. Use pre/post hooks to quiesce, or back up the database with its own native tooling.

### RTO / RPO tiers — define them per workload, not per cluster

| Tier | RTO | RPO | Approach |
|---|---|---|---|
| **0 — critical** | < 5 min | ~0 | Active/active multi-region, synchronous or near-sync replication |
| **1 — important** | < 1 h | < 15 min | Warm standby, frequent async replication |
| **2 — standard** | < 4 h | < 1 h | Restore from backup into a rebuilt cluster |
| **3 — low** | < 24 h | < 24 h | Nightly backup, rebuild on demand |

**Everything is not Tier 0.** Making everything Tier 0 means nothing gets the attention it
needs and the cost is indefensible. Classify explicitly; publish the classification; review it
yearly.

### The cluster rebuild drill

```mermaid
flowchart LR
    D["Cluster destroyed"]
    P["1. Provision new cluster<br/>from automation (Ch. 02)"]
    G["2. Point the GitOps agent at the repo"]
    R["3. Platform components reconcile themselves"]
    V["4. Restore application data<br/>(Velero / native DB restore)"]
    T["5. Verify, then shift traffic"]
    D-->P-->G-->R-->V-->T
```

**This is why GitOps matters for DR.** If the cluster is reconstructible from Git plus data
backups, you do not need to restore etcd at all in most scenarios — you rebuild. That is faster,
cleaner, and produces a cluster with no accumulated drift.

**Measure the drill.** Run it on a schedule, record the wall-clock time for each step, and
publish that number. **That number is your RTO** — not the one in the policy document.

---

## 14.5 Capacity and cost management

### Showback/chargeback — the only thing that actually reduces waste

```promql
# Cost attribution by namespace, from requests (what the scheduler reserves = what you pay for)
sum by (namespace) (
  kube_pod_container_resource_requests{resource="cpu"} * on(node) group_left
  node_cpu_hourly_cost
)

# The waste report that starts useful conversations:
sum by (namespace) (kube_pod_container_resource_requests{resource="memory"})
  - sum by (namespace) (container_memory_working_set_bytes)
```

| Lever | Typical saving |
|---|---|
| **Right-sizing requests** (Ch. 07 §7.5) | 30–50% — almost always the biggest single win |
| Spot/preemptible for suitable workloads (Ch. 08 §8.5) | 60–80% on that portion |
| Bin-packing / consolidation (Ch. 08 §8.3) | 20–40% |
| Scale-to-zero for dev/test (Ch. 07 §7.8) | 60%+ on non-prod |
| Deleting orphaned PVs, load balancers, snapshots | Varies — often embarrassingly large |
| Observability pipeline tuning (Ch. 12 §12.10) | 10–30% of a large line item |

**The cultural lever beats all of them:** make per-team cost visible on a dashboard they see
weekly. Costs fall without anyone issuing a mandate.

### Capacity review — a standing monthly meeting

1. Current utilisation: requested vs used vs allocatable (the three ratios, Ch. 08 §8.7).
2. Growth trend and the projected date you exhaust current capacity.
3. Upcoming known events (launches, migrations, seasonal peaks).
4. Headroom still sufficient for the zone-failure scenario?
5. Any component approaching a scale limit (etcd size, API server memory, IP space, series count).

---

## 14.6 On-call and incident response

### What should page a human

| Page | Do not page |
|---|---|
| User-visible unavailability (SLO burn, Ch. 13 §13.6) | A pod restarted |
| Something that will not self-heal | Something Kubernetes fixes in 30 seconds |
| Capacity exhaustion with a short runway | 85% CPU |
| Security events (break-glass use, new ClusterRoleBinding) | A failed CI job |
| Backup failure / certificate expiry approaching | A deploy that rolled itself back successfully |

**The test:** *"If I ignore this until morning, will a user be harmed?"* If no, it is a ticket.

### Incident roles

| Role | Does |
|---|---|
| **Incident Commander** | Coordinates. **Does not debug.** Makes decisions, assigns work |
| Operations lead | Actually touches the system |
| Communications lead | Status page, stakeholders, customers |
| Scribe | Timeline, decisions, what was tried |

For a small incident one person wears all four hats — but naming them matters, because the
common failure is **everyone debugging and nobody deciding**.

### Postmortems

**Blameless, and mandatory for every SLO-breaching incident.**

```markdown
# Incident YYYY-MM-DD: <short title>

**Impact:** who, what, how long, how much error budget consumed.
**Timeline:** UTC timestamps — detection, escalation, mitigation, resolution.
**Root cause:** the contributing factors. Usually several; rarely a person.
**What went well:** detection speed, a runbook that worked, a guardrail that held.
**What went poorly:** the gaps. Say them plainly.
**Action items:** each with an OWNER and a DUE DATE, tracked like any other work.
**Lucky breaks:** what could have made this much worse — this section predicts your next incident.
```

**The "lucky breaks" section is the highest-value part** and the one most often omitted. "If this
had happened during peak traffic / during the migration / while the other region was down, it
would have been an outage" is a free preview of a future incident.

> **Action items with no owner and no date do not exist.** Track them in the same backlog as
> feature work, with the error budget policy (Ch. 13 §13.6) giving them priority when the budget
> is spent.

---

## 14.7 Documentation that survives

| Document | Purpose | Review cadence |
|---|---|---|
| **Runbooks** | Step-by-step for each alert, linked from the alert itself | After every use |
| **Architecture decision records** (Ch. 01 §1.9) | Why, not what | On supersession |
| Onboarding guide | New engineer → productive in a day | Quarterly |
| Golden path docs | How to deploy a service the supported way | On every platform change |
| DR plan | Who does what, in what order, with what credentials | After every drill |
| Service catalogue | What exists, who owns it, what it depends on | Automated from labels |

**Runbook quality bar:** an engineer who has never seen this alert, at 3 a.m., can follow it
without waking anyone else. Concrete commands, expected output, explicit escalation point.

> **Test runbooks by having the newest team member execute them during a game day.** Anything
> they cannot follow is a bug in the runbook.

---

## 14.8 The operational calendar

| Cadence | Activity |
|---|---|
| **Daily** | Review alerts fired; check backup success; check GitOps sync status |
| **Weekly** | Capacity and cost trend; deprecated-API scan; patch review; alert-noise review |
| **Monthly** | Access review (Ch. 11 §11.7); **restore drill**; certificate expiry check; etcd defrag window; alert cleanup |
| **Quarterly** | **Game day** (Ch. 13 §13.7); DR test; resource right-sizing pass; Kubernetes upgrade; threat-model review |
| **Annually** | Architecture review; SLO review; tenancy model review; node image rebuild from scratch; DR tier reclassification |

**Put these in a shared calendar with named owners.** Work that is not scheduled does not
happen, and every item above is the kind that is invisible until the day it is catastrophic.

---

## 14.9 Chapter checklist

- [ ] Platform treated as a product with user-facing SLIs and a golden-path adoption metric.
- [ ] Fleet managed by pull-based GitOps with explicit per-cluster component versions.
- [ ] Promotion across cells is a reviewable pull request.
- [ ] Upgrade runbook exists; one minor at a time; staging soak then canary cell then fleet.
- [ ] Deprecated-API scanning runs in CI and against live clusters weekly.
- [ ] Both etcd snapshots and portable object/volume backups exist, offsite and encrypted.
- [ ] Database backups are application-consistent, not just crash-consistent.
- [ ] RTO/RPO tiers assigned per workload and published.
- [ ] Cluster rebuild drill performed and **timed**; that time is the published RTO.
- [ ] Cost attributed per team and visible weekly; right-sizing reviewed quarterly.
- [ ] Paging rules follow "will a user be harmed before morning?"
- [ ] Incident roles defined; postmortems blameless, mandatory, with owned action items.
- [ ] Runbooks linked from alerts and tested by the newest team member.
- [ ] The operational calendar exists, with owners.

**Next:** [Chapter 15 — Building Operators](15-building-operators.md)
