# Chapter 15 — Building Operators

> **Objective:** encode operational knowledge as software. An operator is a controller plus a
> custom resource: you teach the cluster what "a healthy database" means, and then it maintains
> that for you at 3 a.m. without paging anyone. This chapter walks the ladder from a 40-line
> Python prototype to a production Go controller, and names the mistakes at each rung.

---

## 15.1 What an operator actually is

```mermaid
flowchart LR
    CR["Custom Resource<br/>(your declarative API)"] --> API["kube-apiserver"]
    API -->|"watch"| INF["Informer<br/>(cached, shared)"]
    INF --> WQ["Work queue<br/>dedup · rate-limit · retry"]
    WQ --> REC["Reconcile(name, namespace)"]
    REC --> OBS["1. Observe actual state"]
    OBS --> DIFF["2. Diff against spec"]
    DIFF --> ACT["3. Take ONE step toward desired"]
    ACT --> ST["4. Write status"]
    ST --> API
    ACT -.->|"error or not-done-yet"| WQ
```

**The whole idea in one sentence:** an operator is the same level-triggered reconciliation loop
Kubernetes uses for Deployments (Ch. 01 §1.1), applied to *your* domain.

| You get | Because |
|---|---|
| A declarative API for your service | A CRD is a first-class Kubernetes resource |
| RBAC, audit, admission, quota for free | It goes through the normal API path (Ch. 01 §1.3) |
| `kubectl get databases` | CRDs integrate with every Kubernetes tool |
| GitOps for your domain | It is just YAML in Git (Ch. 14 §14.2) |
| Self-healing | The loop never stops running |

### When *not* to build one

| Situation | Do this instead |
|---|---|
| You just need to template YAML | Helm or Kustomize |
| A one-off task | A Job |
| Something runs on a schedule | A CronJob |
| A vendor operator already exists and is maintained | **Use it.** Operators are a long-term maintenance commitment |
| The logic has no ongoing state to reconcile | A CLI or a CI step |

> **Anti-pattern: the operator that is really a bash script in a trench coat.** If your
> `Reconcile` only ever runs once per object and never converges anything, you wrote an
> installer. Installers are fine — they just do not need a controller, a CRD, leader election
> and a 3-replica deployment.

---

## 15.2 Designing the Custom Resource

The CRD is a **public API**. You will live with it for years, and changing it is a migration.
Spend real time here.

```yaml
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: databases.platform.corp.io
spec:
  group: platform.corp.io
  scope: Namespaced                  # Namespaced unless it genuinely is cluster-wide
  names:
    kind: Database
    plural: databases
    singular: database
    shortNames: [db]
    categories: [platform]           # `kubectl get platform` shows all your CRs
  versions:
  - name: v1alpha1
    served: true
    storage: true                    # EXACTLY ONE version may be the storage version
    subresources:
      status: {}                     # separates spec (user-owned) from status (you-owned)
      scale:                         # makes `kubectl scale` and HPA work on your CR
        specReplicasPath: .spec.replicas
        statusReplicasPath: .status.replicas
        labelSelectorPath: .status.selector
    additionalPrinterColumns:        # what `kubectl get databases` shows — do not skip this
    - { name: Engine,  type: string, jsonPath: .spec.engine }
    - { name: Version, type: string, jsonPath: .spec.version }
    - { name: Ready,   type: string, jsonPath: ".status.conditions[?(@.type=='Ready')].status" }
    - { name: Age,     type: date,   jsonPath: .metadata.creationTimestamp }
    schema:
      openAPIV3Schema:
        type: object
        required: [spec]
        properties:
          spec:
            type: object
            required: [engine, version, storageGi]
            properties:
              engine:
                type: string
                enum: [postgres, mysql]
              version:
                type: string
                pattern: '^[0-9]+\.[0-9]+$'
              replicas:
                type: integer
                minimum: 1
                maximum: 9
                default: 3
              storageGi:
                type: integer
                minimum: 10
              backup:
                type: object
                properties:
                  schedule: { type: string }
                  retentionDays: { type: integer, minimum: 1, default: 30 }
            # CEL validation (GA since 1.29) — cross-field rules the schema cannot express
            x-kubernetes-validations:
            - rule: "self.replicas % 2 == 1"
              message: "replicas must be odd so the cluster can hold quorum"
            - rule: "!has(oldSelf.engine) || self.engine == oldSelf.engine"
              message: "engine is immutable"
            - rule: "self.storageGi >= oldSelf.storageGi"
              message: "storage can only grow, never shrink"
          status:
            type: object
            properties:
              observedGeneration: { type: integer }
              phase: { type: string }
              conditions:
                type: array
                items:
                  type: object
                  required: [type, status, lastTransitionTime, reason]
                  properties:
                    type:               { type: string }
                    status:             { type: string, enum: ["True","False","Unknown"] }
                    observedGeneration: { type: integer }
                    lastTransitionTime: { type: string, format: date-time }
                    reason:             { type: string }
                    message:            { type: string }
                x-kubernetes-list-type: map
                x-kubernetes-list-map-keys: [type]
```

