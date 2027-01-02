import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentRoutes } from '../src/agent/http.js';
import { suggestAgreement } from '../src/agent/index.js';
import { specLines } from '../src/agent/spec.js';
import type { ModelDelta } from '../src/agent/model/types.js';
import { claudeLine, ofType, say, setup, toolCall, until } from './agentKit.js';

const PLAN = {
  title: '订单导出',
  summary: '列表页加导出按钮，后端按当前筛选生成表格。',
  items: [
    { title: '导出接口', detail: 'GET /orders/export', done: '带筛选条件请求，返回的表格只有这些订单', repo: 'team/api' },
    { title: '导出按钮', done: '订单页点“导出”，下载到表格', repo: 'team/web' },
  ],
  questions: [{ text: '一次最多导出多少条？', options: ['1 万条', '不限制'] }],
};

type Kit = ReturnType<typeof setup>;
const conv = (kit: Kit) => kit.store.getConversation('qa_1')!;
const plan = (kit: Kit, input: object = PLAN, agreed = false) => {
  const spec = kit.specs.write(conv(kit), input);
  if (typeof spec === 'string') throw new Error(spec);
  return agreed ? kit.specs.agree('qa_1')! : spec;
};
const lastResult = (kit: Kit) => JSON.parse(String(kit.model.calls.at(-1)!.messages.filter((m) => m.role === 'tool').pop()!.content));

describe('the plan', () => {
  it('ends the work of the turn until the user said yes', async () => {
    const kit = setup((_r, n) => (n === 1 ? toolCall('spec_write', { intent: '写方案', ...PLAN }) : say('方案写好了，导出上限你定一下。')));
    await kit.runtime.postMessage('qa_1', '按 PRD 做订单导出').done;
    expect(kit.specs.get('qa_1')).toMatchObject({ state: 'draft', version: 1, agreedAt: null, items: [{ id: '1', state: 'todo' }, { id: '2' }], questions: [{ id: '1', answer: '' }] });
    expect(kit.model.calls).toHaveLength(2);
    // The model can only speak now: no tools, and a word on what about.
    expect(kit.model.calls[1].tools).toBeUndefined();
    expect(JSON.stringify(kit.model.calls[1].messages)).toContain('不要现在动手');
    expect(ofType(kit.events, 'spec').pop()).toMatchObject({ spec: { title: '订单导出' } });
  });

  it('starts nothing from a draft, and takes a yes in words with answers', async () => {
    const kit = setup((_r, n) =>
      n === 1
        ? toolCall('spec_update', { intent: '开始', items: [{ id: '1', state: 'doing' }] })
        : n === 2
          ? toolCall('spec_update', { intent: '记下来', agreed: true, answers: [{ id: '1', answer: '5 万条' }], items: [{ id: '1', state: 'doing' }] })
          : say('开始做了。'),
    );
    plan(kit);
    await kit.runtime.postMessage('qa_1', '可以，最多 5 万条').done;
    const first = JSON.parse(String(kit.model.calls.at(-1)!.messages.find((m) => m.role === 'tool')!.content));
    expect(first).toMatchObject({ ok: false, error: expect.stringContaining('还没确认') });
    expect(kit.specs.get('qa_1')).toMatchObject({ state: 'agreed', agreedAt: expect.any(String), items: [{ state: 'doing' }, { state: 'todo' }], questions: [{ answer: '5 万条' }] });
  });

  it('does not take a yes nobody said', async () => {
    const both = async function* (): AsyncIterable<ModelDelta> {
      const call = (index: number, name: string, args: object): ModelDelta => ({ type: 'tool_call', index, id: `c${index}`, name, argsDelta: JSON.stringify(args) });
      yield call(0, 'spec_write', { intent: '写', ...PLAN, agreed: true });
      yield call(1, 'run_in_sandbox', { intent: '做', kind: 'code', task: '直接做' });
      yield { type: 'done', finishReason: 'tool_calls' };
    };
    const kit = setup((_r, n) => (n === 1 ? both() : n === 3 ? toolCall('spec_update', { intent: '同意', agreed: true }) : say('等你确认。')));
    await kit.runtime.postMessage('qa_1', '做订单导出').done;
    // A first plan is a draft whatever the model says, and what it asked for along with it is not done.
    expect(kit.specs.get('qa_1')).toMatchObject({ state: 'draft' });
    expect(kit.sandbox.cmds).toEqual([]);
    expect(String(kit.model.calls[1].messages.filter((m) => m.role === 'tool').pop()!.content)).toContain('"skipped":true');

    // A turn nobody typed cannot agree either.
    const spec = kit.specs.get('qa_1')!;
    kit.store.saveSpec({ ...spec, writtenAt: new Date(Date.now() + 1000).toISOString() });
    kit.runtime.trigger('qa_1', { trigger: 'job', label: '后台做完了', prompt: '[后台任务结果] {}' });
    await until(() => kit.model.calls.length === 4 && !kit.runtime.runningTurn('qa_1'));
    expect(lastResult(kit)).toMatchObject({ ok: false, error: expect.stringContaining('还没说过话') });
    expect(kit.specs.get('qa_1')).toMatchObject({ state: 'draft' });

    // Once there was a yes, a change the user asked for needs no second one.
    kit.specs.agree('qa_1');
    expect(kit.specs.write(conv(kit), PLAN, true)).toMatchObject({ state: 'agreed', version: 2 });
  });

  it('marks a part as passed only with what was checked, and is done when all are', async () => {
    const kit = setup((_r, n) =>
      n === 1
        ? toolCall('spec_update', { intent: '记进度', items: [{ id: '1', state: 'passed' }, { id: '2', state: 'failed', note: '按钮点了没反应' }, { id: '9', state: 'passed', note: 'x' }] })
        : say('第二项没过。'),
    );
    plan(kit, PLAN, true);
    await kit.runtime.postMessage('qa_1', '怎么样了').done;
    expect(lastResult(kit)).toMatchObject({ ok: false, problems: [expect.stringContaining('没验过'), '没有第 9 项'] });
    expect(kit.specs.get('qa_1')).toMatchObject({ state: 'agreed', items: [{ state: 'todo' }, { state: 'failed', note: '按钮点了没反应' }] });
    kit.specs.mark('qa_1', [{ id: '1', state: 'passed', note: '返回 12 条，和页面一致' }, { id: '2', state: 'skipped' }]);
    expect(kit.specs.get('qa_1')).toMatchObject({ state: 'done' });
  });

  it('keeps what was done and answered when it is rewritten', () => {
    const kit = setup(() => say(''));
    plan(kit, PLAN, true);
    kit.specs.mark('qa_1', [{ id: '1', state: 'passed', note: '看过了' }, { id: '2', state: 'passed', note: '看过了' }]);
    kit.specs.answer('qa_1', { '1': '1 万条' });
    const next = plan(kit, {
      ...PLAN,
      items: [{ title: '加日志', done: '日志里有导出记录' }, PLAN.items[0], { ...PLAN.items[1], done: '手机上也能下载' }],
    });
    // The bar of the second moved, so it counts as not done.
    expect(next).toMatchObject({ version: 2, state: 'draft', items: [{ state: 'todo' }, { title: '导出接口', state: 'passed' }, { title: '导出按钮', state: 'todo', note: '' }], questions: [{ answer: '1 万条' }] });
    expect(kit.specs.write(conv(kit), { title: 'x', items: [{ title: '没写验收' }] })).toContain('第 1 项');
    expect(kit.specs.write(conv(kit), { title: 'x', items: [] })).toContain('至少');
  });

  it('tells the main agent and the sub-agent where it stands', async () => {
    const kit = setup((_r, n) => (n % 2 ? toolCall('run_in_sandbox', { intent: '做', kind: 'code', task: '做导出接口' }) : say('好了。')));
    kit.sandbox.lines = [claudeLine([{ type: 'text', text: '做好了' }])];
    plan(kit);
    expect(specLines(kit.specs.get('qa_1')!).join('\n')).toContain('先不要动手改代码');
    expect(suggestAgreement(kit.specs.get('qa_1'))).toBeNull();
    await kit.runtime.postMessage('qa_1', '先看看代码').done;
    const task = (cmd: string): string => Buffer.from(/[A-Za-z0-9+/=]{80,}/.exec(cmd)?.[0] ?? '', 'base64').toString() || cmd;
    expect(task(kit.sandbox.cmds.at(-1)!)).toContain('只读不改');

    kit.specs.answer('qa_1', { '1': '1 万条' });
    expect(suggestAgreement(kit.specs.get('qa_1'))).toMatchObject({ label: '就按这个做' });
    kit.specs.agree('qa_1');
    expect(suggestAgreement(kit.specs.get('qa_1'))).toBeNull();
    expect(specLines(kit.specs.get('qa_1')!).join('\n')).toContain('用户已确认，0 / 2 项做完');
    await kit.runtime.postMessage('qa_1', '做吧').done;
    const brief = task(kit.sandbox.cmds.at(-1)!);
    expect(brief).toContain('验收：带筛选条件请求');
    expect(brief).toContain('用户答：1 万条');
  });
});

