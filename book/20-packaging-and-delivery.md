# Chapter 20 — Packaging and Delivery: Helm, Kustomize and Argo CD

> **Objective:** Chapter 2 ends with "from here on, everything comes from Git." This chapter is
> *how*. How software is packaged so it can be configured without being forked, and how a
> GitOps engine turns a repository into a running fleet — including the failure modes that
> leave an Application permanently `OutOfSync` at 2 a.m.

---

## 20.1 Choosing a packaging model

```mermaid
flowchart TD
    Q1{"Is this consumed by<br/>anyone outside your team?"}
    Q1 -->|"yes — other teams,<br/>other orgs, the public"| HELM["HELM<br/>versioned · distributable ·<br/>values are a published API"]
    Q1 -->|"no"| Q2{"Do you need the SAME manifests<br/>across several environments?"}
    Q2 -->|"no — one cluster, one config"| RAW["PLAIN YAML<br/>in Git. Genuinely fine"]
    Q2 -->|"yes"| Q3{"Do the differences fit<br/>patching, or do they need logic?"}
    Q3 -->|"patching: replicas, images,<br/>resources, labels"| KUST["KUSTOMIZE<br/>no templating · no release state"]
    Q3 -->|"logic: conditionals, loops,<br/>optional components"| HELM
```

| | Plain YAML | **Kustomize** | **Helm** |
|---|---|---|---|
| Templating | None | **None — patches real YAML** | Go templates |
| Distribution | Git only | Git only | **Versioned artefact, OCI registry** |
| Release lifecycle | None | None | **Install/upgrade/rollback with stored state** |
| Readability | Perfect | High — it stays valid YAML | Degrades fast with `{{ if }}` nesting |
| Right for | One cluster, one config | **Your own apps across environments** | **Software you ship to others** |
| Built into kubectl | — | Yes (`kubectl apply -k`) | No |

> **The honest default for internal applications is Kustomize**, because its inputs are valid
> YAML that a newcomer can read. Helm earns its complexity when you are *distributing* software
> — when `values.yaml` is a published API with consumers you do not control. Most teams reach
> for Helm because it is familiar, then spend years debugging whitespace in templates for a
> service only they deploy.

---

## 20.2 Helm chart patterns

### Anatomy

```
mychart/
├── Chart.yaml            # name, version (chart), appVersion (the software), dependencies
├── values.yaml           # DEFAULTS — and the documentation of your API
├── values.schema.json    # JSON Schema: reject bad values at install time, not at runtime
├── crds/                 # ⚠ installed once, NEVER upgraded (§20.3)
├── templates/
│   ├── _helpers.tpl      # named templates; no output of its own
│   ├── deployment.yaml
│   ├── NOTES.txt         # printed after install — put the "what now?" here
│   └── tests/
│       └── test-connection.yaml   # helm test
└── charts/               # vendored subchart dependencies
```

### Values are a public API — design them like one

```yaml
# GOOD: shallow, predictable, mirrors Kubernetes where possible
replicaCount: 3
image:
  repository: registry.corp.com/team/app
  tag: ""                     # defaults to .Chart.AppVersion — one less thing to forget
  pullPolicy: IfNotPresent
resources:
  requests: { cpu: 100m, memory: 128Mi }
  limits:   { memory: 128Mi }
podAnnotations: {}
nodeSelector: {}
tolerations: []
affinity: {}
```

| Rule | Why |
|---|---|
| **Mirror Kubernetes field names** | `resources`, `tolerations`, `affinity` — users already know them. Inventing `cpuLimit` creates a dialect |
| **Shallow over deep** | `image.tag` beats `deployment.container.image.tag.value` |
| **Escape hatches**: `podAnnotations`, `extraEnv`, `extraVolumes` | Without them, every unanticipated need becomes a fork of your chart |
| **Changing a value key is a breaking change** | Bump the major version. Values have consumers |
| **Ship `values.schema.json`** | Typos fail at install with a clear message instead of rendering broken YAML |

```json
{
  "$schema": "https://json-schema.org/draft-07/schema#",
  "type": "object",
  "required": ["image"],
  "properties": {
    "replicaCount": { "type": "integer", "minimum": 1 },
    "image": {
      "type": "object",
      "required": ["repository"],
      "properties": { "repository": { "type": "string" }, "tag": { "type": "string" } }
    }
  },
  "additionalProperties": false
}
```

