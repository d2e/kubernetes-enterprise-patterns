# Chapter 18 — Debugging Distributed Systems

> **Objective:** diagnose failures that are *not* in Appendix B. Runbooks solve the fifteen
> problems you have already had; this chapter is the method for the sixteenth — where the
> symptom and the cause are three layers apart and nobody has written it down yet.

---

## 18.1 Debugging is hypothesis testing, not searching

The instinct under pressure is to *look at things*: tail some logs, open a dashboard, describe a
pod. That is searching, and on a system with twelve layers it is close to random. The method
that actually converges:

```mermaid
flowchart TB
    S["Symptom"] --> C{"What CHANGED?<br/>deploys · config · policy · certs · infra · traffic"}
    C -->|"something did"| REV["Revert or disable it.<br/>Fastest possible falsification"]
    C -->|"nothing did"| L["Which LAYER?<br/>bisect the request path (§18.3)"]
    L --> H["State ONE hypothesis<br/>that could be WRONG"]
    H --> T["Run the CHEAPEST test<br/>that would falsify it"]
    T --> R{"Falsified?"}
    R -->|"yes"| N["Good. The space just halved.<br/>Next hypothesis"]
    R -->|"no"| D["Narrow further — or you have it"]
    N --> H
    D --> F["Confirm by making it<br/>appear and disappear on demand"]
```

Four disciplines carry almost all the weight:

| Discipline | In practice |
|---|---|
| **"What changed?" first, always** | The large majority of incidents follow a change. Check deploys, config, policy, certificates, node images and traffic shape *before* theorising |
| **State a falsifiable hypothesis** | "The pod is unhealthy" is not one. "Requests fail because kube-proxy on node-7 has stale endpoints" is |
| **Run the cheapest falsifying test** | A 2-second `kubectl get endpointslices` that eliminates a whole layer beats a 20-minute packet capture that might confirm one |
| **Bisect, don't guess** | Halve the search space each step. Twelve layers is four tests, not twelve |

> **The confirmation trap:** you will form a hypothesis in the first 30 seconds and then spend
> an hour finding evidence for it. Deliberately ask *"what would prove me wrong?"* and test
> **that**. This single habit is the difference between a 15-minute and a 4-hour incident.

---

## 18.2 Broken, slow, or flaky — three different hunts

Classify the symptom before you touch anything. The three classes have almost nothing in common.

| | **Broken** (fails every time) | **Slow** (works, too late) | **Flaky** (fails sometimes) |
|---|---|---|---|
| Nature | Deterministic | Saturation or a stall | Non-determinism |
| Good news | **Easiest** — you can reproduce at will | Measurable | — |
| Bad news | — | Cause is often far from the symptom | **Hardest. Averages hide it** |
| Usual causes | Config, RBAC, selector, missing dependency, schema | Queueing, throttling, lock contention, N+1, GC, cold cache | One bad replica/node, race, partial rollout, DNS, conntrack, retry storms |
| Technique | Bisect the path; it will stop failing at some layer | Find the **queue**; measure saturation, not utilisation | **Find what is different** about the failures |
| Key question | "Where does it stop working?" | "What is waiting, and on what?" | "What do the failing requests share?" |

**For flaky failures, the whole game is partitioning the population.** Group failures by pod,
node, zone, version, client, time-of-day, request size, upstream. The moment one dimension
separates cleanly — "all 1.4% of failures are on node-7" — you are done searching and can start
diagnosing.

```promql
# Is it one pod? one node? one zone? one version?
sum by (pod)     (rate(http_requests_total{code=~"5.."}[5m]))
sum by (node)    (rate(http_requests_total{code=~"5.."}[5m]))
sum by (version) (rate(http_requests_total{code=~"5.."}[5m]))
```

> **For "slow", measure saturation, not utilisation** (Ch. 12 §12.2). A service at 60% CPU with
> a growing queue is failing; a service at 100% CPU with an empty queue is efficient. Latency
> comes from **waiting**, so find the queue: connection pools, thread pools, work queues,
> CFS throttling, disk I/O, lock contention.

---

