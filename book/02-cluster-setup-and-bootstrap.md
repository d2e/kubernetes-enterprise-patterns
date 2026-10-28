# Chapter 02 — Cluster Setup and Bootstrap

> **Objective:** build clusters that are **reproducible, certificate-correct, and disposable**.
> If you cannot rebuild a cluster from an empty machine with one command, you do not have a
> platform — you have a pet.

---

## 2.1 The bootstrap problem

Bootstrapping is a chicken-and-egg exercise: the components that manage the cluster must run
*on* the cluster, but the cluster does not exist yet. Every installer solves it the same way:

```mermaid
flowchart LR
    A["1. Host prep<br/>kernel · containerd · swap off · sysctl"]
    B["2. PKI generation<br/>CA + leaf certs + SA keypair"]
    C["3. Static pods<br/>kubelet reads /etc/kubernetes/manifests<br/>with no API server at all"]
    D["4. etcd + apiserver up<br/>cluster becomes self-aware"]
    E["5. Self-hosting<br/>bootstrap tokens, kubeconfigs, addons"]
    F["6. CNI<br/>nodes go Ready"]
    G["7. Join workers<br/>TLS bootstrap + CSR approval"]
    A --> B --> C --> D --> E --> F --> G
```

The key trick is **step 3**: the kubelet can run pods from a local directory with no API server.
`kube-apiserver`, `etcd`, `kube-scheduler` and `kube-controller-manager` are static pods in
`/etc/kubernetes/manifests`. This is why `crictl ps` works on a control-plane node even when
`kubectl` is dead — and it is the single most useful debugging fact in this chapter.

> **Runbook reflex:** API server down? `ssh` to the control-plane node and run
> `sudo crictl ps -a | grep -E 'apiserver|etcd'` and `sudo crictl logs <id>`. kubectl is not
> available to you; the container runtime always is.

---

## 2.2 Host preparation — the non-negotiables

These are the settings that cause *mysterious, intermittent* failures when wrong. Automate them;
never do them by hand.

```bash
# --- 1. Swap off: the scheduler's memory accounting assumes no swap. ---
#     (NodeSwap exists as a feature gate, but for enterprise determinism: off.)
sudo swapoff -a
sudo sed -i '/ swap / s/^/#/' /etc/fstab

# --- 2. Kernel modules for the dataplane ---
cat <<'MOD' | sudo tee /etc/modules-load.d/k8s.conf
overlay          # containerd's overlayfs snapshotter
br_netfilter     # makes bridged traffic traverse iptables
MOD
sudo modprobe overlay br_netfilter

# --- 3. sysctls: without these, Service routing and pod networking silently break ---
cat <<'SYS' | sudo tee /etc/sysctl.d/99-kubernetes.conf
net.bridge.bridge-nf-call-iptables  = 1
net.bridge.bridge-nf-call-ip6tables = 1
net.ipv4.ip_forward                 = 1
# Scale: default inotify limits are the #1 cause of "kubelet stops noticing changes"
fs.inotify.max_user_instances       = 8192
fs.inotify.max_user_watches         = 1048576
# Scale: conntrack table fills on busy nodes -> random connection resets
net.netfilter.nf_conntrack_max      = 1048576
# Scale: more PIDs for dense nodes
kernel.pid_max                      = 4194304
vm.max_map_count                    = 262144      # Elasticsearch/ClickHouse-class workloads
SYS
sudo sysctl --system

# --- 4. containerd with the systemd cgroup driver (MUST match the kubelet) ---
sudo mkdir -p /etc/containerd
containerd config default | sudo tee /etc/containerd/config.toml >/dev/null
sudo sed -i 's/SystemdCgroup = false/SystemdCgroup = true/' /etc/containerd/config.toml
sudo systemctl restart containerd
```

**Failure mode if the cgroup driver mismatches:** pods start, then the kubelet and containerd
disagree about cgroup paths; memory limits are not enforced correctly and nodes become unstable
under pressure. Symptom: `failed to get cgroup stats` in kubelet logs. Always `systemd` on both
sides for systemd hosts.

**Failure mode if inotify limits are default:** on a node with many pods/ConfigMaps, the kubelet
and log shippers (Vector, Fluent Bit) stop receiving file events. Logs go stale, ConfigMap
updates stop propagating. It looks like a bug in everything *except* the real cause.