`additionalProperties: false` is the high-value line: it catches `replicas:` when the chart
expects `replicaCount:` — a typo that otherwise silently deploys the default and gets diagnosed
an hour later.

### Helpers, and the `include` rule

```yaml
{{/* _helpers.tpl */}}
{{- define "mychart.labels" -}}
app.kubernetes.io/name: {{ include "mychart.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}
```

```yaml
metadata:
  labels:
    {{- include "mychart.labels" . | nindent 4 }}
```

> **Always `include`, never `template`.** `template` is a statement and cannot be piped, so you
> cannot `nindent` it — which is the cause of most "error converting YAML to JSON: did not find
> expected key" messages. `include` returns a string and pipes cleanly.

### Library charts — org-wide conventions without copy-paste

```yaml
# Chart.yaml of the library
apiVersion: v2
name: corp-common
type: library          # renders nothing itself; only exports named templates
version: 2.1.0
```

A library chart is where your organisation's defaults live: standard labels, security context
(Ch. 10), topology spread (Ch. 7), PDB shape (Ch. 6). Fifty charts depend on it; raising the
baseline is a version bump, not fifty pull requests. **This is the highest-leverage Helm pattern
in an enterprise** and almost nobody uses it.

### Dependencies and umbrella charts

```yaml
dependencies:
- name: postgresql
  version: "15.x.x"
  repository: oci://registry.corp.com/charts
  condition: postgresql.enabled      # let users swap in an external database
- name: corp-common
  version: "2.1.0"
  repository: oci://registry.corp.com/charts
- name: redis
  version: "19.x.x"
  repository: oci://registry.corp.com/charts
  alias: cache                       # addressed as .Values.cache.*
  tags: [caching]
```

**`condition` is mandatory for any bundled datastore.** Production will use the managed
database; development wants the bundled one. Without a condition, users fork your chart.

> **Anti-pattern: the mega-umbrella chart.** One chart with twenty subcharts deploying your whole
> platform means a single version, a single rollback unit, and a release that fails as a whole.
> Prefer one chart per deployable component, composed by Argo CD (§20.6) — that is what the
> GitOps layer is *for*.

---

## 20.3 Helm's operational reality

### Where the state lives

```bash
kubectl get secret -n <ns> -l owner=helm,name=<release>
# NAME                           TYPE                 DATA
# sh.helm.release.v1.myapp.v7    helm.sh/release.v1   1      ← base64(gzip(release manifest))
```

Each revision is a Secret holding the **entire rendered manifest**. Consequences:

- A chart rendering 2 MB of YAML writes 2 MB per upgrade. With `--history-max` at the default
  10, that is 20 MB of etcd for one release — a real contributor to etcd growth (Ch. 3 §3.8).
- **Delete those Secrets and Helm forgets the release exists.** `helm upgrade` then fails with
  "release: not found" while the workloads keep running.
- Argo CD does **not** create them at all (§20.5).

```bash
helm upgrade myapp ./chart --history-max 3     # cap it; you will never roll back 10 revisions
```

### Upgrades that fail safely

```bash
helm upgrade --install myapp ./chart \
  --atomic \           # roll back automatically if the upgrade fails. Implies --wait
  --timeout 10m \      # --atomic without a sane timeout can hang a pipeline
  --history-max 3
```

Helm 3 computes a **three-way merge** (old manifest, new manifest, *live* state), so it will not
blindly revert a field another controller legitimately owns. It is still weaker than
Server-Side Apply (Ch. 15 §15.6) for multi-writer objects.

**Rollback is not a time machine.** `helm rollback` re-applies an old manifest. It does not
reverse database migrations, restore deleted PVCs, or undo anything a `PostSync` job did.

### ⚠ The `crds/` trap

```mermaid
flowchart LR
    I["helm install"] --> C1{"CRD already exists<br/>in the cluster?"}
    C1 -->|"no"| CR["Install CRDs from crds/"]
    C1 -->|"yes"| SK["Skip silently"]
    U["helm upgrade"] --> NEVER["crds/ is NEVER touched.<br/>Not upgraded. Not deleted."]
    NEVER --> BUG["New chart version ships a CR<br/>using a field the OLD CRD rejects<br/>→ admission error, confusing"]
```

> **Helm installs `crds/` once and never upgrades them.** This is documented behaviour, not a
> bug, and it is the single most common Helm surprise in production. The symptom is an upgrade
> that fails validating a field the new chart uses and the old CRD has never heard of.

**How to handle it:**

