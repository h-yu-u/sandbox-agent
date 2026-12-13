# sandbox-agent

给 AI agent 用的编码沙箱平台：agent 可以在里面写代码、跑命令、启动 dev server，并用一个真实的浏览器打开 `localhost` 查看结果；人可以通过 noVNC 实时观看和接管同一个浏览器。

两种用法：

- **单机模式**：只跑 `sandbox-manager`，一个进程管理本机的沙箱，适合开发和自用。
- **平台模式**：控制面 + 网关 + 多个计算节点，带组织、API Key、配额、预览域名、审计和用量，适合多租户上线。部署见 [docs/deploy.md](docs/deploy.md)。

```
 SDK / MCP / Web 工作台
        │ API Key                         │ 短期访问令牌 (sbx1.…)
        ▼                                 ▼
 ┌──────────────┐  Redis 路由表   ┌──────────────────────────────┐
 │ controlplane │ ─────────────▶ │ gateway                      │
 │ PostgreSQL   │ ◀── 唤醒 ───── │ {id}.域名        → sandboxd   │
 └──────┬───────┘                │ {port}-{id}.域名 → dev server │
        │ 调度 / 心跳             └──────────────┬───────────────┘
        ▼                                        ▼
 ┌────────────────────── 节点 (sandbox-manager) ─────────────────────┐
 │ Docker + gVisor：每个沙箱一个容器，/workspace 是独立卷             │
 │ ┌─ 沙箱 ─────────────────────────────────────────────────────────┐ │
 │ │ sandboxd :49983 唯一入口：文件 / 进程 / 终端 / 浏览器 / 端口    │ │
 │ │ Chromium（Xvfb, CDP）· noVNC · code-server · 用户的 dev server │ │
 │ └────────────────────────────────────────────────────────────────┘ │
 └────────────────────────────────────────────────────────────────────┘
```

## 组成

| 目录 | 内容 |
| --- | --- |
| `cmd/sandboxd`, `internal/sandboxd` | 沙箱内守护进程（Go，单个静态二进制） |
| `cmd/sandbox-manager`, `internal/manager` | 节点 / 单机管理服务：在 Docker 或 Kubernetes 上管理沙箱、转发 API、空闲回收、向控制面发心跳 |
| `internal/kube`, `deploy/k8s` | Kubernetes 后端（Pod + PVC + RuntimeClass）和部署清单，见 [docs/kubernetes.md](docs/kubernetes.md)，其中也包括 Kata/Firecracker 和内存快照 |
| `cmd/controlplane`, `internal/controlplane` | 控制面：组织、API Key、配额、模板、调度、节点对账、空闲回收、审计、用量（PostgreSQL + Redis） |
| `cmd/gateway`, `internal/gateway` | 网关：按子域名路由到沙箱和预览，校验访问令牌，暂停时自动唤醒 |
| `internal/accesstoken`, `internal/routes` | 访问令牌签名、控制面与网关之间的 Redis 约定 |
| `cmd/egress-proxy`, `internal/egress` | 出网代理：按组织白名单放行、拦截内网和元数据地址、限速、凭据注入，见 [docs/security.md](docs/security.md) |
| `internal/metrics` | Prometheus 指标（创建和唤醒耗时、节点水位、出网拦截数、长连接数），见 [docs/metrics.md](docs/metrics.md) |
| `internal/web` | Web 工作台：沙箱列表、文件树、编辑器、终端（xterm.js）、桌面（noVNC）、端口预览 |
| `pkg/sandbox` | Go 客户端 |
| `cmd/sandbox-mcp` | MCP Server（stdio / Streamable HTTP），见 [docs/mcp.md](docs/mcp.md) |
| `sdk/typescript`, `sdk/python` | TypeScript / Python SDK，见 [docs/sdk.md](docs/sdk.md) |
| `deploy/` | docker compose 一键部署 |
| `internal/docker` | 极简 Docker Engine API 客户端（不依赖官方 SDK） |
| `images/sandbox` | All-in-One 沙箱镜像：Ubuntu 24.04 + Node 24 + Python 3.12 + pnpm/uv + Chromium + Xvfb + noVNC + code-server |
| `scripts/smoke-test.sh`, `scripts/e2e-platform.sh`, `scripts/e2e-sdk.sh` | 沙箱冒烟测试、平台端到端测试、SDK 与 MCP 端到端测试 |
| `docs/replay.md` | 前端回放测试：kpc agent bridge 通道、strict 判定、确定性环境、网络 mock、录制与 `sandboxd replay` |
| `docs/api.md` | API 参考 |

## 快速开始

