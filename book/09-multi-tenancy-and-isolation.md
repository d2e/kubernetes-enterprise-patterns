# Chapter 09 — Multi-Tenancy and Isolation

> **Objective:** decide honestly how much isolation you need, then implement it across all six
> dimensions. Most "multi-tenant" clusters are isolated in one dimension and wide open in the
> other five.

---

## 9.1 Soft vs hard tenancy — be honest about which you have

| | **Soft multi-tenancy** | **Hard multi-tenancy** |
|---|---|---|
| Tenants | Teams inside one organisation | Untrusted / hostile / regulated-separate |
| Trust assumption | Tenants are cooperative; mistakes, not attacks | Assume an actively malicious tenant |
| Boundary | Namespace + RBAC + quota + policy | **Cluster, or VM-isolated runtime** |
| Shared kernel | Yes | No (Kata/microVM) or heavily restricted (gVisor, user namespaces) |
| Shared control plane | Yes | No, or a virtual control plane |
| Cost | Low | High |

> **The honest rule:** **a namespace is not a security boundary against a determined attacker.**
> It is an administrative and accounting boundary with policy enforcement on top. If a container
> escape would be a reportable breach, you need kernel-level or cluster-level separation, not
> better RBAC.

### What is shared no matter how many namespaces you create

```mermaid
flowchart TB
    subgraph CLUSTER["ONE CLUSTER — everything in this box is SHARED"]
        direction TB
        CP["Control plane: etcd · apiserver · scheduler · admission"]
        CS["Cluster-scoped objects: CRDs · webhooks · ClusterRoles<br/>PriorityClasses · StorageClasses · IngressClasses"]
        PS["Platform services: DNS · ingress · logging · monitoring"]
        subgraph NODE["ONE NODE — also shared"]
            KERN["The Linux kernel"]
            HW["CPU cache · memory bandwidth · disk · NIC"]
            subgraph NSA["namespace: tenant-a"]
                PA["pods"]
            end
            subgraph NSB["namespace: tenant-b"]
                PB["pods"]
            end
        end
    end
```

> Read that diagram as a threat model: a namespace draws a line around **pods**, and nothing
> else. The kernel, the node hardware, the control plane and every cluster-scoped object sit
> *outside* that line and are common to all tenants.

- **The kernel.** One kernel exploit, every tenant is compromised.
- **The node.** CPU caches, memory bandwidth, local disk, the network interface.
- **The control plane.** etcd, the API server, the scheduler, admission.
- **Cluster-scoped objects.** **CRDs, webhooks, PriorityClasses, StorageClasses,
  ClusterRoles, IngressClasses.** A tenant that can install a CRD or a mutating webhook affects
  everyone — this is the hardest limit on soft tenancy and the reason tenants must never get
  cluster-scoped write access.
- **Shared platform services.** DNS, ingress, log pipeline, monitoring.

---

## 9.2 The six dimensions of isolation

```mermaid
flowchart TB
    T["Tenant workload"]
    T --> D1["1 CONTROL PLANE<br/>Namespace · RBAC · quota · admission"]
    T --> D2["2 NETWORK<br/>NetworkPolicy · ANP · mesh mTLS"]
    T --> D3["3 COMPUTE<br/>requests/limits · QoS · priority"]
    T --> D4["4 NODE<br/>taints · node pools · dedicated hardware"]
    T --> D5["5 RUNTIME<br/>PSA · seccomp · user namespaces · gVisor/Kata"]
    T --> D6["6 DATA<br/>StorageClass · encryption · secrets scope"]
```

A tenancy model is only as strong as its weakest dimension. Audit all six deliberately.

---

## 9.3 Dimension 1 — Control plane isolation

### Namespace as the unit of tenancy

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: team-payments
  labels:
    tenant: payments
    cost-centre: "4412"
    environment: production
    # Pod Security Admission — enforced at the namespace boundary (Ch. 10)
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: v1.34
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/warn: restricted
```

### RBAC: scope everything, grant nothing cluster-wide

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding            # Role*Binding*, namespaced — never ClusterRoleBinding for tenants
metadata: { name: payments-admin, namespace: team-payments }
roleRef:
  kind: ClusterRole          # Reusing a ClusterRole definition is fine…
  name: tenant-admin         # …as long as it's bound with a namespaced RoleBinding
  apiGroup: rbac.authorization.k8s.io
subjects:
- kind: Group
  name: "oidc:payments-admins"      # groups from the IdP (Ch. 11), never individual users
  apiGroup: rbac.authorization.k8s.io
```

