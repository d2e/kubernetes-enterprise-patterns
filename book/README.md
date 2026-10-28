# The Enterprise Kubernetes Pattern Book

> **Objective of this folder**
>
> To document, in one place, the architecture and operational patterns required to run
> Kubernetes as an **enterprise platform** — not as a lab toy. It covers how clusters are
> designed, built, deployed into, scaled, isolated, secured, given an identity fabric, and
> observed; it goes deep on the pieces that decide whether a platform survives contact with
> production: **etcd**, **the control-plane request path**, **failure domains**, and the
> engineering required to credibly claim **99.99% availability**.
>
> Every chapter states the *pattern*, the *mechanism underneath it*, the *failure mode it
> prevents*, the *numbers that matter*, and the *anti-pattern* to avoid. It is written as
> **best practice you can carry to any cluster**, on any distribution or cloud — not as a
> description of any one environment.

---

## Who this is for

| Reader | Start here |
|---|---|
| Platform engineer building a cluster | Part I → Part II |
| SRE on call for a cluster | **Ch. 18**, then 03, 04, 13, Appendix B |
| Security / IAM engineer | Part IV (Ch. 10–11), then **Ch. 23** |
| Building an agent / code-execution product | **Ch. 23**, then Ch. 09 and Ch. 10 |
| Architect sizing a fleet | Ch. 01, 13, Appendix A |
| Cloud / network architect on AWS | **Ch. 21–22**, then Ch. 13 and Ch. 05 |
| Platform engineer extending the API | Ch. 15 |
| ML platform / infrastructure engineer | Ch. 16 → 17, then Ch. 09 and 13 |
| Application team onboarding | Ch. 06, 07, 09, Appendix C |
| Developer-experience / CI owner | **Ch. 24**, then Ch. 20 |
| Serving LLMs in production | **Ch. 26**, then Ch. 16 and Ch. 17 |

---

## Map of the book

```mermaid
flowchart TB
    subgraph P1["Part I — Foundations (read in order)"]
        direction LR
        C01["01<br/>Architecture"] --> C02["02<br/>Bootstrap"] --> C03["03<br/>etcd"] --> C04["04<br/>Control-plane HA"]
    end
    subgraph P2["Part II — Running workloads"]
        direction LR
        C05["05<br/>Networking"] --> C06["06<br/>Deployment"] --> C07["07<br/>Pod scaling"] --> C08["08<br/>Node scaling"]
    end
    subgraph P3["Part III–IV — Isolation, security, identity"]
        direction LR
        C09["09<br/>Tenancy"] --> C10["10<br/>Security"] --> C11["11<br/>Identity"]
    end
    subgraph P4["Part V — Operating it"]
        direction LR
        C12["12<br/>Observability"] --> C13["13<br/>99.99%"] --> C14["14<br/>Ops & DR"]
    end
    subgraph P5["Part VI — Extending it"]
        direction LR
        C15["15<br/>Operators"] --> C16["16<br/>GPU"] --> C17["17<br/>MLOps"]
    end
    subgraph P6["Part VII — Debugging"]
        C18["18<br/>Debugging method"]
    end
    subgraph P7["Part VIII — Data"]
        C19["19<br/>Storage & stateful"]
    end
    subgraph P8["Part IX — Packaging & Delivery"]
        C20["20<br/>Helm · Kustomize · Argo CD"]
    end
    subgraph P9["Part X — Running on AWS"]
        direction LR
        C21["21<br/>AWS EKS"] --> C22["22<br/>AWS networking"]
    end
    subgraph P10["Part XI — AI Agent Workloads"]
        C23["23<br/>Agent isolation"]
    end
    subgraph P11["Part XII — Deep Dives"]
        direction LR
        C24["24<br/>CI & testing"] --- C25["25<br/>Service mesh"] --- C26["26<br/>Inference at scale"]
    end
    P1 --> P2 --> P3 --> P4 --> P5 --> P6 --> P7 --> P8 --> P9 --> P10
    C01 -.->|"failure domains"| C13
    C03 -.->|"quorum + restore RTO"| C13
    C07 -.->|"spread + PDB"| C13
    C12 -.->|"SLIs → SLOs"| C13
    C02 -.->|"PKI"| C11
    C09 -.->|"policy"| C10
    C15 -.->|"the GPU Operator<br/>is an operator"| C16
    C16 -.->|"scarce GPUs<br/>need queueing"| C17
    C09 -.->|"sandbox untrusted<br/>notebooks"| C17
    APP["Appendices<br/>A sizing · B runbooks · C checklist · D numbers"]
    P10 --> P11 --> APP
    C20 -.->|"delivery ← build & test"| C24
    C05 -.->|"mesh decision → depth"| C25
    C17 -.->|"serving → depth"| C26
    C09 -.->|"sandboxed runtimes"| C23
    C17 -.->|"model serving feeds<br/>the agent loop"| C23
    C05 -.->|"in-cluster networking"| C22
    C13 -.->|"multi-region RTO"| C22
    C21 -.->|"AWS owns ch. 03 and 04;<br/>everything else is still yours"| C03
    C03 -.->|"etcd is the worked example<br/>of a stateful service"| C19
    C19 -.->|"data is the only thing<br/>Git cannot rebuild"| C14
    C06 -.->|"GitOps principle"| C20
    C14 -.->|"fleet promotion"| C20
    C15 -.->|"conditions enable<br/>custom health checks"| C20
    C18 -.->|"novel failures become<br/>new runbooks"| APP
```