### The design rules that matter

| Rule | Why |
|---|---|
| **Spec is the user's; status is yours** | Never read your own decisions back out of spec |
| **Use the `status` subresource** | Otherwise a status write bumps `metadata.generation` and you reconcile yourself in a loop, forever |
| **Immutability via CEL, not documentation** | `oldSelf` rules reject bad updates at admission, before you have to handle them |
| **`observedGeneration` in status** | The only way for a user to know whether you have seen their latest change |
| **Standard `conditions`** | Every Kubernetes tool understands them; `phase` strings are a dead end |
| **Printer columns** | `kubectl get` with no useful output is a bad API |
| **Defaults in the schema** | Applied by the API server, so every client agrees |
| Start at `v1alpha1` | It sets expectations that the API may change |

> **The single most common CRD bug:** forgetting `subresources: { status: {} }`. Without it,
> your status update is a normal spec update, `generation` increments, your watch fires, you
> reconcile, you write status again — a hot loop that will show up as etcd write volume
> (Ch. 03 §3.8) long before anyone notices the operator is the cause.

### Conditions, done properly

```go
meta.SetStatusCondition(&db.Status.Conditions, metav1.Condition{
    Type:               "Ready",
    Status:             metav1.ConditionFalse,
    ObservedGeneration: db.Generation,
    Reason:             "WaitingForStatefulSet",   // CamelCase, machine-readable
    Message:            "2/3 replicas ready",      // human-readable, no secrets
})
```

Use a small, stable vocabulary — the upstream convention is:

| Condition | Meaning |
|---|---|
| `Ready` | The thing is fully usable right now |
| `Progressing` | Converging toward spec |
| `Degraded` | Serving, but not at full health/redundancy |
| `Available` | Minimum viable capacity exists |

---

## 15.3 Rung 1 — a working operator in 40 lines (Python / kopf)

Perfect for learning the loop, for internal glue, and for prototyping the API before you commit
to Go.

```python
import kopf, kubernetes, yaml

@kopf.on.create('platform.corp.io', 'v1alpha1', 'databases')
@kopf.on.update('platform.corp.io', 'v1alpha1', 'databases')
def reconcile(spec, name, namespace, patch, logger, **_):
    sts = yaml.safe_load(f"""
      apiVersion: apps/v1
      kind: StatefulSet
      metadata:
        name: {name}
      spec:
        serviceName: {name}
        replicas: {spec.get('replicas', 3)}
        selector: {{ matchLabels: {{ app: {name} }} }}
        template:
          metadata: {{ labels: {{ app: {name} }} }}
          spec:
            containers:
            - name: db
              image: {spec['engine']}:{spec['version']}
              volumeMounts: [{{ name: data, mountPath: /var/lib/data }}]
        volumeClaimTemplates:
        - metadata: {{ name: data }}
          spec:
            accessModes: [ReadWriteOnce]
            resources: {{ requests: {{ storage: {spec['storageGi']}Gi }} }}
    """)

    # Sets ownerReferences so the StatefulSet is garbage-collected with the Database.
    kopf.adopt(sts)

    apps = kubernetes.client.AppsV1Api()
    try:
        apps.create_namespaced_stateful_set(namespace, sts)
        logger.info("created statefulset")
    except kubernetes.client.ApiException as e:
        if e.status != 409:
            raise
        apps.patch_namespaced_stateful_set(name, namespace, sts)   # idempotent update

    patch.status['phase'] = 'Reconciled'
```

