# Chapter 24 — CI and Testing for Kubernetes

> **Objective:** Chapter 20 covers *delivery* — how a change in Git becomes a running workload.
> This chapter covers everything that must happen **before** that: what to test, where to test
> it, and how to give every pull request a real environment without bankrupting the cluster.

---

## 24.1 The testing pyramid, adapted

Kubernetes adds two layers that do not exist in an ordinary application pyramid: your
**manifests** are code, and your **policies** are code.

```mermaid
flowchart TB
    SMOKE["5 · PRODUCTION SMOKE + canary analysis<br/>seconds · continuous"]
    E2E["4 · END-TO-END in a real cluster<br/>minutes · a handful of journeys"]
    INT["3 · INTEGRATION against a real API server<br/>seconds · kind / envtest"]
    MAN["2 · MANIFEST + POLICY tests<br/>sub-second · schema, policy, rendered output"]
    UNIT["1 · UNIT tests of application code<br/>milliseconds · thousands"]
    UNIT --> MAN --> INT --> E2E --> SMOKE
```

| Layer | Runs against | Catches | Budget |
|---|---|---|---|
| **Unit** | Nothing | Logic bugs | Thousands, <1 min total |
| **Manifest/policy** | Rendered YAML | Typos, schema violations, policy breaches | Every PR, seconds |
| **Integration** | A real API server (`kind`/`envtest`) | CRD schemas, controller behaviour, RBAC | Every PR, 1–3 min |
| **End-to-end** | A real cluster with dependencies | Wiring, networking, config | Every PR for a few journeys |
| **Smoke/canary** | Production | What only production reveals | Continuous (Ch. 6 §6.8) |

> **The two layers teams skip are 2 and 5.** Manifest tests are nearly free and catch an
> embarrassing share of outages. Production smoke tests plus automated canary analysis catch
> what no pre-production environment ever will.

---

## 24.2 Testing manifests and policy

```bash
# 1. Schema-validate the RENDERED output against the real Kubernetes API schemas,
#    including your CRDs. Catches apiVersion drift and misspelled fields.
helm template ./chart --values ci/values.yaml \
  | kubeconform -strict -summary -schema-location default \
                -schema-location 'https://.../crds/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json'

# 2. Will admission accept it? Test against your own policies, offline.
kyverno apply policies/ --resource <(helm template ./chart) --detailed-results

# 3. Deprecated/removed APIs — before the upgrade, not during it (Ch. 14 §14.3)
helm template ./chart | pluto detect -o wide

# 4. Chart unit tests: assert the rendered output, not just that it renders
helm unittest ./chart
```

```yaml
# helm unittest: the assertions worth writing
suite: deployment
templates: [deployment.yaml]
tests:
- it: sets a non-root security context by default
  asserts:
  - equal: { path: spec.template.spec.securityContext.runAsNonRoot, value: true }
- it: refuses a mutable image tag
  set: { image.tag: "latest" }
  asserts:
  - failedTemplate: { errorMessage: "image.tag must not be 'latest'" }
- it: always sets resource requests
  asserts:
  - exists: { path: spec.template.spec.containers[0].resources.requests.cpu }
```

### Test your policies, not just your manifests

A policy engine (Ch. 10 §10.3) is production code that can block every deploy in the cluster.
It needs tests like anything else:

```yaml
# kyverno test: prove the policy allows what it should and blocks what it shouldn't
name: require-requests
policies: [../policies/require-resource-requests.yaml]
resources: [resources.yaml]
results:
- policy: require-resource-requests
  rule: check-requests
  resource: good-deployment
  result: pass
- policy: require-resource-requests
  rule: check-requests
  resource: no-requests-deployment
  result: fail          # ← the assertion that actually matters
```

> **A policy with only positive tests is a policy you have not tested.** The failure case is the
> entire point. The same applies to `ValidatingAdmissionPolicy` CEL expressions.

---

## 24.3 Integration testing — know which tool does what

This distinction wastes more time than any other in Kubernetes testing:

| | **`envtest`** | **`kind`** |
|---|---|---|
| Runs | etcd + kube-apiserver **only** | A **full** cluster in Docker |
| kubelet | **No** | Yes |
| Controllers / scheduler | **No** | Yes |
| **Do pods actually run?** | **No — they stay Pending forever** | **Yes** |
| Startup | ~2 s | ~30–60 s |
| Use for | CRD schemas, CEL validation, webhooks, controller reconcile logic (Ch. 15 §15.7) | Anything needing a pod to actually start |

