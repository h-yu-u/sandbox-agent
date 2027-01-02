import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentRoutes } from '../src/agent/http.js';
import { claudeLine, ofType, say, setup, toolCall, until } from './agentKit.js';
import { gitServer, LocalSandbox, tempDir, TOKEN, type GitServer } from './gitKit.js';

let root = '';
let server: GitServer;
let local: LocalSandbox;
const place = () => ({ git: { sandbox: local as never, root: path.join(root, 'work'), shm: root } });

beforeEach(async () => {
  root = tempDir();
  fs.mkdirSync(path.join(root, 'srv'));
  server = await gitServer(path.join(root, 'srv'));
  server.add('team/shop-api', 'api.go', 'package main\n');
  local = new LocalSandbox();
});
afterEach(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const shop = () => ({
  name: '商城',
  repos: [{ url: `${server.url}/team/shop`, branch: 'main' }, { url: `${server.url}/team/shop-api` }],
  targetUrl: 'https://shop.corp',
  notes: '后端先起：go run . 端口 8080',
});

describe('projects', () => {
  it('saves one by name, without what must not be kept, and says what is wrong', () => {
    const kit = setup(() => say(''));
    const saved = kit.projects.save({ name: ' 商城 ', repos: [{ url: 'https://yu:secret-token@git.corp/team/shop/tree/dev' }, { url: 'git@git.corp:team/shop.git' }], targetUrl: '', notes: '说明' });
    expect(saved).toMatchObject({ name: '商城', repos: [{ url: 'https://git.corp/team/shop.git', path: 'team/shop', branch: 'dev' }], notes: '说明' });
    expect(JSON.stringify(kit.store.listProjects())).not.toContain('secret-token');
    // Same name: the same project, and the notes stay when they are not mentioned.
    expect(kit.projects.save({ name: '商城', targetUrl: 'https://shop.corp' })).toMatchObject({ id: (saved as { id: string }).id, repos: [], notes: '说明' });
    expect(kit.projects.list()).toHaveLength(1);
    expect(kit.projects.save({ name: '' })).toContain('名字');
    expect(kit.projects.save({ name: 'x' })).toContain('至少');
    expect(kit.projects.save({ name: 'x', repos: [{ url: 'nope' }] })).toContain('看不懂');
    expect(kit.projects.save({ name: 'x', targetUrl: 'javascript:alert(1)' })).toContain('http');
  });

  it('sets a conversation up: every repository on the list at once, and the work waits for them', async () => {
    const kit = setup((_r, n) => (n === 1 ? toolCall('run_in_sandbox', { intent: '看代码', kind: 'code', task: '看看怎么跑' }) : say('看完了。')), place());
    await kit.connections.save({ host: server.host, scheme: 'http', token: TOKEN });
    const project = kit.projects.save(shop());
    if (typeof project === 'string') throw new Error(project);
    const { opened } = kit.projects.apply(kit.store.getConversation('qa_1')!, project);
    await until(() => kit.repos.list('qa_1').length === 2);
    expect(kit.repos.isMoving('qa_1')).toBe(true);
    kit.sandbox.lines = [claudeLine([{ type: 'text', text: '用 go run' }])];
    await kit.runtime.postMessage('qa_1', '怎么跑起来').done;
    expect((await opened).map((r) => r.ok)).toEqual([true, true]);
    expect(kit.repos.list('qa_1').map((r) => [r.path, r.state])).toEqual([['team/shop', 'ready'], ['team/shop-api', 'ready']]);
    expect(kit.urls.qa_1).toBe('https://shop.corp');
    expect(ofType(kit.events, 'project')).toMatchObject([{ project: { name: '商城' } }]);
    // The task had both folders and the notes in it, although it was given while they were still coming.
    const cmd = kit.sandbox.cmds.at(-1)!;
    const brief = Buffer.from(/[A-Za-z0-9+/=]{80,}/.exec(cmd)?.[0] ?? '', 'base64').toString() || cmd;
    expect(brief).toContain('team/shop-api 在');
    expect(brief).toContain('go run . 端口 8080');
  });

  it('keeps one that cannot be fetched on the list, and goes on with the rest', async () => {
    const kit = setup(() => say(''), place());
    const project = kit.projects.save({ name: 'x', repos: [{ url: 'http://127.0.0.1:1/team/gone' }, { url: `${server.url}/team/shop` }] });
    if (typeof project === 'string') throw new Error(project);
    const results = await kit.projects.apply(kit.store.getConversation('qa_1')!, project).opened;
    expect(results).toMatchObject([{ ok: false }, { ok: false, needToken: server.host }]);
    expect(kit.repos.list('qa_1')).toMatchObject([{ path: 'team/gone', state: 'error' }, { path: 'team/shop', state: 'error', needToken: server.host }]);
    expect(kit.repos.isMoving('qa_1')).toBe(false);
  });

  it('opens and saves by name from the chat', async () => {
    const kit = setup(
      (_r, n) => (n === 1 ? toolCall('project_open', { intent: '打开', name: '商城' }) : n === 2 ? toolCall('project_save', { intent: '存', name: '商城 2', notes: '都跑得起来' }) : say('好了。')),
      place(),
    );
    await kit.connections.save({ host: server.host, scheme: 'http', token: TOKEN });
    kit.projects.save(shop());
    await kit.runtime.postMessage('qa_1', '打开商城，再另存一份').done;
    const told = kit.model.calls.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(String(m.content)));
    expect(told[0]).toMatchObject({ ok: true, project: '商城', repos: [{ repo: 'team/shop', branch: 'main' }, { repo: 'team/shop-api' }] });
    expect(told[1]).toMatchObject({ ok: true, project: '商城 2', repos: ['team/shop', 'team/shop-api'], targetUrl: 'https://shop.corp' });
    expect(kit.projects.of('qa_1')).toMatchObject({ name: '商城 2', notes: '都跑得起来' });
  });

  it('serves them', async () => {
    const kit = setup(() => say(''), place());
    const routes = createAgentRoutes({ ...kit, models: kit.router });
    const srv = http.createServer((req, res) => {
      void routes(req, res, new URL(req.url ?? '/', 'http://x')).then((done) => done || res.writeHead(404).end('{}'));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const call = async (method: string, p: string, body?: object) => {
      const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${p}`, { method, body: body && JSON.stringify(body) });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: r.status, body: (await r.json()) as any };
    };
    try {
      expect(await call('POST', '/api/projects', { name: '' })).toMatchObject({ status: 422, body: { error: '给项目起个名字' } });
      const { project } = (await call('POST', '/api/projects', { name: '官网', targetUrl: 'https://www.corp', conversationId: 'qa_1' })).body;
      expect((await call('GET', '/api/conversations/qa_1')).body.project).toMatchObject({ name: '官网' });
      expect((await call('GET', '/api/projects')).body.projects).toHaveLength(1);
      expect(await call('POST', '/api/conversations/qa_1/project', { projectId: project.id })).toMatchObject({ status: 200, body: { project: { name: '官网' } } });
      expect((await call('DELETE', `/api/projects/${project.id}`)).status).toBe(200);
      expect((await call('DELETE', `/api/projects/${project.id}`)).status).toBe(404);
      expect((await call('POST', '/api/conversations/qa_1/project', { projectId: project.id })).status).toBe(404);
      expect((await call('GET', '/api/conversations/qa_1')).body.project).toBeNull();
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });
});
