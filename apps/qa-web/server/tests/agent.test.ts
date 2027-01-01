import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeCommand, extractAgentSays, parseHarnessJsonLine, shellWords } from '../src/core/harness.js';
import { EventHub } from '../src/agent/events.js';
import { createAgentRoutes } from '../src/agent/http.js';
import { loadPersona } from '../src/agent/index.js';
import { loadModelConfig, parseModelConfig, roleChain, type ModelConfig } from '../src/agent/model/config.js';
import { OpenAICompatModel } from '../src/agent/model/openaiCompat.js';
import { ModelRouter } from '../src/agent/model/router.js';
import { ModelError, type ChatModel, type ModelDelta, type ModelRequest } from '../src/agent/model/types.js';
import { AgentRuntime, formatDuration } from '../src/agent/runtime.js';
import { StatusGate } from '../src/agent/status.js';
import { AgentStore } from '../src/agent/store.js';
import { builtinTools } from '../src/agent/tools/builtin.js';
import { ToolRegistry } from '../src/agent/tools/registry.js';
import type { AgentEvent, TurnStatus } from '../src/agent/types.js';

// ---------- harness: agent-say and step titles ----------

describe('agent-say parsing', () => {
  it('splits shell words with quotes and operators', () => {
    expect(shellWords(`agent-say "打开 \\"登录\\" 页" && qa-browser goto 'https://a.test/x'`)).toEqual([
      'agent-say',
      '打开 "登录" 页',
      '&&',
      'qa-browser',
      'goto',
      'https://a.test/x',
    ]);
  });

  it('finds says, need-human requests and the rest of the command', () => {
    expect(extractAgentSays(`agent-say '先打开登录页'`)).toEqual({ says: [{ text: '先打开登录页', needHuman: false }], rest: '' });
    const mixed = extractAgentSays(`agent-say "试空密码" && qa-browser click --ref e3`);
    expect(mixed.says).toEqual([{ text: '试空密码', needHuman: false }]);
    expect(mixed.rest).toBe('qa-browser click --ref e3');
    // Codex wraps commands in bash -lc.
    expect(extractAgentSays(`bash -lc 'agent-say --need-human "请在右侧浏览器完成短信验证"'`).says).toEqual([
      { text: '请在右侧浏览器完成短信验证', needHuman: true },
    ]);
    expect(extractAgentSays('qa-browser snapshot').says).toEqual([]);
  });

  it('titles the new qa-browser commands for the user', () => {
    expect(describeCommand('qa-browser agent act --ref bill-types --action setValue')).toEqual({
      title: '操作页面组件',
      icon: 'browser',
      target: 'bill-types',
    });
    expect(describeCommand('qa-browser goto "https://shop.test/login?x=1"')).toMatchObject({ title: '打开测试页面', target: 'shop.test/login' });
    expect(describeCommand('qa-browser record start login-flow').title).toBe('开始录制用例');
    expect(describeCommand('qa-browser env --clock 2026-01-01T09:00:00Z').title).toBe('设置测试环境');
    expect(describeCommand(`bash -lc 'cd /workspace && qa-browser replay --repeat 3'`).title).toBe('回放录制的用例');
    expect(describeCommand('npm test').icon).toBe('terminal');
  });

  it('turns a Claude Code agent-say call into a say, not a step', () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Bash', input: { command: 'agent-say "登录页打开了，先试空密码"' } },
          { type: 'tool_use', name: 'Bash', input: { command: 'qa-browser click --ref e7' } },
        ],
      },
    });
    const parsed = parseHarnessJsonLine('claude', line);
    expect(parsed.says).toEqual([{ text: '登录页打开了，先试空密码', needHuman: false }]);
    expect(parsed.steps).toHaveLength(1);
    expect(parsed.steps[0]).toMatchObject({ title: '点击页面元素', icon: 'browser', target: 'e7' });
  });

  it('reads agent-say --need-human from Codex as a takeover request', () => {
    const line = JSON.stringify({
      type: 'item.started',
      item: { type: 'command_execution', command: `bash -lc "agent-say --need-human '请在右侧浏览器登录'"` },
    });
    const parsed = parseHarnessJsonLine('codex', line);
    expect(parsed.needHumanReason).toBe('请在右侧浏览器登录');
    expect(parsed.steps).toHaveLength(0);
  });
});

