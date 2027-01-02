// The main agent's loop. One turn runs from a user message to the reply:
// call the model with the tools, run the tool calls it asks for, feed the
// results back, repeat, and stream the final text. Throughout, one status
// card per turn says what is happening (see status.ts).
//
// A message sent while a turn runs is an interjection (see interject.ts). It
// never waits for the turn: questions are answered at once, additions wait in
// the turn's inbox for the next model call, a change of direction stops the
// tool that is running.
import crypto from 'node:crypto';
import type { InputField } from '../core/harness.js';
import { ApprovalCenter } from './approvals.js';
import { EventHub } from './events.js';
import { quickIntent, readInterjection } from './interject.js';
import type { ModelCallResult } from './model/router.js';
import type { LlmMessage, LlmToolCall, ModelRequest, ModelRole } from './model/types.js';
import { ReplyFilter } from './reply.js';
import { StatusGate, type StatusGateOptions } from './status.js';
import { AgentStore, EMPTY_STATS } from './store.js';
import { messageText, summarizeIfLong, type SummaryLimits } from './summary.js';
import { validateArgs, type ToolContext, type ToolRegistry } from './tools/registry.js';
import type {
  AgentMessage,
  AgentStep,
  Attachment,
  Conversation,
  Job,
  MessageKind,
  StepKind,
  Suggestion,
  TurnState,
  TurnStats,
  TurnStatus,
  TurnTrigger,
} from './types.js';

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
  approvals: ApprovalCenter;
  persona: string;
  /** Extra lines for the system prompt: the target URL, the sandbox, memories, the time. */
  context?(conv: Conversation): string;
  /** Sub-agent and model for a turn nobody typed (a schedule, a finished task). */
  defaultPrefs?(conv: Conversation): TurnPrefs;
  /** A next step to offer whatever the model suggested, e.g. schedule what was tested three times. */
  suggest?(conv: Conversation, jobs: Job[]): Suggestion | null;
  limits?: {
    maxToolCalls?: number;
    historyMessages?: number;
    quietMs?: number;
    /** Input plus output tokens one turn may use. */
    turnTokens?: number;
    summary?: SummaryLimits;
  };
  statusOptions?: StatusGateOptions;
}

/** A turn nobody typed: a finished background task, or a schedule that is due. */
export interface TriggeredTurn {
  trigger: Exclude<TurnTrigger, 'user'>;
  /** Shown in the chat in place of a user message. */
  label: string;
  /** What the model is told. Not stored as a message. */
  prompt: string;
  /** The background work stopped for the user to act in the live browser. */
  waiting?: string;
  job?: Job;
}

interface TurnSpec {
  trigger: TurnTrigger;
  label: string | null;
  message: AgentMessage | null;
  /** Given to the model after the history, when the history does not already end with the request. */
  prompt: string | null;
  prefs: TurnPrefs;
  headline: string;
  waiting?: string;
  job?: Job;
  clientId?: string;
}

interface InboxItem {
  message: AgentMessage;
  redirect: boolean;
}

interface LiveTurn {
  id: string;
  conversationId: string;
  request: string;
  gate: StatusGate;
  controller: AbortController;
  reply: string;
  steps: number;
  useStrong: boolean;
  /** Set when a tool ended the work of this turn: what the last words should be about. */
  wrapUp: string | null;
  waiting: string | null;
  lastChildLabel: string | null;
  quietTimer: NodeJS.Timeout | null;
  /** Interjections the model has not seen yet. */
  inbox: InboxItem[];
  /** Interjections are read one at a time, in order. */
  reading: Promise<void>;
  /** The approval the card is asking for. */
  approvalId: string | null;
  /** Stops the tool call that is running, not the turn. */
  stopTool: (() => void) | null;
  toBackground: (() => void) | null;
  wentToBackground: boolean;
  ended: boolean;
}

