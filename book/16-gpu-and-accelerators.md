# Chapter 16 — GPU and Accelerated Computing

> **Objective:** run GPUs on Kubernetes without wasting them. A GPU node costs 10–40× a CPU
> node, cannot be oversubscribed by default, and fails in ways CPUs do not. The engineering
> problem is not "make a GPU pod start" — it is **utilisation, isolation and failure handling**.

---

## 16.1 Why GPUs break the normal model

| | CPU | **GPU** |
|---|---|---|
| Compressible | Yes — exceed your share and you run slower | **No** — you get the device or you do not |
| Fractional requests | `100m` is fine | **Integers only.** No `0.5` |
| Overcommit | Routine | **Forbidden** — `requests` must equal `limits` |
| Oversubscription | The default | Only via explicit sharing (§16.4) |
| Cost per node | $ | **$$$$** — idle time is the dominant waste |
| Driver coupling | None | **Kernel-module coupled.** Driver/toolkit/kernel must align |
| Failure modes | Crash, throttle | **XID errors, ECC faults, falling off the bus, thermal throttling** |

```yaml
# The only valid shape. You cannot ask for a fraction, and you must not set them differently.
resources:
  limits:
    nvidia.com/gpu: 2       # requests is auto-set to match; extended resources are integers
```

> **The consequence that governs everything else:** a GPU allocated to a pod is **unavailable to
> everyone else**, whether or not that pod is using it. A Jupyter notebook idling overnight on
> an 8-GPU node is burning real money. Utilisation management (§16.7) is not an optimisation
> here — it is the core of the job.

---

## 16.2 How a GPU reaches a container

```mermaid
flowchart TB
    subgraph NODE["GPU node"]
        DRV["NVIDIA kernel driver<br/>(must match the running kernel)"]
        TK["Container toolkit<br/>injects devices + libs into the container"]
        DP["Device plugin (DaemonSet)<br/>gRPC to kubelet device-manager"]
        KUBELET["kubelet"]
        CRI["containerd + nvidia runtime"]
        POD["Pod"]
        DP -->|"1. Register: nvidia.com/gpu"| KUBELET
        DP -->|"2. ListAndWatch: healthy device IDs"| KUBELET
        KUBELET -->|"3. Allocate(deviceIDs)"| DP
        DP -->|"4. Return env + device nodes + mounts"| KUBELET
        KUBELET --> CRI --> TK --> DRV
        CRI --> POD
    end
    API["kube-apiserver"] -->|"Node.status.capacity:<br/>nvidia.com/gpu: 8"| KUBELET
    SCHED["Scheduler<br/>treats it as an opaque integer resource"] --> API
```

**Key insight:** the scheduler knows only a **count**. It does not know about NVLink topology,
GPU model differences, memory size, or whether two GPUs are on the same PCIe switch. Anything
topology-aware must come from **node labels plus affinity** (§16.5), or from a
topology-aware scheduler plugin.

### Install it with the GPU Operator, not by hand

Hand-installing drivers across a fleet produces exactly the node drift Ch. 02 §2.7 warns about,
and a kernel upgrade then breaks GPUs on a random subset of nodes.

```mermaid
flowchart LR
    GO["GPU Operator"] --> A["Driver (containerised, kernel-matched)"]
    GO --> B["Container toolkit"]
    GO --> C["Device plugin"]
    GO --> D["DCGM exporter (metrics)"]
    GO --> E["Node Feature Discovery + GPU Feature Discovery (labels)"]
    GO --> F["MIG manager"]
    GO --> G["Node health / validator"]
```

The operator reconciles all of it per node — which is, not coincidentally, exactly the pattern
from Ch. 15. It also pins the driver version as **data in Git**, so a GPU driver upgrade becomes
a reviewable, progressively rolled-out change (Ch. 14 §14.3) rather than an SSH session.

---

## 16.3 Node labelling and scheduling

GPU Feature Discovery labels nodes automatically:

```
nvidia.com/gpu.product = NVIDIA-A100-SXM4-80GB
nvidia.com/gpu.memory  = 81920
nvidia.com/gpu.count   = 8
nvidia.com/mig.capable = true
nvidia.com/cuda.driver.major = 550
```

