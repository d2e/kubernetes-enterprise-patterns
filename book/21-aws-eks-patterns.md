# Chapter 21 — AWS EKS Patterns

> **Objective:** everything in this book applies to EKS — but EKS changes *who owns what*, and
> it introduces constraints that do not exist elsewhere: VPC IP exhaustion, ENI-derived pod
> limits, IAM-based workload identity, and a cost model where the network bill can exceed the
> compute bill. This chapter is what is different, not a reintroduction to Kubernetes.

> **A note on currency:** EKS changes faster than the open-source project. Treat version-specific
> details here as "confirm against current AWS documentation", exactly as you would a Kubernetes
> feature gate.

---

## 21.1 What AWS runs, and what you still own

```mermaid
flowchart TB
    subgraph AWS["AWS operates — you cannot see or tune it"]
        API["kube-apiserver (multi-AZ, auto-scaled)"]
        ETCD[("etcd — managed, backed up, invisible")]
        SCHED["scheduler + controller-manager"]
    end
    subgraph YOU["You operate — the whole of this book still applies"]
        NODES["Nodes: AMI, kubelet config, patching, scaling"]
        ADDON["Add-ons: CNI, CoreDNS, kube-proxy, CSI drivers"]
        WORK["Workloads, policy, tenancy, observability"]
        IAM["IAM, access entries, network design"]
        UP["Upgrade timing and sequencing"]
    end
    AWS -.->|"EKS control plane SLA 99.95%"| YOU
```

| Chapter | How EKS changes it |
|---|---|
| **03 — etcd** | **You do not operate etcd.** No snapshots, no defrag, no quota tuning. Its limits still bind you — a CRD explosion still degrades the cluster, you just cannot inspect or fix it. **Object-level backups (Ch. 19 §19.8) become more important, not less**, because the etcd restore path is gone |
| **04 — Control plane HA** | Multi-AZ and auto-scaled for you. APF and most API server flags are not tunable. The `/readyz` and skew discipline still apply |
| **02 — Bootstrap** | No kubeadm, no PKI to manage. Node bootstrap and immutability (§21.4) are still yours |
| **13 — 99.99%** | The 99.95% control-plane SLA is a **dependency in your serial math** (§13.2). You cannot engineer above it for anything that needs the control plane in-path |

> **The sharpest consequence:** when something is wrong with the control plane, you open a
> support case instead of running a runbook. Appendix B's etcd runbooks (B.1, B.2) do not apply
> — so the ones that *do* (B.5 Pending, B.7 endpoints, B.13 volumes) matter more.

**Turn on control plane logs before you need them.** They are **off by default**, and cannot be
retrieved retroactively:

```bash
aws eks update-cluster-config --name prod-cell-01 --logging '{"clusterLogging":[{
  "types":["api","audit","authenticator","controllerManager","scheduler"],"enabled":true}]}'
```

`audit` is the one that answers "who deleted it?" (Ch. 10 §10.8) and `authenticator` is how you
debug IAM-to-Kubernetes mapping failures. Budget for the CloudWatch ingestion cost — audit logs
on a busy cluster are not cheap, and that surprise is a common reason teams disable them again.

---

## 21.2 Networking — the VPC CNI, and the IP problem

This is the single biggest EKS-specific design constraint.

The AWS VPC CNI gives every pod a **real VPC IP address**. Pods are first-class VPC citizens:
security groups apply, VPC flow logs see them, on-prem routes reach them. The price is that
**pods consume your VPC address space**, and the number of pods per node is capped by how many
IPs the instance type can hold.

```
Default max pods = (ENIs × (IPs per ENI − 1)) + 2

m5.large   : 3 ENIs × 10 IPs →  (3 × 9) + 2 =  29 pods
m5.4xlarge : 8 ENIs × 30 IPs → (8 × 29) + 2 = 234 pods (capped at 110 by default)
```

```mermaid
flowchart LR
    subgraph NOPD["Default: one IP per pod"]
        E1["ENI 1<br/>10 IPs"] & E2["ENI 2<br/>10 IPs"] & E3["ENI 3<br/>10 IPs"] --> P1["29 pods max<br/>on m5.large"]
    end
    subgraph PD["Prefix delegation: a /28 per slot"]
        F1["ENI 1<br/>9 × /28 = 144 IPs"] --> P2["110 pods<br/>(the kubelet cap, not the IP cap)"]
    end
```

### Prefix delegation — turn it on

```bash
kubectl set env ds aws-node -n kube-system ENABLE_PREFIX_DELEGATION=true
kubectl set env ds aws-node -n kube-system WARM_PREFIX_TARGET=1
# Nodes must be recycled to pick this up, and max-pods recalculated on the node bootstrap.
```

