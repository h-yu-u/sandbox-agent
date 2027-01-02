// A Git server over HTTP with a password, and a sandbox double that runs
// commands on this machine, so the Git code is tested against real Git.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const TOKEN = 'tok-5ecret-value';

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Seed',
  GIT_AUTHOR_EMAIL: 'seed@test',
  GIT_COMMITTER_NAME: 'Seed',
  GIT_COMMITTER_EMAIL: 'seed@test',
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-git-'));
}

export interface GitServer {
  url: string;
  host: string;
  /** The bare repository behind {url}/team/shop.git. */
  bare: string;
  /** Basic credentials seen, in order; '' for a request without any. */
  seen: string[];
  /** Commits a change to main from someone else. */
  commit(file: string, text: string): void;
  /** Another repository next to team/shop, with one file; returns the bare one. */
  add(name: string, file: string, text: string): string;
  close(): void;
}

/** Serves team/shop, which is private unless `open`. */
export async function gitServer(root: string, opts: { open?: boolean } = {}): Promise<GitServer> {
  const init = (name: string): { bare: string; commit(file: string, text: string): void } => {
    const bare = path.join(root, `${name}.git`);
    fs.mkdirSync(bare, { recursive: true });
    git(bare, 'init', '-q', '--bare', '-b', 'main');
    git(bare, 'config', 'http.receivepack', 'true');
    const seed = path.join(root, 'seed', name);
    fs.mkdirSync(path.dirname(seed), { recursive: true });
    git(root, 'clone', '-q', bare, seed);
    return {
      bare,
      commit(file, text) {
        fs.mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
        fs.writeFileSync(path.join(seed, file), text);
        git(seed, 'checkout', '-q', '-B', 'main');
        git(seed, 'add', '-A');
        git(seed, 'commit', '-q', '-m', `seed ${file}`);
        git(seed, 'push', '-q', 'origin', 'main');
      },
    };
  };
  const { bare, commit } = init('team/shop');
  commit('src/cart.ts', 'export function setCount(n: number) {\n  return n;\n}\n');
  commit('README.md', '# Shop\n');

  const seen: string[] = [];
  const srv = http.createServer((req, res) => {
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const [user, pass] = basic ? Buffer.from(basic, 'base64').toString().split(':') : ['', ''];
    seen.push(basic ? `${user}:${pass}` : '');
    if (pass !== TOKEN && !(opts.open && !/receive-pack/.test(req.url ?? ''))) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' });
      res.end();
      return;
    }
    const u = new URL(req.url ?? '/', 'http://x');
    const cgi = spawn('git', ['http-backend'], {
      env: {
        ...GIT_ENV,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: u.pathname,
        QUERY_STRING: u.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
        REMOTE_USER: user,
      } as NodeJS.ProcessEnv,
    });
    req.pipe(cgi.stdin);
    cgi.stdin.on('error', () => undefined);
    const chunks: Buffer[] = [];
    cgi.stdout.on('data', (b: Buffer) => chunks.push(b));
    cgi.on('close', () => {
      const out = Buffer.concat(chunks);
      const cut = out.indexOf('\r\n\r\n');
      const headers = Object.fromEntries(
        out
          .subarray(0, cut)
          .toString()
          .split('\r\n')
          .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]),
      );
      const status = Number((headers.Status ?? '200').slice(0, 3));
      delete headers.Status;
      res.writeHead(status, headers);
      res.end(out.subarray(cut + 4));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return {
    url: `http://${host}`,
    host,
    bare,
    seen,
    commit,
    add: (name, file, text) => {
      const made = init(name);
      made.commit(file, text);
      return made.bare;
    },
    close: () => {
      srv.closeAllConnections();
      srv.close();
    },
  };
}

/** Runs the commands on this machine and keeps everything it was told. */
export class LocalSandbox {
  cmds: string[] = [];
  out = '';
  private readonly procs = new Map<string, ChildProcess>();

  private env(): NodeJS.ProcessEnv {
    // The proxy of this machine has no business with 127.0.0.1.
    return { PATH: process.env.PATH, HOME: os.tmpdir(), NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' };
  }

  async startProcess(_sb: string, cmd: string) {
    this.cmds.push(cmd);
    const id = `p${this.cmds.length}`;
    this.procs.set(id, spawn('bash', ['-c', cmd], { env: this.env(), detached: true }));
    return { id, pid: 1, status: 'running' };
  }
  async followProcessLogs(_sb: string, id: string, on: (ev: { type: 'stdout' | 'stderr'; data: string }) => void) {
    const p = this.procs.get(id)!;
    const take = (type: 'stdout' | 'stderr') => (b: Buffer) => {
      this.out += b.toString();
      on({ type, data: b.toString() });
    };
    p.stdout!.on('data', take('stdout'));
    p.stderr!.on('data', take('stderr'));
    return new Promise<number>((resolve) => p.on('close', (code) => resolve(code ?? 137)));
  }
  async killProcess(_sb: string, id: string) {
    const pid = this.procs.get(id)?.pid;
    if (pid) process.kill(-pid, 'SIGKILL');
  }
  async writeFile(_sb: string, file: string, bytes: Buffer) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  async readFileBytes(_sb: string, file: string) {
    return fs.existsSync(file) ? { bytes: fs.readFileSync(file), contentType: 'application/octet-stream' } : null;
  }
  async deleteFile(_sb: string, file: string) {
    fs.rmSync(file, { recursive: true });
  }
  async runCommand(_sb: string, cmd: string, opts: { stdin?: string } = {}) {
    this.cmds.push(cmd);
    const p = spawn('bash', ['-c', cmd], { env: this.env() });
    p.stdin.on('error', () => undefined);
    p.stdin.end(opts.stdin ?? '');
    let stdout = '';
    p.stdout.setEncoding('utf8').on('data', (s: string) => (stdout += s));
    const exitCode = await new Promise<number>((resolve) => p.on('close', (code) => resolve(code ?? 137)));
    this.out += stdout;
    return { exitCode, stdout };
  }
}