// ---------- model config ----------

describe('model config', () => {
  it('defaults to Magpie on the host with the fast model', () => {
    const cfg = loadModelConfig({ MAGPIE_API_KEY: 'k' });
    expect(cfg.providers[0]).toMatchObject({ baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'k' });
    expect(cfg.roles.fast?.model).toBe('deepseek/deepseek-flash');
    expect(roleChain(cfg, 'strong')).toEqual([{ provider: 'default', model: 'deepseek/deepseek-flash' }]);
  });

  it('parses providers and roles from the YAML shape', () => {
    const cfg = parseModelConfig(
      {
        providers: [
          { id: 'magpie', base_url: 'http://gw:3425/v1/', api_key_env: 'MAGPIE_API_KEY' },
          { id: 'local', base_url: 'http://127.0.0.1:8000', include_usage: false },
        ],
        roles: {
          fast: { provider: 'magpie', model: 'fast-m' },
          strong: { provider: 'magpie', model: 'strong-m' },
          fallback: [{ provider: 'local', model: 'qwen' }],
        },
      },
      { MAGPIE_API_KEY: 'secret' },
    );
    expect(cfg.providers.map((p) => p.baseUrl)).toEqual(['http://gw:3425/v1', 'http://127.0.0.1:8000/v1']);
    expect(cfg.providers[0].apiKey).toBe('secret');
    expect(cfg.providers[1].includeUsage).toBe(false);
    expect(roleChain(cfg, 'strong').map((t) => t.model)).toEqual(['strong-m', 'qwen']);
    expect(() => parseModelConfig({ providers: [{ id: 'a', base_url: 'http://x' }], roles: { fast: { provider: 'b', model: 'm' } } })).toThrow(/unknown provider/);
  });
});

// ---------- OpenAI-compatible streaming ----------

function sse(chunks: unknown[]): string {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}

async function withServer(handler: http.RequestListener, fn: (base: string) => Promise<void>): Promise<void> {
  const srv = http.createServer(handler);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
}

describe('OpenAI-compatible model', () => {
  it('streams text and assembles tool calls split across chunks', async () => {
    let body: Record<string, unknown> = {};
    let auth = '';
    await withServer(
      async (req, res) => {
        auth = String(req.headers.authorization);
        let raw = '';
        for await (const c of req) raw += c;
        body = JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          sse([
            { choices: [{ delta: { role: 'assistant', content: '' } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'report_read', arguments: '' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"intent":"看' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '报告"}' } }] } }] },
            { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
            { choices: [], usage: { prompt_tokens: 120, completion_tokens: 9 } },
          ]),
        );
      },
      async (base) => {
        const cfg: ModelConfig = {
          providers: [{ id: 'gw', baseUrl: base, apiKey: 'sk-test', headers: {}, includeUsage: true }],
          roles: { fast: { provider: 'gw', model: 'm1' }, strong: null, fallback: [] },
          firstTokenTimeoutMs: 2000,
          requestTimeoutMs: 5000,
        };
        const res = await new ModelRouter(cfg).call('fast', {
          messages: [{ role: 'user', content: 'hi' }],
          tools: [{ type: 'function', function: { name: 'report_read', description: 'd', parameters: { type: 'object', properties: {} } } }],
        });
        expect(auth).toBe('Bearer sk-test');
        expect(body).toMatchObject({ model: 'm1', stream: true, tool_choice: 'auto', stream_options: { include_usage: true } });
        expect(res.toolCalls).toEqual([{ id: 'c1', type: 'function', function: { name: 'report_read', arguments: '{"intent":"看报告"}' } }]);
        expect(res.finishReason).toBe('tool_calls');
        expect(res.usage).toEqual({ input: 120, output: 9 });
      },
    );
  });

  it('accepts a server that answers without streaming', async () => {
    await withServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }] }));
      },
      async (base) => {
        const model = new OpenAICompatModel({ id: 'gw', baseUrl: base, apiKey: '', headers: {}, includeUsage: false }, 'm');
        const out: ModelDelta[] = [];
        for await (const d of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) out.push(d);
        expect(out).toEqual([{ type: 'text', text: '你好' }, { type: 'done', finishReason: 'stop', usage: undefined }]);
      },
    );
  });
});