| Approach | Trade-off |
|---|---|
| Apply CRDs **outside** the chart (a separate Argo Application in an earlier sync wave) | **Cleanest.** CRDs are cluster-scoped infrastructure, not app config |
| Put CRDs in `templates/` with `helm.sh/resource-policy: keep` | They upgrade — but a chart uninstall could remove them if the policy is wrong |
| Document a manual `kubectl apply -f crds/` pre-upgrade step | Works; relies on humans reading release notes |

**Recommended:** CRDs ship as their own Argo Application at `sync-wave: -10`, versioned
independently. This also fixes ordering for everything downstream.

### Hooks

```yaml
metadata:
  annotations:
    "helm.sh/hook": pre-upgrade
    "helm.sh/hook-weight": "-5"                 # lower runs first
    "helm.sh/hook-delete-policy": before-hook-creation,hook-succeeded
```

Hooks run outside the normal release: `pre-install`, `post-install`, `pre-upgrade`,
`post-upgrade`, `pre-delete`, `pre-rollback`, `test`. Use them for migrations and preflight
checks. **Set a `hook-delete-policy`** or every upgrade leaves another completed Job behind
(Ch. 6 §6.9).

### Chart supply chain

```bash
helm lint ./chart --strict
helm template ./chart --validate | kubeconform -strict -summary   # validates against the real API
helm unittest ./chart                                              # assert rendered output
helm package ./chart && helm push mychart-1.4.2.tgz oci://registry.corp.com/charts
cosign sign registry.corp.com/charts/mychart:1.4.2                 # charts are OCI artefacts (Ch. 10 §10.4)
```

**Versioning discipline:** `version` is the *chart's* semver; `appVersion` is the software's.
Changing a values key, removing a value, or changing a default's behaviour is a **major** bump.
Treat `values.yaml` with the same seriousness as a REST API, because that is what it is.

---

## 20.4 Kustomize patterns

```
base/
├── kustomization.yaml
├── deployment.yaml          # valid, applyable YAML — no templating
└── service.yaml
overlays/
├── staging/kustomization.yaml
└── prod/
    ├── kustomization.yaml
    ├── replicas-patch.yaml
    └── resources-patch.yaml
components/
└── with-tracing/            # an optional, reusable slice
```

```yaml
# overlays/prod/kustomization.yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: prod
resources: [../../base]
components: [../../components/with-tracing]
labels:
- pairs: { environment: prod }
  includeSelectors: false        # ← see the warning below
images:
- name: registry.corp.com/team/app
  digest: sha256:9c7e8b...       # pin by digest (Ch. 6 §6.7)
replicas:
- { name: app, count: 12 }
patches:
- path: resources-patch.yaml
  target: { kind: Deployment, name: app }
configMapGenerator:
- name: app-config
  files: [config.yaml]           # name gets a content hash suffix → config change forces a rollout
```

| Feature | What it gives you |
|---|---|
| `components` | Optional, composable slices (tracing, mTLS, debug) — reusable across overlays |
| `configMapGenerator` | **Hash-suffixed names**: a config change produces a new object name, which changes the pod template, which rolls the Deployment. This is Ch. 6 §6.6's problem solved for free |
| `replacements` | Copy a value from one object into another (successor to `vars`) |
| `patches` with `target` | Patch by kind/label/name selector, not by filename |

> **`includeSelectors: false` matters.** Older `commonLabels` injected labels into
> `spec.selector`, which is **immutable** on a Deployment — so adding a common label later makes
> every apply fail until you delete the Deployment. Use `labels:` with `includeSelectors: false`
> unless you deliberately want selector labels.

### The hybrid: render Helm, then patch

```yaml
# kustomization.yaml — requires `kustomize build --enable-helm`
helmCharts:
- name: ingress-nginx
  repo: https://kubernetes.github.io/ingress-nginx
  version: 4.11.3
  releaseName: ingress
  valuesFile: values.yaml
patches:
- path: add-topology-spread.yaml      # the thing upstream's values do not expose
  target: { kind: Deployment }
```

This is the pattern most enterprises converge on for **third-party** charts: take upstream's
chart, then patch the gaps its values do not cover — instead of forking it and inheriting
maintenance forever.

---

## 20.5 Argo CD architecture