Each ENI slot holds a **/28 (16 addresses)** instead of a single IP. The same `m5.large` goes
from 29 to 110 pods. **This should be the default on every new cluster** — it dramatically
improves pod density and reduces ENI attachment latency at pod start.

The trade-off: a /28 is allocated as a block, so IPs are consumed in chunks of 16 and
fragmentation wastes address space. On an IP-starved VPC that can be the wrong trade — measure.

### VPC IP exhaustion — plan the address space, not the cluster

> **The failure mode:** a `/24` subnet per AZ gives ~251 usable IPs. Nodes, pods, ENIs, load
> balancers and anything else in that subnet share them. A 40-node cluster at 50 pods each
> wants 2,000 IPs. You run out, and new pods sit in `ContainerCreating` with IPAM errors — on a
> cluster showing plenty of free CPU and memory.

Three patterns, in increasing order of effort:

| Pattern | What it does | When |
|---|---|---|
| **Large subnets from the start** | `/19` or bigger per AZ for the pod/node subnet | New VPC — **do this** |
| **Secondary CIDR for pods** | Attach `100.64.0.0/16` (CGNAT space) to the VPC; put pods there via **custom networking** | Existing VPC with exhausted RFC1918 space. Very common |
| **Overlay CNI** (Cilium, etc.) | Pods get non-VPC IPs; VPC sees only node IPs | When VPC-native addressing is not worth the address cost — but you lose per-pod security groups and direct routability |

```bash
# Secondary CIDR + custom networking: pods land in dedicated subnets, nodes stay in the originals
aws ec2 associate-vpc-cidr-block --vpc-id vpc-abc --cidr-block 100.64.0.0/16
kubectl set env ds aws-node -n kube-system AWS_VPC_K8S_CNI_CUSTOM_NETWORK_CFG=true
kubectl set env ds aws-node -n kube-system ENI_CONFIG_LABEL_DEF=topology.kubernetes.io/zone
# then one ENIConfig per AZ naming the pod subnet
```

**Note the interaction:** with custom networking the node's primary ENI no longer serves pods,
so **max pods drops** — recalculate, or you will silently lose density.

### IP warm-pool tuning

```
WARM_ENI_TARGET=1      # default: keep one spare ENI's worth of IPs — generous, wastes IPs
WARM_IP_TARGET=5       # keep 5 spare IPs instead — much tighter
MINIMUM_IP_TARGET=10   # floor, so pod startup is not blocked waiting on an API call
```

Setting `WARM_IP_TARGET`/`MINIMUM_IP_TARGET` instead of `WARM_ENI_TARGET` recovers a lot of
address space on IP-constrained clusters. Too tight and pod startup waits on EC2 API calls —
which are themselves rate-limited, so do not set it to 1.

### Security groups for pods

```yaml
apiVersion: vpcresources.k8s.aws/v1beta1
kind: SecurityGroupPolicy
metadata: { name: rds-clients, namespace: team-payments }
spec:
  podSelector: { matchLabels: { needs-db: "true" } }
  securityGroups:
    groupIds: ["sg-0123456789abcdef0"]
```

This lets a pod carry a real VPC security group — the clean way to let *specific pods* reach an
RDS instance without opening the whole node's security group. It is complementary to
NetworkPolicy (Ch. 5 §5.5), not a replacement: **security groups govern VPC-level reachability;
NetworkPolicy governs pod-to-pod inside the cluster.** Enterprises generally need both.

---

## 21.3 Identity — IRSA, Pod Identity, and access entries

Chapter 11 §11.4 describes federated workload identity in the abstract. On EKS there are two
implementations.

```mermaid
flowchart TB
    subgraph IRSA["IRSA — OIDC federation"]
        SA1["ServiceAccount<br/>annotation: eks.amazonaws.com/role-arn"]
        TOK1["Projected SA token<br/>audience: sts.amazonaws.com"]
        OIDC["Cluster OIDC provider<br/>registered in IAM (one per cluster)"]
        STS1["sts:AssumeRoleWithWebIdentity"]
        SA1 --> TOK1 --> STS1
        OIDC -.->|"trust policy validates sub"| STS1
    end
    subgraph PI["EKS Pod Identity"]
        ASSOC["PodIdentityAssociation<br/>(cluster, namespace, SA) → role"]
        AGENT["Pod Identity Agent (DaemonSet)"]
        STS2["sts:AssumeRole with a<br/>simple, reusable trust policy"]
        ASSOC --> AGENT --> STS2
    end
```

| | **IRSA** | **EKS Pod Identity** |
|---|---|---|
| Setup per cluster | Register an IAM OIDC provider | Install one add-on |
| Trust policy | **Per cluster** — references that cluster's OIDC issuer | **Generic and reusable** across clusters |
| Scales to many clusters | Trust policy edits per cluster; hits IAM policy size limits | **Yes — the main reason it exists** |
| Configuration lives in | The ServiceAccount annotation (in your manifests) | An AWS-side association (outside your manifests) |
| Maturity | Long-established, universally supported | Newer; confirm feature coverage for your use case |