```bash
pip install kopf kubernetes
kopf run operator.py --verbose      # runs locally against your kubeconfig
```

**What this teaches you, correctly:**
- Reconcile is **idempotent** — create-or-update, never "create once".
- `kopf.adopt()` sets `ownerReferences`, so deleting the `Database` cascades to the
  StatefulSet via Kubernetes' own garbage collector. **Free cleanup — use it instead of
  writing deletion logic.**
- Status is written through a patch, not by mutating spec.

**What it is missing for production:** leader election, structured conditions, finalizers for
external resources, retry/backoff tuning, metrics, and a test suite. That is the next rung.

> **Honest guidance:** kopf operators *can* run in production for low-stakes internal
> automation, and plenty do. But the Python client's watch handling, memory profile and
> typing are weaker than controller-runtime's. If the operator manages anything that losing
> would constitute an incident, write it in Go.

---

## 15.4 Rung 2 — production Go with controller-runtime

```bash
kubebuilder init --domain corp.io --repo github.com/corp/db-operator
kubebuilder create api --group platform --version v1alpha1 --kind Database
```

```go
func (r *DatabaseReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    log := logf.FromContext(ctx)

    // 1. OBSERVE — fetch from the CACHE, not the API server.
    var db platformv1alpha1.Database
    if err := r.Get(ctx, req.NamespacedName, &db); err != nil {
        // NotFound is normal: the object was deleted and GC handled the children.
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }

    // 2. DELETION — only needed for state OUTSIDE the cluster (see §15.5).
    if !db.DeletionTimestamp.IsZero() {
        return r.finalize(ctx, &db)
    }
    if !controllerutil.ContainsFinalizer(&db, dbFinalizer) {
        controllerutil.AddFinalizer(&db, dbFinalizer)
        return ctrl.Result{}, r.Update(ctx, &db)
    }

    // 3. ACT — declare what we want and apply it. Server-Side Apply makes this
    //    idempotent and gives us a clear field-ownership story (§15.6).
    sts := desiredStatefulSet(&db)
    if err := ctrl.SetControllerReference(&db, sts, r.Scheme); err != nil {
        return ctrl.Result{}, err
    }
    if err := r.Patch(ctx, sts, client.Apply,
        client.FieldOwner("database-operator"), client.ForceOwnership); err != nil {
        r.setCondition(&db, "Ready", metav1.ConditionFalse, "ApplyFailed", err.Error())
        _ = r.Status().Update(ctx, &db)
        return ctrl.Result{}, err        // returning err requeues with exponential backoff
    }

    // 4. STATUS — always reflect reality, and always stamp observedGeneration.
    var live appsv1.StatefulSet
    if err := r.Get(ctx, client.ObjectKeyFromObject(sts), &live); err != nil {
        return ctrl.Result{}, err
    }
    db.Status.ObservedGeneration = db.Generation
    db.Status.Replicas = live.Status.ReadyReplicas

    if live.Status.ReadyReplicas == *sts.Spec.Replicas {
        r.setCondition(&db, "Ready", metav1.ConditionTrue, "AllReplicasReady", "")
    } else {
        r.setCondition(&db, "Ready", metav1.ConditionFalse, "ScalingUp",
            fmt.Sprintf("%d/%d ready", live.Status.ReadyReplicas, *sts.Spec.Replicas))
    }
    if err := r.Status().Update(ctx, &db); err != nil {
        return ctrl.Result{}, err
    }

    // 5. No periodic requeue needed — Owns() wakes us when the StatefulSet changes.
    return ctrl.Result{}, nil
}

func (r *DatabaseReconciler) SetupWithManager(mgr ctrl.Manager) error {
    return ctrl.NewControllerManagedBy(mgr).
        For(&platformv1alpha1.Database{}).
        Owns(&appsv1.StatefulSet{}).        // child changes trigger the parent's reconcile
        Owns(&corev1.Service{}).
        WithOptions(controller.Options{MaxConcurrentReconciles: 4}).
        Complete(r)
}
```

