# Chapter 06 — Deployment Patterns

> **Objective:** ship changes continuously without the users noticing. Almost every
> "Kubernetes caused an outage" story is really a deployment story: a bad probe, a missing
> `preStop`, an unbounded rollout, or a config change that silently did nothing.

---

## 6.1 Choosing the right workload API

| API | Guarantees | Use for | Do **not** use for |
|---|---|---|---|
| **Deployment** | Interchangeable replicas, rolling updates, rollback | Stateless services, web, API | Anything needing stable identity or ordered start |
| **StatefulSet** | Stable network ID, stable storage, ordered ops | Databases, Kafka, quorum systems | Stateless apps ("just in case" is a cost, not a safety net) |
| **DaemonSet** | One pod per (matching) node | Log agents, CNI, node exporters, CSI | Anything that doesn't need node locality |
| **Job** | Run to completion, N times | Batch, migrations, one-off tasks | Long-running services |
| **CronJob** | Jobs on a schedule | Reports, cleanup, backups | Sub-minute scheduling; high-precision timing |
| **ReplicaSet** | Raw replica count | Nothing directly — Deployments own them | Direct use |

**Best practice:** default to **Deployment**. Reach for StatefulSet only when the workload
genuinely needs *stable identity* (peer addressing, consensus membership) or *stable per-replica
storage*. StatefulSets are strictly harder to operate — ordered rollouts are slower, scale-down
is manual-feeling, and PVCs outlive pods.

### StatefulSet details that bite

```yaml
spec:
  serviceName: postgres          # REQUIRED: the headless Service providing stable DNS
  podManagementPolicy: Parallel  # default is OrderedReady: pod N waits for N-1 to be Ready.
                                 # Parallel is right when peers don't need ordered bootstrap.
  updateStrategy:
    type: RollingUpdate
    rollingUpdate:
      partition: 0               # canary a StatefulSet: set partition=N to update only pods >= N
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain          # Retain is the safe default for data you cannot recreate
    whenScaled: Retain
  volumeClaimTemplates:
  - metadata: { name: data }
    spec:
      accessModes: [ReadWriteOnce]
      storageClassName: fast-ssd
      resources: { requests: { storage: 100Gi } }
```

- `volumeClaimTemplates` PVCs are **not** deleted when the StatefulSet is deleted unless you set
  the retention policy. That is deliberate — but it means a "clean" `kubectl delete` leaves
  orphan storage and cost.
- You **cannot** change `volumeClaimTemplates` on an existing StatefulSet. Resizing means
  editing each PVC directly (if the StorageClass has `allowVolumeExpansion: true`).
- `partition` is the only built-in canary mechanism for stateful workloads — use it.

---

## 6.2 Rollouts: the mechanism

```mermaid
flowchart LR
    D["Deployment<br/>(desired spec)"] --> RSNEW["ReplicaSet v2<br/>scaling up"]
    D --> RSOLD["ReplicaSet v1<br/>scaling down"]
    RSNEW --> P2["new pods"]
    RSOLD --> P1["old pods"]
    P2 -.->|"Ready + minReadySeconds"| OK["counted as available"]
```

A Deployment never updates a pod. It creates a **new ReplicaSet** and shifts replicas between
old and new, bounded by two numbers.

```yaml
spec:
  replicas: 10
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxUnavailable: 0     # NEVER go below desired capacity  (default: 25%)
      maxSurge: 1           # add at most 1 extra pod at a time (default: 25%)
  minReadySeconds: 30       # a pod must stay Ready 30s before counting — catches crash-on-warmup
  progressDeadlineSeconds: 600   # mark the rollout Failed if no progress for 10 min
  revisionHistoryLimit: 5        # keep 5 old ReplicaSets for rollback (default 10)
```

| Setting | Effect |
|---|---|
| `maxUnavailable: 0`, `maxSurge: 1` | **Safest.** Never lose capacity; slow (one pod at a time) |
| `maxUnavailable: 0`, `maxSurge: 25%` | Safe and faster; needs 25% spare cluster capacity |
| `maxUnavailable: 25%`, `maxSurge: 25%` | Default. Accepts a 25% capacity dip mid-rollout |
| `type: Recreate` | All old pods die, then new ones start. **Guaranteed downtime.** Only for apps that cannot run two versions at once (e.g. exclusive-lock DB migrations) |

