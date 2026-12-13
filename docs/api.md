# API reference

## sandboxd (inside each sandbox, port 49983)

Auth: `Authorization: Bearer <token>`, `X-Sandbox-Token: <token>`, `?token=<token>` (also sets a
`sandbox_token` cookie, for browser links) or that cookie. `GET /health` is open.
Relative paths resolve against `/workspace`. Errors are `{"error": "..."}`.

### Files

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/files/read?path=` | Raw bytes (supports Range) |
| POST | `/files/write?path=&mode=0644&append=1` | Body = raw bytes; parents created |
| GET | `/files/list?path=&recursive=1&max_depth=3&hidden=1` | Skips `node_modules`, `.git`, `.venv` when recursive |
| GET | `/files/stat?path=` | |
| POST | `/files/mkdir` | `{"path"}` |
| POST | `/files/move` | `{"from","to"}` |
| DELETE | `/files?path=&recursive=1` | Refuses `/` and the workspace root |
| GET (WS) | `/files/watch?path=&recursive=1` | Messages `{"op":"create|write|remove|rename|chmod","path","time"}` |

### Processes

`CommandSpec`: `{"cmd": "shell string"}` or `{"args": ["bin","arg"]}`, plus optional `cwd`, `env`,
`timeout_ms`, `stdin`, `name`. Commands run as user `agent` in their own process group.

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/process/run` | Runs to completion (default timeout 10 min) → `{exit_code, stdout, stderr, duration_ms, timed_out}`. `?stream=1` → NDJSON `{"type":"stdout|stderr","data"}` … `{"type":"exit",...}` |
| POST | `/process/start` | Background process → `{id, pid, status, ...}` |
| GET | `/process` | List |
| GET | `/process/{id or name}` | |
| GET | `/process/{id}/logs?offset=0` | `{chunks, next_offset, status, exit_code}`; `&follow=1` streams NDJSON until exit. Last 1 MB kept |
| POST | `/process/{id}/stdin?close=1` | Body = raw bytes |
| POST | `/process/{id}/kill?signal=TERM|KILL|INT|HUP` | Kills the whole process group, escalates to KILL after 5 s |

### Terminals

`GET /pty?cols=&rows=&cwd=&cmd=` (WebSocket) opens a terminal; `GET /pty?session=<id>` reattaches
and replays the last 256 KB. Server → client: first `{"type":"session","id"}`, then binary output,
`{"type":"exit"}` at the end. Client → server: binary = keystrokes; text JSON
`{"type":"resize","cols","rows"}` or `{"type":"input","data"}`. Sessions survive disconnects.
`GET /pty/sessions`, `DELETE /pty/sessions/{id}`.

### Browser (the Chromium shown in VNC)

Element targets: `{"selector": "css"}`, `{"ref": "e12"}` from a snapshot, or `{"x":..,"y":..}`.

| Method | Path | Body / notes |
| --- | --- | --- |
| POST | `/browser/goto` | `{"url","timeout_ms"}`; `localhost:3000` gets `http://` → `{url,title,loaded}` |
| GET | `/browser/snapshot?format=text&max_lines=1500` | Accessibility tree: `- button "Save" [ref=e15]` |
| POST | `/browser/click` | target + `button`, `clicks` |
| POST | `/browser/type` | target (optional) + `text`, `clear`, `submit` (Enter) |
| POST | `/browser/press` | `{"keys":["Control+a","Backspace","Enter"]}` |
| POST | `/browser/scroll` | target (optional) + `dx`, `dy` (default 600 down) |
| POST | `/browser/eval` | `{"expression"}` → `{"value"}` (promises awaited) |
| GET | `/browser/screenshot?full_page=1&format=png|jpeg&quality=80` | Image bytes |
| GET | `/browser/cdp` | `{http_url, ws_url}` for `chromium.connectOverCDP(http_url, {headers})` |
| * | `/cdp/*` | Proxy to Chromium's DevTools endpoint (URLs in `/json*` rewritten) |