---

## 2.3 The PKI you are actually creating

`kubeadm init` silently creates a non-trivial PKI. Knowing it is mandatory for Ch. 11 (identity)
and for every certificate-expiry incident you will ever have.

```
/etc/kubernetes/pki/
├── ca.crt / ca.key                     # Cluster root CA — signs everything below
│   ├── apiserver.crt                   # Serving cert (SANs: svc IP, node IPs, LB DNS)
│   ├── apiserver-kubelet-client.crt    # apiserver → kubelet (logs, exec, port-forward)
│   └── <all client certs in kubeconfigs>
├── front-proxy-ca.crt / .key           # Separate CA for the aggregation layer
│   └── front-proxy-client.crt          # apiserver → aggregated APIs (metrics-server etc.)
├── etcd/
│   ├── ca.crt / ca.key                 # SEPARATE etcd CA — do not merge with cluster CA
│   ├── server.crt                      # etcd serving cert
│   ├── peer.crt                        # member ↔ member (Raft) mTLS
│   └── healthcheck-client.crt
├── apiserver-etcd-client.crt           # apiserver → etcd  (the crown jewels)
└── sa.key / sa.pub                     # ServiceAccount token signing keypair
```

```mermaid
flowchart LR
    CA["cluster CA"] --> APISRV["apiserver serving"]
    CA --> KCLI["apiserver→kubelet client"]
    CA --> ADMIN["admin.conf client"]
    CA --> KUBELET["kubelet client certs<br/>(auto-rotated via CSR API)"]
    FPCA["front-proxy CA"] --> FP["front-proxy-client"]
    ECA["etcd CA"] --> ESRV["etcd server"]
    ECA --> EPEER["etcd peer"]
    ECA --> ECLI["apiserver-etcd-client"]
    SA["sa.key / sa.pub"] -.->|"signs/verifies"| TOK["ServiceAccount tokens"]
```

### Three rules about this PKI

1. **Separate CAs stay separate.** A single CA for cluster + etcd + front-proxy means any client
   cert issued by it can be reshaped into an etcd client cert. etcd client access = full cluster
   read/write, bypassing RBAC, admission and audit.
2. **`sa.key` is a cluster-takeover key.** Anyone holding it can mint a token for
   `system:serviceaccount:kube-system:<any>`. It belongs in the same vault tier as `ca.key`.
   Its *public* half must be identical on every API server or tokens will randomly fail validation.
3. **Certificates expire.** Control-plane leaf certs default to **1 year**; the CAs to **10 years**.
   Renewal happens automatically on `kubeadm upgrade`. A cluster that is never upgraded is a
   cluster that dies on its first birthday.

```bash
# Put this in monitoring, not in your memory:
sudo kubeadm certs check-expiration
sudo kubeadm certs renew all && \
  sudo systemctl restart kubelet   # static pods pick up new certs on restart
```

**Alert on it:** `apiserver_client_certificate_expiration_seconds` (API server) and the
kubelet's `kubelet_certificate_manager_client_ttl_seconds`. Page at 30 days remaining,
not at 0.

---

## 2.4 kubeadm: a production-shaped init

Never run bare `kubeadm init` for anything you intend to keep. Use a declarative config file —
it is reviewable, diffable, and belongs in Git.