**The dotted lines are the ones that matter.** Chapter 13 (99.99%) is not a standalone topic —
it is the arithmetic that ties failure domains, etcd quorum, pod spreading and SLIs together.
Read 01, 03, 07 and 12 before you try to defend an availability number.

## Table of contents

### Part I — Architecture and Foundations
| # | Chapter | What it answers |
|---|---|---|
| 01 | [Enterprise Architecture](01-enterprise-architecture.md) | How a cluster is actually built out of control plane + data plane, what a request costs, how many clusters you should run, and where failure domains live |
| 02 | [Cluster Setup and Bootstrap](02-cluster-setup-and-bootstrap.md) | kubeadm/kubespray bootstrap, PKI, immutable node images, lifecycle and upgrades |
| 03 | [etcd Deep Dive](03-etcd-deep-dive.md) | Raft, quorum, MVCC, compaction, defragmentation, tuning, sizing, backup, restore, disaster scenarios |
| 04 | [Control Plane HA](04-control-plane-ha.md) | Stacked vs external etcd, leader election, API server load balancing, APF, graceful degradation |

### Part II — Running Workloads
| # | Chapter | What it answers |
|---|---|---|
| 05 | [Networking, Ingress and Traffic](05-networking-and-traffic.md) | CNI, kube-proxy vs eBPF, Services, Gateway API, east-west security, DNS at scale |
| 06 | [Deployment Patterns](06-deployment-patterns.md) | Workload shapes, rollout strategies, progressive delivery, config/secret injection, GitOps |
| 07 | [Container and Pod Scaling](07-container-scaling.md) | Requests/limits, QoS, HPA, VPA, KEDA, in-place resize, scaling the long tail |
| 08 | [Node and Cluster Scaling](08-node-scaling.md) | Cluster Autoscaler, Karpenter, node pools, bin-packing, capacity headroom, overprovisioning |

### Part III — Isolation and Multi-Tenancy
| # | Chapter | What it answers |
|---|---|---|
| 09 | [Multi-Tenancy and Isolation](09-multi-tenancy-and-isolation.md) | Namespace vs node vs cluster isolation, hard vs soft tenancy, quotas, sandboxed runtimes, noisy-neighbour control |

### Part IV — Security and Identity
| # | Chapter | What it answers |
|---|---|---|
| 10 | [Security Hardening](10-security-hardening.md) | Threat model, admission control, Pod Security, supply chain, encryption at rest, CIS benchmark |
| 11 | [Identity and Access](11-identity-and-access.md) | Human identity (OIDC/Keycloak), workload identity (SPIFFE, projected tokens), secrets with Vault, RBAC design |

