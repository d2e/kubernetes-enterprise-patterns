# Chapter 10 — Security Hardening

> **Objective:** build a cluster where a compromised container is an incident, not a breach.
> Defence in depth across build, admission, runtime, data and audit — each layer assuming the
> one above it has already failed.

---

## 10.1 Threat model first

Security without a threat model is shopping. Name the attacker and the asset.

| Threat | Entry point | Impact | Primary control |
|---|---|---|---|
| **Container escape** | Kernel vuln, privileged pod, hostPath | Node compromise → all pods on it | PSA `restricted`, seccomp, user namespaces, sandboxed runtime |
| **Lateral movement** | Flat pod network | Reach any service, any database | Default-deny NetworkPolicy, mTLS |
| **Credential theft** | Mounted SA token, cloud metadata, env vars | Cluster or cloud takeover | Bound tokens, metadata blocking, no long-lived secrets |
| **Supply chain** | Malicious or vulnerable image/chart | Arbitrary code with your identity | Signing + admission verification, provenance |
| **Privilege escalation via RBAC** | Over-broad roles, `escalate`, `bind` | cluster-admin | Least privilege, regular RBAC audit |
| **etcd data theft** | Backup bucket, direct etcd access, stolen snapshot | **Every secret in the cluster, plaintext** | Encryption at rest, etcd mTLS, backup ACLs |
| **Control-plane DoS** | Unbounded client, hostile tenant | Cluster-wide outage | APF (Ch. 04), quotas (Ch. 09) |
| **Malicious insider** | Legitimate credentials | Anything their role allows | Audit logging, SoD, short-lived access, break-glass review |

> **The single highest-impact realisation:** by default, **every Secret in your cluster sits in
> etcd in plaintext**, and an etcd snapshot is a complete copy of all of them. Fix that first
> (§10.6), then worry about the rest.

### The 4 C's

```mermaid
flowchart TB
    C1["CLOUD / DATACENTRE<br/>network, IAM, physical, hypervisor"]
    C2["CLUSTER<br/>API server, etcd, RBAC, admission, audit"]
    C3["CONTAINER<br/>image contents, registry, runtime privileges"]
    C4["CODE<br/>dependencies, secrets in source, app vulns"]
    C1 --> C2 --> C3 --> C4
```

Each layer can only be as secure as the one containing it. A perfectly hardened pod on a node
whose cloud IAM role is `AdministratorAccess` is not secure.

---

## 10.2 Pod Security Admission — the non-negotiable floor

PSA is built in, needs no webhook, and is enforced at namespace granularity.

```yaml
metadata:
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: v1.34   # PIN IT — "latest" changes under you
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/warn: restricted
```

### What `restricted` actually requires

```yaml
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 10001
    fsGroup: 10001
    seccompProfile: { type: RuntimeDefault }
  containers:
  - name: app
    securityContext:
      allowPrivilegeEscalation: false      # blocks setuid binaries gaining privileges
      privileged: false
      readOnlyRootFilesystem: true         # not required by PSA, but do it anyway
      capabilities:
        drop: ["ALL"]
        # add: ["NET_BIND_SERVICE"]        # the ONLY capability `restricted` permits adding
```

Also forbidden: `hostNetwork`, `hostPID`, `hostIPC`, `hostPath` volumes, host ports, and all
volume types outside a safe allow-list (configMap, secret, emptyDir, PVC, projected, downwardAPI,
ephemeral).

### Rollout strategy — how to adopt it without breaking production

```yaml
# Step 1: observe only. Nothing is blocked; violations appear in audit logs and kubectl warnings.
pod-security.kubernetes.io/warn: restricted
pod-security.kubernetes.io/audit: restricted
# Step 2: enforce the easier level first
pod-security.kubernetes.io/enforce: baseline
# Step 3: enforce restricted, namespace by namespace, once violations are fixed
pod-security.kubernetes.io/enforce: restricted
```

```bash
# Find what would break, before it breaks:
kubectl label --dry-run=server --overwrite ns team-payments \
  pod-security.kubernetes.io/enforce=restricted
```

**Best practice:** `restricted` everywhere; `privileged` only in a short, named list of system
namespaces (CNI, CSI, monitoring agents), each with a written justification. `baseline` is a
migration step, not a destination.

Also set the kubelet-wide default so even unlabelled namespaces get a seccomp profile:

```yaml
# kubelet configuration
seccompDefault: true      # applies RuntimeDefault to all pods that don't specify one
```

---

## 10.3 Admission control: policy as code

```mermaid
flowchart LR
    REQ["Write request"] --> MUT["Mutating: built-in → policies → webhooks"]
    MUT --> VAL["Schema validation"]
    VAL --> VAP["ValidatingAdmissionPolicy (CEL, in-process)"]
    VAP --> VWH["Validating webhooks (Kyverno, Gatekeeper)"]
    VWH --> ETCD[("etcd")]
```

### Prefer ValidatingAdmissionPolicy where you can

CEL evaluated **inside** the API server: no network hop, no extra pod, no availability
dependency, no `failurePolicy` dilemma (Ch. 01 §1.3).

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata: { name: require-resource-requests }
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
    - apiGroups: [""]
      apiVersions: ["v1"]
      operations: ["CREATE", "UPDATE"]
      resources: ["pods"]
  validations:
  - expression: >
      object.spec.containers.all(c,
        has(c.resources.requests) &&
        'cpu' in c.resources.requests &&
        'memory' in c.resources.requests)
    message: "Every container must set CPU and memory requests."
  - expression: "!object.spec.containers.exists(c, c.image.endsWith(':latest'))"
    message: "Image tag ':latest' is not permitted."
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata: { name: require-resource-requests }
spec:
  policyName: require-resource-requests
  validationActions: ["Deny", "Audit"]
  matchResources:
    namespaceSelector:
      matchExpressions: [{ key: tenant, operator: Exists }]
```

### Use a policy engine for what CEL cannot do

Kyverno/Gatekeeper remain necessary for **mutation**, **generation** (create a default
NetworkPolicy in every new namespace), **image signature verification**, and cross-object
lookups.

```yaml
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata: { name: verify-image-signatures }
spec:
  validationFailureAction: Enforce
  webhookTimeoutSeconds: 10
  rules:
  - name: verify-signed
    match:
      any: [{ resources: { kinds: ["Pod"] } }]
    verifyImages:
    - imageReferences: ["registry.corp.com/*"]
      failurePolicy: Fail
      attestors:
      - entries:
        - keys:
            publicKeys: |-
              -----BEGIN PUBLIC KEY-----
              ...
              -----END PUBLIC KEY-----
---
apiVersion: kyverno.io/v1
kind: ClusterPolicy
metadata: { name: generate-default-netpol }
spec:
  rules:
  - name: default-deny
    match: { any: [{ resources: { kinds: ["Namespace"] } }] }
    generate:                        # every new namespace gets default-deny automatically
      apiVersion: networking.k8s.io/v1
      kind: NetworkPolicy
      name: default-deny-all
      namespace: "{{request.object.metadata.name}}"
      synchronize: true
      data:
        spec:
          podSelector: {}
          policyTypes: [Ingress, Egress]
```

### Webhook safety rules (re-read Ch. 01 §1.3)

1. **Never `failurePolicy: Fail` with a single replica.** 3 replicas, anti-affinity, PDB.
2. **Always exclude system namespaces** (`kube-system`, the policy engine's own namespace), or a
   failure becomes unrecoverable — you cannot restart the webhook because the webhook blocks it.
3. **`timeoutSeconds: 5` or less.** Admission latency is on every write.
4. **Scope narrowly** with `objectSelector`, `namespaceSelector` and exact `rules`.
5. **Have a documented break-glass**: how to delete the webhook configuration when it is wedged.

---

## 10.4 Supply chain security

```mermaid
flowchart LR
    SRC["Source<br/>signed commits, protected branches"]
    BUILD["Build<br/>hermetic, SLSA provenance"]
    SCAN["Scan<br/>CVEs, secrets, licences"]
    SIGN["Sign<br/>cosign/Sigstore + SBOM attestation"]
    REG["Registry<br/>immutable tags, retention"]
    ADM["Admission<br/>verify signature + provenance"]
    RUN["Runtime<br/>detect drift and anomalies"]
    SRC-->BUILD-->SCAN-->SIGN-->REG-->ADM-->RUN