> **For a fleet, Pod Identity is the better pattern** — one role, one trust policy, associated
> with `(cluster, namespace, serviceaccount)` tuples. With IRSA, adding cluster number twelve
> means editing every role's trust policy, and large organisations genuinely hit the IAM policy
> length limit doing it.
>
> **For a single cluster, IRSA is fine** and keeps the binding visible in your Git manifests,
> which some teams prefer for auditability.

Either way, **Chapter 11's rule holds: no static AWS access keys in the cluster, ever.**

### Block pod access to IMDS — do this today

By default a pod can reach the instance metadata service and assume the **node's** IAM role,
which typically has ECR pull, EBS and autoscaling permissions. That silently defeats IRSA and
Pod Identity.

```bash
# The container is one network hop from the host, so hop-limit 1 blocks pods while
# leaving the node's own agents working.
aws ec2 modify-instance-metadata-options \
  --instance-id i-0abc --http-tokens required --http-put-response-hop-limit 1
```

Set this in your launch template so every node has it from birth. It is the AWS-specific
instance of Ch. 9 §9.4's "deny the cloud metadata endpoint", and it is the single highest-value
EKS security control.

### Cluster access — prefer access entries over `aws-auth`

The old `aws-auth` ConfigMap maps IAM principals to Kubernetes users and groups. It is editable
by anyone with cluster access, has no API validation, and **a malformed edit locks everyone out
of the cluster** — a genuinely common EKS outage with an unpleasant recovery path.

```bash
# Access entries: an AWS API, IAM-authorised, validated, auditable in CloudTrail
aws eks update-cluster-config --name prod --access-config authenticationMode=API_AND_CONFIG_MAP
aws eks create-access-entry --cluster-name prod \
  --principal-arn arn:aws:iam::111122223333:role/PlatformAdmin \
  --kubernetes-groups platform-admins
```

Migrate to `API` mode once nothing depends on the ConfigMap. Keep RBAC bound to **groups**
(Ch. 11 §11.2), with the IAM role as the membership mechanism.

---

## 21.4 Compute and node scaling

Chapter 8 covers node scaling as a concept. This is how it behaves on EC2, where the constraints
are capacity, quotas and money rather than algorithms.

### 21.4.1 Choosing a compute model

```mermaid
flowchart TD
    Q1{"Do you want to manage<br/>node lifecycle at all?"}
    Q1 -->|"no, and willing to pay for it"| AUTO["EKS Auto Mode<br/>AWS manages compute, storage, networking add-ons"]
    Q1 -->|"yes, but minimally"| Q2{"Do workloads vary a lot<br/>in shape and urgency?"}
    Q2 -->|"yes"| KARP["KARPENTER<br/>just-in-time, right-sized, consolidating"]
    Q2 -->|"no — uniform, predictable"| MNG["Managed node groups<br/>+ Cluster Autoscaler"]
    Q1 -->|"special: no nodes at all"| FAR["Fargate<br/>one pod per microVM"]
```

| | Managed node groups | **Karpenter** | Fargate | Auto Mode |
|---|---|---|---|---|
| Instance choice | You predefine | **Solver picks per pod** | None | AWS |
| Provision speed | ASG-paced | **Fast, direct launch** | ~fast | AWS |
| Bin-packing | Limited by group shapes | **Consolidation repacks continuously** | 1 pod/VM — poor | AWS |
| DaemonSets | Yes | Yes | **No** | Yes |
| EBS volumes | Yes | Yes | **No** (EFS only) | Yes |
| Privileged / host access | Yes | Yes | **No** | Restricted |
| Best for | Stable baseline capacity | **Most production clusters** | Isolated, bursty, low-volume jobs | Teams who want AWS to own it |

**Karpenter is the default recommendation** for anything with varied workloads. Managed node
groups remain reasonable for a fixed, predictable baseline — and plenty of clusters run both:
an MNG floor for system add-ons, Karpenter for everything elastic.

### 21.4.2 How long a node actually takes

Chapter 8 §8.1 names the gap between pod scaling (seconds) and node scaling (minutes). On AWS
that gap decomposes into:

```
EC2 RunInstances API           1–5 s
Instance provisioning          10–30 s
AMI boot                       Bottlerocket ~10–20 s · AL2023 ~30–60 s
kubelet registers with EKS     5–15 s
CNI assigns IPs, node Ready    5–20 s   (faster with prefix delegation, §21.2)
Image pull                     5 s – several minutes  ← usually the largest term
─────────────────────────────────────────
Realistic total                45 s – 3 min for a warm image; much worse for a cold 5 GB image
```

