import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentRoutes } from '../src/agent/http.js';
import { createAgentService, suggestSchedule } from '../src/agent/index.js';
import { parseVerdict, quickIntent } from '../src/agent/interject.js';
import { PromptToolModel, parseToolCall, toPlainMessages } from '../src/agent/model/promptTools.js';
import { ModelRouter } from '../src/agent/model/router.js';
import { ModelError, type ModelDelta, type ModelRequest, type ToolSpec } from '../src/agent/model/types.js';
import { ReplyFilter } from '../src/agent/reply.js';
import { Scheduler } from '../src/agent/scheduler.js';
import { AgentStore } from '../src/agent/store.js';
import type { Job, Schedule } from '../src/agent/types.js';
import { extractAgentSays, parseHarnessJsonLine, parseInputFields, type InputField } from '../src/core/harness.js';
import { REPORT_DIR } from '../src/core/replay.js';
import { SessionStore } from '../src/services/sessionStore.js';
import { FakeSandbox, ScriptedModel, bash, cfgOf, claudeLine, ofType, say, setup, toolCall, until } from './agentKit.js';

function lastContent(req: ModelRequest): string {
  const m = req.messages[req.messages.length - 1];
  return String(m.content ?? '');
}

/** The small call that reads an interjection, as opposed to the turn's own calls. */
function isReading(req: ModelRequest): boolean {
  return String(req.messages[0].content).includes('正在干活的同事');
}

const verdict = (kind: string, reply: string) => say(JSON.stringify({ kind, reply }));
const runQa = (extra: Record<string, unknown> = {}) => toolCall('run_in_sandbox', { intent: '测登录页', kind: 'qa', task: '测登录页', ...extra });

// ---------- messages during a turn ----------

describe('interjections', () => {
  it('answers a question at once and leaves the work alone', async () => {
    const { runtime, sandbox, store, events, model } = setup((req) =>
      isReading(req) ? verdict('question', '在试空密码，还没出结果。') : req.messages.some((m) => m.role === 'tool') ? say('测完了，都正常。') : runQa(),
    );
    sandbox.hold = true;
    sandbox.lines = [claudeLine([bash('agent-say "试试空密码"'), bash('qa-browser click --ref e3')])];
    const first = runtime.postMessage('qa_1', '测登录页');
    await until(() => sandbox.release, 'the sub-agent');
    const second = runtime.postMessage('qa_1', '到哪一步了？', {}, 'c-2');
    expect(second).toMatchObject({ turnId: first.turnId, interjected: true });
    await second.done;
    expect(runtime.isRunning('qa_1')).toBe(true);
    expect(sandbox.killed).toEqual([]);
    const reading = model.calls.find(isReading) as ModelRequest;
    expect(lastContent(reading)).toContain('试试空密码');
    expect(lastContent(reading)).toContain('到哪一步了？');
    sandbox.release?.();
    await first.done;
    expect(store.listMessages('qa_1').map((m) => [m.role, m.kind, m.content])).toEqual([
      ['user', 'chat', '测登录页'],
      ['user', 'interject', '到哪一步了？'],
      ['assistant', 'aside', '在试空密码，还没出结果。'],
      ['assistant', 'chat', '测完了，都正常。'],
    ]);
    expect(ofType(events, 'message')[0]).toMatchObject({ clientId: 'c-2', message: { kind: 'interject', turnId: first.turnId } });
    expect(ofType(events, 'turn.end')).toHaveLength(1);
  });

  it('hands an addition to the model with the next result', async () => {
    const { runtime, sandbox, model } = setup((req) =>
      isReading(req) ? verdict('add', '好，测完登录再看忘记密码。') : req.messages.some((m) => m.role === 'tool') ? say('行。') : runQa(),
    );
    sandbox.hold = true;
    const first = runtime.postMessage('qa_1', '测登录页');
    await until(() => sandbox.release, 'the sub-agent');
    await runtime.postMessage('qa_1', '顺便测下忘记密码').done;
    expect(sandbox.killed).toEqual([]);
    sandbox.release?.();
    await first.done;
    const last = model.calls[model.calls.length - 1];
    expect(last.messages[last.messages.length - 1].role).toBe('tool');
    expect(lastContent(last)).toContain('用户在你干活时补充：“顺便测下忘记密码”');
  });

  it('stops the running tool, not the turn, when the user changes direction', async () => {
    const { runtime, sandbox, events, model } = setup((req) => {
      if (isReading(req)) return verdict('redirect', '行，先看注册页。');
      const results = req.messages.filter((m) => m.role === 'tool').length;
      return results === 0 ? runQa() : results === 1 ? runQa({ intent: '改测注册页', task: '测注册页' }) : say('注册页没问题。');
    });
    sandbox.hold = true;
    const first = runtime.postMessage('qa_1', '测登录页');
    await until(() => sandbox.release, 'the sub-agent');
    sandbox.hold = false;
    await runtime.postMessage('qa_1', '别测登录了，测注册页').done;
    await first.done;
    expect(sandbox.killed).toEqual(['p1']);
    expect(sandbox.cmds).toHaveLength(2);
    expect(sandbox.cmds[1]).toContain('测注册页');
    const results = model.calls[0].messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    expect(results[0]).toContain('"stopped":true');
    expect(results[0]).toContain('用户改了方向：“别测登录了，测注册页”');
    expect(ofType(events, 'turn.end').map((e) => e.status)).toEqual(['done']);
  });

  it('stops on a plain "停" without asking a model', async () => {
    const { runtime, sandbox, events, model, store } = setup(() => runQa());
    sandbox.hold = true;
    const first = runtime.postMessage('qa_1', '测登录页');
    await until(() => sandbox.release, 'the sub-agent');
    await runtime.postMessage('qa_1', '停下吧').done;
    await first.done;
    expect(model.calls.some(isReading)).toBe(false);
    expect(sandbox.killed).toEqual(['p1']);
    expect(ofType(events, 'turn.end')[0].status).toBe('stopped');
    expect(store.listMessages('qa_1').pop()).toMatchObject({ kind: 'aside' });
  });

  it('gives a message that came too late a turn of its own', async () => {
    let releaseReading: () => void = () => undefined;
    const { runtime, sandbox, events, store, model } = setup((req) => {
      if (!isReading(req)) return req.messages.some((m) => m.role === 'tool') || model.calls.length > 3 ? say('好了。') : runQa();
      return (async function* () {
        await new Promise<void>((r) => (releaseReading = r));
        yield* verdict('add', '好。');
      })();
    });
    sandbox.hold = true;
    const first = runtime.postMessage('qa_1', '测登录页');
    await until(() => sandbox.release, 'the sub-agent');
    const late = runtime.postMessage('qa_1', '再看下首页');
    await until(() => model.calls.some(isReading), 'the reading call');
    sandbox.release?.();
    await first.done;
    releaseReading();
    await late.done;
    await until(() => ofType(events, 'turn.end').length === 2, 'the follow-up turn');
    const starts = ofType(events, 'turn.start');
    expect(starts[1]).toMatchObject({ trigger: 'user', userMessageId: late.userMessageId, message: { kind: 'chat', content: '再看下首页' } });
    expect(store.listMessages('qa_1').find((m) => m.id === late.userMessageId)?.turnId).toBe(starts[1].turnId);
  });

  it('queues a message it cannot read, and reads JSON with words around it', () => {
    expect(parseVerdict('```json\n{"kind":"stop","reply":"停了。"}\n```')).toEqual({ kind: 'stop', reply: '停了。' });
    expect(parseVerdict('{"kind":"explode"}')).toBeNull();
    expect(parseVerdict('不知道')).toBeNull();
    expect(quickIntent('停！')).toBe('stop');
    expect(quickIntent('同意')).toBe('yes');
    expect(quickIntent('同意的话会怎么样？')).toBeNull();
    expect(quickIntent('停车场页面也测一下')).toBeNull();
  });
});

