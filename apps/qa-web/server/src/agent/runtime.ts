// The main agent's loop. One turn runs from a user message to the reply:
// call the model with the tools, run the tool calls it asks for, feed the
// results back, repeat, and stream the final text. Throughout, one status
// card per turn says what is happening (see status.ts).
import crypto from 'node:crypto';
import { EventHub } from './events.js';
import type { ModelCallResult } from './model/router.js';
import type { LlmMessage, LlmToolCall, ModelRequest, ModelRole } from './model/types.js';
import { StatusGate, type StatusGateOptions } from './status.js';
import { AgentStore, EMPTY_STATS } from './store.js';
import { validateArgs, type ToolContext, type ToolRegistry } from './tools/registry.js';
import type { AgentStep, Conversation, StepKind, TurnState, TurnStats, TurnStatus } from './types.js';

export interface ModelCaller {
  call(role: ModelRole, req: ModelRequest, onText?: (text: string) => void): Promise<ModelCallResult>;
}

export interface TurnPrefs {
  /** Sub-agent harness and model chosen in the advanced settings. */
  harness?: string;
  model?: string;
}

export interface RuntimeDeps {
  store: AgentStore;
  hub: EventHub;
  models: ModelCaller;
  tools: ToolRegistry;
  persona: string;
  /** Extra lines for the system prompt: the target URL, the sandbox, the time. */
  context?(conv: Conversation): string;
  /** Something else (a legacy chat run, a replay) is using the conversation's sandbox. */
  isBusy?(conv: Conversation): boolean;
  limits?: { maxToolCalls?: number; historyMessages?: number; quietMs?: number };
  statusOptions?: StatusGateOptions;
}

export class BusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BusyError';
  }
}

interface LiveTurn {
  id: string;
  conversationId: string;
  gate: StatusGate;
  controller: AbortController;
  reply: string;
  steps: number;
  useStrong: boolean;
  waiting: string | null;
  lastChildLabel: string | null;
  quietTimer: NodeJS.Timeout | null;
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** A short view of a tool call's arguments for the activity log (without intent). */
function argsDetail(args: Record<string, unknown>): string | null {
  const rest = Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'intent'));
  if (Object.keys(rest).length === 0) return null;
  return truncate(JSON.stringify(rest), 600);
}

/**
 * Gives the model an instruction after tool results. Many chat templates
 * (Llama, Qwen, Mistral) refuse a system message after the first one, so
 * the note rides on the last tool result instead.
 */
function addNote(messages: LlmMessage[], note: string): void {
  const last = messages[messages.length - 1];
  if (last?.role === 'tool') {
    last.content = `${last.content}\n\n[提示] ${note}`;
  } else {
    messages.push({ role: 'user', content: `[提示] ${note}` });
  }
}

function friendlyError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return truncate(msg.replace(/\s+/g, ' ').trim(), 200);
}

export class AgentRuntime {
  private readonly live = new Map<string, LiveTurn>();
  private readonly byConversation = new Map<string, string>();
  private readonly maxToolCalls: number;
  private readonly historyMessages: number;
  private readonly quietMs: number;

  constructor(private readonly deps: RuntimeDeps) {
    this.maxToolCalls = deps.limits?.maxToolCalls ?? 25;
    this.historyMessages = deps.limits?.historyMessages ?? 30;
    this.quietMs = deps.limits?.quietMs ?? 20_000;
  }

  /** The conversation's running turn, for a page that loads mid-turn. */
  runningTurn(conversationId: string): { turnId: string; status: TurnStatus; reply: string } | null {
    const turnId = this.byConversation.get(conversationId);
    const lt = turnId ? this.live.get(turnId) : undefined;
    return lt ? { turnId: lt.id, status: lt.gate.snapshot, reply: lt.reply } : null;
  }

  isRunning(conversationId: string): boolean {
    return this.byConversation.has(conversationId);
  }

  /** Stops a running turn (and its sub-agent). False when it is not running. */
  stop(turnId: string): boolean {
    const lt = this.live.get(turnId);
    if (!lt) return false;
    lt.controller.abort();
    return true;
  }