export interface PostedMessage {
  turnId: string;
  userMessageId: string;
  /** The message joined a running turn instead of starting one. */
  interjected: boolean;
  /** Settles when the turn ends, or when the interjection has been dealt with. */
  done: Promise<void>;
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
  if (last?.role === 'tool' || last?.role === 'user') {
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
  /** Turns that wait for the running one to end. */
  private readonly queued = new Map<string, TriggeredTurn[]>();
  private readonly lastPrefs = new Map<string, TurnPrefs>();
  private readonly summarizing = new Set<string>();
  private readonly maxToolCalls: number;
  private readonly historyMessages: number;
  private readonly quietMs: number;
  private readonly turnTokens: number;

  constructor(private readonly deps: RuntimeDeps) {
    this.maxToolCalls = deps.limits?.maxToolCalls ?? 25;
    this.historyMessages = deps.limits?.historyMessages ?? 60;
    this.quietMs = deps.limits?.quietMs ?? 20_000;
    this.turnTokens = deps.limits?.turnTokens ?? 400_000;
  }

  /** The conversation's running turn, for a page that loads mid-turn. */
  runningTurn(conversationId: string): { turnId: string; status: TurnStatus; reply: string } | null {
    const lt = this.liveIn(conversationId);
    return lt ? { turnId: lt.id, status: lt.gate.snapshot, reply: lt.reply } : null;
  }

  isRunning(conversationId: string): boolean {
    return this.byConversation.has(conversationId);
  }

  private liveIn(conversationId: string): LiveTurn | undefined {
    const turnId = this.byConversation.get(conversationId);
    return turnId ? this.live.get(turnId) : undefined;
  }

  /** Stops a running turn (and its sub-agent). False when it is not running. */
  stop(turnId: string): boolean {
    const lt = this.live.get(turnId);
    if (!lt) return false;
    lt.controller.abort();
    return true;
  }

  /** Moves the turn's running sandbox work to the background. False when there is none. */
  sendToBackground(turnId: string): boolean {
    const lt = this.live.get(turnId);
    if (!lt?.toBackground) return false;
    lt.toBackground();
    return true;
  }

  /** Drops what a deleted conversation still had waiting. */
  forget(conversationId: string): void {
    this.queued.delete(conversationId);
    this.lastPrefs.delete(conversationId);
    const lt = this.liveIn(conversationId);
    if (lt) this.stop(lt.id);
  }

  /**
   * Takes a user message and returns at once. It starts a turn, or joins the
   * running one; either way it reports through the event hub.
   */
  postMessage(conversationId: string, content: string, prefs: TurnPrefs = {}, clientId?: string, attachments: Attachment[] = []): PostedMessage {
    const conv = this.deps.store.getConversation(conversationId);
    if (!conv) throw new Error(`conversation not found: ${conversationId}`);
    this.lastPrefs.set(conversationId, prefs);
    const running = this.liveIn(conversationId);
    if (running) {
      // The code the card asks for, typed into the chat instead: it fills in the form, and is not kept.
      const code = attachments.length ? null : this.codeField(running, content);
      const message = this.addMessage(running.id, conversationId, 'user', 'interject', code ? `${code.label} ••••••` : content, attachments);
      this.deps.hub.emit(conversationId, { type: 'message', message, ...(clientId ? { clientId } : {}) });
      if (code && running.approvalId) {
        this.deps.approvals.fill(running.approvalId, { [code.name]: content.trim() });
        return { turnId: running.id, userMessageId: message.id, interjected: true, done: Promise.resolve() };
      }
      running.gate.setHeadline('收到你的补充');
      const done = running.reading.then(() => this.interject(running, conv, message)).catch((err) => console.error('[agent] interjection failed:', err));
      running.reading = done;
      return { turnId: running.id, userMessageId: message.id, interjected: true, done };
    }
    const turnId = newId('turn');
    const message = this.addMessage(turnId, conversationId, 'user', 'chat', content, attachments);
    const done = this.startTurn(turnId, conv, {
      trigger: 'user',
      label: null,
      message,
      prompt: null,
      prefs,
      headline: '正在理解你的问题',
      clientId,
    });
    return { turnId, userMessageId: message.id, interjected: false, done };
  }

  /** The card's only field, when it is a code and the message is just that code. */
  private codeField(lt: LiveTurn, text: string): InputField | null {
    const ask = lt.approvalId && this.deps.approvals.isWaiting(lt.approvalId) ? this.deps.store.getApproval(lt.approvalId) : null;
    const [field, ...more] = ask?.fields ?? [];
    return field?.type === 'code' && more.length === 0 && /^\s*\d{4,8}\s*$/.test(text) ? field : null;
  }

  /** Starts a turn nobody typed, after the running one when there is one. */
  trigger(conversationId: string, turn: TriggeredTurn): void {
    const conv = this.deps.store.getConversation(conversationId);
    if (!conv) return;
    if (this.byConversation.has(conversationId)) {
      this.queued.set(conversationId, [...(this.queued.get(conversationId) ?? []), turn]);
      return;
    }
    const done = this.startTurn(newId('turn'), conv, {
      trigger: turn.trigger,
      label: turn.label,
      message: null,
      prompt: turn.prompt,
      prefs: this.prefsFor(conv),
      headline: turn.trigger === 'job' ? '后台任务有结果了，正在看' : '到点了，开始做定时任务',
      waiting: turn.waiting,
      job: turn.job,
    });
    done.catch((err) => console.error('[agent] triggered turn failed:', err));
  }

  private prefsFor(conv: Conversation): TurnPrefs {
    return this.lastPrefs.get(conv.id) ?? this.deps.defaultPrefs?.(conv) ?? {};
  }

  private addMessage(turnId: string | null, conversationId: string, role: AgentMessage['role'], kind: MessageKind, content: string, attachments: Attachment[] = []): AgentMessage {
    const message: AgentMessage = { id: newId('msg'), conversationId, turnId, role, kind, content, attachments, createdAt: new Date().toISOString() };
    this.deps.store.addMessage(message);
    return message;
  }

  /** Puts a line from the system into the chat, outside any turn. */
  notice(conversationId: string, text: string): void {
    const message = this.addMessage(null, conversationId, 'assistant', 'notice', text);
    this.deps.hub.emit(conversationId, { type: 'message', message });
  }

  private startTurn(turnId: string, conv: Conversation, spec: TurnSpec): Promise<void> {
    const { store, hub } = this.deps;
    const conversationId = conv.id;
    const startedAt = new Date().toISOString();
    store.createTurn({ id: turnId, conversationId, startedAt, trigger: spec.trigger, label: spec.label });
    hub.emit(conversationId, {
      type: 'turn.start',
      turnId,
      trigger: spec.trigger,
      label: spec.label,
      userMessageId: spec.message?.id ?? null,
      message: spec.message,
      ...(spec.clientId ? { clientId: spec.clientId } : {}),
      startedAt,
    });

    const gate = new StatusGate(turnId, startedAt, (status) => hub.emit(conversationId, { type: 'status', ...status }), this.deps.statusOptions);
    const lt: LiveTurn = {
      id: turnId,
      conversationId,
      request: spec.message ? messageText(spec.message) : (spec.label ?? ''),
      gate,
      controller: new AbortController(),
      reply: '',
      steps: 0,
      useStrong: false,
      wrapUp: null,
      waiting: spec.waiting ?? null,
      lastChildLabel: null,
      quietTimer: null,
      inbox: [],
      reading: Promise.resolve(),
      approvalId: null,
      stopTool: null,
      toBackground: null,
      wentToBackground: false,
      ended: false,
    };
    this.live.set(turnId, lt);
    this.byConversation.set(conversationId, turnId);
    if (spec.waiting) gate.wait(spec.waiting);
    else gate.setPhase('thinking', spec.headline);
    lt.quietTimer = setInterval(() => this.checkQuiet(lt), Math.min(5000, this.quietMs));

    return this.runTurn(lt, conv, spec)
      .then((state) => {
        lt.ended = true;
        return state;
      })
      .finally(() => {
        lt.ended = true;
        if (lt.quietTimer) clearInterval(lt.quietTimer);
        this.live.delete(turnId);
        if (this.byConversation.get(conversationId) === turnId) this.byConversation.delete(conversationId);
      })
      .then((state) => this.afterTurn(lt, state));
  }

  /** Starts what waited for the turn to end, then tidies the history. */
  private afterTurn(lt: LiveTurn, state: TurnState): void {
    const late = lt.inbox.splice(0);
    if (late.length && state === 'done') {
      this.followUp(lt.conversationId, late.map((i) => i.message));
      return;
    }
    const waiting = this.queued.get(lt.conversationId);
    const next = waiting?.shift();
    if (waiting && waiting.length === 0) this.queued.delete(lt.conversationId);
    if (next) {
      this.trigger(lt.conversationId, next);
      return;
    }
    void this.summarize(lt.conversationId);
  }

  /** Messages that came too late for their turn get one of their own. */
  private followUp(conversationId: string, messages: AgentMessage[]): void {
    const { store, hub } = this.deps;
    const conv = store.getConversation(conversationId);
    if (!conv) return;
    const turnId = newId('turn');
    const moved = messages.map((m) => store.moveMessage(m.id, turnId, 'chat')).filter((m): m is AgentMessage => !!m);
    if (moved.length === 0) return;
    for (const message of moved.slice(1)) hub.emit(conversationId, { type: 'message', message });
    const done = this.startTurn(turnId, conv, {
      trigger: 'user',
      label: null,
      message: moved[0],
      prompt: `刚才你干活时我补充的，现在处理：${moved.map(messageText).join('\n')}`,
      prefs: this.prefsFor(conv),
      headline: '接着处理你刚才的补充',
    });
    done.catch((err) => console.error('[agent] follow-up turn failed:', err));
  }

  private async summarize(conversationId: string): Promise<void> {
    if (this.summarizing.has(conversationId)) return;
    this.summarizing.add(conversationId);
    try {
      await summarizeIfLong(this.deps.store, this.deps.models, conversationId, this.deps.limits?.summary);
    } catch (err) {
      // The history keeps its newest messages; the next turn tries again.
      console.warn('[agent] could not summarize:', friendlyError(err));
    } finally {
      this.summarizing.delete(conversationId);
    }
  }

  /** Works out what an interjection wants and acts on it. */
  private async interject(lt: LiveTurn, conv: Conversation, message: AgentMessage): Promise<void> {
    const { store, hub, approvals, models } = this.deps;
    const aside = (text: string): void => {
      if (!text || !store.getConversation(conv.id)) return;
      hub.emit(conv.id, { type: 'message', message: this.addMessage(lt.id, conv.id, 'assistant', 'aside', text) });
    };
    const quick = message.attachments.length ? null : quickIntent(message.content);
    const asked = lt.approvalId && approvals.isWaiting(lt.approvalId) ? store.getApproval(lt.approvalId) : null;
    // A plain yes or no answers the approval on the card. Anything longer never counts as a yes.
    if (asked && (quick === 'yes' || quick === 'no')) {
      // A form takes a no (skip it), but a yes fills in nothing.
      if (asked.kind === 'input' && quick === 'yes') aside('在上面的卡片里填好，点“填好了”就行。不想填可以点跳过。');
      else approvals.decide(asked.id, quick === 'yes');
      return;
    }
    const verdict =
      quick === 'stop'
        ? { kind: 'stop' as const, reply: '停了。要接着做的话直接说。' }
        : await readInterjection(models, {
            request: lt.request,
            headline: lt.gate.snapshot.headline,
            elapsed: formatDuration(lt.gate.snapshot.elapsedMs),
            steps: store.listSteps(lt.id),
            text: messageText(message),
            waitingFor: asked ? `${asked.kind === 'input' ? '正在等用户在卡片里填写' : '正在等用户同意'}：${asked.summary}` : undefined,
          });
    switch (verdict.kind) {
      case 'question':
        aside(verdict.reply || '还在做，有结果就告诉你。');
        return;
      case 'stop':
        aside(lt.ended ? '这一轮刚好已经做完了。' : verdict.reply || '停了。要接着做的话直接说。');
        lt.controller.abort();
        return;
      default:
        if (lt.ended) {
          // The turn ended while the message was being read: it starts its own, after whatever runs now.
          const now = this.liveIn(conv.id);
          if (now) now.inbox.push({ message, redirect: false });
          else this.followUp(conv.id, [message]);
          return;
        }
        aside(verdict.reply);
        lt.inbox.push({ message, redirect: verdict.kind === 'redirect' });
        if (verdict.kind === 'redirect') lt.stopTool?.();
    }
  }

  /** Hands waiting interjections to the model with its next call. */
  private drainInbox(lt: LiveTurn, messages: LlmMessage[]): void {
    for (const { message, redirect } of lt.inbox.splice(0)) {
      addNote(
        messages,
        redirect
          ? `用户改了方向：“${messageText(message)}”。放下原来的做法，按这个继续。`
          : `用户在你干活时补充：“${messageText(message)}”。把它算进接下来的安排；要子 Agent 做的，再派一次活，它会接着上次的会话。`,
      );
    }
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

  /** What the summary does not cover. Neighbours with the same role are joined: some templates want strict turns. */
  private history(conv: Conversation): LlmMessage[] {
    const out: LlmMessage[] = [];
    for (const m of this.deps.store.messagesAfter(conv.id, conv.summaryUpTo).slice(-this.historyMessages)) {
      const text = messageText(m);
      if (!text) continue;
      const last = out[out.length - 1];
      if (last && last.role === m.role) last.content = `${last.content}\n\n${text}`;
      else out.push({ role: m.role, content: text });
    }
    return out;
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

  private async runTurn(lt: LiveTurn, conv: Conversation, spec: TurnSpec): Promise<TurnState> {
    const { store, hub, models, tools } = this.deps;
    const started = Date.now();
    const signal = lt.controller.signal;
    const stats: TurnStats = { ...EMPTY_STATS, tokens: { input: 0, output: 0 }, models: [] };
    const messages: LlmMessage[] = [{ role: 'system', content: this.systemPrompt(conv) }, ...this.history(conv)];
    if (spec.prompt) {
      const last = messages[messages.length - 1];
      if (last.role === 'user') last.content = `${last.content}\n\n${spec.prompt}`;
      else messages.push({ role: 'user', content: spec.prompt });
    }
    let consecutiveFailures = 0;
    let state: TurnState = 'done';
    let final: TurnStatus;
    let reply = '';
    let suggestion: Suggestion | null = null;

    const emitReply = (text: string): void => {
      lt.reply += text;
      hub.emit(conv.id, { type: 'reply.delta', turnId: lt.id, text });
    };

    try {
      for (;;) {
        // The user said something meanwhile: that may well need tools again.
        if (lt.inbox.length) lt.wrapUp = null;
        this.drainInbox(lt, messages);
        const overBudget = stats.tokens.input + stats.tokens.output > this.turnTokens;
        const allowTools = stats.toolCalls < this.maxToolCalls && !overBudget && !lt.waiting && !lt.wrapUp;
        if (lt.waiting) {
          addNote(messages, `子 Agent 停下来等用户处理：${lt.waiting}。不要再调用工具，用一两句话告诉用户要在右侧浏览器里做什么，做完点“我已完成”。`);
        } else if (lt.wrapUp) {
          addNote(messages, lt.wrapUp);
        } else if (!allowTools) {
          addNote(messages, `本轮${overBudget ? ' token 预算已用完' : '工具调用次数已到上限'}。不要再调用工具，直接用一两句话告诉用户做到哪一步了、还差什么。`);
        }
        lt.reply = '';
        let streamed = false;
        const filter = new ReplyFilter();
        const show = (text: string): void => {
          if (!text) return;
          streamed = true;
          emitReply(text);
        };
        const res = await models.call(
          lt.useStrong ? 'strong' : 'fast',
          { messages, tools: allowTools ? tools.specs() : undefined, signal },
          (t) => show(filter.push(t)),
        );
        this.recordModelCall(lt, res, stats);
        if (res.toolCalls.length === 0 || !allowTools) {
          show(filter.end());
          reply = lt.reply.trim();
          suggestion = filter.suggestion;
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
          const out = await this.execTool(lt, conv, call, spec.prefs);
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
        this.addMessage(lt.id, conv.id, 'assistant', 'chat', reply);
      }
      stats.elapsedMs = Date.now() - started;
      if (lt.waiting) {
        state = 'needs_human';
        suggestion = null;
        final = lt.gate.close('waiting', lt.waiting);
      } else {
        const jobs = [...store.listJobs({ turnId: lt.id }), ...(spec.job ? [spec.job] : [])];
        suggestion = lt.wentToBackground ? null : (this.deps.suggest?.(conv, jobs) ?? suggestion);
        final = lt.gate.close(
          'done',
          lt.wentToBackground
            ? `转到后台继续 · 用时 ${formatDuration(stats.elapsedMs)}`
            : stats.toolCalls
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
          this.addMessage(lt.id, conv.id, 'assistant', 'chat', lt.reply.trim());
        }
      } else {
        state = 'error';
        suggestion = null;
        const why = friendlyError(err);
        final = lt.gate.close('error', `出错了：${truncate(why, 60)}`);
        if (lt.reply) hub.emit(conv.id, { type: 'reply.reset', turnId: lt.id });
        lt.reply = '';
        const text = `这一轮没做完，出了个错：${why}。可以稍后再发一次试试。`;
        emitReply(text);
        this.addMessage(lt.id, conv.id, 'assistant', 'chat', text);
      }
    }
    stats.steps = lt.steps;
    store.endTurn(lt.id, state, stats, final, suggestion);
    const last = store.listMessages(conv.id, 10).filter((m) => m.turnId === lt.id && m.role === 'assistant' && m.kind === 'chat').pop();
    hub.emit(conv.id, { type: 'turn.end', turnId: lt.id, status: state, stats, messageId: last?.id ?? null, suggestion });
    return state;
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

    // The user changed direction while the model was still on the old plan.
    if (lt.inbox.some((i) => i.redirect)) {
      return { content: JSON.stringify({ ok: false, skipped: true, reason: '用户刚改了方向，这一步没有执行。' }), ok: true };
    }
    // Asked for in the same breath as the thing the turn now waits for.
    if (lt.wrapUp) return { content: JSON.stringify({ ok: false, skipped: true, reason: '这一轮到此为止，这一步没有执行。' }), ok: true };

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

    const own = new AbortController();
    const signal = AbortSignal.any([lt.controller.signal, own.signal]);
    const ctx = this.toolContext(lt, conv, step, prefs, signal);
    lt.stopTool = () => own.abort();

    try {
      if (def.risk === 'high') {
        const a = await ctx.askApproval({ summary: headline });
        if (!a.approved) {
          this.finishStep(lt, step, false, '没有获得同意');
          return fail(`没有获得用户同意（${a.state}）${a.note ? `：${a.note}` : ''}。不要做这件事，也不要绕过去。`);
        }
      }
      const r = await def.run(args, ctx);
      if (!r.background) this.finishStep(lt, step, r.ok, r.summary);
      if (r.needHuman && !r.background && !lt.waiting) {
        lt.waiting = r.needHuman;
        gate.wait(r.needHuman);
      }
      // Stopping a tool for a new direction is not a failure.
      return { content: truncate(JSON.stringify(r.content ?? null), 16_000), ok: r.ok || own.signal.aborted };
    } catch (err) {
      this.finishStep(lt, step, false, own.signal.aborted ? '用户改了方向，停在这里' : friendlyError(err));
      if (lt.controller.signal.aborted) throw err;
      if (own.signal.aborted) return { content: JSON.stringify({ ok: false, stopped: true }), ok: true };
      return fail(friendlyError(err));
    } finally {
      lt.stopTool = null;
      lt.toBackground = null;
      gate.toolEnd(step.id);
    }
  }

  /** How a tool reports progress. Once its work is in the background, only the activity log still hears from it. */
  private toolContext(lt: LiveTurn, conv: Conversation, step: AgentStep, prefs: TurnPrefs, signal: AbortSignal): ToolContext {
    const { gate } = lt;
    const childSteps = new Map<string, AgentStep>();
    let attached = true;
    const backgroundRequested = new Promise<void>((resolve) => {
      // Only sandbox work can go to the background.
      if (step.tool === 'run_in_sandbox' || step.tool === 'replay_run') lt.toBackground = resolve;
    });
    return {
      conversation: conv,
      turnId: lt.id,
      stepId: step.id,
      signal,
      prefs,
      backgroundRequested,
      say: (text) => {
        if (attached) gate.setHeadline(text);
        this.addStep(lt, { kind: 'say', label: text, parentId: step.id, ok: true, ended: true });
      },
      needHuman: (reason) => {
        if (!attached) return;
        lt.waiting = reason;
        gate.wait(reason);
      },
      subagentStarted: () => {
        if (attached) gate.setPhase('subagent');
      },
      childStep: (s) => {
        const child = this.addStep(lt, { kind: 'subagent', tool: s.chip?.name, label: s.label, detail: s.detail ?? null, parentId: step.id });
        if (attached) {
          gate.countStep();
          lt.steps += 1;
          lt.lastChildLabel = s.label;
          if (s.chip) gate.toolStart(child.id, s.chip);
        }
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
      wrapUp: (note) => {
        lt.wrapUp = note;
      },
      askApproval: async (req) => {
        const { approval, settled } = this.deps.approvals.request({
          conversationId: conv.id,
          turnId: lt.id,
          jobId: req.jobId ?? null,
          // Long enough for a list of repositories: nobody can agree to what is cut off.
          summary: truncate(req.summary.trim(), 2000),
          risk: truncate(req.risk?.trim() ?? '', 300),
          signal: req.signal ?? signal,
        });
        const phase = gate.snapshot.phase;
        const asked = this.addStep(lt, { kind: 'approval', label: `请你同意：${approval.summary}`, parentId: step.id });
        if (attached) {
          lt.approvalId = approval.id;
          gate.wait(approval.summary, approval);
        }
        const { approval: a } = await settled;
        const approved = a.state === 'approved';
        const words = { approved: '你同意了', denied: '你拒绝了', expired: '没人回应，先不做', cancelled: '请求取消了', manual: '', pending: '' }[a.state];
        this.finishStep(lt, asked, approved, a.note ? `${words}：${a.note}` : words);
        if (attached) {
          lt.approvalId = null;
          gate.setPhase(phase === 'waiting' ? 'tool' : phase, approved ? '你同意了，接着做' : words);
        }
        return { approved, state: a.state, note: a.note };
      },
      askInput: async (req) => {
        const { approval, settled } = this.deps.approvals.request({
          conversationId: conv.id,
          turnId: lt.id,
          jobId: req.jobId ?? null,
          summary: truncate(req.summary.trim(), 300),
          fields: req.fields,
          purpose: req.purpose,
          signal: req.signal ?? signal,
        });
        const asked = this.addStep(lt, { kind: 'approval', label: `请你填写：${approval.summary}`, parentId: step.id });
        if (attached) {
          lt.approvalId = approval.id;
          gate.wait(approval.summary, approval);
        }
        const { approval: a, values } = await settled;
        const labels = a.fields.map((f) => f.label).join('、');
        const forPage = a.purpose === 'page';
        const words = {
          approved: `你填好了：${labels}`,
          denied: forPage ? '你跳过了，先测别的' : '你跳过了',
          manual: '你在浏览器里处理',
          expired: forPage ? '没人回应，先测别的' : '没人回应',
          cancelled: '请求取消了',
          pending: '',
        }[a.state];
        this.finishStep(lt, asked, a.state === 'approved' || a.state === 'manual', words);
        if (attached) {
          lt.approvalId = null;
          if (a.state !== 'manual') gate.setPhase(forPage ? 'subagent' : 'tool', a.state !== 'approved' ? words : forPage ? '收到，正在填进页面' : '收到，正在试这个令牌');
        }
        return { state: a.state, values };
      },
      detach: () => {
        attached = false;
        lt.wentToBackground = true;
        lt.approvalId = null;
      },
      finishStep: (ok, summary) => this.finishStep(lt, step, ok, summary),
    };
  }
}