**What tenants must never be granted:**

| Permission | Why it breaks tenancy |
|---|---|
| `create` on CRDs | Cluster-scoped; affects all tenants; can break the API server |
| `create` on ValidatingWebhookConfiguration / Mutating… | **Can intercept or block every write in the cluster** |
| `escalate` / `bind` on RBAC | Lets them grant themselves anything |
| `create` on PersistentVolume (not PVC) | Can mount `hostPath` and read the node |
| `*` on `nodes`, `namespaces`, `clusterroles` | Self-explanatory |
| `create` on `pods/exec` into other namespaces | Lateral movement |
| Anything in `kube-system` | Full cluster compromise |

```bash
# Audit who holds cluster-scoped power — run this monthly
kubectl get clusterrolebindings -o json | jq -r '
  .items[] | select(.roleRef.name=="cluster-admin") |
  "\(.metadata.name): \(.subjects // [] | map(.kind+"/"+.name) | join(", "))"'
```

### ResourceQuota — the accounting boundary

```yaml
apiVersion: v1
kind: ResourceQuota
metadata: { name: team-payments, namespace: team-payments }
spec:
  hard:
    requests.cpu: "100"
    requests.memory: 200Gi
    limits.cpu: "200"
    limits.memory: 400Gi
    # Object counts matter as much as compute — they protect etcd (Ch. 03)
    pods: "500"
    services: "50"
    services.loadbalancers: "2"        # each one may be a real, billed load balancer
    persistentvolumeclaims: "50"
    secrets: "100"
    configmaps: "100"
    count/deployments.apps: "100"
    count/jobs.batch: "200"
    count/cronjobs.batch: "20"
    requests.storage: 5Ti
    fast-ssd.storageclass.storage.k8s.io/requests.storage: 1Ti   # per-StorageClass caps
---
# Stop tenants from parking everything at the highest priority
apiVersion: v1
kind: ResourceQuota
metadata: { name: high-priority-cap, namespace: team-payments }
spec:
  hard: { pods: "20" }
  scopeSelector:
    matchExpressions:
    - { scopeName: PriorityClass, operator: In, values: ["production-high"] }
```

> **Critical behaviour:** once a quota sets `requests.cpu`/`requests.memory`, **every pod in
> that namespace must specify them** or creation is rejected. This is a feature — it forces
> Ch. 07's discipline — but it will break existing workloads the day you enable it. Pair it with
> a LimitRange that supplies defaults.

### LimitRange — defaults and sanity bounds

```yaml
apiVersion: v1
kind: LimitRange
metadata: { name: defaults, namespace: team-payments }
spec:
  limits:
  - type: Container
    default:        { cpu: "500m", memory: "512Mi" }   # applied as LIMITS if unset
    defaultRequest: { cpu: "100m", memory: "128Mi" }   # applied as REQUESTS if unset
    max:            { cpu: "8",    memory: "32Gi" }    # no single container may exceed this
    min:            { cpu: "10m",  memory: "16Mi" }
    maxLimitRequestRatio: { cpu: "4" }   # stops limit=16 / request=100m overcommit abuse
  - type: PersistentVolumeClaim
    max: { storage: 2Ti }
    min: { storage: 1Gi }
```

`maxLimitRequestRatio` is the underused one: it prevents a tenant from requesting almost nothing
(so the scheduler packs them densely) while setting a huge limit (so they can consume the node).
That gap is the primary soft-tenancy noisy-neighbour attack.

### Managing tenancy at scale

Hand-writing eight objects per tenant does not survive fifty tenants. Two patterns:

1. **Hierarchical namespaces** — parent/child namespaces that propagate RBAC, quotas and
   policies downward. Good when teams need sub-namespaces.
2. **A tenant CRD plus an operator** — the common enterprise answer:

```yaml
apiVersion: platform.corp.io/v1
kind: Tenant
metadata: { name: payments }
spec:
  owners: ["oidc:payments-admins"]
  costCentre: "4412"
  tier: gold
  quota: { cpu: 100, memoryGi: 200, storageTi: 5 }
  isolation: shared          # shared | dedicated-nodes | dedicated-cluster
  environments: [dev, staging, production]
```

The operator reconciles Namespaces, RBAC, ResourceQuota, LimitRange, NetworkPolicy, PSA labels,
service accounts and a GitOps project — consistently, auditably, and revocably. **This is the
single highest-value piece of in-house platform engineering** for a multi-tenant cluster: one
reviewed object creates a correct tenant, and drift is impossible.

---

## 9.4 Dimension 2 — Network isolation

Covered mechanically in Ch. 05 §5.5. The tenancy-specific layer:

```yaml
# AdminNetworkPolicy: cluster-admin rules tenants CANNOT override.
apiVersion: policy.networking.k8s.io/v1alpha1
kind: AdminNetworkPolicy
metadata: { name: tenant-baseline }
spec:
  priority: 10
  subject:
    namespaces:
      matchExpressions: [{ key: tenant, operator: Exists }]
  egress:
  - name: "deny-cloud-metadata"        # the classic credential-theft path
    action: Deny
    to: [{ networks: ["169.254.169.254/32"] }]
  - name: "deny-cross-tenant"
    action: Deny
    to:
    - namespaces:
        matchExpressions: [{ key: tenant, operator: Exists }]
    # NOTE: this denies ALL cross-namespace tenant traffic; tenants cannot re-allow it.
  - name: "allow-dns"
    action: Allow
    to: [{ namespaces: { matchLabels: { kubernetes.io/metadata.name: kube-system } } }]
    ports: [{ portNumber: { protocol: UDP, port: 53 } }]
```

```mermaid
flowchart TB
    PKT["Packet from pod A to pod B"]
    PKT --> ANP{"AdminNetworkPolicy<br/>(cluster admin, by priority)"}
    ANP -->|"Deny"| DROP1["DROPPED<br/>tenant cannot override"]
    ANP -->|"Allow"| PASS1["ALLOWED<br/>tenant cannot override"]
    ANP -->|"Pass"| NP
    ANP -->|"no rule matches"| NP{"NetworkPolicy<br/>(tenant-managed)"}
    NP -->|"a policy selects the pod<br/>and allows this flow"| PASS2["ALLOWED"]
    NP -->|"a policy selects the pod<br/>but does not allow it"| DROP2["DROPPED<br/>(implicit deny)"]
    NP -->|"no policy selects the pod"| BANP{"BaselineAdminNetworkPolicy<br/>(admin default)"}
    BANP -->|"Deny"| DROP3["DROPPED"]
    BANP -->|"Allow / none"| PASS3["ALLOWED"]
```

Three layers, in evaluation order: **AdminNetworkPolicy (admin, non-overridable) → NetworkPolicy
(tenant-managed) → BaselineAdminNetworkPolicy (admin-set default when nothing else matches)**.
The top layer is what makes tenancy enforceable: a tenant can write any NetworkPolicy they like
and still cannot reach the metadata endpoint or another tenant.

**Minimum tenancy posture:**
1. Default-deny ingress and egress in every tenant namespace.
2. Admin-level deny for the cloud metadata endpoint and for `kube-system` (except DNS).
3. Cross-tenant traffic denied by default; explicit, reviewed exceptions only.
4. Egress to the internet via a controlled gateway with allow-lists, not directly from pods.

---

## 9.5 Dimension 3 — Compute isolation (noisy neighbours)

Quotas cap the *total*; they do not stop one tenant ruining a *specific node*.

| Risk | Control |
|---|---|
| CPU starvation | CPU requests on everything; `maxLimitRequestRatio`; CPU limits for untrusted tenants |
| Memory exhaustion → node eviction | `request == limit` for memory (Ch. 07 §7.3); eviction thresholds |
| **Disk filling `/var/lib/kubelet`** | `ephemeral-storage` requests/limits + quota; `emptyDir.sizeLimit` |
| **PID exhaustion** | kubelet `podPidsLimit` (e.g. 4096) — a fork bomb otherwise kills the node |
| Inode exhaustion | Monitor `node_filesystem_files_free`; imagefs eviction thresholds |
| Network bandwidth hogging | Bandwidth annotations (CNI-dependent) or mesh rate limits |
| **I/O saturation** of a shared disk | Separate disks for etcd/containers/logs; cgroup v2 `io.max` where supported |
| Priority abuse | PriorityClass quota scopes (§9.3) |

