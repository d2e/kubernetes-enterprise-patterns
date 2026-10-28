# The Enterprise Kubernetes Pattern Book

Architecture, scaling, isolation, security, identity, observability and **99.99% availability**
patterns for running Kubernetes as an enterprise platform — not as a lab toy.

**→ [Start reading](book/README.md)**

---

Every chapter states the **pattern**, the **mechanism underneath it** (so you can debug it), the
**failure mode it prevents**, the **numbers worth memorising**, and the **anti-pattern** to
avoid. It is written as best practice that transfers to any cluster, on any distribution or
cloud.

| | |
|---|---|
| 26 chapters + 4 appendices | ~91,000 words |
| 118 Mermaid diagrams | all validated against Mermaid's own parser |
| Version baseline | Kubernetes 1.31–1.34, etcd 3.5/3.6 |

## Contents

**Part I — Architecture and Foundations**
[01 Enterprise Architecture](book/01-enterprise-architecture.md) ·
[02 Cluster Setup and Bootstrap](book/02-cluster-setup-and-bootstrap.md) ·
[03 etcd Deep Dive](book/03-etcd-deep-dive.md) ·
[04 Control Plane HA](book/04-control-plane-ha.md)

**Part II — Running Workloads**
[05 Networking and Traffic](book/05-networking-and-traffic.md) ·
[06 Deployment Patterns](book/06-deployment-patterns.md) ·
[07 Container and Pod Scaling](book/07-container-scaling.md) ·
[08 Node and Cluster Scaling](book/08-node-scaling.md)

**Part III — Isolation**
[09 Multi-Tenancy and Isolation](book/09-multi-tenancy-and-isolation.md)

**Part IV — Security and Identity**
[10 Security Hardening](book/10-security-hardening.md) ·
[11 Identity and Access](book/11-identity-and-access.md)

**Part V — Operating the Platform**
[12 Observability](book/12-observability.md) ·
[13 Engineering for 99.99%](book/13-availability-engineering.md) ·
[14 Platform Operations and DR](book/14-platform-operations-and-dr.md)

**Part VI — Extending the Platform**
[15 Building Operators](book/15-building-operators.md) ·
[16 GPU and Accelerated Computing](book/16-gpu-and-accelerators.md) ·
[17 MLOps on Kubernetes](book/17-mlops-on-kubernetes.md)

**Part VII — Debugging**
[18 Debugging Distributed Systems](book/18-debugging-distributed-systems.md)

**Part VIII — Data**
[19 Storage and Stateful Services](book/19-storage-and-stateful-services.md)

**Part IX — Packaging and Delivery**
[20 Packaging and Delivery: Helm, Kustomize and Argo CD](book/20-packaging-and-delivery.md)

**Part X — Running on AWS**
[21 AWS EKS Patterns](book/21-aws-eks-patterns.md) ·
[22 AWS Network Architecture](book/22-aws-network-architecture.md)

**Part XI — AI Agent Workloads**
[23 Isolated Environments for AI Agents at Scale](book/23-ai-agent-isolation.md)

**Part XII — Deep Dives**
[24 CI and Testing](book/24-ci-and-testing.md) ·
[25 Service Mesh in Depth](book/25-service-mesh.md) ·
[26 Inference at Scale](book/26-inference-at-scale.md)

**Appendices**
[A Reference Architectures and Sizing](book/A-reference-architectures.md) ·
[B Runbooks](book/B-runbooks.md) ·
[C Production Readiness Checklist](book/C-production-readiness-checklist.md) ·
[D Glossary and Numbers](book/D-glossary-and-numbers.md)

## Reading it

**On GitHub** — just click through. Mermaid diagrams render natively; all links are relative.

**As a site, with search and navigation** (recommended for reading end to end):

```bash
pip install mkdocs-material
mkdocs serve          # http://127.0.0.1:8000
```

You get a left-hand chapter nav, full-text search, dark mode, and **click-to-zoom on every
diagram**. Mermaid is vendored under `book/assets/`, so it works with no internet access.

**In VS Code** — install `bierner.markdown-mermaid`, open any chapter, press `Ctrl+Shift+V`.

## A note on scope

The four appendices are the parts you will reach for most often in anger: **B** is a set of
runbooks (etcd NOSPACE, quorum loss, wedged admission webhook, PDB deadlock) organised behind a
triage tree, and **C** collects every chapter checklist into a single production-readiness
review.

## License

Released under [CC BY 4.0](LICENSE) — use it, adapt it, teach from it; please keep attribution.