**Best practice for production services: `maxUnavailable: 0`.** The capacity cost of `maxSurge`
is a few minutes of extra pods; the cost of a 25% capacity dip during a rollout is a latency
spike your users feel, every single deploy.

**`minReadySeconds` is underused.** Without it, a pod that passes its readiness probe and then
crashes 5 seconds later still counts as a successful step, and the rollout happily destroys the
rest of your healthy pods. Set it to something longer than your app's typical crash-on-startup
window.

```bash
kubectl rollout status     deploy/web --timeout=10m   # exits non-zero on failure → use in CI
kubectl rollout history    deploy/web
kubectl rollout undo       deploy/web --to-revision=3
kubectl rollout pause      deploy/web                 # freeze mid-rollout to inspect
```

---

## 6.3 Probes — the highest-leverage 10 lines in your manifest

Three probes, three completely different jobs. Confusing them causes outages.

| Probe | Question | Failure action | Get it wrong and… |
|---|---|---|---|
| **startupProbe** | "Has it finished booting?" | Disables the other probes until it passes | Slow-starting apps get killed in a restart loop |
| **readinessProbe** | "Can it serve traffic *right now*?" | **Removed from Service endpoints** (not restarted) | Traffic goes to a pod that can't serve it |
| **livenessProbe** | "Is it wedged beyond recovery?" | **Container is killed and restarted** | Cascading restarts across your whole fleet |

```yaml
startupProbe:                 # protects slow starters; allows 5*60 = 300s to boot
  httpGet: { path: /healthz, port: 8080 }
  periodSeconds: 5
  failureThreshold: 60

readinessProbe:               # cheap, frequent, checks THIS pod's ability to serve
  httpGet: { path: /readyz, port: 8080 }
  periodSeconds: 5
  timeoutSeconds: 2
  failureThreshold: 3         # out of rotation after ~15s of failure
  successThreshold: 1

livenessProbe:                # expensive to fail — make it conservative and SHALLOW
  httpGet: { path: /healthz, port: 8080 }
  periodSeconds: 10
  timeoutSeconds: 5
  failureThreshold: 6         # restart only after ~60s of sustained failure
```

### The rules that prevent self-inflicted outages

1. **A liveness probe must never check a dependency.** If `/healthz` queries the database, a
   database blip restarts *every pod of every service* simultaneously — turning a degraded
   dependency into a total outage, and preventing recovery because everything is cold-starting
   at once. Liveness answers only: "is this process deadlocked?"
2. **A readiness probe *may* check dependencies** — that is its purpose. If the DB is
   unreachable, take yourself out of rotation so traffic goes to a replica that can serve.
   But be careful: if *all* replicas depend on the same broken thing, they all go unready and
   the Service has zero endpoints. For critical paths, prefer serving degraded over serving
   nothing.
3. **Liveness `failureThreshold` should be generous.** Restarting rarely fixes anything that
   wasn't a deadlock, and it destroys in-flight requests and warm caches.
4. **Use `startupProbe` instead of a large `initialDelaySeconds`.** It adapts: fast boots become
   ready immediately, slow boots get the full budget.
5. **Probes cost CPU.** A `exec` probe forks a process every period — on a dense node with
   hundreds of pods, `exec` probes are a measurable load. Prefer `httpGet`/`tcpSocket`.

---

## 6.4 Graceful shutdown — the race nobody expects

When a pod is deleted, **two things happen in parallel**, and nothing synchronises them:

```mermaid
sequenceDiagram
    participant API as API server
    participant EP as EndpointSlice controller
    participant KP as kube-proxy (on every node)
    participant K as kubelet
    participant C as Container
    API->>API: Pod marked Terminating (deletionTimestamp set)
    par Path A — remove from load balancing
        API->>EP: Pod no longer Ready
        EP->>API: Update EndpointSlice
        API->>KP: Watch event (every node)
        KP->>KP: Reprogram dataplane  ← takes 100ms..SECONDS
    and Path B — stop the container
        API->>K: Watch event
        K->>C: preStop hook
        K->>C: SIGTERM
        Note over K,C: wait terminationGracePeriodSeconds
        K->>C: SIGKILL
    end
```