| Lever | Effect |
|---|---|
| **Bottlerocket** over AL2023 | Meaningfully faster boot, smaller attack surface |
| **Bake images into the AMI** or run a pull-through cache | Removes the biggest and most variable term |
| ECR pull-through cache + **VPC endpoint** | Faster pulls and avoids NAT data charges (§21.8) |
| **Overprovisioning balloon pods** (Ch. 7 §7.9) | The only technique that truly hides the gap |

> **Do not try to make node provisioning fast enough to absorb a traffic spike.** Even a
> well-tuned 45 seconds is an eternity to a queue. Use balloon pods for the spike and let node
> scaling track the trend — that is Chapter 8's rule, and it holds on AWS.

### 21.4.3 Karpenter NodePool design — flexibility is the product

The single biggest mistake is porting node-group thinking into Karpenter by narrowing it to two
or three instance types. **The breadth of the allowed set is what buys you spot availability,
better bin-packing and resilience to capacity shortfalls.**

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata: { name: general }
spec:
  weight: 10                                   # lower-weight pools are considered first
  template:
    spec:
      expireAfter: 720h                        # force rotation every 30 days → patch by replacement
      terminationGracePeriod: 24h              # hard cap so a stuck drain cannot block forever
      requirements:
      - { key: karpenter.sh/capacity-type,            operator: In, values: ["spot", "on-demand"] }
      - { key: kubernetes.io/arch,                    operator: In, values: ["amd64", "arm64"] }
      - { key: karpenter.k8s.aws/instance-category,   operator: In, values: ["c", "m", "r"] }
      - { key: karpenter.k8s.aws/instance-generation, operator: Gt, values: ["5"] }
      - { key: karpenter.k8s.aws/instance-cpu,        operator: Lt, values: ["65"] }   # cap blast radius
      - { key: topology.kubernetes.io/zone,           operator: In, values: ["eu-west-1a","eu-west-1b","eu-west-1c"] }
      nodeClassRef: { group: karpenter.k8s.aws, kind: EC2NodeClass, name: default }
  limits: { cpu: "2000", memory: 8000Gi }      # a safety ceiling on spend
  disruption:
    consolidationPolicy: WhenEmptyOrUnderutilized
    consolidateAfter: 1m
    budgets:
    - { nodes: "10%" }                                             # never churn more than 10% at once
    - { nodes: "0", schedule: "0 9 * * mon-fri", duration: "8h" }   # no voluntary churn in business hours
```

```yaml
apiVersion: karpenter.k8s.aws/v1
kind: EC2NodeClass
metadata: { name: default }
spec:
  amiFamily: Bottlerocket
  amiSelectorTerms: [{ alias: bottlerocket@v1.26.0 }]   # PIN in production, roll deliberately
  metadataOptions:
    httpTokens: required
    httpPutResponseHopLimit: 1          # §21.3 — pods cannot assume the node role
  blockDeviceMappings:
  - deviceName: /dev/xvdb
    ebs: { volumeSize: 200Gi, volumeType: gp3, iops: 3000, throughput: 250, encrypted: true, deleteOnTermination: true }
  subnetSelectorTerms:        [{ tags: { "karpenter.sh/discovery": "prod-cell-01" } }]
  securityGroupSelectorTerms: [{ tags: { "karpenter.sh/discovery": "prod-cell-01" } }]
```

| Design rule | Why |
|---|---|
| **Allow many instance families and sizes** | More candidates = better spot availability and tighter packing |
| **Cap the largest instance** (`instance-cpu < 65`) | Chapter 8 §8.4: one node should not hold >10% of a service's replicas |
| **Exclude old generations** | Newer generations are usually cheaper per unit of work |
| **Set `limits`** | A runaway HPA plus unlimited Karpenter is an unbounded bill |
| **`expireAfter`** | Node rotation *is* your patching mechanism (Ch. 2 §2.7) |
| **Separate pools by shape, not by team** | GPU, memory-optimised, arm64, sandboxed — see Ch. 8 §8.4 |
| **`weight`** | Steer to a committed/on-demand pool first, spot pool second |

### 21.4.4 Spot, properly

Spot is the largest compute saving available and the easiest way to cause an incident.

```mermaid
flowchart LR
    EB["EventBridge<br/>spot interruption (2 min) · rebalance recommendation ·<br/>instance state change · scheduled health event"]
    SQS["SQS interruption queue"]
    K["Karpenter"]
    EB --> SQS --> K
    K --> C["Cordon + drain + launch replacement<br/>BEFORE the instance dies"]