// ---------- approvals ----------

describe('approvals', () => {
  const ask = () => toolCall('ask_approval', { intent: '先问一下', summary: '在生产环境提交一笔测试订单', risk: '会产生真实订单' });

  it('holds the turn on the card until the user agrees', async () => {
    const { runtime, events, approvals, store, model } = setup((_req, n) => (n === 1 ? ask() : say('提交好了。')));
    const { done } = runtime.postMessage('qa_1', '去线上下一单');
    await until(() => ofType(events, 'approval').length, 'the approval');
    const { approval } = ofType(events, 'approval')[0];
    expect(approval).toMatchObject({ state: 'pending', summary: '在生产环境提交一笔测试订单', risk: '会产生真实订单' });
    const card = ofType(events, 'status').pop();
    expect(card).toMatchObject({ phase: 'waiting', waiting: { kind: 'approval', approvalId: approval.id } });
    expect(model.calls).toHaveLength(1);
    expect(approvals.decide(approval.id, true, '只下一单')?.state).toBe('approved');
    await done;
    expect(JSON.parse(lastContent(model.calls[1]))).toMatchObject({ approved: true, note: '只下一单' });
    expect(approvals.decide(approval.id, false)).toBeNull();
    expect(store.listApprovals()[0].state).toBe('approved');
    expect(ofType(events, 'turn.end')[0].status).toBe('done');
  });

  it('takes a plain typed yes, but never a longer sentence', async () => {
    const { runtime, events, store, model } = setup((req) =>
      isReading(req) ? verdict('question', '会在线上留下一笔真实订单。') : req.messages.some((m) => m.role === 'tool') ? say('提交好了。') : ask(),
    );
    const { done } = runtime.postMessage('qa_1', '去线上下一单');
    await until(() => ofType(events, 'approval').length, 'the approval');
    await runtime.postMessage('qa_1', '同意的话会怎么样？').done;
    expect(store.listApprovals({ pending: true })).toHaveLength(1);
    expect(lastContent(model.calls.find(isReading) as ModelRequest)).toContain('正在等用户同意：在生产环境提交一笔测试订单');
    await runtime.postMessage('qa_1', '同意').done;
    await done;
    expect(store.listApprovals()[0].state).toBe('approved');
  });

  it('tells the model not to go around a refusal', async () => {
    const { runtime, events, approvals, model } = setup((_req, n) => (n === 1 ? ask() : say('没提交。')));
    const { done } = runtime.postMessage('qa_1', '去线上下一单');
    await until(() => ofType(events, 'approval').length, 'the approval');
    approvals.decide(ofType(events, 'approval')[0].approval.id, false);
    await done;
    expect(JSON.parse(lastContent(model.calls[1]))).toMatchObject({ approved: false, state: 'denied', instruction: expect.stringContaining('不要做') });
  });

  it('cancels the request when the turn is stopped', async () => {
    const { runtime, events, store } = setup(() => ask());
    const { turnId, done } = runtime.postMessage('qa_1', '去线上下一单');
    await until(() => ofType(events, 'approval').length, 'the approval');
    runtime.stop(turnId);
    await done;
    expect(store.listApprovals()[0].state).toBe('cancelled');
    expect(ofType(events, 'turn.end')[0].status).toBe('stopped');
  });

  it('reads agent-say --need-approval from the harness', () => {
    const parsed = parseHarnessJsonLine('claude', claudeLine([bash('agent-say --need-approval "删掉测试数据"')]));
    expect(parsed.needApproval).toBe('删掉测试数据');
    expect(parsed.needHumanReason).toBeUndefined();
    expect(parsed.steps).toHaveLength(0);
  });

  it('kills a sub-agent that goes on without the approval, and resumes it after a yes', async () => {
    const { runtime, events, approvals, sandbox, model } = setup((_req, n) => (n === 1 ? runQa() : say('下好了。')));
    sandbox.runs = [
      [
        claudeLine([bash('qa-browser goto https://shop.test/cart')]),
        claudeLine([bash('agent-say --need-approval "在生产环境提交订单"')]),
        claudeLine([bash('qa-browser click --ref submit')]),
        claudeLine([bash('qa-browser click --ref confirm')]),
      ],
      [JSON.stringify({ type: 'result', session_id: 'cc-1', result: '订单提交成功' })],
    ];
    const { done } = runtime.postMessage('qa_1', '下一单');
    await until(() => ofType(events, 'approval').length, 'the approval');
    expect(sandbox.killed).toEqual(['p1']);
    // The click after the request is not logged as work: it was cut off.
    expect(ofType(events, 'step').filter((e) => e.step.kind === 'subagent').map((e) => e.step.label)).not.toContain('点击页面元素');
    expect(sandbox.cmds).toHaveLength(1);
    approvals.decide(ofType(events, 'approval')[0].approval.id, true);
    await done;
    expect(sandbox.cmds).toHaveLength(2);
    expect(sandbox.cmds[1]).toContain('cc-1');
    expect(sandbox.cmds[1]).toContain('用户同意了你请求的操作');
    expect(JSON.parse(lastContent(model.calls[1]))).toMatchObject({ ok: true, subAgentReply: '订单提交成功', approvals: [{ decision: 'approved' }] });
  });

  it('does not resume the sub-agent after a no', async () => {
    const { runtime, events, approvals, sandbox, model } = setup((_req, n) => (n === 1 ? runQa() : say('没下单。')));
    sandbox.lines = [claudeLine([bash('agent-say --need-approval "在生产环境提交订单"')])];
    const { done } = runtime.postMessage('qa_1', '下一单');
    await until(() => ofType(events, 'approval').length, 'the approval');
    approvals.decide(ofType(events, 'approval')[0].approval.id, false, '别在线上下');
    await done;
    expect(sandbox.cmds).toHaveLength(1);
    expect(JSON.parse(lastContent(model.calls[1]))).toMatchObject({ approvals: [{ decision: 'denied', note: '别在线上下' }] });
  });
});

