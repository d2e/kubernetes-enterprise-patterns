# Appendix B — Runbooks

Each runbook follows the same shape: **symptom → triage → diagnose → fix → prevent**.
Commands assume `kubectl` access unless the runbook says otherwise.

> **Universal first three commands**
> ```bash
> kubectl get --raw='/readyz?verbose'                      # is the control plane healthy?
> kubectl get nodes -o wide                                # are nodes Ready?
> kubectl get events -A --sort-by=.lastTimestamp | tail -40
> ```
> And the universal first question: **what changed in the last hour?** (deploys, config, policy,
> certificates, infrastructure). Most incidents answer themselves here.
>
> **If your symptom is not in this appendix, go to
> [Chapter 18 — Debugging Distributed Systems](18-debugging-distributed-systems.md).** These
> runbooks solve failures we have already seen; Chapter 18 is the method for the ones we
> haven't.

## B.0 Master triage tree

```mermaid
flowchart TB
    S(["Something is wrong"]) --> U{"Are USERS affected?<br/>curl the public healthz"}
    U -->|"no — only kubectl is broken"| CP["Control-plane incident.<br/>Urgent, but NOT an outage.<br/>→ B.1 B.2 B.3 B.9 B.10"]
    U -->|"yes"| SCOPE{"How wide?"}
    SCOPE -->|"one service"| SVC{"Pods Running<br/>and Ready?"}
    SCOPE -->|"everything, everywhere"| WIDE{"Can pods resolve DNS?"}
    SVC -->|"Pending"| B5["→ B.5 Pending"]
    SVC -->|"CrashLoopBackOff"| B6["→ B.6 CrashLoop"]
    SVC -->|"Running but no traffic"| B7["→ B.7 No endpoints / 502s"]
    SVC -->|"ContainerCreating"| B13["→ B.13 volumes · B.14 images"]
    WIDE -->|"no"| B8["→ B.8 DNS"]
    WIDE -->|"yes"| ING{"Is the ingress /<br/>gateway healthy?"}
    ING -->|"no"| IGW["Check gateway pods, LB VIP,<br/>and certificate expiry → B.9"]
    ING -->|"yes"| NODES{"Nodes Ready?"}
    NODES -->|"no"| B4["→ B.4 Node NotReady"]
    NODES -->|"yes"| DEP["Downstream dependency<br/>(DB, cache, external API).<br/>Check its SLO, not the cluster."]
```

**State your conclusion out loud in the incident channel before you start fixing** — "users are
fine, this is a control-plane incident" versus "users are down" changes who is needed and how
fast.

---

## B.1 etcd: database space exceeded (NOSPACE)

**Symptom:** reads work perfectly; every write fails with
`etcdserver: mvcc: database space exceeded`. Nothing schedules. The cluster "looks fine".

```bash
# TRIAGE
etcdctl alarm list                                  # expect: NOSPACE
etcdctl endpoint status --cluster -w table          # DB SIZE vs quota

# FIX  (full detail in Ch. 03 §3.6)
rev=$(etcdctl endpoint status -w json | grep -o '"revision":[0-9]*' | head -1 | cut -d: -f2)
etcdctl compact "$rev" --physical
for ep in $ENDPOINTS; do etcdctl --endpoints=$ep defrag; sleep 30; done   # ONE AT A TIME
etcdctl alarm disarm                                # it does NOT clear itself

# VERIFY
kubectl create configmap canary --from-literal=a=b && kubectl delete configmap canary
```

**Prevent:** quota at 8 GiB; alert at 60%/80%; split Events to a second etcd; cap `--event-ttl`;
find the writer that caused the growth (`etcdctl get /registry --prefix --keys-only | awk -F/
'{print $3}' | sort | uniq -c | sort -rn`).

---

## B.2 etcd: quorum lost

**Symptom:** `etcd_server_has_leader == 0`; API server returns 500s; `kubectl` times out.

```bash
# TRIAGE — how many members are actually alive?
etcdctl endpoint health --cluster
```

