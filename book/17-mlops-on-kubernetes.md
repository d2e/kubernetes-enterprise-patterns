# Chapter 17 — MLOps on Kubernetes

> **Objective:** run the full model lifecycle — data, training, registry, serving, monitoring,
> retraining — on the same platform as everything else, with the same governance. ML workloads
> break most microservice assumptions; this chapter names which ones and what replaces them.

---

## 17.1 Why ML workloads are different

| Assumption that holds for microservices | Why ML breaks it |
|---|---|
| Containers are small and start fast | Model images are 5–50 GB; load times are **minutes** |
| Pods are stateless and interchangeable | Training is stateful, ordered, and all-or-nothing |
| Horizontal scaling solves capacity | A 70B model **does not fit on one GPU** — it must be split |
| Failure = restart one pod | One worker dies → **the whole distributed job dies** |
| Deploy = new container image | Deploy = new **model artefact**, often with the same image |
| Correct or incorrect | **Degrades silently** as the world drifts away from the training data |
| Resources are CPU and memory | GPUs: indivisible, expensive, scarce (Ch. 16) |
| Request latency is ~constant | Generation latency scales with **output length** |

> **The defining difference: a broken microservice returns 500s and pages you. A broken model
> returns confident, plausible, wrong answers and pages nobody.** Everything in §17.8 exists
> because of that sentence.

---

## 17.2 Reference architecture

```mermaid
flowchart TB
    subgraph DATA["Data plane"]
        LAKE[("Object storage<br/>datasets · artefacts · checkpoints")]
        FS["Feature store<br/>offline + online"]
    end
    subgraph DEV["Experimentation"]
        NB["Notebooks<br/>time-sliced GPUs · culled when idle"]
    end
    subgraph TRAIN["Training — batch, queued, GPU"]
        Q["Kueue<br/>quota · borrowing · gang admission"]
        TJ["PyTorchJob / JobSet<br/>checkpointing to object storage"]
        PIPE["Pipeline orchestrator<br/>Argo Workflows / Kubeflow / Flyte"]
        Q --> TJ
        PIPE --> Q
    end
    subgraph REG["Governance"]
        TRACK["Experiment tracking<br/>params · metrics · lineage"]
        MR["Model registry<br/>versioned · signed · staged"]
        APPR["Approval gate<br/>eval thresholds + human sign-off"]
    end
    subgraph SERVE["Serving — online, SLO-bound"]
        KS["KServe / inference server<br/>canary · autoscale · scale-to-zero"]
        GW["Gateway API<br/>traffic splitting"]
    end
    subgraph OBS["Monitoring"]
        PERF["Latency · throughput · cost"]
        DRIFT["Data & concept drift<br/>training/serving skew"]
    end
    NB --> PIPE
    LAKE --> TJ
    FS --> TJ
    TJ --> TRACK --> MR --> APPR --> KS
    GW --> KS
    FS --> KS
    KS --> PERF & DRIFT
    DRIFT -->|"retrain trigger"| PIPE
```

**Read the loop:** the arrow from drift back to the pipeline is what makes this MLOps rather
than "we deployed a model once". If that arrow is a human noticing something months later, you
do not have a lifecycle.

---

## 17.3 Cluster topology for ML

> **Pattern: separate training from serving.** They have opposite requirements and will damage
> each other if co-located.

| | Training cluster / node pool | Serving cluster / node pool |
|---|---|---|
| Workload | Batch, hours–weeks | Online, millisecond-sensitive |
| Capacity model | Queue and wait (Ch. 16 §16.5) | Headroom and never wait (Ch. 13) |
| Node type | Spot/preemptible + checkpointing | On-demand, stable |
| Disruption tolerance | High | **Zero** |
| Scaling | Job-driven | Traffic-driven, scale-to-zero for internal |
| SLO | Throughput and cost | **Latency and availability** |

