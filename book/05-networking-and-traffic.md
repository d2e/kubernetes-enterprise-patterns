# Chapter 05 — Networking, Ingress and Traffic

> **Objective:** understand the four distinct networks inside a cluster, pick a CNI on evidence,
> get traffic in safely, and keep DNS — the most common cause of "the cluster is down" — healthy.

---

## 5.1 The four networks

```mermaid
flowchart TB
    subgraph EXT["1. NODE NETWORK — real, routable, your datacentre's"]
        N1["node 10.97.0.10"] --- N2["node 10.97.0.11"]
    end
    subgraph POD["2. POD NETWORK — flat, every pod gets a unique IP (e.g. 10.244.0.0/16)"]
        P1["pod 10.244.1.7"] --- P2["pod 10.244.2.3"]
    end
    subgraph SVC["3. SERVICE NETWORK — VIRTUAL. These IPs exist nowhere (10.96.0.0/16)"]
        S1["svc 10.96.14.2 → DNAT by kube-proxy/eBPF"]
    end
    subgraph EXTIP["4. EXTERNAL — LoadBalancer VIPs, Ingress/Gateway addresses"]
        L1["10.97.0.210 (MetalLB VIP)"]
    end
    EXTIP --> SVC --> POD
    POD -.->|"encap or routed"| EXT
```

**The Kubernetes network model's three rules** (every CNI must satisfy them):

1. Every pod gets its own IP address.
2. Pods can reach all other pods **without NAT**.
3. Agents on a node (kubelet, system daemons) can reach all pods on that node.

> **Debugging consequence:** a Service IP never appears on any interface, never responds to
> ping, and cannot be captured on the wire. If someone asks "why can't I ping my Service?",
> that is the answer. `tcpdump` on the pod network; trace the DNAT with
> `iptables -t nat -L KUBE-SERVICES -n` or `cilium service list`.

### CIDR sizing — decide once, live with it forever

```
clusterCIDR   10.244.0.0/16   → 65,536 pod IPs
nodeCIDRMaskSize /24          → 254 usable pod IPs per node
                              → 10.244.0.0/16 ÷ /24 = 256 NODES MAXIMUM
```

Changing the pod CIDR after the fact means rebuilding the cluster. Size for 3–5 years:

| Target nodes | clusterCIDR | nodeCIDRMaskSize | Pods/node |
|---|---|---|---|
| ≤ 250 | /16 | /24 | 254 |
| ≤ 1000 | /14 | /24 | 254 |
| ≤ 4000 | /12 | /24 | 254 |
| Dense nodes (≤ 500 pods) | /14 | /23 | 510 |

Service CIDR likewise: `/16` gives 65k Services, plenty; `/20` (4094) is tight for a large
multi-tenant cluster. Both must be non-overlapping with every network you will ever peer with —
including your office VPN and your partner's VPC. Pick from RFC1918 space nobody else in the
organisation has claimed, and **write it in the ADR**.

---

## 5.2 Choosing a CNI

| CNI | Dataplane | NetworkPolicy | Best for | Trade-off |
|---|---|---|---|---|
| **Flannel** | VXLAN / host-gw | **None** | Labs, learning | No policy = no isolation. Not enterprise-viable alone |
| **Calico** | iptables / eBPF, BGP or VXLAN | Yes + extended CRDs | Bare metal, BGP shops, mature policy | eBPF mode is newer; BGP needs network-team buy-in |
| **Cilium** | **eBPF** | Yes + **L7** (HTTP/gRPC/Kafka) | Scale, observability, mesh ambitions | Kernel version requirements; steeper learning curve |
| Cloud CNI (VPC-native) | Native routing | Via security groups / policy addon | Managed clusters | IP exhaustion in the VPC; per-node ENI limits |

> **Recommended progression:** start on Flannel to understand what an overlay actually does
> (VXLAN encapsulation, per-node subnets, MTU), then move to **Calico or Cilium the moment
> isolation matters** — which in an enterprise is immediately. Never run bare Flannel in
> production: with no NetworkPolicy support, every pod can reach every other pod, forever.

### The MTU trap

VXLAN adds 50 bytes of overhead. On a 1500-byte physical MTU, the pod MTU must be **1450**. Get
this wrong and you get the worst class of bug: small requests work, large responses hang. TLS
handshakes succeed, then the first big payload stalls forever.