// ---------- router fallback ----------

class ScriptedModel implements ChatModel {
  calls: ModelRequest[] = [];
  constructor(
    readonly provider: string,
    readonly model: string,
    private readonly script: (req: ModelRequest, n: number) => AsyncIterable<ModelDelta>,
  ) {}
  stream(req: ModelRequest): AsyncIterable<ModelDelta> {
    this.calls.push(req);
    return this.script(req, this.calls.length);
  }
}

function cfgOf(fast: string, fallback: string[] = [], strong?: string): ModelConfig {
  return {
    providers: [{ id: 'p', baseUrl: 'http://unused/v1', apiKey: '', headers: {}, includeUsage: true }],
    roles: {
      fast: { provider: 'p', model: fast },
      strong: strong ? { provider: 'p', model: strong } : null,
      fallback: fallback.map((model) => ({ provider: 'p', model })),
    },
    firstTokenTimeoutMs: 50,
    requestTimeoutMs: 2000,
  };
}

async function* say(text: string): AsyncIterable<ModelDelta> {
  yield { type: 'text', text };
  yield { type: 'done', finishReason: 'stop' };
}

describe('model router', () => {
  it('moves to the fallback on a server error or a slow first token', async () => {
    const models: Record<string, ScriptedModel> = {
      down: new ScriptedModel('p', 'down', async function* () {
        throw new ModelError('503', 503, true);
      }),
      slow: new ScriptedModel('p', 'slow', async function* (req) {
        await new Promise((r, rej) => {
          const t = setTimeout(r, 1000);
          req.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            rej(new Error('aborted'));
          });
        });
        yield* say('late');
      }),
      ok: new ScriptedModel('p', 'ok', () => say('在的')),
    };
    const router = new ModelRouter(cfgOf('down', ['slow', 'ok']), (t) => models[t.model]);
    const res = await router.call('fast', { messages: [] });
    expect(res.text).toBe('在的');
    expect(res.model).toBe('ok');
    expect(res.failed.map((f) => f.model)).toEqual(['down', 'slow']);
    expect(res.failed[1].error).toMatch(/首个 token 超时/);
  });

  it('does not switch models once text reached the user', async () => {
    const models: Record<string, ScriptedModel> = {
      a: new ScriptedModel('p', 'a', async function* () {
        yield { type: 'text', text: '半句' };
        throw new Error('connection reset');
      }),
      b: new ScriptedModel('p', 'b', () => say('不该出现')),
    };
    const router = new ModelRouter(cfgOf('a', ['b']), (t) => models[t.model]);
    await expect(router.call('fast', { messages: [] }, () => undefined)).rejects.toThrow(/中断/);
    expect(models.b.calls).toHaveLength(0);
  });
});

// ---------- status gate ----------

