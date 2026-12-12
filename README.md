# sandbox-agent

给 AI agent 用的编码沙箱：agent 可以在里面写代码、跑命令、启动 dev server，并用一个真实的浏览器打开 `localhost` 查看结果；人可以通过 noVNC 实时观看和接管同一个浏览器。

当前完成的是设计文档里的**阶段 1：单机自研沙箱**。

```
             ┌──────────────── sandbox-manager (宿主机) ────────────────┐
  agent/SDK ─┤ /v1/sandboxes          创建 / 暂停 / 恢复 / 删除         │
  浏览器    ─┤ /v1/sandboxes/{id}/api/*  → 转发到沙箱内 sandboxd        │
             │ {port}-{id}.localhost  → 预览 dev server                  │
             └───────────────┬──────────────────────────────────────────┘
                             │ Docker API（默认 runtime = runsc / gVisor）
           ┌─────────────────▼──── 沙箱容器（一个沙箱一个容器）──────────┐
           │ sandboxd :49983  唯一入口：文件 / 进程 / 终端 / 浏览器 / 端口 │
           │   ├─ Chromium（Xvfb :99，CDP 127.0.0.1:9222）              │
           │   ├─ x11vnc + noVNC（127.0.0.1:6080）  → /vnc/              │
           │   ├─ code-server（127.0.0.1:8443，可选） → /ide/            │
           │   └─ 用户的 dev server（任意端口）     → /proxy/{port}/     │
           │ /workspace = 独立 Docker 卷                                 │
           └─────────────────────────────────────────────────────────────┘
```

## 组成

| 目录 | 内容 |
| --- | --- |
| `cmd/sandboxd`, `internal/sandboxd` | 沙箱内守护进程（Go，单个静态二进制） |
| `cmd/sandbox-manager`, `internal/manager` | 宿主机管理服务：通过 Docker API 管理沙箱、转发 API、预览路由、空闲回收 |
| `internal/docker` | 极简 Docker Engine API 客户端（不依赖官方 SDK） |
| `images/sandbox` | All-in-One 沙箱镜像：Ubuntu 24.04 + Node 24 + Python 3.12 + pnpm/uv + Chromium + Xvfb + noVNC + code-server |
| `scripts/smoke-test.sh` | 端到端冒烟测试 |
| `docs/api.md` | API 参考 |

## 快速开始

需要 Docker（BuildKit）和 Go 1.25。生产或多租户使用请安装 [gVisor](https://gvisor.dev/docs/user_guide/install/)（`runsc install` 后重启 dockerd）。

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
- 沙箱 token 存在容器 label 里（manager 无状态、可重启），能访问 Docker 的人可以看到；阶段 2 改为存数据库。

## 已验证

在 gVisor（runsc release-20261207.4）和 runc 下：冒烟测试 15 项全部通过；外部 Playwright 通过 `/cdp` 连接并操作同一个浏览器；终端和 VNC 的 WebSocket 经 manager 转发正常；gVisor 沙箱创建约 2 秒，空闲暂停后首个请求约 50 ms 内自动恢复，dev server 不中断。

## 下一步（阶段 2）

控制面（PostgreSQL + Redis）、独立预览网关和通配符证书、Python/TS SDK、MCP Server、前端工作台页面。详见设计文档。

## 在 TLS 代理后构建

如果构建机的出网经过会替换证书的代理（apt 只能走 HTTPS），把代理的 CA 作为 BuildKit secret 传进去；不传时这一步什么都不做，镜像里也不会留下这个 CA：

```bash
make image BUILD_FLAGS="--network host --build-arg HTTPS_PROXY=$HTTPS_PROXY --secret id=build_ca,src=/path/to/ca.crt"
```
