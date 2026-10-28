# Appendix C — Production Readiness Checklist

Two checklists. The **platform** checklist is run once per cluster, before it carries production
traffic, and re-reviewed quarterly. The **workload** checklist is run per service, at onboarding
and before any significant change.

Score honestly. An item you *intend* to do is not done.

---

## C.1 Platform readiness

### Architecture (Ch. 01)
- [ ] Cluster topology (single / per-tenant / cells) decided and recorded as an ADR.
- [ ] Failure domains mapped; no component has a majority of replicas in one domain.
- [ ] Control plane proven **not** to be in the application serving path (tested).
- [ ] A tested scale ceiling is documented, not an aspirational one.
- [ ] Management/hub cluster exists and runs no tenant workloads.

### Build and bootstrap (Ch. 02)
- [ ] `controlPlaneEndpoint` is a VIP/DNS name, not a node IP.
- [ ] Cluster config is declarative and in Git; no hand-typed flags.
- [ ] Separate CAs for cluster, etcd and front-proxy.
- [ ] Certificate expiry monitored with a 30-day alert.
- [ ] `systemReserved`, `kubeReserved` and eviction thresholds set on every kubelet.
- [ ] sysctl/inotify/conntrack limits raised; swap off; cgroup driver consistent.
- [ ] Nodes built from a versioned image; no in-place configuration drift.
- [ ] Full cluster rebuild from automation performed and timed.

### etcd (Ch. 03)
- [ ] 3 or 5 members, odd, one per failure domain, not stretched across regions.
- [ ] Dedicated local NVMe; **fsync p99 measured < 10 ms**.
- [ ] `--quota-backend-bytes` = 8 GiB; alerts at 60% and 80%.
- [ ] Defrag is a gated, one-member-at-a-time job.
- [ ] Corrupt-check flags enabled.
- [ ] Twelve key metrics scraped; four critical alerts page.
- [ ] Hourly snapshots, verified, encrypted, offsite, **with the PKI**.
- [ ] **Restore drill performed in the last 90 days and timed.**
- [ ] Events split to a separate etcd or `--event-ttl` capped.

### Control plane HA (Ch. 04)
- [ ] 3+ control-plane nodes across failure domains.
- [ ] LB health check uses `/readyz` over TLS.
- [ ] `--goaway-chance` set; graceful shutdown flags set.
- [ ] APF lanes defined for in-house controllers; nothing in `exempt`.
- [ ] API server memory at 2× steady state; restarts serialised.
- [ ] Node-failure timeline understood; fast tolerations applied per workload, not globally.

### Networking (Ch. 05)
- [ ] CIDRs sized for 3–5 years; no overlap with corporate networks; recorded in an ADR.
- [ ] CNI supports NetworkPolicy; MTU verified with a DF ping.
- [ ] kube-proxy mode appropriate for Service count.
- [ ] `trafficDistribution: PreferClose` on multi-AZ clusters.
- [ ] Gateway API in use; Gateway owned by platform, Routes by tenants.
- [ ] cert-manager issues all TLS; 14-day expiry alert.
- [ ] Default-deny NetworkPolicy per namespace **with an explicit DNS allow**.
- [ ] NodeLocal DNSCache deployed; CoreDNS autoscaled, anti-affinitised, with a PDB.

### Scaling (Ch. 07, 08)
- [ ] Node autoscaler deployed; scale-down blockers understood.
- [ ] Overprovisioning balloon pods absorb spikes.
- [ ] Node pools few, deliberately shaped, taint-protected, multi-AZ.
- [ ] DaemonSet overhead per node measured.
- [ ] Headroom math written down and funded, including the zone-failure multiplier.
- [ ] Pending-pod duration alerted on.
- [ ] Platform components scale with the cluster; reviewed quarterly.