### The rules encoded above

| Rule | Why it matters |
|---|---|
| **Read from the cache (`r.Get`)**, never a direct API call | Ch. 01 §1.4 — an uncached lister is how operators take down API servers |
| **`Owns()` instead of a resync ticker** | Event-driven; no polling load on etcd |
| **Return `err` to requeue** | controller-runtime applies exponential backoff for you |
| **`RequeueAfter` only for genuine time-based waits** | e.g. "check the backup again in 5 minutes" |
| **Never block in Reconcile** | No `time.Sleep`, no waiting for a database to finish starting. Return and be called again |
| **One step per invocation** | Reconcile is called many times; converge incrementally |
| **`MaxConcurrentReconciles`** | Parallelism across objects, serialised per object key |

> **The cardinal sin: a `Reconcile` that is not idempotent.** It will be called again for the
> same object — after a restart, after a conflict, after a child changes, for no reason at all.
> If calling it twice creates two of something, you have a bug that only appears under load.

---

## 15.5 Finalizers — necessary, and a classic way to wedge a cluster

**You do not need a finalizer to clean up Kubernetes objects.** `ownerReferences` plus garbage
collection handle that. You need one only for state the cluster cannot see: a cloud bucket, a
DNS record, an external database, a licence seat.

```mermaid
flowchart TB
    DEL["kubectl delete database foo"]
    DEL --> TS["API server sets deletionTimestamp<br/>object is NOT removed — finalizers present"]
    TS --> REC["Your reconcile sees DeletionTimestamp != nil"]
    REC --> EXT["Delete the external resource<br/>(idempotent — it may already be gone)"]
    EXT --> OK{"succeeded?"}
    OK -->|"yes"| RM["Remove your finalizer from the list"]
    OK -->|"no"| RETRY["Return error → backoff → retry"]
    RM --> GONE["API server removes the object<br/>GC cascades to owned children"]
    RETRY --> REC
```

```go
func (r *DatabaseReconciler) finalize(ctx context.Context, db *v1alpha1.Database) (ctrl.Result, error) {
    if !controllerutil.ContainsFinalizer(db, dbFinalizer) {
        return ctrl.Result{}, nil        // already done
    }
    if err := r.deleteExternalBackupBucket(ctx, db); err != nil {
        return ctrl.Result{}, err        // retry with backoff — do NOT drop the finalizer
    }
    controllerutil.RemoveFinalizer(db, dbFinalizer)
    return ctrl.Result{}, r.Update(ctx, db)
}
```

**The deadlock:** if your operator is uninstalled while finalizers remain, **every one of those
objects becomes undeletable**, and `kubectl delete namespace` hangs in `Terminating` forever,
because namespace deletion waits for all contained objects.

```bash
# Diagnose a namespace stuck Terminating
kubectl get namespace stuck -o jsonpath='{.status.conditions}' | jq
kubectl api-resources --verbs=list --namespaced -o name \
  | xargs -n1 kubectl get -n stuck --ignore-not-found 2>/dev/null

# Break glass — ONLY after confirming the external resources really are gone,
# because this abandons whatever the finalizer was protecting.
kubectl patch database foo -n stuck --type=merge -p '{"metadata":{"finalizers":null}}'
```

**Rules:** one finalizer per controller, named `<group>/<purpose>` so ownership is obvious;
cleanup must be **idempotent** (the external thing may already be deleted); never block
indefinitely; and document the break-glass procedure in your runbook (Appendix B).

---

## 15.6 Server-Side Apply and field ownership

The old pattern — `Get`, mutate, `Update` — fights with every other writer and loses changes.
**Server-Side Apply** instead declares *only the fields you own*, and the API server tracks
ownership per field.

```go
r.Patch(ctx, sts, client.Apply,
    client.FieldOwner("database-operator"),
    client.ForceOwnership)   // take ownership of fields a previous manager (e.g. kubectl) holds
```

| Problem | SSA's answer |
|---|---|
| Two controllers fighting over one object | Each owns distinct fields; conflicts are reported, not silently lost |
| Removing a field you previously set | Omit it from your apply and it is removed |
| `kubectl apply` by a human clobbering the operator | `ForceOwnership` reclaims the field, and `managedFields` records who did what |
| Read-modify-write conflicts (409) | Eliminated — you never read first |