```

| Signal | Lead time | What Karpenter does |
|---|---|---|
| **Rebalance recommendation** | Earlier, no guarantee | Proactively replaces the node — your earliest warning |
| **Spot interruption notice** | **2 minutes** | Cordons and drains immediately |
| Scheduled health event | Hours–days | Replaces on schedule |

**Wire the interruption queue.** Without `spec.interruptionQueue` configured on the Karpenter
controller, pods are simply killed when the instance is reclaimed — no drain, no grace period,
and every in-flight request is lost.

**Diversification is the real control.** Karpenter requests spot using a price-and-capacity
optimised strategy, which only works if you have given it options:

```
3 instance types in 1 AZ   → one capacity pool. Reclaims arrive together
30 types across 3 AZs      → dozens of pools. Reclamation is gradual and absorbable
```

**Rules (Ch. 8 §8.5, made concrete):**
1. **Never** quorum systems, etcd-like workloads, or single-replica stateful pods on spot.
2. Keep an **on-demand floor** sized to your `minReplicas`, using a weighted on-demand NodePool.
3. Spread across capacity types so one reclamation event cannot take a whole service:
   ```yaml
   topologySpreadConstraints:
   - maxSkew: 1
     topologyKey: karpenter.sh/capacity-type
     whenUnsatisfiable: ScheduleAnyway
     labelSelector: { matchLabels: { app: web } }
   ```
4. Graceful shutdown must actually work (Ch. 6 §6.4) — on spot you *will* be interrupted.
5. Protect genuinely undisruptable pods explicitly:
   ```yaml
   metadata:
     annotations:
       karpenter.sh/do-not-disrupt: "true"    # excludes the pod from voluntary disruption
   ```
   Use it sparingly and with an expiry in mind: like `safe-to-evict: false` (Ch. 8 §8.2), it is
   a common reason clusters stop consolidating.

### 21.4.5 When AWS has no capacity

Two distinct walls, with identical-looking symptoms:

| Wall | Error | Reality |
|---|---|---|
| **Insufficient capacity** | `InsufficientInstanceCapacity` | AWS has no instances of that type in that AZ *right now*. Nothing you can configure fixes it in the moment |
| **Service quota** | `VcpuLimitExceeded`, `MaxSpotInstanceCountExceeded` | **Your account limit.** Entirely preventable |

```bash
# On-demand standard families, measured in vCPUs (not instance counts)
aws service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A
# All standard Spot instance requests, in vCPUs
aws service-quotas get-service-quota --service-code ec2 --quota-code L-34B43A08
```

> **Quotas are counted in vCPUs, not instances**, and they are **per account per region**. A
> cluster that scales to 200 × 16-vCPU nodes needs 3,200 vCPUs of headroom. Quota increases are
> **not instantaneous** — they are a support ticket. Chapter 8 §8.8's "hidden ceilings" are,
> on AWS, almost always this. Raise them before a launch, not during one.

**The defence against insufficient capacity is flexibility** (§21.4.3): the broader the allowed
instance set and the more AZs in play, the less likely every candidate is simultaneously
unavailable. A NodePool pinned to one family in one AZ will eventually fail to scale, and the
symptom is pods stuck `Pending` with nothing wrong inside Kubernetes at all.

**A subtle interaction with storage:** a pod with an existing EBS volume can only run in that
volume's AZ (Ch. 19 §19.3). If that AZ is capacity-constrained, Karpenter cannot help — it is
not allowed to launch elsewhere. Stateful workloads therefore want on-demand capacity and
`WaitForFirstConsumer` from the start.

### 21.4.6 Commitments and the autoscaling tension

Savings Plans and Reserved Instances buy a discount for a *committed hourly spend*. Autoscaling
makes spend variable. Over-commit and you pay for capacity you are not using; under-commit and
you pay on-demand rates for your baseline.

```
        ┌──────────────────────────────────────────────┐
        │  burst / batch            → SPOT              │
        ├──────────────────────────────────────────────┤
        │  daily peak above baseline → on-demand        │
        ├──────────────────────────────────────────────┤
        │  24×7 baseline (p5 of usage) → SAVINGS PLAN   │
        └──────────────────────────────────────────────┘
```

**Commit to the floor, not the average.** Take the 5th percentile of the last quarter's hourly
compute usage as the committed baseline; serve the rest on-demand and spot. **Compute Savings
Plans** (flexible across instance family, size and region) suit an autoscaled cluster far better
than EC2 Instance Savings Plans or RIs, because Karpenter will deliberately change the instance
mix underneath you — which is the whole point of it.

**Graviton (arm64) is usually the largest single price/performance lever** and costs little if
your images are multi-arch. Build multi-arch in CI, allow both architectures in the NodePool,
and let the solver choose.

### 21.4.7 Managed node groups, when you use them

```
Scaling:  desired/min/max on the underlying ASG; Cluster Autoscaler drives it
Updates:  node group version update → rolling replacement, honouring PDBs
Caveat:   an update blocked by a PDB can hang for a long time (Ch. 6 §6.11, Appendix B.11)
```

Keep one small managed node group for system-critical add-ons (CoreDNS, the Karpenter controller
itself) so the cluster can bootstrap and recover **without depending on Karpenter being
healthy**. Karpenter cannot provision the node that Karpenter needs in order to run.

---

## 21.5 Storage

Chapter 19 applies unchanged; these are the EKS specifics.

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: { name: fast-ssd }
provisioner: ebs.csi.aws.com
parameters:
  type: gp3
  iops: "6000"              # gp3 decouples IOPS from size — gp2 did not
  throughput: "500"
  encrypted: "true"
  kmsKeyId: arn:aws:kms:eu-west-1:111122223333:key/...
volumeBindingMode: WaitForFirstConsumer   # EBS is ZONAL — mandatory (Ch. 19 §19.3)
reclaimPolicy: Retain
allowVolumeExpansion: true
```