## 18.3 Isolate the layer

Bisect the request path. For each layer there is one cheap command that either implicates or
eliminates it.

```mermaid
flowchart TB
    U["1 · Client / user"] --> D["2 · DNS"]
    D --> LB["3 · LB / VIP / gateway"]
    LB --> SVC["4 · Service + EndpointSlice"]
    SVC --> DP["5 · Node dataplane (kube-proxy / eBPF)"]
    DP --> POD["6 · Pod network + container"]
    POD --> PROC["7 · The process itself"]
    PROC --> DEP["8 · Downstream dependency"]
    POD -.-> NODE["9 · Node health (disk, memory, PIDs, kernel)"]
    SVC -.-> CP["10 · Control plane (only if things won't CHANGE)"]
```

| Layer | The one command | Eliminates it if… |
|---|---|---|
| 2 DNS | `kubectl exec -it netshoot -- nslookup svc.ns.svc.cluster.local` | Resolves fast and correctly |
| 3 Gateway | `curl -sv http://<gateway-pod-ip>:8080/path` from inside the cluster | Works → the problem is north of the gateway |
| 4 Endpoints | `kubectl get endpointslices -l kubernetes.io/service-name=<svc>` | **Populated.** Empty here is the single most common root cause |
| 5 Dataplane | `curl http://<ClusterIP>:<port>` from a pod on **each** node | Works from every node → dataplane is fine |
| 6 Pod network | `curl http://<podIP>:<port>` directly, bypassing the Service | Works → Service/dataplane layer is implicated |
| 7 Process | `kubectl exec -- curl localhost:<port>/healthz` | Works → the problem is the network, not the app |
| 8 Dependency | Call the dependency directly from the pod | Works → the app's use of it is the problem |
| 9 Node | `kubectl describe node | sed -n '/Conditions/,/Addresses/p'` | No pressure conditions |
| 10 Control plane | `kubectl get --raw='/readyz?verbose'` | Healthy — and remember it only blocks *change*, not traffic (Ch. 04 §4.7) |

**The trick is to test from the right place.** The same `curl` from your laptop, from a pod in
the same namespace, from a pod on a different node, and from inside the target pod tests four
completely different paths. When results differ, the difference *is* the answer.

```bash
# Same request, four vantage points — the cheapest high-information test in Kubernetes
curl -sv https://app.corp.com/healthz                                  # outside
kubectl exec -n same-ns netshoot -- curl -sv http://svc:8080/healthz   # in-cluster, via Service
kubectl exec -n other-ns netshoot -- curl -sv http://svc.same-ns:8080/healthz  # cross-namespace (NetworkPolicy!)
kubectl exec deploy/app -c app -- curl -sv http://localhost:8080/healthz       # inside the pod
```

---

## 18.4 The toolkit

### `kubectl debug` — the one most people don't know

Modern images are distroless: no shell, no `curl`, no `ps`. `kubectl exec` is useless against
them. **Ephemeral containers** attach a debug container to a *running* pod, sharing its
namespaces.

```bash
# Attach a debug container to a running pod, sharing the target's process namespace
kubectl debug -it pod/checkout-7d9f --image=nicolaka/netshoot --target=app

# Network tools need capabilities the pod does not have — use a profile
kubectl debug -it pod/checkout-7d9f --image=nicolaka/netshoot --target=app --profile=netadmin

# CRASHLOOPING pod? You cannot exec into it. Copy it, override the command, and poke around:
kubectl debug pod/checkout-7d9f --copy-to=checkout-dbg --container=app \
  --image=busybox --set-image=app=busybox -- sh -c 'sleep 1d'
# The copy has the SAME config, mounts, env and secrets — but does not crash.

# Debug the NODE itself: a privileged pod with host namespaces, host fs under /host
kubectl debug node/node-07 -it --image=busybox
chroot /host    # now you are effectively on the node
```

> `--copy-to` is the answer to "the container exits before I can look at it". It reproduces the
> pod's exact environment — mounts, env vars, service account, resolv.conf — without the failing
> entrypoint. Most "it works on my machine" bugs die here.