```yaml
# ephemeral-storage is the most forgotten one — a tenant writing logs to disk can kill a node
resources:
  requests: { ephemeral-storage: "1Gi" }
  limits:   { ephemeral-storage: "4Gi" }
volumes:
- name: cache
  emptyDir: { sizeLimit: 2Gi }      # without sizeLimit, emptyDir can consume the whole node
```

```yaml
# kubelet config — a single flag that prevents an entire class of node-down incidents
podPidsLimit: 4096
```

---

## 9.6 Dimension 4 — Node-level isolation

> **Pattern:** give a tenant its own nodes when the shared kernel is an unacceptable risk, when
> a compliance regime demands physical separation, or when the workload's I/O/CPU profile is
> destructive to neighbours.

```yaml
# 1. Taint the nodes so nothing lands there by default
#    kubectl taint nodes node-21 tenant=acme:NoSchedule
#    kubectl label nodes node-21 tenant=acme

# 2. The tenant's pods tolerate it and select it
spec:
  nodeSelector: { tenant: acme }
  tolerations:
  - { key: tenant, operator: Equal, value: acme, effect: NoSchedule }
```

**The gap this leaves:** a *different* tenant can simply add the same toleration and nodeSelector
and land on acme's dedicated nodes. Taints repel the careless, not the deliberate. Close it with
admission policy:

```yaml
# Kyverno: force the right nodeSelector and forbid foreign tolerations, per namespace
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata: { name: pin-tenants-to-their-nodes }
spec:
  validationFailureAction: Enforce
  background: false
  rules:
  - name: inject-node-affinity
    match:
      any:
      - resources:
          kinds: ["Pod"]
          namespaceSelector: { matchLabels: { tenant: acme } }
    mutate:
      patchStrategicMerge:
        spec:
          nodeSelector: { tenant: acme }
          tolerations:
          - { key: tenant, operator: Equal, value: acme, effect: NoSchedule }
  - name: forbid-foreign-tolerations
    match:
      any:
      - resources:
          kinds: ["Pod"]
          namespaceSelector: { matchExpressions: [{ key: tenant, operator: Exists }] }
    context:
    - name: nsTenant                       # read the namespace's own tenant label
      apiCall:
        urlPath: "/api/v1/namespaces/{{ request.namespace }}"
        jmesPath: "metadata.labels.tenant"
    validate:
      message: "Pods may only tolerate their own tenant's taint."
      deny:
        conditions:
          all:
          - key: "{{ length(request.object.spec.tolerations[?key=='tenant']) }}"
            operator: GreaterThan
            value: 0
          - key: "{{ request.object.spec.tolerations[?key=='tenant'] | [0].value }}"
            operator: NotEquals
            value: "{{ nsTenant }}"
```

The equivalent built-in mechanism is the **PodNodeSelector** admission plugin, which applies a
namespace annotation (`scheduler.alpha.kubernetes.io/node-selector`) as a mandatory node selector
that pods cannot widen. Use whichever your distribution supports — but **do not rely on taints
alone**.

### Node isolation levels, from cheap to expensive

```mermaid
flowchart LR
    L1["1 LOGICAL<br/>namespace · RBAC · quota<br/><i>stops accidents</i>"]
    L2["2 SCHEDULING<br/>taints + enforced selectors<br/><i>stops casual co-tenancy</i>"]
    L3["3 DEDICATED NODES<br/>own node pool<br/><i>stops co-residency</i>"]
    L4["4 SANDBOXED RUNTIME<br/>gVisor · Kata · userns<br/><i>stops most container escapes</i>"]
    L5["5 DEDICATED CLUSTER<br/>own etcd · own PKI<br/><i>stops control-plane and CRD sharing</i>"]
    L6["6 DEDICATED HARDWARE<br/>separate machines and racks<br/><i>stops side-channel attacks</i>"]
    L1 --> L2 --> L3 --> L4 --> L5 --> L6
    COST["cost and operational weight ───────────────────────▶"]
```