| Need | Service | Notes |
|---|---|---|
| RWO block | **EBS gp3** | Zonal. `gp3` over `gp2` always — cheaper and IOPS are configurable |
| RWX file | EFS | Elastic, multi-AZ, higher latency. The usual RWX answer on AWS |
| High-throughput ML data | FSx for Lustre | Ch. 17 training datasets; links to S3 |
| Local NVMe | Instance store | Ephemeral — dies with the instance. Perfect for Ch. 19's replicated-app case |
| Objects | S3 | Backups, artefacts, models — not a PVC |

**Three things that bite:**
1. **The EBS CSI driver is not installed by default.** The in-tree provisioner is gone; install
   the EKS add-on or PVCs stay `Pending` on a new cluster.
2. **The snapshot controller is also a separate add-on.** `VolumeSnapshot` silently does nothing
   without it.
3. **EBS is zonal**, so a pod and its volume are pinned to one AZ. `WaitForFirstConsumer` is not
   optional on EKS — `Immediate` produces the zone deadlock from Ch. 19 §19.3 reliably.

---

## 21.6 Load balancing and ingress

```mermaid
flowchart LR
    subgraph INST["target-type: instance"]
        LB1["NLB/ALB"] --> NP["NodePort on every node"] --> KP["kube-proxy hop"] --> POD1["Pod (maybe on another node)"]
    end
    subgraph IP["target-type: ip  ← prefer this"]
        LB2["NLB/ALB"] --> POD2["Pod IP directly<br/>(VPC CNI makes pods routable)"]
    end
```

| | `instance` | **`ip`** |
|---|---|---|
| Extra network hop | Yes | **No** |
| Client source IP | Needs `externalTrafficPolicy: Local` | **Preserved** |
| Deregistration on pod removal | Node-level, coarse | **Pod-level, precise — fewer deploy 502s** |
| Requires VPC CNI | No | Yes |

**Use `ip` mode.** It removes a hop, preserves source IPs, and makes load balancer
deregistration track pods rather than nodes — which materially reduces the deploy-time 502s of
Ch. 6 §6.4 (you still want the `preStop` sleep).

```yaml
# NLB for L4 via a Service
metadata:
  annotations:
    service.beta.kubernetes.io/aws-load-balancer-type: external
    service.beta.kubernetes.io/aws-load-balancer-nlb-target-type: ip
    service.beta.kubernetes.io/aws-load-balancer-scheme: internet-facing
    service.beta.kubernetes.io/aws-load-balancer-attributes: load_balancing.cross_zone.enabled=true
```

> **Subnet tags are mandatory and silently fatal when missing.** The AWS Load Balancer Controller
> discovers subnets by tag:
> ```
> kubernetes.io/role/elb          = 1        # public subnets, internet-facing LBs
> kubernetes.io/role/internal-elb = 1        # private subnets, internal LBs
> kubernetes.io/cluster/<name>    = shared   # cluster association
> ```
> Without them the controller cannot place the load balancer and the Service sits `Pending` with
> an error buried in controller logs. This is one of the most common EKS onboarding failures.

**Gateway API (Ch. 5 §5.4) is the strategic choice** and the controller supports it. For
genuinely new clusters, start there rather than on Ingress annotations.

**Cost note:** cross-zone load balancing is billed for data crossing AZs. Combine
`trafficDistribution: PreferClose` (Ch. 5 §5.3) with zone-spread replicas (Ch. 7 §7.10) to keep
traffic local — this is one of the easier large savings on EKS.

---

## 21.7 Upgrades

| Fact | Consequence |
|---|---|
| **Control plane upgrades are one-way** | There is no downgrade. Test on a non-prod cluster first — always |
| Standard support is roughly 14 months per version | Then **extended support at a significantly higher hourly rate**, automatically |
| Add-ons have their own compatibility matrix | VPC CNI, CoreDNS, kube-proxy, EBS CSI must be upgraded in step |
| One minor at a time (Ch. 2 §2.8) | EKS enforces this |

