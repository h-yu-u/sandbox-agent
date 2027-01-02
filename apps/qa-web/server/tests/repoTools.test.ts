import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentRoutes } from '../src/agent/http.js';
import type { Approval } from '../src/agent/types.js';
import { claudeLine, ofType, say, setup, toolCall, until } from './agentKit.js';
import { git, gitServer, LocalSandbox, tempDir, TOKEN, type GitServer } from './gitKit.js';

let root = '';
let server: GitServer;
let local: LocalSandbox;
let url = '';
const place = () => ({ git: { sandbox: local as never, root: path.join(root, 'work'), shm: root } });

beforeEach(async () => {
  root = tempDir();
  fs.mkdirSync(path.join(root, 'srv'));
  server = await gitServer(path.join(root, 'srv'));
  local = new LocalSandbox();
  url = `${server.url}/team/shop`;
});
afterEach(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

type Kit = ReturnType<typeof setup>;
const pending = async (kit: Kit, n = 1): Promise<Approval> => {
  await until(() => kit.store.listApprovals({ pending: true }).length === 1 && ofType(kit.events, 'approval').filter((e) => e.approval.state === 'pending').length >= n, 'a card');
  return kit.store.listApprovals({ pending: true })[0];
};
/** What the model was told by its last tool call. */
const toolResult = (kit: Kit): string => String(kit.model.calls.at(-1)!.messages.filter((m) => m.role === 'tool').pop()!.content);

describe('the repository tools', () => {
  it('asks for the token on a card until it works, and keeps it from the model', async () => {
    const kit = setup((_r, n) => (n === 1 ? toolCall('repo_open', { intent: '拉代码', url }) : say('拉好了。')), place());
    const { done } = kit.runtime.postMessage('qa_1', `改一下 ${url}`);
    const first = await pending(kit);
    expect(first).toMatchObject({ kind: 'input', purpose: 'credential', summary: expect.stringContaining('需要'), fields: [{ name: 'token', type: 'password' }] });
    expect(ofType(kit.events, 'status').pop()).toMatchObject({ phase: 'waiting', waiting: { kind: 'input', purpose: 'credential' } });
    // There is nothing to do in the live browser for it.
    expect(kit.approvals.takeOver(first.id)).toBeNull();
    kit.approvals.fill(first.id, { token: 'wrong-token' });
    await until(() => kit.store.getApproval(first.id)!.state === 'approved');
    const second = await pending(kit, 2);
    expect(second.summary).toContain('没有接受');
    kit.approvals.fill(second.id, { token: ` ${TOKEN} ` });
    await done;

    expect(JSON.parse(toolResult(kit))).toMatchObject({ ok: true, repo: 'team/shop', branch: 'main' });
    expect(kit.connections.token(server.host)).toBe(TOKEN);
    expect(kit.repos.list('qa_1')).toMatchObject([{ state: 'ready' }]);
    expect(ofType(kit.events, 'repos').map((e) => e.repos[0]?.state)).toContain('ready');
    const everything = JSON.stringify([kit.model.calls, kit.events, kit.store.listMessages('qa_1'), kit.store.listApprovals(), local.cmds, local.out]);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain('wrong-token');
  });

  it('gives up when the user skips the token', async () => {
    const kit = setup((_r, n) => (n === 1 ? toolCall('repo_open', { intent: '拉代码', url }) : say('没有令牌拉不了。')), place());
    const { done } = kit.runtime.postMessage('qa_1', '拉代码');
    kit.approvals.decide((await pending(kit)).id, false);
    await done;
    expect(JSON.parse(toolResult(kit))).toMatchObject({ ok: false, error: expect.stringContaining('用户没有填') });
    expect(kit.connections.list()).toEqual([]);
  });

  it('tells the sub-agent where the code is, and the main agent what really changed', async () => {
    const kit = setup(
      (_r, n) => (n === 1 ? toolCall('run_in_sandbox', { intent: '修一下', kind: 'code', task: '购物车数量不能小于 0' }) : say('改好了。')),
      place(),
    );
    const conv = kit.store.getConversation('qa_1')!;
    const opened = await kit.repos.open(conv, { url, token: TOKEN });
    if (!opened.ok) throw new Error(opened.error);
    fs.writeFileSync(path.join(opened.repo.dir, 'src/cart.ts'), 'export const fixed = 1;\n');
    kit.sandbox.lines = [claudeLine([{ type: 'text', text: '改了 cart.ts' }])];
    await kit.runtime.postMessage('qa_1', '修').done;
    expect(kit.sandbox.cmds[0]).toContain(opened.repo.dir);
    expect(kit.sandbox.cmds[0]).toContain('不要推送');
    expect(JSON.parse(toolResult(kit)).repoChanges).toMatchObject([{ repo: 'team/shop', files: ['modified src/cart.ts +1 -3'], additions: 1, deletions: 3 }]);
  });

  it('pushes only after the user agreed', async () => {
    const deliver = { intent: '提交', title: 'Keep the count above zero', body: 'Checked with the unit tests.' };
    const kit = setup((_r, n) => (n % 2 ? toolCall('repo_deliver', deliver) : say('好。')), place());
    const opened = await kit.repos.open(kit.store.getConversation('qa_1')!, { url, token: TOKEN });
    if (!opened.ok) throw new Error(opened.error);
    fs.writeFileSync(path.join(opened.repo.dir, 'src/cart.ts'), 'export const fixed = 1;\n');
    const branches = (): string => git(server.bare, 'branch', '--list', 'agent/*');

    const no = kit.runtime.postMessage('qa_1', '提交吧');
    const card = await pending(kit);
    expect(card).toMatchObject({ kind: 'approval', summary: expect.stringMatching(/1 个文件的改动（\+1 −3）推到 team\/shop 的 agent\/keep-the-count-above-zero/), risk: expect.stringContaining('不直接改 main') });
    expect(branches()).toBe('');
    kit.approvals.decide(card.id, false, '先别提');
    await no.done;
    expect(branches()).toBe('');
    expect(JSON.parse(toolResult(kit))).toMatchObject({ ok: false, userSaid: '先别提' });

    const yes = kit.runtime.postMessage('qa_1', '现在提交');
    kit.approvals.decide((await pending(kit, 2)).id, true);
    await yes.done;
    expect(branches()).toContain('agent/keep-the-count-above-zero');
    expect(JSON.parse(toolResult(kit))).toMatchObject({ ok: true, results: [{ repo: 'team/shop', kind: 'PR', url: 'https://git.corp/team/shop/pulls/3', into: 'main' }] });
    expect(kit.described).toEqual([]);
  });

  it('hands over two repositories after one yes', async () => {
    server.add('team/shop-api', 'orders.go', 'package api\n');
    const args = { intent: '提交', title: '导出订单', body: '按日期导出。', repos: [{ name: 'shop-api', body: '新接口。' }, { name: 'shop' }] };
    const kit = setup((_r, n) => (n === 1 ? toolCall('run_in_sandbox', { intent: '改', kind: 'code', task: '做导出' }) : n === 2 ? toolCall('repo_changes', { intent: '看看' }) : n === 3 ? toolCall('repo_deliver', args) : say('好。')), place());
    const conv = kit.store.getConversation('qa_1')!;
    const shop = await kit.repos.open(conv, { url, token: TOKEN });
    const api = await kit.repos.open(conv, { url: `${server.url}/team/shop-api` });
    if (!shop.ok || !api.ok) throw new Error('not opened');
    fs.writeFileSync(path.join(shop.repo.dir, 'src/cart.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(api.repo.dir, 'orders.go'), 'package api // export\n');
    const { done } = kit.runtime.postMessage('qa_1', '做完提交');
    const card = await pending(kit);
    expect(card.summary).toMatch(/^推 2 个仓库的改动：\nteam\/shop-api 1 个文件（\+1 −1）/);
    kit.approvals.decide(card.id, true);
    await done;
    expect(kit.store.listApprovals()).toHaveLength(1);
    expect(kit.sandbox.cmds[0]).toContain(`- team/shop-api 在 ${api.repo.dir}`);
    expect(kit.sandbox.cmds[0]).toContain('它们之间的接口');
    const told = kit.model.calls.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(String(m.content)));
    expect(told[0].repoChanges.map((c: { repo: string }) => c.repo)).toEqual(['team/shop', 'team/shop-api']);
    expect(told[1]).toMatchObject({ changed: [{ repo: 'team/shop', patchComplete: true }, { repo: 'team/shop-api', patchComplete: true }], unchanged: [] });
    expect(told[2]).toMatchObject({ ok: true, results: [{ repo: 'team/shop-api', url: 'https://git.corp/team/shop-api/pulls/3' }, { repo: 'team/shop' }] });
    expect(kit.described.map((d) => d.path)).toEqual(['team/shop-api', 'team/shop']);
    expect(kit.described[0].body).toContain('新接口。');
  });

  it('serves the repository, its changes and the saved hosts', async () => {
    const kit = setup(() => say('好'), place());
    const routes = createAgentRoutes({ ...kit, models: kit.router });
    const srv = http.createServer(async (req, res) => {
      if (!(await routes(req, res, new URL(req.url ?? '/', 'http://x')))) res.writeHead(404).end('{}');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const call = async (method: string, p: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}${p}`, {
        method,
        ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}),
      });
      const text = await r.text();
      expect(text).not.toContain(TOKEN);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: r.status, body: JSON.parse(text) as any };
    };
    const at = '/api/conversations/qa_1';
    try {
      expect((await call('GET', `${at}/changes`)).body).toEqual({ changes: [] });
      expect(await call('POST', `${at}/repos`, { url: 'nope' })).toMatchObject({ status: 422, body: { needToken: null } });
      expect(await call('POST', `${at}/repos`, { url })).toMatchObject({ status: 422, body: { needToken: server.host } });
      expect(await call('POST', `${at}/repos`, { url, token: TOKEN })).toMatchObject({ status: 200, body: { note: '拉好了', repo: { path: 'team/shop' } } });
      expect((await call('GET', at)).body.repos).toMatchObject([{ state: 'ready' }]);
      fs.writeFileSync(path.join(kit.repos.list('qa_1')[0].dir, 'new.ts'), 'x\n');
      expect((await call('GET', `${at}/changes`)).body.changes).toMatchObject([{ repoId: kit.repos.list('qa_1')[0].id, changes: { additions: 1, files: [{ path: 'new.ts', status: 'added' }] }, error: null }]);
      const { connections } = (await call('GET', '/api/git/connections')).body;
      expect(connections).toMatchObject([{ host: server.host, account: 'yu' }]);
      expect((await call('DELETE', `/api/git/connections/${connections[0].id}`)).status).toBe(200);
      expect((await call('GET', '/api/git/connections')).body.connections).toEqual([]);
      const [{ id }] = (await call('GET', `${at}/repos`)).body.repos;
      expect((await call('DELETE', `${at}/repos/${id}`)).body).toEqual({ deleted: id });
      expect((await call('DELETE', `${at}/repos/${id}`)).status).toBe(404);
      expect((await call('GET', at)).body.repos).toEqual([]);
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });
});