### When kubectl itself is dead

```bash
# On a control-plane node. The runtime is always available (Ch. 02 §2.1).
sudo crictl pods                           # what's running
sudo crictl ps -a                          # including exited containers
sudo crictl logs --tail 200 <container-id>
sudo crictl inspect <container-id> | jq '.status.exitCode, .info.pid'
sudo journalctl -u kubelet -n 300 --no-pager
```

### Into a pod's network namespace, from the node

When you need `tcpdump` and the pod has no tools and you cannot add an ephemeral container:

```bash
PID=$(sudo crictl inspect $(sudo crictl ps -q --name app) | jq -r .info.pid)
sudo nsenter -t "$PID" -n tcpdump -i any -nn port 8080 -c 200
sudo nsenter -t "$PID" -n ss -tanp                 # sockets as the pod sees them
sudo nsenter -t "$PID" -n iptables -t nat -L -n    # the pod's own view
```

### Evidence you can capture without touching the process

```bash
kubectl logs <pod> --previous                       # the instance that CRASHED — essential
kubectl logs <pod> --since=10m --timestamps -c app
kubectl events --for pod/<pod> --watch              # events scoped to one object
kubectl get pod <pod> -o yaml > /tmp/evidence.yaml  # full spec + status + conditions
kubectl get --raw "/api/v1/nodes/<node>/proxy/metrics/resource"   # kubelet's own view

# Go services: deadlock and leak diagnosis with zero code changes
kubectl port-forward pod/<pod> 6060:6060 &
go tool pprof   http://localhost:6060/debug/pprof/heap
curl -s         http://localhost:6060/debug/pprof/goroutine?debug=2 | head -100   # stuck where?
```

### Audit-log forensics — "who did this to my cluster?"

```bash
# Who deleted it, and when? (Ch. 10 §10.8 — only works if audit logging is on and shipped)
jq -r 'select(.objectRef.resource=="deployments" and .verb=="delete")
       | "\(.requestReceivedTimestamp) \(.user.username) \(.objectRef.namespace)/\(.objectRef.name)"' \
   audit.log | tail -20

# Which client is hammering the API server?
jq -r '.user.username' audit.log | sort | uniq -c | sort -rn | head
```

| Tool | Answers |
|---|---|
| `kubectl debug --target` | "What does the network look like *from inside this pod*?" |
| `kubectl debug --copy-to` | "Why does it crash before I can look?" |
| `kubectl debug node/` | "Is the node itself sick?" |
| `crictl` | "kubectl is down — is the control plane even running?" |
| `nsenter -n` | "I need a packet capture and the pod has no tools" |
| `pprof` goroutine dump | "It's hung — where exactly?" |
| audit log | "Who or what changed this?" |
| `--previous` | "What did it say right before it died?" |

---

## 18.5 Every evidence source lies — know how

This is the section that separates fast debuggers from slow ones.

| Source | Good for | **How it lies** |
|---|---|---|
| **Events** | What the control plane decided and why | **Expire (default 1 h)** and are deduplicated. Absence proves nothing |
| **Logs** | What someone chose to record | The failing path is often exactly the path nobody instrumented. Clock skew reorders them |
| **Metrics** | Trends, rates, saturation | **Scraped every 15–30 s** — a 10-second total outage can be invisible. Averages erase tail latency. Dropped labels (Ch. 12 §12.4) erase the dimension you need |
| **Traces** | Where latency went | **Sampled.** The failing request is probably not in there — unless you tail-sample (Ch. 12 §12.6) |
| `kubectl get` | Current state | **No history.** The thing that crashed has already been replaced |
| **Dashboards** | Orientation | They show what someone thought mattered last year. A broken scrape target looks like a healthy flat line |
| **Audit log** | Ground truth for who/what/when | Frequently not enabled, or not shipped off-cluster, or sampled by policy |

> **Absence of evidence is not evidence of absence.** "Nothing in the logs" usually means the
> failure happened on a path with no logging, or before logging initialised, or the process was
> SIGKILLed before it could flush. Treat silence as a missing instrument, not as an alibi.