**Path B routinely wins.** The container is already dead while some nodes are still sending it
traffic. The user sees connection refused. This is the single most common cause of "we get 502s
during every deploy".

### The fix

```yaml
spec:
  terminationGracePeriodSeconds: 60      # must exceed preStop + longest in-flight request
  containers:
  - name: app
    lifecycle:
      preStop:
        exec:
          command: ["/bin/sh", "-c", "sleep 15"]   # absorb the propagation delay
```

1. **`preStop: sleep 10–15s`** — do nothing, just wait, so endpoint removal propagates
   everywhere *before* the process starts shutting down. During this window the container is
   still serving normally. This one line fixes most deploy-time 502s.
2. **Handle SIGTERM in the application**: stop accepting new connections, finish in-flight
   requests, close pools, exit 0. A process that ignores SIGTERM is SIGKILLed after the grace
   period — every in-flight request dies.
3. **`terminationGracePeriodSeconds` > `preStop` + longest request.** If your p99 request takes
   30 s, a 30 s grace period with a 15 s `preStop` gives you 15 s to drain. Budget it.

> **Rule of thumb:** `terminationGracePeriodSeconds ≥ preStop sleep + p99 request duration + 5s`.

---

## 6.5 Sidecars done right

Historically sidecars were just extra containers, which broke Jobs (the Job never completes
because the sidecar never exits) and created startup races (the app starts before the proxy is
ready). **Native sidecars** fix both: an init container with `restartPolicy: Always`.

```yaml
spec:
  initContainers:
  - name: proxy
    image: envoyproxy/envoy:v1.31
    restartPolicy: Always          # ← makes this a SIDECAR, not a plain init container
    # Starts before app containers, stays running, terminates AFTER them,
    # and does not prevent a Job from completing.
  containers:
  - name: app
    image: app:1.4.2
```

| Behaviour | Plain extra container | Native sidecar |
|---|---|---|
| Start order | Arbitrary | **Guaranteed before app containers** |
| Shutdown order | Arbitrary | **After app containers** |
| Blocks Job completion | Yes (a real problem) | No |
| Participates in probes | Yes | Yes |

**Best practice:** every injected proxy, log shipper, or secret-fetching helper should be a
native sidecar. The ordering guarantees eliminate an entire class of flaky-startup bugs.

---

## 6.6 Configuration and secrets injection

| Method | Live updates? | Use for |
|---|---|---|
| `env` from ConfigMap/Secret | **No** — fixed at container start | Values that should force a restart |
| Volume mount of ConfigMap/Secret | **Yes** — kubelet refreshes (~1 min) | Config the app can reload (nginx, Envoy) |
| Projected ServiceAccount token | Yes, auto-rotated | Workload identity (Ch. 11) |
| CSI Secrets Store driver | Yes | Secrets from Vault/cloud KMS, never stored in etcd |

### Pattern: make config changes actually roll

A ConfigMap change does **not** restart pods. If your app reads config only at startup, changing
the ConfigMap changes nothing — a silent no-op that people debug for hours.

```yaml
# Put a hash of the config in the pod template. Config changes -> template changes -> rollout.
spec:
  template:
    metadata:
      annotations:
        checksum/config: "{{ sha256sum (toJson .Values.config) }}"   # Helm
        # Kustomize does this automatically via configMapGenerator name suffixing
```

### Pattern: immutable ConfigMaps and Secrets

```yaml
apiVersion: v1
kind: ConfigMap
metadata: { name: app-config-7f3a21 }
immutable: true     # cannot be changed; must be replaced
data: { ... }
```

Two wins: the kubelet **stops watching** immutable objects (a significant API-server load
reduction at scale), and you get content-addressed config that can never drift under a running
pod. Combine with a hash suffix in the name so each version is a new object.

### Secrets: the three rules

1. **Never in Git in plaintext.** Use Sealed Secrets, SOPS, External Secrets Operator, or a CSI
   driver. (Ch. 11 covers the full identity/secrets design.)
2. **Prefer short-lived, dynamically issued credentials** over any stored secret. The best secret
   is one that expires in an hour and is minted from workload identity.