```mermaid
flowchart TB
    GIT[("Git / OCI / Helm repo")]
    subgraph ARGO["Argo CD"]
        REPO["repo-server<br/>clones · renders (helm template / kustomize build) · caches"]
        CTRL["application-controller<br/>diff desired vs live · sync · health · self-heal"]
        API["api-server<br/>UI · gRPC/REST · RBAC · SSO"]
        REDIS[("redis<br/>manifest + resource cache")]
        REPO <--> REDIS
        CTRL <--> REDIS
        API <--> REDIS
    end
    K8S["Target clusters"]
    GIT --> REPO
    CTRL -->|"apply"| K8S
    K8S -->|"watch live state"| CTRL
    USER["Engineer / SSO"] --> API
```

| Component | Scales with | Typical failure |
|---|---|---|
| **repo-server** | Number of repos × render cost | OOM on large Helm charts; slow `helm dependency update`; **this is the usual bottleneck** |
| **application-controller** | Number of Applications × objects each | Reconcile lag; needs sharding past a few hundred apps |
| api-server | Users and API traffic | Rarely |
| redis | Cache size | Cache loss → full re-render storm |

> **Argo renders Helm with `helm template`, not `helm install`.** There is no release Secret, no
> `helm rollback`, no `helm list`. Rollback is `git revert`, and release history is your Git
> history. This surprises people migrating from Helm-based CI, and it is strictly better:
> one source of truth instead of two.

---

## 20.6 Applications, app-of-apps, and ApplicationSet

```mermaid
flowchart LR
    subgraph AOA["app-of-apps"]
        R["root Application"] --> A1["App: networking"] & A2["App: security"] & A3["App: monitoring"]
    end
    subgraph AS["ApplicationSet"]
        G["Generator<br/>(list · cluster · git · matrix · PR)"] --> T["One template"]
        T --> B1["App: cell-01/monitoring"] & B2["App: cell-02/monitoring"] & B3["App: cell-N/monitoring"]
    end
```

**app-of-apps** is a parent Application whose manifests are other Applications. Fine for a fixed
set on one cluster. **ApplicationSet** *generates* Applications from a data source — which is
what you need for the cell-based fleet of Chapter 1.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata: { name: platform-components, namespace: argocd }
spec:
  generators:
  - matrix:                              # every component × every matching cluster
      generators:
      - clusters:
          selector: { matchLabels: { env: prod } }
      - git:
          repoURL: https://github.com/corp/platform-gitops.git
          revision: main
          directories: [{ path: "platform/*" }]
  template:
    metadata:
      name: '{{.name}}-{{.path.basename}}'
    spec:
      project: platform
      source:
        repoURL: https://github.com/corp/platform-gitops.git
        targetRevision: main
        path: '{{.path.path}}'
        helm:
          valueFiles:
          - values.yaml
          - '../../clusters/{{.name}}/values.yaml'    # per-cluster overrides (Ch. 14 §14.2)
      destination: { server: '{{.server}}', namespace: '{{.path.basename}}' }
      syncPolicy:
        automated: { prune: true, selfHeal: true }
        syncOptions: [CreateNamespace=true, ServerSideApply=true]
  strategy:
    type: RollingSync                    # ← progressive fleet rollout (Ch. 13 §13.9)
    rollingSync:
      steps:
      - matchExpressions: [{ key: stage, operator: In, values: [canary] }]
      - matchExpressions: [{ key: stage, operator: In, values: [wave1] }]
      - matchExpressions: [{ key: stage, operator: In, values: [wave2] }]
```

**`RollingSync` is how Chapter 13's progressive rollout becomes real.** Without it,
ApplicationSet updates every cluster at once — turning your fleet into a single failure domain
and discarding the entire point of cells.

> **⚠ Deletion cascades.** Applications carry `resources-finalizer.argocd.argoproj.io`. Deleting
> a parent Application — or changing an ApplicationSet generator so a cluster no longer matches —
> **deletes every workload it manages.** Set `preserveResourcesOnDeletion: true` on the
> ApplicationSet while you are learning the generators.

### AppProject — the tenancy boundary (Ch. 9, applied to GitOps)

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata: { name: team-payments, namespace: argocd }
spec:
  sourceRepos: ["https://github.com/corp/payments-deploy.git"]   # only their repo
  destinations:
  - { server: "https://kubernetes.default.svc", namespace: "team-payments-*" }
  clusterResourceWhitelist: []                 # NO cluster-scoped resources (Ch. 9 §9.3)
  namespaceResourceBlacklist:
  - { group: "", kind: "ResourceQuota" }       # tenants cannot raise their own quota
  - { group: "", kind: "LimitRange" }
  roles:
  - name: deployer
    policies:
    - p, proj:team-payments:deployer, applications, sync, team-payments/*, allow
    groups: ["oidc:payments-devs"]             # bind to IdP groups (Ch. 11 §11.2)
  syncWindows:
  - { kind: deny, schedule: "0 9 * * 1-5", duration: 8h, applications: ["*"], manualSync: true }
```