### Tenancy (Ch. 09)
- [ ] Tenancy model chosen deliberately and documented.
- [ ] No tenant holds cluster-scoped create rights (especially CRDs and webhooks).
- [ ] ResourceQuota covers compute **and** object counts; LimitRange supplies defaults and ratios.
- [ ] Admin-level network policy tenants cannot override; metadata endpoint blocked.
- [ ] `ephemeral-storage` limits, `emptyDir.sizeLimit`, `podPidsLimit` set.
- [ ] Dedicated nodes enforced by admission, not taints alone.
- [ ] Sandboxed runtime available for untrusted workloads.
- [ ] Tenant onboarding is a single automated operation.

### Security (Ch. 10)
- [ ] Threat model written.
- [ ] **Encryption at rest enabled and existing Secrets rewritten.**
- [ ] PSA `restricted` enforced everywhere, versions pinned, exceptions documented.
- [ ] `seccompDefault: true`.
- [ ] Admission policy: requests required, `:latest` blocked, registries allow-listed, signatures verified.
- [ ] Webhooks replicated, scoped, timed out, system namespaces excluded, break-glass documented.
- [ ] No wildcard RBAC; monthly RBAC audit.
- [ ] API server and kubelet hardened; `readOnlyPort: 0`; anonymous auth off.
- [ ] CIS benchmark run in CI with a documented deviation list.
- [ ] Audit logging on, shipped off-cluster, with alerts on high-signal events.
- [ ] Runtime detection deployed and tuned.
- [ ] Incident response runbook rehearsed.

### Identity (Ch. 11)
- [ ] Humans use OIDC; **no human holds a client certificate**.
- [ ] RBAC binds to IdP groups; `cluster-admin` is just-in-time.
- [ ] Break-glass credential sealed, alerting, rotated after use.
- [ ] `automountServiceAccountToken: false` by default; `default` SA unused.
- [ ] Workload identity federated to cloud IAM — zero static cloud keys.
- [ ] Secrets from an external store or dynamically issued; nothing plaintext in Git.
- [ ] Quarterly access review scheduled and mechanical.

### Observability (Ch. 12)
- [ ] RED per service; USE per resource; saturation measured.
- [ ] Cardinality budget set, monitored, enforced.
- [ ] Alerting evaluated locally; long-term storage central.
- [ ] Logs structured, with trace IDs, no secrets or PII; dropped and sampled at the edge.
- [ ] Traces tail-sampled; metrics/logs/traces navigable between each other.
- [ ] Every paging alert is symptom-based with a runbook and an owner.
- [ ] Deploys annotated on dashboards.
- [ ] Platform SLIs tracked, including commit-to-running time.

### Availability (Ch. 13)
- [ ] Serial dependency math computed; result meets the target.
- [ ] Critical path mapped; every dependency ≥ target or bypassable.
- [ ] Zone failure tested in production in the last quarter.
- [ ] Automatic rollback on SLO regression, criteria pre-declared.
- [ ] Error budget policy agreed, published, enforced.
- [ ] Game days on a schedule.

### Operations (Ch. 14)
- [ ] Pull-based GitOps with explicit per-cluster versions and prune + self-heal.
- [ ] Upgrade runbook; one minor at a time; staging soak → canary cell → fleet.
- [ ] Deprecated-API scanning in CI and weekly against live clusters.
- [ ] Both etcd snapshots and portable object/volume backups, offsite and encrypted.
- [ ] Database backups application-consistent.
- [ ] RTO/RPO tiers assigned per workload and published.
- [ ] Cluster rebuild drill timed; that time is the published RTO.
- [ ] Cost attributed per team and visible weekly.
- [ ] Incident roles defined; postmortems blameless with owned action items.
- [ ] Operational calendar exists, with owners.

### If running AI agent sandboxes (Ch. 23)
- [ ] Sandboxes use gVisor or a microVM runtime — never plain `runc`.
- [ ] RuntimeClass, `hostUsers: false` and no-SA-token enforced by **admission policy**.
- [ ] One sandbox per session; destruction guaranteed by a reconciling controller.
- [ ] `activeDeadlineSeconds`, CPU limits, `podPidsLimit`, ephemeral-storage limits all set.
- [ ] **Default-deny egress**; only a controlled resolver and a domain-allowlist proxy reachable.
- [ ] Metadata endpoint, API server and internal networks denied by AdminNetworkPolicy.
- [ ] **No credentials inside the sandbox**; tool servers hold them and authorise per session.
- [ ] Tools are narrow verbs; arguments validated server-side; destructive actions gated by a human.
- [ ] Every tool call and egress request audited; per-session cost tracked.
- [ ] Sandbox fleet on dedicated nodes; separate cluster/account for customer-supplied code.