// ---------- fill-in cards ----------

describe('fill-in cards', () => {
  const SECRET = '739154';
  const askCode = claudeLine([bash('agent-say --need-input "填一下短信验证码" --field "code:短信验证码:code:发到尾号 8000 的手机"')]);
  const finished = (result: string) => JSON.stringify({ type: 'result', session_id: 'cc-1', result });
  const script = (reply = '登录好了。') => (req: ModelRequest, n: number) => isReading(req) ? verdict('question', '在等你填。') : n === 1 ? runQa() : say(reply);
  const filesPut = (sandbox: FakeSandbox) => sandbox.ran.filter((r) => r.stdin !== undefined);

  it('reads the fields, and fills gaps a model leaves', () => {
    const { says, rest } = extractAgentSays(`agent-say --need-input "登录一下" --field "user:账号:text" --field 'pwd:密码:password' && echo ok`);
    expect(says).toEqual([{ text: '登录一下', needHuman: false, fields: [{ name: 'user', label: '账号', type: 'text' }, { name: 'pwd', label: '密码', type: 'password' }] }]);
    expect(rest).toBe('echo ok');
    expect(parseInputFields(['role:角色:select:管理员,访客', '验证码', 'x:地址:url:http://a.b'], '')).toEqual([
      { name: 'role', label: '角色', type: 'select', options: ['管理员', '访客'] },
      { name: 'value2', label: '验证码', type: 'text' },
      { name: 'x', label: '地址', type: 'text', hint: 'http://a.b' },
    ]);
    expect(parseInputFields([], '填一下邀请码')).toEqual([{ name: 'value', label: '填一下邀请码', type: 'text' }]);
  });

  it('shows the form, hands the value to the sandbox, and keeps it nowhere else', async () => {
    const { runtime, events, approvals, sandbox, model, store } = setup(script());
    sandbox.runs = [[claudeLine([bash('qa-browser click --ref e12')]), askCode], [finished('登录成功')]];
    const { done } = runtime.postMessage('qa_1', '测登录后的首页');
    await until(() => ofType(events, 'approval').length, 'the form');
    const form = ofType(events, 'approval')[0].approval;
    const fields = [{ name: 'code', label: '短信验证码', type: 'code', hint: '发到尾号 8000 的手机' }];
    expect(form).toMatchObject({ kind: 'input', state: 'pending', fields });
    expect(ofType(events, 'status').pop()).toMatchObject({ phase: 'waiting', waiting: { kind: 'input', approvalId: form.id, reason: '填一下短信验证码', fields } });
    // A yes without the value does nothing, and a form with gaps stays open.
    expect(approvals.decide(form.id, true)).toBeNull();
    expect(approvals.fill(form.id, { code: '  ' })).toEqual({ error: '“短信验证码”还没填' });
    expect(approvals.fill(form.id, { code: ` ${SECRET} ` })).toMatchObject({ state: 'approved' });
    await done;

    // The card goes on without the tool from before the form.
    expect(ofType(events, 'status').find((e) => e.headline === '收到，正在填进页面')).toMatchObject({ phase: 'subagent', tool: null });
    expect(filesPut(sandbox)).toHaveLength(1);
    expect(JSON.parse(filesPut(sandbox)[0].stdin!)).toEqual({ code: SECRET });
    expect(sandbox.ran.at(-1)!.cmd).toBe('rm -rf /dev/shm/agent-input');
    // The sub-agent goes on in its own session and is told the name, not the value.
    expect(sandbox.cmds[1]).toContain('cc-1');
    expect(sandbox.cmds[1]).toContain('短信验证码（code）');
    expect(JSON.parse(lastContent(model.calls[1]))).toMatchObject({ ok: true, inputs: [{ summary: '填一下短信验证码', fields: ['短信验证码'], result: '用户填好了' }] });
    const kept = JSON.stringify([events, model.calls, sandbox.cmds, sandbox.ran.map((r) => r.cmd), store.getApproval(form.id), store.listMessages('qa_1'), store.listSteps(form.turnId)]);
    expect(kept).not.toContain(SECRET);
  });

  it('asks again with a fresh form when the page refuses the value', async () => {
    const { runtime, events, approvals, sandbox } = setup(script());
    const again = claudeLine([bash('agent-say --need-input "验证码不对，再填一次" --field "code:短信验证码:code"')]);
    sandbox.runs = [[askCode], [again], [finished('登录成功')]];
    const { done } = runtime.postMessage('qa_1', '测登录');
    const pending = () => ofType(events, 'approval').filter((e) => e.approval.state === 'pending');
    await until(() => pending().length === 1, 'the first form');
    approvals.fill(pending()[0].approval.id, { code: '111111' });
    await until(() => pending().length === 2, 'the second form');
    approvals.fill(pending()[1].approval.id, { code: '222222' });
    await done;
    expect(filesPut(sandbox).map((r) => JSON.parse(r.stdin!))).toEqual([{ code: '111111' }, { code: '222222' }]);
    expect(ofType(events, 'turn.end')[0].status).toBe('done');
  });

  it('goes on without the value when the user skips it', async () => {
    const { runtime, events, sandbox, model } = setup(script('其余都测了。'));
    sandbox.runs = [[askCode], [finished('没登录，只测了登录页')]];
    const { done } = runtime.postMessage('qa_1', '测登录');
    await until(() => ofType(events, 'approval').length, 'the form');
    runtime.postMessage('qa_1', '跳过');
    await done;
    expect(sandbox.ran).toEqual([]);
    expect(sandbox.cmds[1]).toContain('选择跳过');
    expect(JSON.parse(lastContent(model.calls[1]))).toMatchObject({ ok: true, inputs: [{ result: '用户跳过了' }] });
  });

  it('becomes a takeover when the user would rather do it in the browser', async () => {
    const { runtime, events, approvals, sandbox } = setup(script('你来填，好了点“我已完成”。'));
    sandbox.runs = [[askCode]];
    const { done } = runtime.postMessage('qa_1', '测登录');
    await until(() => ofType(events, 'approval').length, 'the form');
    expect(approvals.takeOver(ofType(events, 'approval')[0].approval.id)).toMatchObject({ state: 'manual' });
    await done;
    expect(sandbox.cmds).toHaveLength(1);
    expect(ofType(events, 'turn.end')[0].status).toBe('needs_human');
    expect(ofType(events, 'status').pop()).toMatchObject({ phase: 'waiting', waiting: { kind: 'takeover', reason: '填一下短信验证码' } });
  });

  it('takes the code when it is typed into the chat, without keeping it there', async () => {
    const { runtime, events, sandbox, store, model } = setup(script());
    sandbox.runs = [[askCode], [finished('登录成功')]];
    const { done } = runtime.postMessage('qa_1', '测登录');
    await until(() => ofType(events, 'approval').length, 'the form');
    runtime.postMessage('qa_1', '好了');
    await until(() => store.listMessages('qa_1').some((m) => m.content.includes('在上面的卡片里填好')), 'the pointer to the card');
    expect(sandbox.cmds).toHaveLength(1);
    runtime.postMessage('qa_1', SECRET);
    await done;
    expect(JSON.parse(filesPut(sandbox)[0].stdin!)).toEqual({ code: SECRET });
    expect(store.listMessages('qa_1').map((m) => m.content)).toContain('短信验证码 ••••••');
    expect(JSON.stringify([events, model.calls, store.listMessages('qa_1')])).not.toContain(SECRET);
  });

  it('stops a sub-agent that goes on without waiting for the form', async () => {
    const { runtime, events, approvals, sandbox } = setup(script());
    sandbox.runs = [[askCode, claudeLine([bash('qa-browser type --ref e5 --text 000000')]), claudeLine([bash('qa-browser click --ref e6')])], [finished('好了')]];
    const { done } = runtime.postMessage('qa_1', '测登录');
    await until(() => ofType(events, 'approval').length, 'the form');
    expect(sandbox.killed).toEqual(['p1']);
    approvals.fill(ofType(events, 'approval')[0].approval.id, { code: SECRET });
    await done;
    expect(sandbox.cmds).toHaveLength(2);
  });

  it('asks from a background job, and drops the form when the job is stopped', async () => {
    const { runtime, events, sandbox, jobs } = setup((_req, n) => (n === 1 ? runQa({ background: true }) : say('在后台。')));
    sandbox.runs = [[askCode]];
    await runtime.postMessage('qa_1', '巡检').done;
    await until(() => ofType(events, 'approval').length, 'the form');
    expect(ofType(events, 'approval')[0].approval).toMatchObject({ kind: 'input', jobId: jobs.active()[0].id });
    await until(() => jobs.active()[0].headline.startsWith('等你填写'), 'the headline');
    jobs.stop(jobs.active()[0].id);
    await until(() => ofType(events, 'approval').length === 2, 'the form to go');
    expect(ofType(events, 'approval')[1].approval.state).toBe('cancelled');
    await until(() => jobs.active().length === 0, 'the stop');
    expect(sandbox.cmds).toHaveLength(1);
  });
});