```

| Control | What it prevents |
|---|---|
| **Registry allow-list** at admission | Running anything from Docker Hub or an attacker's registry |
| **Signature verification** at admission | Running an image your pipeline never produced |
| **Provenance (SLSA) attestation** | An image built outside your CI, or from unreviewed source |
| **SBOM** per image | Not knowing which of 4,000 services has the vulnerable library |
| **Digest pinning** (Ch. 06 §6.7) | Tag mutation after you tested it |
| **Base image currency** | Shipping a two-year-old distro with 400 CVEs |
| Runtime drift detection | A process in a running container that was never in the image |

**The highest-value pair:** registry allow-list plus signature verification. Together they mean
only artefacts your pipeline built can run — which collapses most supply-chain attack paths.

**On CVE scanning:** scan at build **and** continuously in the registry (new CVEs are published
against images you shipped last month). Do not gate every build on "zero criticals" — teams will
route around it. Gate on *exploitable, fixable* criticals, with a documented exception process
and an SLA for the rest.

---

## 10.5 RBAC: least privilege in practice

```yaml
# BAD — the wildcard that is really cluster-admin
rules:
- apiGroups: ["*"]
  resources: ["*"]
  verbs: ["*"]

# GOOD — specific, bounded, intentional
rules:
- apiGroups: ["apps"]
  resources: ["deployments", "replicasets"]
  verbs: ["get", "list", "watch", "create", "update", "patch"]
- apiGroups: [""]
  resources: ["pods/log"]
  verbs: ["get", "list"]
- apiGroups: [""]
  resources: ["secrets"]
  resourceNames: ["app-config"]     # one named Secret, not all of them
  verbs: ["get"]
```

### The dangerous permissions, ranked

| Permission | Why it is effectively cluster-admin |
|---|---|
| `escalate` on roles | Grant yourself anything |
| `bind` on roles | Bind an existing powerful role to yourself |
| `impersonate` | Become any user, group, or service account |
| `create` on `pods` **in a privileged namespace** | Mount hostPath, run privileged → node root → cluster |
| `get`/`list` on `secrets` cluster-wide | Harvest every token in the cluster |
| `create` on `serviceaccounts/token` | Mint tokens for any SA |
| `update` on `nodes/status` or `pods/status` | Confuse schedulers and controllers |
| `patch` on a workload in `kube-system` | Replace a control-plane addon with your image |

```bash
# Monthly RBAC audit
kubectl auth can-i --list --as=system:serviceaccount:team-payments:default
kubectl get clusterroles -o json | jq -r '
  .items[] | select(.rules[]? |
    (.verbs[]? == "*" and .resources[]? == "*")) | .metadata.name'
# Tools: kubectl-who-can, rbac-tool, rakkess
```

### ServiceAccount hygiene

```yaml
# 1. The `default` SA must have zero permissions and never be used
# 2. Do not mount a token unless the workload calls the API server
spec:
  serviceAccountName: checkout
  automountServiceAccountToken: false
```

Modern tokens are **bound** (to a specific pod), **audience-scoped**, and **time-limited** —
they expire and are auto-rotated, and they become invalid when the pod is deleted. Legacy
non-expiring token Secrets should not exist; hunt down and delete any that remain.

```yaml
# Audience-scoped token for an external service — not usable against the API server
volumes:
- name: vault-token
  projected:
    sources:
    - serviceAccountToken:
        path: vault-token
        audience: vault                # ← scoping is what makes theft less useful
        expirationSeconds: 3600
```

---

## 10.6 Encryption at rest — do this first

Without it, `etcdctl get /registry/secrets/... ` returns your secrets in plaintext, and so does
any stolen backup.

```yaml
# /etc/kubernetes/enc/enc.yaml
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
- resources: ["secrets", "configmaps"]
  providers:
  # The FIRST provider is used for WRITES; all are tried for reads.
  - kms:                               # KMS v2: an external HSM/KMS holds the key
      apiVersion: v2
      name: corp-kms
      endpoint: unix:///var/run/kmsplugin/socket.sock
      timeout: 3s
  - aescbc:                            # fallback so existing data stays readable
      keys:
      - name: key1
        secret: <base64 32-byte key>
  - identity: {}                       # MUST be last — it means "plaintext"
```

```yaml
apiServer:
  extraArgs:
    - { name: "encryption-provider-config", value: "/etc/kubernetes/enc/enc.yaml" }
    - { name: "encryption-provider-config-automatic-reload", value: "true" }
