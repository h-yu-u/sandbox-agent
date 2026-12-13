# Kubernetes 与更强的隔离

## Kubernetes 后端

`sandbox-manager --backend kubernetes` 把沙箱跑成 Pod，管理方式和 Docker 后端一样（同一套 API、空闲回收、作为节点向控制面发心跳）。

| 对象（命名空间 `sandboxes`） | 作用 |
| --- | --- |
| Secret `sandbox-{id}` | 沙箱的记录：sandboxd token 和创建参数。manager 重启后从这里恢复 |
| PVC `sandbox-{id}-workspace` | `/workspace`，暂停时保留 |
| Pod `sandbox-{id}` | 沙箱本身。`runtimeClassName` 来自 `K8S_RUNTIME_CLASSES`（默认 `runsc=gvisor`）；不挂载 ServiceAccount token；token 通过 `secretKeyRef` 注入，不出现在 Pod spec 里；只保留 Docker 后端同样的几个 capability |

暂停：Kubernetes 不能冻结 Pod，所以暂停就是删掉 Pod、保留 PVC 和 Secret，状态显示为 `hibernated`（Docker 后端是 `paused`），沙箱和节点信息里的 `pause_keeps_memory` 为 `false`，调用方可以据此知道 dev server 不会保留。之后的第一个请求会重建 Pod（冷启动，进程不保留，文件都在）。和 Docker 后端的区别是：Docker 暂停后内存和进程都保留，恢复约 50 ms；Kubernetes 恢复要重新调度 Pod 并启动桌面和浏览器，通常需要几秒。

部署（manager、出网代理、NetworkPolicy、RBAC）：

```bash
kubectl create namespace sandbox-system
kubectl -n sandbox-system create secret generic sandbox-agent \
  --from-literal=MANAGER_API_KEY=$(openssl rand -hex 24) --from-literal=INTERNAL_SECRET=$(openssl rand -hex 32)
kubectl apply -f deploy/k8s/runtimeclass-gvisor.yaml   # 节点需要先装好 runsc + containerd shim；GKE Sandbox 自带 gvisor
kubectl apply -f deploy/k8s/sandbox-agent.yaml
```

- manager 只有 `sandboxes` 命名空间里 pods、secrets、persistentvolumeclaims 的增删查权限。
- NetworkPolicy：沙箱只接受来自 manager 的入站（49983），出站只能到出网代理（3128）和 kube-dns；代理本身不能访问集群私有网段。需要集群的 CNI 支持 NetworkPolicy（Calico、Cilium，GKE/EKS 打开对应选项）。
- 作为控制面的节点：在 manager 上设 `CONTROLPLANE_URL` 和 `NODE_ADVERTISE_URL`，出网代理设 `CONTROLPLANE_URL`（按组织白名单和凭据）。控制面、网关、PostgreSQL、Redis 可以继续用 docker compose 部署在集群外，也可以照 compose 文件改成 Deployment。
- 每个命名空间只跑一个 manager 副本（空闲计时在内存里）；要扩容就加命名空间、每个注册成一个节点。

测试：`scripts/e2e-k8s.sh` 在 kind 上部署，跑沙箱冒烟测试，并检查 Pod/PVC、经代理访问外网、暂停删 Pod 保留 PVC、请求自动恢复且文件还在、删除清理干净。kind 没有 gVisor，所以这个测试用 runc；CI 的 `kubernetes` 任务会跑它。本开发环境的嵌套容器不允许 runc 写 `oom_score_adj`，kind 起不来，所以 Kubernetes 后端在这里只跑了单元测试（模拟 API server），真实集群上的验证依赖 CI。

## Kata Containers / Firecracker

gVisor 在用户态重新实现了 Linux 系统调用，开销小、启动快，但有兼容性边角（少数系统调用、性能敏感的 I/O）。需要硬件虚拟化级别的隔离时，用 Kata Containers（每个 Pod 一个轻量虚拟机，后端可以是 QEMU、Cloud Hypervisor 或 Firecracker）：

1. 节点必须能用 KVM（裸金属，或开启嵌套虚拟化的云主机）。本开发环境没有 `/dev/kvm`，所以这部分没有实测。
2. 用 kata-deploy 安装，它会创建 `kata-qemu`、`kata-clh`、`kata-fc` 等 RuntimeClass。
3. 在 manager 上配置运行时到 RuntimeClass 的映射，并允许请求选择：
   ```
   K8S_RUNTIME_CLASSES=runsc=gvisor,kata=kata-clh,firecracker=kata-fc
   SANDBOX_ALLOW_RUNTIMES=runsc,kata,firecracker
   ```
   控制面模板里写 `"runtime": "kata"` 即可让某类沙箱走虚拟机。
4. Firecracker（`kata-fc`）需要块设备作为容器根文件系统（devmapper snapshotter），并且不支持部分卷类型；沙箱镜像较大（约 3 GB），冷启动会比 gVisor 慢。Cloud Hypervisor（`kata-clh`）兼容性更好，一般先用它。
5. Docker 后端同理：在 dockerd 里注册 Kata 运行时（`io.containerd.kata.v2`），然后 `--allow-runtimes runsc,kata`。

## 内存快照（暂停后秒级恢复进程）

目标是 Kubernetes 和跨节点场景也能像 Docker 冻结那样恢复到暂停前的进程状态（dev server、浏览器标签页都还在）。可选路线：

| 方案 | 状态 | 说明 |
| --- | --- | --- |
| gVisor `runsc checkpoint` / `restore` | 可用 | 把整个沙箱的内存和进程状态写成文件，可在另一台机器恢复。Docker 下对应 `docker checkpoint create`（需要 experimental），Kubernetes 下需要自己在节点上调用 |
| Kubernetes 容器检查点（kubelet `checkpoint` API，CRIU） | Beta | 只做检查点，恢复要把检查点打成镜像再起 Pod；对 gVisor/Kata 的支持有限 |
| Firecracker 快照 | 可用 | 虚拟机级快照，恢复约百毫秒级；需要直接管理 Firecracker（例如 firecracker-containerd），不走标准 Kata 路径 |

建议的落地顺序：

1. Docker + gVisor 节点：在 `Backend.Pause` 里对长时间空闲的沙箱执行 `runsc checkpoint`，把快照存到节点本地盘（或对象存储），然后释放内存；`Resume` 时 `runsc restore`。短时间空闲仍用冻结（最快）。
2. 快照放到对象存储后，控制面就能把沙箱调度到另一台节点恢复（节点维护、扩缩容）。
3. Kubernetes：在节点上跑一个 DaemonSet 代理执行 runsc checkpoint/restore，manager 通过它操作；或者等 Kubernetes 检查点/恢复对 gVisor 的支持成熟。

这一部分目前只是设计，代码里留好了位置（`Backend.Pause` / `Backend.Resume`），没有实现。
