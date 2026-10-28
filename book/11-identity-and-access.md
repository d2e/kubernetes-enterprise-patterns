# Chapter 11 — Identity and Access

> **Objective:** every human and every workload has a short-lived, centrally revocable,
> auditable identity. No shared accounts, no long-lived certificates, no static secrets in Git,
> no credentials that outlive the thing that holds them.

---

## 11.1 Kubernetes has no users

There is no `User` object. The API server **derives** an identity from whatever credential you
present, and RBAC then matches on the resulting username and groups.

```mermaid
flowchart LR
    CRED["Credential"] --> AUTH["Authenticator chain<br/>(first one to succeed wins)"]
    AUTH --> ID["UserInfo:<br/>username · UID · groups · extra"]
    ID --> RBAC["RBAC: match username/group<br/>against Role/ClusterRole bindings"]
```

| Authenticator | Identity source | Revocable? | Use for |
|---|---|---|---|
| **x509 client cert** | CN = username, O = groups | **NO — Kubernetes does not check CRLs** | Control-plane components only |
| Static token file | A file on disk | No (requires restart) | **Never** |
| Bootstrap token | Short-lived join token | Expires | Node join only (Ch. 02) |
| **ServiceAccount token** | Projected JWT signed by `sa.key` | Yes (bound + expiring) | **Workloads** |
| **OIDC** | Your IdP's JWT | **Yes — centrally, instantly** | **Humans** |
| Webhook token auth | External service | Yes | Custom integrations |
| Authenticating proxy | Headers from a trusted proxy | Depends | Legacy gateways |

> **The rule that follows from the table:** **never issue client certificates to humans.**
> Kubernetes has no certificate revocation. An engineer who leaves the company keeps working
> cluster-admin credentials until the certificate expires — possibly a year later. The only
> remedy is rotating the cluster CA, which means re-issuing every certificate in the cluster.
> Use OIDC for people, always.

---

## 11.2 Human identity: OIDC

```mermaid
sequenceDiagram
    participant U as Engineer
    participant K as kubectl (+ oidc exec plugin)
    participant IDP as Identity provider
    participant API as kube-apiserver
    U->>K: kubectl get pods
    K->>IDP: Browser auth (OIDC authorization code + PKCE)
    IDP-->>K: id_token (JWT: sub, email, groups) + refresh_token
    K->>API: Authorization: Bearer <id_token>
    API->>IDP: Fetch JWKS (cached) and verify signature, issuer, audience, expiry
    API->>API: Map claims → username + groups
    API->>API: RBAC decision on those groups
    API-->>K: Response
```

### Classic flag-based configuration

```yaml
apiServer:
  extraArgs:
    - { name: "oidc-issuer-url",     value: "https://idp.corp.com/realms/kubernetes" }
    - { name: "oidc-client-id",      value: "kubernetes" }
    - { name: "oidc-username-claim", value: "email" }
    - { name: "oidc-username-prefix", value: "oidc:" }   # prevents collision with system: users
    - { name: "oidc-groups-claim",   value: "groups" }
    - { name: "oidc-groups-prefix",  value: "oidc:" }
    - { name: "oidc-ca-file",        value: "/etc/kubernetes/pki/idp-ca.crt" }
```

### Structured authentication configuration (preferred where available)

A config file instead of flags: **multiple issuers**, CEL-based claim mapping, and CEL
validation rules. Beta since 1.30 and GA in recent releases — check your version.

```yaml
apiVersion: apiserver.config.k8s.io/v1beta1
kind: AuthenticationConfiguration
jwt:
- issuer:
    url: https://idp.corp.com/realms/kubernetes
    audiences: ["kubernetes"]
  claimMappings:
    username:
      expression: "'oidc:' + claims.email"
    groups:
      expression: "claims.groups"
    uid:
      expression: "claims.sub"
  claimValidationRules:
  - expression: "claims.email_verified == true"
    message: "Email must be verified."
  - expression: "'kubernetes-users' in claims.groups"
    message: "User is not entitled to cluster access."
  userValidationRules:
  - expression: "!user.username.startsWith('system:')"
    message: "Cannot impersonate system identities."
```

The `claimValidationRules` are the enterprise value: entitlement is checked at the API server,
so removing someone from a group in the IdP revokes their cluster access **everywhere, at once**,
without touching any cluster.