```bash
kubectl get sts my-db -o yaml --show-managed-fields | yq '.metadata.managedFields[].manager'
# database-operator
# kubectl-edit        ← someone edited by hand; now you know
```

**Use SSA for everything an operator writes.** It is the single biggest robustness upgrade
available to a controller, and it removes an entire class of "the operator reverted my change /
the operator lost my change" tickets.

---

## 15.7 Rung 3 — the advanced concerns

### Leader election

```go
mgr, err := ctrl.NewManager(cfg, ctrl.Options{
    LeaderElection:          true,
    LeaderElectionID:        "db-operator.platform.corp.io",
    LeaderElectionNamespace: "platform-system",
})
```

Run **3 replicas with leader election**, not 1. One active, two warm standbys: you get fast
failover without concurrent reconciles double-creating resources (Ch. 04 §4.2).

### Webhooks — defaulting and validation

Prefer CEL in the CRD (§15.2) wherever it suffices. Reach for a webhook only when you need to
consult *other objects* or external state.

```go
func (d *Database) ValidateUpdate(old runtime.Object) (admission.Warnings, error) {
    oldDB := old.(*Database)
    if d.Spec.Engine != oldDB.Spec.Engine {
        return nil, field.Forbidden(field.NewPath("spec","engine"), "engine is immutable")
    }
    return nil, nil
}
```

**And remember Ch. 10 §10.3:** a webhook is an availability dependency on the write path.
3 replicas, anti-affinity, PDB, tight scope, `timeoutSeconds: 5`, system namespaces excluded.

### Multi-version APIs and conversion

When `v1alpha1` must become `v1beta1`:

```yaml
spec:
  conversion:
    strategy: Webhook          # or None, if the versions are structurally identical
    webhook:
      conversionReviewVersions: ["v1"]
      clientConfig:
        service: { name: db-operator-webhook, namespace: platform-system, path: /convert }
```

**Rules:** exactly one storage version; serve old versions for at least one full release cycle;
conversion must be **lossless round-trip** (use annotations to stash fields the older version
cannot express); and migrate stored objects before you stop serving a version
(`kubectl get databases -A -o yaml | kubectl replace -f -` rewrites them at the new storage
version).

### Observability for your operator

```go
var reconcileErrors = prometheus.NewCounterVec(
    prometheus.CounterOpts{Name: "database_operator_reconcile_errors_total"},
    []string{"namespace", "reason"},
)
```

controller-runtime already exports the signals that matter:

| Metric | Watch for |
|---|---|
| `controller_runtime_reconcile_total{result="error"}` | Error rate |
| `controller_runtime_reconcile_time_seconds` | p99 — slow reconciles starve the queue |
| `workqueue_depth` | **Rising depth = you are falling behind.** The key saturation signal |
| `workqueue_retries_total` | A hot object stuck in a retry loop |
| `rest_client_requests_total` | **Your API server load.** A spike here is your operator misbehaving |

And emit **Events** on the CR, because that is where users look:

```go
r.Recorder.Eventf(db, corev1.EventTypeWarning, "ProvisionFailed",
    "storage class %q not found", db.Spec.StorageClass)
```

> Keep Events rare and meaningful. An operator emitting an Event every reconcile is a
> documented cause of etcd pressure (Ch. 03 §3.8).

### RBAC — least privilege for the operator itself

```yaml
# An operator with cluster-admin is a cluster-takeover primitive (Ch. 10 §10.5).
rules:
- apiGroups: ["platform.corp.io"]
  resources: ["databases", "databases/status", "databases/finalizers"]
  verbs: ["get","list","watch","update","patch"]
- apiGroups: ["apps"]
  resources: ["statefulsets"]
  verbs: ["get","list","watch","create","update","patch","delete"]
- apiGroups: [""]
  resources: ["events"]
  verbs: ["create","patch"]
```

Scope to specific namespaces with RoleBindings where you can. Give the operator its own APF
lane (Ch. 04 §4.4) so a bug cannot starve the kubelets.

### Testing