### Frontend test platform (agent bridge, environment, recording)

See [replay.md](replay.md) for the workflow, step format and fixtures.

| Method | Path | Body / notes |
| --- | --- | --- |
| GET | `/browser/agent/status` | `{present, components, methods, url, title}`: does the page expose `window.__AGENT_BRIDGE__` |
| GET | `/browser/agent/snapshot` | `{components}` = `bridge.snapshot()` |
| POST | `/browser/agent/query` | body passed to `bridge.query()` → `{results}` |
| POST | `/browser/agent/act` | `{steps, strict=true, mode: semantic|interactive, idle_timeout_ms}` → `{ok, failed_at, error, steps:[{ok, mode, bridge, before, after, idle, network_misses}]}`; steps run one at a time, stop at the first failure |
| GET / POST | `/browser/env` | `{clock, seed, timezone, locale, viewport, animations, dialogs, network:{mode, dir, url_filter, ignore}, reload}` |
| GET | `/browser/idle?timeout_ms=10000&quiet_ms=300` | waits for no request in flight, no `[data-agent-busy]`, no running animation |
| GET | `/browser/network` | network mode, fixtures, misses, counters |
| POST | `/browser/record/start` | `{"name"}` |
| POST | `/browser/record/stop` | `{"save"}` → `{case, path}`; named cases go to `/workspace/.sandbox/replay/cases/<name>.json` |

`sandboxd replay [-repeat N] [-mode semantic|interactive] [-strict] [case.json | dir ...]` replays cases
(start it with `/process/start`); the report goes to `/workspace/.sandbox/replay/reports/`.

### Ports, previews and human views

| Path | Notes |
| --- | --- |
| `GET /ports?all=1` | Listening TCP ports from `/proc/net/tcp{,6}`; system services hidden unless `all=1` |
| `/proxy/{port}/...` | Reverse proxy (HTTP + WebSocket) to `127.0.0.1:{port}`, prefix stripped |
| any path + header `X-Sandbox-Port: N` | Same, path kept (used by preview hosts) |
| `/vnc/vnc.html?token=..&autoconnect=1&resize=remote&path=vnc/websockify` | noVNC |
| `/ide/?token=..` | code-server (if installed) |

## sandbox-manager (host, default 127.0.0.1:8080)