A 64-GPU training job that triggers node pressure and evicts your inference pods is an
entirely avoidable outage. Separate pools at minimum (Ch. 08 §8.4), separate clusters if the
teams and budgets are separate.

---

## 17.4 Pipelines and orchestration

| Tool | Model | Best for | Watch out for |
|---|---|---|---|
| **Argo Workflows** | DAG of containers, Kubernetes-native | General pipelines, maximum control | You build the ML semantics yourself |
| **Kubeflow Pipelines** | Python SDK → Argo underneath | Teams wanting an ML-shaped SDK and UI | Heavy platform; significant operational surface |
| **Flyte** | Typed, versioned Python tasks | Strong typing, caching, reproducibility | Smaller ecosystem |
| **Airflow (+ K8s executor)** | Scheduler-centric DAGs | Shops that already run Airflow for data | Not GPU- or ML-native |

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata: { generateName: train-recommender- }
spec:
  entrypoint: pipeline
  artifactRepositoryRef: { configMap: artifact-repo, key: s3 }
  podGC: { strategy: OnWorkflowSuccess }       # don't leave thousands of pods in etcd (Ch. 03)
  ttlStrategy: { secondsAfterCompletion: 604800 }
  templates:
  - name: pipeline
    dag:
      tasks:
      - { name: validate-data, template: validate }
      - { name: features,      template: build-features, dependencies: [validate-data] }
      - { name: train,         template: train-gpu,      dependencies: [features] }
      - { name: evaluate,      template: evaluate,       dependencies: [train] }
      - name: register
        template: register-model
        dependencies: [evaluate]
        when: "{{tasks.evaluate.outputs.parameters.auc}} > 0.82"   # the quality gate
  - name: train-gpu
    metadata:
      labels: { kueue.x-k8s.io/queue-name: research-a100 }
    container:
      image: registry.corp.com/ml/trainer@sha256:...     # digest-pinned (Ch. 06 §6.7)
      resources:
        limits: { nvidia.com/gpu: 8, memory: 512Gi, cpu: "64" }
```

**Non-negotiables for ML pipelines:**

| Rule | Why |
|---|---|
| **`podGC` and `ttlStrategy` on every workflow** | ML pipelines create enormous pod counts; without GC they become an etcd incident (Ch. 03 §3.8) |
| **Digest-pinned images** | "Reproducible" means the same bytes, not the same tag |
| **Artefacts in object storage, not in the CR** | A model in an annotation is a 1 MiB etcd object you will regret |
| **Quality gates as `when:` conditions** | A model that fails evaluation must not reach the registry |
| **Dataset version recorded as an output parameter** | Lineage is how you answer "what produced this prediction?" |

---

## 17.5 Training at scale

The mechanics of gang scheduling, checkpointing, `/dev/shm` and interconnect are in
Ch. 16 §16.5. The MLOps-specific layer:

### Make every run reproducible

```yaml
env:
- { name: PYTHONHASHSEED, value: "0" }
- { name: SEED,           value: "42" }
- { name: CUBLAS_WORKSPACE_CONFIG, value: ":4096:8" }   # deterministic cuBLAS
- { name: DATASET_VERSION, value: "s3://data/clickstream/snapshot=2026-10-01" }
```

Record, for every run, as structured metadata: **image digest · dataset snapshot URI · code
commit · hyperparameters · random seeds · GPU model and count · library versions · resulting
metrics**. If you cannot reproduce a model six months later during an audit, you do not own it.

> **Full bitwise determinism on GPUs costs real throughput** (deterministic kernels are slower)
> and is often impractical for large runs. The defensible standard for most teams is
> **reproducible inputs and recorded environment**, not bitwise-identical weights. Decide which
> you need, write it down, and do not pretend to the stronger one.

### Checkpoint like you expect to be interrupted

```python
# Every N steps, atomically, to object storage. Keep the last K plus the best.
if step % 500 == 0:
    save_atomic(f"s3://ckpt/{run_id}/step-{step}", model, optimizer, step, rng_state)