> **`envtest` has no kubelet.** Create a Deployment and the pods will never run. That is fine —
> and often ideal — for testing an operator's reconcile loop, because it is fast and
> deterministic. It is useless for "does my app come up". People lose hours to this.

```yaml
# A CI job that exercises the real thing
- name: Create cluster
  run: kind create cluster --config ci/kind.yaml --wait 120s

- name: Install platform preconditions
  run: |
    kubectl apply -f config/crd/bases/
    helm install cert-manager jetstack/cert-manager --set crds.enabled=true --wait
    kubectl apply -f policies/      # test against the SAME policies production enforces

- name: Deploy and verify
  run: |
    helm install app ./chart --values ci/values.yaml --wait --timeout 5m
    kubectl rollout status deploy/app --timeout=5m     # non-zero exit on failure
    kubectl run probe --rm -i --restart=Never --image=curlimages/curl -- \
      curl -fsS http://app:8080/readyz

- name: Evidence on failure
  if: failure()
  run: |
    kubectl get events -A --sort-by=.lastTimestamp | tail -50
    kubectl describe pods -l app=app
    kubectl logs -l app=app --all-containers --previous --tail=200 || true
```

**Install your real admission policies in CI.** The most common "worked in CI, failed in prod"
cause is a cluster policy that CI never applied — and you discover it at the deploy gate
instead of at the pull request.

---

## 24.4 Preview environments

> **Pattern: every pull request gets a real, running environment, created automatically and
> destroyed automatically.**

This is the highest-value developer-experience investment available, and Argo CD gives it to
you almost free via the **pull request generator** (Ch. 20 §20.6).

```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata: { name: previews, namespace: argocd }
spec:
  generators:
  - pullRequest:
      github: { owner: corp, repo: checkout, labels: ["preview"] }   # opt-in by label
      requeueAfterSeconds: 60
  template:
    metadata:
      name: 'preview-pr-{{.number}}'
    spec:
      project: previews                       # an AppProject that constrains it (Ch. 20 §20.6)
      source:
        repoURL: https://github.com/corp/checkout.git
        targetRevision: '{{.head_sha}}'
        path: deploy/preview
        helm:
          parameters:
          - { name: image.tag,  value: '{{.head_sha}}' }
          - { name: ingress.host, value: 'pr-{{.number}}.preview.corp.com' }
      destination: { server: https://kubernetes.default.svc, namespace: 'preview-pr-{{.number}}' }
      syncPolicy:
        automated: { prune: true, selfHeal: true }
        syncOptions: [CreateNamespace=true]
```

The PR generator creates an Application when the PR opens and **deletes it when the PR closes** —
so cleanup is structural rather than a cron job someone has to maintain.

### Making previews affordable

| Control | Why |
|---|---|
| **Opt-in by label**, not every PR | Most PRs do not need a live environment |
| **ResourceQuota per preview namespace** (Ch. 9 §9.3) | One runaway preview cannot starve the cluster |
| Tiny replica counts, no HA, generous limits | It is a correctness environment, not a load test |
| **TTL reaper** for stale namespaces | PR generators handle closed PRs; abandoned branches still leak |
| **Shared heavy dependencies** | One shared database with per-PR schemas beats 40 Postgres instances |
| Scale to zero overnight (Ch. 7 §7.8) | Previews are idle 16 hours a day |
| Spot nodes | Previews are the ideal interruptible workload (Ch. 8 §8.5) |

**Seed data deliberately.** The two viable patterns are a small, anonymised, version-controlled
fixture set, or a restore-from-sanitised-snapshot job. **Never point a preview at production
data** — it is the most common accidental PII exposure in a platform.

> **The payoff is social, not just technical.** When reviewers can click a link and *use* the
> change, review quality rises and "works on my machine" disappears. It is the one platform
> feature developers reliably notice.

---

## 24.5 Pipeline design