```go
// envtest runs a REAL apiserver + etcd — no mocks, no lies about API behaviour.
func TestReconcile(t *testing.T) {
    env := &envtest.Environment{CRDDirectoryPaths: []string{"../config/crd/bases"}}
    cfg, _ := env.Start()
    defer env.Stop()
    // ... create a Database, run the reconciler, assert the StatefulSet exists ...
    // Then run it a SECOND time and assert nothing changed — the idempotence test.
}
```

| Test | Proves |
|---|---|
| **envtest integration** | Your CRD schema, defaults and CEL rules actually work |
| **Reconcile twice, assert no diff** | **Idempotence.** The single most valuable test you can write |
| Delete mid-reconcile | Finalizers do not deadlock |
| Conflict injection (409) | You retry rather than losing writes |
| Upgrade test (old CRs, new operator) | Conversion and defaulting are safe |

---

## 15.8 The operator capability ladder

The community maturity model, and a realistic target for an internal operator:

```mermaid
flowchart LR
    L1["I · BASIC INSTALL<br/>provision the thing"] --> L2["II · SEAMLESS UPGRADES<br/>app and operator versions"]
    L2 --> L3["III · FULL LIFECYCLE<br/>backup · restore · failover · scaling"]
    L3 --> L4["IV · DEEP INSIGHTS<br/>metrics · alerts · logs · events"]
    L4 --> L5["V · AUTO PILOT<br/>auto-scaling · auto-tuning · auto-remediation"]
```

| Level | Realistic for |
|---|---|
| I–II | Most internal platform operators. **Aim here first and ship** |
| III | Anything stateful you are on call for |
| IV | Required before you can claim an SLO on it (Ch. 13) |
| V | Vendors and mature platform teams only |

**Ship Level I, run it, then climb.** A Level V design that never ships helps nobody.

---

## 15.9 Operator anti-patterns

| Anti-pattern | Consequence | Fix |
|---|---|---|
| Polling the API in a loop | Crushes the API server as object count grows | Informers + `Owns()` |
| Writing status every reconcile, unchanged | etcd write amplification, revision churn | Only write when it actually differs |
| No `status` subresource | Infinite self-triggered reconcile loop | Add it (§15.2) |
| Non-idempotent reconcile | Duplicate resources under retry | Create-or-apply, always |
| `time.Sleep` inside Reconcile | Blocks a worker; queue backs up | `RequeueAfter` |
| Finalizer with non-idempotent cleanup | Namespaces stuck `Terminating` forever | §15.5 |
| cluster-admin RBAC | A bug becomes a cluster compromise | Least privilege |
| One replica, no leader election | Single point of failure for your domain | 3 replicas + leader election |
| Secrets written into CR **spec** | Secrets in plaintext, in Git, in etcd, in `kubectl get -o yaml` | Reference a Secret by name |
| Reconciling the whole world on every event | O(n²) behaviour at scale | Reconcile one object key |
| Business logic in a webhook | Admission latency on every write; hard failure mode | Do it in the controller |

---

## 15.10 Chapter checklist

- [ ] You confirmed an operator is the right tool (not Helm, a Job, or a vendor operator).
- [ ] CRD has `status` subresource, printer columns, CEL validation and schema defaults.
- [ ] Immutability and cross-field rules enforced at admission, not in docs.
- [ ] Status uses standard `conditions` plus `observedGeneration`.
- [ ] Reconcile is idempotent, non-blocking, single-step, and reads from the cache.
- [ ] Children use `ownerReferences`; finalizers exist **only** for external state.
- [ ] Finalizer cleanup is idempotent and has a documented break-glass procedure.
- [ ] All writes use Server-Side Apply with a stable `FieldOwner`.
- [ ] 3 replicas with leader election; operator has its own APF lane.
- [ ] RBAC is least-privilege and scoped; no cluster-admin.
- [ ] Metrics scraped; `workqueue_depth` alerted on; Events are rare and meaningful.
- [ ] envtest suite includes a reconcile-twice idempotence test and an upgrade test.
- [ ] API versioning plan exists before the first external consumer.

**Next:** [Chapter 16 — GPU and Accelerated Computing](16-gpu-and-accelerators.md)