```yaml
# Reserve GPU nodes — nothing lands there by accident (Ch. 08 §8.4)
# kubectl taint nodes gpu-01 nvidia.com/gpu=present:NoSchedule
spec:
  tolerations:
  - { key: nvidia.com/gpu, operator: Exists, effect: NoSchedule }
  nodeSelector:
    nvidia.com/gpu.product: NVIDIA-A100-SXM4-80GB    # ask for the model you benchmarked
  containers:
  - name: train
    resources:
      limits: { nvidia.com/gpu: 8, memory: 512Gi, cpu: "64" }
```

> **The GPU Operator tolerates the taint itself**, so you can taint every GPU node without
> blocking the driver DaemonSet. Always taint them: a CPU-only pod scheduled onto a GPU node
> can occupy the CPU/memory that a GPU pod needs, stranding GPUs that nothing can reach.

**Size the CPU and memory requests too.** A classic failure is 8 GPUs sitting idle because the
data loader is CPU-starved. Rule of thumb: **4–8 CPU cores and 64–128 GB RAM per GPU** for
training with meaningful preprocessing — then measure, because it is workload-specific.

---

## 16.4 Sharing a GPU — four mechanisms, very different guarantees

```mermaid
flowchart TB
    EX["EXCLUSIVE<br/>1 pod : 1 GPU"] --> TS["TIME-SLICING<br/>context-switch between processes"]
    TS --> MPS["MPS<br/>concurrent kernels, one scheduler"]
    MPS --> MIG["MIG<br/>hardware partition"]
    EX -.-> I1["isolation: total · utilisation: often poor"]
    MIG -.-> I2["isolation: hardware · utilisation: good"]
```

| | **Exclusive** | **Time-slicing** | **MPS** | **MIG** |
|---|---|---|---|---|
| Memory isolation | Full | **None** | None | **Hardware-enforced** |
| Fault isolation | Full | **None — one crash can kill all** | Weak | **Full** |
| Performance predictability | Full | **Poor** — noisy neighbours | Medium | **Full** |
| Overhead | — | Context-switch cost | Low | Slight capacity loss |
| Hardware needed | Any | Any | Volta+ | **A100 / H100 / H200 class** |
| Good for | Training, production inference | Dev, notebooks, bursty low-stakes inference | Many small same-user kernels | **Multi-tenant inference, shared research** |

### Time-slicing — cheap, and dangerous if you forget what it is

```yaml
# Device plugin config: advertise each physical GPU as 4 schedulable "GPUs"
version: v1
sharing:
  timeSlicing:
    resources:
    - name: nvidia.com/gpu
      replicas: 4
```

The node now advertises `nvidia.com/gpu: 32` on an 8-GPU box. **Nothing is actually
partitioned.** All four pods share the same memory space: one pod allocating too much VRAM
causes CUDA OOM in the *other three*, and a crash can take out everyone on that device.

> **Use time-slicing for notebooks and dev. Never for production inference, and never across
> tenant boundaries.** It is an oversubscription trick, not an isolation mechanism.

### MIG — the real answer for shared production GPUs

MIG partitions the hardware: dedicated SMs, dedicated L2 slices, dedicated memory, dedicated
memory bandwidth. Up to **7 instances** per GPU.

```
A100 80GB profiles          instances    advertised as
  1g.10gb                      7         nvidia.com/mig-1g.10gb
  2g.20gb                      3         nvidia.com/mig-2g.20gb
  3g.40gb                      2         nvidia.com/mig-3g.40gb
  7g.80gb                      1         nvidia.com/mig-7g.80gb
```

```yaml
resources:
  limits:
    nvidia.com/mig-1g.10gb: 1       # a genuinely isolated slice
```

**Trade-offs to plan for:** profiles are **fixed at partition time** (changing them drains the
GPU), a MIG slice has no NVLink to its siblings (so no multi-slice training), and mixed profiles
fragment capacity. Most teams standardise on **one or two profiles per node pool** and schedule
accordingly.

### Choosing

| Workload | Mechanism |
|---|---|
| Multi-GPU training | **Exclusive**, whole GPUs, NVLink-aware placement |
| Production inference, multi-tenant | **MIG** |
| Production inference, single tenant, small models | MIG or exclusive + batching |
| Notebooks / dev / experimentation | **Time-slicing** (with culling, §16.7) |
| CI running GPU tests | Time-slicing |