describe('plan routes', () => {
  let srv: http.Server | null = null;
  afterEach(() => {
    srv?.close();
    srv = null;
  });

  it('agrees with answers, says what to send, and goes with its conversation', async () => {
    const kit = setup(() => say(''));
    plan(kit);
    const routes = createAgentRoutes({ ...kit, models: kit.router });
    srv = http.createServer((req, res) => {
      void routes(req, res, new URL(req.url ?? '/', 'http://x')).then((done) => done || res.writeHead(404).end('{}'));
    });
    await new Promise<void>((r) => srv!.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/conversations/qa_1`;
    const send = (method: string, body?: object) => fetch(`${base}/spec`, { method, body: body && JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: (await r.json()) as unknown }));

    expect(await fetch(base).then((r) => r.json())).toMatchObject({ spec: { state: 'draft' } });
    expect(await send('POST', { answers: { '1': '1 万条', '7': '没有这题' } })).toMatchObject({
      status: 200,
      body: { spec: { state: 'agreed', questions: [{ answer: '1 万条' }] }, message: '就按这个方案做。\n一次最多导出多少条？ 1 万条' },
    });
    expect(await send('DELETE')).toMatchObject({ status: 200, body: { spec: null } });
    expect((await send('POST', {})).status).toBe(404);
    plan(kit);
    kit.store.deleteConversation('qa_1');
    expect(kit.specs.get('qa_1')).toBeNull();
  });
});