### Client side

```yaml
# ~/.kube/config — no credentials stored; the plugin obtains a fresh token each session
users:
- name: corp-oidc
  user:
    exec:
      apiVersion: client.authentication.k8s.io/v1
      command: kubectl-oidc_login          # kubelogin
      args:
      - get-token
      - --oidc-issuer-url=https://idp.corp.com/realms/kubernetes
      - --oidc-client-id=kubernetes
      - --oidc-extra-scope=groups,email
```

### RBAC against groups, never individuals

```yaml
subjects:
- kind: Group
  name: "oidc:payments-admins"       # an IdP group — lifecycle managed by HR/IGA
  apiGroup: rbac.authorization.k8s.io
```

| Bind to | Result |
|---|---|
| **Group** | Joiners/leavers handled by the IdP. Access is provable in one place |
| Individual user | Cluster RBAC becomes a stale directory that nobody prunes |

**Pattern: role tiers mapped to IdP groups.**

| Group | ClusterRole | Scope |
|---|---|---|
| `oidc:platform-admins` | `cluster-admin` | Cluster-wide — a handful of people, with just-in-time elevation |
| `oidc:<team>-admins` | `tenant-admin` | RoleBinding in their namespaces |
| `oidc:<team>-devs` | `tenant-developer` | Deploy + read logs, no Secret read |
| `oidc:sre` | `view` + `pods/exec` in prod | Read-everything, change-nothing |
| `oidc:auditors` | `view` minus Secrets | Compliance |

**Just-in-time elevation** is the mature pattern: nobody holds `cluster-admin` permanently.
Elevation is requested, time-boxed (a group membership that expires in 4 hours), approved, and
every use is audited.

---

## 11.3 Break-glass access

OIDC adds a dependency: if the IdP is down, nobody can log in — including during the incident
caused by the IdP being down.

```
Break-glass credential:
  · An x509 client cert (the one case where a cert is right — it needs no external dependency)
  · Short validity (e.g. 90 days), re-minted on a schedule
  · Stored split in a physical safe or a sealed secrets vault requiring two approvers
  · Every single use triggers a page to the security team and a mandatory written review
  · Rotated immediately after any use
```

The `admin.conf` kubeadm produces *is* a break-glass credential — treat it as one. It should not
live on anybody's laptop.

---

## 11.4 Workload identity

The old model — paste a long-lived credential into a Secret — is the root cause of most cloud
breaches that begin in Kubernetes. The modern model: **the pod's ServiceAccount token is the
identity**, and everything else is exchanged for short-lived credentials on demand.

```yaml
spec:
  serviceAccountName: checkout
  volumes:
  - name: token
    projected:
      sources:
      - serviceAccountToken:
          path: token
          audience: vault              # scoped: useless against any other audience
          expirationSeconds: 3600      # kubelet rotates it automatically
```

Properties of a projected token: **bound to the pod** (invalid once the pod is gone),
**audience-scoped**, **time-limited**, **auto-rotated**, and **verifiable** by anyone who trusts
the cluster's issuer.

### Federating to cloud IAM — zero stored credentials

```mermaid
flowchart LR
    POD["Pod with projected SA token<br/>audience: sts.cloud.example"]
    OIDC["Cluster OIDC discovery endpoint<br/>/.well-known/openid-configuration + JWKS"]
    STS["Cloud STS<br/>trusts the cluster issuer"]
    ROLE["Cloud IAM role<br/>trust policy: sub = system:serviceaccount:ns:sa"]
    POD -->|"exchange token"| STS
    STS -->|"validates against"| OIDC
    STS -->|"issues short-lived creds"| ROLE
```

Requirements: the API server's `--service-account-issuer` must be a URL the cloud can reach, with
the JWKS published at it. Then the cloud IAM trust policy maps
`system:serviceaccount:<namespace>:<name>` to a role.

**The result:** no cloud access keys anywhere in the cluster, scoped per ServiceAccount,
revocable by editing an IAM policy, and fully audited on the cloud side. This is the single
biggest security upgrade available to a cluster that talks to cloud services.

### SPIFFE / SPIRE — identity across heterogeneous infrastructure

```
spiffe://corp.com/ns/team-payments/sa/checkout
```