### AWS network architecture (Ch. 22)
- [ ] Organisation-wide CIDR plan with reserved space; **no overlaps**, enforced by IPAM.
- [ ] Subnet tiers defined, including a **restricted tier with no default route**.
- [ ] Security groups reference other security groups, not CIDRs.
- [ ] PrivateLink for service exposure; TGW for network reachability; peering only for stable pairs.
- [ ] TGW route tables implement trust-zone segmentation.
- [ ] **One NAT Gateway per AZ**; **S3 gateway endpoint in every VPC**; ECR/STS endpoints evaluated.
- [ ] Multi-region failover mechanism matches the DR tier's RTO, **with DNS TTL counted**.
- [ ] Hybrid: Direct Connect primary, VPN backup, terminating on TGW.
- [ ] Pod CIDR deliberately not advertised to on-prem unless required.
- [ ] Flow logs (incl. REJECT), DNS query logs and firewall logs centralised to a security account.
- [ ] Region failover has been **tested**, not just designed.

### If running on AWS EKS (Ch. 21)
- [ ] Control-plane logging on (`audit`, `authenticator` minimum), cost budgeted.
- [ ] Prefix delegation enabled; VPC address space sized for 3–5 years.
- [ ] **IMDS hop limit = 1** so pods cannot assume the node role.
- [ ] Workload identity via Pod Identity or IRSA; **no static AWS keys**.
- [ ] Cluster access via access entries, not a hand-edited `aws-auth`.
- [ ] EBS CSI **and** snapshot controller add-ons installed; `gp3`; `WaitForFirstConsumer`.
- [ ] Load balancers use `target-type: ip`; **subnet tags verified**.
- [ ] VPC endpoints for S3/ECR/STS; `trafficDistribution: PreferClose`.
- [ ] Clusters inside standard support; Cluster Insights checked before upgrades.
- [ ] **Object-level backups exist — there is no etcd restore path on EKS.**
- [ ] Service quotas reviewed against target scale and raised in advance.

### CI and testing (Ch. 24)
- [ ] Manifests schema-validated and tested against the **same policies production enforces**.
- [ ] Policies have **negative** tests proving they block what they should.
- [ ] `kind` used where pods must run; `envtest` only for API-level logic.
- [ ] Per-PR preview environments: opt-in, quota-bound, auto-destroyed, **never production data**.
- [ ] Two-gate pipeline; fast gate under 5 minutes; build once, deploy the same digest.
- [ ] **CI holds no cluster credentials**; cloud access via OIDC scoped to repo and branch.
- [ ] DORA metrics tracked; flaky tests quarantined, not retried.

### Service mesh, if adopted (Ch. 25)
- [ ] Adoption recorded as an ADR naming the specific capability needed.
- [ ] mTLS rolled out PERMISSIVE → observe → STRICT, namespace by namespace.
- [ ] **All Service ports named by protocol.**
- [ ] Retries configured deliberately; `maxEjectionPercent` capped below 100.
- [ ] Mesh metric cardinality budgeted before fleet-wide enrolment.
- [ ] Revision-based canary upgrades; control-plane failure tested.
- [ ] Certificate rotation monitored and alerted before expiry.

### Inference serving (Ch. 26)
- [ ] Continuous batching enabled before any capacity is added.
- [ ] Capacity computed from **weights + KV cache** with headroom; context capped deliberately.
- [ ] **Autoscaling on queue depth or batch occupancy — never GPU utilisation.**
- [ ] `startupProbe` sized for real model load time; `minReplicaCount >= 2` for interactive.
- [ ] Weights cached on local NVMe; images pre-pulled.
- [ ] Interactive and batch traffic on **separate deployments**.
- [ ] TTFT and inter-token latency are the SLIs; cost per 1k tokens tracked per tenant.