describe('status gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds a headline 1.2 s, keeps the last of a burst, and hides tools under 300 ms', () => {
    const seen: TurnStatus[] = [];
    const gate = new StatusGate('t1', new Date().toISOString(), (s) => seen.push(s), { now: () => Date.now() });
    gate.setPhase('thinking', '正在理解你的问题');
    gate.setHeadline('打开登录页');
    gate.setHeadline('试空密码');
    expect(seen.map((s) => s.headline)).toEqual(['正在理解你的问题']);
    vi.advanceTimersByTime(1200);
    expect(seen.map((s) => s.headline)).toEqual(['正在理解你的问题', '试空密码']);

    gate.toolStart('a', { name: 'browser', label: '浏览器', icon: 'browser', target: '读取页面元素结构' });
    vi.advanceTimersByTime(100);
    gate.toolEnd('a');
    vi.advanceTimersByTime(500);
    expect(seen.every((s) => s.tool === null)).toBe(true);

    gate.toolStart('b', { name: 'browser', label: '浏览器', icon: 'browser', target: '点击页面元素' });
    vi.advanceTimersByTime(300);
    expect(seen[seen.length - 1].tool?.target).toBe('点击页面元素');

    gate.wait('请在右侧浏览器登录');
    expect(seen[seen.length - 1]).toMatchObject({ phase: 'waiting', headline: '请在右侧浏览器登录', waiting: { reason: '请在右侧浏览器登录' } });
    const final = gate.close('done', '完成');
    expect(final.tool).toBeNull();
    gate.setHeadline('不再更新');
    vi.advanceTimersByTime(2000);
    expect(seen[seen.length - 1].headline).toBe('完成');
  });
});

// ---------- event hub ----------

describe('event hub', () => {
  it('replays missed events and asks for a resync when they are gone', () => {
    const hub = new EventHub(3, 'e1');
    const got: AgentEvent[] = [];
    hub.emit('c', { type: 'resync' });
    hub.emit('c', { type: 'reply.delta', turnId: 't', text: 'a' });
    const sub = hub.subscribe('c', 'e1-1', (e) => got.push(e));
    expect(sub.resync).toBe(false);
    expect(sub.missed.map((e) => e.id)).toEqual(['e1-2']);
    hub.emit('c', { type: 'reply.delta', turnId: 't', text: 'b' });
    expect(got.map((e) => e.id)).toEqual(['e1-3']);
    sub.unsubscribe();
    for (let i = 0; i < 5; i++) hub.emit('c', { type: 'reply.delta', turnId: 't', text: 'x' });
    expect(hub.subscribe('c', 'e1-3', () => undefined).resync).toBe(true); // fell out of the buffer
    expect(hub.subscribe('c', 'old-1', () => undefined).resync).toBe(true); // before a restart
    expect(hub.currentId('c')).toBe('e1-8');
  });
});

// ---------- runtime with a scripted model and a fake sandbox ----------

