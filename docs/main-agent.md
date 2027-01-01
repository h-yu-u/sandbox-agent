# 主 Agent

QA Studio（`apps/qa-web`）的对话由一个主 Agent 负责。用户只和它说话：闲聊、解释、追问报告它自己回答；需要动手时，它把任务交给沙箱里的子 Agent（Claude Code、Codex、OpenCode），再用自己的话转述结果。

每一轮对话只有一条状态消息，内容原地更新：现在在做什么（标题）、哪个工具在干活（工具条）、第几步、用了多久。结束后它收成一行摘要，正式回复出现在下面。点开它可以看到这一轮完整的活动记录，子 Agent 的步骤缩进在对应任务下面。

代码在 `apps/qa-web/server/src/agent/`，一期和 BFF 跑在同一个进程里。它只依赖沙箱客户端、harness 解析和 QA 会话存储，以后可以整体拆成独立服务。

## 模型接入

主 Agent 只用 OpenAI 兼容的 Chat Completions 接口（`POST {base_url}/chat/completions`，带 `tools`，流式返回），Magpie、模型厂商的 API、vLLM、Ollama 都可以接。模型分三个角色：

- `fast`：日常对话和调工具，必填。
- `strong`：模型调用 `plan` 工具，或连续 3 次工具失败时切过去。不配时用 `fast`。
- `fallback`：前面的模型连不上、返回 5xx、拒绝请求，或 8 秒内没有首个 token 时依次换用。已经开始给用户输出文字后不再换模型。

最简单的配置只用环境变量，默认连本机的 Magpie：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AGENT_MODEL_BASE_URL` | `MAGPIE_URL`，再不行是 `http://127.0.0.1:3425` | 没有 `/v1` 时自动补上 |
| `AGENT_MODEL_API_KEY` | `MAGPIE_API_KEY` | |
| `AGENT_MODEL_FAST` | `deepseek/deepseek-flash` | |
| `AGENT_MODEL_STRONG` | 空 | |
| `AGENT_MODEL_FALLBACK` | 空 | 逗号分隔 |
| `AGENT_MODEL_INCLUDE_USAGE` | `1` | 服务端不认 `stream_options` 时设为 `0` |
| `AGENT_FIRST_TOKEN_TIMEOUT_MS` | `8000` | |
| `AGENT_REQUEST_TIMEOUT_MS` | `120000` | |

要接多个提供方，用 `AGENT_MODELS_FILE` 指向一个 YAML（或 JSON）文件：

```yaml
providers:
  - id: magpie
    base_url: http://127.0.0.1:3425/v1
    api_key_env: MAGPIE_API_KEY
  - id: local
    base_url: http://127.0.0.1:8000/v1
    include_usage: false
roles:
  fast:   { provider: magpie, model: deepseek/deepseek-flash }
  strong: { provider: magpie, model: claude/claude-sonnet-5-5 }
  fallback:
    - { provider: local, model: qwen3-32b }
first_token_timeout_ms: 8000
```

`GET /api/models` 列出各角色和提供方的模型，`GET /api/models?probe=1` 会给每个角色的模型发一个带工具的小请求，看它能不能连上、会不会调工具。

子 Agent 不受影响：沙箱里的 harness 仍按 `sync-magpie-config` 生成的配置走 Magpie。QA Studio 输入框下的「高级设置」选的是派活时用哪个子 Agent 和哪个模型。

## 工具

| 工具 | 作用 |
| --- | --- |
| `run_in_sandbox` | 把任务交给子 Agent：`kind=qa` 在实时浏览器里测试，`kind=code` 改代码、跑测试。子 Agent 的会话会保留，下一次派活接着用 |
| `report_read` | 读沙箱里最近一次 `report.json` |
| `replay_run` | 回放录好的用例，见 [replay.md](replay.md) |
| `plan` | 切换到 `strong` 模型做规划 |

每个工具的参数里都有必填的 `intent`：模型用一句话说明为什么做这一步，它就是状态消息的标题。每轮最多 25 次工具调用。

## 子 Agent 怎么说话

沙箱镜像里有一个 `agent-say` 命令，它本身什么都不做，BFF 从 harness 的工具调用里认出它：

- `agent-say "登录页打开了，先试空密码"`：更新状态消息的标题。
- `agent-say --need-human "请在右侧浏览器完成短信验证"`：状态消息变成“等你处理”，出现“我已完成”按钮。它取代了原来的 `[NEED_HUMAN]` 标记，旧标记仍然能识别。

什么时候说、怎么说写在 `qa-sop.md` 的 “Talking to the User” 里，每次派活时任务描述末尾也会重复两句要点。子 Agent 超过 20 秒没说话时，标题换成它最近一次工具调用的描述。

## 状态消息的更新规则

- 一个标题至少显示 1.2 秒再换，期间的多次更新只取最后一次。
- 300 毫秒内结束的工具调用只进活动记录，不在工具条上闪。
- “等你处理”、完成、出错这几种状态立即生效。
- 系统开了“减少动态效果”时，关掉流光、旋转和脉冲，只保留颜色变化。标题区是 `aria-live="polite"`。

## 接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/conversations` | 对话列表 |
| POST | `/api/conversations` | 新建对话（`kind` 为 `main` 或 `side`） |
| GET | `/api/conversations/{id}` | 消息、每轮的最终状态、正在进行的一轮，以及 `lastEventId` |
| DELETE | `/api/conversations/{id}` | 删除对话 |
| POST | `/api/conversations/{id}/messages` | 发消息，开始一轮；上一轮没结束时返回 409 |
| GET | `/api/conversations/{id}/events` | SSE 事件流，用 `Last-Event-ID` 或 `?after=` 续上 |
| POST | `/api/turns/{id}/stop` | 停止一轮，连同子 Agent |
| GET | `/api/turns/{id}/steps` | 一轮的完整活动记录 |
| GET | `/api/models` | 模型和角色 |

QA 会话的 id 就是它的对话 id，第一次打开时自动创建，并驱动这个会话的沙箱和实时浏览器。其他对话需要动手时会自动创建一个沙箱。

事件流里的事件：`turn.start`、`status`（阶段、标题、工具条、步数）、`step`（活动记录，开始和结束各一次）、`reply.delta`、`reply.reset`（先流出的文字后面跟了工具调用，前端清掉）、`turn.end`，以及 `resync`（错过的事件已经找不回，比如 BFF 重启过，前端重新加载对话）。

数据存在 `QA_DATA_DIR/agent.db`（SQLite，用 Node 22.13 起自带的 `node:sqlite`）。BFF 重启时，没跑完的轮次记为出错。

## 还没做

运行中插话（现在返回 409）、审批卡片、记忆、定时任务、不支持工具调用的模型的提示词兜底，留给后面几期。