### Packaging and delivery (Ch. 20)
- [ ] Packaging model chosen deliberately (Kustomize internal / Helm for distributed software).
- [ ] Charts ship `values.schema.json`; org conventions live in a library chart.
- [ ] **CRDs managed outside the chart**, in an early sync wave.
- [ ] Charts linted, schema-validated, signed, and pushed to an OCI registry; semver respected.
- [ ] Every tenant has an AppProject with repo/destination/resource allowlists.
- [ ] `ServerSideApply=true`; sync waves ordered CRDs → scaffolding → workloads → routing.
- [ ] `ignoreDifferences` covers HPA replicas and webhook-injected fields.
- [ ] Custom health checks exist for every in-house CRD.
- [ ] ApplicationSet with `RollingSync` drives progressive fleet rollout.
- [ ] Argo CD runs HA; reconcile latency tracked as a platform SLI.

### Data and stateful services (Ch. 19)
- [ ] Every StorageClass backing real data uses `reclaimPolicy: Retain`.
- [ ] Every zonal StorageClass uses `volumeBindingMode: WaitForFirstConsumer`.
- [ ] `allowVolumeExpansion` enabled at creation.
- [ ] Single-writer databases use `ReadWriteOncePod`, not RWO.
- [ ] Storage failure model matches the application's replication model.
- [ ] `fsGroupChangePolicy: OnRootMismatch` on pods with large volumes.
- [ ] Volume-resize and dead-node (`out-of-service` taint) procedures are in runbooks.
- [ ] Quorum restarts gated on application health, not pod readiness.
- [ ] Snapshots **and** off-site backups **and** database-native PITR all exist.
- [ ] A restore has been performed and timed in the last 90 days.
- [ ] Databases run under an operator at capability Level III or above.
- [ ] Connection pooling in place; connection count included in capacity planning.
- [ ] Orphaned PVCs audited quarterly.

### Extensions: operators (Ch. 15)
- [ ] An operator was the right choice (not Helm, a Job, or a maintained vendor operator).
- [ ] CRD has the `status` subresource, printer columns, CEL validation and schema defaults.
- [ ] Reconcile is idempotent, non-blocking, cache-reading, and proven by a reconcile-twice test.
- [ ] Children use `ownerReferences`; finalizers exist only for external state and are idempotent.
- [ ] All writes use Server-Side Apply with a stable `FieldOwner`.
- [ ] 3 replicas with leader election; least-privilege RBAC; its own APF lane.
- [ ] `workqueue_depth` and reconcile error rate are alerted on.
- [ ] Finalizer break-glass procedure documented in the runbook.

### Extensions: GPU (Ch. 16)
- [ ] GPU Operator manages drivers/toolkit/plugin/DCGM; driver version pinned in Git.
- [ ] GPU nodes tainted; CPU and RAM sized so data loading cannot starve the device.
- [ ] Sharing strategy chosen per workload; **time-slicing never crosses a tenant boundary**.
- [ ] Gang scheduling / Kueue in place; quota per team with borrowing and reclaim.
- [ ] `/dev/shm` sized on every training pod.
- [ ] DCGM scraped; both `GPU_UTIL` and `GR_ENGINE_ACTIVE` charted.
- [ ] XID 48/63/64/79 auto-taint the node and page.
- [ ] Idle-GPU detection and notebook culling active; GPU cost attributed per team.

### Extensions: ML platform (Ch. 17)
- [ ] Training and serving separated by node pool or cluster.
- [ ] Pipelines digest-pinned with `podGC` and TTL set.
- [ ] Every run records image digest, dataset version, commit, seeds, hardware and metrics.
- [ ] Checkpointing is atomic, includes optimizer/RNG state, and auto-resumes.
- [ ] Model registry is the source of truth; artefacts signed and verified at admission.
- [ ] Promotion is a GitOps PR with eval gates and recorded approval.
- [ ] Serving has a generous `startupProbe`; autoscaling uses concurrency, not GPU utilisation.
- [ ] Drift, skew and prediction distribution monitored, with owned alerts and runbooks.
- [ ] Notebooks sandboxed; unsigned models cannot load; egress default-deny.