---

## 16.5 Multi-GPU and multi-node training

### Gang scheduling — the deadlock you will otherwise hit

A 32-GPU job needs **all 32 at once**. Default Kubernetes scheduling is per-pod: it will
happily place 24 pods, leave 8 Pending, and those 24 will sit there holding GPUs and waiting
forever. Two such jobs deadlock each other permanently.

```mermaid
flowchart TB
    subgraph BAD["Without gang scheduling"]
        J1["Job A wants 32<br/>gets 24, waits"] --- J2["Job B wants 32<br/>gets 8, waits"]
        J1 --- D["DEADLOCK — 32 GPUs held, zero progress"]
        J2 --- D
    end
    subgraph GOOD["With gang scheduling / queueing"]
        Q["Queue"] --> ADM{"Are all 32 available?"}
        ADM -->|"no"| WAIT["Job stays SUSPENDED<br/>holding nothing"]
        ADM -->|"yes"| RUN["Admit all 32 pods together"]
    end
```

**Solution: an admission-time queue.** Kueue is the Kubernetes-native answer — it keeps Jobs
`suspend: true` until the full allocation is available, then releases them.

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata: { name: research-a100 }
spec:
  namespaceSelector: {}
  cohort: gpu-pool                        # queues in a cohort can borrow from each other
  resourceGroups:
  - coveredResources: ["cpu", "memory", "nvidia.com/gpu"]
    flavors:
    - name: a100-80gb
      resources:
      - { name: "nvidia.com/gpu", nominalQuota: 64, borrowingLimit: 32, lendingLimit: 16 }
      - { name: "cpu",            nominalQuota: 512 }
      - { name: "memory",         nominalQuota: 8Ti }
  preemption:
    reclaimWithinCohort: Any              # take back lent capacity when the owner needs it
    withinClusterQueue: LowerPriority
```

This is the enterprise answer to "how do six teams share 200 GPUs fairly": guaranteed quota per
team, **borrowing** of idle capacity, and **reclaim** when the owner comes back. It converts a
Slack argument into a policy object.

### The training job itself

```yaml
apiVersion: kubeflow.org/v1
kind: PyTorchJob
metadata: { name: llm-pretrain }
spec:
  runPolicy:
    suspend: true                        # Kueue flips this to false on admission
    backoffLimit: 3
  pytorchReplicaSpecs:
    Master:
      replicas: 1
      template: { spec: *gpuPodSpec }
    Worker:
      replicas: 15
      template:
        spec:
          tolerations: [{ key: nvidia.com/gpu, operator: Exists, effect: NoSchedule }]
          containers:
          - name: pytorch
            resources:
              limits: { nvidia.com/gpu: 8, cpu: "48", memory: 512Gi }
            volumeMounts:
            - { name: shm, mountPath: /dev/shm }     # default 64Mi SHM breaks NCCL/DataLoader
            - { name: ckpt, mountPath: /checkpoints }
          volumes:
          - name: shm
            emptyDir: { medium: Memory, sizeLimit: 64Gi }
          - { name: ckpt, persistentVolumeClaim: { claimName: checkpoints } }