**Two sanity checks before you trust a graph:**

```promql
up{job="my-service"}                                  # is the target even being scraped?
time() - timestamp(up{job="my-service"})              # how stale is this data?
```

A flat line at zero and a dead scrape target look identical on most dashboards. Check `up` first
— it costs two seconds and prevents hours spent debugging a metric that stopped being collected.

---

## 18.6 Worked incident 1 — "we get 502s, but only during deploys"

**Symptom.** ~0.3% of requests return 502 for about 40 seconds during every rollout. Never
between deploys. The team has been restarting the ingress controller and hoping.

**Classify (§18.2):** flaky, and perfectly correlated with a change. That correlation is the
single most valuable fact, and it immediately rules out most of the stack.

**Partition the failures.** All 502s are from pods of the *old* ReplicaSet, in the window
between the rollout starting and ending. Not one node, not one zone — so not hardware.

**Hypothesis 1:** "The new pods aren't ready and are receiving traffic."
*Cheapest falsifying test:* check readiness gating.
```bash
kubectl get pods -l app=checkout -o wide --watch
kubectl get endpointslices -l kubernetes.io/service-name=checkout -w
```
New pods only join the EndpointSlice *after* passing readiness. **Falsified** — and the search
space just halved: the problem is with pods *leaving*, not arriving.

**Hypothesis 2:** "Terminating pods are still receiving traffic after they stop serving."
*Test:*
```bash
kubectl get pod <terminating-pod> -o jsonpath='{.spec.terminationGracePeriodSeconds}{"\n"}'  # 30
kubectl get pod <terminating-pod> -o jsonpath='{.spec.containers[0].lifecycle}{"\n"}'        # <none>
```
No `preStop` hook. **Confirmed by mechanism** (Ch. 06 §6.4): pod deletion starts endpoint
removal and `SIGTERM` *in parallel*, with nothing synchronising them. kube-proxy on each node
needs a moment to reprogram; the process is already gone.

**Prove it.** Make it appear and disappear on demand — the step people skip:
```bash
# Capture the race directly
kubectl delete pod <pod> &
while true; do kubectl get endpointslices -o jsonpath='{.items[*].endpoints[*].addresses[*]}'; sleep 0.2; done
# The dying pod's IP remains listed for ~1-3s after the container exits.
```

**Fix.**
```yaml
lifecycle:
  preStop: { exec: { command: ["/bin/sh","-c","sleep 15"] } }
terminationGracePeriodSeconds: 60
```
502s go to zero.

**Generalisable lesson:** when a symptom correlates perfectly with an event, stop looking at
components and start looking at the **sequence**. The bug was not in any component — it was in
the ordering between two of them.

---

## 18.7 Worked incident 2 — "p99 latency has 80 ms cliffs, CPU is at 40%"

**Symptom.** p50 is 12 ms, p99 is 95 ms with a hard shelf. CPU utilisation sits comfortably at
40%. Scaling out did not help. Scaling *up* did not help.

**Classify:** slow. So find the queue — latency is waiting (§18.2).

**The misleading evidence.** The CPU dashboard is averaged over 30-second scrapes. CFS quota is
enforced per **100 ms period**. A workload can exhaust its quota in 12 ms and sit frozen for 88,
and the 30-second average reads 40% (Ch. 07 §7.2). **The metric is not wrong; it is answering a
different question than the one being asked.**

**Hypothesis:** "The container is being CPU-throttled."
*Cheapest falsifying test — one query:*
```promql
rate(container_cpu_cfs_throttled_periods_total{container="app"}[5m])
  / rate(container_cpu_cfs_periods_total{container="app"}[5m])
```
Result: **0.31.** Threads are frozen in 31% of all scheduling periods. Not falsified.

**Why scaling out didn't help:** every replica has the same limit, so every replica throttles
identically. **Why scaling up didn't help:** they raised the *request*, not the *limit*.

**Confirm:**
```bash
kubectl get pod <pod> -o jsonpath='{.spec.containers[0].resources}{"\n"}'
# {"limits":{"cpu":"1","memory":"1Gi"},"requests":{"cpu":"500m","memory":"1Gi"}}
# 8 worker threads, 1 core of quota.
```

