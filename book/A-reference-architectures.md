# Appendix A — Reference Architectures and Sizing

Three worked reference architectures, plus the sizing tables you will reach for repeatedly.
Treat every number here as a **starting point to be verified by measurement on your own
hardware**, not as a guarantee.

---

## A.1 Reference architecture 1 — Small (one team, ≤50 nodes)

**Target: 99.9% · single region · multi-AZ · soft tenancy**

```mermaid
flowchart TB
    LB["Cloud LB / kube-vip VIP"]
    subgraph CP["Control plane — 3 nodes, 1 per AZ"]
        A["apiserver × 3 (active/active)"]
        E[("etcd × 3, stacked, local NVMe")]
    end
    subgraph W["Workers — 6–50 nodes across 3 AZs"]
        P1["general pool"]
        P2["system pool (tainted)"]
    end
    LB --> A
    A --- E
    A --> W
```

| Component | Spec |
|---|---|
| Control plane | 3 × (4 vCPU, 16 GB, 100 GB NVMe for etcd) |
| etcd | Stacked; quota 8 GiB |
| Workers | 6+ × (16 vCPU, 64 GB), ≥2 per AZ |
| CNI | Cilium or Calico |
| Ingress | Gateway API (Envoy/NGINX), 3 replicas, one per AZ |
| Storage | Cloud CSI or local-path + a real CSI for stateful |
| Observability | Prometheus (15 d) + Grafana + Loki; no central tier yet |
| Identity | OIDC to the corporate IdP |
| GitOps | ArgoCD/Flux, single repo |
| Tenancy | Namespace per team + quota + NetworkPolicy |

**What this does not give you:** survival of a cluster-level failure, independent upgrade
blast-radius control, or hard tenancy. That is fine at this size — **but build the GitOps and
automation as if there will be ten clusters**, because there will be.

---

## A.2 Reference architecture 2 — Medium (multi-team, 50–300 nodes)

**Target: 99.95% · single region · multi-AZ · soft tenancy + dedicated pools**

```mermaid
flowchart TB
    subgraph HUB["Management cluster (no tenant workloads)"]
        ARGO["ArgoCD — fleet"]
        THANOS["Thanos/Mimir — long-term metrics"]
        VAULT["Vault"]
        IDP["OIDC provider"]
    end
    subgraph PROD["prod cluster — 3 CP, 100–300 workers"]
        GW["Gateway API"] --> NS["Namespaces per tenant"]
        POOLS["pools: system · general · memory · gpu · spot · sandbox"]
    end
    subgraph STG["staging cluster (prod-identical topology)"]
    end
    HUB -.->|"GitOps pull"| PROD & STG
```

| Component | Spec / change from Small |
|---|---|
| Control plane | 3 × (8 vCPU, 32 GB, NVMe). Consider external etcd near the top of the range |
| etcd | Events split to a second etcd cluster |
| Workers | Multiple tainted pools; cluster autoscaler or just-in-time provisioning |
| Policy | PSA `restricted` + ValidatingAdmissionPolicy + Kyverno |
| Tenancy | Tenant CRD + operator; AdminNetworkPolicy baseline |
| Observability | Local Prometheus + remote-write to central; NodeLocal DNSCache |
| Secrets | External Secrets / CSI from Vault; federated cloud identity |
| DR | etcd snapshots hourly + Velero daily, offsite |
| Progressive delivery | Argo Rollouts / Flagger with automated analysis |

---

## A.3 Reference architecture 3 — Large (cell-based, 99.99%)

**Target: 99.99% · multi-region · cells · mixed tenancy**

```mermaid
flowchart TB
    GTM["Global traffic manager<br/>health-based failover + geo routing"]
    subgraph RA["Region A"]
        CA1["cell-a-01<br/>~200 nodes"]
        CA2["cell-a-02<br/>~200 nodes"]
    end
    subgraph RB["Region B"]
        CB1["cell-b-01"]
        CB2["cell-b-02"]
    end
    subgraph MGMT["Management plane (itself HA, multi-region)"]
        FLEET["Cluster API / fleet controllers"]
        OBS["Global observability"]
        SEC["Vault · IdP · registry · policy source"]
    end
    GTM --> CA1 & CA2 & CB1 & CB2
    MGMT -.->|"GitOps pull per cell"| CA1 & CA2 & CB1 & CB2
```

