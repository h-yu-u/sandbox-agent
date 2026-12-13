# 部署平台模式

平台由四部分组成，全部在 `sandbox-agent/server` 一个镜像里：

| 组件 | 作用 | 默认端口 |
| --- | --- | --- |
| controlplane | 对外 API（组织、API Key、沙箱、模板、用量、审计），调度到节点，空闲回收 | 8080 |
| gateway | `<域名>` 本身转发到控制面（Web 工作台和 `/v1` API，不暴露 `/internal`）；`{id}.<域名>` 进入沙箱，`{port}-{id}.<域名>` 进入预览；校验访问令牌；暂停的沙箱有流量时自动唤醒 | 8000 |
| sandbox-manager（节点模式） | 在本机用 Docker + gVisor 跑沙箱，向控制面发心跳 | 8081（只监听内网） |
| egress-proxy | 沙箱访问外网的唯一出口：按组织白名单放行、拦截内网和元数据地址、限速、注入凭据。见 [security.md](security.md) | 3128（只在沙箱网络里） |
| PostgreSQL、Redis | 元数据；路由表、活跃时间、审计流 | 5432、6379 |

## 单机部署（docker compose）

前提：Docker 24+，已安装 gVisor（`runsc install` 后重启 dockerd）。没有 gVisor 时可以在 `.env` 里设 `SANDBOX_RUNTIME=runc`，但这只适合本地测试。

```bash
make image server-image
cp deploy/.env.example deploy/.env
deploy/gen-secrets.sh >> deploy/.env      # 生成 ADMIN_API_KEY 等密钥
make up
sudo deploy/host-firewall.sh             # 禁止沙箱访问宿主机上的服务（每次开机后执行一次）
```

创建组织和 API Key：

```bash
set -a; . deploy/.env; set +a
curl -s -H "Authorization: Bearer $ADMIN_API_KEY" -X POST localhost:8080/v1/admin/orgs \
  -d '{"name":"my-team","max_sandboxes":20,"with_api_key":true}'
# 返回里的 api_key（sk_…）只显示这一次
```

用 API Key 创建沙箱，返回里有 `access_token` 和 `urls`（api、vnc、ide、preview）：

```bash
curl -s -H "Authorization: Bearer sk_..." -X POST localhost:8080/v1/sandboxes -d '{"template":"default"}'
```

## Web 工作台

浏览器打开 `http://sandbox.localhost:8000/`（线上是 `https://<SANDBOX_DOMAIN>/`），用组织的 API Key 登录。可以新建、暂停、恢复、删除沙箱；进入沙箱后左侧是文件树和后台进程，中间是编辑器、桌面（noVNC，和 agent 用的是同一个 Chromium）和端口预览，下方是终端（刷新页面会接回同一个终端会话）。

工作台要从网关的根域名打开，而不是控制面的 8080 端口：这样它和 `{id}.<域名>`、`{port}-{id}.<域名>` 同站，预览和桌面 iframe 里的访问令牌 Cookie（SameSite=Lax）才会生效。

浏览器端到端测试：`SANDBOX_API_KEY=sk_... node scripts/e2e-workbench.cjs`（需要 Playwright）。

## 域名和证书

- 本地测试用 `sandbox.localhost`：浏览器和 curl 会把 `*.localhost` 解析到本机，不用配 DNS（Node.js 和 Python 不会，需要时在 `/etc/hosts` 里加记录）。
- 线上：给网关所在机器配一条通配符 DNS，例如 `*.sandbox.example.com`，并申请通配符证书（只能用 DNS-01 验证，例如 certbot 的 DNS 插件或 Caddy 的 DNS 模块）。然后二选一：
  - 网关自己做 TLS：`.env` 里设 `TLS_DIR`、`TLS_CERT_FILE`、`TLS_KEY_FILE`、`GATEWAY_ADDR=:443`、`GATEWAY_SCHEME=https`、`SANDBOX_DOMAIN=sandbox.example.com`、`GATEWAY_DOMAIN=sandbox.example.com`。
  - 前面放 Caddy / Nginx / 云负载均衡终止 TLS，再转发到网关 8000，并设 `GATEWAY_BEHIND_TLS=1`、`GATEWAY_SCHEME=https`。

## 多节点

每台计算节点只需要 Docker + gVisor 和 `sandbox-manager`：

```bash
INTERNAL_SECRET=... sandbox-manager --addr 10.0.0.12:8081 \
  --controlplane-url http://10.0.0.10:8080 --node-name node-12 \
  --advertise-url http://10.0.0.12:8081 --capacity 30
```

- 节点 8081 端口只应对控制面和网关开放（内网或安全组），它用 `INTERNAL_SECRET` 鉴权。
- 控制面按“已用 / 容量”最低的在线节点调度；`POST /v1/admin/nodes/{name}/drain` 让节点不再接新沙箱。
- 节点每 10 秒上报一次心跳，控制面据此对账：节点上消失的沙箱标记为 `lost` 并清理工作区卷；控制面已删除但节点上还在的沙箱会被删除。
- 网关和控制面都是无状态的，可以多副本运行。

## 安全要点

- 对外只暴露控制面和网关。沙箱的 sandboxd token 只存在于节点（容器 label），永远不发给客户端；客户端拿到的是控制面签发、默认 1 小时过期的访问令牌，只对一个沙箱有效。
- `ADMIN_API_KEY`、`INTERNAL_SECRET`、`TOKEN_SIGNING_KEY` 不要复用；轮换 `TOKEN_SIGNING_KEY` 会让已发出的访问令牌全部失效。
- 生产环境请设置 `CREDENTIALS_KEYS`（`gen-secrets.sh` 会生成），存储的凭据用它加密，可以独立于 `TOKEN_SIGNING_KEY` 轮换，见 [security.md](security.md#密钥轮换)。
- API Key 在数据库里只存 SHA-256 哈希。
- 默认只能用模板创建沙箱；`ALLOW_CUSTOM_IMAGES=1` 才允许调用方指定任意镜像。
- 沙箱的网络出口、凭据注入和宿主机防火墙见 [security.md](security.md)。