3. **Mount as files, not env vars.** Environment variables leak into crash dumps, `/proc`, child
   processes, and logging frameworks that dump the environment on startup.

---

## 6.7 Images: the supply-chain basics

```yaml
containers:
- name: app
  # Pin by DIGEST, not tag. Tags are mutable; digests are not.
  image: registry.corp.com/team/app@sha256:9c7e8b...   # immutable, verifiable
  imagePullPolicy: IfNotPresent
```

| Practice | Why |
|---|---|
| **Never `:latest`** | Non-reproducible; two pods of the same "version" can differ |
| **Pin by digest in production** | A tag can be repointed after you tested it |
| `imagePullPolicy: IfNotPresent` with digests | Safe — the digest *is* the identity |
| Private registry mirror / pull-through cache | Removes a hard external dependency from pod startup |
| Minimal base (distroless, scratch) | Smaller attack surface, faster pulls, fewer CVEs to triage |
| Sign and verify (Sigstore/cosign) | Admission can then **refuse unsigned images** (Ch. 10) |

**Availability angle:** if your cluster cannot start pods when the public registry is down, the
public registry is part of your availability math. Run a mirror.

---

## 6.8 Progressive delivery

Rolling update is a *deployment* strategy, not a *risk* strategy — it replaces pods whether or
not the new version is good. Progressive delivery adds **observation and automatic rollback**.

```mermaid
flowchart LR
    subgraph BG["Blue / Green"]
        B1["v1 (100%)"] --> SW["switch Service selector"] --> B2["v2 (100%)"]
    end
    subgraph CN["Canary"]
        C1["v1 95%"] & C2["v2 5%"] --> AN["analyse metrics"] --> C3["promote or abort"]
    end
```

| Strategy | Blast radius | Rollback speed | Cost | Needs |
|---|---|---|---|---|
| Rolling | All users, gradually | Minutes (reverse rollout) | Low | Nothing |
| **Blue/Green** | All users at once at cutover | **Seconds** (flip back) | 2× capacity | Traffic switch |
| **Canary** | A controlled % | Seconds | ~1.1× capacity | Traffic splitting + metrics |
| Shadow/mirror | **Zero** (traffic duplicated, responses discarded) | n/a | 2× backend load | Mirroring support |

```yaml
# Canary with Gateway API, done by hand — weights are just numbers you change
rules:
- backendRefs:
  - { name: app-stable, port: 8080, weight: 95 }
  - { name: app-canary, port: 8080, weight: 5 }
```

**Best practice:** automate the analysis. A progressive-delivery controller (Argo Rollouts,
Flagger) steps the weight up on a schedule, queries Prometheus between steps, and **aborts
automatically** if error rate or latency regresses.

```yaml
# The important part of any canary: the objective criteria, declared in advance
analysis:
  metrics:
  - name: error-rate
    interval: 1m
    thresholdRange: { max: 1 }     # abort if >1% 5xx
    query: |
      100 * sum(rate(http_requests_total{job="app-canary",status=~"5.."}[1m]))
          / sum(rate(http_requests_total{job="app-canary"}[1m]))
  - name: latency-p99
    thresholdRange: { max: 500 }
    query: histogram_quantile(0.99, sum by (le) (rate(http_request_duration_ms_bucket{job="app-canary"}[1m])))
```

**The discipline that matters more than the tool:** write the abort criteria *before* the
deploy. A human watching a dashboard is not a rollback mechanism — at 3 a.m. they will stare at
a noisy graph and hope.

---

## 6.9 Jobs and CronJobs

```yaml
apiVersion: batch/v1
kind: Job
spec:
  completions: 100
  parallelism: 10
  completionMode: Indexed        # each pod gets JOB_COMPLETION_INDEX — for sharded work
  backoffLimit: 4
  activeDeadlineSeconds: 3600    # hard wall-clock cap — prevents the zombie job
  ttlSecondsAfterFinished: 86400 # AUTO-CLEANUP. Without this, finished Jobs accumulate forever
  podFailurePolicy:              # distinguish "retry" from "give up"
    rules:
    - action: FailJob            # exit code 42 = unrecoverable, don't waste retries
      onExitCodes: { operator: In, values: [42] }
    - action: Ignore             # preemption isn't the job's fault — don't count it
      onPodConditions: [{ type: DisruptionTarget }]
```