```

Save the **optimizer and RNG state**, not just weights — otherwise "resuming" silently restarts
the optimisation and your loss curve has a cliff in it. Resume automatically on pod restart so
spot reclamation is a non-event.

---

## 17.6 The model registry and promotion

> **Pattern: models are versioned artefacts with a promotion lifecycle, exactly like container
> images.** The registry — not a pipeline run, not someone's bucket — is the source of truth.

```mermaid
flowchart LR
    T["Training run<br/>run_id, metrics, lineage"] --> C{"Passes eval<br/>thresholds?"}
    C -->|"no"| X["Rejected — recorded, not promoted"]
    C -->|"yes"| S["Registered: version N<br/>stage = staging"]
    S --> SH["Shadow / offline eval<br/>against live traffic"]
    SH --> H{"Approval<br/>(automated + human for high-risk)"}
    H -->|"yes"| P["stage = production<br/>→ GitOps PR updates the InferenceService"]
    H -->|"no"| X
    P --> CAN["Canary 5% → 25% → 100%<br/>auto-rollback on SLO regression"]
```

**Store models as OCI artefacts** where you can. You then inherit the whole supply-chain stack
from Ch. 10 §10.4: digests, signatures, attestations, registry RBAC, replication, and admission
policies that refuse unsigned artefacts.

**Promotion is a GitOps pull request** (Ch. 14 §14.2) that changes a model version string. Same
review, same audit trail, same `git revert` rollback as any other change.

> **Anti-pattern: baking model weights into the container image.** It makes images enormous,
> couples model releases to code releases, and makes rollback a rebuild. Load weights from
> object storage or a PVC at startup, pinned by digest.

---

## 17.7 Serving

```yaml
apiVersion: serving.kserve.io/v1beta1
kind: InferenceService
metadata: { name: recommender }
spec:
  predictor:
    minReplicas: 2                 # never 0 for latency-sensitive paths (Ch. 07 §7.8)
    maxReplicas: 20
    scaleMetric: concurrency
    scaleTarget: 8
    model:
      modelFormat: { name: pytorch }
      storageUri: "s3://models/recommender/v14"      # pinned version, not "latest"
      resources:
        limits: { nvidia.com/mig-1g.10gb: 1, memory: 16Gi, cpu: "4" }
      startupProbe:                                   # model load takes MINUTES
        httpGet: { path: /v2/health/ready, port: 8080 }
        periodSeconds: 10
        failureThreshold: 90                          # allow 15 minutes to load
      readinessProbe:
        httpGet: { path: /v2/health/ready, port: 8080 }