### Part V — Operating the Platform
| # | Chapter | What it answers |
|---|---|---|
| 12 | [Observability](12-observability.md) | Metrics/logs/traces, cardinality control, the four golden signals, what to alert on, long-term storage |
| 13 | [Engineering for 99.99%](13-availability-engineering.md) | Error budgets, failure-domain math, dependency analysis, chaos testing, the arithmetic of four nines |
| 14 | [Platform Operations and DR](14-platform-operations-and-dr.md) | GitOps, upgrades, backup/restore, RTO/RPO, capacity management, on-call |

### Part VI — Extending and Specialising the Platform
| # | Chapter | What it answers |
|---|---|---|
| 15 | [Building Operators](15-building-operators.md) | CRD design, the reconcile loop, finalizers, server-side apply — a ladder from a 40-line Python prototype to a production Go controller |
| 16 | [GPU and Accelerated Computing](16-gpu-and-accelerators.md) | Device plugins, MIG vs time-slicing, gang scheduling, interconnect, XID failures, and why GPU utilisation metrics lie |
| 17 | [MLOps on Kubernetes](17-mlops-on-kubernetes.md) | Pipelines, distributed training, model registry and promotion, serving (including LLMs), drift monitoring, governance |

### Part VII — Debugging
| # | Chapter | What it answers |
|---|---|---|
| 18 | [Debugging Distributed Systems](18-debugging-distributed-systems.md) | The method for failures that are *not* in a runbook: hypothesis testing, layer bisection, the toolkit (`kubectl debug`, `crictl`, `nsenter`, `pprof`), how every evidence source lies, and three worked incidents traced end to end |

### Part VIII — Data
| # | Chapter | What it answers |
|---|---|---|
| 19 | [Storage and Stateful Services](19-storage-and-stateful-services.md) | CSI and the volume lifecycle, StorageClass design, access modes, choosing storage, StatefulSet day-2 operations (resize, quorum restarts, dead-node recovery), snapshots vs backups vs PITR, and whether to run databases on Kubernetes at all |

### Part IX — Packaging and Delivery
| # | Chapter | What it answers |
|---|---|---|
| 20 | [Packaging and Delivery](20-packaging-and-delivery.md) | Helm chart patterns (values as an API, library charts, the `crds/` trap), Kustomize overlays and components, and Argo CD in depth: ApplicationSet, AppProject tenancy, sync waves and hooks, drift and `ignoreDifferences`, custom health checks, running it at scale |

### Part X — Running on AWS
| # | Chapter | What it answers |
|---|---|---|
| 21 | [AWS EKS Patterns](21-aws-eks-patterns.md) | What changes when AWS owns the control plane: VPC CNI IP exhaustion and prefix delegation, ENI-derived pod limits, IRSA vs Pod Identity, blocking IMDS, Karpenter and Bottlerocket, EBS/EFS, load balancer target modes and subnet tags, upgrade and extended-support economics, and the two network bills that surprise everyone |
| 22 | [AWS Network Architecture](22-aws-network-architecture.md) | The network *under* the cluster: CIDR strategy you cannot undo, layered trust zones and where enforcement actually lives, peering vs Transit Gateway vs PrivateLink, NAT and VPC endpoints at scale, multi-region failover and the DNS TTL hidden in your RTO, hybrid connectivity, and flow-log forensics |

### Part XI — AI Agent Workloads
| # | Chapter | What it answers |
|---|---|---|
| 23 | [Isolated Environments for AI Agents at Scale](23-ai-agent-isolation.md) | Running agents that execute generated code: the confused-deputy threat model, sandbox runtimes and admission enforcement, warm pools and session lifecycle, egress as the primary security boundary, keeping all credentials outside the sandbox, tool-server design, and audit |

### Part XII — Deep Dives
Each of these extends an earlier chapter rather than introducing a new area.

| # | Chapter | Extends | What it answers |
|---|---|---|---|
| 24 | [CI and Testing for Kubernetes](24-ci-and-testing.md) | Ch. 20 (delivery) | The testing pyramid adapted for manifests and policy, `kind` vs `envtest`, per-PR preview environments, two-gate pipelines, and CI that holds no cluster credentials |
| 25 | [Service Mesh in Depth](25-service-mesh.md) | Ch. 5 §5.7 (the decision) | Sidecar vs ambient and the per-pod memory arithmetic, rolling out mTLS without an outage, the two defaults that cause outages, revision-based upgrades, and reading proxy response flags |
| 26 | [Inference at Scale](26-inference-at-scale.md) | Ch. 17 §17.7 (serving) | Why replicas are the wrong first move, KV-cache capacity math, autoscaling on queue depth not GPU utilisation, cold start, and prefix-aware routing |