```yaml
apiVersion: batch/v1
kind: CronJob
spec:
  schedule: "0 3 * * *"
  timeZone: "Europe/London"      # ALWAYS set this — otherwise it's the controller's zone (UTC)
  concurrencyPolicy: Forbid      # Allow | Forbid | Replace
  startingDeadlineSeconds: 300   # if missed by >5min, skip rather than stampede
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 3
```

**The three CronJob failure modes:**
1. **No `ttlSecondsAfterFinished`/history limits** → thousands of completed Jobs and Pods in
   etcd. A genuine cause of etcd quota exhaustion (Ch. 03).
2. **`concurrencyPolicy: Allow`** (the default) with a job that sometimes runs long → overlapping
   runs corrupting shared state.
3. **No `startingDeadlineSeconds`** → after a control-plane outage, every missed run fires at
   once.

**Also: CronJobs are not a reliable scheduler.** They can be missed during control-plane
unavailability. For business-critical scheduling, use a job system that tracks completion
independently and treat the CronJob as a trigger, not as the record of truth.

---

## 6.10 GitOps as the deployment model

```mermaid
flowchart LR
    DEV["Developer"] -->|"PR"| GIT[("Git — desired state")]
    CI["CI: build, test, scan, sign"] -->|"writes new digest"| GIT
    GIT -->|"agent PULLS"| AG["GitOps agent in cluster"]
    AG -->|"apply + reconcile loop"| K8S["Cluster"]
    K8S -->|"observed state"| AG
    AG -->|"drift → revert"| K8S
```

| Property | Push CI/CD | **GitOps (pull)** |
|---|---|---|
| Credentials | CI holds cluster admin creds | **Cluster pulls; CI never touches the cluster** |
| Drift | Undetected | Detected and auto-corrected |
| Audit | CI logs | **Git history = complete change record** |
| Rollback | Re-run an old pipeline | `git revert` |
| DR | Rebuild pipelines | **Point a new cluster at the repo** |

**Best-practice repository layout:**

```
platform-gitops/
├── bootstrap/root-app.yaml          # the one thing applied by hand, ever
├── clusters/
│   ├── prod-cell-01/                # per-cluster values: sizes, replicas, endpoints
│   ├── prod-cell-02/
│   └── staging/
├── platform/                        # shared platform components
│   ├── networking/ security/ observability/ identity/
└── apps/                            # app-of-apps definitions
```

**Rules:**
1. **Separate the app source repo from the deployment repo.** CI writes the new image digest to
   the deployment repo; developers never need cluster credentials.
2. **`prune: true` and `selfHeal: true`.** Without prune, deleting a file leaves the object in
   the cluster forever. Without self-heal, manual `kubectl edit` silently wins.
3. **Environment differences are *values*, not forked manifests.** Kustomize overlays or Helm
   values per cluster — never copy-paste a directory.
4. **`kubectl apply` to production becomes an incident-only action**, and it should be noisy
   (the GitOps agent will revert it, which is the correct behaviour).

---

## 6.11 PodDisruptionBudgets — protection during *voluntary* disruption

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: { name: web }
spec:
  minAvailable: 80%           # or maxUnavailable: 1
  selector: { matchLabels: { app: web } }
  unhealthyPodEvictionPolicy: AlwaysAllow   # let already-broken pods be evicted
