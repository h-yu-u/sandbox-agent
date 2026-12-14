# 前端回放测试

sandboxd 可以把 agent 在页面上的一次操作录成用例，之后在干净的沙箱里稳定回放，用来测试 AI 生成的前端代码。它面向接入了 kpc 3.9 agent 插件（`createAgentPlugin`）的页面：这类页面在 `window.__AGENT_BRIDGE__` 上提供 `snapshot / query / act`，按组件的 ref 或标签操作，不依赖 DOM 结构。没有 bridge 的页面仍可用 `dom.*` 步骤和现有的 `/browser/*` 接口。

## 工作流

1. 启动 dev server，打开页面（`browser_navigate`）。`browser_agent_status` 确认页面有 bridge。
2. 设置确定性环境（`browser_set_env` 或 `POST /browser/env`），例如：

   ```json
   {"clock": "2026-01-01T09:00:00+08:00", "seed": 42, "timezone": "Asia/Shanghai", "locale": "zh-CN",
    "viewport": {"width": 1440, "height": 900}, "animations": false, "dialogs": "accept",
    "network": {"mode": "record", "dir": ".sandbox/replay/mocks/create-order", "url_filter": "/api/"},
    "reload": true}
   ```

3. `recording_start {"name": "create-order"}`，然后用 `browser_agent_act`（以及需要时的 `browser_click` / `browser_type`）完成流程。
4. `recording_stop` 把用例写到 `/workspace/.sandbox/replay/cases/create-order.json`。录制时的网络模式会改成 `replay`。
5. `replay_run {"repeat": 20}`（即 `sandboxd replay -repeat 20`）回放全部用例，报告写到 `/workspace/.sandbox/replay/reports/`，失败时附截图。

建议把 `.sandbox/replay/` 提交到业务仓库，用例和 fixture 跟代码一起评审。

在 harness 镜像里，agent 也可以直接用 `qa-browser` 完成同样的流程（`qa-browser env`、`record start/stop`、`agent act`、`replay`，见 `images/sandbox-harness/rootfs/etc/sandbox-harness/qa-sop.md`）。QA Studio（`apps/qa-web`）的「回放用例」页签列出沙箱里录好的用例，可以勾选后按次数、模式回放，并逐条展示历史回放报告：每次运行的步骤、失败原因、未命中的 mock 和失败截图。

## 步骤格式

```json
{
  "ref": "bill-types", "action": "setValue", "args": ["postpaid"],
  "waitFor": {"ref": "bill-types", "value": "postpaid"},
  "kind": "select", "label": "计费方式",
  "expect": {"value": "postpaid"}
}
```

- `ref`、`action`、`args`、`waitFor`、`confirm` 原样交给 `bridge.act`，可以直接从 kpc 文档复制。
- `kind`、`label`、`expect`、`fallback` 是平台字段。录制时如果步骤没有 `waitFor` 和 `expect`，会把目标组件稳定后的值记成 `expect.value`。
- `dom.click`、`dom.type`（参数 `{text, clear, submit}`）、`dom.goto`（参数 URL）不经过 bridge，按 `fallback` 的 `agent_ref`、`selector`、`text`、`name` 依次找元素，用真实鼠标键盘事件操作。录制 `browser_click` / `browser_type` 时自动生成。

## 判定规则（strict，默认开启）

sandboxd 每次只把一个步骤交给 `bridge.act`，之后等待页面空闲，再判定。以下任一情况算失败，并停止后续步骤：

- `bridge.act` 抛错，或返回 `ok: false`；
- 步骤结果里动作返回值为 `false`（kpc 3.9.1 会把它记入步骤但整批仍可能 ok）；
- `waitFor` 未满足或超时；
- `expect` 与稳定后的组件状态不一致；
- `replay` 模式下有请求找不到 fixture。

`strict: false` 只保留前两条中的 `ok: false` 和抛错。kpc bridge 报告的确切结构以其源码为准；目前按 `steps[].ok`、`steps[].error`、`steps[].result|returned|return|returnValue === false`、`steps[].waitFor.ok|timedOut` 识别。

空闲的定义：无进行中的请求（EventSource、WebSocket 和超过 15 秒的长轮询除外）、页面上没有 `[data-agent-busy]`、没有在跑的有限次动画，三者连续保持 300ms。

## 交互模式

`mode: "interactive"` 时，`setValue`（字符串参数）、`clear`、`press`、`click` 会在带 `data-agent-ref` 的元素上用真实点击和输入完成（`setValue` 会找元素里的 input），再用 bridge 读状态判定。没有对应元素或参数不是字符串时退回 bridge。这能发现直接调用组件方法发现不了的问题，例如被遮挡、焦点和失焦校验。kpc 若提供按 ref 取元素的接口，可以覆盖全部组件。

## 网络录制与 mock

只拦截页面的 XHR 和 fetch（CDP `Fetch` 域，看得到 HTTPS 明文，应用不用改）。

| 模式 | 行为 |
| --- | --- |
| `live` | 不拦截（默认） |
| `record` | 请求照常发出，响应存为 fixture |
| `replay` | 只用 fixture；没有 fixture 的请求直接失败，并记为 miss |
| `replay-fallthrough` | 有 fixture 用 fixture，没有就放行并补录 |

fixture 目录里是 `index.json` 和 `bodies/` 下的响应体，可以手改，例如改成空列表或 500 来测异常路径。匹配规则：

- 方法 + 路径 + 排序后的 query，不含主机和端口；
- JSON 请求体按规范化后的内容哈希；GraphQL（带 `operationName` 的 JSON）按操作名 + variables 哈希；
- `ignore` 列出的字段不参与匹配，默认 `_ _t t ts timestamp nonce sign signature traceId requestId`；
- 同一请求多次出现时按顺序回放，超出录制次数时重复最后一次；
- 不保存请求头，响应头去掉 `Set-Cookie`、`Content-Encoding` 等。

服务端发起的请求（SSR、BFF）不经过浏览器，拦截不到。

## 已知限制

- `sandboxd replay` 进程自己连 Chromium。回放时不要同时用 `/browser/*` 操作同一个页面。
- 环境脚本（时钟、随机种子、对话框、动画）从下一次导航开始生效，设置时传 `reload: true` 可立即生效。
- 当前只有 Go 客户端（`pkg/sandbox`）和 MCP 工具，TypeScript / Python SDK 尚未加入。