// ---------- background work ----------

describe('background work', () => {
  it('ends the turn, keeps working, and reports in a turn of its own', async () => {
    const { runtime, sandbox, events, store, model, backgroundDone } = setup((req, n) =>
      n === 1 ? runQa({ background: true }) : lastContent(req).includes('[后台任务结果]') ? say('全站巡检完了，首页有个报错。') : say('我在后台跑，好了告诉你。'),
    );
    sandbox.hold = true;
    sandbox.lines = [claudeLine([bash('agent-say "先看首页"')]), JSON.stringify({ type: 'result', session_id: 'cc-1', result: '首页报错' })];
    await runtime.postMessage('qa_1', '全站巡检').done;
    expect(runtime.isRunning('qa_1')).toBe(false);
    expect(ofType(events, 'turn.end')[0].status).toBe('done');
    expect(ofType(events, 'status').pop()?.headline).toMatch(/^转到后台继续/);
    await until(() => sandbox.release, 'the sub-agent');
    expect(store.listJobs({ conversationId: 'qa_1' })[0]).toMatchObject({ state: 'running', background: true, headline: '先看首页' });
    sandbox.release?.();
    await until(() => ofType(events, 'turn.end').length === 2, 'the report');
    expect(backgroundDone).toHaveLength(1);
    const start = ofType(events, 'turn.start')[1];
    expect(start).toMatchObject({ trigger: 'job', label: '后台任务做完了：测登录页', userMessageId: null, message: null });
    expect(lastContent(model.calls[2])).toContain('首页报错');
    expect(store.listMessages('qa_1').pop()?.content).toBe('全站巡检完了，首页有个报错。');
    expect(store.listJobs()[0].state).toBe('done');
  });

  it('moves over by itself when it runs long, or when the user asks', async () => {
    const slow = setup((_req, n) => (n === 1 ? runQa() : say('在后台继续。')), { backgroundAfterMs: 30 });
    slow.sandbox.hold = true;
    await slow.runtime.postMessage('qa_1', '测登录页').done;
    expect(slow.jobs.active()).toHaveLength(1);
    slow.jobs.stopAll('qa_1');

    const asked = setup((_req, n) => (n === 1 ? runQa() : say('在后台继续。')));
    asked.sandbox.hold = true;
    const { turnId, done } = asked.runtime.postMessage('qa_1', '测登录页');
    await until(() => asked.sandbox.release, 'the sub-agent');
    expect(asked.runtime.sendToBackground(turnId)).toBe(true);
    await done;
    expect(asked.jobs.active()[0]).toMatchObject({ background: true, state: 'running' });
    asked.jobs.stopAll('qa_1');
  });

  it('runs one job at a time in a sandbox and keeps the next in line', async () => {
    const { runtime, sandbox, jobs, store, events } = setup((req, n) =>
      lastContent(req).includes('[后台任务结果]') || req.messages[req.messages.length - 1].role === 'tool' ? say('知道了。') : runQa({ background: n === 1, intent: n === 1 ? '第一件' : '第二件' }),
    );
    sandbox.hold = true;
    await runtime.postMessage('qa_1', '第一件').done;
    await until(() => sandbox.release, 'the first job');
    await runtime.postMessage('qa_1', '第二件').done;
    expect(jobs.active().map((j) => [j.title, j.state])).toEqual([
      ['第一件', 'running'],
      ['第二件', 'queued'],
    ]);
    expect(sandbox.cmds).toHaveLength(1);
    sandbox.hold = false;
    sandbox.release?.();
    await until(() => sandbox.cmds.length === 2, 'the second job');
    await until(() => ofType(events, 'turn.end').length === 4, 'both reports');
    expect(store.listJobs().map((j) => j.state)).toEqual(['done', 'done']);
  });

  it('says nothing about a job the user stopped, and a stopped turn leaves background work running', async () => {
    const { runtime, sandbox, jobs, events, store } = setup((req) => (req.messages.some((m) => m.role === 'tool') ? say('在后台。') : runQa({ background: true })));
    sandbox.hold = true;
    const { turnId, done } = runtime.postMessage('qa_1', '巡检');
    await done;
    await until(() => sandbox.release, 'the sub-agent');
    expect(runtime.stop(turnId)).toBe(false);
    expect(jobs.active()).toHaveLength(1);
    jobs.stop(jobs.active()[0].id);
    await until(() => jobs.active().length === 0, 'the stop');
    await new Promise((r) => setTimeout(r, 20));
    expect(store.listJobs()[0].state).toBe('stopped');
    expect(sandbox.killed).toEqual(['p1']);
    expect(ofType(events, 'turn.start')).toHaveLength(1);
  });

  it('asks for a takeover from a background job', async () => {
    const { runtime, sandbox, events } = setup((req, n) => (n === 1 ? runQa({ background: true }) : n === 2 ? say('在后台。') : req.tools ? say('不该有工具') : say('登录一下，好了点“我已完成”。')));
    sandbox.lines = [claudeLine([bash('agent-say --need-human "请登录"')])];
    await runtime.postMessage('qa_1', '巡检').done;
    await until(() => ofType(events, 'turn.end').length === 2, 'the report');
    expect(ofType(events, 'turn.end')[1].status).toBe('needs_human');
    expect(ofType(events, 'status').pop()).toMatchObject({ phase: 'waiting', waiting: { kind: 'takeover', reason: '请登录' } });
  });
});

