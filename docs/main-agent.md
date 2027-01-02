# 主 Agent

QA Studio（`apps/qa-web`）的对话由一个主 Agent 负责。用户只和它说话：闲聊、解释、追问报告它自己回答；需要动手时，它把任务交给沙箱里的子 Agent（Claude Code、Codex、OpenCode），再用自己的话转述结果。

每一轮对话只有一条状态消息，内容原地更新：现在在做什么（标题）、哪个工具在干活（工具条）、第几步、用了多久。结束后它收成一行摘要，正式回复出现在下面。点开它可以看到这一轮完整的活动记录，子 Agent 的步骤缩进在对应任务下面。

代码在 `apps/qa-web/server/src/agent/`，和 BFF 跑在同一个进程里。它只依赖沙箱客户端、harness 解析和 QA 会话存储，以后可以整体拆成独立服务。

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
| `AGENT_MODEL_TOOLS` | `auto` | 模型怎么调工具，见下面 |
| `AGENT_MODEL_INCLUDE_USAGE` | `1` | 服务端不认 `stream_options` 时设为 `0` |
| `AGENT_FIRST_TOKEN_TIMEOUT_MS` | `8000` | |
| `AGENT_REQUEST_TIMEOUT_MS` | `120000` | |
| `AGENT_TURN_TOKEN_BUDGET` | `400000` | 一轮最多用多少 token，到了就收尾回复；`0` 不限 |
| `AGENT_PROBE_ON_START` | `1` | 启动时测一遍每个角色的模型，结果写进日志；`0` 关掉 |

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
    - { provider: local, model: qwen3-32b, tools: prompt }
