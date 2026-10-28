# Chapter 26 — Inference at Scale

> **Objective:** Chapter 17 §17.7 introduces model serving. This chapter is the depth: why
> adding replicas is usually the *wrong* first move, how to compute what fits on a GPU, which
> signal to autoscale on, and how routing decisions beat capacity decisions for LLM workloads.

---

## 26.1 Decide which problem you have

```mermaid
flowchart TD
    Q{"What are you serving?"}
    Q -->|"small model, fixed-size output,<br/>high QPS"| CLASSIC["CLASSIC ML<br/>ranking · fraud · embeddings · vision"]
    Q -->|"generative, variable-length output"| LLM["LLM / GENERATIVE"]
    CLASSIC --> C1["Bottleneck is often CPU preprocessing,<br/>not the model. Scale with replicas."]
    LLM --> L1["Bottleneck is GPU memory and batch efficiency.<br/>Fix the replica BEFORE adding replicas."]
```

| | **Classic ML** | **LLM / generative** |
|---|---|---|
| Model size | MB – low GB | 14 GB (7B) → 140 GB+ (70B) at fp16 |
| Latency | 5–50 ms, roughly **fixed** | Seconds, **proportional to output length** |
| Primary bottleneck | CPU preprocessing, I/O | **GPU memory, then batch efficiency** |
| Cold start | Seconds | **Minutes** |
| Natural scaling unit | Replicas | **Batch efficiency first**, then replicas |
| Useful SLI | Request latency | **TTFT and inter-token latency** |

> Treating an LLM like a classic model — "it's slow, add replicas" — multiplies your GPU bill
> without improving throughput, because each new replica is just as inefficient as the first.

---

## 26.2 The efficiency ladder — climb it in order

```mermaid
flowchart LR
    S1["1 · Continuous batching<br/>often 10-20x"] --> S2["2 · Right-size model to GPU<br/>quantisation"]
    S2 --> S3["3 · Tune batch and context limits"] --> S4["4 · Tensor parallelism<br/>ONLY if it doesn't fit"]
    S4 --> S5["5 · Horizontal replicas"] --> S6["6 · Multi-model serving<br/>if many small models"]
```

**1 — Continuous batching.** The largest single win. Naive serving runs one forward pass per
request; continuous batching lets sequences join and leave a running batch every decode step, so
the GPU is never idle waiting for the slowest request to finish. If you are not doing this,
nothing else on this list matters yet.

**2 — Right-size the model to the GPU.** A 7B model alone on an 80 GB card wastes most of it.
Options: a bigger batch, MIG partitioning (Ch. 16 §16.4), multi-model serving, or quantisation.

| Precision | Memory vs fp16 | Trade-off |
|---|---|---|
| fp16/bf16 | 1× | Baseline quality |
| fp8 | ~0.5× | Small quality impact on most models; needs recent hardware |
| int8 | ~0.5× | Usually acceptable; **measure on your evals** |
| int4 | ~0.25× | Noticeable degradation on harder tasks |

> **Never adopt quantisation on vibes.** Run your evaluation set at each precision and decide
> with numbers. The memory saved buys batch size, which buys throughput — often a better trade
> than the quality costs, but only if you measured.

**3 — Tune the limits.** Maximum batch size and maximum context both consume KV cache (§26.3).
Advertising a 128k context you rarely use silently reserves memory that could have served
concurrency.

**4 — Tensor parallelism is a fitting technique, not a throughput technique.** It splits one
model across GPUs so a 70B fits — and adds cross-GPU communication on every forward pass. It
needs NVLink and whole-node allocation (Ch. 16 §16.5). Use it when the model does not fit, not
to make a model that fits go faster.

**5 — Replicas** once a single replica is genuinely saturated (batch full, queue growing).

**6 — Multi-model serving** when you have many small models: one server holding many models beats
one pod per model, which strands GPU memory across dozens of mostly-idle pods.

---

## 26.3 Capacity math

```
Weights   = params × bytes/param           fp16 = 2 bytes
            7B ≈ 14 GB · 13B ≈ 26 GB · 70B ≈ 140 GB

KV cache  ≈ 2 (K and V) × layers × kv_heads × head_dim × seq_len × batch × bytes

Total     = weights + KV cache + activations + fragmentation headroom (10-15%)
```

**Worked example — 7B, fp16, on one 80 GB GPU:**

```
Weights                                        14 GB
Activations + runtime overhead               ~  4 GB
Headroom (fragmentation, spikes)             ~  8 GB
                                              ───────
Available for KV cache                        ~54 GB

If this model's KV cache costs ~0.5 MB per 1k tokens per sequence:
  4k context  → ~2 MB/seq   → ~27,000 sequences' worth (batch-limited long before this)
  32k context → ~16 MB/seq  → ~3,400 concurrent sequences
  128k context → ~64 MB/seq → ~840 concurrent sequences
```

> **Size for the KV cache, not the weights.** The cache scales with **batch × context**, so it —
> not the model — decides your concurrency. A 128k-context deployment may spend more VRAM on
> cache than on the model it is serving.