| Situation | Action |
|---|---|
| Majority alive, one member down | **Do not restore.** Remove, wipe, re-add as learner (Ch. 03 §3.11 A) |
| Majority lost, snapshot available | Full restore, Scenario B (Ch. 03 §3.11) |
| Majority lost, no snapshot, one member has data | `--force-new-cluster` last resort (Scenario C) |

**Never:** restart members hoping quorum returns; restore different snapshots on different
members; leave the old cluster token in place after a restore.

---

## B.3 API server slow or returning 429

```bash
# Who is being throttled, and at which priority level?
kubectl get --raw /metrics | grep apiserver_flowcontrol_rejected_requests_total

# Which client is generating the load? (audit log)
jq -r '.user.username' /var/log/kubernetes/audit.log | sort | uniq -c | sort -rn | head

# Is etcd the bottleneck, or the apiserver itself?
# etcd_disk_wal_fsync_duration_seconds p99 and apiserver_request_duration_seconds p99
```

| Cause | Fix |
|---|---|
| A controller polling instead of watching | Fix the controller to use informers (Ch. 01 §1.4) |
| Slow etcd disk | Ch. 03 §3.7 |
| Slow admission webhook | Check `apiserver_admission_webhook_admission_duration_seconds`; scope or remove it |
| Genuine growth | Scale the apiserver vertically; add an APF lane (Ch. 04 §4.4) |
| Memory pressure / OOM loop after restart | Enable streaming list; raise memory; restart one at a time |

---

## B.4 Node NotReady

```bash
kubectl describe node <node> | sed -n '/Conditions/,/Addresses/p'
# On the node:
systemctl status kubelet && journalctl -u kubelet -n 200 --no-pager
sudo crictl ps -a | head
df -h /var/lib/kubelet /var/lib/containerd      # disk pressure is the usual culprit
```

| Condition | Meaning | Action |
|---|---|---|
| `MemoryPressure` | Node low on memory | Find the offender; check requests/limits (Ch. 07) |
| `DiskPressure` | imagefs/nodefs below threshold | Prune images (`crictl rmi --prune`); check log growth |
| `PIDPressure` | PID exhaustion | Set `podPidsLimit` (Ch. 09 §9.5) |
| `NetworkUnavailable` | CNI not ready | Check the CNI DaemonSet on that node |
| kubelet not running | Crash, cert expiry, config error | `journalctl`; check `kubeadm certs check-expiration` |

**If the node cannot be recovered in minutes: cordon, drain, replace.** Nodes are cattle
(Ch. 02 §2.7). Do not spend an hour on a node you can rebuild in five minutes.

---

## B.5 Pods stuck in Pending

```bash
kubectl describe pod <pod> | sed -n '/Events/,$p'     # the scheduler tells you exactly why
```

| Message | Cause | Fix |
|---|---|---|
| `Insufficient cpu/memory` | No node has room | Scale nodes; reduce requests (Ch. 07, 08) |
| `node(s) didn't match Pod's node affinity/selector` | Selector/taint mismatch | Check labels and tolerations |
| `node(s) had untolerated taint` | Missing toleration | Ch. 08 §8.4 |
| `node(s) didn't match pod topology spread constraints` | Hard spread unsatisfiable | Soften to `ScheduleAnyway` for hostname (Ch. 07 §7.10) |
| `pod has unbound immediate PersistentVolumeClaims` | PVC not bound | Check StorageClass, CSI driver, zone affinity of the volume |
| `exceeded quota` | ResourceQuota full | Ch. 09 §9.3 |
| Nothing at all, no events | Scheduler down | Check the scheduler static pod |

---

## B.6 Pods CrashLoopBackOff

```bash
kubectl logs <pod> --previous                      # logs from the crashed instance — essential
kubectl describe pod <pod> | grep -A5 "Last State"
```

| Exit code | Meaning |
|---|---|
| **137** | SIGKILL — **OOMKilled**, or a liveness probe killed it |
| 143 | SIGTERM — graceful shutdown requested |
| 1 / 2 | Application error — read the logs |
| 126/127 | Command not executable / not found — wrong entrypoint or image |