```bash
# Verify from inside a pod — this must succeed with DF set:
kubectl exec -it netshoot -- ping -M do -s 1422 <other-pod-ip>   # 1422 + 28 = 1450
```

If your fabric supports jumbo frames (9000), set the pod MTU to 8950 and enjoy a real throughput
win — but only if **every** path supports it, including any cloud interconnect.

---

## 5.3 Services and the data path

```mermaid
flowchart LR
    SVC["Service<br/>(selector)"] --> ES["EndpointSlice<br/>(≤100 endpoints each)"]
    ES --> KP["kube-proxy / eBPF agent<br/>watches EndpointSlices"]
    KP --> DP["Node dataplane:<br/>iptables · IPVS · nftables · eBPF map"]
    CLIENT["Pod makes connection to ClusterIP"] --> DP
    DP -->|"DNAT to a chosen endpoint"| BACKEND["Backend pod IP:port"]
```

### kube-proxy modes

| Mode | Rule lookup | Scaling behaviour | Status |
|---|---|---|---|
| `iptables` | Sequential chain traversal | Rule count grows with Services × endpoints; update time grows superlinearly | Long-time default |
| `ipvs` | **Hash table, O(1)** | Handles 10k+ Services well; more scheduling algorithms | Mature |
| `nftables` | Set/map based | Much faster rule updates than iptables | Beta 1.31, GA 1.33 |
| **eBPF** (Cilium/Calico) | eBPF hash map | Best; also removes kube-proxy entirely | Production-proven |

**Pattern:** below ~1,000 Services, iptables is fine and boring. Above that, move to IPVS,
nftables, or an eBPF dataplane — the symptom you are avoiding is *slow endpoint propagation*,
where kube-proxy takes tens of seconds to program a rolling update's new endpoints and users see
connection errors long after the rollout "completed".

```promql
# The metric that tells you kube-proxy is struggling:
histogram_quantile(0.99, rate(kubeproxy_sync_proxy_rules_duration_seconds_bucket[5m]))
# and the staleness:
kubeproxy_sync_proxy_rules_last_timestamp_seconds
```

### What actually happens to one packet

```mermaid
sequenceDiagram
    participant A as Pod A (node-1, 10.244.1.7)
    participant DNS as CoreDNS / NodeLocal cache
    participant DP1 as node-1 dataplane
    participant NET as Node network
    participant DP2 as node-2 dataplane
    participant B as Pod B (node-2, 10.244.2.3)
    A->>DNS: checkout.team-payments.svc.cluster.local?
    DNS-->>A: 10.96.14.2  (the Service VIP — exists on NO interface)
    A->>DP1: SYN → 10.96.14.2:8080
    Note over DP1: DNAT: pick an endpoint from the<br/>EndpointSlice → rewrite dst to 10.244.2.3:8080<br/>record it in conntrack
    DP1->>NET: encapsulate (VXLAN) or route natively
    NET->>DP2: deliver to node-2
    DP2->>B: packet arrives at the real pod IP
    B-->>DP2: SYN-ACK from 10.244.2.3
    DP2-->>DP1: return path
    Note over DP1: conntrack reverses the DNAT<br/>so Pod A sees a reply from 10.96.14.2
    DP1-->>A: SYN-ACK from 10.96.14.2 ✓
```

Three debugging consequences fall straight out of this picture:

| Observation | Why |
|---|---|
| You cannot `ping` or `tcpdump` a Service IP | It is only ever a DNAT rule; no interface owns it |
| An empty EndpointSlice means instant connection failure | There is nothing for the DNAT rule to pick |
| Connections reset at high volume | **conntrack table full** — raise `nf_conntrack_max` (Ch. 02 §2.2) |

### Traffic policies

```yaml
spec:
  externalTrafficPolicy: Local    # preserve client source IP; no extra hop
  internalTrafficPolicy: Local    # in-cluster traffic prefers same-node endpoints
  trafficDistribution: PreferClose # topology-aware: prefer same-zone endpoints (GA 1.33)
```

| Setting | Gains | Costs |
|---|---|---|
| `externalTrafficPolicy: Local` | Real client IP; one less network hop | **Imbalance** — nodes without a pod drop traffic; the LB must health-check correctly |
| `internalTrafficPolicy: Local` | Lower latency, node-local | Traffic blackholes if no local endpoint |
| `trafficDistribution: PreferClose` | **Removes cross-AZ data transfer cost and latency** | Can overload a zone if replicas are skewed — pair with topology spread (Ch. 07) |

