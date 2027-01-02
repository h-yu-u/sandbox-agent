# 主 Agent

工作台（`apps/qa-web`）的对话由一个主 Agent 负责。改代码、测网页、查资料、处理数据都可以交给它，仓库和目标网址用得上再填。用户只和它说话：闲聊、解释、追问结果它自己回答；需要动手时，它把任务交给沙箱里的子 Agent（Claude Code、Codex、OpenCode），再用自己的话转述结果。

每一轮对话只有一条状态消息，内容原地更新：现在在做什么（标题）、哪个工具在干活（工具条）、第几步、用了多久。结束后它收成一行摘要，正式回复出现在下面。点开它可以看到这一轮完整的活动记录，子 Agent 的步骤缩进在对应任务下面。

代码在 `apps/qa-web/server/src/agent/`，和 BFF 跑在同一个进程里。它只依赖沙箱客户端、harness 解析和会话存储，以后可以整体拆成独立服务。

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
| `AGENT_SECRET_KEY` | 空 | 加密 Git 访问令牌用的口令。不填就在数据目录里生成一个密钥文件，见[代码仓库](#代码仓库) |
| `AGENT_UPLOAD_MAX_MB` | `50` | 一个文件最多多大，见[传文件](#传文件) |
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

子 Agent 不受影响：沙箱里的 harness 仍按 `sync-magpie-config` 生成的配置走 Magpie。输入框下的「高级设置」选的是派活时用哪个子 Agent 和哪个模型，对所有种类的活都生效，默认 Claude Code。

## 工具

| 工具 | 作用 |
| --- | --- |
| `run_in_sandbox` | 把任务交给子 Agent：`kind=qa` 在实时浏览器里测试，`kind=code` 看代码、改代码、跑测试，`kind=task` 是其它要动手的事，比如查资料、处理数据、写脚本。子 Agent 的会话会保留，下一次派活接着用。`background: true` 放到后台跑 |
| `file_read` | 读用户传的文件，长的分几次读完 |
| `spec_write`、`spec_update` | 写方案给用户确认；记下用户的答复和每一项的验收结果 |
| `repo_open` | 把代码仓库拉到沙箱，或者更新到最新。可以拉几个 |
| `repo_changes` | 看各个仓库里改了什么 |
| `repo_deliver` | 用户同意后，提交、推分支、开 PR，几个仓库一次交 |
| `project_open`、`project_save` | 打开存过的项目；把这一组仓库存成项目 |
| `report_read` | 读沙箱里最近一次 `report.json` |
| `replay_run` | 回放录好的用例，见 [replay.md](replay.md) |
| `job_stop` | 停掉一个后台任务 |
| `ask_approval` | 做不可撤销的事之前先问用户 |
| `memory_save`、`memory_forget` | 记住、忘掉一条信息 |
| `schedule_create`、`schedule_cancel` | 建、取消定时任务 |
| `plan` | 切换到 `strong` 模型，想清楚再做 |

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

## 功能开发

做新功能时，主 Agent 先出方案再动手：

1. 读完需求（传上来的 PRD，或者聊天里说的），再派子 Agent 只读地看一遍现有代码。
2. 写一份方案：拆成几项，每项写明改哪里、怎么算做完，再列出需求里没写清的问题。方案显示在右侧“方案”里，这一轮到此为止。
3. 用户答完问题点“就按这个做”，或者在聊天里同意，才开始改代码。要调整就直接说，它会重写方案，做完的项保留。
4. 做完以后按每一项的验收标准逐条验，通过还是没通过、怎么验的都记在方案里。没写怎么验的，不能标成通过。

“先确认再动手”由程序保证的是：第一版方案总要等确认，写完方案的那一轮不再做别的，写好以后用户没说过话就不能记成同意。确认之前，派给子 Agent 的任务里会写明只读不改，这一条靠子 Agent 遵守，不是技术上的限制，所以最后把关的仍然是“改动”和推送前的审批。

修一个明确的 bug 或者一两处小改动不写方案，直接做。一个对话同时只有一份方案。

### 传文件

把文件拖进输入框、粘贴，或者点回形针。一条消息最多 20 个，单个默认不超过 50 MB。文件存在沙箱的 `/workspace/uploads/`，子 Agent 能打开原件。

| 文件 | 主 Agent 读到的 |
| --- | --- |
| Word（docx） | 标题、编号、表格、批注，图片另外取出来 |
| PDF | 文字。扫描件没有文字，由子 Agent 看图 |
| Excel（xlsx）、PPT（pptx） | 每个工作表、每一页的文字 |
| Markdown、HTML、CSV、JSON、日志、代码等文本 | 全文，UTF-8 和 GBK 都认 |
| 图片、设计稿 | 主 Agent 看不到，派子 Agent 去看 |
| 压缩包 | 里面的文件列表 |
| 其它，包括老的 `.doc`、`.xls` | 只有文件名和大小，由子 Agent 想办法打开 |

需要登录才能看的在线文档，把链接发过来，在右侧浏览器里登录一次，由子 Agent 去读。读 PDF 用到 `pdftotext`，更新代码后需要重新构建沙箱镜像。

### 项目

经常一起用的仓库、它们的分支、网址和“怎么跑起来”的说明，可以存成一个项目。在仓库面板的“项目”里存，也可以让 Agent 存。新会话里点项目名，仓库就自动开始拉，不用等它拉完就能说话，要动手的活会等代码拉好。

说明会发给主 Agent 和子 Agent，不要写密码和令牌。项目是工作台共用的，不存令牌，仓库还是用各个主机已经存好的令牌去拉。同名的项目会被更新。

## 代码仓库

点输入框上方的“代码仓库”填地址，或者直接把地址发给 Agent。只认 HTTPS 地址和访问令牌，不绑定某一家 Git 服务。`git@主机:组/仓库`、`ssh://…` 和网页链接会自动换成 HTTPS 地址，`组/仓库` 当作 GitHub 上的。

一个对话最多 8 个仓库，比如前端和后端，都拉到同一个沙箱的 `/workspace/code/<仓库名>`，由同一个子 Agent 一起改。重名时，后来的用 `<组>-<仓库名>`。

| Git 服务 | 拉代码和推送 | 自动开 PR |
| --- | --- | --- |
| GitHub（含企业版）、GitLab（含自建）、Gitee、GitCode、Gitea | 支持 | 支持 |
| 其它走 HTTP(S) 的 Git 服务 | 支持 | 不支持，推完给出服务端返回的链接 |

自建的服务按接口的应答判断是哪一种。

### 访问令牌

公开仓库不用令牌。服务端要求登录时，聊天里出现一张填写卡片，仓库面板里也会出现输入框。每个主机存一个令牌，能拉下来才保存，以后这个主机上的仓库都用它。令牌要有读写代码和开 PR 的权限：GitLab 是 `api`（只拉代码 `read_repository` 就够），GitHub 的细粒度令牌是 Contents 和 Pull requests 的读写。

- 保存：用 AES-256-GCM 加密后存在 `agent.db`。密钥来自 `AGENT_SECRET_KEY`，没配时用 `QA_DATA_DIR/secret.key`（第一次用时生成，只有运行 BFF 的用户能读）。换了密钥，存过的令牌就要重新填。
- 使用：只发给它所属的主机，不跟随跳转。为 `https://` 填的令牌不会用在同一主机的 `http://` 地址上；内网只有 `http://` 时也能用，但令牌是明文传输的。接口不会返回它，日志、活动记录、提示词里也没有，模型和子 Agent 都拿不到。
- 进沙箱：拉代码和推送在沙箱里执行，令牌经标准输入写到 `/dev/shm` 里的一个临时文件，命令一开始就读走并删掉。这类命令在一个临时的空仓库里运行，不执行工作目录里的 Git 钩子，也不理会那里改过的 Git 配置。沙箱里还有别的活在跑时，不会开始。

子 Agent 在沙箱里有 `sudo`，它留下的后台进程理论上能在这几秒里读到令牌。所以请用只对这个仓库有权限、会过期的令牌，不要用管理员的。

### 看改动和提交

右侧“改动”按仓库列出和起点相比的所有差异，包括子 Agent 自己提交过的、还没提交的和新建的文件。子 Agent 说改了什么，以这里为准。

提交时 `repo_deliver` 先在沙箱里提交到一个工作分支（默认 `agent/<标题>-<月日-时分>`），再弹审批卡片，写明推多少改动、推到哪个分支。用户同意后才推送，推的就是卡片上的那次提交。它不推起点分支，也不强推。再次提交会更新同一个分支和 PR；原来的 PR 已经合并或关闭时，开一个新的。

几个仓库都有改动时，一张审批卡片列出全部，用户同意一次。每个仓库推同名的分支、各开一个 PR，说明里互相带上链接和合并顺序。其中一个推不上去，不影响其它的，回复里会分开说。

提交的作者是令牌所属的账号；服务端不提供时用 `Sandbox Agent <agent@sandbox.local>`。

### 限制

- 不支持 SSH 密钥。
- 不处理 Git LFS 的上传。子模块要自己有权限才能拉。
- “拉最新代码”只在没有本地改动时快进，有改动时只提示落后多少，不自动合并。
- 平台模式下的凭据注入（见 [security.md](security.md)）可以让令牌完全不进沙箱，这里还没有接。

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
| POST | `/api/conversations/{id}/messages` | 发消息，`attachments` 是传好的文件 id。没有进行中的轮次就开始一轮，有就作为插话处理 |
| GET | `/api/conversations/{id}/events` | SSE 事件流，用 `Last-Event-ID` 或 `?after=` 续上 |
| POST | `/api/turns/{id}/stop` | 停止一轮，连同子 Agent |
| POST | `/api/turns/{id}/background` | 把这一轮的活转到后台 |
| GET | `/api/turns/{id}/steps` | 一轮的完整活动记录 |
| GET | `/api/inbox` | 助手面板的数据：审批、后台任务、记忆、定时任务 |
| POST | `/api/approvals/{id}` | 审批：`{"decision": "approve"}` 或 `"deny"`，可以带 `note`。填写卡片：`{"decision": "fill", "values": {"code": "…"}}`、`"deny"`（跳过）或 `"manual"`（自己去浏览器里弄） |
| POST | `/api/conversations/{id}/files?name=…` | 传一个文件，请求体就是文件内容。返回的 `file.id` 放进消息的 `attachments` |
| GET、DELETE | `/api/conversations/{id}/files/{fileId}` | 下载；删掉还没发出去的 |
| GET、POST、DELETE | `/api/conversations/{id}/spec` | 方案。POST 表示用户同意：`{"answers": {"1": "…"}}`，返回的 `message` 当作用户的消息发出去，就会开始做 |
| POST | `/api/conversations/{id}/project` | 用一个项目布置这个对话：`{"projectId": "…"}`，仓库在后台拉 |
| GET、POST | `/api/projects` | 列出、保存项目：`{"name": "…", "repos": [{"url": "…", "branch": "…"}], "targetUrl": "…", "notes": "…"}` |
| DELETE | `/api/projects/{id}` | 删除项目 |
| GET、POST | `/api/conversations/{id}/repos` | 对话的代码仓库。POST 拉代码或更新：`{"url": "…", "branch": "…", "token": "…", "username": "…"}`，后三个可以不填。要令牌时返回 422，`needToken` 是主机名 |
| DELETE | `/api/conversations/{id}/repos/{repoId}` | 不再关联这个仓库，沙箱里的文件还在 |
| GET | `/api/conversations/{id}/changes` | 每个仓库的改动，带每个文件的 diff |
| GET | `/api/git/connections` | 存了令牌的主机，不含令牌 |
| DELETE | `/api/git/connections/{id}` | 删掉一个主机的令牌 |
| POST | `/api/jobs/{id}/stop` | 停掉后台任务 |
| GET、POST | `/api/memory` | 列出、添加记忆 |
| DELETE | `/api/memory/{id}` | 删除记忆 |
| GET、POST | `/api/schedules` | 列出、添加定时任务 |
| PATCH、DELETE | `/api/schedules/{id}` | 用 `{"enabled": false}` 暂停；删除 |
| POST | `/api/schedules/{id}/run` | 现在跑一次 |
| GET | `/api/models` | 模型和角色 |

会话的 id 就是它的对话 id，第一次打开时自动创建，并驱动这个会话的沙箱和实时浏览器。其他对话需要动手时会自动创建一个沙箱。

事件流里的事件：`turn.start`、`status`（阶段、标题、工具条、步数）、`step`（活动记录，开始和结束各一次）、`reply.delta`、`reply.reset`（先流出的文字后面跟了工具调用，前端清掉）、`turn.end`、`message`（插话、对插话的回答和通知）、`job`、`approval`、`repos`（代码仓库拉取、改动、推送后的状态）、`spec`（方案写好、确认、有进展）、`project`（对话用上了一个项目）、`inbox`（助手面板的数据变了，重新取一次），以及 `resync`（错过的事件已经找不回，比如 BFF 重启过，前端重新加载对话）。

数据存在 `QA_DATA_DIR/agent.db`（SQLite，用 Node 22.13 起自带的 `node:sqlite`）。BFF 重启时，没跑完的轮次记为出错。

## 还没做

- 界面上没有单独的“主聊”入口，后台任务和定时任务的消息发到发起它的对话。
- 主 Agent 自己不能搜网页、读网页，需要时要派子 Agent 去。
- 没有评测集，换模型或改提示词后要人工看效果。