SPIRE attests a workload (checking its node, its pod UID, its SA, its image) and issues a
short-lived **SVID** (an x509 cert or JWT). Services then authenticate each other with mTLS using
those identities — and crucially, the same identity model covers VMs, bare metal and other
clusters.

**When it is worth it:** you need one identity model spanning Kubernetes *and* legacy
infrastructure, or you need cryptographic workload identity independent of any cloud provider.
If everything is in one cloud and one cluster, cloud workload identity is simpler.

---

## 11.5 Secrets management

### The hierarchy, worst to best

| Approach | Risk |
|---|---|
| Plaintext in Git | Catastrophic. Permanent — it is in the history forever |
| Plaintext in a Kubernetes Secret | **base64 is not encryption.** Plaintext in etcd (Ch. 10 §10.6) |
| Encrypted in Git (SOPS / Sealed Secrets) | Good for GitOps; still long-lived secrets |
| External store, synced into Secrets (ESO) | Central rotation; a copy still lands in etcd |
| **External store, mounted directly (CSI driver)** | **Never in etcd** |
| **Dynamic, short-lived credentials** (Vault DB engine) | **Best** — nothing to steal that lasts |

### External Secrets Operator — pull from the source of truth

```yaml
apiVersion: external-secrets.io/v1beta1
kind: SecretStore
metadata: { name: vault, namespace: team-payments }
spec:
  provider:
    vault:
      server: https://vault.corp.com
      path: kv
      version: v2
      auth:
        kubernetes:
          mountPath: kubernetes
          role: team-payments            # Vault validates the SA token via TokenReview
          serviceAccountRef: { name: checkout }
---
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata: { name: db-credentials, namespace: team-payments }
spec:
  refreshInterval: 1h                    # re-pull → rotation propagates automatically
  secretStoreRef: { name: vault, kind: SecretStore }
  target: { name: db-credentials, creationPolicy: Owner }
  data:
  - secretKey: password
    remoteRef: { key: payments/db, property: password }
```

Git contains a *reference*, never a value. Rotation in Vault propagates within the refresh
interval with no deploy.

### CSI Secrets Store — never touch etcd at all

```yaml
apiVersion: secrets-store.csi.x-k8s.io/v1
kind: SecretProviderClass
metadata: { name: db-creds, namespace: team-payments }
spec:
  provider: vault
  parameters:
    roleName: team-payments
    vaultAddress: https://vault.corp.com
    objects: |
      - objectName: db-password
        secretPath: kv/data/payments/db
        secretKey: password
---
# In the pod:
      volumes:
      - name: secrets
        csi:
          driver: secrets-store.csi.k8s.io
          readOnly: true
          volumeAttributes: { secretProviderClass: "db-creds" }
```

The secret is fetched by the node's CSI driver and mounted as a file in a tmpfs. It is never a
Kubernetes Secret, never in etcd, and never in a backup.

### Dynamic credentials — the destination

```
Vault database engine:
  pod authenticates with its SA token
    → Vault creates a NEW database user, valid for 1 hour
    → credentials are unique per pod, per hour
    → revoked automatically on lease expiry
```

Nothing stored, nothing shared, nothing to rotate, and a leaked credential is useless within the
hour. **Every new integration should start here** and fall back only if the system cannot issue
dynamic credentials.

### GitOps-compatible encryption (when an external store is not available)

| | Sealed Secrets | SOPS |
|---|---|---|
| Model | Controller in-cluster holds the private key | Encrypt with KMS/age/PGP keys |
| Decryption | Only that cluster can decrypt | Anyone with the key |
| Multi-cluster | Re-seal per cluster | Same file works everywhere |
| Rotation | Re-seal | Re-encrypt |

Both keep ciphertext in Git safely. Neither gives you short-lived credentials — treat them as a
stepping stone.

---

## 11.6 Service-to-service authentication

| Mechanism | Strength | Cost |
|---|---|---|
| Network policy only | **Identity-free** — anything that lands on an allowed IP is trusted | Free |
| Shared API key in a Secret | Weak; shared, long-lived, rarely rotated | Low |
| **mTLS via service mesh** | Strong, automatic, per-workload identity | Mesh overhead (Ch. 05 §5.7) |
| **SPIFFE SVIDs** | Strong, portable beyond Kubernetes | SPIRE to operate |
| OIDC/JWT between services | Strong, app-level, works across trust boundaries | App changes |