```

### What routinely goes wrong

| Problem | Fix |
|---|---|
| **Pod killed during model load** | `startupProbe` with a large `failureThreshold` (Ch. 06 §6.3). The #1 serving bug |
| Cold start takes 5 minutes | Pre-pull images into the node image; cache weights on local NVMe; keep `minReplicas ≥ 1` |
| Autoscaling on GPU utilisation | **Scale on concurrency or queue depth** — GPU util is a liar (Ch. 16 §16.6) |
| Scale-to-zero on a user-facing path | Only for internal/bursty services. First request pays the full cold start |
| One model per pod, 300 models | **Multi-model serving** — load many small models into one server |
| Latency spikes under load | Enable dynamic batching; cap queue depth and shed (Ch. 13 §13.5) |

### LLM serving specifics

| Concern | Guidance |
|---|---|
| **Memory sizing** | Weights ≈ `params × 2 bytes` at fp16 (7B ≈ 14 GB, 70B ≈ 140 GB) **plus KV cache**, which grows with batch × context length. Size for the KV cache, not just the weights |
| **Does not fit on one GPU** | Tensor parallelism across GPUs on one node — requires NVLink and whole-node allocation (Ch. 16 §16.5) |
| **Throughput** | Continuous batching is the single biggest win over naive request-per-forward-pass |
| **Load time** | Minutes for large checkpoints. Cache on local NVMe; never scale-to-zero |
| **The right SLIs** | **Time-to-first-token** and **inter-token latency** — not request duration, which scales with output length and tells you nothing |
| **Autoscaling signal** | Queue depth / running-batch size / pending tokens. Never GPU utilisation |
| **Cost unit** | Cost per 1k input+output tokens, tracked per tenant |

```promql
# The two LLM SLIs that actually reflect user experience
histogram_quantile(0.99, sum by (le,model) (rate(llm_time_to_first_token_seconds_bucket[5m])))
histogram_quantile(0.99, sum by (le,model) (rate(llm_inter_token_latency_seconds_bucket[5m])))
```

---

## 17.8 Monitoring models, not just pods

Chapter 12's RED and USE still apply. ML adds a layer that has no analogue in microservices.

| Signal | Question | Detection |
|---|---|---|
| **Data drift** | Do inputs look like training data? | PSI, KL divergence per feature, vs the training baseline |
| **Concept drift** | Has the input→output relationship changed? | Accuracy against delayed ground truth |
| **Prediction drift** | Has the output distribution shifted? | Compare live output distribution to the eval set |
| **Training/serving skew** | Is a feature computed differently online vs offline? | **Log serving features; recompute offline; diff them** |
| Outliers | Are we being asked things we have never seen? | Distance from the training manifold |
| Feedback delay | How long until we know we were wrong? | Often days — plan around it |

```yaml
- alert: FeatureDriftHigh
  expr: model_feature_psi{model="recommender"} > 0.25
  for: 1h
  labels: { severity: ticket }
  annotations:
    summary: "PSI > 0.25 on {{ $labels.feature }} — inputs have moved away from training data"
    runbook_url: "https://runbooks.corp.com/model-drift"
```

> **Training/serving skew is the most common cause of "it was great offline and useless in
> production".** The offline pipeline computed a feature one way; the online path computes it
> slightly differently. A feature store with a **shared transformation definition** for both
> paths is the structural fix; logging and diffing serving features is the detective control.

**Ground truth arrives late.** For a churn model it may be 30 days. Build the delayed-label
join into the pipeline from day one, or you will have no way to know the model degraded.

---

## 17.9 Security and governance

ML adds attack surface that standard application security does not cover.

| Risk | Control |
|---|---|
| **Malicious model artefact** — pickle deserialisation is arbitrary code execution | Prefer safe formats (safetensors); **sign and verify** artefacts (Ch. 10 §10.4); never load an unsigned model |
| Untrusted notebook code | **Sandboxed runtime** — gVisor/Kata, user namespaces (Ch. 09 §9.7) |
| Training data exfiltration | Default-deny egress; data access via workload identity (Ch. 11 §11.4), never static keys |
| PII in logs, prompts, or features | Redact at the agent (Ch. 12 §12.5); classify datasets; honour deletion requests |
| Model inversion / membership inference | Rate limiting, output filtering, differential privacy where warranted |
| Prompt injection into LLM apps | Treat model output as **untrusted input**; never let it drive privileged actions unchecked |
| Unapproved model in production | Admission policy: only registry-signed, approved versions may be referenced |

**Regulatory reality:** high-risk models increasingly require documented training data,
evaluation results, known limitations, human oversight and an audit trail. The artefacts that
satisfy this — **model cards, lineage, approval records, reproducible runs** — are exactly what
§17.5 and §17.6 produce. Build them because they are good engineering; they then happen to be
your compliance evidence.

---

## 17.10 Cost

ML cost is dominated by GPUs (Ch. 16 §16.7) and by storage nobody owns.

| Lever | Effect |
|---|---|
| Idle notebook culling | Usually the biggest single win |
| Spot + checkpointing for training | 60–80% on that portion |
| MIG / multi-model serving for inference | 2–7× density |
| Scale-to-zero for internal and batch inference | Large |
| **Lifecycle policies on checkpoints and artefacts** | Checkpoint buckets grow without bound and nobody deletes them |
| Early stopping and eval gates | Stop paying for runs that are already failing |
| Right-sizing the model to the task | A smaller model that meets the SLO is pure margin |

**Track cost per training run and per 1k inferences, attributed to a team.** Without that, every
efficiency conversation is anecdote. With it, teams optimise unprompted (Ch. 14 §14.5).

---

## 17.11 Maturity ladder

```mermaid
flowchart LR
    L0["0 · AD HOC<br/>notebooks, manual deploy,<br/>no versioning"]
    L1["1 · REPRODUCIBLE<br/>pipelines, tracking,<br/>registry, GitOps deploy"]
    L2["2 · AUTOMATED<br/>CI/CD for models,<br/>canary + auto-rollback,<br/>drift monitoring"]
    L3["3 · CONTINUOUS<br/>automated retraining,<br/>feature store, full lineage,<br/>governed approvals"]
    L0 --> L1 --> L2 --> L3
