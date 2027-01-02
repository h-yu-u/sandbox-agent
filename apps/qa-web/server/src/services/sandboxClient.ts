import type { AppConfig } from '../config.js';
import type { ModelOption } from '../types.js';

export interface SandboxCreateResult {
  id: string;
  state: string;
  image: string;
  vnc_url: string;
  api_url: string;
  ide_url?: string;
  preview_url?: string;
}

export interface ProcessStartResult {
  id: string;
  pid: number;
  status: string;
}

export interface ProcessLogEvent {
  type: 'stdout' | 'stderr' | 'exit';
  data?: string;
  exit_code?: number;
}

export interface SandboxFileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
}

export class SandboxClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(cfg: Pick<AppConfig, 'managerUrl' | 'managerApiKey'>) {
    this.baseUrl = cfg.managerUrl.replace(/\/+$/, '');
    this.apiKey = cfg.managerApiKey;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      ...extra,
    };
  }

  private async requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.headers(body !== undefined ? { 'Content-Type': 'application/json' } : undefined),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await resp.text();
      if (!resp.ok) {
        let msg = text;
        try {
          const parsed = JSON.parse(text) as { error?: string };
          if (parsed.error) msg = parsed.error;
        } catch {
          // keep raw error text
        }
        throw new Error(`sandbox-manager ${method} ${path} failed (${resp.status}): ${msg}`);
      }
      return (text ? JSON.parse(text) : {}) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async checkHealth(): Promise<boolean> {
    try {
      const res = await this.requestJson<{ status?: string }>('GET', '/healthz', undefined, 3000);
      return res.status === 'ok';
    } catch {
      return false;
    }
  }

  async createSandbox(image: string): Promise<SandboxCreateResult> {
    return this.requestJson<SandboxCreateResult>('POST', '/v1/sandboxes', { image }, 60_000);
  }

  async deleteSandbox(sandboxId: string): Promise<void> {
    await this.requestJson('DELETE', `/v1/sandboxes/${encodeURIComponent(sandboxId)}`, undefined, 15_000);
  }

  async waitSandboxReady(sandboxId: string, maxWaitMs = 20_000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    let lastErr: unknown;
    while (Date.now() < deadline) {
      try {
        const res = await this.requestJson<{ status?: string; browser_up?: boolean }>(
          'GET',
          `/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/health`,
          undefined,
          4000,
        );
        if (res.status === 'ok' && res.browser_up) return;
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 600));
    }
    if (lastErr) {
      // Sandbox may still be booting browser; continue without crashing if sandboxd responded.
      return;
    }
  }

  async listModels(sandboxId: string): Promise<ModelOption[]> {
    try {
      const res = await this.requestJson<{ exit_code: number; stdout: string }>(
        'POST',
        `/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/process/run`,
        { cmd: 'sync-magpie-config --list', timeout_ms: 10_000 },
        15_000,
      );
      if (res.exit_code !== 0 || !res.stdout) return [];
      const out: ModelOption[] = [];
      for (const line of res.stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [id, eps] = trimmed.split('\t');
        if (!id) continue;
        out.push({
          id: id.trim(),
          endpoints: eps ? eps.split(',').map((e) => e.trim()).filter(Boolean) : [],
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  async startProcess(sandboxId: string, cmd: string, name?: string): Promise<ProcessStartResult> {
    return this.requestJson<ProcessStartResult>(
      'POST',
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/process/start`,
      { cmd, cwd: '/workspace', name },
      20_000,
    );
  }

  /** Runs a short command to its end. `stdin` is the place for what must not show in a command line. */
  async runCommand(sandboxId: string, cmd: string, opts: { stdin?: string; timeoutMs?: number } = {}): Promise<{ exitCode: number; stdout: string }> {
    const timeoutMs = opts.timeoutMs ?? 10_000;
    const res = await this.requestJson<{ exit_code: number; stdout?: string }>(
      'POST',
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/process/run`,
      { cmd, timeout_ms: timeoutMs, ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }) },
      timeoutMs + 5_000,
    );
    return { exitCode: res.exit_code, stdout: res.stdout ?? '' };
  }

  async killProcess(sandboxId: string, procId: string): Promise<void> {
    await this.requestJson(
      'POST',
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/process/${encodeURIComponent(procId)}/kill`,
      undefined,
      10_000,
    );
  }

  async followProcessLogs(
    sandboxId: string,
    procId: string,
    onEvent: (ev: ProcessLogEvent) => void,
    signal?: AbortSignal,
  ): Promise<number | null> {
    const url = `${this.baseUrl}/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/process/${encodeURIComponent(procId)}/logs?offset=0&follow=1`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: this.headers(),
      signal,
    });
    if (!resp.ok || !resp.body) {
      const text = await resp.text().catch(() => '');
      throw new Error(`follow process logs failed (${resp.status}): ${text}`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let exitCode: number | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as ProcessLogEvent;
          if (ev.type === 'exit' && typeof ev.exit_code === 'number') {
            exitCode = ev.exit_code;
          }
          onEvent(ev);
        } catch {
          // ignore malformed log frames
        }
      }
    }
    return exitCode;
  }

  async readFileBytes(sandboxId: string, relPath: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const q = new URLSearchParams({ path: relPath });
      const resp = await fetch(
        `${this.baseUrl}/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/files/read?${q.toString()}`,
        { method: 'GET', headers: this.headers(), signal: controller.signal },
      );
      if (resp.status === 404) return null;
      if (!resp.ok) {
        throw new Error(`readFile(${relPath}) failed: ${resp.status}`);
      }
      const arr = new Uint8Array(await resp.arrayBuffer());
      return {
        bytes: Buffer.from(arr),
        contentType: resp.headers.get('Content-Type') ?? 'application/octet-stream',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Writes a file, making its folders. */
  async writeFile(sandboxId: string, filePath: string, bytes: Buffer): Promise<void> {
    const q = new URLSearchParams({ path: filePath });
    const resp = await fetch(`${this.baseUrl}/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/files/write?${q.toString()}`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/octet-stream' }),
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(120_000),
    });
    if (!resp.ok) throw new Error(`writeFile(${filePath}) failed: ${resp.status} ${(await resp.text().catch(() => '')).slice(0, 200)}`);
  }

  async deleteFile(sandboxId: string, relPath: string, recursive = false): Promise<void> {
    const q = new URLSearchParams({ path: relPath, ...(recursive ? { recursive: '1' } : {}) });
    await this.requestJson(
      'DELETE',
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/files?${q.toString()}`,
      undefined,
      10_000,
    );
  }

  async listFiles(sandboxId: string, relPath = '', recursive = false): Promise<SandboxFileEntry[]> {
    try {
      const q = new URLSearchParams();
      if (relPath) q.set('path', relPath);
      if (recursive) q.set('recursive', '1');
      const res = await this.requestJson<{ entries?: SandboxFileEntry[] }>(
        'GET',
        `/v1/sandboxes/${encodeURIComponent(sandboxId)}/api/files/list?${q.toString()}`,
        undefined,
        10_000,
      );
      return Array.isArray(res.entries) ? res.entries : [];
    } catch {
      return [];
    }
  }
}