**GPU OOM is a hard crash, not graceful degradation.** Leave 10–15% headroom, and cap maximum
context and batch so the server rejects or queues rather than dying. A crashed replica takes
minutes to reload (§26.5) — far worse than a queued request.

---

## 26.4 Autoscale on the right signal

> **Never autoscale inference on GPU utilisation.** It reads near 100% whenever any kernel is
> resident, including a tiny one (Ch. 16 §16.6). You will scale out a GPU that is idle and fail
> to scale one that is saturated.

| Signal | Good for | Why |
|---|---|---|
| **Queue depth / pending requests** | Everything | Directly measures unserved demand |
| **Running batch ÷ max batch** | LLM | True saturation of the serving loop |
| **Pending tokens** | LLM | Accounts for request *size*, not just count |
| **Concurrency** | Classic ML | Closest proxy to user-visible saturation |
| `GR_ENGINE_ACTIVE` | Capacity planning | Honest utilisation, but too lagging to scale on |
| ~~GPU utilisation~~ | Nothing | Lies (Ch. 16 §16.6) |

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata: { name: llm-serving }
spec:
  scaleTargetRef: { name: llm-server }
  minReplicaCount: 2          # NEVER 0 for interactive — see §26.5
  maxReplicaCount: 24
  cooldownPeriod: 600         # model load is expensive; scale down slowly
  advanced:
    horizontalPodAutoscalerConfig:
      behavior:
        scaleUp:
          stabilizationWindowSeconds: 0
          policies: [{ type: Pods, value: 4, periodSeconds: 60 }]   # bounded by node supply
        scaleDown:
          stabilizationWindowSeconds: 900                            # 15 min — reloads are costly
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus.monitoring:9090
      query: sum(vllm_num_requests_waiting)      # queued, not running
      threshold: "8"
```

**The asymmetry is sharper than Chapter 7 §7.6's default:** scale up fast because queued
requests are user pain; scale down *very* slowly because every scale-up pays minutes of model
load. A 15-minute scale-down window is reasonable here.

---

## 26.5 Cold start is the dominant operational problem

```
Schedule pod                    1-30 s   (longer if a node must be provisioned, Ch. 21 §21.4.2)
Pull image (multi-GB)           0-5 min  (0 if pre-pulled into the node image)
Download weights                0-10 min (0 if cached on local NVMe)
Load weights into GPU           30 s-5 min
───────────────────────────────────────
First request served            1-20 minutes
```

| Control | Why |
|---|---|
| **`startupProbe` with a large `failureThreshold`** | Without it the kubelet kills the pod mid-load and restart-loops forever. **The #1 serving bug** (Ch. 6 §6.3) |
| **`minReplicaCount ≥ 2`** for interactive | Scale-to-zero means the first user after idle waits the full cold start |
| **Weights cached on local NVMe**, not fetched from object storage per start | Removes the largest variable term |
| **Images pre-pulled into the node image** | Ch. 21 §21.4.2 |
| **Balloon pods** (Ch. 7 §7.9) | So scale-up does not also wait for a GPU node |
| Separate "model loaded" readiness from "accepting traffic" | Lets you warm a replica before routing to it |

```yaml
startupProbe:
  httpGet: { path: /health, port: 8000 }
  periodSeconds: 10
  failureThreshold: 120        # allow 20 minutes to load a large model
readinessProbe:
  httpGet: { path: /health, port: 8000 }
  periodSeconds: 5
  failureThreshold: 3
livenessProbe:
  httpGet: { path: /health, port: 8000 }
  periodSeconds: 30
  failureThreshold: 10         # generous: a loaded model under heavy batch may be slow to answer
```

> Scale-to-zero is right for **batch**, internal tools and genuinely bursty low-stakes
> inference. It is wrong for anything a human is waiting on.

---

## 26.6 Routing beats capacity

Round-robin is the wrong default for LLM serving, and fixing routing often beats adding GPUs.

```mermaid
flowchart TB
    REQ["Request (with a system prompt / RAG context)"]
    R["Router"]
    R -->|"prefix-aware: same prompt prefix<br/>→ same replica"| A["Replica A<br/>KV cache already holds the prefix"]
    R -->|"queue-aware: fewest pending tokens"| B["Replica B"]
    A --> FAST["TTFT drops sharply — prefix is not recomputed"]