**Cost rises steeply from left to right; so does the class of attacker you defeat.** Pick the
leftmost level that actually covers your threat model — and charge the tenant for anything
further right.

| Level | Mechanism | Stops |
|---|---|---|
| Logical | Namespace + policy | Accidents |
| Scheduling | Taints + enforced selectors | Casual co-tenancy |
| **Dedicated nodes** | Separate node pool per tenant | Shared-kernel *co-residency* within a tenant boundary |
| **Sandboxed runtime** | gVisor / Kata per pod | Most container escapes (§9.7) |
| **Dedicated cluster** | Separate control plane and etcd | Everything shared above |
| Dedicated hardware | Separate physical machines, separate racks | Side-channel and hypervisor attacks |

**Cost reality:** dedicated nodes fragment capacity. Ten tenants with dedicated pools each
running at 40% is far more expensive than one shared pool at 80%. Charge the tenant for the
isolation they ask for — that conversation usually resolves whether they truly need it.

---

## 9.7 Dimension 5 — Runtime isolation

### RuntimeClass: different sandboxes for different trust levels

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata: { name: gvisor }
handler: runsc
overhead:
  podFixed: { cpu: "80m", memory: "128Mi" }   # accounted for by the scheduler
scheduling:
  nodeSelector: { sandbox: gvisor }
---
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata: { name: kata }
handler: kata
overhead:
  podFixed: { cpu: "250m", memory: "256Mi" }
```

```yaml
spec:
  runtimeClassName: gvisor     # one line per pod
```

| Runtime | Isolation | Overhead | Trade-off |
|---|---|---|---|
| **runc** (default) | Namespaces + cgroups + seccomp, **shared kernel** | ~0 | A kernel vuln crosses the boundary |
| **gVisor** (`runsc`) | User-space kernel intercepts syscalls | ~15–30% syscall-heavy, low idle | Some syscalls unsupported; I/O-heavy workloads suffer |
| **Kata Containers** | **A real VM per pod** | ~100–250 MB RAM, ~1–2 s start | Strongest; needs nested virt or bare metal |

**Best practice:** a `sandbox` node pool running gVisor or Kata, and an admission policy that
*forces* `runtimeClassName` for namespaces labelled `trust: untrusted` — CI runners, customer
code execution, third-party plugins, anything that runs code you did not write.

### User namespaces — a large win for free

```yaml
spec:
  hostUsers: false     # map container UID 0 to an unprivileged UID on the host
```

Root inside the container becomes a non-root user on the node. This neutralises a whole class of
escapes where a container escape yields host root. It requires kernel and runtime support and
has gone through beta in recent releases — **check availability in your version and enable it
wherever you can.** It is the cheapest meaningful hardening step available.

### Pod Security Admission as the floor

```yaml
metadata:
  labels:
    pod-security.kubernetes.io/enforce: restricted   # Ch. 10 details what this blocks
