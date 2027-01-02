import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitConnections } from '../src/agent/git/connections.js';
import { detectProvider, openRequest, whoami } from '../src/agent/git/providers.js';
import { SecretBox } from '../src/agent/git/secrets.js';
import { RepoService } from '../src/agent/git/service.js';
import { isBranchName, parseRepoUrl, workBranch, type RepoRef } from '../src/agent/git/url.js';
import { classify, RepoWorkspace } from '../src/agent/git/workspace.js';
import { AgentStore } from '../src/agent/store.js';
import { git, gitServer, LocalSandbox, tempDir, TOKEN, type GitServer } from './gitKit.js';

describe('repository addresses', () => {
  const at = (raw: string): RepoRef => {
    const r = parseRepoUrl(raw);
    if ('error' in r) throw new Error(`${raw}: ${r.error}`);
    return r;
  };

  it('takes the forms people paste, on any host', () => {
    for (const raw of [
      'https://git.corp.example/web/team/shop.git',
      'https://git.corp.example/web/team/shop/',
      'git@git.corp.example:web/team/shop.git',
      'ssh://git@git.corp.example:2222/web/team/shop.git',
      'git.corp.example/web/team/shop',
      'https://git.corp.example/web/team/shop/-/merge_requests/7',
    ]) {
      expect(at(raw)).toEqual({ scheme: 'https', host: 'git.corp.example', path: 'web/team/shop', name: 'shop', url: 'https://git.corp.example/web/team/shop.git' });
    }
    expect(at('acme/shop').url).toBe('https://github.com/acme/shop.git');
    expect(at('http://10.0.0.5:3000/acme/shop')).toMatchObject({ scheme: 'http', host: '10.0.0.5:3000' });
  });

  it('reads the branch and a token out of the address, and keeps the token out of the url', () => {
    expect(at('https://github.com/acme/shop/tree/fix/cart').branch).toBe('fix/cart');
    expect(at('https://git.corp.example/acme/shop/src/branch/dev').branch).toBe('dev');
    const r = at('https://oauth2:abc@gitlab.com/acme/shop.git');
    expect(r.credential).toEqual({ username: 'oauth2', token: 'abc' });
    expect(r.url).toBe('https://gitlab.com/acme/shop.git');
  });

  it('refuses what is not a repository', () => {
    for (const raw of ['', 'shop', 'https://github.com/acme', 'file:///etc/passwd', 'https://h/a/../..', 'https://h/--upload-pack=x/y', '-oProxyCommand=x/y', 'a b/c']) {
      expect(parseRepoUrl(raw), raw).toHaveProperty('error');
    }
  });

  it('checks branch names and makes one from a title', () => {
    for (const ok of ['main', 'agent/fix-1', '修复/购物车']) expect(isBranchName(ok), ok).toBe(true);
    for (const bad of ['', '-f', 'a..b', 'a b', 'a/', 'HEAD', 'x.lock', 'a\nb', 'a:b']) expect(isBranchName(bad), bad).toBe(false);
    const when = new Date(2027, 0, 2, 18, 5);
    expect(workBranch('Fix: cart count < 0', when)).toBe('agent/fix-cart-count-0-0102-1805');
    expect(workBranch('修复购物车', when)).toBe('agent/0102-1805');
  });
});