**Best practice:** treat the network as untrusted (zero trust). NetworkPolicy is a blast-radius
control, **not** an authentication mechanism — it says *where* traffic may go, never *who* is
sending it. Pair it with cryptographic identity for anything that matters.

---

## 11.7 Auditing identity

```bash
# Who can read Secrets anywhere in the cluster?
kubectl get clusterrolebindings,rolebindings -A -o json | jq -r '
  .items[] | "\(.metadata.namespace // "cluster")/\(.metadata.name) -> \(.roleRef.name)"'

# What can this identity actually do?
kubectl auth can-i --list --as="oidc:alice@corp.com" --as-group="oidc:payments-admins"

# Every ServiceAccount that still mounts a token by default
kubectl get sa -A -o json | jq -r '
  .items[] | select(.automountServiceAccountToken != false) |
  "\(.metadata.namespace)/\(.metadata.name)"'
```

**Quarterly access review, and make it mechanical:**
1. Every ClusterRoleBinding — still needed? Still the right group?
2. Every IdP group mapped into the cluster — membership still correct?
3. Every ServiceAccount with elevated rights — still used? (check audit logs for actual use)
4. Every long-lived credential anywhere — can it become dynamic?
5. Break-glass credential — rotated, still sealed, uses reviewed?

**Alert on identity events** (from the audit log, Ch. 10 §10.8): new ClusterRoleBinding, use of
`impersonate`, break-glass authentication, a ServiceAccount authenticating from an unexpected
source, and any 403 burst.

---

## 11.8 Reference architecture

```mermaid
flowchart TB
    subgraph HUMANS["Human identity"]
        HR["HR / IGA system<br/>source of truth for employment"]
        IDP["Identity provider (OIDC)<br/>groups, MFA, conditional access"]
        HR -->|"provision / deprovision"| IDP
        IDP -->|"id_token"| KCTL["kubectl (exec plugin)"]
    end
    subgraph WORKLOADS["Workload identity"]
        SA["ServiceAccount"]
        TOK["Projected token<br/>audience-scoped, 1h, bound to pod"]
        SA --> TOK
    end
    subgraph TRUST["Credential exchange"]
        VAULT["Secrets manager<br/>validates SA token, issues dynamic creds"]
        CLOUD["Cloud STS<br/>federates on the cluster's OIDC issuer"]
        MESH["Mesh / SPIRE CA<br/>issues mTLS identities"]
    end
    API["kube-apiserver<br/>authn → authz (RBAC) → admission → audit"]
    KCTL --> API
    TOK --> API
    TOK --> VAULT & CLOUD & MESH
    API --> SIEM["Audit log → SIEM"]
```

**Properties worth stating explicitly:**
- No human credential lives longer than a session.
- No workload credential lives longer than an hour.
- Revocation happens in **one** place (the IdP, or an IAM policy) and takes effect everywhere.
- Every authentication and every authorisation decision is logged off-cluster.
- The only long-lived credential in the system is the break-glass cert, and it is sealed.

---

## 11.9 Chapter checklist

- [ ] Humans authenticate via OIDC; **no human holds a client certificate**.
- [ ] Username and group prefixes set to prevent collision with `system:` identities.
- [ ] RBAC binds to IdP **groups**, never to individuals.
- [ ] `cluster-admin` is just-in-time and time-boxed, not standing.
- [ ] Break-glass credential exists, is sealed, alerts on use, and is rotated after each use.
- [ ] Every workload has a dedicated ServiceAccount; `automountServiceAccountToken: false` by default.
- [ ] Tokens are projected, audience-scoped and short-lived; no legacy token Secrets remain.
- [ ] Cloud access uses federated workload identity — **zero static cloud keys in the cluster**.
- [ ] Secrets come from an external store (CSI mount preferred) or are dynamically issued.
- [ ] Nothing in Git is a plaintext secret; ciphertext-in-Git is understood as a stepping stone.
- [ ] Service-to-service traffic is authenticated cryptographically, not by IP.
- [ ] Quarterly access review is scheduled and mechanical; identity events are alerted on.

**Next:** [Chapter 12 — Observability](12-observability.md)