```

> **The `/dev/shm` trap:** Kubernetes gives a container **64 MiB** of shared memory by default.
> PyTorch DataLoader workers and NCCL both need far more. The symptom is a cryptic
> `Bus error (core dumped)` or a NCCL hang, usually blamed on the network. Always mount a
> memory-backed `emptyDir` at `/dev/shm`.

### Interconnect

| Scope | Technology | Matters because |
|---|---|---|
| Within a node | **NVLink / NVSwitch** | 10–20× PCIe bandwidth for all-reduce |
| Between nodes | **InfiniBand / RoCE with GPUDirect RDMA** | Without it, multi-node training is network-bound and scales terribly |
| Kubernetes plumbing | Multus + SR-IOV / RDMA device plugin | Secondary high-speed NICs attached to the pod |

**Place multi-GPU pods on topologically close GPUs.** Requesting 8 GPUs that land across two
PCIe switches with no NVLink can halve throughput versus 8 NVLink-connected GPUs — for identical
cost. Use whole-node allocation (`nvidia.com/gpu: 8` on an 8-GPU node) for big jobs; it is the
simplest way to guarantee locality.

### Survive interruption, because you will be interrupted

| Risk | Control |
|---|---|
| Spot reclamation (Ch. 08 §8.5) | **Checkpoint every N steps** to object storage; resume automatically |
| A single GPU fails mid-run | Elastic training, or fail fast and restart from checkpoint |
| Node drain during maintenance | Long `terminationGracePeriodSeconds` + a `preStop` that checkpoints |
| Job silently hangs (NCCL) | A watchdog on step-rate; kill and restart — **hung jobs burn GPUs for days** |

> **A 3-day training run with no checkpointing is a 3-day bet that nothing in a distributed
> system fails.** Checkpoint frequently enough that losing the interval is cheaper than the
> checkpoint cost — usually every 10–30 minutes.

---

## 16.6 Observability: GPU utilisation lies

DCGM exporter is the standard source. The crucial subtlety:

| Metric | What it really means |
|---|---|
| `DCGM_FI_DEV_GPU_UTIL` | **% of time *any* kernel was resident.** A single tiny kernel reads 100% |
| **`DCGM_FI_PROF_GR_ENGINE_ACTIVE`** | **Fraction of the graphics/compute engine actually busy. The honest number** |
| `DCGM_FI_PROF_PIPE_TENSOR_ACTIVE` | Tensor-core utilisation — the number that matters for training |
| `DCGM_FI_DEV_FB_USED` / `_FREE` | Framebuffer (VRAM) used/free — sizing and OOM prediction |
| `DCGM_FI_DEV_POWER_USAGE` | Real work proxy; idle GPUs draw far less |
| `DCGM_FI_DEV_GPU_TEMP` | Thermal throttling precursor |
| `DCGM_FI_DEV_XID_ERRORS` | **Hardware/driver faults — alert on these** |
| `DCGM_FI_DEV_ECC_DBE_VOL_TOTAL` | Double-bit ECC errors → the GPU is failing |

> **`GPU_UTIL` at 95% with `PIPE_TENSOR_ACTIVE` at 8% means your expensive accelerator is
> doing almost nothing useful** — typically starved by the data loader or bottlenecked on
> host-to-device copies. Teams celebrate the first number and ship the second. Always chart
> both, side by side.

```promql
# Idle-but-allocated GPUs — the single most valuable GPU query you can write
count(DCGM_FI_DEV_GPU_UTIL < 5) by (namespace, pod, Hostname)

# Fleet efficiency: allocated vs actually working
sum(kube_pod_container_resource_requests{resource="nvidia_com_gpu"})
avg(DCGM_FI_PROF_GR_ENGINE_ACTIVE)

# Hardware faults
increase(DCGM_FI_DEV_XID_ERRORS[1h]) > 0
```

```yaml
- alert: GPUHardwareFault
  expr: increase(DCGM_FI_DEV_XID_ERRORS[10m]) > 0
  labels: { severity: critical }
  annotations:
    summary: "XID error on {{ $labels.Hostname }} GPU {{ $labels.gpu }} — cordon and investigate"

- alert: GPUAllocatedButIdle
  expr: avg_over_time(DCGM_FI_DEV_GPU_UTIL[2h]) < 5
  for: 2h
  labels: { severity: ticket }
  annotations:
    summary: "GPU idle for 2h while allocated — reclaim it"