**Without AppProjects, every team with Argo access can deploy anything, anywhere, including
`kube-system`.** The default `default` project allows all repos, all destinations, all resources
— the GitOps equivalent of cluster-admin. Lock it down on day one.

---

## 20.7 Sync mechanics

### Waves and hooks

```yaml
metadata:
  annotations:
    argocd.argoproj.io/sync-wave: "-10"         # lower runs first; negatives allowed
```

| Wave | Contents |
|---|---|
| −10 | CRDs (§20.3) |
| −5 | Namespaces, ResourceQuota, NetworkPolicy, ServiceAccounts |
| 0 | ConfigMaps, Secrets, the workloads themselves |
| 5 | Ingress/HTTPRoute, autoscalers, monitors |

```yaml
# A migration that must complete before the new version starts
metadata:
  annotations:
    argocd.argoproj.io/hook: PreSync
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
```

Hook phases: `PreSync` → `Sync` → `PostSync`, plus `SyncFail` for cleanup. Argo also converts
Helm hooks to Argo hooks automatically, so a chart's `pre-upgrade` Job behaves sensibly.

### Sync options worth knowing

| Option | Effect |
|---|---|
| `ServerSideApply=true` | Field-level ownership (Ch. 15 §15.6). **Also fixes the 262144-byte annotation limit** that breaks large CRDs under client-side apply |
| `CreateNamespace=true` | Argo creates the destination namespace |
| `PrunePropagationPolicy=foreground` | Delete children before parents — ordered teardown |
| `PruneLast=true` | Prune only after everything else synced — avoids deleting something still needed |
| `ApplyOutOfSyncOnly=true` | Only apply drifted resources. Large performance win on big Applications |
| `RespectIgnoreDifferences=true` | Honour `ignoreDifferences` during **sync**, not just diff |

### Drift, and the permanent-`OutOfSync` trap

Argo compares desired to live. Anything else that writes to those objects causes eternal drift.

```yaml
spec:
  ignoreDifferences:
  # The HPA owns replicas — Argo must not fight it (Ch. 07 §7.6)
  - group: apps
    kind: Deployment
    jsonPointers: ["/spec/replicas"]
  # A mutating webhook injects a sidecar that is not in Git (Ch. 10 §10.3)
  - group: apps
    kind: Deployment
    jqPathExpressions: ['.spec.template.spec.containers[] | select(.name == "istio-proxy")']
  # Let another controller own specific fields entirely
  - group: ""
    kind: Service
    managedFieldsManagers: ["cloud-controller-manager"]
```

> **The classic incident:** an HPA scales to 12, Argo sees Git say 3, `selfHeal` scales it back
> to 3, the HPA scales to 12 again — a fight that burns API server capacity and causes real
> flapping under load. The fix is either `ignoreDifferences` on `/spec/replicas`, or — better —
> **remove `replicas` from the manifest entirely** so Git never expresses an opinion.

### Health for your own CRDs

Argo knows Deployments are healthy when their conditions say so. It has no idea about your
`Database` CR (Ch. 15) — so it reports `Progressing` forever, and `--wait`-style gating never
completes.

```yaml
# argocd-cm ConfigMap
resource.customizations.health.platform.corp.io_Database: |
  hs = {}
  if obj.status ~= nil and obj.status.conditions ~= nil then
    for i, c in ipairs(obj.status.conditions) do
      if c.type == "Ready" and c.status == "True" then
        hs.status = "Healthy";  hs.message = c.message;  return hs
      end
      if c.type == "Ready" and c.status == "False" then
        hs.status = "Degraded"; hs.message = c.message;  return hs
      end
    end
  end
  hs.status = "Progressing"; hs.message = "Waiting for Ready condition"
  return hs
```

**This is why Chapter 15 insisted on standard `conditions`.** Twenty lines of Lua and every
custom resource participates in sync waves, health rollups and the UI exactly like a built-in.

---

## 20.8 Running Argo CD at scale