  /**
   * Starts a turn for a user message and returns at once; the turn runs in
   * the background and reports through the event hub. `done` settles when it ends.
   */
  postMessage(
    conversationId: string,
    content: string,
    prefs: TurnPrefs = {},
  ): { turnId: string; userMessageId: string; done: Promise<void> } {
    const { store, hub } = this.deps;
    const conv = store.getConversation(conversationId);
    if (!conv) throw new Error(`conversation not found: ${conversationId}`);
    if (this.byConversation.has(conversationId)) throw new BusyError('上一轮还在进行中，等它结束或先停止');
    if (this.deps.isBusy?.(conv)) throw new BusyError('这个会话的沙箱里还有任务在跑');

    const startedAt = new Date().toISOString();
    const turnId = newId('turn');
    const userMessageId = newId('msg');
    store.createTurn({ id: turnId, conversationId, startedAt });
    store.addMessage({ id: userMessageId, conversationId, turnId, role: 'user', content, createdAt: startedAt });
    hub.emit(conversationId, { type: 'turn.start', turnId, userMessageId, startedAt });

    const gate = new StatusGate(turnId, startedAt, (status) => hub.emit(conversationId, { type: 'status', ...status }), this.deps.statusOptions);
    const lt: LiveTurn = {
      id: turnId,
      conversationId,
      gate,
      controller: new AbortController(),
      reply: '',
      steps: 0,
      useStrong: false,
      waiting: null,
      lastChildLabel: null,
      quietTimer: null,
    };
    this.live.set(turnId, lt);
    this.byConversation.set(conversationId, turnId);
    gate.setPhase('thinking', '正在理解你的问题');
    lt.quietTimer = setInterval(() => this.checkQuiet(lt), Math.min(5000, this.quietMs));

    const done = this.runTurn(lt, conv, prefs).finally(() => {
      if (lt.quietTimer) clearInterval(lt.quietTimer);
      this.live.delete(turnId);
      if (this.byConversation.get(conversationId) === turnId) this.byConversation.delete(conversationId);
    });
    return { turnId, userMessageId, done };
  }

  /** A sub-agent that has said nothing for a while: show its latest real step instead. */
  private checkQuiet(lt: LiveTurn): void {
    const snap = lt.gate.snapshot;
    if (snap.phase !== 'subagent' || !lt.lastChildLabel) return;
    if (Date.now() - lt.gate.headlineChangedAt < this.quietMs) return;
    if (snap.headline !== lt.lastChildLabel) lt.gate.setHeadline(lt.lastChildLabel);
  }

  private systemPrompt(conv: Conversation): string {
    const lines = [this.deps.persona.trim()];
    const extra = this.deps.context?.(conv)?.trim();
    if (conv.summary) lines.push(`# 之前的对话摘要\n\n${conv.summary}`);
    if (extra) lines.push(`# 当前情况\n\n${extra}`);
    return lines.join('\n\n');
  }

  private history(conv: Conversation): LlmMessage[] {
    return this.deps.store
      .listMessages(conv.id, this.historyMessages)
      .filter((m) => m.content.trim())
      .map((m) => ({ role: m.role, content: m.content }));
  }

  private addStep(lt: LiveTurn, s: { kind: StepKind; label: string; tool?: string; detail?: string | null; parentId?: string | null; ok?: boolean | null; ended?: boolean; model?: string; tokens?: number }): AgentStep {
    const now = new Date().toISOString();
    const step: AgentStep = {
      id: newId('step'),
      turnId: lt.id,
      parentId: s.parentId ?? null,
      kind: s.kind,
      tool: s.tool ?? null,
      label: truncate(s.label, 200),
      detail: s.detail ?? null,
      ok: s.ok ?? null,
      startedAt: now,
      endedAt: s.ended ? now : null,
      model: s.model ?? null,
      tokens: s.tokens ?? null,
    };
    this.deps.store.upsertStep(step);
    this.deps.hub.emit(lt.conversationId, { type: 'step', step });
    return step;
  }

  private finishStep(lt: LiveTurn, step: AgentStep, ok: boolean, detail?: string): void {
    step.ok = ok;
    step.endedAt = new Date().toISOString();
    if (detail) step.detail = step.detail ? `${step.detail}\n${truncate(detail, 600)}` : truncate(detail, 600);
    this.deps.store.upsertStep(step);
    this.deps.hub.emit(lt.conversationId, { type: 'step', step: { ...step } });
  }