first_token_timeout_ms: 8000
```

`GET /api/models` 列出各角色和提供方的模型，`GET /api/models?probe=1` 会给每个角色的模型发一个带工具的小请求，看它能不能连上、会不会调工具。

有的模型或网关不支持工具调用。`tools` 有三种取值：`native` 用接口自带的工具调用；`prompt` 把工具说明写进提示词，让模型按约定的 JSON 格式回复；`auto`（默认）先用 `native`，接口拒绝工具，或启动探测发现工具被悄悄丢掉时，改用 `prompt`。

子 Agent 不受影响：沙箱里的 harness 仍按 `sync-magpie-config` 生成的配置走 Magpie。QA Studio 输入框下的「高级设置」选的是派活时用哪个子 Agent 和哪个模型。

## 工具

| 工具 | 作用 |
| --- | --- |
| `run_in_sandbox` | 把任务交给子 Agent：`kind=qa` 在实时浏览器里测试，`kind=code` 改代码、跑测试。子 Agent 的会话会保留，下一次派活接着用。`background: true` 放到后台跑 |
| `report_read` | 读沙箱里最近一次 `report.json` |
| `replay_run` | 回放录好的用例，见 [replay.md](replay.md) |
| `job_stop` | 停掉一个后台任务 |
| `ask_approval` | 做不可撤销的事之前先问用户 |
| `memory_save`、`memory_forget` | 记住、忘掉一条信息 |
| `schedule_create`、`schedule_cancel` | 建、取消定时任务 |
| `plan` | 切换到 `strong` 模型做规划 |

每个工具的参数里都有必填的 `intent`：模型用一句话说明为什么做这一步，它就是状态消息的标题。每轮最多 25 次工具调用。

## 子 Agent 怎么说话

沙箱镜像里有一个 `agent-say` 命令，它本身什么都不做，BFF 从 harness 的工具调用里认出它：

- `agent-say "登录页打开了，先试空密码"`：更新状态消息的标题。
- `agent-say --need-input "填一下短信验证码" --field "code:短信验证码:code"`：请用户在卡片里填写，见[填写卡片](#填写卡片)。命令以 10 退出。
- `agent-say --need-human "请在右侧浏览器拖一下滑块"`：状态消息变成“等你处理”，出现“我已完成”按钮。它取代了原来的 `[NEED_HUMAN]` 标记，旧标记仍然能识别。
- `agent-say --need-approval "在生产环境提交一笔 1 元的测试订单"`：请用户同意，见[审批](#审批)。命令以 10 退出，后面用 `&&` 接着的命令不会执行。

什么时候说、怎么说写在 `qa-sop.md` 的 “Talking to the User” 里，每次派活时任务描述末尾也会重复两句要点。子 Agent 超过 20 秒没说话时，标题换成它最近一次工具调用的描述。

## 干活时也能说话

一轮没结束时发来的消息不会被拒绝，也不会打断正在做的事。主 Agent 先看这句话是什么意思：

- 提问（“到哪一步了？”）：马上回答，活继续干。
- 补充（“顺便看下忘记密码”）：记下来，下一次调模型时带上。
- 换方向（“别测登录了，去看支付”）：停掉手上的工具，按新要求做。
- 停下：结束这一轮，连同子 Agent。

明确的“停”“同意”“不行”“跳过”直接按字面处理，其余的由 `fast` 模型判断。消息到的时候这一轮刚好收尾，就自动开下一轮处理它。

## 审批

提交订单、发消息、删数据、改线上配置这类不可撤销的事，主 Agent 用 `ask_approval`、子 Agent 用 `agent-say --need-approval` 先问。状态消息变成审批卡片，用户点“同意”或“拒绝”，或者直接回一个“同意”“不行”。带了别的内容的长句子不算同意。一次同意只对这一件事有效，30 分钟没人回应就作废（`AGENT_APPROVAL_TIMEOUT_MS`）。

子 Agent 提出审批后必须停下。它如果继续调用工具，或 15 秒内没有退出，会被直接结束。用户同意后，用原来的会话接着做。

要注意，审批靠子 Agent 按 `qa-sop.md` 的规则主动提出，沙箱不会拦截它没有提出的操作。测试生产环境时，仍然应该给它权限受限的账号。

## 填写卡片

页面要账号、密码、短信验证码这类只有用户知道的内容时，用户不用去右侧浏览器里填。子 Agent 用 `agent-say --need-input` 提出要填什么，状态消息里出现一张表单，用户填完后由子 Agent 写进页面。后台任务的表单显示在输入框上方，也能在助手面板里填。

每个 `--field` 是一项，格式是 `名字:标签:类型[:提示]`，最多 6 项：

| 类型 | 说明 |
| --- | --- |
| `text` | 普通文字，比如账号、地址 |
| `password` | 输入时不显示内容 |
| `code` | 短信或动态验证码，手机上弹数字键盘 |
| `select` | 下拉选择，最后一段写选项，用逗号隔开：`city:城市:select:上海,北京` |

用户有三种选择：

- **填好了，继续**：子 Agent 用原来的会话接着做。页面说填错了，它会再出一张新的表单。
- **我去浏览器里弄**：变成原来的人工接管，弄好后点“我已完成”。
- **跳过**：不填，子 Agent 把不依赖它的部分测完，在报告里写明哪些没测。

30 分钟没人回应时，按跳过处理。只要一个验证码时，也可以直接在聊天里发那串数字，聊天记录里只留“短信验证码 ••••••”。滑块、扫码、付款确认要在页面上操作，仍然走人工接管。

填的内容按下面的路径走：

1. 浏览器把内容提交给 BFF。BFF 只在内存里转手，不写数据库、日志、活动记录，也不放进任何提示词。
2. BFF 通过标准输入写到沙箱的 `/dev/shm/agent-input/values.json`。这个文件只在内存里，沙箱里只有运行子 Agent 的那个系统用户能读，这次任务结束就删。
3. 子 Agent 用 `qa-browser type --ref e5 --input code --clear` 输入。命令里只有名字，输出里没有内容。

有两个限制要知道：

- 系统不会把内容交给模型，但没有从技术上挡住它。填进普通输入框以后，子 Agent 读取页面结构或截图时能看到内容，密码框里的只显示圆点。它如果不守规则，也能用脚本或命令去读。所以请只填测试账号。
- 录制用例时不能输入这些内容，因为用例文件会保存输入的文字。要先登录，再开始录制。

这个功能要求沙箱镜像里有新的 `agent-say` 和 `qa-browser`，更新代码后需要重新构建镜像：`make image harness-image`。

## 后台任务

三种情况下，沙箱里的活会转到后台，对话可以继续：主 Agent 派活时指定 `background: true`；用户点了状态消息上的“不等了，转到后台”（这一轮超过 30 秒后出现）；一直跑了 5 分钟（`AGENT_BACKGROUND_AFTER_MS`，`0` 表示不自动转）。正在等用户处理的活不会转走。

后台任务显示在输入框上方，可以随时停掉。做完后主 Agent 会自己开一轮，在原来的对话里说结果。一个沙箱同一时间只跑一件活，后来的排队。

## 记忆

用户说“记住……”，或者说了以后还用得上的偏好和约定，主 Agent 会记成一条，并在回复里提到。每条记忆要么到处适用，要么只用在一个站点。助手面板的“记忆”里能看到全部内容，也能手动加、逐条删。

记忆以明文存在 `agent.db` 里，并会随提示词发给模型，不要把真实密码放进去。

对话超过 40 条消息或 2.4 万字时，较早的部分会压缩成摘要，最近 12 条保留原文。界面上的历史不受影响。

## 定时任务

“每天早上 9 点回放一遍登录”会建一个定时任务，可以是回放录好的用例（`replay`，全部通过就不花模型 token），也可以是到点让主 Agent 做一件事并回复（`task`）。时间用 5 段 cron 表示，时区取 `AGENT_TIMEZONE`，不设时用服务器的时区。两次运行至少间隔 10 分钟，每个对话最多 20 个。

`task` 每次都会回复。回放都通过时不打扰用户，只更新面板上的结果；没通过、或者没能跑起来时，主 Agent 在建任务的那个对话里说明情况。BFF 停机期间错过的运行，晚了 1 小时以内会补跑，更久的跳过。

## 下一步建议

回复下面可能有一个按钮，写着主 Agent 觉得值得接着做的一件事，点了就等于发出那句话。同一个页面每测满 3 次、又没有定时任务时，按钮会换成“做成每天自动回归”。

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
| POST | `/api/conversations/{id}/messages` | 发消息。没有进行中的轮次就开始一轮，有就作为插话处理 |
| GET | `/api/conversations/{id}/events` | SSE 事件流，用 `Last-Event-ID` 或 `?after=` 续上 |
| POST | `/api/turns/{id}/stop` | 停止一轮，连同子 Agent |
| POST | `/api/turns/{id}/background` | 把这一轮的活转到后台 |
| GET | `/api/turns/{id}/steps` | 一轮的完整活动记录 |
| GET | `/api/inbox` | 助手面板的数据：审批、后台任务、记忆、定时任务 |
| POST | `/api/approvals/{id}` | 审批：`{"decision": "approve"}` 或 `"deny"`，可以带 `note`。填写卡片：`{"decision": "fill", "values": {"code": "…"}}`、`"deny"`（跳过）或 `"manual"`（自己去浏览器里弄） |
| POST | `/api/jobs/{id}/stop` | 停掉后台任务 |
| GET、POST | `/api/memory` | 列出、添加记忆 |
| DELETE | `/api/memory/{id}` | 删除记忆 |
| GET、POST | `/api/schedules` | 列出、添加定时任务 |
| PATCH、DELETE | `/api/schedules/{id}` | 用 `{"enabled": false}` 暂停；删除 |
| POST | `/api/schedules/{id}/run` | 现在跑一次 |
| GET | `/api/models` | 模型和角色 |

QA 会话的 id 就是它的对话 id，第一次打开时自动创建，并驱动这个会话的沙箱和实时浏览器。其他对话需要动手时会自动创建一个沙箱。

事件流里的事件：`turn.start`、`status`（阶段、标题、工具条、步数）、`step`（活动记录，开始和结束各一次）、`reply.delta`、`reply.reset`（先流出的文字后面跟了工具调用，前端清掉）、`turn.end`、`message`（插话、对插话的回答和通知）、`job`、`approval`、`inbox`（助手面板的数据变了，重新取一次），以及 `resync`（错过的事件已经找不回，比如 BFF 重启过，前端重新加载对话）。

数据存在 `QA_DATA_DIR/agent.db`（SQLite，用 Node 22.13 起自带的 `node:sqlite`）。BFF 重启时，没跑完的轮次记为出错。

## 还没做

- 界面上没有单独的“主聊”入口，后台任务和定时任务的消息发到发起它的对话。
- 主 Agent 自己不能搜网页、读网页，需要时要派子 Agent 去。
- 没有评测集，换模型或改提示词后要人工看效果。