```

**Most organisations should target Level 2 and stop there deliberately.** Level 3's automated
retraining is genuinely valuable only when you have fast, reliable ground truth — otherwise you
have built a machine that automatically ships models nobody has validated.

---

## 17.12 Anti-patterns

| Anti-pattern | Consequence |
|---|---|
| Notebooks as the production deployment mechanism | Nothing is reproducible, reviewable or revertible |
| Training in the serving cluster | A training job evicts inference pods; an avoidable outage |
| Model weights baked into container images | 40 GB images, coupled release cycles, slow rollback |
| No checkpointing on spot nodes | Days of GPU time lost to one reclamation |
| `latest` model version | You cannot answer "which model made this prediction?" |
| Scale-to-zero on a latency-sensitive model | First user after idle waits minutes |
| Autoscaling inference on GPU utilisation | Scales on a metric that does not reflect saturation |
| No `startupProbe` on a model server | Kubernetes kills it repeatedly during load — a restart loop |
| Pipelines without `podGC`/TTL | etcd fills with completed pods (Ch. 03 §3.6) |
| Monitoring pods but not predictions | The model degrades silently for months |
| Offline features computed differently from online | Training/serving skew; the model underperforms and nobody knows why |
| Loading unsigned pickled models | **Remote code execution by design** |

---

## 17.13 Chapter checklist

- [ ] Training and serving are separated by node pool or cluster.
- [ ] GPU quota, gang scheduling and queueing in place (Ch. 16).
- [ ] Pipelines are declarative, digest-pinned, with `podGC` and TTL set.
- [ ] Every run records image digest, dataset version, code commit, seeds, hardware and metrics.
- [ ] Checkpointing is frequent, atomic, includes optimizer/RNG state, and auto-resumes.
- [ ] A model registry is the source of truth; artefacts are signed and verified at admission.
- [ ] Promotion is a GitOps pull request with eval gates and recorded approval.
- [ ] Model artefacts live outside container images.
- [ ] Serving has a generous `startupProbe`; autoscaling uses concurrency or queue depth.
- [ ] LLM services measure time-to-first-token and inter-token latency, not request duration.
- [ ] Canary rollout with automatic rollback on SLO regression (Ch. 06 §6.8).
- [ ] Drift, skew and prediction distribution are monitored with owned alerts and runbooks.
- [ ] Delayed ground-truth join exists so accuracy degradation is detectable.
- [ ] Notebooks run sandboxed; unsigned models cannot load; egress is default-deny.
- [ ] Cost tracked per run and per 1k inferences, attributed per team.
- [ ] Checkpoint and artefact buckets have lifecycle policies.

**Next:** [Chapter 18 — Debugging Distributed Systems](18-debugging-distributed-systems.md)