`PreferClose` is one of the highest-value, lowest-effort settings in a multi-AZ cluster:
cross-zone traffic is both slower and, in cloud, directly billed.

### Headless Services and StatefulSets

`clusterIP: None` returns the pod IPs directly from DNS — no VIP, no DNAT. This is what
StatefulSets use to give each pod a stable DNS name
(`web-0.web.prod.svc.cluster.local`). Databases and quorum systems need this: they must address
*specific* peers, not a load-balanced abstraction.

---

## 5.4 Getting traffic in

```mermaid
flowchart TB
    DNS["DNS: app.corp.com → 10.97.0.210"]
    LB["LoadBalancer Service<br/>(cloud LB · MetalLB on bare metal)"]
    GW["Gateway / Ingress controller pods<br/>(Envoy, NGINX)"]
    RT["HTTPRoute / Ingress rules<br/>host + path matching"]
    SVC["ClusterIP Service"]
    POD["Pods"]
    DNS --> LB --> GW --> RT --> SVC --> POD
```

### MetalLB on bare metal — know which mode you are in

| Mode | How it works | Reality |
|---|---|---|
| **L2 (ARP/NDP)** | One elected node answers ARP for the VIP | **Not load balancing** — it is failover. All traffic hits one node; that node's bandwidth is your ceiling. Failover takes seconds |
| **BGP** | Nodes peer with the ToR; ECMP spreads traffic | Real load balancing and fast failover, but requires network-team cooperation and matching ECMP hashing |

> **Best practice:** L2 mode is the right choice for a lab or a low-traffic internal service.
> For production bare metal, plan for **BGP mode** from the start, and record the L2 single-node
> bottleneck in your ADR if you stay on L2 — so nobody is surprised the day one node saturates
> and "the load balancer" turns out never to have balanced anything.

### Ingress vs Gateway API

Gateway API is the successor. Its decisive advantage is **role separation**, which is what makes
it an enterprise pattern rather than a nicer API:

```mermaid
flowchart LR
    subgraph INFRA["Infrastructure team"]
        GC["GatewayClass<br/>(which controller)"]
    end
    subgraph PLAT["Platform team"]
        G["Gateway<br/>listeners · TLS certs · allowed namespaces"]
    end
    subgraph APP["Application teams"]
        R1["HTTPRoute (team A ns)"]
        R2["HTTPRoute (team B ns)"]
    end
    GC --> G --> R1 & R2
```

| | Ingress | Gateway API |
|---|---|---|
| Expressiveness | Paths/hosts; everything else via annotations | Typed: header match, weights, mirroring, timeouts, retries |
| Portability | Annotations are controller-specific | Portable spec |
| Multi-tenancy | One object, shared | **Gateway owns TLS/listeners; teams own Routes in their namespaces** |
| Protocols | HTTP(S) | HTTP, gRPC, TCP, UDP, TLS |
| Cross-namespace safety | Ad hoc | **ReferenceGrant** — explicit opt-in |

```yaml
# Platform team owns this
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata: { name: prod-gw, namespace: gateway-system }
spec:
  gatewayClassName: envoy
  listeners:
  - name: https
    protocol: HTTPS
    port: 443
    hostname: "*.apps.corp.com"
    tls:
      mode: Terminate
      certificateRefs: [{ name: wildcard-apps-corp-com }]
    allowedRoutes:
      namespaces:
        from: Selector
        selector: { matchLabels: { gateway-access: "true" } }   # explicit opt-in
---
# Application team owns this, in their own namespace
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: checkout, namespace: team-payments }
spec:
  parentRefs: [{ name: prod-gw, namespace: gateway-system }]
  hostnames: ["checkout.apps.corp.com"]
  rules:
  - matches: [{ path: { type: PathPrefix, value: /api } }]
    timeouts: { request: 30s }
    backendRefs:
    - { name: checkout-v2, port: 8080, weight: 90 }
    - { name: checkout-v3, port: 8080, weight: 10 }   # canary (Ch. 06)
```