```

A PDB constrains **voluntary** disruptions — `kubectl drain`, node upgrades, cluster autoscaler
scale-down. It does **not** protect against node crashes (involuntary).

| Pitfall | Consequence |
|---|---|
| `minAvailable: 100%` or `maxUnavailable: 0` | **Drains block forever.** Node upgrades hang. This is the classic PDB deadlock |
| No PDB at all | A node drain can take all your replicas at once |
| PDB on a single-replica Deployment | Same deadlock — either accept the disruption or run 2+ replicas |
| Stale selector matching nothing | Silently protects nothing |

**Best practice:** every production Deployment gets a PDB with `maxUnavailable: 1` (or
`minAvailable` at ~75–80%), *and* at least 2 replicas. Without the second replica the PDB is
either useless or a deadlock. `unhealthyPodEvictionPolicy: AlwaysAllow` prevents the nastier
variant where broken pods block their own replacement.

---

## 6.12 A production-grade Deployment, annotated

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: checkout
  labels:
    app.kubernetes.io/name: checkout
    app.kubernetes.io/version: "1.4.2"
    app.kubernetes.io/part-of: payments
spec:
  replicas: 6
  revisionHistoryLimit: 5
  minReadySeconds: 30
  progressDeadlineSeconds: 600
  strategy:
    rollingUpdate: { maxUnavailable: 0, maxSurge: 2 }
  selector:
    matchLabels: { app.kubernetes.io/name: checkout }
  template:
    metadata:
      labels:
        app.kubernetes.io/name: checkout
        app.kubernetes.io/version: "1.4.2"
      annotations:
        checksum/config: "a3f91c..."
    spec:
      serviceAccountName: checkout            # never `default` (Ch. 11)
      automountServiceAccountToken: false     # unless the app actually calls the API
      terminationGracePeriodSeconds: 60
      securityContext:                        # pod level (Ch. 10)
        runAsNonRoot: true
        runAsUser: 10001
        fsGroup: 10001
        seccompProfile: { type: RuntimeDefault }
      topologySpreadConstraints:              # (Ch. 07, 13)
      - maxSkew: 1
        topologyKey: topology.kubernetes.io/zone
        whenUnsatisfiable: DoNotSchedule
        labelSelector: { matchLabels: { app.kubernetes.io/name: checkout } }
      - maxSkew: 1
        topologyKey: kubernetes.io/hostname
        whenUnsatisfiable: ScheduleAnyway
        labelSelector: { matchLabels: { app.kubernetes.io/name: checkout } }
      containers:
      - name: app
        image: registry.corp.com/payments/checkout@sha256:9c7e8b...
        ports: [{ name: http, containerPort: 8080 }]
        resources:                            # (Ch. 07)
          requests: { cpu: "200m", memory: "256Mi" }
          limits:   { memory: "512Mi" }       # memory limit yes, CPU limit usually no
        securityContext:
          allowPrivilegeEscalation: false
          readOnlyRootFilesystem: true
          capabilities: { drop: ["ALL"] }
        startupProbe:
          httpGet: { path: /healthz, port: http }
          periodSeconds: 5
          failureThreshold: 60
        readinessProbe:
          httpGet: { path: /readyz, port: http }
          periodSeconds: 5
          failureThreshold: 3
        livenessProbe:
          httpGet: { path: /healthz, port: http }
          periodSeconds: 10
          failureThreshold: 6
        lifecycle:
          preStop: { exec: { command: ["/bin/sh","-c","sleep 15"] } }
        volumeMounts:
        - { name: tmp, mountPath: /tmp }      # readOnlyRootFilesystem needs writable scratch
      volumes:
      - { name: tmp, emptyDir: {} }
```

---

## 6.13 Chapter checklist

- [ ] Deployment unless stable identity/storage is genuinely required.
- [ ] `maxUnavailable: 0` on production services; `minReadySeconds` set.
- [ ] All three probes present and correctly scoped; liveness checks **no** dependencies.
- [ ] `preStop` sleep + SIGTERM handling + a grace period that exceeds p99 request time.
- [ ] Injected helpers are **native sidecars** (`initContainers` + `restartPolicy: Always`).
- [ ] Config changes force a rollout (checksum annotation or hashed ConfigMap names).
- [ ] Images pinned by digest, from a mirrored registry, signed and verified.
- [ ] Canary or blue/green with **pre-declared, automated** abort criteria.
- [ ] Jobs have `ttlSecondsAfterFinished` and `activeDeadlineSeconds`; CronJobs set `timeZone`,
      `concurrencyPolicy` and `startingDeadlineSeconds`.
- [ ] GitOps with prune + self-heal; `kubectl apply` to prod is an incident action only.
- [ ] Every production workload has ≥2 replicas and a non-deadlocking PDB.

**Next:** [Chapter 07 — Container and Pod Scaling](07-container-scaling.md)