```mermaid
flowchart LR
    PR["Pull request"] --> FAST["FAST GATE (< 5 min)<br/>lint · unit · manifest + policy · build"]
    FAST --> SLOW["SLOW GATE (< 20 min)<br/>integration (kind) · scan · e2e on preview"]
    SLOW --> MERGE["Merge to main"]
    MERGE --> REL["Build · SBOM · sign · push to registry"]
    REL --> BUMP["CI writes the new DIGEST<br/>to the deployment repo"]
    BUMP --> GITOPS["Argo CD takes over (Ch. 20)"]
    GITOPS --> CANARY["Progressive rollout + automated analysis (Ch. 6 §6.8)"]
```

| Stage | Rule |
|---|---|
| **Two gates, not one** | Sub-5-minute feedback on the common failures; slower checks after |
| **Build once** | The artefact tested is the artefact deployed — rebuild per environment and you have tested nothing |
| **Pin by digest** | CI writes `@sha256:…` to the deployment repo, never a tag (Ch. 6 §6.7) |
| **CI never touches the cluster** | It writes to Git; the agent pulls (Ch. 6 §6.10). This is a security property |
| **Fail loudly on flakes** | Quarantine and fix; a retried flaky test is a disabled test |

### CI identity — no long-lived credentials

```yaml
# GitHub Actions → AWS via OIDC federation. No access keys anywhere.
permissions: { id-token: write, contents: read }
steps:
- uses: aws-actions/configure-aws-credentials@v4
  with:
    role-to-assume: arn:aws:iam::111122223333:role/ci-checkout-ecr-push
    aws-region: eu-west-1
```

This is Chapter 11 §11.4's workload identity applied to the pipeline. The IAM trust policy
should scope to **this repository and ideally this branch** — a CI role that any workflow in the
org can assume is a lateral-movement path.

### What to measure

| Metric | Target | Signal |
|---|---|---|
| **Lead time** (commit → production) | < 1 day | The platform's real speed (Ch. 12 §12.8) |
| **Deployment frequency** | Daily or better | Small batches are safer (Ch. 13 §13.9) |
| **Change failure rate** | < 15% | Test effectiveness |
| **Time to restore** | < 1 hour | Rollback actually works |
| **Fast-gate duration** | < 5 min | Below this developers stay in flow; above it they context-switch |
| Flaky-test rate | ~0 | Trust in the suite |

---

## 24.6 Anti-patterns

| Anti-pattern | Consequence |
|---|---|
| Rebuilding the image per environment | You deployed something you never tested |
| CI holding cluster credentials | One compromised workflow owns production (Ch. 6 §6.10) |
| Testing against a cluster without your admission policies | "Worked in CI" fails at the deploy gate |
| Using `envtest` and expecting pods to run | They never will — there is no kubelet |
| Preview environments with no quota or TTL | They quietly consume the cluster |
| Preview environments pointed at production data | The most common accidental PII exposure |
| Only positive policy tests | The failure case is the whole point |
| Auto-retrying flaky tests | A disabled test with extra steps |
| A 45-minute gate on every PR | Developers batch changes — the opposite of what you want |
| E2E tests for everything | Slow, flaky, and they duplicate cheaper layers |
| No production smoke tests | Staging never tells you the whole truth |

---

## 24.7 Chapter checklist

- [ ] Manifests schema-validated (`kubeconform`) against real API and CRD schemas.
- [ ] Rendered output tested against the **same admission policies** production enforces.
- [ ] Policies have **negative** tests proving they block what they should.
- [ ] Chart unit tests assert security context, resource requests and image-tag rules.
- [ ] Deprecated-API scanning in CI (Ch. 14 §14.3).
- [ ] Integration tests use `kind` where pods must run, `envtest` for API-level logic.
- [ ] Failure paths dump events, describes and `--previous` logs automatically.
- [ ] **Preview environments per PR**, opt-in, quota-bound, auto-destroyed on close.
- [ ] Preview data is synthetic or sanitised — **never production data**.
- [ ] Two-gate pipeline; fast gate under 5 minutes.
- [ ] Build once; deploy the same digest everywhere.
- [ ] **CI has no cluster credentials**; it writes digests to the deployment repo.
- [ ] CI authenticates to the cloud via OIDC, scoped to repo and branch.
- [ ] Artefacts signed with SBOM and provenance (Ch. 10 §10.4).
- [ ] DORA metrics tracked; flaky tests quarantined and fixed, never retried blindly.
- [ ] Production smoke tests and automated canary analysis exist.

**Next:** [Chapter 25 — Service Mesh in Depth](25-service-mesh.md)