> **Best practice for new clusters: start on Gateway API, not Ingress.** Ingress is in
> maintenance mode; every non-trivial behaviour (timeouts, retries, traffic splitting, long-lived
> SSE/WebSocket streams, header manipulation) lives in controller-specific annotations that do
> not survive a controller change. Gateway API expresses these as typed, portable objects —
> and its policy attachment model (e.g. a backend traffic policy for streaming workloads) is
> exactly the class of thing annotations handled badly.

### TLS: cert-manager as the universal pattern

```yaml
apiVersion: cert-manager.io/v1
kind: Certificate
metadata: { name: wildcard-apps, namespace: gateway-system }
spec:
  secretName: wildcard-apps-corp-com
  issuerRef: { name: corp-ca-issuer, kind: ClusterIssuer }
  commonName: "*.apps.corp.com"
  dnsNames: ["*.apps.corp.com", "apps.corp.com"]
  duration: 2160h        # 90d
  renewBefore: 720h      # 30d — renew early, alert if it fails
  privateKey: { rotationPolicy: Always }
```

**Monitor renewals.** `certmanager_certificate_expiration_timestamp_seconds` with an alert at 14
days left catches a stuck ACME challenge or a broken internal CA before the outage. Expired TLS
is one of the most common self-inflicted production outages in any stack.

---

## 5.5 East-west security: NetworkPolicy

**Default-deny is the only defensible posture.** Without a policy, every pod can reach every
other pod in the cluster — including the metadata service, the database, and `kube-system`.

```yaml
# Step 1: deny everything in the namespace (ingress AND egress)
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: default-deny-all, namespace: team-payments }
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
---
# Step 2: DNS must be explicitly allowed or everything breaks confusingly
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: allow-dns, namespace: team-payments }
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
  - to:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
      podSelector: { matchLabels: { k8s-app: kube-dns } }
    ports: [{ protocol: UDP, port: 53 }, { protocol: TCP, port: 53 }]
---
# Step 3: allow exactly the flows the app needs
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: checkout-ingress, namespace: team-payments }
spec:
  podSelector: { matchLabels: { app: checkout } }
  policyTypes: [Ingress]
  ingress:
  - from:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: gateway-system } }
      podSelector: { matchLabels: { app.kubernetes.io/name: envoy } }
    ports: [{ protocol: TCP, port: 8080 }]
```

**The #1 NetworkPolicy mistake:** applying default-deny egress and forgetting DNS. Symptom:
everything times out after exactly 5 seconds with resolution errors, and it looks like a DNS
outage rather than a policy problem. Always ship the `allow-dns` policy in the same commit.

**AdminNetworkPolicy (ANP)** gives cluster administrators policies that tenants *cannot*
override, with explicit `Allow`/`Deny`/`Pass` actions evaluated before namespace-scoped
NetworkPolicies. This is how you enforce "nothing may egress to 169.254.169.254" or "no
namespace may talk to `kube-system` except through these ports" across every tenant at once —
see Ch. 09.

---

## 5.6 DNS: the most common cause of cluster-wide pain

### The `ndots:5` problem