```

| Pattern | Win |
|---|---|
| **Prefix-aware routing** | Chat and RAG workloads share long system prompts. Routing by prefix hash lets the replica reuse its KV cache instead of recomputing — a large TTFT improvement for free |
| **Queue-depth-aware balancing** | A replica halfway through a 4,000-token generation is busy in a way least-connections cannot see |
| **Separate fast and slow pools** | Short interactive requests and long batch generations on the same replica make interactive latency hostage to the long ones |
| **Disaggregated prefill/decode** | Prefill is compute-bound, decode is memory-bandwidth-bound. Splitting them onto differently-shaped hardware improves utilisation — newer, more complex, worth knowing about |

**The "separate pools" one is the easiest to adopt and routinely overlooked.** If a single
deployment serves both a chat UI and a nightly summarisation job, the chat users wait behind
the batch. Two deployments with different limits and autoscaling cost nothing extra and fix it.

---

## 26.7 Degrade instead of failing

Under saturation (Ch. 13 §13.5), in order of preference:

1. **Queue**, with a bounded depth and a wait-time cap.
2. **Shed cheaply** — reject with a clear retry signal rather than timing out.
3. **Cap `max_tokens`** — shorter answers for everyone beats failures for some.
4. **Fall back to a smaller/faster model** for the overflow.
5. **Disable optional enrichment** — reranking, extra retrieval passes.

```yaml
# Admission control at the server, before the GPU is committed
max_num_seqs: 256              # concurrent sequences
max_model_len: 8192            # cap context: directly caps KV cache per sequence
max_num_batched_tokens: 16384  # bounds per-step work → bounds inter-token latency
```

> **Capping maximum context is the highest-leverage knob you have.** It bounds KV cache per
> sequence, which raises achievable concurrency, which improves throughput and latency
> simultaneously. Advertise the context you actually need, not the maximum the model supports.

---

## 26.8 SLIs and cost

```promql
# The two that reflect user experience
histogram_quantile(0.99, sum by (le,model) (rate(llm_time_to_first_token_seconds_bucket[5m])))
histogram_quantile(0.99, sum by (le,model) (rate(llm_inter_token_latency_seconds_bucket[5m])))

# Saturation — scale on this (§26.4)
sum by (model) (vllm_num_requests_waiting)
sum by (model) (vllm_num_requests_running) / sum by (model) (vllm_max_num_seqs)

# KV cache pressure — the OOM early warning
avg by (pod) (vllm_gpu_cache_usage_perc)

# Unit economics, per tenant
sum by (tenant) (rate(llm_tokens_total[1h])) * on() group_left() cost_per_1k_tokens
```

| SLI | Why not the obvious alternative |
|---|---|
| **TTFT** | Request duration scales with output length — a long answer is not a slow service |
| **Inter-token latency** | What "feels slow" actually is, for streaming |
| Queue wait time | Separates "we are saturated" from "the model is slow" |
| **Cost per 1k tokens, per tenant** | Catches a retry loop before the invoice does |

**Cost levers**, roughly in order: continuous batching → right-sizing model to hardware →
context caps → MIG for small models (Ch. 16 §16.4) → spot for **batch** inference only →
Graviton for CPU inference. Note that batching improves cost *and* latency simultaneously,
which is rare.

---

## 26.9 Failure modes

| Symptom | Cause | Action |
|---|---|---|
| Pod restart-loops before serving | No `startupProbe`, or threshold too low | §26.5 |
| CUDA OOM under load | KV cache exceeded free VRAM | §26.3 — cap `max_model_len`/batch, add headroom |
| Throughput poor, GPU "100% utilised" | Naive batching; `GPU_UTIL` misleading | §26.2 — continuous batching; chart `GR_ENGINE_ACTIVE` |
| Autoscaler flaps | Scaling on GPU utilisation | §26.4 — scale on queue depth |
| Scale-up does nothing for minutes | Cold start dominating | §26.5 — balloon pods, cached weights |
| TTFT fine, inter-token latency bad | Batch too large; per-step work too high | Lower `max_num_batched_tokens` |
| Interactive latency degrades at night | Batch jobs sharing the deployment | §26.6 — separate pools |
| p99 far worse than p50 | Long generations blocking short ones | §26.6 + cap `max_tokens` |
| Cost per token rising, traffic flat | Retry loop, or batch efficiency dropped | §26.8 — check queue and batch occupancy |
| First request after idle times out | Scale-to-zero on an interactive path | §26.5 — `minReplicaCount ≥ 2` |

---

## 26.10 Chapter checklist

- [ ] Workload classified: classic ML vs generative — they scale differently.
- [ ] **Continuous batching enabled** before any capacity is added.
- [ ] Model right-sized to the GPU; quantisation decided against measured eval results.
- [ ] **Capacity computed from weights + KV cache**, with 10–15% headroom.
- [ ] `max_model_len` and batch limits capped deliberately, not left at the model maximum.
- [ ] Tensor parallelism used only where the model does not fit, with NVLink.
- [ ] **Autoscaling on queue depth or batch occupancy — never GPU utilisation.**
- [ ] Fast scale-up, slow scale-down (10–15 minute window).
- [ ] `startupProbe` sized for the real load time; `minReplicaCount ≥ 2` for interactive.
- [ ] Weights cached on local NVMe; images pre-pulled; balloon pods for node headroom.
- [ ] Prefix-aware and queue-aware routing evaluated.
- [ ] **Interactive and batch traffic served by separate deployments.**
- [ ] Degradation path defined: queue → shed → cap tokens → fallback model.
- [ ] **TTFT and inter-token latency** are the SLIs; request duration is not.
- [ ] KV cache usage monitored as an OOM early warning.
- [ ] Cost per 1k tokens tracked per tenant.

**Next:** [Appendix A — Reference Architectures and Sizing](A-reference-architectures.md)