---

## C.2 Workload readiness

### Resources (Ch. 07)
- [ ] CPU and memory **requests** set on every container (nothing BestEffort).
- [ ] Memory `request == limit`.
- [ ] CPU limit omitted (latency-sensitive) or deliberately set with a reason.
- [ ] Values derived from measured p90/max, not guessed.
- [ ] `ephemeral-storage` request/limit set; `emptyDir` has a `sizeLimit`.

### Availability (Ch. 06, 07, 13)
- [ ] ≥ 2 replicas (≥ 3 for HPA-managed).
- [ ] PodDisruptionBudget that cannot deadlock (`maxUnavailable: 1` or ~80% `minAvailable`).
- [ ] Hard topology spread across zones; soft across nodes.
- [ ] `maxUnavailable: 0` on the rollout strategy; `minReadySeconds` set.
- [ ] PriorityClass assigned.

### Health and lifecycle (Ch. 06)
- [ ] `startupProbe` for anything slow to boot.
- [ ] `readinessProbe` reflecting real ability to serve.
- [ ] `livenessProbe` that is shallow and checks **no dependencies**.
- [ ] `preStop` sleep ≥ 10 s and SIGTERM handled in the app.
- [ ] `terminationGracePeriodSeconds` ≥ preStop + p99 request duration.
- [ ] Injected helpers are native sidecars.

### Security (Ch. 10)
- [ ] Passes PSA `restricted`: non-root, no privilege escalation, all capabilities dropped, seccomp `RuntimeDefault`.
- [ ] `readOnlyRootFilesystem: true` with writable scratch mounted where needed.
- [ ] Dedicated ServiceAccount; token not mounted unless the app calls the API.
- [ ] Image pinned by digest, from an approved registry, signed.
- [ ] No secrets in env vars; no secrets in logs.
- [ ] NetworkPolicy: default-deny plus explicit allows, including DNS.

### Observability (Ch. 12)
- [ ] `/metrics` exposes RED metrics with bounded label cardinality.
- [ ] Structured JSON logs on stdout with `trace_id`.
- [ ] Tracing instrumented and context propagated (including through queues).
- [ ] Dashboard exists; SLO defined; alerts route to the owning team.
- [ ] Every alert has a runbook.

### Resilience (Ch. 13)
- [ ] Timeouts on every outbound call, decreasing down the chain.
- [ ] Retries with exponential backoff, jitter and a cap; only on idempotent operations.
- [ ] Circuit breaker on external dependencies.
- [ ] Graceful degradation path defined for each optional dependency.
- [ ] Behaviour under dependency failure has been **tested**, not assumed.

### Operations (Ch. 14)
- [ ] Deployed via GitOps; no manual `kubectl apply`.
- [ ] Config changes trigger a rollout (checksum annotation or hashed names).
- [ ] Rollback tested.
- [ ] Owner, on-call rotation and escalation path recorded.
- [ ] DR tier assigned; backup and restore tested for its data.
- [ ] Capacity reviewed; HPA `maxReplicas` backed by real cluster capacity.

---

## C.3 Scoring

| Score | Meaning |
|---|---|
| All platform items + all workload items | Production-ready at the stated SLO |
| Platform complete, workload gaps | Onboard with a dated remediation plan |
| **Platform gaps in etcd, security, or identity** | **Not production-ready.** These are not deferrable |
| "We'll do it after launch" on backups or restore drills | The most expensive sentence in this book |

> **On the Part VI sections:** skip them entirely if you run no operators, no GPUs and no ML
> workloads. Do **not** skip them selectively — a GPU fleet without queueing, or an operator
> without idempotence, fails in ways the core checklist does not cover.