```bash
# Pre-flight: AWS checks for known upgrade blockers (removed APIs, incompatible add-ons)
aws eks list-insights --cluster-name prod-cell-01
aws eks describe-insight --cluster-name prod-cell-01 --id <id>

# Then the usual sequence from Ch. 14 §14.3:
#   1. deprecated-API scan (pluto/kubent)   2. staging soak
#   3. control plane   4. add-ons   5. nodes, pool by pool, PDBs enforced
```

**Budget the extended-support surcharge into your upgrade cadence.** Falling a version behind is
no longer merely a security question on EKS — it becomes a line item, and that is often the
argument that finally gets upgrades prioritised.

---

## 21.8 Cost patterns

| Lever | Typical impact |
|---|---|
| **Right-size requests** (Ch. 7 §7.5) | 30–50% — still the biggest lever |
| **Graviton (arm64)** | ~20–40% better price/performance. Multi-arch images make it low-friction |
| Spot via Karpenter, with consolidation | 60–80% on interruptible capacity |
| **NAT Gateway data processing** | Often a top-3 line item. **VPC endpoints for S3/ECR/STS** remove most of it |
| **Cross-AZ data transfer** | `trafficDistribution: PreferClose` (Ch. 5 §5.3) |
| Control plane at ~$0.10/hour/cluster | ~$73/month **per cluster** — real money against a many-small-clusters topology (Ch. 1 §1.5) |
| Extended support surcharge | Avoid by upgrading on time (§21.7) |
| CloudWatch log ingestion | Audit logs and verbose app logs add up; drop at the agent (Ch. 12 §12.10) |

> **The two EKS bills that surprise people are both network:** NAT Gateway processing for every
> byte pulled from S3 or ECR through a NAT, and cross-AZ transfer between chatty services. Add
> a **gateway VPC endpoint for S3** (no hourly charge) and interface endpoints for ECR and STS
> before you tune anything else — it is a one-afternoon change with a visible effect.

---

## 21.9 Observability

Chapter 12's design holds. The AWS-native options:

| Need | Managed option | Self-hosted alternative |
|---|---|---|
| Metrics | Amazon Managed Prometheus (AMP) | Prometheus + Thanos/Mimir |
| Dashboards | Amazon Managed Grafana | Grafana |
| Collection | ADOT / OpenTelemetry collector | Prometheus Operator, Vector |
| Logs | CloudWatch Logs | Loki, OpenSearch, ClickHouse |
| Traces | X-Ray (or OTLP into anything) | Tempo, Jaeger |

**Keep alert evaluation local** (Ch. 12 §12.3). If alerting lives only in a remote managed
service, a network partition means you stop being told you have a network partition. Scrape and
alert in-cluster; remote-write for the long-term fleet view.

---

## 21.10 Multi-account topology

```mermaid
flowchart TB
    subgraph ORG["AWS Organization"]
        SHARED["Shared services account<br/>ECR · Transit Gateway · central logging · IdP"]
        PROD1["prod-eu account<br/>EKS cell-01, cell-02"]
        PROD2["prod-us account<br/>EKS cell-01"]
        NONPROD["non-prod account<br/>dev + staging"]
        SEC["security account<br/>CloudTrail · GuardDuty · Config"]
    end
    SHARED --- PROD1 & PROD2 & NONPROD
    SEC -.->|"read-only, centralised"| PROD1 & PROD2 & NONPROD
```

**Pattern: one AWS account per environment, minimum** — ideally per production region as well.
The account is the strongest blast-radius boundary AWS offers: separate IAM, separate quotas,
separate billing, and a mistake in non-prod cannot touch prod.

This maps cleanly onto Chapter 1's cell architecture: **a cell is an EKS cluster; a group of
cells lives in an account; accounts are the regional/environmental boundary.** The management
cluster (Ch. 1 §1.6) belongs in the shared-services account, pulling via GitOps so it never holds
credentials for the clusters it manages.

**Quotas are per-account and will bite you** — EC2 instance limits, ENIs, Elastic IPs, NAT
Gateways, EBS volume counts. Chapter 8 §8.8's "hidden ceilings" are, on AWS, mostly service
quotas. Raise them *before* a scaling event, because the increase is not instantaneous.

---

## 21.11 EKS failure modes

