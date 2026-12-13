# 网络出口与凭据

## 网络结构

```
 沙箱 (gVisor)  ── sandbox-egress（internal，无外网路由）──▶ egress-proxy :3128 ──▶ 互联网
      │                                                         │
      └─ HTTP(S)_PROXY=http://{id}:{token}@10.250.0.2:3128     └─ 向控制面取该沙箱的策略
```

- 沙箱只连在 Docker 的 `internal` 网络 `sandbox-egress` 上，没有直接出网的路由；唯一出口是 egress-proxy。
- 节点创建沙箱时写入 `HTTP_PROXY` / `HTTPS_PROXY`（以及小写版本）和 `NO_PROXY=localhost,127.0.0.1,::1,.localhost`。代理密码是 `HMAC(INTERNAL_SECRET, 沙箱 ID)`，代理据此识别沙箱，不需要查表。
- curl、pip、npm、git、apt 等都会读这些环境变量。Chromium 不能在 `--proxy-server` 里带密码，所以它连 sandboxd 在 `127.0.0.1:3129` 上的转发器，由转发器补上凭据；`localhost` 不走代理，agent 照常打开自己的 dev server。
- `deploy/host-firewall.sh` 在宿主机的 `sbx-egress0` 网桥上丢弃沙箱主动发起的连接，否则沙箱能通过网桥地址访问宿主机上监听 `0.0.0.0` 的服务（实测控制面 8080 可达，加规则后不可达）。规则不持久，需要加进开机脚本。
- 代理地址用固定 IP（`EGRESS_IP`，默认 `10.250.0.2`，子网 `SANDBOX_SUBNET`）而不是容器名，因为 gVisor 沙箱用不了 Docker 的内置 DNS。沙箱自己也没有 DNS，域名都由代理解析。

## 代理做什么

| 检查 | 说明 |
| --- | --- |
| 身份 | `Proxy-Authorization` 必须是某个沙箱的 ID + token，否则 407 |
| 白名单 | 优先级：沙箱的 `egress_allow`，然后是组织的，最后是平台默认 `DEFAULT_EGRESS_ALLOW`（默认 `*`）。格式：`github.com`（只匹配它本身）、`*.npmjs.org`（只匹配子域名）、`*`（任意公网地址）、`[]`（全部禁止） |
| 地址 | 代理自己解析域名，只连公网地址：拒绝 127/8、10/8、172.16/12、192.168/16、169.254/16（云元数据）、100.64/10、IPv6 私有和链路本地地址等。检查的地址就是实际连接的地址，DNS 重绑定无效 |
| 端口 | 默认只允许 80 和 443（`EGRESS_PORTS`） |
| 限速 | 每个沙箱每秒 20 个新连接或请求，突发 100（`--rate`、`--burst`） |
| 审计 | 被拒绝的请求和凭据使用写入审计日志（`egress.denied`、`egress.credential`） |

沙箱创建时可以用 `egress_allow` 收窄组织白名单，不能放宽（会返回 400）。`*.github.com` 下可以申请 `*.api.github.com` 这种更窄的通配符。组织白名单之后再收紧时，已有沙箱的列表会按新的组织白名单取交集，代理最多 15 秒（策略缓存时间）后生效。管理员用 `PATCH /v1/admin/orgs/{id}` 设置组织白名单，例如：

```bash
curl -H "Authorization: Bearer $ADMIN_API_KEY" -X PATCH localhost:8080/v1/admin/orgs/org_xxx \
  -d '{"egress_allow":["github.com","*.github.com","*.githubusercontent.com","registry.npmjs.org","pypi.org","files.pythonhosted.org"]}'
```

## 凭据注入：密钥不进沙箱

组织把上游 API 的密钥存在控制面（AES-256-GCM 加密，API 只返回名称和 header 名，不返回值）。加密密钥来自 `CREDENTIALS_KEYS`，和访问令牌的签名密钥分开，密文带密钥 ID（见下文「密钥轮换」）：

```bash
curl -H "Authorization: Bearer sk_..." -X PUT localhost:8080/v1/credentials/anthropic \
  -d '{"upstream":"https://api.anthropic.com","headers":{"x-api-key":"sk-ant-..."}}'
```

沙箱里的程序改用 `http://anthropic.cred` 作为 base URL（例如在模板的 env 里设 `ANTHROPIC_BASE_URL=http://anthropic.cred`），请求经过代理时：

1. 代理认出 `*.cred`，按组织的凭据表找到上游；
2. 删掉沙箱发来的同名 header，换上真实密钥，用 TLS 连上游；
3. 响应里删掉同名 header，流式返回（SSE 不缓冲）；
4. 记一条 `egress.credential` 审计。

沙箱的环境变量、文件和进程里都没有密钥（端到端测试会检查）。限制：同组织的任何沙箱都能**使用**这些凭据（但拿不到值），需要更细的权限时按组织拆分。

### 密钥轮换

`CREDENTIALS_KEYS` 的格式是 `id:secret,id:secret`，第一个是当前密钥，后面的只用来解密旧密文（每个 secret 至少 32 字节）：

```bash
CREDENTIALS_KEYS=2026b:<新密钥>,2026a:<旧密钥>
```

1. 把新密钥加在最前面，旧密钥留在后面，重启控制面；
2. 控制面启动时会把用旧密钥加密的凭据全部换成新密钥重新加密（日志里有 `credentials moved to the current key`），之后代理读取时遇到漏掉的也会顺手换掉；
3. 等所有凭据都换完（`SELECT count(*) FROM credentials WHERE sealed NOT LIKE 'c1.2026b.%'` 为 0），再去掉旧密钥。

没有设置 `CREDENTIALS_KEYS` 时，加密密钥由 `TOKEN_SIGNING_KEY` 派生（ID 为 `legacy`），只适合开发环境；控制面启动时会告警。从 legacy 迁移的方法同上：设置 `CREDENTIALS_KEYS` 后，legacy 密文会自动换成新密钥，迁移完成前不要轮换 `TOKEN_SIGNING_KEY`。

## 沙箱内部的 token

sandboxd 的 token 写在 `/run/sandbox/token`，不放进环境变量，这样 agent 跑的程序不会在日志或 `env` 输出里意外带出它。但沙箱里的 `agent` 用户有免密 sudo，所以这不是对沙箱内主动读取的隔离：沙箱里的代码能读到这个 token。这是有意的取舍，因为这个 token 只能操作它所在的这个沙箱，而沙箱里的代码本来就能完全控制这个沙箱，读到它不会扩大权限。平台模式下外部调用方用的是控制面签发的访问令牌，网关再换成节点上的 sandboxd token，这个 token 不会离开节点。

## 测试

```bash
set -a; . deploy/.env; set +a
scripts/e2e-egress.sh      # 默认：pypi.org 放行、example.com 拒绝
```

检查项：白名单放行与拒绝、沙箱不能放宽白名单、元数据地址被拒、没有直接出网路由、访问不到宿主机服务、每个沙箱独立的代理凭据、凭据只显示名称、代理能拿到解密后的值、沙箱里看不到密钥、审计日志有拒绝记录。

## 不在范围内

- 不做 TLS 中间人：对普通 HTTPS 只能按域名（CONNECT 目标）控制，看不到路径和内容。
- 只代理 HTTP 和 HTTPS。SSH（如 `git@github.com`）、数据库协议等不经过代理，因此不可用；需要时改用 HTTPS。