  private async runTurn(lt: LiveTurn, conv: Conversation, prefs: TurnPrefs): Promise<void> {
    const { store, hub, models, tools } = this.deps;
    const started = Date.now();
    const signal = lt.controller.signal;
    const stats: TurnStats = { ...EMPTY_STATS, tokens: { input: 0, output: 0 }, models: [] };
    const messages: LlmMessage[] = [{ role: 'system', content: this.systemPrompt(conv) }, ...this.history(conv)];
    let consecutiveFailures = 0;
    let state: TurnState = 'done';
    let final: TurnStatus;
    let reply = '';

    const emitReply = (text: string): void => {
      lt.reply += text;
      hub.emit(conv.id, { type: 'reply.delta', turnId: lt.id, text });
    };

    try {
      for (;;) {
        const allowTools = stats.toolCalls < this.maxToolCalls && !lt.waiting;
        if (lt.waiting) {
          addNote(messages, `子 Agent 停下来等用户处理：${lt.waiting}。不要再调用工具，用一两句话告诉用户要在右侧浏览器里做什么，做完点“我已完成”。`);
        } else if (!allowTools) {
          addNote(messages, '本轮工具调用次数已到上限。不要再调用工具，直接用一两句话告诉用户做到哪一步了、还差什么。');
        }
        lt.reply = '';
        let streamed = false;
        const res = await models.call(
          lt.useStrong ? 'strong' : 'fast',
          { messages, tools: allowTools ? tools.specs() : undefined, signal },
          (t) => {
            streamed = true;
            emitReply(t);
          },
        );
        this.recordModelCall(lt, res, stats);
        if (res.toolCalls.length === 0 || !allowTools) {
          reply = res.text.trim();
          if (!streamed && reply) emitReply(reply);
          break;
        }
        if (streamed) {
          lt.reply = '';
          hub.emit(conv.id, { type: 'reply.reset', turnId: lt.id });
        }
        messages.push({ role: 'assistant', content: res.text || null, tool_calls: res.toolCalls });
        for (const call of res.toolCalls) {
          if (signal.aborted) throw new DOMException('stopped', 'AbortError');
          stats.toolCalls += 1;
          const out = await this.execTool(lt, conv, call, prefs);
          messages.push({ role: 'tool', tool_call_id: call.id, content: out.content });
          consecutiveFailures = out.ok ? 0 : consecutiveFailures + 1;
          // Three failures in a row: the rest of the turn goes to the strong model.
          if (consecutiveFailures >= 3) lt.useStrong = true;
        }
        if (lt.waiting) {
          lt.gate.wait(lt.waiting);
        } else {
          lt.gate.setPhase('thinking');
          lt.gate.setHeadline('正在整理结果');
        }
      }
      if (reply) {
        store.addMessage({ id: newId('msg'), conversationId: conv.id, turnId: lt.id, role: 'assistant', content: reply, createdAt: new Date().toISOString() });
      }
      stats.elapsedMs = Date.now() - started;
      if (lt.waiting) {
        state = 'needs_human';
        final = lt.gate.close('waiting', lt.waiting);
      } else {
        final = lt.gate.close(
          'done',
          stats.toolCalls
            ? `完成 · 用时 ${formatDuration(stats.elapsedMs)} · ${stats.toolCalls} 次工具调用`
            : `完成 · 用时 ${formatDuration(stats.elapsedMs)}`,
        );
      }
    } catch (err) {
      stats.elapsedMs = Date.now() - started;
      if (signal.aborted) {
        state = 'stopped';
        final = lt.gate.close('stopped', '已停止');
        if (lt.reply.trim()) {
          store.addMessage({ id: newId('msg'), conversationId: conv.id, turnId: lt.id, role: 'assistant', content: lt.reply.trim(), createdAt: new Date().toISOString() });
        }
      } else {
        state = 'error';
        const why = friendlyError(err);
        final = lt.gate.close('error', `出错了：${truncate(why, 60)}`);
        if (lt.reply) hub.emit(conv.id, { type: 'reply.reset', turnId: lt.id });
        lt.reply = '';
        const text = `这一轮没做完，出了个错：${why}。可以稍后再发一次试试。`;
        emitReply(text);
        store.addMessage({ id: newId('msg'), conversationId: conv.id, turnId: lt.id, role: 'assistant', content: text, createdAt: new Date().toISOString() });
      }
    }
    stats.steps = lt.steps;
    store.endTurn(lt.id, state, stats, final);
    const last = store.listMessages(conv.id, 1)[0];
    hub.emit(conv.id, {
      type: 'turn.end',
      turnId: lt.id,
      status: state,
      stats,
      messageId: last && last.role === 'assistant' && last.turnId === lt.id ? last.id : null,
    });
  }