Auth: `Authorization: Bearer $MANAGER_API_KEY`.

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/v1/sandboxes` | `{image, runtime, memory_mb, cpus, idle_timeout_s, on_idle: pause|delete, env, metadata}` (all optional) → sandbox with `token`, `api_url`, `vnc_url`, `ide_url`, `preview_url` |
| GET | `/v1/sandboxes` | List |
| GET | `/v1/sandboxes/{id}` | `state`: running, paused, hibernated, stopped. `pause_keeps_memory` says what pause does on this backend (see below) |
| POST | `/v1/sandboxes/{id}/pause` · `/resume` · `/keepalive` | |
| DELETE | `/v1/sandboxes/{id}?keep_workspace=1` | Workspace volume removed unless kept |
| * | `/v1/sandboxes/{id}/api/*` | Proxy to sandboxd. With the manager key the sandbox token is injected; otherwise the sandbox token is required. Paused sandboxes resume automatically |
| * | Host `{port}-{id}.<preview-domain>` | Preview of a dev server; needs `?token=` once unless `--public-previews` |

Idle sandboxes (no proxied request for `idle_timeout_s`, default 15 min, and no open
terminal/stream) are paused or deleted.

What pause keeps depends on the backend, and `pause_keeps_memory` on every sandbox says which:

| Backend | State after pause | `pause_keeps_memory` | Kept | Resume |
| --- | --- | --- | --- | --- |
| Docker | `paused` | `true` | processes, memory, dev servers, browser tabs, `/workspace` | ~50 ms |
| Kubernetes | `hibernated` | `false` | `/workspace` only (the pod is deleted) | cold start, a few seconds; dev servers must be restarted |

Both resume on `POST /resume` or on the first request.

Manager flags (or env): `--image` (`SANDBOX_IMAGE`), `--runtime` (`SANDBOX_RUNTIME`, default
`runsc`), `--allow-runtimes`, `--bind-host`, `--network`, `--memory-mb`, `--cpus`,
`--idle-timeout`, `--on-idle`, `--public-url`, `--preview-domain` (default `localhost`),
`--public-previews`.

## controlplane (default :8080)

Org API: `Authorization: Bearer sk_...` (an org API key).

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/v1/me` | Org of the key |
| POST | `/v1/sandboxes` | `{template, runtime, memory_mb, cpus, idle_timeout_s, on_idle, env, metadata, egress_allow}` (`image` only with `ALLOW_CUSTOM_IMAGES`) → 201 with `access_token`, `access_token_expires_at`, `urls{api,vnc,ide,preview,cdp}`. 429 at the org limit, 503 when no node has room |
| GET | `/v1/sandboxes` | Live sandboxes of the org |
| GET | `/v1/sandboxes/{id}` | With a fresh access token and URLs |
| DELETE | `/v1/sandboxes/{id}` | |
| POST | `/v1/sandboxes/{id}/pause` · `/resume` · `/keepalive` | |
| POST | `/v1/sandboxes/{id}/access-token` | `{ttl_s}` (max 7 days) |
| GET | `/v1/templates` | |
| GET | `/v1/usage?from=&to=` | RFC 3339; default this month. Sandbox-seconds, vCPU-seconds, GB-seconds, per sandbox |
| GET | `/v1/audit?sandbox_id=&before=&limit=` | Newest first; includes API calls seen by the gateway and `egress.denied` / `egress.credential` from the egress proxy |
| GET | `/v1/egress` | The org's effective egress allowlist |
| GET | `/v1/credentials` | Names, upstreams and header names (never values) |
| PUT | `/v1/credentials/{name}` | `{upstream: "https://…", headers: {"x-api-key": "…"}}`; sandboxes call `http://{name}.cred/…` |
| DELETE | `/v1/credentials/{name}` | |

Admin API: `Authorization: Bearer $ADMIN_API_KEY`.

| Method | Path |
| --- | --- |
| POST / GET | `/v1/admin/orgs` (`{name, max_sandboxes, with_api_key}`) |
| PATCH | `/v1/admin/orgs/{id}` (`{max_sandboxes, egress_allow: [...], reset_egress}`) |
| POST / GET | `/v1/admin/orgs/{id}/api-keys` |
| DELETE | `/v1/admin/api-keys/{id}` (revoke) |
| GET | `/v1/admin/nodes` · POST `/v1/admin/nodes/{name}/drain` (`{draining}`) |
| PUT / DELETE | `/v1/admin/templates/{name}` (`{image, runtime, memory_mb, cpus, env, description}`) |
| GET | `/v1/admin/sandboxes?org_id=&node=` · DELETE `/v1/admin/sandboxes/{id}` |
| GET | `/v1/admin/audit?org_id=` |

Internal (`Authorization: Bearer $INTERNAL_SECRET`): `POST /internal/nodes/heartbeat`,
`POST /internal/sandboxes/{id}/wake`, `GET /internal/sandboxes/{id}/egress` (policy with decrypted
credentials, for the egress proxy), `POST /internal/audit` (egress events).

## gateway (default :8000)

| Host | Goes to |
| --- | --- |
| `{id}.<domain>` | sandboxd: every path in the sandboxd table above (`/files/…`, `/process/…`, `/pty`, `/browser/…`, `/cdp`, `/vnc/…`, `/ide/…`) |
| `{port}-{id}.<domain>` | The dev server on that port, path unchanged |

Access token (`sbx1.…`) as `Authorization: Bearer`, `X-Access-Token`, or `?access_token=` (which
also sets an `sbx_access` cookie for that host). Tokens, cookies and the gateway's own headers are
removed before traffic reaches user code; an app's own `Authorization` header is passed through.
A paused sandbox is resumed on the first request. The API host answers CORS with `*`.