| Property | Choice |
|---|---|
| Cell size | 100–300 nodes; capped at a **tested** limit |
| Cell count | N+2 so losing one cell (or one region) stays within capacity |
| Control plane | 3–5 apiservers, **external etcd** (3 or 5 members), dedicated NVMe |
| Rollout | Staging → canary cell → 5% → 25% → 100%, with bake time and auto-abort |
| Data | Regional primaries; cross-region replication chosen per RTO/RPO tier |
| Tenancy | Shared cells for most; dedicated nodes or virtual clusters on request; separate cells for regulated workloads |
| Identity | Federated workload identity; zero static cloud credentials |
| Runtime | gVisor/Kata sandbox pool for untrusted code |
| Capacity | Headroom includes the `Z/(Z−1)` zone-failure multiplier |

---

## A.3b Reference architecture 4 — GPU / ML platform

**Target: shared accelerators across many teams, high utilisation, strict isolation between
training and serving**

```mermaid
flowchart TB
    subgraph CTRL["Control plane — standard (Ch. 04)"]
        CP["3 × apiserver + etcd"]
    end
    subgraph SERVE["Serving pool — on-demand, latency SLO"]
        S1["MIG-partitioned GPUs<br/>inference · scale-to-zero for internal"]
    end
    subgraph TRAIN["Training pool — spot + on-demand floor"]
        T1["Whole-node 8× GPU<br/>NVLink · RDMA · gang-scheduled"]
    end
    subgraph DEV["Research pool"]
        D1["Time-sliced GPUs<br/>notebooks · idle culling"]
    end
    KUEUE["Kueue<br/>quota · borrowing · reclaim"]
    GOP["GPU Operator<br/>drivers · plugin · DCGM · MIG manager"]
    OBJ[("Object storage<br/>datasets · checkpoints · model artefacts")]
    REG["Model registry (OCI)<br/>signed + attested"]
    KUEUE --> TRAIN
    GOP --> SERVE & TRAIN & DEV
    TRAIN --> OBJ --> REG --> SERVE
```

| Component | Choice |
|---|---|
| Driver management | **GPU Operator only** — never hand-installed (Ch. 16 §16.2) |
| Training nodes | 8× GPU, NVLink/NVSwitch, RDMA NIC, local NVMe scratch, 4–8 CPU + 64–128 GB RAM **per GPU** |
| Serving nodes | MIG-partitioned, on-demand, standardised on 1–2 profiles per pool |
| Research nodes | Time-sliced (`replicas: 4`), aggressive idle culling |
| Queueing | Kueue: per-team `ClusterQueue` in one cohort, with `borrowingLimit` and `reclaimWithinCohort` |
| Interconnect | InfiniBand/RoCE + GPUDirect; Multus + SR-IOV for the secondary NIC |
| Isolation | Separate pools minimum; separate clusters if budgets and teams are separate |
| Artefacts | Object storage; models as signed OCI artefacts, **never baked into images** |

**Capacity rule:** size the **serving** pool for peak with headroom (Ch. 13); size the
**training** pool for *throughput*, and let jobs queue. Trying to size training so nobody ever
waits guarantees 15–30% utilisation.

---

## A.4 Sizing quick reference

### Control plane

| Cluster size | apiserver (each) | etcd (each) | Count |
|---|---|---|---|
| ≤ 50 nodes | 2–4 vCPU / 8–16 GB | 2–4 vCPU / 8–16 GB | 3 |
| 50–250 | 4–8 vCPU / 16–32 GB | 4–8 vCPU / 16–32 GB | 3 |
| 250–1000 | 8–16 vCPU / 32–64 GB | 8 vCPU / 32 GB NVMe | 3 (external etcd) |
| 1000–5000 | 16–32 vCPU / 64–128 GB | 16 vCPU / 64 GB NVMe | 5 + 5 |

### Worker node shape

| Factor | Guidance |
|---|---|
| Default shape | 16–32 vCPU, 64–128 GB |
| Max pods/node | 110 (default). Raise only with IP and PLEG capacity verified |
| Node loss impact | Size so one node holds < 10% of any service's replicas |
| DaemonSet overhead | Measure it; on small nodes it can exceed 10% of capacity |
| Reserved | `systemReserved` + `kubeReserved` ≈ 1 vCPU + 2 GB each, more on large nodes |

### Network CIDRs

| Target nodes | clusterCIDR | nodeCIDRMaskSize | Pods/node | serviceCIDR |
|---|---|---|---|---|
| ≤ 250 | /16 | /24 | 254 | /16 |
| ≤ 1000 | /14 | /24 | 254 | /16 |
| ≤ 4000 | /12 | /24 | 254 | /16 |
| Dense (≤510/node) | /14 | /23 | 510 | /16 |

### etcd

