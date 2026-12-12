// TypeScript SDK for sandbox-agent. Works in Node 22+ and browsers (fetch + WebSocket).
//
//   const client = new SandboxClient({ baseUrl: "http://localhost:8080", apiKey: "sk_..." });
//   const sb = await client.create();
//   const r = await sb.commands.run("npm test");
//   await sb.browser.goto("localhost:3000");

export class SandboxError extends Error {
  constructor(public status: number, message: string) {
    super(`sandbox api: ${status} ${message}`);
    this.name = "SandboxError";
  }
}

export interface CreateOptions {
  template?: string;
  image?: string;
  runtime?: string;
  memory_mb?: number;
  cpus?: number;
  idle_timeout_s?: number;
  on_idle?: "pause" | "delete";
  env?: Record<string, string>;
  metadata?: Record<string, string>;
}

export interface SandboxUrls {
  api: string;
  vnc: string;
  ide: string;
  /** Contains `{port}`; use `sandbox.previewUrl(port)`. */
  preview: string;
  cdp: string;
}

export interface SandboxInfo {
  id: string;
  org_id: string;
  node?: string;
  template?: string;
  image: string;
  runtime: string;
  memory_mb: number;
  cpus: number;
  state: string;
  error?: string;
  idle_timeout_s: number;
  on_idle: string;
  metadata?: Record<string, string>;
  created_at: string;
  last_active: string;
  access_token?: string;
  access_token_expires_at?: string;
  urls?: SandboxUrls;
}

export interface FileInfo {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mode: string;
  mod_time: string;
}

export interface FileEvent {
  op: "create" | "write" | "remove" | "rename" | "chmod";
  path: string;
  time: string;
}

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
  name?: string;
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
}

export interface RunResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
  timed_out: boolean;
  truncated?: boolean;
}

export interface ProcessInfo {
  id: string;
  name?: string;
  pid: number;
  spec: { cmd?: string; args?: string[]; cwd?: string };
  status: "running" | "exited";
  exit_code?: number;
  started_at: string;
  ended_at?: string;
}

export interface LogChunk {
  stream: "stdout" | "stderr";
  data: string;
  offset: number;
}

export interface Logs {
  chunks: LogChunk[];
  next_offset: number;
  status: string;
  exit_code?: number;
}

export interface Port {
  port: number;
  address: string;
  internal: boolean;
}

/** An element: a CSS selector, a snapshot ref ("e12"), or viewport coordinates. */
export type Target = { selector?: string; ref?: string; x?: number; y?: number };

export interface PageInfo {
  url: string;
  title: string;
  loaded?: boolean;
}

type Fetch = typeof fetch;

interface Auth {
  apiUrl: string;
  token: string;
}

async function check(resp: Response): Promise<Response> {
  if (resp.ok) return resp;
  const text = await resp.text();
  let msg = text.trim();
  try {
    const j = JSON.parse(text);
    if (j && typeof j.error === "string") msg = j.error;
  } catch {
    /* not JSON */
  }
  throw new SandboxError(resp.status, msg);
}

function trimSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

export interface ClientOptions {
  /** Control plane URL, e.g. http://localhost:8080. Defaults to $SANDBOX_API_URL. */
  baseUrl?: string;
  /** Organization API key (sk_...). Defaults to $SANDBOX_API_KEY. */
  apiKey?: string;
  fetch?: Fetch;
}

function env(name: string): string | undefined {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return p?.env?.[name];
}