Default pod `/etc/resolv.conf`:
```
search myns.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

Any name with fewer than 5 dots is first tried against **every** search domain. Looking up
`api.github.com` (2 dots) produces:

```
api.github.com.myns.svc.cluster.local      → NXDOMAIN
api.github.com.svc.cluster.local           → NXDOMAIN
api.github.com.cluster.local               → NXDOMAIN
api.github.com                             → answer   ← 4th attempt
```

…and with IPv4+IPv6 that is **8 queries for one external name**. At scale this is the single
largest source of CoreDNS load.

**Fixes, in order of preference:**

1. **Use fully-qualified names with a trailing dot** for external dependencies:
   `api.github.com.` — one query, no search expansion.
2. **Lower ndots per pod** when the workload mostly talks externally:
   ```yaml
   spec:
     dnsConfig:
       options: [{ name: ndots, value: "2" }]
   ```
3. **NodeLocal DNSCache** — a DaemonSet caching resolver on every node. Pods query
   `169.254.20.10` locally; cache hits never leave the node, and the upstream hop to CoreDNS
   uses TCP (avoiding the classic UDP conntrack race that produces random 5-second DNS timeouts).
   **Deploy this on every production cluster.** It is the highest-leverage DNS change available.

### Scaling CoreDNS

```yaml
# cluster-proportional autoscaler sizing
{"coresPerReplica": 256, "nodesPerReplica": 8, "min": 2, "preventSinglePointFailure": true}
```

Plus: always set pod anti-affinity so CoreDNS replicas never share a node, give them a PDB, and
tune the cache:

```
. {
    cache 30 {
        success  9984 30
        denial   9984 5     # cache NXDOMAIN briefly — ndots makes these very frequent
    }
    prometheus :9153
    loop
    reload
    loadbalance
}
```

**Alert on:** `coredns_dns_responses_total{rcode="SERVFAIL"}`, request latency p99, and
`coredns_cache_hits_total / coredns_cache_misses_total` ratio falling.

---

## 5.7 Service mesh: when it is worth it

| You want | Without a mesh | With a mesh |
|---|---|---|
| mTLS everywhere | Per-app TLS, cert-manager, app changes | Automatic, transparent |
| Retries/timeouts/circuit breaking | Per-language libraries, inconsistent | Uniform policy |
| L7 traffic splitting | Gateway API at the edge only | Anywhere, including service-to-service |
| Golden signals per service | Instrument every app | Free from the proxy |
| Zero-trust identity | Manual | SPIFFE identities per workload (Ch. 11) |

**Cost:** a sidecar per pod (CPU, memory, ~1 ms added latency per hop), a new control plane to
operate, and a new failure mode in your data path. **Ambient/sidecar-less modes** (Istio ambient,
Cilium service mesh) cut the per-pod cost substantially and are the better starting point today.

**Decision rule:** adopt a mesh when you need **mTLS between services across teams** or
**uniform L7 resilience policy**, and the alternative is modifying dozens of applications.
Adopting one for observability alone is usually not worth the operational weight — an eBPF
agent gives you most of that for far less.

---

## 5.8 Network troubleshooting ladder

Work *up* the stack; most issues are resolved in the first three steps.

```bash
# 1. Does the pod have an IP and is it the one you expect?
kubectl get pod -o wide

# 2. Is DNS resolving? (test both in-cluster and external)
kubectl exec -it netshoot -- nslookup checkout.team-payments.svc.cluster.local
kubectl exec -it netshoot -- nslookup api.github.com.

# 3. Does the Service have endpoints? (empty = selector/readiness problem, NOT a network problem)
kubectl get endpointslices -l kubernetes.io/service-name=checkout

# 4. Pod-to-pod direct, bypassing the Service
kubectl exec -it netshoot -- curl -sv http://10.244.2.3:8080/healthz

# 5. Service VIP
kubectl exec -it netshoot -- curl -sv http://checkout.team-payments:8080/healthz

# 6. Is a NetworkPolicy blocking it?
kubectl get netpol -A
#    Calico: calicoctl get networkpolicy -A -o wide
#    Cilium: cilium monitor --type drop     ← shows the exact dropping policy

# 7. MTU / fragmentation
kubectl exec -it netshoot -- ping -M do -s 1422 10.244.2.3

# 8. Is the dataplane programmed?
kubectl -n kube-system logs ds/kube-proxy | tail -50
#    or: cilium service list ; iptables -t nat -L KUBE-SERVICES -n | grep checkout
```

**The single most common root cause, by a wide margin: the Service has no endpoints**, because
the pod's readiness probe is failing or the selector labels do not match. Check step 3 before
you touch anything else.

---

## 5.9 Chapter checklist

- [ ] Pod/Service CIDRs sized for 3–5 years and recorded in an ADR; no overlap with corporate networks.
- [ ] CNI supports NetworkPolicy (so: not bare Flannel) and the MTU is verified with a DF ping.
- [ ] kube-proxy mode matches Service count (IPVS/nftables/eBPF beyond ~1k Services).
- [ ] `trafficDistribution: PreferClose` enabled on multi-AZ clusters.
- [ ] Gateway API in use, with Gateway owned by the platform team and Routes by tenants.
- [ ] cert-manager issues all TLS; expiry is alerted at 14 days.
- [ ] Default-deny NetworkPolicy per namespace, **with an explicit DNS allow**.
- [ ] NodeLocal DNSCache deployed; CoreDNS autoscaled, anti-affinitised, with a PDB.
- [ ] `ndots` impact understood; external dependencies use FQDNs with trailing dots.
- [ ] Mesh adoption decided on evidence, not fashion.

**Next:** [Chapter 06 — Deployment Patterns](06-deployment-patterns.md)
