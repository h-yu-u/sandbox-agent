import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { artifactResponseHeaders, checkRequestAccess, createQaServer } from '../src/http/server.js';
import type { SandboxClient } from '../src/services/sandboxClient.js';
import { SessionStore } from '../src/services/sessionStore.js';
import type { QaSession } from '../src/types.js';

const access = {
  accessToken: '',
  allowedOrigins: ['http://127.0.0.1:5173'],
  allowedHosts: ['127.0.0.1:8787'],
};

describe('checkRequestAccess', () => {
  const ok = { method: 'GET', headers: { host: '127.0.0.1:8787' } };

  it('accepts a same-origin request from the UI', () => {
    expect(checkRequestAccess(access, ok)).toBeNull();
    expect(
      checkRequestAccess(access, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:8787',
          origin: 'http://127.0.0.1:5173',
          'content-type': 'application/json',
          'content-length': '2',
        },
      }),
    ).toBeNull();
  });

  it('refuses a rebound Host, a foreign Origin, cross-site fetches and form posts', () => {
    expect(checkRequestAccess(access, { method: 'GET', headers: { host: 'evil.example:8787' } })).toMatch(/Host/);
    expect(
      checkRequestAccess(access, { method: 'GET', headers: { host: '127.0.0.1:8787', origin: 'https://evil.example' } }),
    ).toMatch(/Origin/);
    expect(
      checkRequestAccess(access, { method: 'GET', headers: { host: '127.0.0.1:8787', 'sec-fetch-site': 'cross-site' } }),
    ).toMatch(/Cross-site/);
    expect(
      checkRequestAccess(access, {
        method: 'POST',
        headers: { host: '127.0.0.1:8787', 'content-type': 'text/plain', 'content-length': '10' },
      }),
    ).toMatch(/Content-Type/);
  });

  it('requires the token when one is configured', () => {
    const cfg = { ...access, accessToken: 's3cret' };
    expect(checkRequestAccess(cfg, ok)).toBe('Unauthorized');
    expect(
      checkRequestAccess(cfg, { method: 'GET', headers: { host: '127.0.0.1:8787', authorization: 'Bearer s3cret' } }),
    ).toBeNull();
  });
});

describe('artifactResponseHeaders', () => {
  it('serves images inline and everything else as a download', () => {
    expect(artifactResponseHeaders('artifacts/a.PNG')['Content-Type']).toBe('image/png');
    for (const p of ['artifacts/x.html', 'artifacts/x.svg', 'report.json', 'artifacts/noext']) {
      const h = artifactResponseHeaders(p);
      expect(h['Content-Type']).toBe('application/octet-stream');
      expect(h['Content-Disposition']).toMatch(/^attachment/);
      expect(h['X-Content-Type-Options']).toBe('nosniff');
    }
  });
});

// ---- server integration with a fake sandbox ----

class FakeSandbox {
  started = 0;
  release: (() => void) | null = null;
  deleted: string[] = [];
  async startProcess() {
    this.started += 1;
    return { id: `p${this.started}`, pid: 1, status: 'running' };
  }
  async followProcessLogs(_sb: string, _p: string, _on: unknown, signal?: AbortSignal) {
    await new Promise<void>((resolve, reject) => {
      this.release = resolve;
      signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
    return 0;
  }
  async killProcess() {}
  async deleteSandbox() {}
  async deleteFile(_sb: string, p: string) {
    this.deleted.push(p);
  }
  async readFileBytes() {
    return null;
  }
  async listFiles() {
    return [];
  }
}

let server: http.Server | null = null;
let dataDir = '';
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = null;
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

async function start(): Promise<{ base: string; sandbox: FakeSandbox; store: SessionStore; host: string }> {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-web-test-'));
  const store = new SessionStore(dataDir);
  const now = new Date().toISOString();
  const session: QaSession = {
    id: 'qa_1', title: 't', targetUrl: '', sandboxId: 'sb', vncUrl: '', apiUrl: '', harness: 'claude',
    model: 'm', harnessSessions: {}, models: [], messages: [], report: null, artifacts: [],
    runningProcessId: null, createdAt: now, updatedAt: now,
  };
  store.set(session);
  const sandbox = new FakeSandbox();
  const cfg = { harnessImage: 'img', ...access, allowedHosts: [] as string[] } as unknown as AppConfig;
  server = createQaServer(cfg, sandbox as unknown as SandboxClient, store);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  cfg.allowedHosts.push(host);
  return { base: `http://${host}`, sandbox, store, host };
}

function chat(base: string): Promise<Response> {
  return fetch(`${base}/api/sessions/qa_1/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'go' }),
  });
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

describe('chat endpoint', () => {
  it('starts only one run when two chats arrive together', async () => {
    const { base, sandbox } = await start();
    const [a, b] = [chat(base), chat(base)];
    const statuses = await Promise.all([
      a.then((r) => r.status),
      b.then((r) => r.status),
    ]);
    expect(statuses.sort()).toEqual([200, 409]);
    expect(sandbox.started).toBe(1);
    expect(sandbox.deleted).toContain('report.json');
    sandbox.release?.();
  });

  it('does not bring back a session deleted during a run', async () => {
    const { base, sandbox, store } = await start();
    const resp = await chat(base);
    await until(() => sandbox.release !== null);
    const del = await fetch(`${base}/api/sessions/qa_1`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    await resp.text(); // stream ends once the run is aborted
    expect(store.get('qa_1')).toBeUndefined();
    expect(fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf-8')).not.toContain('qa_1');
    expect(fs.statSync(path.join(dataDir, 'sessions.json')).mode & 0o777).toBe(0o600);
  });

  it('refuses cross-origin calls', async () => {
    const { base } = await start();
    const r = await fetch(`${base}/api/sessions`, { headers: { Origin: 'https://evil.example' } });
    expect(r.status).toBe(403);
    expect(r.headers.get('access-control-allow-origin')).toBeNull();
  });
});