class FakeSandbox {
  cmds: string[] = [];
  files: Record<string, string> = {};
  killed: string[] = [];
  lines: string[] = [];
  hold = false;
  release: (() => void) | null = null;
  async startProcess(_sb: string, cmd: string) {
    this.cmds.push(cmd);
    return { id: `p${this.cmds.length}`, pid: 1, status: 'running' };
  }
  async followProcessLogs(_sb: string, _p: string, on: (ev: { type: 'stdout'; data: string }) => void, signal?: AbortSignal) {
    for (const l of this.lines) {
      on({ type: 'stdout', data: `${l}\n` });
      await new Promise((r) => setTimeout(r, 5));
    }
    if (this.hold) {
      await new Promise<void>((resolve, reject) => {
        this.release = resolve;
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    return 0;
  }
  async killProcess(_sb: string, p: string) {
    this.killed.push(p);
  }
  async deleteFile(_sb: string, p: string) {
    delete this.files[p];
  }
  async readFileBytes(_sb: string, p: string) {
    const v = this.files[p];
    return v === undefined ? null : { bytes: Buffer.from(v), contentType: 'application/json' };
  }
  async listFiles() {
    return [];
  }
}

function claudeLine(content: unknown[]): string {
  return JSON.stringify({ type: 'assistant', session_id: 'cc-1', message: { content } });
}

function bash(command: string) {
  return { type: 'tool_use', name: 'Bash', input: { command } };
}

async function* toolCall(name: string, args: Record<string, unknown>): AsyncIterable<ModelDelta> {
  const json = JSON.stringify(args);
  yield { type: 'tool_call', index: 0, id: 'call_1', name, argsDelta: json.slice(0, 5) };
  yield { type: 'tool_call', index: 0, argsDelta: json.slice(5) };
  yield { type: 'done', finishReason: 'tool_calls', usage: { input: 100, output: 20 } };
}

function setup(script: (req: ModelRequest, n: number) => AsyncIterable<ModelDelta>) {
  const store = new AgentStore(':memory:');
  const hub = new EventHub(2000, 'e');
  const sandbox = new FakeSandbox();
  const running: (string | null)[] = [];
  const model = new ScriptedModel('magpie', 'fast-m', script);
  const router = new ModelRouter(cfgOf('fast-m'), () => model);
  const tools = new ToolRegistry().register(
    ...builtinTools({
      store,
      sandbox,
      sandboxes: { resolve: async () => ({ sandboxId: 'sb', targetUrl: 'https://shop.test', setRunning: (p) => running.push(p) }) },
    }),
  );
  const runtime = new AgentRuntime({
    store,
    hub,
    models: router,
    tools,
    persona: loadPersona(),
    statusOptions: { minHeadlineMs: 0, toolDelayMs: 0 },
  });
  store.createConversation({ id: 'qa_1', kind: 'side', title: 't', qaSessionId: 'qa_1' });
  const events: AgentEvent[] = [];
  hub.subscribe('qa_1', null, (e) => events.push(e));
  return { store, hub, sandbox, running, model, runtime, events };
}

describe('agent runtime', () => {
  it('answers small talk directly: one status card, then the reply', async () => {
    const { runtime, events, store, model } = setup(() => say('在的，有什么要测的？'));
    const { done } = runtime.postMessage('qa_1', '在吗');
    await done;
    expect(events.map((e) => e.type)).toEqual(['turn.start', 'status', 'reply.delta', 'step', 'status', 'turn.end']);
    const first = events[1] as Extract<AgentEvent, { type: 'status' }>;
    expect(first).toMatchObject({ phase: 'thinking', headline: '正在理解你的问题' });
    const last = events[4] as Extract<AgentEvent, { type: 'status' }>;
    expect(last.phase).toBe('done');
    expect(last.headline).toMatch(/^完成 · 用时/);
    expect(store.listMessages('qa_1').map((m) => [m.role, m.content])).toEqual([
      ['user', '在吗'],
      ['assistant', '在的，有什么要测的？'],
    ]);
    const sys = model.calls[0].messages[0];
    expect(sys.role).toBe('system');
    expect(String(sys.content)).toContain('资深同事');
    expect(model.calls[0].tools?.[0].function.parameters).toMatchObject({ required: expect.arrayContaining(['intent']) });
  });

  it('hands browser work to the sub-agent and narrates it on the same card', async () => {
    const { runtime, events, sandbox, running, store } = setup((_req, n) =>
      n === 1
        ? toolCall('run_in_sandbox', { intent: '去登录页试空密码', kind: 'qa', task: '测试登录页空密码提交' })
        : say('空密码也能提交，后端回了 500，这个算 bug，我截了图。要不要录成回放用例？'),
    );
    sandbox.files['report.json'] = 'stale';
    sandbox.lines = [
      claudeLine([bash('agent-say "登录页打开了，先试空密码"'), bash('qa-browser goto https://shop.test/login')]),
      claudeLine([bash('qa-browser click --ref e3')]),
      JSON.stringify({ type: 'result', session_id: 'cc-1', result: '空密码提交返回 500' }),
    ];
    const origRead = sandbox.readFileBytes.bind(sandbox);
    sandbox.readFileBytes = async (sb: string, p: string) => {
      if (p === 'report.json' && !sandbox.files[p]) {
        sandbox.files[p] = JSON.stringify({ title: '登录', status: 'failed', summary: '空密码 500', cases: [{ name: '空密码', status: 'failed', detail: '500' }], findings: [{ severity: 'high', title: '空密码返回 500', detail: '' }] });
      }
      return origRead(sb, p);
    };
    const { done } = runtime.postMessage('qa_1', '帮我测一下登录页', { harness: 'claude', model: 'sub-m' });
    await done;

    expect(sandbox.cmds[0]).toContain('claude -p');
    expect(sandbox.cmds[0]).toContain("--model 'sub-m'");
    expect(sandbox.cmds[0]).toContain('agent-say');
    expect(running).toEqual(['p1', null]);

    const statuses = events.filter((e): e is Extract<AgentEvent, { type: 'status' }> => e.type === 'status');
    const headlines = statuses.map((s) => s.headline);
    expect(headlines).toContain('去登录页试空密码');
    expect(headlines).toContain('登录页打开了，先试空密码');
    expect(statuses.some((s) => s.phase === 'subagent' && s.tool?.label === '浏览器')).toBe(true);
    expect(statuses[statuses.length - 1].step).toBe(3); // the agent's call + two sub-agent steps

    const turnId = events[0].type === 'turn.start' ? events[0].turnId : '';
    const steps = store.listSteps(turnId);
    const tool = steps.find((s) => s.kind === 'tool');
    expect(tool).toMatchObject({ tool: 'run_in_sandbox', label: '去登录页试空密码', ok: true });
    expect(steps.filter((s) => s.parentId === tool?.id).map((s) => [s.kind, s.label])).toEqual([
      ['say', '登录页打开了，先试空密码'],
      ['subagent', '打开测试页面'],
      ['subagent', '点击页面元素'],
    ]);
    // The sub-agent session is kept so the next task resumes it.
    expect(store.getConversation('qa_1')?.harnessSessions.claude).toBe('cc-1');
    const end = events[events.length - 1];
    expect(end).toMatchObject({ type: 'turn.end', status: 'done', stats: { toolCalls: 1, steps: 3 } });
    expect(store.listMessages('qa_1').pop()?.content).toMatch(/^空密码也能提交/);
  });

  it('ends in "waiting" when the sub-agent needs a person, and replies without tools', async () => {
    const { runtime, events, sandbox, model } = setup((_req, n) =>
      n === 1 ? toolCall('run_in_sandbox', { intent: '登录后测订单页', kind: 'qa', task: 't' }) : say('要登录一下，请在右侧浏览器完成短信验证，好了点“我已完成”。'),
    );
    sandbox.lines = [claudeLine([bash(`agent-say --need-human '请在右侧浏览器完成短信验证'`)])];
    await runtime.postMessage('qa_1', '测订单页').done;
    expect(model.calls[1].tools).toBeUndefined();
    // The instruction rides on the tool result: no system message after the first.
    expect(model.calls[1].messages.filter((m) => m.role === 'system')).toHaveLength(1);
    const lastMsg = model.calls[1].messages[model.calls[1].messages.length - 1];
    expect(lastMsg.role).toBe('tool');
    expect('content' in lastMsg ? lastMsg.content : '').toContain('[提示] 子 Agent 停下来等用户处理');
    const end = events[events.length - 1];
    expect(end).toMatchObject({ type: 'turn.end', status: 'needs_human' });
    const lastStatus = events.filter((e) => e.type === 'status').pop() as Extract<AgentEvent, { type: 'status' }>;
    expect(lastStatus).toMatchObject({ phase: 'waiting', waiting: { kind: 'takeover', reason: '请在右侧浏览器完成短信验证' } });
  });

  it('refuses a second message while a turn runs, and stop kills the sub-agent', async () => {
    const { runtime, events, sandbox } = setup(() => toolCall('run_in_sandbox', { intent: '跑一遍冒烟', kind: 'qa', task: 't' }));
    sandbox.hold = true;
    const { turnId, done } = runtime.postMessage('qa_1', '跑冒烟');
    for (let i = 0; i < 100 && !sandbox.release; i++) await new Promise((r) => setTimeout(r, 5));
    expect(() => runtime.postMessage('qa_1', '再来')).toThrow(/还在进行中/);
    expect(runtime.stop(turnId)).toBe(true);
    await done;
    expect(sandbox.killed).toEqual(['p1']);
    expect(events[events.length - 1]).toMatchObject({ type: 'turn.end', status: 'stopped' });
  });

  it('feeds a bad tool call back to the model instead of failing the turn', async () => {
    const { runtime, events, model } = setup((_req, n) =>
      n === 1 ? toolCall('run_in_sandbox', { intent: '测一下', kind: 'qa' }) : say('我需要知道要测哪个页面。'),
    );
    await runtime.postMessage('qa_1', '测').done;
    const toolMsg = model.calls[1].messages.find((m) => m.role === 'tool');
    expect(toolMsg && 'content' in toolMsg ? toolMsg.content : '').toContain('缺少参数 task');
    expect(events[events.length - 1]).toMatchObject({ type: 'turn.end', status: 'done' });
  });

  it('turns a model outage into a short error reply', async () => {
    const { runtime, events, store } = setup(async function* () {
      throw new ModelError('模型 fast-m 返回 503：overloaded', 503, true);
    });
    await runtime.postMessage('qa_1', '在吗').done;
    expect(events[events.length - 1]).toMatchObject({ type: 'turn.end', status: 'error' });
    expect(store.listMessages('qa_1').pop()?.content).toMatch(/这一轮没做完/);
  });

  it('formats durations for the summary line', () => {
    expect(formatDuration(8_400)).toBe('8 秒');
    expect(formatDuration(80_000)).toBe('1 分 20 秒');
    expect(formatDuration(120_000)).toBe('2 分钟');
  });
});

// ---------- HTTP and SSE ----------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

describe('agent routes', () => {
  let srv: http.Server | null = null;
  afterEach(() => {
    srv?.closeAllConnections();
    srv?.close();
    srv = null;
  });

  it('creates the conversation of a QA session, runs a turn and resumes the event stream', async () => {
    const { runtime, store, hub } = setup(() => say('好的，马上看。'));
    store.deleteConversation('qa_1');
    const routes = createAgentRoutes({
      runtime,
      store,
      hub,
      models: { roles: () => [], listModels: async () => [], probe: async () => [] },
      qaSession: (id) => (id === 'qa_9' ? ({ id: 'qa_9', title: '登录测试' } as never) : undefined),
    });
    srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (!(await routes(req, res, url))) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => srv!.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    const first: Json = await (await fetch(`${base}/api/conversations/qa_9`)).json();
    expect(first.conversation).toMatchObject({ id: 'qa_9', kind: 'side', qaSessionId: 'qa_9', title: '登录测试' });
    expect((await fetch(`${base}/api/conversations/nope`)).status).toBe(404);

    const post = await fetch(`${base}/api/conversations/qa_9/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '看看首页' }),
    });
    expect(post.status).toBe(202);
    const { turnId } = (await post.json()) as Json;
    for (let i = 0; i < 100 && runtime.isRunning('qa_9'); i++) await new Promise((r) => setTimeout(r, 5));

    // Resume from after turn.start: the rest of the turn is replayed.
    const ctrl = new AbortController();
    const resp = await fetch(`${base}/api/conversations/qa_9/events?after=${encodeURIComponent(first.lastEventId.replace(/-\d+$/, '-1'))}`, {
      signal: ctrl.signal,
    });
    const reader = resp.body!.getReader();
    let text = '';
    while (!text.includes('turn.end')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    ctrl.abort();
    expect(text).toContain('retry: 2000');
    expect(text).not.toContain('"turn.start"');
    expect(text).toContain('"reply.delta"');
    expect(text).toMatch(/id: e-\d+\ndata: .*"turn.end"/);

    const steps: Json = await (await fetch(`${base}/api/turns/${turnId}/steps`)).json();
    expect(steps.steps[0]).toMatchObject({ kind: 'model' });
    const detail: Json = await (await fetch(`${base}/api/conversations/qa_9`)).json();
    expect(detail.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant']);
    expect(detail.turns[0]).toMatchObject({ id: turnId, status: 'done' });
    expect(detail.turns[0].final.phase).toBe('done');
  });
});
