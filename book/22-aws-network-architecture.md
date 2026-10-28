# Chapter 22 — AWS Network Architecture

> **Objective:** design the network *under* the cluster. Chapter 5 covers networking inside
> Kubernetes and Chapter 21 §21.2 covers pod addressing; this chapter covers VPC design, trust
> zones, inter-VPC connectivity, egress at scale, multi-region and hybrid — the layer where a
> wrong decision is a migration rather than a config change.

---

## 22.1 CIDR strategy — the decision you cannot undo

> **The cardinal rule: no two networks you will ever need to connect may overlap.**

Overlapping CIDRs cannot be peered, cannot share a Transit Gateway, and cannot be routed to from
on-premises. Teams discover this during an acquisition, a partner integration, or the day two
business units must finally talk — and the remedy is re-addressing a live environment.

```
A workable organisational allocation

  10.0.0.0/8        corporate supernet
  ├── 10.0.0.0/12     on-premises datacentres
  ├── 10.16.0.0/12    AWS — production
  │   ├── 10.16.0.0/16    eu-west-1   prod VPC
  │   ├── 10.17.0.0/16    us-east-1   prod VPC
  │   └── 10.18.0.0/16    ap-south-1  prod VPC
  ├── 10.32.0.0/12    AWS — non-production
  └── 10.48.0.0/12    reserved — future regions, acquisitions

  100.64.0.0/10     CGNAT — Kubernetes POD addressing only (Ch. 21 §21.2)
                    deliberately NOT routable to on-prem
```

| Rule | Why |
|---|---|
| **One region = one /16 per environment** | Enough for nodes, load balancers, endpoints and growth; small enough to allocate many |
| **Reserve more than you allocate** | The next region, the next acquisition. Address space is free; renumbering is not |
| **Pods on a secondary CGNAT CIDR** | Pods consume addresses fastest and rarely need to be routable off-VPC (Ch. 21 §21.2) |
| **Use AWS IPAM** at organisation scale | A spreadsheet of CIDRs will drift; IPAM enforces non-overlap at allocation time |
| **Never `10.0.0.0/16` by default** | It is the default everywhere, so it is the CIDR most likely to collide with a partner |

**Subnet sizing arithmetic:** AWS reserves **5 addresses per subnet** (network, VPC router, DNS,
future, broadcast). A `/24` gives 251 usable — which Chapter 21 §21.2 showed is roughly a
five-node EKS cluster. **Use `/20` or larger for node subnets**, and put pods on the secondary
CIDR.

---

## 22.2 Layered trust zones

A trust zone is a subnet tier with a defined routing posture. The **route table is the real
boundary** — security groups filter, but routing decides what is reachable at all.

```mermaid
flowchart TB
    IGW["Internet Gateway"]
    subgraph VPC["VPC"]
        subgraph PUB["PUBLIC tier — route to IGW"]
            ALB["Ingress: ALB/NLB · NAT Gateways"]
        end
        subgraph PRIV["PRIVATE tier — route to NAT, no inbound from internet"]
            NODES["EKS nodes · pods · internal services"]
        end
        subgraph REST["RESTRICTED tier — NO default route at all"]
            DATA["RDS · ElastiCache · sensitive workloads"]
        end
        subgraph EP["ENDPOINT tier"]
            VPCE["Interface VPC endpoints"]
        end
    end
    IGW --> PUB --> PRIV --> REST
    PRIV --> EP
    REST --> EP
    REST -.->|"no route"| IGW
```

| Tier | Route table | Contains | Inbound from internet |
|---|---|---|---|
| **Public** | `0.0.0.0/0 → IGW` | Load balancers, NAT Gateways **only** | Yes, to the LB |
| **Private** | `0.0.0.0/0 → NAT` | Nodes, pods, application services | No |
| **Restricted** | **No default route** | Databases, secrets stores, regulated workloads | No — and no outbound either |
| Endpoint | Local only | Interface endpoints for AWS services | No |