// ---------- memory ----------

describe('memory', () => {
  it('saves, scopes, dedupes and forgets', async () => {
    const { runtime, memory, model } = setup((_req, n) =>
      n === 1 ? toolCall('memory_save', { intent: '记下测试账号', content: '测试账号是 qa01', scope: 'site' }) : say('记住了。'),
    );
    await runtime.postMessage('qa_1', '记住测试账号是 qa01').done;
    expect(JSON.parse(lastContent(model.calls[1]))).toMatchObject({ ok: true, scope: 'shop.test' });
    memory.save({ content: '  回复短一点 ', source: 'manual' });
    memory.save({ content: '回复短一点', source: 'manual' });
    memory.save({ content: '别的站', scope: 'other.test', source: 'manual' });
    expect(memory.list()).toHaveLength(3);
    const lines = memory.promptLines('https://shop.test/login').join('\n');
    expect(lines).toContain('（shop.test）测试账号是 qa01');
    expect(lines).toContain('回复短一点');
    expect(lines).not.toContain('别的站');
    expect(memory.promptLines('')).toHaveLength(1);
    expect(memory.save({ content: 'x'.repeat(501), source: 'manual' })).toMatch(/最多/);
    expect(memory.forget(memory.list()[0].id)).toBe(true);
    expect(memory.forget('mem_nope')).toBe(false);
    expect(memory.list()).toHaveLength(2);
  });
});

// ---------- schedules ----------

describe('scheduler', () => {
  function kit(start: string) {
    const store = new AgentStore(':memory:');
    store.createConversation({ id: 'qa_1', kind: 'side', title: 't' });
    let now = Date.parse(start);
    const ran: string[] = [];
    let finish: () => void = () => undefined;
    const scheduler = new Scheduler(
      store,
      async (s) => {
        ran.push(s.title);
        await new Promise<void>((r) => (finish = r));
        return { status: 'passed', summary: '回放通过 3，失败 0' };
      },
      { timezone: 'Asia/Taipei', now: () => now },
    );
    return { store, scheduler, ran, finish: () => finish(), at: (iso: string) => (now = Date.parse(iso)) };
  }
  const daily = { conversationId: 'qa_1', title: '每日回归', cron: '0 9 * * *', kind: 'replay' as const };

  it('works out times in its zone and refuses bad ones', () => {
    const { scheduler } = kit('2027-01-01T00:00:00Z'); // 08:00 in Taipei
    const s = scheduler.create(daily) as Schedule;
    expect(s.nextRunAt).toBe('2027-01-01T01:00:00.000Z');
    expect(scheduler.create({ ...daily, cron: '* * * * *' })).toMatch(/太频繁/);
    expect(scheduler.create({ ...daily, cron: '0 9 * *' })).toMatch(/5 段/);
    expect(scheduler.create({ ...daily, cron: '0 99 * * *' })).toMatch(/写得不对/);
    expect(scheduler.create({ ...daily, kind: 'task' })).toMatch(/task/);
  });

  it('runs once when due, skips what it missed by hours, and honours pause', async () => {
    const { scheduler, store, ran, finish, at } = kit('2027-01-01T00:00:00Z');
    const { id } = scheduler.create(daily) as Schedule;
    scheduler.tick();
    expect(ran).toEqual([]);
    at('2027-01-01T01:00:05Z');
    scheduler.tick();
    scheduler.tick();
    expect(ran).toHaveLength(1);
    expect(store.getSchedule(id)).toMatchObject({ lastStatus: 'running', nextRunAt: '2027-01-02T01:00:00.000Z' });
    expect(scheduler.runNow(id)).toBe(false);
    finish();
    await until(() => store.getSchedule(id)?.lastStatus === 'passed', 'the result');
    expect(store.getSchedule(id)?.lastSummary).toBe('回放通过 3，失败 0');
    // The machine was off at 9 and came back at 15:00.
    at('2027-01-02T07:00:00Z');
    scheduler.tick();
    expect(ran).toHaveLength(1);
    expect(store.getSchedule(id)?.nextRunAt).toBe('2027-01-03T01:00:00.000Z');
    scheduler.setEnabled(id, false);
    at('2027-01-03T01:00:01Z');
    scheduler.tick();
    expect(ran).toHaveLength(1);
    expect(scheduler.setEnabled(id, true)?.nextRunAt).toBe('2027-01-04T01:00:00.000Z');
    expect(scheduler.remove(id)).toBe(true);
  });
});

// ---------- the suggested next step ----------

