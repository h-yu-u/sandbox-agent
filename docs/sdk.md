# SDK

三个 SDK 的形状一致：`Client` 用组织 API Key（`sk_…`）调用控制面，创建或取得沙箱后得到一个 `Sandbox` 句柄；句柄用短期访问令牌（`sbx1.…`）经网关访问沙箱，令牌到期前 2 分钟自动续期。`Sandbox.connect(apiUrl, token)` 可以直接连接单个 sandboxd、单机 manager 的 `/v1/sandboxes/{id}/api`，或一个网关地址，这种句柄没有生命周期操作。

| 能力 | TypeScript (`sdk/typescript`) | Python (`sdk/python`) | Go (`pkg/sandbox`) |
| --- | --- | --- | --- |
| 创建 / 取得 / 列出 / 删除 | `client.create/get/list/delete` | 同左 | `Client.Create/Get/List/Delete` |
| 暂停 / 恢复 / 保活 / 删除 | `sb.pause/resume/keepalive/kill` | 同左 | `Pause/Resume/Keepalive/Kill` |
| 文件 | `sb.files.read/write/list/stat/exists/mkdir/move/remove/watch` | 同左 | `ReadFile/WriteFile/ListFiles/Mkdir/Move/Remove` |
| 命令 | `sb.commands.run(cmd, {onStdout})` | `sb.commands.run(cmd, on_stdout=)` | `Run/RunStream` |
| 后台进程 | `commands.start` → `Process.logs/follow/wait/sendStdin/kill` | 同左 | `Start/ProcessLogs/SendStdin/KillProcess` |
| 终端 | `sb.terminal.open({onData})` → `write/resize/close`，`session` 重连 | `sb.terminal.open(on_data)` | （用 WebSocket 直连 `/pty`） |
| 浏览器 | `sb.browser.goto/snapshot/click/type/press/scroll/evaluate/screenshot/cdp` | 同左 | `Goto/Snapshot/Click/Type/Press/Scroll/Eval/Screenshot` |
| 端口与预览 | `sb.ports.list/waitFor`，`sb.previewUrl(port)` | `ports.list/wait_for`，`preview_url(port)` | `Ports`，`PreviewURL` |
| 人看的链接 | `sb.urls()` → `vnc`（桌面）、`ide`、`preview`、`cdp` | `sb.urls()` | `URLs` |

浏览器操作的目标三选一：CSS 选择器、`snapshot()` 里的 `[ref=eN]`、或视口坐标 x/y。

## TypeScript

Node 22+ 或浏览器，零运行时依赖（全局 `fetch` 和 `WebSocket`）。

```ts
import { SandboxClient } from "@sandbox-agent/sdk";

const client = new SandboxClient({ baseUrl: "http://localhost:8080", apiKey: process.env.SANDBOX_API_KEY });
const sb = await client.create({ metadata: { task: "demo" } });
try {
  await sb.files.write("app/index.html", "<h1>hi</h1><button>Go</button>");
  const web = await sb.commands.start("python3 -m http.server 3000", { cwd: "app" });
  await sb.ports.waitFor(3000);

  await sb.browser.goto("localhost:3000");
  const snap = await sb.browser.snapshot();          // - button "Go" [ref=e7]
  await sb.browser.click({ ref: snap.match(/button "Go" \[ref=(e\d+)\]/)![1] });

  console.log("给人看：", await sb.previewUrl(3000), (await sb.urls()).vnc);

  // Playwright 接管同一个浏览器
  const { endpoint, headers } = await sb.browser.cdp();
  // const browser = await chromium.connectOverCDP(endpoint, { headers });

  const r = await sb.commands.run("npm test", { onStdout: (d) => process.stdout.write(d) });
  await web.kill();
} finally {
  await sb.kill();
}
```

## Python

Python 3.10+，依赖 `httpx` 和 `websockets`。

```python
from sandbox_agent import SandboxClient

client = SandboxClient()                     # SANDBOX_API_URL, SANDBOX_API_KEY
with client.create() as sb:                  # 退出时删除
    r = sb.commands.run("pip install -q requests && python3 -c 'import requests; print(requests.__version__)'")
    print(r.exit_code, r.stdout)
    proc = sb.commands.start("python3 -m http.server 3000", name="web")
    sb.ports.wait_for(3000)
    sb.browser.goto("localhost:3000")
    print(sb.browser.snapshot())
    for chunk in proc.follow():              # 流式读取后台进程输出
        ...
```

## Go

```go
c := sandbox.NewClient("http://localhost:8080", os.Getenv("SANDBOX_API_KEY"))
sb, _ := c.Create(ctx, sandbox.CreateOptions{})
defer sb.Kill(ctx)
res, _ := sb.Run(ctx, sandbox.Command{Cmd: "go version"})
```

## 本地域名

本地部署用 `*.sandbox.localhost`。浏览器会把它解析到 127.0.0.1，但 Node 和 Python 默认不会。Go 和 Python SDK 自带的 HTTP 客户端会把 `*.localhost` 解析到 127.0.0.1；Node 下请用真实的泛域名 DNS，或像 `sdk/typescript/test/sdk.test.mjs` 那样在进程里改写 `dns.lookup`。

## 测试

```bash
set -a; . deploy/.env; set +a
scripts/e2e-sdk.sh        # 新建一个组织，依次跑 MCP、TypeScript、Python 的端到端测试
```