### Appendices
| # | Appendix |
|---|---|
| A | [Reference Architectures and Sizing Tables](A-reference-architectures.md) |
| B | [Runbooks](B-runbooks.md) |
| C | [Production Readiness Checklist](C-production-readiness-checklist.md) |
| D | [Glossary and Numbers to Memorise](D-glossary-and-numbers.md) |

---

## How to use this book

**Read it in order the first time.** The chapters build: you cannot reason about scaling
(Ch. 07–08) without the request path (Ch. 01), and you cannot reason about availability (Ch. 13)
without etcd and failure domains (Ch. 03, 01).

**Then use it as a reference.** Each chapter ends with a checklist. Those checklists, taken
together, are a production-readiness review — Appendix C collects them.

**Learn by building, not by reading.** For each chapter, the fastest way to make it stick:

| Chapter | Hands-on exercise that teaches it |
|---|---|
| 01 | Trace one `kubectl apply` through the audit log end to end |
| 02 | Build a cluster, destroy it, rebuild it from automation — unattended |
| 03 | Fill etcd until NOSPACE fires, then recover it. Then restore from a snapshot |
| 04 | Kill the leader control-plane node and time what breaks and what does not |
| 05 | Apply a default-deny NetworkPolicy and forget DNS — see the failure, then fix it |
| 06 | Do a canary rollout and an automated rollback on a bad `/healthz` |
| 07 | Load-test an HPA; then set a wrong memory limit and watch the OOMKill |
| 08 | Make the autoscaler add a node; then block it with a pod that cannot fit |
| 09 | Break out of a container with a privileged pod, then stop yourself with policy |
| 10 | Run a CIS benchmark scan, fix the top five findings |
| 11 | Wire OIDC login and a workload identity, with zero long-lived secrets |
| 12 | Write one SLO, one burn-rate alert, and delete every alert nobody acts on |
| 13 | Run a game day: kill a zone's worth of nodes during load |
| 14 | Upgrade a cluster one minor version with GitOps, with a rollback criterion written first |
| 15 | Write the 40-line Python operator, then run reconcile twice and prove nothing changed |
| 16 | Allocate a GPU, then compare `GPU_UTIL` against `GR_ENGINE_ACTIVE` on a real workload |
| 17 | Deploy a model, shift its input distribution, and watch your drift alert fire |
| 18 | Break something deliberately, then debug it **without** looking at the chapter that caused it |
| 19 | Delete a PVC with `reclaimPolicy: Delete`, then try to get the data back. Then set `Retain` |
| 20 | Put an HPA and `replicas` in Git together with `selfHeal` on — watch them fight, then fix it |
| 21 | Fill a `/24` subnet with pods until IPAM fails, then fix it with prefix delegation |
| 22 | Trace one pod's packet to S3 — through NAT, then via a gateway endpoint. Compare the bill |
| 23 | Put a secret in an agent sandbox and ask it to exfiltrate — confirm your egress policy wins |
| 24 | Open a PR and get a working URL for it within 10 minutes, destroyed automatically on close |
| 25 | Flip one namespace to STRICT mTLS and find everything it breaks — probes first |
| 26 | Compute the KV cache for your model at 4k and 32k context, then verify against real usage |

**Nothing in this book should be taken on faith.** Every number here is one you can measure on
your own cluster, and should.

## Conventions used throughout

- **Pattern** — the recommended shape, stated as a rule.
- **Mechanism** — what Kubernetes actually does underneath, so you can debug it.
- **Failure mode** — what breaks in production if you ignore the pattern.
- **Numbers** — defaults, limits and thresholds worth memorising.
- **Anti-pattern** — the common mistake, named explicitly.

Version baseline: **Kubernetes 1.31–1.34**, **etcd 3.5/3.6**. Feature-gate maturity is noted
inline where it matters; always confirm against the release notes for the exact minor version
you run.