describe('suggestions', () => {
  it('takes the tag out of the stream, wherever the chunks split', () => {
    const full = '空密码返回 500。a < b\n<next>录成用例|把登录流程录成回放用例</next>';
    for (const size of [1, 3, 7, 200]) {
      const f = new ReplyFilter();
      let out = '';
      for (let i = 0; i < full.length; i += size) {
        out += f.push(full.slice(i, i + size));
        expect(out).not.toContain('<n');
      }
      out += f.end();
      expect(out.trim()).toBe('空密码返回 500。a < b');
      expect(f.suggestion).toEqual({ label: '录成用例', prompt: '把登录流程录成回放用例' });
    }
    const open = new ReplyFilter();
    expect(open.push('好了<nex') + open.end()).toBe('好了<nex');
    expect(open.suggestion).toBeNull();
  });

  it('stores the clean reply and sends the button with the end of the turn', async () => {
    const { runtime, events, store } = setup(() => say('都正常。\n<next>录成用例|把登录流程录成回放用例</next>'));
    const { turnId, done } = runtime.postMessage('qa_1', '测完了吗');
    await done;
    expect(store.listMessages('qa_1').pop()?.content).toBe('都正常。');
    expect(ofType(events, 'turn.end')[0].suggestion).toEqual({ label: '录成用例', prompt: '把登录流程录成回放用例' });
    expect(store.getTurn(turnId)?.suggestion?.label).toBe('录成用例');
  });

  it('offers a schedule on the third finished test of a page, until there is one', async () => {
    const kit = setup((req) => (req.messages[req.messages.length - 1].role === 'tool' ? say('没问题。') : runQa()), {
      targetUrl: 'https://shop.test/login',
      suggest: (conv, jobs) => suggestSchedule(kit.store, conv, jobs),
    });
    for (let i = 0; i < 4; i++) await kit.runtime.postMessage('qa_1', `测登录页 ${i}`).done;
    const offers = ofType(kit.events, 'turn.end').map((e) => e.suggestion?.label ?? null);
    expect(offers).toEqual([null, null, '测过 3 次了，做成每天自动回归', null]);
    kit.scheduler.create({ conversationId: 'qa_1', title: '每日', cron: '0 9 * * *', kind: 'replay' });
    const job = kit.store.listJobs()[0];
    await kit.runtime.postMessage('qa_1', '再测').done;
    await kit.runtime.postMessage('qa_1', '再测').done;
    expect(kit.store.countTests('qa_1', job.target)).toBe(6);
    expect(ofType(kit.events, 'turn.end').pop()?.suggestion).toBeNull();
  });
});

// ---------- models without tool calls ----------

describe('prompt tool calls', () => {
  const tools: ToolSpec[] = [{ type: 'function', function: { name: 'report_read', description: '读报告', parameters: { type: 'object', properties: {} } } }];
  const chunks = (text: string, size: number) =>
    (async function* (): AsyncIterable<ModelDelta> {
      for (let i = 0; i < text.length; i += size) yield { type: 'text', text: text.slice(i, i + size) };
      yield { type: 'done', finishReason: 'stop' };
    })();
  async function collect(text: string, size = 4): Promise<{ text: string; call?: string; finish?: string }> {
    const m = new PromptToolModel(new ScriptedModel('p', 'm', () => chunks(text, size)));
    const out: { text: string; call?: string; finish?: string } = { text: '' };
    for await (const d of m.stream({ messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], tools })) {
      if (d.type === 'text') out.text += d.text;
      else if (d.type === 'tool_call') out.call = `${d.name}(${d.argsDelta})`;
      else out.finish = d.finishReason;
    }
    return out;
  }

  it('turns a JSON answer into a tool call and leaves plain text alone', async () => {
    expect(await collect('{"tool":"report_read","args":{"intent":"看报告"}}')).toEqual({ text: '', call: 'report_read({"intent":"看报告"})', finish: 'tool_calls' });
    expect(await collect('```json\n{"name":"report_read","arguments":{}}\n```')).toMatchObject({ call: 'report_read({})' });
    expect(await collect('我看一下。\n{"tool":"report_read","args":{}}')).toMatchObject({ text: '我看一下。', call: 'report_read({})' });
    expect(await collect('没问题，都通过了。\n一共三条。')).toEqual({ text: '没问题，都通过了。\n一共三条。', finish: 'stop' });
    expect(await collect('{"a":1} 是返回值')).toEqual({ text: '{"a":1} 是返回值', finish: 'stop' });
    expect(parseToolCall('{"tool":"nope","args":{}}', new Set(['report_read']))).toBeNull();
  });

  it('writes the transcript as plain, alternating messages', () => {
    const plain = toPlainMessages(
      [
        { role: 'system', content: 's' },
        { role: 'user', content: 'u' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'report_read', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '{"exists":false}' },
      ],
      tools,
    );
    expect(plain.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(plain[0].content).toContain('report_read：读报告');
    expect(plain[2].content).toBe('{"tool":"report_read","args":{}}');
    expect(plain[3].content).toBe('[工具结果 report_read] {"exists":false}');
  });

  it('switches a model over when its endpoint refuses tools, and remembers', async () => {
    const m = new ScriptedModel('p', 'old', (req) => {
      if (req.tools) throw new ModelError('模型 old 返回 400：tools is not supported by this model', 400, true);
      return chunks('{"tool":"report_read","args":{}}', 50);
    });
    const router = new ModelRouter(cfgOf('old'), () => m);
    const res = await router.call('fast', { messages: [{ role: 'user', content: 'u' }], tools });
    expect(res.toolCalls[0].function.name).toBe('report_read');
    expect(router.roles()[0].tools).toBe('prompt');
    await router.call('fast', { messages: [{ role: 'user', content: 'u' }], tools });
    expect(m.calls).toHaveLength(3);
  });

  it('does not mistake other errors for missing tool support', async () => {
    const m = new ScriptedModel('p', 'm', () => {
      throw new ModelError('模型 m 返回 400：context length exceeded', 400, true);
    });
    const router = new ModelRouter(cfgOf('m'), () => m);
    await expect(router.call('fast', { messages: [], tools })).rejects.toThrow(/context length/);
    expect(router.roles()[0].tools).toBe('native');
    expect(m.calls).toHaveLength(1);
  });

  it('finds out in the probe that a server drops tools without a word', async () => {
    const m = new ScriptedModel('p', 'quiet', (req) => (req.tools ? say('pong') : chunks('{"tool":"ping","args":{"ok":true}}', 50)));
    const router = new ModelRouter(cfgOf('quiet'), () => m);
    expect(await router.probe()).toMatchObject([{ role: 'fast', ok: true, toolCalls: true, tools: 'prompt' }]);
    expect(router.roles()[0].tools).toBe('prompt');
  });
});