```

| Provider | Security | Notes |
|---|---|---|
| `identity` | **None** — plaintext | The default. Only valid as the last entry |
| `aesgcm` | Strong, fast | Requires disciplined key rotation |
| `aescbc` | Acceptable | Widely used; prefer KMS v2 for new builds |
| `secretbox` | Strong | Less common |
| **`kms` v2** | **Best** — key never on disk, central rotation and audit | Adds a KMS availability dependency to writes |

> **Enabling encryption does not encrypt existing data.** Existing Secrets stay plaintext until
> rewritten:
> ```bash
> kubectl get secrets -A -o json | kubectl replace -f -
> ```
> Do the same after every key rotation, and verify by reading a key directly from etcd — it
> should start with `k8s:enc:`.

**Important limitation:** this protects data *at rest in etcd*. Anyone with API access and RBAC
to read Secrets still sees them in plaintext. Encryption at rest is not a substitute for
least-privilege RBAC — it is a control against stolen disks, stolen snapshots, and direct etcd
access.

---

## 10.7 API server and kubelet hardening

### API server

```yaml
apiServer:
  extraArgs:
    - { name: "anonymous-auth",     value: "false" }
    - { name: "authorization-mode", value: "Node,RBAC" }   # never AlwaysAllow, never ABAC-only
    - { name: "enable-admission-plugins",
        value: "NodeRestriction,PodSecurity,ServiceAccount,NamespaceLifecycle,LimitRanger,ResourceQuota,DefaultStorageClass,Priority" }
    - { name: "profiling",          value: "false" }
    - { name: "tls-min-version",    value: "VersionTLS12" }
    - { name: "tls-cipher-suites",
        value: "TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384,TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384,TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305" }
    - { name: "service-account-lookup", value: "true" }    # revoked tokens stop working
    - { name: "audit-policy-file",  value: "/etc/kubernetes/audit-policy.yaml" }
    - { name: "request-timeout",    value: "60s" }
```

### kubelet — the most commonly forgotten attack surface

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
authentication:
  anonymous: { enabled: false }        # otherwise anyone can hit the kubelet API
  webhook:   { enabled: true }
  x509: { clientCAFile: /etc/kubernetes/pki/ca.crt }
authorization:
  mode: Webhook                        # delegate authz to the API server
readOnlyPort: 0                        # port 10255 serves pod data with NO auth — close it
protectKernelDefaults: true
streamingConnectionIdleTimeout: 5m
makeIPTablesUtilChains: true
seccompDefault: true
tlsMinVersion: VersionTLS12
rotateCertificates: true
serverTLSBootstrap: true
```

**`readOnlyPort: 0` matters more than it looks.** An open port 10255 exposes pod specs,
environment variable names and node state to anything that can reach the node — a standard early
step in cluster reconnaissance.

### Benchmark it rather than trusting a list

```bash
kube-bench run --targets=master,node,etcd,policies
kubescape scan framework nsa,mitre
```

Run it in CI against a freshly built cluster so regressions are caught at build time. Record
accepted deviations with justifications — auditors ask for the deviation list, not for a perfect
score.

---

## 10.8 Audit logging

Audit logs are how you answer "what happened?" — and without them an incident has no narrative.

```yaml
apiVersion: audit.k8s.io/v1
kind: Policy
omitStages: ["RequestReceived"]        # halves the volume, loses nothing useful
rules:
# 1. Don't drown in noise
- level: None
  users: ["system:kube-proxy"]
  verbs: ["watch"]
  resources: [{ group: "", resources: ["endpoints", "services", "endpointslices"] }]
- level: None
  userGroups: ["system:nodes"]
  verbs: ["get"]

# 2. Secrets: metadata ONLY — never log the payload
- level: Metadata
  resources:
  - { group: "", resources: ["secrets", "configmaps"] }
  - { group: "authentication.k8s.io", resources: ["tokenreviews"] }

# 3. High-value changes: full request and response
- level: RequestResponse
  verbs: ["create", "update", "patch", "delete"]
  resources:
  - { group: "rbac.authorization.k8s.io" }
  - { group: "admissionregistration.k8s.io" }
  - { group: "policy" }
  - { group: "", resources: ["serviceaccounts", "namespaces", "nodes"] }

# 4. Exec/attach/port-forward — the human-did-something-manually signal
- level: RequestResponse
  resources: [{ group: "", resources: ["pods/exec", "pods/attach", "pods/portforward"] }]

# 5. Everything else that writes
- level: Metadata
  verbs: ["create", "update", "patch", "delete"]
- level: None
```