| Symptom | Cause | Fix |
|---|---|---|
| Sync takes minutes | repo-server render cost | More repo-server replicas; `ApplyOutOfSyncOnly`; smaller charts |
| repo-server OOM | Huge chart or monorepo clone | Raise memory; shallow clones; split repos |
| Controller reconcile lag | Too many Applications per shard | **Shard the controller**; raise `--status-processors` / `--operation-processors` |
| Every app `OutOfSync` after an upgrade | Resource tracking method changed | Standardise on `annotation+label` tracking |
| Redis restart → everything re-renders | Cold cache | Run redis HA; expect a burst |
| Apps stuck `Progressing` | Missing custom health check | §20.7 |
| Git rate limiting | Hundreds of apps polling one repo | Longer `timeout.reconciliation`; **webhooks instead of polling** |

```promql
argocd_app_info{sync_status!="Synced"}                       # what is drifted
argocd_app_info{health_status!="Healthy"}                    # what is unhealthy
histogram_quantile(0.99, rate(argocd_app_reconcile_bucket[5m]))   # reconcile latency
rate(argocd_app_sync_total{phase="Failed"}[15m])             # failing syncs
```

**Alert on:** apps `OutOfSync` for more than ~30 minutes with `selfHeal` on (something is
fighting Argo), sync failure rate, and reconcile p99 — reconcile lag is how long your fleet
takes to converge, which is a real platform SLI (Ch. 12 §12.8).

**Treat Argo CD as production infrastructure** (Ch. 1 §1.6): HA mode, 3 replicas of each
component, its own PDBs, and backed-up configuration. Losing it does not stop running workloads,
but it stops *all change* across the fleet — including the change that fixes an incident.

---

## 20.9 Anti-patterns

| Anti-pattern | Consequence |
|---|---|
| Helm for a service only your team deploys | Template complexity with none of the distribution benefit |
| Mega-umbrella chart for the whole platform | One version, one rollback unit, all-or-nothing failures |
| CRDs inside `crds/` of an upgraded chart | §20.3 — they silently never upgrade |
| Using the `default` AppProject for tenants | Any team can deploy anywhere, including `kube-system` |
| `selfHeal` on with `replicas` in Git **and** an HPA | Permanent fight; flapping under load |
| No `ignoreDifferences` with mutating webhooks | Permanent `OutOfSync`; engineers stop trusting the UI |
| Deleting a parent Application casually | Cascading deletion of every managed workload |
| ApplicationSet without `RollingSync` | The whole fleet updates simultaneously — cells become one failure domain |
| Secrets in `values.yaml` in Git | Plaintext secrets, permanently, in history (Ch. 11 §11.5) |
| `kubectl apply` to fix something Argo manages | Reverted within minutes; wastes an incident's time |
| No `--history-max` | Helm release Secrets accumulate in etcd (Ch. 3) |
| Chart `version` never bumped on a values change | Consumers cannot tell a breaking change from a patch |

---

## 20.10 Chapter checklist

- [ ] Packaging model chosen on evidence: Kustomize for internal apps, Helm for distributed software.
- [ ] Charts ship `values.schema.json` with `additionalProperties: false`.
- [ ] Values mirror Kubernetes naming and provide escape hatches (`podAnnotations`, `extraEnv`).
- [ ] Org-wide conventions live in a **library chart**, not copy-paste.
- [ ] Bundled datastores are behind a `condition`.
- [ ] **CRDs are managed outside the chart**, in an early sync wave.
- [ ] `--atomic`, `--timeout` and `--history-max` set wherever Helm is driven by CI.
- [ ] Charts are linted, schema-validated, unit-tested, pushed to an OCI registry and signed.
- [ ] Chart `version` follows semver; values changes are treated as API changes.
- [ ] Kustomize uses `labels` with `includeSelectors: false`; generators provide config hashing.
- [ ] Every tenant has an **AppProject** with repo, destination and resource allowlists.
- [ ] `ServerSideApply=true` enabled; sync waves ordered CRDs → namespace scaffolding → workloads → routing.
- [ ] `ignoreDifferences` covers HPA replicas and webhook-injected fields; better, `replicas` is absent from Git.
- [ ] Custom Lua health checks exist for every in-house CRD.
- [ ] ApplicationSet drives the fleet, with `RollingSync` for progressive rollout.
- [ ] `preserveResourcesOnDeletion` understood; deletion cascade documented.
- [ ] Argo CD runs HA, is monitored, and reconcile latency is tracked as a platform SLI.

**Next:** [Appendix A — Reference Architectures and Sizing](A-reference-architectures.md)