**Fix.** Remove the CPU limit on this latency-sensitive service and set the request from
measured p90 (Ch. 07 §7.5). p99 drops to 18 ms.

**Generalisable lesson:** when a metric looks healthy and users disagree, **check the metric's
resolution against the phenomenon's timescale**. A 30-second average cannot see a 100-millisecond
stall. The same trap hides brief outages, GC pauses, lock convoys and disk stalls.

---

## 18.8 Worked incident 3 — "pods are Pending, but the cluster is half empty"

**Symptom.** A Deployment scaled from 6 to 12; six pods are `Pending`. `kubectl top nodes` shows
45% CPU and 50% memory across 20 nodes.

**Classify:** broken and deterministic. The scheduler always tells you why — people just don't
read it.

```bash
kubectl describe pod <pending-pod> | sed -n '/Events/,$p'
```
```
0/20 nodes are available:
  6 node(s) didn't match pod topology spread constraints,
  8 Insufficient cpu,
  6 node(s) had untolerated taint {workload: memory}.
```

**Read it as a budget.** All 20 nodes are accounted for, and there are **three separate
reasons** — a detail that routinely gets missed because people fix the first one and expect
success.

| Reason | Nodes | Meaning |
|---|---|---|
| untolerated taint | 6 | A tainted pool this workload may not use — correct, ignore |
| Insufficient cpu | 8 | Genuinely full **by requests**, regardless of actual usage |
| topology spread | 6 | `maxSkew: 1` with `DoNotSchedule` across zones is refusing to concentrate |

**The utilisation paradox.** `kubectl top` shows *usage*; the scheduler only reads *requests*
(Ch. 07 §7.1). The cluster is 45% used and ~95% requested — the classic over-requesting
signature.

```promql
sum(kube_pod_container_resource_requests{resource="cpu"}) / sum(kube_node_status_allocatable{resource="cpu"})
sum(rate(container_cpu_usage_seconds_total[5m]))          / sum(kube_node_status_allocatable{resource="cpu"})
# 0.95 vs 0.45  →  requests are roughly 2× actual usage
```

**Two fixes, different timescales.** *Now:* relax the hostname spread constraint to
`ScheduleAnyway` so the 6 zone-constrained nodes become usable. *This quarter:* right-size
requests from measured p90 — that reclaims roughly half the cluster.

**Generalisable lesson:** `Pending` is never a mystery; the scheduler publishes its reasoning.
And **usage and requests are different currencies** — a cluster can be simultaneously empty and
full.

---

## 18.9 A short pattern library

Five more shapes that recur, compressed:

| Symptom | Usual cause | The test that confirms it |
|---|---|---|
| Everything slowed down after an unrelated install | A new operator/controller writing status in a hot loop → etcd pressure | `rate(etcd_mvcc_db_total_size_in_bytes[1h])`; audit log grouped by user |
| Random 5-second delays, everywhere | DNS UDP conntrack race | Does it disappear with NodeLocal DNSCache? (Ch. 05 §5.6) |
| One replica of N is bad | Partial rollout, a sick node, a stale config mount | Partition errors by pod — one name will dominate |
| Works in staging, fails in prod | Scale, data shape, NetworkPolicy, or an identity difference | Diff the *effective* config: `kubectl get ... -o yaml` in both |
| Recovers on restart, returns in hours | Leak: memory, FDs, connections, goroutines | Plot the metric against uptime; `pprof` before restarting |

---

## 18.10 Debugging under pressure

```mermaid
flowchart TB
    I["Incident starts"] --> Q{"Are users<br/>affected right now?"}
    Q -->|"yes"| M["MITIGATE FIRST<br/>roll back · shift traffic · scale out · shed load"]
    Q -->|"no"| DBG["You have time. Debug properly"]
    M --> CAP["CAPTURE EVIDENCE<br/>before it is destroyed"]
    CAP --> VER["Verify users are OK"]
    VER --> DBG2["Diagnose from the captured artefacts"]
    DBG --> RC["Root cause"]
    DBG2 --> RC
    RC --> FIX["Durable fix + runbook entry"]
```