  private recordModelCall(lt: LiveTurn, res: ModelCallResult, stats: TurnStats): void {
    const name = `${res.provider}/${res.model}`;
    if (!stats.models.includes(name)) stats.models.push(name);
    if (res.usage) {
      stats.tokens.input += res.usage.input;
      stats.tokens.output += res.usage.output;
    }
    const parts = [`${res.latencyMs} ms`];
    if (res.usage) parts.push(`输入 ${res.usage.input} / 输出 ${res.usage.output} tokens`);
    if (res.failed.length) parts.push(`先试了 ${res.failed.map((f) => `${f.model}（${truncate(f.error, 80)}）`).join('、')}`);
    this.addStep(lt, {
      kind: 'model',
      label: `调用模型 ${res.model}`,
      detail: parts.join(' · '),
      ok: true,
      ended: true,
      model: name,
      tokens: res.usage ? res.usage.input + res.usage.output : undefined,
    });
  }

  private async execTool(
    lt: LiveTurn,
    conv: Conversation,
    call: LlmToolCall,
    prefs: TurnPrefs,
  ): Promise<{ content: string; ok: boolean }> {
    const { tools } = this.deps;
    const fail = (error: string): { content: string; ok: boolean } => ({ content: JSON.stringify({ ok: false, error }), ok: false });
    const def = tools.get(call.function.name);
    let args: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(call.function.arguments || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      args = parsed as Record<string, unknown>;
    } catch {
      this.addStep(lt, { kind: 'error', label: `工具参数无法解析：${call.function.name}`, detail: truncate(call.function.arguments, 300), ok: false, ended: true });
      return fail('参数不是合法的 JSON 对象，请修正后重新调用。');
    }
    if (!def) {
      this.addStep(lt, { kind: 'error', label: `没有这个工具：${call.function.name}`, ok: false, ended: true });
      return fail(`没有名为 ${call.function.name} 的工具。可用的工具：${tools.list().map((t) => t.name).join('、')}`);
    }

    const intent = typeof args.intent === 'string' ? truncate(args.intent.trim(), 40) : '';
    const headline = intent || def.template(args);
    const { gate } = lt;
    gate.setPhase('tool');
    gate.setHeadline(headline);
    gate.countStep();
    lt.steps += 1;
    const step = this.addStep(lt, { kind: 'tool', tool: def.name, label: headline, detail: argsDetail(args) });
    gate.toolStart(step.id, tools.chip(def, args));

    const invalid = validateArgs(def.parameters, args);
    if (invalid) {
      gate.toolEnd(step.id);
      this.finishStep(lt, step, false, invalid);
      return fail(`${invalid}，请修正后重新调用。`);
    }

    const childSteps = new Map<string, AgentStep>();
    const ctx: ToolContext = {
      conversation: conv,
      turnId: lt.id,
      stepId: step.id,
      signal: lt.controller.signal,
      prefs,
      say: (text) => {
        gate.setHeadline(text);
        this.addStep(lt, { kind: 'say', label: text, parentId: step.id, ok: true, ended: true });
      },
      needHuman: (reason) => {
        lt.waiting = reason;
        gate.wait(reason);
      },
      subagentStarted: () => gate.setPhase('subagent'),
      childStep: (s) => {
        gate.countStep();
        lt.steps += 1;
        lt.lastChildLabel = s.label;
        const child = this.addStep(lt, { kind: 'subagent', tool: s.chip?.name, label: s.label, detail: s.detail ?? null, parentId: step.id });
        if (s.chip) gate.toolStart(child.id, s.chip);
        childSteps.set(child.id, child);
        return child.id;
      },
      endChildStep: (id, ok, detail) => {
        gate.toolEnd(id);
        const child = childSteps.get(id);
        if (child) this.finishStep(lt, child, ok, detail);
        childSteps.delete(id);
      },
      useStrongModel: () => {
        lt.useStrong = true;
      },
    };

    try {
      const r = await def.run(args, ctx);
      this.finishStep(lt, step, r.ok, r.summary);
      if (r.needHuman && !lt.waiting) {
        lt.waiting = r.needHuman;
        gate.wait(r.needHuman);
      }
      return { content: truncate(JSON.stringify(r.content ?? null), 16_000), ok: r.ok };
    } catch (err) {
      this.finishStep(lt, step, false, friendlyError(err));
      if (lt.controller.signal.aborted) throw err;
      return fail(friendlyError(err));
    } finally {
      gate.toolEnd(step.id);
    }
  }
}