| Level | Logs |
|---|---|
| `None` | Nothing |
| `Metadata` | Who, what, when, verb, outcome — no payload |
| `Request` | + the request body |
| `RequestResponse` | + the response body (largest volume) |

**Ship audit logs off the cluster immediately.** An attacker with node access deletes local
files. Forward to a SIEM with an independent retention and access path.

**Alert on these specific events:**
- Any `create`/`update` on ClusterRoleBinding, especially referencing `cluster-admin`.
- Any `pods/exec` in a production namespace.
- `create` on webhook configurations.
- Repeated `403` from a single identity (enumeration).
- Use of the break-glass account, **every time**, with a human review.
- Any access to Secrets by an identity outside the expected set.

---

## 10.9 Runtime security

Admission is point-in-time; runtime detection covers what happens afterwards.

| Signal | Example | Tooling |
|---|---|---|
| Unexpected process | A shell spawning in a production container | Falco, Tetragon (eBPF) |
| File integrity | Writes to `/etc`, new binaries in `/tmp` | Falco rules, `readOnlyRootFilesystem` prevents most |
| Unexpected network | A pod connecting to a new external IP | Cilium/Hubble, NetworkPolicy denials |
| Privilege escalation attempts | setuid, capability changes, `/proc` tricks | eBPF-based monitors |
| Crypto-mining | CPU pinned at 100% with unusual syscalls | Metrics + runtime rules |

```yaml
# Falco-style rule: a shell in a container is almost never legitimate in production
- rule: Terminal shell in container
  condition: >
    spawned_process and container and shell_procs and proc.tty != 0
    and not container.image.repository in (allowed_debug_images)
  output: "Shell spawned in container (user=%user.name container=%container.name image=%container.image.repository)"
  priority: WARNING
```

**Start with detection, not prevention.** Blocking rules on day one generate false positives
that erode trust and get the tool disabled. Run in alert mode, tune for a month, then enforce the
rules you are confident in.

---

## 10.10 Incident response for a compromised pod

```mermaid
flowchart LR
    D["1. DETECT<br/>runtime alert / audit anomaly"]
    I["2. ISOLATE<br/>NetworkPolicy deny-all on the pod label<br/>+ cordon the node"]
    P["3. PRESERVE<br/>snapshot node, capture logs, DO NOT delete the pod"]
    A["4. ANALYSE<br/>what did the identity have access to?"]
    E["5. ERADICATE<br/>rotate credentials, patch image, redeploy"]
    R["6. RECOVER + REVIEW<br/>replace the node, blameless postmortem"]
    D-->I-->P-->A-->E-->R
```

```yaml
# Step 2 in one object: label the pod `quarantine: "true"` and apply this
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: quarantine, namespace: team-payments }
spec:
  podSelector: { matchLabels: { quarantine: "true" } }
  policyTypes: [Ingress, Egress]       # no rules = deny everything, pod stays alive for forensics
```

**Do not delete the pod.** Isolating it preserves memory, filesystem and process state. Deleting
it destroys the evidence and tells the attacker they were seen.

**Assume credential compromise.** Every token mounted in that pod, every cloud credential
reachable from that node, and every secret it could read are now untrusted. Rotate them — and
**replace the node**, do not clean it.

---

## 10.11 Chapter checklist

- [ ] A written threat model naming attackers, assets and controls.
- [ ] **Encryption at rest enabled (KMS v2 preferred) and existing Secrets rewritten.**
- [ ] PSA `restricted` enforced everywhere, with pinned versions and documented exceptions.
- [ ] `seccompDefault: true` on kubelets.
- [ ] Admission policy requires requests, forbids `:latest`, allow-lists registries, verifies signatures.
- [ ] Webhooks: replicated, scoped, timed out, system namespaces excluded, break-glass documented.
- [ ] No wildcard RBAC; `escalate`/`bind`/`impersonate` audited; monthly RBAC review.
- [ ] `automountServiceAccountToken: false` by default; `default` SA unused and unprivileged.
- [ ] API server and kubelet hardened; `readOnlyPort: 0`; anonymous auth off.
- [ ] kube-bench / CIS run in CI with a documented deviation list.
- [ ] Audit policy in place, shipped off-cluster, with alerts on the high-signal events.
- [ ] Runtime detection deployed and tuned.
- [ ] Incident response runbook exists and has been rehearsed.

**Next:** [Chapter 11 — Identity and Access](11-identity-and-access.md)