> **The restricted tier's power is the absence of a default route.** A compromised workload there
> cannot exfiltrate to the internet regardless of its security group, because there is no path.
> This is the AWS expression of Chapter 22's egress-first thinking, and it is the strongest
> network control available because it is structural rather than rule-based.

### Where enforcement actually lives

```mermaid
flowchart LR
    NACL["NACL<br/>subnet · stateless · allow+deny"] --> SG["Security Group<br/>ENI · stateful · allow-only"]
    SG --> ANP["AdminNetworkPolicy<br/>cluster-wide, non-overridable (Ch. 9)"]
    ANP --> NP["NetworkPolicy<br/>namespace, tenant-managed (Ch. 5)"]
    NP --> MTLS["mTLS / SPIFFE<br/>workload identity (Ch. 11)"]
```

| Layer | Granularity | Expresses | Blind spot |
|---|---|---|---|
| **NACL** | Subnet, stateless | Coarse allow **and deny** by CIDR | No identity; ephemeral-port rules are easy to get wrong |
| **Security group** | ENI, stateful | Allow-only, and can reference **other SGs** | Cannot deny; nothing below the ENI |
| Security groups for pods | Pod ENI (Ch. 21 §21.2) | Pod-level VPC reachability | Needs VPC CNI |
| **NetworkPolicy / ANP** | Pod, in-cluster | Pod-to-pod, namespace-scoped | Nothing outside the cluster |
| **mTLS** | Workload identity | *Who* is calling, cryptographically | Not a network control |

**Reference security groups, not CIDRs.** `allow from sg-app` survives re-addressing, autoscaling
and new subnets; `allow from 10.16.4.0/24` becomes a lie the first time the subnet changes.