```yaml
# kubeadm-config.yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
kubernetesVersion: v1.34.0
clusterName: prod-cell-01

# CRITICAL: the stable endpoint every node and kubeconfig will use forever.
# Must be a load balancer / VIP, NEVER a single node's IP — you cannot change
# this later without reissuing certs and rewriting every kubeconfig.
controlPlaneEndpoint: "k8s-api.corp.internal:6443"

networking:
  serviceSubnet: "10.96.0.0/16"      # size it for your Service count
  podSubnet: "10.244.0.0/16"         # must match the CNI config exactly
  dnsDomain: "cluster.local"

etcd:
  local:
    dataDir: /var/lib/etcd           # dedicated NVMe mount (see Ch. 03)
    extraArgs:
      - { name: "quota-backend-bytes", value: "8589934592" }   # 8 GiB
      - { name: "auto-compaction-mode", value: "revision" }
      - { name: "auto-compaction-retention", value: "1000" }
      - { name: "metrics", value: "extensive" }                # per-method histograms

apiServer:
  certSANs:
    - k8s-api.corp.internal
    - 10.97.0.10                     # VIP
  extraArgs:
    - { name: "audit-log-path",       value: "/var/log/kubernetes/audit.log" }
    - { name: "audit-policy-file",    value: "/etc/kubernetes/audit-policy.yaml" }
    - { name: "audit-log-maxage",     value: "30" }
    - { name: "audit-log-maxbackup",  value: "10" }
    - { name: "audit-log-maxsize",    value: "100" }
    - { name: "encryption-provider-config", value: "/etc/kubernetes/enc/enc.yaml" }  # Ch. 10
    - { name: "encryption-provider-config-automatic-reload", value: "true" }
    # Split high-churn Events into their own etcd cluster at scale (Ch. 03):
    # - { name: "etcd-servers-overrides", value: "/events#https://etcd-events:2379" }
    - { name: "request-timeout", value: "60s" }
    - { name: "profiling", value: "false" }                    # CIS 1.2.18
  extraVolumes:
    - name: audit-policy
      hostPath: /etc/kubernetes/audit-policy.yaml
      mountPath: /etc/kubernetes/audit-policy.yaml
      readOnly: true
      pathType: File
    - name: audit-log
      hostPath: /var/log/kubernetes
      mountPath: /var/log/kubernetes
      pathType: DirectoryOrCreate

controllerManager:
  extraArgs:
    - { name: "bind-address", value: "0.0.0.0" }        # so Prometheus can scrape it
    - { name: "terminated-pod-gc-threshold", value: "1000" }
    - { name: "node-monitor-period", value: "5s" }
    - { name: "node-monitor-grace-period", value: "40s" }

scheduler:
  extraArgs:
    - { name: "bind-address", value: "0.0.0.0" }
---
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
cgroupDriver: systemd
# Reserve resources so a runaway pod cannot starve the kubelet and kill the node:
systemReserved:   { cpu: "500m", memory: "1Gi", ephemeral-storage: "2Gi" }
kubeReserved:     { cpu: "500m", memory: "1Gi", ephemeral-storage: "2Gi" }
evictionHard:
  memory.available:  "500Mi"
  nodefs.available:  "10%"
  imagefs.available: "15%"
evictionSoft:
  memory.available:  "1Gi"
evictionSoftGracePeriod:
  memory.available:  "1m30s"
maxPods: 110
serializeImagePulls: false          # parallel pulls = faster cold start
registryPullQPS: 10
protectKernelDefaults: true         # CIS: fail fast instead of silently rewriting sysctls
rotateCertificates: true
serverTLSBootstrap: true            # kubelet serving certs via CSR, not self-signed
---
apiVersion: kubeproxy.config.k8s.io/v1alpha1
kind: KubeProxyConfiguration
mode: "ipvs"                        # or omit entirely if using a Cilium eBPF dataplane
ipvs: { scheduler: "rr" }
```

```bash
sudo kubeadm init --config kubeadm-config.yaml --upload-certs
```

### The two flags that matter most

- **`controlPlaneEndpoint`** — omit it and you have permanently built a single-control-plane
  cluster. Adding HA later means regenerating the API server cert and every kubeconfig in the
  company. Always set it, even for a one-node cluster: point it at a DNS name you control.
- **`--upload-certs`** — stores the control-plane certs in a short-lived (2 h) encrypted Secret
  so additional control-plane nodes can join without you `scp`-ing private keys around.

> **Learning path:** a bare `kubeadm init` on two VMs is the right way to *learn* the
> bootstrap sequence. The config above is what that same cluster becomes once it has to survive
> an auditor and a year of uptime. Write the config file from day one — it costs nothing extra
> and it is the artefact that makes the cluster reproducible.

---

## 2.5 Node join — TLS bootstrapping

Workers do not get hand-delivered certificates. They use a **bootstrap token** to obtain exactly
one privilege: the right to submit a Certificate Signing Request.

```mermaid
sequenceDiagram
    participant W as New worker
    participant API as kube-apiserver
    participant CSR as CSR approver (controller-manager)
    W->>API: Auth with bootstrap token (group system:bootstrappers)
    W->>API: POST CertificateSigningRequest (CN=system:node:NODENAME, O=system:nodes)
    CSR-->>API: Auto-approve (RBAC: nodeclient)
    API-->>W: Signed client cert -> /var/lib/kubelet/pki/kubelet-client-current.pem
    W->>API: Now authenticated as a node, and the Node object is created
    Note over W,API: kubelet auto-rotates this cert before expiry, forever
```

