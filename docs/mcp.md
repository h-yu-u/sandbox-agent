# MCP Server

`sandbox-mcp` 把沙箱作为一组 MCP 工具交给任何支持 MCP 的 agent（Claude Code、Claude Desktop、Cursor 等）。

## 两种模式

| 模式 | 环境变量 | 说明 |
| --- | --- | --- |
| 平台 | `SANDBOX_API_URL`、`SANDBOX_API_KEY`（可选 `SANDBOX_ID`、`SANDBOX_TEMPLATE`、`SANDBOX_IDLE_TIMEOUT`） | 第一次调用工具时自动建沙箱；所有工具都有可选的 `sandbox_id`，默认用最近一次创建或使用的沙箱 |
| 直连 | `SANDBOX_URL`、`SANDBOX_TOKEN` | 只操作这一个沙箱（单机 manager 返回的 `api_url` + `token`，或一个网关地址 + 访问令牌） |

传输方式：默认 stdio；`--http :8090` 提供 Streamable HTTP（`SANDBOX_MCP_HTTP_TOKEN` 设了就要求 `Authorization: Bearer`）。

## 工具

| 工具 | 作用 |
| --- | --- |
| `create_sandbox` / `list_sandboxes` / `delete_sandbox` | 生命周期（仅平台模式）；创建后返回桌面（VNC）和 IDE 链接 |
| `run_command` | `bash -lc` 跑到结束，返回退出码、stdout、stderr（各截断到 2 万字符） |
| `start_process` / `process_logs` / `list_processes` / `kill_process` | 后台进程（dev server 等），按 offset 增量读日志 |
| `read_file` / `write_file` / `edit_file` / `list_files` | 文件；`edit_file` 要求 `old_text` 恰好出现一次 |
| `list_ports` / `get_preview_url` | 正在监听的端口；给人打开的预览链接 |
| `browser_navigate` / `browser_snapshot` | 打开页面；以文本形式返回可访问性树，元素带 `[ref=eN]` |
| `browser_click` / `browser_type` / `browser_press` / `browser_scroll` | 按 ref、CSS 选择器或坐标操作 |
| `browser_evaluate` / `browser_screenshot` | 执行 JS；截图以图片内容返回 |

## 接入

Claude Code：

```bash
go build -o ~/bin/sandbox-mcp ./cmd/sandbox-mcp
claude mcp add sandbox --env SANDBOX_API_URL=http://localhost:8080 --env SANDBOX_API_KEY=sk_... -- ~/bin/sandbox-mcp
```

Claude Desktop / Cursor（`mcpServers`）：

```json
{
  "mcpServers": {
    "sandbox": {
      "command": "/path/to/sandbox-mcp",
      "env": { "SANDBOX_API_URL": "http://localhost:8080", "SANDBOX_API_KEY": "sk_..." }
    }
  }
}
```

远程 HTTP（服务端镜像里也带了 `sandbox-mcp`）：

```bash
docker run --rm --network host -e SANDBOX_API_URL=http://127.0.0.1:8080 -e SANDBOX_API_KEY=sk_... \
  -e SANDBOX_MCP_HTTP_TOKEN=... --entrypoint /usr/local/bin/sandbox-mcp sandbox-agent/server:dev --http :8090
```

## 测试

`go test ./cmd/sandbox-mcp` 用进程内的 sandboxd 测直连模式；`scripts/e2e-sdk.sh` 在真实平台上通过 stdio 启动二进制，走完建沙箱、跑命令、起 dev server、浏览器快照与点击、截图、预览链接、删除的全过程。