需要 Docker（BuildKit）和 Go 1.26。生产或多租户使用请安装 [gVisor](https://gvisor.dev/docs/user_guide/install/)（`runsc install` 后重启 dockerd）。

```bash
make image                      # 构建沙箱镜像（约 3 GB）
make test                       # 单元测试

# 方式一：直接跑一个沙箱（不经过 manager）
make run-sandbox                # sandboxd 在 127.0.0.1:49983，token = dev
make smoke                      # 另开终端跑冒烟测试

# 方式二：通过 manager 管理多个沙箱
MANAGER_API_KEY=dev make run-manager          # 默认 gVisor；没装 gVisor 时加 --runtime runc 仅供本地开发
curl -s -H 'Authorization: Bearer dev' -X POST localhost:8080/v1/sandboxes | jq
```

创建沙箱返回的内容里有可以直接用的链接：

- `api_url`：沙箱 API（带 manager API Key 或沙箱 token 访问）
- `vnc_url`：在浏览器里打开即可实时看到并操作沙箱里的 Chromium
- `ide_url`：code-server
- `preview_url`：把 `{port}` 换成 dev server 端口，例如 `http://5173-<id>.localhost:8080/?token=...`（浏览器会把 `*.localhost` 解析到本机，无需配置 DNS）

## agent 的一轮典型工作

```bash
API=http://localhost:8080/v1/sandboxes/<id>/api; H='Authorization: Bearer dev'

curl -H "$H" -X POST "$API/process/run" -d '{"cmd":"pnpm create vite app --template react && cd app && pnpm i","timeout_ms":300000}'
curl -H "$H" -X POST "$API/process/start" -d '{"cmd":"pnpm dev --host","cwd":"app","name":"dev"}'
curl -H "$H" "$API/ports"                                        # 看到 5173
curl -H "$H" -X POST "$API/browser/goto" -d '{"url":"localhost:5173"}'
curl -H "$H" "$API/browser/snapshot?format=text"                 # 可访问性树，带 ref
curl -H "$H" -X POST "$API/browser/click" -d '{"ref":"e12"}'
curl -H "$H" "$API/browser/screenshot" -o shot.png
curl -H "$H" -X POST "$API/files/write?path=app/src/App.jsx" --data-binary @App.jsx
```

也可以让 Playwright 直接接管同一个浏览器：

```js
const { http_url } = await (await fetch(`${API}/browser/cdp`, { headers })).json();
const browser = await chromium.connectOverCDP(http_url, { headers });
const page = browser.contexts()[0].pages()[0];
```

## 安全默认值

- manager 默认用 gVisor（`runsc`）运行沙箱；`runc` 必须显式开启，只适合本地开发。
- 容器 `cap-drop ALL`，只加回 supervisord 和 sudo 必需的能力；不用 `--privileged`，不挂 Docker socket；限制内存（默认 4 GB、无 swap）、CPU（2 核）、PID 数（2048）。
- 沙箱内所有服务只监听 `127.0.0.1`，唯一入口是 sandboxd，需要 token。token 通过文件传给 sandboxd，不会出现在 agent 进程的环境变量里；转发给 dev server 的请求会去掉 token。
- 预览链接默认需要沙箱 token（首次带 `?token=`，之后靠 Cookie）；`--public-previews` 可关闭。
- Docker 后端把沙箱 token 存在容器 label 里（manager 无状态、可重启），能访问 Docker 的人可以看到，所以 Docker socket 只能给平台自己用。平台模式下外部调用方拿到的是控制面签发的短期访问令牌，看不到这个 token。

## 已验证

在 gVisor（runsc release-20261207.4）和 runc 下：冒烟测试 15 项全部通过；外部 Playwright 通过 `/cdp` 连接并操作同一个浏览器；终端和 VNC 的 WebSocket 经 manager 转发正常；gVisor 沙箱创建约 2 秒，空闲暂停后首个请求约 50 ms 内自动恢复，dev server 不中断。

## 平台模式快速开始

```bash
make image server-image
cp deploy/.env.example deploy/.env && deploy/gen-secrets.sh >> deploy/.env
make up                                   # PostgreSQL、Redis、控制面 :8080、网关 :8000、出网代理、一个节点
sudo deploy/host-firewall.sh              # 禁止沙箱访问宿主机上的服务
set -a; . deploy/.env; set +a
scripts/e2e-platform.sh                   # 平台端到端测试
scripts/e2e-sdk.sh                        # MCP、TypeScript、Python SDK 端到端测试
scripts/e2e-egress.sh                     # 出网白名单与凭据注入端到端测试
```

浏览器打开 `http://sandbox.localhost:8000/`，用 API Key 登录 Web 工作台。

接入 agent：MCP 见 [docs/mcp.md](docs/mcp.md)，代码里调用见 [docs/sdk.md](docs/sdk.md)。

详见 [docs/deploy.md](docs/deploy.md)。

## 在 TLS 代理后构建

如果构建机的出网经过会替换证书的代理（apt 只能走 HTTPS），把代理的 CA 作为 BuildKit secret 传进去；不传时这一步什么都不做，镜像里也不会留下这个 CA：

```bash
make image BUILD_FLAGS="--network host --build-arg HTTPS_PROXY=$HTTPS_PROXY --secret id=build_ca,src=/path/to/ca.crt"
```

## 使用国内镜像源构建

两个 Dockerfile 默认仍使用官方源；本地可通过 `BUILD_FLAGS` 传入可选镜像参数加速（`APT_MIRROR` 建议使用 `http://`，因为初始 `ubuntu:24.04` 镜像尚未安装 `ca-certificates`）：

```bash
make image BUILD_FLAGS="\
  --build-arg GOPROXY=https://goproxy.cn,direct \
  --build-arg APT_MIRROR=http://mirrors.tuna.tsinghua.edu.cn \
  --build-arg NODE_MIRROR=https://npmmirror.com/mirrors/node \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  --build-arg PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple \
  --build-arg BROWSER_SOURCE=zip \
  --build-arg CHROMIUM_ZIP_URL=https://registry.npmmirror.com/-/binary/playwright/builds/chromium/1243/chromium-linux-arm64.zip"

make server-image BUILD_FLAGS="--build-arg GOPROXY=https://goproxy.cn,direct"
```

说明：
- 上面示例中的 `CHROMIUM_ZIP_URL` 适用于 `arm64`（Apple Silicon / Linux ARM64），传 `BROWSER_SOURCE=zip` 时会完全跳过 `mcr.microsoft.com` 镜像拉取；`amd64` 可换为 `https://registry.npmmirror.com/-/binary/playwright/builds/chromium/1200/chromium-linux.zip`。
- 建议同时传 `CHROMIUM_ZIP_SHA256=<zip 的 sha256>`，构建时会校验下载的 Chromium；不传只打印警告。两个示例 URL 的 build 号（1243 / 1200）不同，请按 `PLAYWRIGHT_VERSION` 对应的 Chromium 版本选择，保证两种架构一致。
- 其他可选参数：`INSTALL_CODE_SERVER=false`（跳过 GitHub 上的 `code-server`）、`CODE_SERVER_MIRROR`（替换 `code-server` 下载前缀），以及基础镜像覆盖参数 `GOLANG_IMAGE`、`UBUNTU_IMAGE`、`PLAYWRIGHT_IMAGE`、`DISTROLESS_IMAGE`。

## 派生镜像：沙箱内置 Coding Harness（对接宿主机 Magpie）

如需在沙箱内直接运行 Claude Code、Codex、OpenCode，同时把真实 API Key / 订阅凭据留在宿主机的 Magpie 网关（默认 `http://host.docker.internal:3425`），可构建派生镜像：

```bash
make harness-image BUILD_FLAGS="--build-arg NPM_REGISTRY=https://registry.npmmirror.com"
MANAGER_API_KEY=dev ./bin/sandbox-manager --image sandbox-agent/sandbox-harness:dev --runtime runc
```

容器启动时会自动执行 `sync-magpie-config` 从 `$MAGPIE_URL/v1/models` 同步可用模型并生成三套配置；也可在沙箱内随时运行 `sync-magpie-config --list` 查看模型或 `sync-magpie-config --claude <id> --codex <id> --opencode <id>` 切换默认模型（平台模式可通过 `env` 传 `MAGPIE_URL=http://magpie.cred` 走 `egress-proxy` 凭据注入）。

注意：
- 直连宿主机的 Magpie 不经过 `egress-proxy` 白名单，沙箱内任何代码（包括被测网页诱导 agent 执行的代码）都能调用 Magpie 上的模型。多人或不可信场景请用平台模式（`MAGPIE_URL=http://magpie.cred`，由 egress-proxy 注入凭据），并为 Magpie 设置真实的 `MAGPIE_API_KEY`，不要沿用默认值 `magpie`。
- Linux 上的 Docker 默认解析不到 `host.docker.internal`（manager 不会添加 `host-gateway` 映射），需要把 `MAGPIE_URL` 改成宿主机可达的地址。

镜像架构跟随构建平台（Apple Silicon 上默认 arm64，并下载 arm64 的 Node.js）。需要 amd64 镜像（例如部署到 gVisor 集群）时显式指定平台：

```bash
make image BUILD_FLAGS="--platform linux/amd64 --build-arg GOPROXY=https://goproxy.cn,direct ..."
```