```bash
# On a control-plane node — tokens are short-lived by design (24h default):
kubeadm token create --print-join-command --ttl 1h
```

**Security notes:**
- A bootstrap token is a *join credential*. Treat it like a password, give it a short TTL, and
  never bake it into an AMI or cloud-init template that lives for months.
- The **Node authorizer** plus the **NodeRestriction** admission plugin confine a kubelet to
  reading only the Secrets/ConfigMaps of pods bound to *it*, and to modifying only *its own*
  Node object. Both must be enabled (kubeadm does this by default) — without them, one
  compromised worker reads every Secret in the cluster.
- `serverTLSBootstrap: true` makes kubelets request *serving* certs from the cluster CA too.
  These are **not** auto-approved by default (a deliberate safety choice); either run an
  approver or accept that metrics-server needs `--kubelet-insecure-tls`. Do not ship the latter
  to production.

---

## 2.6 kubespray vs kubeadm vs managed vs Cluster API

| Approach | Use when | Cost |
|---|---|---|
| **kubeadm** (+ your own automation) | You want full control and understand the PKI | You own upgrades, HA wiring, addons |
| **kubespray** (Ansible, wraps kubeadm) | Bare metal / VMs, many nodes, want batteries included | Ansible complexity; slow runs at scale |
| **Managed (EKS/AKS/GKE)** | Cloud, and you want the control plane SLA to be someone else's problem | Less control; version lag; you still own the data plane |
| **Cluster API** | A **fleet** — clusters as Kubernetes objects, reconciled | Steepest learning curve; the only one that truly scales to N clusters |

**Progression pattern:** kubeadm to learn it → kubespray or managed to run it → Cluster API when
cluster count exceeds what humans can track.

> **Note the continuity:** an Ansible inventory with `[kube_control_plane]`, `[etcd:children]`
> and `[kube_node]` groups expresses exactly the same model that Cluster API later expresses as
> `KubeadmControlPlane` + `MachineDeployment`. The concepts transfer; only the reconciler
> changes. Learning the inventory form first makes the Cluster API form obvious.

---

## 2.7 Immutable nodes

> **Pattern:** nodes are **cattle built from an image**, never machines configured in place.

```mermaid
flowchart LR
    SRC["Packer / image-builder<br/>+ hardening (CIS) + kubelet + containerd"]
    IMG["Signed node image<br/>vN"]
    POOL["Node pool references vN"]
    ROLL["Rolling replace:<br/>cordon → drain → terminate → new node joins"]
    SRC --> IMG --> POOL --> ROLL
```

**Why it matters for availability:** in-place `apt upgrade` across a fleet produces nodes that
are each slightly different. Those differences are invisible until an incident, at which point
"it only fails on 7 of 300 nodes" burns a day of your error budget. An immutable image makes
node state a *version number* you can roll back.

**Rules:**
- No SSH-driven configuration changes to running nodes. If you must SSH, the node is now tainted
  in your mind — replace it after the incident.
- Node images are versioned, signed, and rolled out progressively like any other artefact.
- Anything that must be configured at boot goes in cloud-init/ignition, which is itself in Git.
- Drain respects PodDisruptionBudgets (Ch. 07) — this is what makes replacement safe.

```bash
# The safe node replacement cycle
kubectl cordon        node-07
kubectl drain         node-07 --ignore-daemonsets --delete-emptydir-data --timeout=10m
# ... terminate instance; autoscaler/MachineDeployment brings up the replacement ...
kubectl delete node   node-07     # remove the stale Node object
```

---

## 2.8 Version skew policy

Violating skew produces subtle, hard-to-attribute breakage. Memorise the shape:

| Component | Allowed offset from **kube-apiserver** |
|---|---|
| kube-apiserver (other instances in HA) | within 1 minor (during upgrade only) |
| kube-controller-manager, kube-scheduler, cloud-controller-manager | up to **1 minor older** |
| **kubelet** | up to **3 minors older** (1.32 kubelet with 1.34 API server is OK) |
| kube-proxy | matches its node's kubelet, up to 3 minors older |
| kubectl | ±1 minor |

**Upgrade order is a consequence of that table:**