| Cause | Fix |
|---|---|
| OOMKilled | Raise the memory limit; check for a leak (Ch. 07 §7.3) |
| Liveness probe too aggressive | Raise `failureThreshold`; add a `startupProbe` (Ch. 06 §6.3) |
| Missing config/secret | `kubectl describe` shows mount errors |
| Dependency unavailable at startup | Make readiness (not liveness) gate it; add retry with backoff |
| `readOnlyRootFilesystem` with no writable scratch | Mount an `emptyDir` at `/tmp` |

---

## B.7 Service has no endpoints / 502s

```bash
kubectl get endpointslices -l kubernetes.io/service-name=<svc>     # empty = the answer
kubectl get pods -l <selector> -o wide                             # Ready column
```

| Cause | Fix |
|---|---|
| **Readiness probe failing** (most common) | Fix the probe or the app (Ch. 06 §6.3) |
| Selector doesn't match pod labels | Compare `spec.selector` with pod labels |
| `targetPort` wrong | Must match the container port name/number |
| 502s **only during deploys** | Missing `preStop` sleep / SIGTERM handling (Ch. 06 §6.4) |
| 502s under load | Backends saturated; check HPA and CFS throttling (Ch. 07) |
| NetworkPolicy blocking | Ch. 05 §5.5 — check for a default-deny without the right allow |

---

## B.8 DNS failures / intermittent 5-second timeouts

```bash
kubectl -n kube-system logs -l k8s-app=kube-dns --tail=100
kubectl exec -it netshoot -- nslookup kubernetes.default
kubectl exec -it netshoot -- cat /etc/resolv.conf     # check ndots
```

| Symptom | Cause | Fix |
|---|---|---|
| Random ~5 s delays | UDP conntrack race | **Deploy NodeLocal DNSCache** (Ch. 05 §5.6) |
| External lookups slow | `ndots:5` search expansion | FQDN with trailing dot, or lower `ndots` |
| SERVFAIL under load | CoreDNS under-replicated | Autoscale CoreDNS; raise cache |
| Everything times out after a policy change | Default-deny egress with **no DNS allow** | Add the DNS NetworkPolicy — this is the #1 cause |

---

## B.9 Certificate expired

**Symptom:** `x509: certificate has expired or is not yet valid`; kubelets go NotReady en masse;
`kubectl` stops working.

```bash
# On a control-plane node (kubectl may be dead — that's fine, this is local):
sudo kubeadm certs check-expiration
sudo kubeadm certs renew all
sudo systemctl restart kubelet                 # static pods pick up new certs
# For kubelet client certs that expired:
sudo rm /var/lib/kubelet/pki/kubelet-client-current.pem
sudo systemctl restart kubelet                 # re-bootstraps via CSR
```

**Prevent:** alert at 30 days on `apiserver_client_certificate_expiration_seconds` and
cert-manager's expiry metric; upgrade regularly (kubeadm renews on upgrade); never let a cluster
sit untouched for a year (Ch. 02 §2.3).

---

## B.10 An admission webhook has wedged the cluster

**Symptom:** **all** writes fail with `failed calling webhook ...: context deadline exceeded`.
You cannot fix the webhook because the webhook blocks the fix.

```bash
# BREAK GLASS — delete the webhook configuration (it is recreated by GitOps afterwards)
kubectl get validatingwebhookconfigurations
kubectl delete validatingwebhookconfiguration <name>
# or scope it out temporarily:
kubectl patch validatingwebhookconfiguration <name> \
  --type=json -p='[{"op":"replace","path":"/webhooks/0/failurePolicy","value":"Ignore"}]'
```

**Prevent (Ch. 10 §10.3):** 3+ replicas with anti-affinity and a PDB; exclude `kube-system` and
the webhook's own namespace; `timeoutSeconds: 5`; narrow `rules`/selectors; prefer
ValidatingAdmissionPolicy; **and keep this runbook where you can find it without kubectl**.

---

## B.11 Node drain hangs (PDB deadlock)