**Mitigation and diagnosis are different jobs.** You cannot do both well at once, and users are
paying for the first. Roll back, fail over, or shed load — then debug from artefacts. A rollback
is not a failure to understand; it is buying the time to understand safely.

**Capture before you destroy.** Restarting a pod is the most common way to delete the evidence
of why it failed:

```bash
P=<pod>; N=<namespace>; D=/tmp/evidence-$(date +%s); mkdir -p "$D"
kubectl -n "$N" get pod "$P" -o yaml           > "$D/pod.yaml"
kubectl -n "$N" describe pod "$P"              > "$D/describe.txt"
kubectl -n "$N" logs "$P" --all-containers --timestamps          > "$D/logs.txt"
kubectl -n "$N" logs "$P" --all-containers --previous --timestamps > "$D/logs-previous.txt" 2>/dev/null
kubectl -n "$N" get events --sort-by=.lastTimestamp              > "$D/events.txt"
kubectl get node "$(kubectl -n "$N" get pod "$P" -o jsonpath='{.spec.nodeName}')" -o yaml > "$D/node.yaml"
# Hung process? Grab the goroutine/heap dump BEFORE the restart.
# NOW you may restart it.
```

**Rules that hold under pressure:**

| Rule | Why |
|---|---|
| **One change at a time** | Three simultaneous changes and a recovery teaches you nothing — and you now have three untested changes in production |
| **Write down what you tried** | At minute 90 you will not remember minute 10. The scribe role (Ch. 14 §14.6) exists for this |
| **Timebox and escalate** | 30 minutes without narrowing the hypothesis means you need another pair of eyes, not another hour |
| **Say "I don't know"** | Confident wrong theories send three people down a dead end |
| **Don't delete the evidence** | Especially for suspected compromise (Ch. 10 §10.10) — isolate, do not destroy |
| **Fix the cause, not the symptom** | A cron job that restarts the leaking pod nightly is a time bomb with a longer fuse |

---

## 18.11 Anti-patterns

| Anti-pattern | Why it costs you |
|---|---|
| Restart first, ask later | Destroys the evidence and usually hides the cause until it recurs worse |
| Changing several things at once | Guarantees you cannot attribute the recovery |
| Trusting a dashboard without checking `up` | A dead scrape target looks exactly like a healthy flat line |
| "It must be the network" | It usually isn't — and it is the most expensive thing to investigate. Eliminate layers 4 and 6 first |
| Debugging in prod when staging reproduces it | Slower, riskier, and under an audience |
| Reading logs before classifying the symptom | Unbounded search with no stopping condition |
| Chasing the first hypothesis for an hour | Confirmation bias (§18.1). Ask what would prove you wrong |
| Treating "no errors in the logs" as proof | Absence of evidence (§18.5) |
| Not writing the runbook afterwards | You will debug the same thing from scratch in six months |

---

## 18.12 Chapter checklist

- [ ] "What changed?" is the first question, every time.
- [ ] Symptoms are classified broken / slow / flaky before investigation starts.
- [ ] Hypotheses are falsifiable, and the cheapest falsifying test is run first.
- [ ] The layer ladder (§18.3) is used to bisect, not guess.
- [ ] The team knows `kubectl debug --target`, `--copy-to` and `node/`.
- [ ] `crictl` access and procedure documented for when kubectl is down.
- [ ] Everyone knows how each evidence source lies — especially metric resolution and event TTL.
- [ ] `up` and scrape staleness are checked before trusting any graph.
- [ ] Audit logging is on and shipped, so "who changed this?" is answerable.
- [ ] Mitigation precedes diagnosis when users are affected.
- [ ] An evidence-capture script exists and runs **before** anything is restarted.
- [ ] One change at a time; actions are logged by a scribe.
- [ ] Every novel incident becomes a new Appendix B runbook.

**Next:** [Chapter 19 — Storage and Stateful Services](19-storage-and-stateful-services.md)