| Symptom | Cause | Action |
|---|---|---|
| `too many pods` / `Insufficient pods` with free CPU | **ENI-derived max-pods limit** | §21.2 — enable prefix delegation |
| Pods stuck `ContainerCreating`, IPAM errors in `aws-node` | **VPC IP exhaustion** | §21.2 — secondary CIDR or bigger subnets |
| Pod cannot assume its IAM role | Missing OIDC provider, wrong trust policy `sub`, missing SA annotation, or `automountServiceAccountToken: false` | Check the `authenticator` control-plane log |
| Pod gets the **node's** permissions instead of its own | IMDS reachable from the pod | §21.3 — hop limit 1 |
| `Service` type LoadBalancer stuck `Pending` | **Missing subnet tags**, or controller IAM permissions | §21.6 |
| Nobody can access the cluster | Malformed `aws-auth` ConfigMap | Recover via the cluster creator identity; migrate to access entries |
| New nodes never join | Missing access entry / `aws-auth` mapping for the node role | §21.3 |
| PVCs `Pending` on a fresh cluster | **EBS CSI add-on not installed** | §21.5 |
| `VolumeSnapshot` does nothing | Snapshot controller add-on missing | §21.5 |
| Pod cannot be scheduled with its EBS volume | Zone mismatch | `WaitForFirstConsumer` (Ch. 19 §19.3) |
| Add-ons break after a control-plane upgrade | Version matrix drift | §21.7 — upgrade add-ons in step |
| Scaling stalls, no clear Kubernetes reason | **Service quota** (EC2 vCPU, ENI, EIP) | §21.4.5 — quotas are in vCPUs, per account per region |
| Pods Pending, Karpenter logs `InsufficientInstanceCapacity` | AWS has no capacity for the allowed instance set | §21.4.5 — broaden instance types and AZs |
| Spot nodes vanish, requests dropped | Interruption queue not wired to Karpenter | §21.4.4 — no drain happens without it |
| Cluster never consolidates | `do-not-disrupt` / PDBs blocking, or a business-hours budget | §21.4.3–4; see also Ch. 8 §8.2 |
| Stateful pod Pending while other AZs have capacity | EBS volume pins it to one AZ | §21.4.5 — on-demand for stateful, `WaitForFirstConsumer` |
| Node scaling works but is too slow for spikes | Provisioning is 45 s–3 min, dominated by image pull | §21.4.2 — balloon pods, pre-baked images |
| Surprise bill | NAT data processing / cross-AZ transfer | §21.8 — VPC endpoints, `PreferClose` |

---

## 21.12 Chapter checklist

- [ ] Control-plane logging enabled (at minimum `audit` and `authenticator`), with cost budgeted.
- [ ] **Prefix delegation enabled**; `max-pods` recalculated on the node bootstrap.
- [ ] VPC address space sized for 3–5 years; secondary CIDR plan exists if RFC1918 is tight.
- [ ] `WARM_IP_TARGET`/`MINIMUM_IP_TARGET` tuned rather than left at the ENI default.
- [ ] **IMDS hop limit set to 1 in the launch template** — pods cannot assume the node role.
- [ ] Workload identity via Pod Identity (fleets) or IRSA (single cluster). **No static AWS keys.**
- [ ] Cluster access via **access entries**, not a hand-edited `aws-auth` ConfigMap.
- [ ] RBAC bound to groups, with IAM roles as membership.
- [ ] Karpenter (or managed node groups) with Bottlerocket and **pinned** AMIs.
- [ ] NodePools allow a **broad** instance set across all AZs — flexibility is spot availability.
- [ ] Largest instance capped so one node holds <10% of any service's replicas.
- [ ] `limits` set on every NodePool; `expireAfter` rotates nodes for patching.
- [ ] Disruption budgets include a business-hours blackout.
- [ ] **Spot interruption queue wired to Karpenter** — without it there is no drain.
- [ ] Spot diversified across types and AZs; on-demand floor for `minReplicas`; spread across capacity types.
- [ ] No quorum or single-replica stateful workloads on spot.
- [ ] `karpenter.sh/do-not-disrupt` used sparingly and audited.
- [ ] **EC2 vCPU service quotas (on-demand and spot) sized for peak and raised in advance.**
- [ ] Node provisioning time measured; balloon pods absorb spikes rather than autoscaling.
- [ ] Savings Plans committed to the usage **floor**, not the average; Graviton evaluated.
- [ ] A small managed node group hosts system add-ons so the cluster does not depend on Karpenter to boot.
- [ ] EBS CSI **and** snapshot controller add-ons installed; `gp3`; `WaitForFirstConsumer`; `Retain`.
- [ ] Load balancer `target-type: ip`; **subnet tags verified**.
- [ ] `trafficDistribution: PreferClose` to cut cross-AZ transfer.
- [ ] VPC endpoints for S3, ECR and STS.
- [ ] Upgrade cadence keeps clusters inside standard support; Cluster Insights checked pre-upgrade.
- [ ] **Object-level backups exist** — there is no etcd restore path on EKS.
- [ ] Service quotas reviewed against the target scale, raised in advance.
- [ ] Account-per-environment topology; management cluster in shared services, pulling via GitOps.

**Next:** [Chapter 22 — Isolated Environments for AI Agents at Scale](22-ai-agent-isolation.md)