```bash
kubectl drain node-07 --ignore-daemonsets --delete-emptydir-data
# "Cannot evict pod as it would violate the disruption budget"
kubectl get pdb -A
kubectl get pdb <name> -o jsonpath='{.status}'    # disruptionsAllowed: 0
```

| Cause | Fix |
|---|---|
| `minAvailable` equals replica count | Lower it, or scale the Deployment up first |
| Single-replica Deployment with a PDB | Scale to 2, or accept the disruption |
| Unhealthy pods blocking their own eviction | `unhealthyPodEvictionPolicy: AlwaysAllow` |
| Stale PDB for a deleted workload | Delete the PDB |

Ch. 06 §6.11. Never set `maxUnavailable: 0` on a PDB.

---

## B.12 Cluster won't scale down

```bash
kubectl -n kube-system logs deploy/cluster-autoscaler | grep -i "unremovable\|scale.down"
kubectl -n kube-system get cm cluster-autoscaler-status -o yaml
```

Work through the blocker table in Ch. 08 §8.2: bare pods, local storage, PDB violations,
`kube-system` pods without PDBs, and `safe-to-evict: false` annotations.

---

## B.13 PVC stuck Pending / volume won't mount

```bash
kubectl describe pvc <pvc>
kubectl get storageclass
kubectl -n <csi-ns> logs -l app=csi-driver --tail=100
kubectl get volumeattachment | grep <pv>
```

| Cause | Fix |
|---|---|
| No default StorageClass | Annotate one as default |
| `WaitForFirstConsumer` and the pod is Pending for another reason | Fix the pod's scheduling first |
| Zone mismatch — volume in AZ-a, pod scheduled to AZ-b | Use `WaitForFirstConsumer` binding mode |
| CSI driver down | Restart the driver DaemonSet/controller |
| `Multi-Attach error` for RWO | The old pod still holds it — force-delete the stale pod/VolumeAttachment |
| Quota exceeded | Ch. 09 §9.3 |

---

## B.14 Image pull failures

```bash
kubectl describe pod <pod> | grep -A5 Failed
```

| Error | Cause | Fix |
|---|---|---|
| `ErrImagePull` / `manifest unknown` | Wrong tag/digest | Verify the reference |
| `unauthorized` | Missing/expired pull secret | Check `imagePullSecrets` and the SA |
| `ImagePullBackOff` on new nodes only | Registry unreachable from that subnet | Network/firewall; registry mirror |
| Slow pulls on scale-up | Large images, no cache | Pre-pull in the node image; `serializeImagePulls: false` |
| Rate limited by a public registry | No mirror | **Run a pull-through cache** (Ch. 06 §6.7) |

---

## B.15 "The cluster is down" — a 5-minute triage script

```bash
# 1. Is it the control plane, or the applications?
kubectl get --raw='/readyz?verbose' || echo "CONTROL PLANE UNREACHABLE"

# 2. If kubectl is dead, go to a control-plane node — the runtime is always available
sudo crictl ps -a | grep -E 'apiserver|etcd|scheduler|controller'
sudo crictl logs --tail 100 $(sudo crictl ps -aq --name kube-apiserver | head -1)

# 3. etcd first — it is the usual root cause
sudo ETCDCTL_API=3 etcdctl --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/server.crt \
  --key=/etc/kubernetes/pki/etcd/server.key \
  endpoint status --cluster -w table
sudo ETCDCTL_API=3 etcdctl ... alarm list

# 4. Certificates
sudo kubeadm certs check-expiration | grep -i invalid

# 5. Disk — on every control-plane node
df -h /var/lib/etcd /var/log /var/lib/containerd

# 6. Are USERS actually affected? (running pods survive a dead control plane)
curl -sS -o /dev/null -w '%{http_code}\n' https://app.corp.com/healthz
```

**Then state clearly, in the incident channel, which of these is true:**
*(a)* control plane down, users fine — urgent but not an outage;
*(b)* users affected — this is an outage, start the incident process;
*(c)* both.

Getting this distinction right in the first two minutes shapes the entire response.