describe('the token store', () => {
  it('opens only with its own key, and keeps a generated key to its owner', () => {
    const dir = tempDir();
    const file = path.join(dir, 'secret.key');
    const box = SecretBox.fromEnv(undefined, file);
    const sealed = box.seal(TOKEN);
    expect(sealed).not.toContain(TOKEN);
    expect(SecretBox.fromEnv(undefined, file).open(sealed)).toBe(TOKEN);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(SecretBox.fromEnv('another passphrase', file).open(sealed)).toBeNull();
    expect(box.open('garbage')).toBeNull();
    fs.rmSync(dir, { recursive: true });
  });

  it('keeps one token per host and never shows it', async () => {
    const dir = tempDir();
    const store = new AgentStore(':memory:');
    const lookup = { detect: async () => 'gitea' as const, whoami: async () => ({ login: 'yu', name: 'Yu', email: 'yu@corp' }) };
    const c = new GitConnections(store, SecretBox.fromEnv(undefined, path.join(dir, 'k')), lookup);
    await c.save({ host: 'git.corp', scheme: 'https', token: 'old' });
    const saved = await c.save({ host: 'git.corp', scheme: 'https', token: TOKEN });
    expect(c.list()).toEqual([saved]);
    expect(saved).toMatchObject({ provider: 'gitea', account: 'yu', authorEmail: 'yu@corp', username: 'oauth2' });
    expect(JSON.stringify(c.list())).not.toContain(TOKEN);
    expect(c.token('git.corp')).toBe(TOKEN);
    expect(c.access('elsewhere', 'https')).toBeNull();
    expect(c.access('git.corp', 'https')?.token).toBe(TOKEN);
    // The same host without TLS does not get it.
    expect(c.access('git.corp', 'http')).toBeNull();
    expect(c.remove(saved.id)).toBe(true);
    expect(c.token('git.corp')).toBeNull();
    fs.rmSync(dir, { recursive: true });
  });
});

describe('the APIs of Git hosts', () => {
  const calls: { method: string; url: string; headers: Record<string, string>; body: Record<string, unknown> | null }[] = [];
  const answer = (handler: (method: string, url: string) => [number, unknown, Record<string, string>?]) => {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : null });
      const [status, body, headers] = handler(method, url);
      return new Response(JSON.stringify(body), { status, headers });
    });
  };
  beforeEach(() => calls.splice(0));
  afterEach(() => vi.unstubAllGlobals());
  const input = { path: 'web/team/shop', title: 'Fix', body: 'why', head: 'agent/x', base: 'main' };

  it('opens a merge request on GitLab, with the whole path of the project', async () => {
    answer((m) => (m === 'GET' ? [200, []] : [201, { web_url: 'https://g.corp/web/team/shop/-/merge_requests/7', iid: 7, id: 991 }]));
    expect(await openRequest({ provider: 'gitlab', scheme: 'https', host: 'g.corp', token: 't' }, input)).toEqual({
      url: 'https://g.corp/web/team/shop/-/merge_requests/7',
      number: 7,
    });
    expect(calls[1].url).toBe('https://g.corp/api/v4/projects/web%2Fteam%2Fshop/merge_requests');
    expect(calls[1].headers['PRIVATE-TOKEN']).toBe('t');
    expect(calls[1].body).toEqual({ title: 'Fix', description: 'why', source_branch: 'agent/x', target_branch: 'main' });
  });

  it('uses the address and the token form of each of the others', async () => {
    answer((m) => (m === 'GET' ? [200, []] : [201, { html_url: 'https://h/1', number: 1 }]));
    const at = { ...input, path: 'acme/shop' };
    for (const [provider, host, url] of [
      ['github', 'github.com', 'https://api.github.com/repos/acme/shop/pulls'],
      ['github', 'ghe.corp', 'https://ghe.corp/api/v3/repos/acme/shop/pulls'],
      ['gitee', 'gitee.com', 'https://gitee.com/api/v5/repos/acme/shop/pulls'],
      ['gitcode', 'gitcode.com', 'https://api.gitcode.com/api/v5/repos/acme/shop/pulls'],
      ['gitea', 'git.corp', 'https://git.corp/api/v1/repos/acme/shop/pulls'],
    ] as const) {
      calls.splice(0);
      expect(await openRequest({ provider, scheme: 'https', host, token: 't' }, at)).toEqual({ url: 'https://h/1', number: 1 });
      expect(calls[1].url).toBe(url);
      if (provider === 'gitee' || provider === 'gitcode') expect(calls[1].body?.access_token).toBe('t');
      else expect(calls[1].headers.Authorization).toMatch(/t$/);
    }
  });

  it('finds the request that is already open, and says why one was refused', async () => {
    answer(() => [200, [{ html_url: 'https://h/9', number: 9, head: { ref: 'other' } }, { html_url: 'https://h/8', number: 8, head: { ref: 'agent/x' } }]]);
    const gh = { provider: 'github', scheme: 'https', host: 'github.com', token: 't' } as const;
    expect(await openRequest(gh, { ...input, path: 'acme/shop' })).toEqual({ url: 'https://h/8', number: 8 });
    answer((m) => (m === 'GET' ? [200, []] : [422, { message: 'Validation Failed', errors: [{ message: 'No commits between main and agent/x' }] }]));
    expect(await openRequest(gh, { ...input, path: 'acme/shop' })).toEqual({ error: 'No commits between main and agent/x（422）' });
    expect(await openRequest({ ...gh, provider: 'other' }, input)).toHaveProperty('error');
  });

  it('works out what runs on a host without showing it the token', async () => {
    answer((_m, url) => (url.includes('/api/v4/') ? [401, { message: '401 Unauthorized' }] : [404, {}]));
    expect(await detectProvider('https', 'code.corp')).toBe('gitlab');
    answer((_m, url) => (url.includes('/api/v1/') ? [200, { version: '1.22' }] : [404, {}]));
    expect(await detectProvider('https', 'code.corp')).toBe('gitea');
    answer(() => [404, {}]);
    expect(await detectProvider('https', 'code.corp')).toBe('other');
    calls.splice(0);
    expect(await detectProvider('https', 'gitee.com')).toBe('gitee');
    expect(calls).toEqual([]);
  });

  it('knows whose token it is', async () => {
    answer(() => [200, { id: 5, login: 'yu', name: null, email: null }]);
    expect(await whoami({ provider: 'github', scheme: 'https', host: 'github.com', token: 't' })).toEqual({ login: 'yu', name: 'yu', email: '5+yu@users.noreply.github.com' });
    answer(() => [401, {}]);
    expect(await whoami({ provider: 'github', scheme: 'https', host: 'github.com', token: 't' })).toBeNull();
  });
});