```
etcd (if external) → control plane (one node at a time) → addons/CNI → kubelets (pool by pool)
```

Never upgrade a kubelet past the API server. Never skip a minor version: `1.31 → 1.33` is
unsupported and may silently drop API versions your workloads use. Step one minor at a time and
let each step bake.

---

## 2.9 Day-0 addon ordering

The order is load-bearing — each layer depends on the one above it being healthy.

```mermaid
flowchart TB
    N0["0 — Cluster up, nodes NotReady (no CNI yet)"]
    N1["1 — CNI (Calico/Cilium/Flannel)<br/>→ nodes become Ready, CoreDNS schedules"]
    N2["2 — CoreDNS + node-local DNS cache"]
    N3["3 — CSI driver + default StorageClass"]
    N4["4 — metrics-server (HPA needs it)"]
    N5["5 — cert-manager (everything else wants TLS)"]
    N6["6 — Ingress / Gateway API + LoadBalancer (MetalLB on bare metal)"]
    N7["7 — Policy engine (Kyverno / VAP) + Pod Security"]
    N8["8 — Observability (Prometheus, Vector, Alertmanager)"]
    N9["9 — Secrets (Vault / External Secrets) + identity (OIDC)"]
    N10["10 — GitOps agent (ArgoCD) — from here on, nothing is applied by hand"]
    N0-->N1-->N2-->N3-->N4-->N5-->N6-->N7-->N8-->N9-->N10
```

**The step that changes everything is 10.** Once the GitOps agent is live, the bootstrap script's
job is over: it should have installed *only* what was needed to reach step 10, and the agent
reconciles the rest from Git. The canonical shape is an **app-of-apps**: the bootstrap installs
the GitOps agent plus one root Application, and that root Application points at a directory of
child Applications (networking, security, observability, logging, identity, secrets). Adding a
platform capability afterwards is a pull request, never a shell session.

**Anti-pattern:** a 900-line bash installer that does all ten steps. It will drift from reality
within a month and nobody will dare run it. Bootstrap should be small and boring; Git should be
the long-lived truth.

---

## 2.10 Validating the build

A cluster is not "done" when nodes are Ready. Run these before declaring it:

```bash
# 1. Every control-plane component healthy
kubectl get --raw='/readyz?verbose'

# 2. etcd quorum and member health (see Ch. 03 for the full command)
kubectl -n kube-system exec etcd-<node> -- etcdctl endpoint status --cluster -w table

# 3. DNS actually resolves, from a pod, in both directions
kubectl run dnstest --rm -it --image=busybox:1.36 --restart=Never -- \
  sh -c 'nslookup kubernetes.default && nslookup google.com'

# 4. Pod-to-pod across nodes (the classic CNI smoke test)
kubectl run a --image=nicolaka/netshoot --restart=Never -- sleep 3600
kubectl run b --image=nicolaka/netshoot --restart=Never -- sleep 3600
kubectl exec a -- ping -c3 $(kubectl get pod b -o jsonpath='{.status.podIP}')

# 5. Storage round-trip: PVC binds, mounts, survives a pod restart
# 6. Conformance (the real gate)
sonobuoy run --mode=certified-conformance --wait
```

Then — and this is the step everyone skips — **destroy the cluster and rebuild it from the
automation**. If that works unattended, you have a platform. Keep a `create` / `destroy` pair of
commands and run the round trip regularly — making rebuilds cheap is what keeps them honest.

---

## 2.11 Chapter checklist

- [ ] `controlPlaneEndpoint` points at a VIP/DNS name, not a node IP.
- [ ] kubeadm config lives in Git; no flags typed by hand.
- [ ] Separate CAs for cluster, etcd and front-proxy.
- [ ] Certificate expiry is monitored and alerts 30 days out.
- [ ] `systemReserved`/`kubeReserved`/eviction thresholds set on every kubelet.
- [ ] sysctl and inotify limits raised; swap off; cgroup driver = systemd everywhere.
- [ ] Audit logging and encryption-at-rest configured at init, not retrofitted.
- [ ] Nodes are built from a versioned image; no in-place config drift.
- [ ] Bootstrap stops at the GitOps agent; everything else comes from Git.
- [ ] Full rebuild from scratch has been performed and timed.

**Next:** [Chapter 03 — etcd Deep Dive](03-etcd-deep-dive.md)