**Use NACLs sparingly** — as a coarse backstop between tiers (for example, "restricted subnets
may never talk to public subnets"), not as your primary control. They are stateless, so every
rule needs a return-traffic counterpart, and that is where outages come from.

---

## 22.3 Connecting VPCs — peering, Transit Gateway, PrivateLink

```mermaid
flowchart TB
    subgraph PEER["VPC Peering — 1:1, NON-TRANSITIVE"]
        A1["VPC A"] <--> B1["VPC B"]
        B1 <--> C1["VPC C"]
        A1 -.->|"CANNOT reach C through B"| C1
    end
    subgraph TGW["Transit Gateway — hub, transitive"]
        T["TGW<br/>+ route tables for segmentation"]
        A2["VPC A"] & B2["VPC B"] & C2["VPC C"] & ONP["on-prem via DX/VPN"] --- T
    end
    subgraph PL["PrivateLink — exposes a SERVICE, not a network"]
        CONS["Consumer VPC<br/>(CIDR may overlap!)"] -->|"one-way, to one endpoint"| SVC["Provider's NLB-backed service"]
    end
```

| | **VPC Peering** | **Transit Gateway** | **PrivateLink** |
|---|---|---|---|
| Model | Network-to-network, 1:1 | Hub-and-spoke, many | **Service exposure** |
| Transitive | **No** — the defining limitation | Yes | n/a |
| CIDR overlap | Forbidden | Forbidden | **Allowed** |
| Exposes | Both VPCs' full address space | Everything the route tables permit | **One service, one direction** |
| Segmentation | Per-peering only | **TGW route tables** — real zoning | Inherent |
| Cost shape | No hourly; data transfer charges | Hourly per attachment **and** per GB | Hourly per endpoint-AZ **and** per GB |
| Scale | ~125 peerings per VPC; N² mesh | Thousands of attachments | Per service |
| Use for | A couple of stable VPC pairs | **The enterprise backbone** | **Cross-account, cross-org, overlapping CIDRs** |

### How to choose

> **Peering and Transit Gateway connect *networks* — they require CIDR coordination and expose
> broad reachability. PrivateLink exposes *one service* in one direction, needs no CIDR
> coordination, and works across overlapping address space.**
>
> If what you actually need is "team A calls team B's API", **PrivateLink is the smaller blast
> radius and the better answer.** Reach for TGW when you genuinely need network-level
> reachability — shared platform services, on-prem routing, or large numbers of VPCs.

**Peering's non-transitivity is the trap.** Three VPCs need three peerings; ten need 45. The mesh
is where teams give up and move to a Transit Gateway — so if you can see more than four VPCs
coming, start with TGW.

**TGW route tables are your trust zones at the backbone layer.** Associate prod attachments with
a prod route table that has no propagation from dev, and prod simply cannot reach dev — enforced
by routing, not by rules someone might edit.

```
TGW route table: prod     ← associations: prod VPCs, on-prem
                            propagations: prod VPCs, on-prem        (no dev routes exist)
TGW route table: dev      ← associations: dev VPCs
                            propagations: dev VPCs, shared-services
TGW route table: shared   ← associations: shared-services VPC
                            propagations: prod + dev               (hub reachable by both)
```

---

## 22.4 Egress and NAT at scale

```mermaid
flowchart LR
    POD["Pods / nodes<br/>(private subnets)"]
    GWE["Gateway endpoint<br/>S3 · DynamoDB<br/>NO hourly, NO per-GB"]
    IFE["Interface endpoints<br/>ECR · STS · Secrets Manager · Logs"]
    NAT["NAT Gateway<br/>per AZ"]
    FW["Egress filter<br/>Network Firewall / proxy<br/>domain allowlist"]
    NET["Internet"]
    POD --> GWE
    POD --> IFE
    POD --> NAT --> FW --> NET
```

### Three rules

**1. One NAT Gateway per AZ.** A single NAT serving all AZs makes that AZ a single point of
failure for *all* egress, and every cross-AZ byte is billed twice (cross-AZ transfer plus NAT
processing). Per-AZ NAT with AZ-local routing is both more available and cheaper.

**2. VPC endpoints before anything else.** NAT Gateway data processing is routinely a top-three
line item on an EKS bill, and most of it is traffic to AWS services that never needed to leave
the VPC:

| Endpoint | Type | Cost | Why it matters |
|---|---|---|---|
| **S3** | Gateway | **No hourly, no per-GB** | Always create it. Free, and ECR image layers live in S3 |
| **DynamoDB** | Gateway | **Free** | Create it if you use DynamoDB |
| `ecr.api` + `ecr.dkr` | Interface | Hourly/AZ + per GB | **With the S3 gateway endpoint, this removes image pulls from NAT entirely** |
| `sts` | Interface | Hourly/AZ + per GB | Every IRSA/Pod Identity credential exchange (Ch. 21 §21.3) |
| `logs`, `secretsmanager`, `kms`, `ssm` | Interface | Hourly/AZ + per GB | High-frequency, low-volume — usually worth it |

> Interface endpoints are not free, so the arithmetic matters: an endpoint costs a small hourly
> charge per AZ plus per-GB, while NAT costs hourly **plus a higher per-GB processing fee**.
> Above a modest traffic volume the endpoint wins; below it, it does not. **The S3 gateway
> endpoint is the exception — it is free, so it should exist in every VPC, always.**

**3. Filter egress, do not just NAT it.** A NAT Gateway is a router, not a control. For
workloads handling sensitive data — and mandatorily for agent sandboxes (Ch. 22 §22.6) — put a
domain-allowlisting layer in the path: AWS Network Firewall, or an explicit proxy. The
restricted-tier pattern (§22.2) is stronger still: no default route at all.

### Centralised vs distributed egress

| | Per-VPC NAT | Centralised inspection VPC |
|---|---|---|
| Cost | NAT per VPC per AZ | Shared NAT + firewall; **cheaper at many VPCs** |
| Control | Per VPC | **One place to enforce and audit policy** |
| Complexity | Low | TGW routing, appliance HA, a shared failure domain |
| Choose when | Few VPCs | Many VPCs, or compliance requires central inspection |

---

## 22.5 Multi-region

Chapter 13 §13.8 covers the *decision*; this is the AWS plumbing.

```mermaid
flowchart TB
    U["Users"]
    R53["Route 53<br/>health checks · failover · latency/geo routing<br/>(DNS — clients cache it)"]
    GA["Global Accelerator<br/>anycast IPs · health-based failover at the edge<br/>(no DNS caching in the path)"]
    subgraph RA["eu-west-1"]
        CA["EKS cells"] --> DBA[("Primary data")]
    end
    subgraph RB["us-east-1"]
        CB["EKS cells"] --> DBB[("Replica / regional primary")]
    end
    U --> R53 --> CA & CB
    U --> GA --> CA & CB
    DBA <-->|"async replication → RPO > 0"| DBB
    RA <-->|"TGW inter-region peering<br/>(control/replication traffic)"| RB
```

| | Route 53 | Global Accelerator |
|---|---|---|
| Mechanism | DNS answers | **Anycast IPs at the AWS edge** |
| Failover speed | Health check interval **plus client DNS caching** — often minutes | **Seconds** — no DNS in the path |
| Static IPs | No | **Yes** — useful for allowlisting clients |
| Cost | Low | Hourly + per GB |
| Use for | Most failover; latency/geo routing | Strict RTO, TCP/UDP, clients that cache DNS badly |

> **DNS TTL is a hidden term in your RTO.** A 300-second TTL means some clients keep using the
> dead region for five minutes after failover — and badly behaved clients cache far longer. If
> your DR tier says RTO < 1 minute (Ch. 14 §14.4), DNS failover alone will not deliver it.

**The architectural rules, restated for AWS:**

1. **One cluster per region. Never stretch a cluster or etcd across regions** (Ch. 3 §3.2) — the
   inter-region RTT becomes your write-latency floor.
2. **Inter-region connectivity is for replication and control traffic**, not for a service mesh
   spanning regions. TGW inter-region peering is the clean path; it is not cheap per GB.
3. **Adding a region adds dependencies.** Chapter 13 §13.2's serial math applies: a second region
   only improves availability if failover is automatic and *tested*. An untested DR region is a
   cost centre with a comfort factor attached.
4. **Data decides the design.** Async replication means RPO > 0 and a conflict story on failback;
   regional data partitioning (users pinned to a home region) is usually the honest answer.

---

## 22.6 Hybrid connectivity

| | **Direct Connect** | **Site-to-Site VPN** |
|---|---|---|
| Path | Dedicated circuit | IPsec over the public internet |
| Bandwidth | 1–100 Gbps, consistent | Limited per tunnel; aggregate with ECMP |
| Latency | Low and **predictable** | Variable |
| Provisioning | Weeks to months | **Minutes** |
| Cost | Port hourly + low per-GB egress | Low hourly + standard egress |
| Resilience | Needs a second circuit, ideally a second location | Two tunnels by default |

**The standard enterprise pattern: Direct Connect for the primary path, VPN as automatic
backup**, both terminating on a Transit Gateway so every VPC inherits on-prem reachability
through TGW route tables rather than per-VPC attachments.

**Two Kubernetes-specific considerations:**

- **Pod IPs and on-prem routing.** With the VPC CNI, pods hold real VPC IPs — so if you propagate
  the pod CIDR over Direct Connect, **on-prem systems can route directly to individual pods**.
  That is occasionally useful and usually an unnecessary expansion of the attack surface. Putting
  pods on a CGNAT secondary CIDR (§22.1) that you deliberately **do not** advertise keeps them
  unreachable from on-prem while nodes and load balancers remain routable.
- **DNS both ways.** Route 53 Resolver **inbound** endpoints let on-prem resolve AWS private
  zones; **outbound** endpoints with forwarding rules let pods resolve on-prem names. Without
  both, you get the half-working DNS that produces Chapter 5 §5.8's most confusing tickets.

---

## 22.7 Network observability and forensics

| Source | Answers | **Limitation** |
|---|---|---|
| **VPC Flow Logs** | Who talked to whom, accepted or rejected, byte counts | **No payload.** Aggregated over 1 or 10 minutes, so short bursts blur |
| **Route 53 Resolver query logs** | What names were resolved, by which ENI | Not what was then contacted |
| Network Firewall / proxy logs | Domains and decisions (Ch. 22 §22.6) | Only traffic that traverses it |
| Traffic Mirroring | Full packet capture | Expensive; needs a target and storage |
| ELB access logs | L7 request detail at the edge | Only through the load balancer |

```
# The flow-log question you will actually ask during an incident:
# "did anything in the restricted tier try to reach the internet?"
fields @timestamp, srcAddr, dstAddr, dstPort, action
| filter action = "REJECT" and srcAddr like /10\.16\.9\./
| stats count(*) by srcAddr, dstAddr, dstPort
| sort by count desc
```

**Enable flow logs with REJECT records at minimum, centralised to a security account**
(Ch. 21 §21.10). Chapter 18 §18.5's rule applies here too: each source lies in a specific way —
flow logs show *that* a connection happened but never *what* was sent, so pair them with proxy
and DNS logs before concluding anything about exfiltration.

---

## 22.8 Failure modes

| Symptom | Cause | Action |
|---|---|---|
| Cannot peer two VPCs | **Overlapping CIDRs** | §22.1 — PrivateLink, or re-address |
| VPC A reaches B, but not C through B | **Peering is non-transitive** | §22.3 — Transit Gateway |
| Egress dies when one AZ fails | Single NAT Gateway for all AZs | §22.4 — one NAT per AZ |
| Enormous NAT data-processing bill | Pulling images and S3 objects through NAT | §22.4 — S3 gateway endpoint (free) + ECR interface endpoints |
| Pods cannot assume IAM roles in a private subnet | No `sts` endpoint and no NAT route | §22.4 |
| Failover takes 5+ minutes | **DNS TTL and client caching** | §22.5 — Global Accelerator, or lower TTLs well in advance |
| On-prem cannot reach a Service | Pod/node CIDR not advertised, or NACL return rules | §22.6 |
| Pods resolve AWS names but not on-prem | Missing Route 53 Resolver outbound rules | §22.6 |
| Intermittent connection resets at scale | Node conntrack table full (Ch. 2 §2.2), or NAT port exhaustion | Raise `nf_conntrack_max`; add NAT capacity per AZ |
| Traffic allowed that policy forbids | Security groups allow-only; a missing deny needs a NACL or routing change | §22.2 |
| Restricted workload reached the internet | It had a default route it should not have | §22.2 — remove the route, do not add a rule |

---

## 22.9 Chapter checklist

- [ ] Organisation-wide CIDR plan with reserved space; **no overlaps anywhere**, enforced by IPAM.
- [ ] Node subnets `/20` or larger; pods on a secondary CGNAT CIDR.
- [ ] Subnet tiers defined: public (LB/NAT only), private, **restricted with no default route**, endpoint.
- [ ] Security groups reference other security groups, not CIDRs.
- [ ] NACLs used only as a coarse inter-tier backstop.
- [ ] Connectivity chosen deliberately: **PrivateLink for service exposure**, TGW for network reachability, peering only for a couple of stable pairs.
- [ ] TGW route tables implement trust-zone segmentation (prod cannot reach dev).
- [ ] **One NAT Gateway per AZ**, with AZ-local routing.
- [ ] **S3 gateway endpoint in every VPC** (free); ECR, STS and high-volume interface endpoints evaluated against NAT cost.
- [ ] Egress filtered by domain allowlist where data sensitivity or Ch. 22 requires it.
- [ ] Multi-region failover mechanism matches the DR tier's RTO — **DNS TTL counted in the budget**.
- [ ] One cluster per region; nothing stretched across regions.
- [ ] Hybrid: Direct Connect primary with VPN backup, terminating on TGW.
- [ ] Pod CIDR deliberately not advertised to on-prem unless genuinely required.
- [ ] Route 53 Resolver inbound **and** outbound endpoints configured.
- [ ] VPC Flow Logs (including REJECT), DNS query logs and firewall logs centralised to a security account.
- [ ] Failover between regions has been **tested**, not just designed.

**Next:** [Chapter 23 — Isolated Environments for AI Agents at Scale](23-ai-agent-isolation.md)