```

| Level | Allows |
|---|---|
| `privileged` | Everything. Only for genuinely privileged system namespaces |
| `baseline` | Blocks the obvious escapes (hostPID, hostNetwork, privileged, hostPath) |
| **`restricted`** | Also requires non-root, seccomp, dropped capabilities, no privilege escalation |

**Every tenant namespace is `restricted`.** Exceptions are per-namespace, documented, time-boxed
and reviewed — not a cluster-wide downgrade.

---

## 9.8 Dimension 6 — Data isolation

| Concern | Control |
|---|---|
| Tenant mounting another's volume | PVCs are namespaced; **never grant PV create** |
| `hostPath` mounts | Blocked by PSA `baseline`/`restricted`. Non-negotiable |
| Storage class abuse | Per-StorageClass quota (§9.3); RBAC on StorageClass |
| Secrets exposure | Namespaced; **the Node authorizer** limits each kubelet to its own pods' secrets (Ch. 02 §2.5) |
| Encryption | Encryption at rest for etcd (Ch. 10); encrypted volumes per tenant key |
| Backup separation | Per-tenant backup scope and per-tenant restore (Ch. 14) |
| Snapshot leakage | RBAC on VolumeSnapshot/VolumeSnapshotContent |

**Reminder from Ch. 03:** an etcd snapshot contains **every tenant's Secrets**. Backup access is
a cross-tenant superpower and must be controlled accordingly.

---

## 9.9 Virtual control planes

Between "a namespace" and "a whole cluster" sits a useful middle option: a **virtual cluster** —
a tenant gets their own API server and etcd (running as pods inside a host namespace), while
their workloads are syncer-mapped onto the host cluster's nodes.

| | Namespace | **Virtual cluster** | Dedicated cluster |
|---|---|---|---|
| Tenant can install CRDs | No | **Yes — isolated to them** | Yes |
| Tenant can be cluster-admin | No | **Yes, of their virtual cluster** | Yes |
| Own API server version | No | Often yes | Yes |
| Node/kernel isolation | No | **No — still shared nodes** | Yes |
| Cost | Lowest | Low–medium | Highest |

**Use it when** the pain point is *API-level* — tenants wanting CRDs, operators, webhooks, their
own RBAC — rather than *kernel-level*. It solves the "cluster-scoped objects are shared" problem
from §9.1, which is the most common reason teams ask for their own cluster. It does **not**
provide security isolation at the node level; combine with sandboxed runtimes if that matters.

---

## 9.10 Choosing a tenancy model

```mermaid
flowchart TD
    Q1{"Would a container escape<br/>be a reportable breach?"}
    Q1 -->|Yes| Q2{"Compliance requires<br/>physical separation?"}
    Q2 -->|Yes| HARD["Dedicated cluster<br/>(own etcd, own PKI, own nodes)"]
    Q2 -->|No| SAND["Shared cluster + dedicated nodes<br/>+ gVisor/Kata + user namespaces"]
    Q1 -->|No| Q3{"Do tenants need CRDs,<br/>operators or cluster-admin?"}
    Q3 -->|Yes| VC["Virtual clusters on a shared host cluster"]
    Q3 -->|No| Q4{"Noisy-neighbour or<br/>special hardware needs?"}
    Q4 -->|Yes| NODE["Shared cluster + dedicated node pools"]
    Q4 -->|No| SOFT["Shared cluster, namespace-per-tenant<br/>+ quota + policy + NetworkPolicy"]
```

---

## 9.11 Tenant onboarding — the checklist that becomes your operator

Every tenant gets, atomically and from Git:

1. Namespace(s) with tenant, cost-centre and PSA labels.
2. RoleBindings to **IdP groups**, never to individuals.
3. ResourceQuota (compute **and** object counts) + priority-scoped quota.
4. LimitRange with defaults, bounds and `maxLimitRequestRatio`.
5. Default-deny NetworkPolicy + explicit DNS allow.
6. A dedicated ServiceAccount; `default` SA left with zero permissions.
7. A GitOps project scoped to their namespaces only.
8. Monitoring: a dashboard, alert routing to **their** on-call, and cost attribution.
9. Log pipeline tenancy (their logs, their retention, their access).
10. Documented limits, escalation path, and the exceptions they have been granted.

> **If this takes more than one reviewed pull request, it will be done inconsistently. Automate
> it before tenant number five.**

---

## 9.12 Chapter checklist

- [ ] Tenancy model chosen deliberately and written down (soft / nodes / sandbox / virtual / separate cluster).
- [ ] No tenant holds cluster-scoped create rights — especially CRDs and webhooks.
- [ ] ResourceQuota covers compute **and** object counts; LimitRange supplies defaults and ratios.
- [ ] Default-deny network policy everywhere; admin-level policies tenants cannot override.
- [ ] Cloud metadata endpoint blocked cluster-wide.
- [ ] `ephemeral-storage` limits, `emptyDir.sizeLimit` and `podPidsLimit` set.
- [ ] Dedicated nodes enforced by admission, not by taints alone.
- [ ] Untrusted workloads run under a sandboxed RuntimeClass; user namespaces enabled where available.
- [ ] PSA `restricted` enforced in every tenant namespace; exceptions documented and time-boxed.
- [ ] Tenant onboarding is a single automated, reviewable operation.

**Next:** [Chapter 10 — Security Hardening](10-security-hardening.md)