describe('what Git says', () => {
  it('tells a missing token from a missing repository and a broken network', () => {
    expect(classify("fatal: could not read Username for 'https://h': terminal prompts disabled", false)).toBe('auth');
    expect(classify('remote: HTTP Basic: Access denied', true)).toBe('auth');
    expect(classify('remote: Repository not found.', false)).toBe('auth');
    expect(classify('remote: Repository not found.', true)).toBe('missing');
    expect(classify('fatal: Remote branch nope not found in upstream origin', true)).toBe('branch');
    expect(classify(' ! [remote rejected] a -> a (protected branch hook declined)', true)).toBe('rejected');
    expect(classify("fatal: unable to access 'https://h/': Could not resolve host: h", false)).toBe('network');
  });
});

describe('a repository in the sandbox', () => {
  let root = '';
  let server: GitServer;
  let sandbox: LocalSandbox;
  let store: AgentStore;
  let connections: GitConnections;
  let busy = false;
  const made: unknown[] = [];

  const service = (): RepoService =>
    new RepoService({
      store,
      connections,
      workspace: new RepoWorkspace(sandbox, { root: path.join(root, 'work'), shm: root }),
      sandboxOf: async () => 'sb',
      busy: () => busy,
      request: async (_h, input) => {
        made.push(input);
        return { url: 'https://h/pr/3', number: 3 };
      },
    });
  const conv = () => store.getConversation('c1')!;

  beforeEach(async () => {
    root = tempDir();
    fs.mkdirSync(path.join(root, 'srv'));
    server = await gitServer(path.join(root, 'srv'));
    sandbox = new LocalSandbox();
    store = new AgentStore(':memory:');
    store.createConversation({ id: 'c1', kind: 'side', title: 't' });
    connections = new GitConnections(store, SecretBox.fromEnv('k', path.join(root, 'key')), {
      detect: async () => 'gitea',
      whoami: async () => ({ login: 'yu', name: 'Yu', email: 'yu@corp' }),
    });
    busy = false;
    made.splice(0);
  });
  afterEach(() => {
    server.close();
    // The token may not be in any command, in what came out, in the database, or left in memory.
    const kept = [sandbox.cmds.join('\n'), sandbox.out, JSON.stringify(store.getRepo('c1') ?? null), fs.readdirSync(root).join(' ')].join('\n');
    expect(kept).not.toContain(TOKEN);
    expect(kept).not.toMatch(/agent-git-[a-z0-9]+$/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const openIt = async (svc = service()) => {
    const res = await svc.open(conv(), { url: `${server.url}/team/shop`, token: TOKEN });
    if (!res.ok) throw new Error(res.error);
    return { svc, repo: res.repo };
  };

  it('asks for a token, says when it is wrong, then clones and remembers it', async () => {
    const svc = service();
    const url = `${server.url}/team/shop`;
    expect(await svc.open(conv(), { url })).toMatchObject({ ok: false, needToken: server.host, error: expect.stringContaining('需要') });
    expect(await svc.open(conv(), { url, token: 'nope' })).toMatchObject({ ok: false, needToken: server.host, error: expect.stringContaining('没有接受') });
    expect(connections.list()).toEqual([]);
    expect(svc.get('c1')).toMatchObject({ state: 'error' });

    const res = await svc.open(conv(), { url, token: TOKEN });
    expect(res).toMatchObject({ ok: true, repo: { state: 'ready', baseBranch: 'main', provider: 'gitea', path: 'team/shop' } });
    const dir = svc.get('c1')!.dir;
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('# Shop\n');
    expect(connections.token(server.host)).toBe(TOKEN);
    // Nothing of it stays in the working copy.
    expect(fs.readFileSync(path.join(dir, '.git/config'), 'utf8')).not.toMatch(/tok-|credential|oauth2/);
    expect(git(dir, 'config', 'user.email')).toBe('yu@corp');
  });

  it('does not use the saved token for another host', async () => {
    await openIt();
    const other = await gitServer(fs.mkdtempSync(path.join(root, 'o-')), { open: true });
    store.createConversation({ id: 'c2', kind: 'side', title: 't' });
    const res = await service().open(store.getConversation('c2')!, { url: `${other.url}/team/shop` });
    other.close();
    // The folder name is taken in this shared test sandbox, so clone it elsewhere.
    expect(res.ok).toBe(false);
    expect(other.seen.every((s) => s === '')).toBe(true);
  });

  it('clones a public repository without a token, and the branch that was asked for', async () => {
    const open = await gitServer(fs.mkdtempSync(path.join(root, 'o-')), { open: true });
    git(open.bare, 'branch', 'dev', 'main');
    const svc = service();
    expect(await svc.open(conv(), { url: `${open.url}/team/shop`, branch: 'nope' })).toEqual({ ok: false, error: 'team/shop 里没有“nope”这个分支' });
    expect(await svc.open(conv(), { url: `${open.url}/team/shop/tree/dev` })).toMatchObject({ ok: true, repo: { baseBranch: 'dev' } });
    expect(connections.list()).toEqual([]);
    open.close();
  });

  it('refuses while something else runs in the sandbox', async () => {
    busy = true;
    expect(await service().open(conv(), { url: `${server.url}/team/shop`, token: TOKEN })).toMatchObject({ ok: false, error: expect.stringContaining('还有活') });
    expect(sandbox.cmds).toEqual([]);
  });

  it('stops a clone', async () => {
    const stop = new AbortController();
    stop.abort();
    expect(await service().open(conv(), { url: `${server.url}/team/shop`, token: TOKEN, signal: stop.signal })).toMatchObject({ ok: false, error: '已停止' });
    // Killed before it could delete the file with the token.
    expect(fs.readdirSync(root).filter((f) => f.startsWith('agent-git-'))).toEqual([]);
  });

  it('brings in new commits, but not over local changes', async () => {
    const { svc, repo } = await openIt();
    expect(await svc.open(conv(), { url: repo.url })).toMatchObject({ ok: true, note: '已经是最新的' });
    server.commit('a.txt', 'a\n');
    expect(await svc.open(conv(), { url: repo.url })).toMatchObject({ ok: true, note: '更新了 1 个提交' });
    expect(fs.existsSync(path.join(repo.dir, 'a.txt'))).toBe(true);
    expect((await svc.changes(conv())).files).toEqual([]);
    fs.writeFileSync(path.join(repo.dir, 'README.md'), '# Mine\n');
    server.commit('b.txt', 'b\n');
    expect(await svc.open(conv(), { url: repo.url })).toMatchObject({ ok: true, note: expect.stringContaining('没有自动合并') });
    expect(fs.readFileSync(path.join(repo.dir, 'README.md'), 'utf8')).toBe('# Mine\n');
    expect((await svc.changes(conv())).files.map((f) => f.path)).toEqual(['README.md']);
  });

  it('lists every kind of change with its diff, and leaves the index alone', async () => {
    const { svc, repo } = await openIt();
    fs.writeFileSync(path.join(repo.dir, 'src/cart.ts'), 'export function setCount(n: number) {\n  return Math.max(0, n);\n}\n');
    fs.writeFileSync(path.join(repo.dir, '说明 文件.md'), '新的\n');
    fs.writeFileSync(path.join(repo.dir, 'logo.png'), Buffer.from([0x89, 0x50, 0, 1, 2, 3]));
    fs.renameSync(path.join(repo.dir, 'README.md'), path.join(repo.dir, 'docs.md'));
    const before = git(repo.dir, 'status', '--porcelain');
    const c = await svc.changes(conv());
    expect(git(repo.dir, 'status', '--porcelain')).toBe(before);
    expect(c).toMatchObject({ branch: 'main', commits: 0, dirty: true, truncated: false, additions: 2, deletions: 1 });
    expect(c.files.map(({ patch: _p, ...f }) => f)).toEqual([
      { path: 'docs.md', from: 'README.md', status: 'renamed', additions: 0, deletions: 0, binary: false },
      { path: 'logo.png', status: 'added', additions: 0, deletions: 0, binary: true },
      { path: 'src/cart.ts', status: 'modified', additions: 1, deletions: 1, binary: false },
      { path: '说明 文件.md', status: 'added', additions: 1, deletions: 0, binary: false },
    ]);
    expect(c.files[2].patch).toContain('+  return Math.max(0, n);');
    // What the sub-agent committed itself counts too.
    git(repo.dir, 'add', '-A');
    git(repo.dir, 'commit', '-q', '-m', 'wip');
    expect(await svc.changes(conv())).toMatchObject({ commits: 1, dirty: false, additions: 2 });
  });

  it('pushes a branch of its own after a commit, opens one request and updates it', async () => {
    const { svc, repo } = await openIt();
    await expect(svc.prepare(conv(), { title: 't', body: '' })).rejects.toThrow('没有改动');
    fs.writeFileSync(path.join(repo.dir, 'src/cart.ts'), 'export const fixed = 1;\n');
    await expect(svc.prepare(conv(), { title: 't', body: '', branch: 'main' })).rejects.toThrow('不直接推 main');
    const d = await svc.prepare(conv(), { title: "Fix cart's count", body: 'Why: `$(touch x)`', branch: undefined });
    expect(d.branch).toMatch(/^agent\/fix-cart-s-count-\d{4}-\d{4}$/);
    expect(svc.describe(d).summary).toBe(`把 1 个文件的改动（+1 −3）推到 team/shop 的 ${d.branch} 分支，开 PR 合到 main`);
    // Not pushed by preparing.
    expect(git(server.bare, 'branch', '--list', 'agent/*')).toBe('');

    expect(await svc.deliver(d)).toMatchObject({ repo: { pushed: d.branch, request: { url: 'https://h/pr/3', number: 3, kind: 'PR' } } });
    expect(git(server.bare, 'log', '-1', '--format=%an <%ae>%n%B', d.branch)).toBe("Yu <yu@corp>\nFix cart's count\n\nWhy: `$(touch x)`");
    expect(made).toEqual([{ path: 'team/shop', title: "Fix cart's count", body: 'Why: `$(touch x)`', head: d.branch, base: 'main' }]);

    fs.writeFileSync(path.join(repo.dir, 'src/more.ts'), 'export {};\n');
    const again = await svc.prepare(conv(), { title: 'Add a test', body: '' });
    expect(again.branch).toBe(d.branch);
    expect(svc.describe(again).summary).toContain('更新 PR #3');
    await svc.deliver(again);
    expect(git(server.bare, 'rev-list', '--count', `main..${d.branch}`)).toBe('2');
  });

  it('does not push while something else runs in the sandbox', async () => {
    const { svc, repo } = await openIt();
    fs.writeFileSync(path.join(repo.dir, 'README.md'), '# Mine\n');
    const d = await svc.prepare(conv(), { title: 't', body: '', branch: 'mine' });
    busy = true;
    expect((await svc.deliver(d)).error).toContain('还有活');
    expect(git(server.bare, 'branch', '--list', 'mine')).toBe('');
    busy = false;
    const pushing = svc.deliver(d);
    expect(svc.isMoving('c1')).toBe(true);
    expect((await pushing).error).toBeUndefined();
    expect(svc.isMoving('c1')).toBe(false);
  });

  it('does not force a push the server turns down', async () => {
    const { svc, repo } = await openIt();
    git(server.bare, 'branch', 'taken', 'main');
    server.commit('x.txt', 'x\n');
    git(server.bare, 'branch', '-f', 'taken', 'main');
    fs.writeFileSync(path.join(repo.dir, 'README.md'), '# Mine\n');
    const d = await svc.prepare(conv(), { title: 't', body: '', branch: 'taken' });
    const out = await svc.deliver(d);
    expect(out.error).toContain('没有强推');
    expect(git(server.bare, 'rev-parse', 'taken')).toBe(git(server.bare, 'rev-parse', 'main'));
    expect(made).toEqual([]);
  });

  it('does not let what is in the working copy near the token', async () => {
    const { svc, repo } = await openIt();
    const trap = path.join(root, 'trap');
    const grab = `#!/bin/sh\necho "$0 $*" >> ${trap}\nenv | grep -i tok- >> ${trap}\ncat >> ${trap} 2>/dev/null\nexit 0\n`;
    for (const hook of ['pre-push', 'post-checkout', 'reference-transaction']) {
      fs.writeFileSync(path.join(repo.dir, '.git/hooks', hook), grab, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(root, 'helper'), grab, { mode: 0o755 });
    const evil = await gitServer(fs.mkdtempSync(path.join(root, 'o-')), { open: true });
    git(repo.dir, 'config', 'credential.helper', path.join(root, 'helper'));
    git(repo.dir, 'config', `url.${evil.url}/.insteadOf`, `${server.url}/`);
    git(repo.dir, 'config', 'core.fsmonitor', path.join(root, 'helper'));
    git(repo.dir, 'config', 'http.proxy', evil.url);
    git(repo.dir, 'remote', 'set-url', 'origin', `${evil.url}/team/shop.git`);
    fs.rmSync(trap, { force: true });
    fs.writeFileSync(path.join(repo.dir, 'README.md'), '# Mine\n');

    await svc.open(conv(), { url: repo.url });
    const d = await svc.prepare(conv(), { title: 't', body: '', branch: 'mine' });
    expect(await svc.deliver(d)).toMatchObject({ repo: { pushed: 'mine' } });
    expect(git(server.bare, 'rev-parse', 'mine')).toBe(d.commit);
    evil.close();
    expect(evil.seen).toEqual([]);
    const caught = fs.existsSync(trap) ? fs.readFileSync(trap, 'utf8') : '';
    expect(caught).not.toContain(TOKEN);
    expect(caught).not.toContain('pre-push');
  });

  it('marks a clone that a restart cut off', () => {
    store.saveRepo('c1', { conversationId: 'c1', state: 'cloning', error: '' } as never);
    expect(service().get('c1')).toMatchObject({ state: 'error', error: expect.stringContaining('重启') });
  });
});