```

### XID errors — the ones you will meet

| XID | Meaning | Action |
|---|---|---|
| 13 | Graphics engine exception (often a bad kernel in user code) | Usually the application's fault |
| 31 | GPU memory page fault | Application bug — illegal memory access |
| 48 | **Double-bit ECC error** | **Hardware. Cordon the node, RMA the GPU** |
| 63 / 64 | ECC row remapping (pending / failed) | Drain and reboot; if failed, replace |
| 79 | **GPU has fallen off the bus** | **Hardware/thermal. Node is dead for GPU work — cordon it** |

**Automate the response:** a node-problem-detector rule that watches for XID 48/63/64/79 and
taints the node `gpu-unhealthy=true:NoSchedule` turns a silent corruption source into an
ordinary, auditable node replacement (Ch. 02 §2.7).

---

## 16.7 Cost and utilisation control

GPUs are usually the largest single line item in an ML platform's bill, and typical fleet
utilisation at organisations that do not actively manage it is **15–30%**.

| Lever | Typical effect |
|---|---|
| **Cull idle notebooks** (no kernel activity for N hours) | Often the single biggest win |
| **Quota via Kueue with borrowing** (§16.5) | Idle team capacity becomes someone's throughput |
| **MIG for inference** | 2–7× more workloads per GPU |
| **Right-size the model to the GPU** | Stop running a 7B model on an 80 GB card |
| **Spot/preemptible + checkpointing** | 60–80% on interruptible training |
| **Scale inference to zero when idle** (Ch. 07 §7.8) | Large for bursty internal services |
| **Chargeback per team, per run** | Behaviour changes once the number is visible |
| **Queue instead of over-provision** | Higher utilisation; jobs wait instead of GPUs waiting |

```yaml
# Notebook culling — the simplest high-value policy on any research cluster
cull:
  enabled: true
  idleTimeoutSeconds: 7200      # 2h with no kernel activity
  cullInterval: 300
```

> **Make queueing culturally acceptable.** The instinct is to buy enough GPUs that nobody ever
> waits, which guarantees low utilisation. A queue with fair-share quota and visible wait times
> is both cheaper and fairer — and Kueue makes the wait explainable, which is what people
> actually object to.

---

## 16.8 GPU failure-mode table

| Symptom | Likely cause | Action |
|---|---|---|
| Pod Pending, GPUs "available" | Missing toleration, or the device plugin is down | `kubectl describe node` — is `nvidia.com/gpu` in allocatable? |
| `nvidia.com/gpu` absent from allocatable | Driver/toolkit/plugin mismatch after a kernel upgrade | Check the GPU Operator pods on that node |
| `CUDA error: no CUDA-capable device` | Toolkit not injecting devices; wrong runtimeClass | Verify the nvidia container runtime is default |
| `CUDA out of memory` | Model too big, batch too big, or **a time-slicing neighbour** | Check `FB_USED`; move to MIG or exclusive |
| `Bus error` / NCCL hang on startup | **`/dev/shm` too small** | Mount a memory-backed `emptyDir` (§16.5) |
| Multi-node training very slow | No RDMA; traffic on the default CNI | Check Multus/SR-IOV and NCCL topology detection |
| Throughput halved for no reason | Thermal throttling, or non-NVLink GPU placement | `GPU_TEMP`, `SM_CLOCK`; pin to whole nodes |
| Job hangs forever at 0% progress | NCCL rendezvous failure | Step-rate watchdog; kill and restart |
| Random corruption / crashes on one node | **ECC / XID 48** | Cordon, drain, RMA |
| GPU disappears mid-run | **XID 79, fallen off the bus** | Cordon the node; it needs a power cycle |

---

## 16.9 Chapter checklist

- [ ] GPU Operator manages drivers, toolkit, plugin, DCGM, NFD and MIG — **no hand-installed drivers**.
- [ ] Driver version pinned in Git and rolled out progressively.
- [ ] GPU nodes tainted; only GPU workloads land there.
- [ ] CPU and memory sized per GPU so data loading never starves the device.
- [ ] Sharing strategy chosen per workload: exclusive / MIG / time-slicing, with isolation understood.
- [ ] **Time-slicing never crosses a tenant boundary.**
- [ ] Gang scheduling / queueing (Kueue) in place — no partial-allocation deadlocks.
- [ ] Quota per team with borrowing and reclaim.
- [ ] `/dev/shm` sized for every training pod.
- [ ] Multi-GPU jobs are topology-aware (whole nodes or NVLink-aware placement).
- [ ] RDMA/GPUDirect configured for multi-node training, and verified by benchmark.
- [ ] Checkpointing frequent enough to survive spot reclamation and node drain.
- [ ] A hang watchdog kills stalled jobs.
- [ ] DCGM metrics scraped; **both `GPU_UTIL` and `GR_ENGINE_ACTIVE`/`PIPE_TENSOR_ACTIVE` charted**.
- [ ] XID 48/63/64/79 auto-taint the node; alerts page.
- [ ] Idle-GPU detection and notebook culling are active.
- [ ] GPU cost attributed per team and per run.

**Next:** [Chapter 17 — MLOps on Kubernetes](17-mlops-on-kubernetes.md)