/** Talks to the control plane with an organization API key. */
export class SandboxClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  readonly fetch: Fetch;

  constructor(opts: ClientOptions = {}) {
    const baseUrl = opts.baseUrl ?? env("SANDBOX_API_URL");
    const apiKey = opts.apiKey ?? env("SANDBOX_API_KEY");
    if (!baseUrl || !apiKey) throw new Error("SandboxClient needs baseUrl and apiKey");
    this.baseUrl = trimSlash(baseUrl);
    this.apiKey = apiKey;
    this.fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** @internal */
  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const resp = await check(
      await this.fetch(this.baseUrl + path, {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    const text = await resp.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async create(opts: CreateOptions = {}): Promise<Sandbox> {
    const info = await this.request<SandboxInfo>("POST", "/v1/sandboxes", opts);
    return new Sandbox(info, this);
  }

  async get(id: string): Promise<Sandbox> {
    const info = await this.request<SandboxInfo>("GET", `/v1/sandboxes/${encodeURIComponent(id)}`);
    const sb = new Sandbox(info, this);
    await sb.refreshToken();
    return sb;
  }

  async list(): Promise<SandboxInfo[]> {
    return (await this.request<{ sandboxes: SandboxInfo[] }>("GET", "/v1/sandboxes")).sandboxes;
  }

  async delete(id: string): Promise<void> {
    await this.request("DELETE", `/v1/sandboxes/${encodeURIComponent(id)}`);
  }
}

/** A handle to one sandbox. */
export class Sandbox {
  readonly id: string;
  info: SandboxInfo;
  readonly files: Files;
  readonly commands: Commands;
  readonly terminal: Terminals;
  readonly browser: Browser;
  readonly ports: Ports;

  private auth: Auth;
  private expires = 0;
  private urlSet?: SandboxUrls;
  private readonly fetchFn: Fetch;

  /** @internal */
  constructor(info: SandboxInfo, private readonly client?: SandboxClient, direct?: Auth, fetchFn?: Fetch) {
    this.id = info.id;
    this.info = info;
    this.fetchFn = fetchFn ?? client?.fetch ?? globalThis.fetch.bind(globalThis);
    this.auth = direct ?? { apiUrl: info.urls?.api ?? "", token: info.access_token ?? "" };
    this.urlSet = info.urls;
    if (info.access_token_expires_at) this.expires = Date.parse(info.access_token_expires_at);
    this.files = new Files(this);
    this.commands = new Commands(this);
    this.terminal = new Terminals(this);
    this.browser = new Browser(this);
    this.ports = new Ports(this);
  }

  /**
   * Connect straight to a sandbox API: sandboxd with its token, the
   * single-host manager's /v1/sandboxes/{id}/api, or a gateway URL with an
   * access token. Lifecycle calls are not available.
   */
  static connect(apiUrl: string, token: string, opts: { fetch?: Fetch } = {}): Sandbox {
    const info = { id: "" } as SandboxInfo;
    return new Sandbox(info, undefined, { apiUrl: trimSlash(apiUrl), token }, opts.fetch);
  }

  /** @internal */
  async refreshToken(): Promise<void> {
    if (!this.client) return;
    const r = await this.client.request<{ access_token: string; expires_at: string; urls: SandboxUrls }>(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(this.id)}/access-token`,
      {},
    );
    this.auth = { apiUrl: r.urls.api, token: r.access_token };
    this.urlSet = r.urls;
    this.expires = Date.parse(r.expires_at);
  }

  /** @internal */
  async credentials(): Promise<Auth> {
    if (this.client && (!this.auth.token || (this.expires && this.expires - Date.now() < 120_000))) {
      await this.refreshToken();
    }
    return this.auth;
  }

  /** @internal */
  async fetch(method: string, path: string, init: { body?: BodyInit; json?: unknown } = {}): Promise<Response> {
    const { apiUrl, token } = await this.credentials();
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    let body = init.body;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    return check(await this.fetchFn(apiUrl + path, { method, headers, body }));
  }

  /** @internal */
  async json<T>(method: string, path: string, json?: unknown): Promise<T> {
    const resp = await this.fetch(method, path, { json });
    return (await resp.json()) as T;
  }

  /** @internal WebSocket URL with the token in the query (browsers cannot set headers). */
  async wsUrl(path: string): Promise<string> {
    const { apiUrl, token } = await this.credentials();
    const u = new URL(apiUrl + path);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.searchParams.set(token.startsWith("sbx1.") ? "access_token" : "token", token);
    return u.toString();
  }

  /** The current token for this sandbox's API (refreshed when close to expiry). */
  async accessToken(): Promise<string> {
    return (await this.credentials()).token;
  }

  /** Gateway URLs (desktop/VNC, IDE, CDP) with a fresh access token. */
  async urls(): Promise<SandboxUrls> {
    await this.credentials();
    if (this.urlSet) return this.urlSet;
    const { apiUrl, token } = this.auth;
    const q = `token=${encodeURIComponent(token)}`;
    return {
      api: apiUrl,
      vnc: `${apiUrl}/vnc/vnc.html?${q}&autoconnect=1&resize=remote&path=vnc/websockify`,
      ide: `${apiUrl}/ide/?${q}`,
      preview: `${apiUrl}/proxy/{port}/?${q}`,
      cdp: `${apiUrl}/cdp`,
    };
  }

  /** A URL a person can open to see a port served inside the sandbox. */
  async previewUrl(port: number): Promise<string> {
    return (await this.urls()).preview.replaceAll("{port}", String(port));
  }

  private lifecycle(action: string): Promise<SandboxInfo> {
    if (!this.client) throw new Error("lifecycle calls need a SandboxClient");
    return this.client.request<SandboxInfo>("POST", `/v1/sandboxes/${encodeURIComponent(this.id)}/${action}`, {});
  }

  async pause(): Promise<void> {
    this.info = await this.lifecycle("pause");
  }
  async resume(): Promise<void> {
    this.info = await this.lifecycle("resume");
  }
  async keepalive(): Promise<void> {
    await this.lifecycle("keepalive");
  }
  async kill(): Promise<void> {
    if (!this.client) throw new Error("lifecycle calls need a SandboxClient");
    await this.client.delete(this.id);
  }
}

const q = (params: Record<string, string | number | boolean | undefined>): string => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === false) continue;
    u.set(k, v === true ? "1" : String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : "";
};

export class Files {
  constructor(private readonly sb: Sandbox) {}

  async read(path: string): Promise<string> {
    return (await this.sb.fetch("GET", `/files/read${q({ path })}`)).text();
  }

  async readBytes(path: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.sb.fetch("GET", `/files/read${q({ path })}`)).arrayBuffer());
  }

  async write(path: string, data: string | Uint8Array, opts: { append?: boolean; mode?: string } = {}): Promise<void> {
    await this.sb.fetch("POST", `/files/write${q({ path, append: opts.append, mode: opts.mode })}`, {
      body: data as BodyInit,
    });
  }

  async list(path = ".", opts: { recursive?: boolean; maxDepth?: number; hidden?: boolean } = {}): Promise<FileInfo[]> {
    const r = await this.sb.json<{ entries: FileInfo[] }>(
      "GET",
      `/files/list${q({ path, recursive: opts.recursive, max_depth: opts.maxDepth, hidden: opts.hidden })}`,
    );
    return r.entries;
  }

  async stat(path: string): Promise<FileInfo> {
    return this.sb.json("GET", `/files/stat${q({ path })}`);
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.stat(path);
      return true;
    } catch (e) {
      if (e instanceof SandboxError && e.status === 404) return false;
      throw e;
    }
  }

  async mkdir(path: string): Promise<void> {
    await this.sb.fetch("POST", "/files/mkdir", { json: { path } });
  }

  async move(from: string, to: string): Promise<void> {
    await this.sb.fetch("POST", "/files/move", { json: { from, to } });
  }

  async remove(path: string, opts: { recursive?: boolean } = {}): Promise<void> {
    await this.sb.fetch("DELETE", `/files${q({ path, recursive: opts.recursive })}`);
  }

  /** Watch a directory. Returns a function that stops watching. */
  async watch(path: string, onEvent: (e: FileEvent) => void, opts: { recursive?: boolean } = {}): Promise<() => void> {
    const ws = new WebSocket(await this.sb.wsUrl(`/files/watch${q({ path, recursive: opts.recursive })}`));
    ws.onmessage = (m) => {
      if (typeof m.data === "string") onEvent(JSON.parse(m.data));
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("files.watch: connection failed"));
    });
    return () => ws.close();
  }
}

/** A background process. */
export class Process {
  constructor(private readonly sb: Sandbox, public info: ProcessInfo) {}

  get id(): string {
    return this.info.id;
  }

  async refresh(): Promise<ProcessInfo> {
    this.info = await this.sb.json("GET", `/process/${encodeURIComponent(this.id)}`);
    return this.info;
  }

  async logs(offset = 0): Promise<Logs> {
    return this.sb.json("GET", `/process/${encodeURIComponent(this.id)}/logs${q({ offset })}`);
  }

  /** Stream output until the process exits; resolves with the exit code. */
  async follow(onChunk: (c: LogChunk) => void, offset = 0): Promise<number | undefined> {
    const resp = await this.sb.fetch("GET", `/process/${encodeURIComponent(this.id)}/logs${q({ offset, follow: true })}`);
    let exit: number | undefined;
    for await (const ev of ndjson(resp)) {
      if (ev.type === "exit") exit = ev.exit_code as number | undefined;
      else if (typeof ev.data === "string")
        onChunk({ stream: ev.type as LogChunk["stream"], data: ev.data, offset: ev.offset as number });
    }
    return exit;
  }

  async wait(): Promise<number | undefined> {
    return this.follow(() => {}, Number.MAX_SAFE_INTEGER);
  }

  async sendStdin(data: string | Uint8Array, opts: { close?: boolean } = {}): Promise<void> {
    await this.sb.fetch("POST", `/process/${encodeURIComponent(this.id)}/stdin${q({ close: opts.close })}`, {
      body: data as BodyInit,
    });
  }

  async kill(signal: "TERM" | "KILL" | "INT" | "HUP" = "TERM"): Promise<void> {
    await this.sb.fetch("POST", `/process/${encodeURIComponent(this.id)}/kill${q({ signal })}`);
  }
}

async function* ndjson(resp: Response): AsyncGenerator<Record<string, unknown>> {
  if (!resp.body) return;
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield JSON.parse(line);
    }
    if (done) break;
  }
  if (buf.trim()) yield JSON.parse(buf);
}

export class Commands {
  constructor(private readonly sb: Sandbox) {}

  private spec(cmd: string | string[], o: CommandOptions) {
    return {
      ...(Array.isArray(cmd) ? { args: cmd } : { cmd }),
      cwd: o.cwd,
      env: o.env,
      timeout_ms: o.timeoutMs,
      stdin: o.stdin,
      name: o.name,
    };
  }

  /** Run a command to completion. With onStdout/onStderr, output streams as it arrives. */
  async run(cmd: string | string[], opts: CommandOptions = {}): Promise<RunResult> {
    if (!opts.onStdout && !opts.onStderr) {
      return this.sb.json("POST", "/process/run", this.spec(cmd, opts));
    }
    const resp = await this.sb.fetch("POST", "/process/run?stream=1", { json: this.spec(cmd, opts) });
    const res: RunResult = { exit_code: -1, stdout: "", stderr: "", duration_ms: 0, timed_out: false };
    for await (const ev of ndjson(resp)) {
      if (ev.type === "stdout") {
        res.stdout += ev.data;
        opts.onStdout?.(ev.data as string);
      } else if (ev.type === "stderr") {
        res.stderr += ev.data;
        opts.onStderr?.(ev.data as string);
      } else if (ev.type === "exit") {
        res.exit_code = ev.exit_code as number;
        res.duration_ms = ev.duration_ms as number;
        res.timed_out = Boolean(ev.timed_out);
      } else if (ev.type === "error") {
        throw new SandboxError(500, String(ev.error));
      }
    }
    return res;
  }

  /** Start a background process (dev server, watcher). */
  async start(cmd: string | string[], opts: Omit<CommandOptions, "onStdout" | "onStderr"> = {}): Promise<Process> {
    return new Process(this.sb, await this.sb.json("POST", "/process/start", this.spec(cmd, opts)));
  }

  async list(): Promise<ProcessInfo[]> {
    return (await this.sb.json<{ processes: ProcessInfo[] }>("GET", "/process")).processes;
  }

  async get(idOrName: string): Promise<Process> {
    return new Process(this.sb, await this.sb.json("GET", `/process/${encodeURIComponent(idOrName)}`));
  }
}

/** An interactive terminal (PTY) over WebSocket. */
export class Terminal {
  sessionId = "";
  private dec = new TextDecoder();

  constructor(
    readonly ws: WebSocket,
    onData: (data: string) => void,
    onExit?: () => void,
  ) {
    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", (m) => {
      if (typeof m.data === "string") {
        const ev = JSON.parse(m.data);
        if (ev.type === "session") this.sessionId = ev.id;
        if (ev.type === "exit") onExit?.();
        return;
      }
      onData(this.dec.decode(new Uint8Array(m.data as ArrayBuffer), { stream: true }));
    });
  }

  write(data: string): void {
    this.ws.send(new TextEncoder().encode(data));
  }

  resize(cols: number, rows: number): void {
    this.ws.send(JSON.stringify({ type: "resize", cols, rows }));
  }

  /** Disconnect; the session keeps running and can be reattached. */
  close(): void {
    this.ws.close();
  }
}

export class Terminals {
  constructor(private readonly sb: Sandbox) {}

  /** Open a new terminal, or reattach with `session` (replays recent output). */
  async open(
    opts: { cols?: number; rows?: number; cwd?: string; cmd?: string; session?: string; onData: (data: string) => void; onExit?: () => void },
  ): Promise<Terminal> {
    const ws = new WebSocket(
      await this.sb.wsUrl(`/pty${q({ cols: opts.cols, rows: opts.rows, cwd: opts.cwd, cmd: opts.cmd, session: opts.session })}`),
    );
    const term = new Terminal(ws, opts.onData, opts.onExit);
    await new Promise<void>((resolve, reject) => {
      const onMsg = (m: MessageEvent) => {
        if (typeof m.data === "string" && JSON.parse(m.data).type === "session") {
          ws.removeEventListener("message", onMsg);
          resolve();
        }
      };
      ws.addEventListener("message", onMsg);
      ws.addEventListener("error", () => reject(new Error("terminal: connection failed")));
      ws.addEventListener("close", () => reject(new Error("terminal: closed before the session started")));
    });
    return term;
  }

  async list(): Promise<{ id: string }[]> {
    return (await this.sb.json<{ sessions: { id: string }[] }>("GET", "/pty/sessions")).sessions;
  }

  async kill(sessionId: string): Promise<void> {
    await this.sb.fetch("DELETE", `/pty/sessions/${encodeURIComponent(sessionId)}`);
  }
}

/** The sandbox's Chromium (the one visible on the desktop). */
export class Browser {
  constructor(private readonly sb: Sandbox) {}

  goto(url: string, opts: { timeoutMs?: number } = {}): Promise<PageInfo> {
    return this.sb.json("POST", "/browser/goto", { url, timeout_ms: opts.timeoutMs });
  }

  /** Accessibility tree as text; elements carry `[ref=eN]` for click/type. */
  async snapshot(opts: { maxLines?: number } = {}): Promise<string> {
    return (await this.sb.fetch("GET", `/browser/snapshot${q({ format: "text", max_lines: opts.maxLines })}`)).text();
  }

  click(target: Target, opts: { button?: "left" | "right" | "middle"; clicks?: number } = {}): Promise<PageInfo> {
    return this.sb.json("POST", "/browser/click", { ...target, ...opts });
  }

  type(text: string, opts: Target & { clear?: boolean; submit?: boolean } = {}): Promise<PageInfo> {
    return this.sb.json("POST", "/browser/type", { ...opts, text });
  }

  press(...keys: string[]): Promise<PageInfo> {
    return this.sb.json("POST", "/browser/press", { keys });
  }

  scroll(opts: Target & { dx?: number; dy?: number } = {}): Promise<PageInfo> {
    return this.sb.json("POST", "/browser/scroll", opts);
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    return (await this.sb.json<{ value: T }>("POST", "/browser/eval", { expression })).value;
  }

  async screenshot(opts: { fullPage?: boolean; jpegQuality?: number } = {}): Promise<Uint8Array> {
    const params = opts.jpegQuality ? { format: "jpeg", quality: opts.jpegQuality } : {};
    const resp = await this.sb.fetch("GET", `/browser/screenshot${q({ full_page: opts.fullPage, ...params })}`);
    return new Uint8Array(await resp.arrayBuffer());
  }

  /**
   * CDP endpoint for Playwright/Puppeteer:
   *   const { endpoint, headers } = await sb.browser.cdp();
   *   const browser = await chromium.connectOverCDP(endpoint, { headers });
   */
  async cdp(): Promise<{ endpoint: string; headers: Record<string, string> }> {
    const { apiUrl, token } = await this.sb.credentials();
    return { endpoint: `${apiUrl}/cdp`, headers: { Authorization: `Bearer ${token}` } };
  }
}

export class Ports {
  constructor(private readonly sb: Sandbox) {}

  async list(opts: { all?: boolean } = {}): Promise<Port[]> {
    return (await this.sb.json<{ ports: Port[] }>("GET", `/ports${q({ all: opts.all })}`)).ports;
  }

  /** Wait until something listens on `port` (default 30 s). */
  async waitFor(port: number, timeoutMs = 30_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if ((await this.list({ all: true })).some((p) => p.port === port)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`port ${port} not listening after ${timeoutMs} ms`);
  }
}
