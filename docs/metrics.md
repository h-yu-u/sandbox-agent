# 指标（Prometheus）

每个服务都可以在单独的地址上提供 `/metrics`，用 `--metrics-addr` 或 `METRICS_ADDR` 打开，默认关闭。这个地址不要放在公网接口上。docker compose 部署时默认是：

| 服务 | 地址 |
| --- | --- |
| 控制面 | `127.0.0.1:9101` |
| 网关 | `127.0.0.1:9102` |
| 节点（sandbox-manager） | `127.0.0.1:9103` |
| 出网代理 | egress 容器自己的 `:9104`（不发布到宿主机） |

Kubernetes 清单里 manager 和 egress 都在 `:9090`（端口名 `metrics`）。

## 指标列表

| 指标 | 类型 | 标签 | 说明 |
| --- | --- | --- | --- |
| `sandbox_create_duration_seconds` | histogram | `outcome` | 创建沙箱到 sandboxd 可用的耗时（控制面） |
| `sandbox_wake_duration_seconds` | histogram | `outcome` | 请求等待暂停/休眠沙箱唤醒的耗时（网关），看唤醒 P99 用这个 |
| `sandbox_resume_duration_seconds` | histogram | `from` | 节点上恢复沙箱的耗时，`from` 是 `paused`、`hibernated` 或 `stopped` |
| `sandboxes` | gauge | `state` | 各状态的沙箱数（控制面每 15 秒刷新） |
| `sandbox_node_capacity` / `sandbox_node_sandboxes` / `sandbox_node_online` | gauge | `node` | 节点容量、已调度数和是否在线，两者相除就是节点水位 |
| `sandbox_reaped_total` | counter | `action` | 空闲回收（`pause` / `delete`） |
| `sandbox_gateway_requests_total` | counter | `kind`, `code` | 网关请求，`kind` 是 `api`、`preview`、`stream`、`app`、`other` |
| `sandbox_gateway_open_streams` | gauge | | 打开的终端、VNC、日志跟随等长连接 |
| `sandbox_egress_requests_total` | counter | `decision` | 出网请求：`allowed`、`denied`、`rate_limited`、`credential` |
| `sandbox_egress_open_tunnels` | gauge | | 打开的 CONNECT 隧道（代理连接数） |
| `sandbox_http_request_duration_seconds` | histogram | `service`, `code` | 各服务 API 的请求耗时（不含 WebSocket） |

另外还有 Go 运行时和进程的标准指标（`go_*`、`process_*`）。

## 常用查询

```promql
# 创建耗时 P99
histogram_quantile(0.99, sum by (le) (rate(sandbox_create_duration_seconds_bucket{outcome="ok"}[5m])))
# 唤醒 P99
histogram_quantile(0.99, sum by (le) (rate(sandbox_wake_duration_seconds_bucket[5m])))
# 节点水位
sandbox_node_sandboxes / sandbox_node_capacity
# 每分钟被拦截的出网请求
sum(rate(sandbox_egress_requests_total{decision="denied"}[1m])) * 60
```

分布式追踪还没做。