// ---------- long conversations ----------

describe('summaries', () => {
  it('folds old messages into the summary and keeps recent ones', async () => {
    const { runtime, store, model } = setup((req) => (String(req.messages[0].content).includes('压缩成一份摘要') ? say('用户在测登录页，空密码返回 500。') : say('嗯。')), {
      limits: { summary: { messages: 6, chars: 100_000, keep: 2 } },
    });
    for (let i = 0; i < 4; i++) await runtime.postMessage('qa_1', `消息 ${i}`).done;
    await until(() => store.getConversation('qa_1')?.summary, 'the summary');
    await runtime.postMessage('qa_1', '继续').done;
    const call = model.calls[model.calls.length - 1];
    expect(call.messages[0].content).toContain('空密码返回 500');
    expect(call.messages.slice(1).map((m) => m.content)).toEqual(['消息 3', '嗯。', '继续']);
  });

  it('stops a turn that used up its tokens', async () => {
    const { runtime, model } = setup((req) => (req.tools ? toolCall('report_read', { intent: '看报告' }) : say('先停在这里。')), { limits: { turnTokens: 200 } });
    await runtime.postMessage('qa_1', '一直看').done;
    // 120 tokens a call: the second call crosses 200, the third gets no tools.
    expect(model.calls).toHaveLength(3);
    expect(lastContent(model.calls[2])).toContain('token 预算已用完');
  });
});

// ---------- storage ----------