| Parameter | Value |
|---|---|
| Members | 3 (or 5), odd, one per failure domain |
| Disk | Dedicated local NVMe; fsync p99 **< 10 ms** |
| `--quota-backend-bytes` | 8 GiB |
| Alert thresholds | 60% warn, 80% critical |
| Memory | ≈ 3× db size |
| Heartbeat / election | 100 ms / 1000 ms (same DC) |
| Compaction | apiserver `--etcd-compaction-interval` 5 m |
| Snapshot cadence | Hourly minimum, offsite, encrypted, with PKI |

### GPU

| Parameter | Value |
|---|---|
| Request shape | Integers only; `requests` must equal `limits` |
| CPU / RAM per GPU (training) | 4–8 cores / 64–128 GB — then measure |
| `/dev/shm` per training pod | 16–64 GB memory-backed `emptyDir` (default 64 **MiB** breaks NCCL) |
| MIG instances per GPU | Up to 7 (A100/H100 class) |
| Time-slicing | Dev and notebooks only — **no memory or fault isolation** |
| Checkpoint interval | Every 10–30 min of training time |
| Notebook idle cull | 2 h with no kernel activity |
| LLM weight memory | ≈ `params × 2 bytes` at fp16, **plus** KV cache (grows with batch × context) |
| Target fleet utilisation | > 60% `GR_ENGINE_ACTIVE`; unmanaged fleets sit at 15–30% |

### Platform components

| Component | Scaling rule |
|---|---|
| CoreDNS | ~1 replica per 256 cores or 8 nodes; min 2; anti-affinity + PDB; **NodeLocal DNSCache everywhere** |
| Ingress/Gateway proxies | ≥3, one per AZ; HPA on RPS/connections |
| Prometheus | Budget a few KB RAM per active series; set a series budget and alert at 80% |
| metrics-server | 2 replicas; vertical scaling with pod count |
| Log agents | Per-node resource caps; drop at the edge |

### Capacity headroom

```
Required = peak × (1 + growth) × N/(N−1) × Z/(Z−1) ÷ target_utilisation
```

| Scenario | Multiplier |
|---|---|
| Survive one node loss (20 nodes) | ×1.05 |
| Survive one zone loss (3 zones) | **×1.50** |
| Target 70% utilisation | ÷0.70 |
| Growth buffer, 6 months | ×1.20 |

---

## A.5 Decision quick reference

| Question | Answer |
|---|---|
| How many clusters? | <50 nodes: 1 per env. >300 nodes or ≥99.99%: cells (Ch. 01 §1.5) |
| Stacked or external etcd? | Stacked until etcd and apiserver contend; then external (Ch. 03 §3.12) |
| Which CNI? | Cilium or Calico. **Never bare Flannel in production** (Ch. 05 §5.2) |
| Ingress or Gateway API? | **Gateway API** for anything new (Ch. 05 §5.4) |
| kube-proxy mode? | eBPF/IPVS/nftables beyond ~1k Services (Ch. 05 §5.3) |
| Service mesh? | Only for mTLS across teams or uniform L7 policy (Ch. 05 §5.7) |
| CPU limits? | No, on latency-sensitive services. Yes, for untrusted tenants (Ch. 07 §7.2) |
| Memory limits? | Yes, equal to requests (Ch. 07 §7.3) |
| HPA metric? | The saturation driver: queue depth or RPS. CPU is the fallback (Ch. 07 §7.6) |
| Node autoscaler? | Yes — plus balloon pods for spike absorption (Ch. 07 §7.9, Ch. 08) |
| Tenancy model? | Follow the decision tree in Ch. 09 §9.10 |
| Policy engine? | VAP (CEL) first; Kyverno/Gatekeeper for mutation and generation (Ch. 10 §10.3) |
| Encryption at rest? | **Always.** KMS v2 preferred (Ch. 10 §10.6) |
| Human auth? | OIDC, group-based. **Never client certs** (Ch. 11 §11.1) |
| Secrets? | Dynamic credentials > CSI mount > ESO > SOPS/Sealed > never plaintext (Ch. 11 §11.5) |
| Log store? | Loki (cheap) or ClickHouse (analytics at scale) (Ch. 12 §12.5) |
| Multi-region? | Only if you genuinely need >99.95% (Ch. 13 §13.8) |
| Build an operator? | Only if nothing maintained exists and there is state to reconcile (Ch. 15 §15.1) |
| Operator language? | kopf/Python to learn and for low-stakes glue; **Go + controller-runtime** for anything you are on call for |
| GPU sharing? | Exclusive for training · **MIG** for multi-tenant inference · time-slicing for dev only (Ch. 16 §16.4) |
| GPU queueing? | **Kueue** — mandatory for multi-GPU jobs, or you get partial-allocation deadlock |
| Training and serving together? | **No.** Separate pools at minimum (Ch. 17 §17.3) |
| Model artefacts? | Signed OCI artefacts in a registry, loaded at startup — never baked into images |