describe('storage', () => {
  it('opens a database from the first release and keeps its messages', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-db-'));
    const file = path.join(dir, 'agent.db');
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE conversation (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', qa_session_id TEXT, sandbox_id TEXT,
        harness_sessions TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE message (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, turn_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE turn (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, stats TEXT NOT NULL DEFAULT '{}', final_status TEXT);
      CREATE TABLE job (id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, harness TEXT NOT NULL, process_id TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO conversation (id, kind, title, created_at, updated_at) VALUES ('qa_1', 'side', '旧会话', 'a', 'a');
      INSERT INTO message VALUES ('m1', 'qa_1', 't1', 'user', '以前的消息', 'a');
      INSERT INTO turn (id, conversation_id, status, started_at) VALUES ('t1', 'qa_1', 'done', 'a');
      INSERT INTO job VALUES ('j1', 't1', 'sb', 'claude', 'p9', 'running', 'a', 'a');
    `);
    old.close();
    const store = new AgentStore(file);
    expect(store.listMessages('qa_1')).toMatchObject([{ content: '以前的消息', kind: 'chat' }]);
    expect(store.listTurns('qa_1')).toMatchObject([{ id: 't1', trigger: 'user', label: null, suggestion: null }]);
    expect(store.lostJobs).toMatchObject([{ id: 'j1', processId: 'p9' }]);
    expect(store.listJobs()).toMatchObject([{ id: 'j1', state: 'lost' }]);
    store.close();
    fs.rmSync(dir, { recursive: true });
  });
});

// ---------- HTTP ----------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

describe('agent routes for approvals, memory and schedules', () => {
  let srv: http.Server | null = null;
  afterEach(() => {
    srv?.closeAllConnections();
    srv?.close();
    srv = null;
  });

  it('serves the inbox and its actions', async () => {
    const kit = setup((_req, n) => (n === 1 ? toolCall('ask_approval', { intent: '先问', summary: '删掉测试数据' }) : say('删了。')));
    const routes = createAgentRoutes({ ...kit, models: kit.router });
    srv = http.createServer(async (req, res) => {
      if (!(await routes(req, res, new URL(req.url ?? '/', 'http://x')))) {
        res.writeHead(404);
        res.end('{}');
      }
    });
    await new Promise<void>((r) => srv!.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const call = async (method: string, p: string, body?: unknown): Promise<{ status: number; body: Json }> => {
      const r = await fetch(base + p, { method, ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}) });
      return { status: r.status, body: await r.json() };
    };

    const { done } = kit.runtime.postMessage('qa_1', '删掉测试数据');
    await until(() => kit.store.listApprovals({ pending: true }).length, 'the approval');
    const detail = await call('GET', '/api/conversations/qa_1');
    expect(detail.body.approvals).toHaveLength(1);
    const id = detail.body.approvals[0].id;
    expect((await call('POST', `/api/approvals/${id}`, { decision: 'maybe' })).status).toBe(400);
    expect((await call('POST', `/api/approvals/${id}`, { decision: 'approve' })).body.approval.state).toBe('approved');
    expect((await call('POST', `/api/approvals/${id}`, { decision: 'deny' })).status).toBe(409);
    expect((await call('POST', '/api/approvals/nope', { decision: 'deny' })).status).toBe(404);
    await done;

    const form = (fields: InputField[]) => kit.approvals.request({ conversationId: 'qa_1', turnId: 't', summary: '登录一下', fields });
    const login = form([{ name: 'user', label: '账号', type: 'text' }, { name: 'pwd', label: '密码', type: 'password' }]);
    const url = `/api/approvals/${login.approval.id}`;
    expect((await call('POST', url, { decision: 'approve' })).status).toBe(400);
    expect(await call('POST', url, { decision: 'fill', values: { user: 'qa01' } })).toEqual({ status: 400, body: { error: '“密码”还没填' } });
    const filled = await call('POST', url, { decision: 'fill', values: { user: 'qa01', pwd: ' s3cret ', other: 'x' } });
    expect(filled).toMatchObject({ status: 200, body: { approval: { state: 'approved' } } });
    expect(JSON.stringify(filled.body)).not.toContain('s3cret');
    expect((await login.settled).values).toEqual({ user: 'qa01', pwd: ' s3cret ' });
    expect((await call('POST', url, { decision: 'fill', values: { user: 'a', pwd: 'b' } })).status).toBe(409);
    const byHand = form([{ name: 'code', label: '验证码', type: 'code' }]);
    expect((await call('POST', `/api/approvals/${byHand.approval.id}`, { decision: 'manual' })).body.approval.state).toBe('manual');

    const mem = await call('POST', '/api/memory', { content: '回复短一点' });
    expect(mem.status).toBe(201);
    expect((await call('POST', '/api/memory', { content: '' })).status).toBe(400);
    const sch = await call('POST', '/api/schedules', { conversationId: 'qa_1', title: '每日', cron: '0 9 * * *', kind: 'replay' });
    expect(sch.status).toBe(201);
    expect((await call('POST', '/api/schedules', { conversationId: 'qa_1', title: '太密', cron: '* * * * *' })).status).toBe(400);
    expect((await call('PATCH', `/api/schedules/${sch.body.schedule.id}`, { enabled: false })).body.schedule).toMatchObject({ enabled: false, nextRunAt: null });

    const inbox = (await call('GET', '/api/inbox')).body;
    expect(inbox.approvals.map((a: { state: string }) => a.state).sort()).toEqual(['approved', 'approved', 'manual']);
    expect(inbox.memories).toHaveLength(1);
    expect(inbox.schedules).toHaveLength(1);
    expect(inbox.titles.qa_1).toBe('t');
    expect((await call('DELETE', `/api/memory/${mem.body.memory.id}`)).status).toBe(200);
    expect((await call('DELETE', `/api/schedules/${sch.body.schedule.id}`)).status).toBe(200);
    expect((await call('GET', '/api/inbox')).body).toMatchObject({ memories: [], schedules: [] });
  });
});

// ---------- the whole service ----------

describe('agent service', () => {
  function service(modelReply: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-svc-'));
    const sandbox = Object.assign(new FakeSandbox(), {
      createSandbox: async () => ({ id: 'sb', state: 'running', image: '', vnc_url: '', api_url: '' }),
      waitSandboxReady: async () => undefined,
    });
    const sessions = new SessionStore(dir);
    const now = new Date().toISOString();
    sessions.set({
      id: 'qa_1', title: '登录', targetUrl: 'https://shop.test/login', sandboxId: 'sb', vncUrl: '', apiUrl: '', harness: 'claude', model: 'sub-m', harnessSessions: {},
      models: [], messages: [], report: null, artifacts: [], runningProcessId: null, createdAt: now, updatedAt: now,
    });
    const seen: string[] = [];
    const srv = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      seen.push(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: modelReply }, finish_reason: 'stop' }] }));
    });
    const open = async () => {
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      return createAgentService({
        cfg: { dataDir: dir, harnessImage: 'x' } as never,
        sandbox,
        sessions,
        env: { AGENT_MODEL_BASE_URL: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, AGENT_TIMEZONE: 'Asia/Taipei' },
      });
    };
    return { dir, sandbox, sessions, seen, srv, open };
  }

  it('keeps quiet when a scheduled replay passes, and speaks up when it fails', async () => {
    const { dir, sandbox, seen, srv, open } = service('定时回归挂了一条：登录那条卡在提交按钮。');
    const svc = await open();
    svc.store.createConversation({ id: 'qa_1', kind: 'side', title: '登录', qaSessionId: 'qa_1' });
    let passed = true;
    sandbox.readFileBytes = async (_sb: string, p: string) =>
      p.startsWith(REPORT_DIR)
        ? {
            bytes: Buffer.from(
              JSON.stringify({ ok: passed, passed: passed ? 1 : 0, failed: passed ? 0 : 1, runs: [{ case: 'login', run: 1, ok: passed, error: passed ? '' : '按钮点不了', steps: [] }], cases: [] }),
            ),
            contentType: 'application/json',
          }
        : null;
    const made = svc.scheduler.create({ conversationId: 'qa_1', title: '每日回归', cron: '0 9 * * *', kind: 'replay' }) as Schedule;
    svc.scheduler.runNow(made.id);
    await until(() => svc.store.getSchedule(made.id)?.lastStatus === 'passed', 'a pass');
    expect(svc.store.listMessages('qa_1')).toEqual([]);
    expect(seen).toHaveLength(0);
    passed = false;
    svc.scheduler.runNow(made.id);
    await until(() => svc.store.listMessages('qa_1').length === 1, 'the failure message');
    expect(svc.store.getSchedule(made.id)?.lastStatus).toBe('failed');
    expect(svc.store.listTurns('qa_1')[0]).toMatchObject({ trigger: 'schedule', label: '定时回归没通过：每日回归' });
    expect(seen[0]).toContain('按钮点不了');
    await until(() => !svc.runtime.isRunning('qa_1'), 'the turn to end');
    svc.close();
    srv.closeAllConnections();
    srv.close();
    fs.rmSync(dir, { recursive: true });
  });

  it('does not start work while a replay from the UI holds the sandbox, and still chats', async () => {
    const { dir, sandbox, sessions, seen, srv, open } = service('在的。');
    const svc = await open();
    svc.store.createConversation({ id: 'qa_1', kind: 'side', title: '登录', qaSessionId: 'qa_1' });
    const session = sessions.get('qa_1')!;
    session.runningProcessId = 'ui-1';
    await svc.runtime.postMessage('qa_1', '在吗').done;
    expect(svc.store.listMessages('qa_1').pop()?.content).toBe('在的。');
    expect(seen[0]).toContain('目标网址：https://shop.test/login');
    const made = svc.scheduler.create({ conversationId: 'qa_1', title: '每日回归', cron: '0 9 * * *', kind: 'replay' }) as Schedule;
    svc.scheduler.runNow(made.id);
    await until(() => svc.store.getSchedule(made.id)?.lastStatus === 'failed', 'the refusal');
    expect(sandbox.cmds).toEqual([]);
    // It says it could not run, not that cases failed.
    expect(svc.store.listTurns('qa_1').pop()?.label).toBe('定时回归没跑成：每日回归');
    await until(() => !svc.runtime.isRunning('qa_1'), 'the turn to end');
    svc.close();
    srv.closeAllConnections();
    srv.close();
    fs.rmSync(dir, { recursive: true });
  });

  it('tells a conversation about work a restart cut off, and stops the orphan', async () => {
    const { dir, sandbox, srv, open } = service('嗯');
    const before = new AgentStore(path.join(dir, 'agent.db'));
    before.createConversation({ id: 'qa_1', kind: 'side', title: '登录', qaSessionId: 'qa_1' });
    const job: Job = {
      id: 'job_1', conversationId: 'qa_1', turnId: 't1', sandboxId: 'sb', kind: 'qa', title: '全站巡检', harness: 'claude', processId: 'p7', state: 'running', background: true,
      headline: '', target: '', createdAt: 'a', updatedAt: 'a',
    };
    before.saveJob(job);
    before.close();
    const svc = await open();
    svc.start();
    expect(svc.store.listMessages('qa_1')).toMatchObject([{ kind: 'notice', content: expect.stringContaining('全站巡检') }]);
    expect(sandbox.killed).toEqual(['p7']);
    svc.close();
    srv.closeAllConnections();
    srv.close();
    fs.rmSync(dir, { recursive: true });
  });
});
