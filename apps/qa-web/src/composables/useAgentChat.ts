import { computed, onBeforeUnmount, ref } from 'vue';
import * as api from '../services/agentApi';
import type { AgentEvent, AgentMessage, Approval, Attachment, ChatItem, ConversationDetail, Job, Project, Repo, Spec, TurnTrigger, TurnView } from '../types/agent';

const isLocal = (m: AgentMessage): boolean => m.id.startsWith('local_');
const isActive = (j: Job): boolean => j.background && (j.state === 'running' || j.state === 'queued');

/**
 * Chat with the main agent in one conversation: loads it, follows its event
 * stream, and keeps one TurnView per turn (status card, activity log, reply).
 * Messages sent while a turn runs join that turn.
 */
export function useAgentChat(options: { onTurnEnd?: (turn: TurnView) => void; onInbox?: () => void; onProject?: (project: Project) => void } = {}) {
  const conversationId = ref<string | null>(null);
  const messages = ref<AgentMessage[]>([]);
  const turns = ref<Record<string, TurnView>>({});
  const jobs = ref<Job[]>([]);
  const approvals = ref<Approval[]>([]);
  const repos = ref<Repo[]>([]);
  const spec = ref<Spec | null>(null);
  const project = ref<Project | null>(null);
  const runningTurnId = ref<string | null>(null);
  const sending = ref(false);
  const error = ref<string | null>(null);
  let source: EventSource | null = null;
  let loadSeq = 0;
  let localSeq = 0;
  // Stored message id -> the local id it replaced, so list keys stay stable.
  const keys = new Map<string, string>();

  const isRunning = computed(() => sending.value || runningTurnId.value !== null);

  const items = computed<ChatItem[]>(() => {
    const byTurn = new Map<string, AgentMessage[]>();
    const rows: { at: string; item: ChatItem }[] = [];
    for (const m of messages.value) {
      if (m.turnId && turns.value[m.turnId]) {
        byTurn.set(m.turnId, [...(byTurn.get(m.turnId) ?? []), m]);
      } else if (m.role === 'user') {
        // On its way, or its turn is not known yet: after everything else.
        rows.push({ at: '~', item: { key: keys.get(m.id) ?? m.id, users: [m], turn: null, extras: [], reply: '', notice: null } });
      } else {
        rows.push({ at: m.createdAt, item: { key: m.id, users: [], turn: null, extras: [], reply: '', notice: m.content } });
      }
    }
    for (const turn of Object.values(turns.value)) {
      const own = byTurn.get(turn.id) ?? [];
      const users = own.filter((m) => m.role === 'user' && m.kind === 'chat');
      const stored = own.filter((m) => m.role === 'assistant' && m.kind === 'chat').pop();
      rows.push({
        at: turn.startedAt,
        item: {
          key: users[0] ? (keys.get(users[0].id) ?? users[0].id) : turn.id,
          users,
          turn,
          extras: own.filter((m) => m.kind === 'interject' || m.kind === 'aside'),
          reply: stored?.content ?? turn.reply,
          notice: null,
        },
      });
    }
    // Array.sort is stable, so rows with the same time keep their order.
    return rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((r) => r.item);
  });

  /** The turn still waiting for the user in the live browser. Reports from the background do not hide it; a new message does. */
  const takeoverTurn = computed<TurnView | null>(() => {
    for (const item of [...items.value].reverse()) {
      const t = item.turn;
      if (t && t.status?.phase === 'waiting' && (t.status.waiting?.kind ?? 'takeover') === 'takeover') return t;
      if (item.users.length) return null;
    }
    return null;
  });
  const waitingReason = computed<string | null>(() => {
    const status = takeoverTurn.value?.status;
    return status ? (status.waiting?.reason ?? status.headline) : null;
  });

  /** Approvals and forms the running turn's card does not show: background work asked for them. */
  const looseApprovals = computed<Approval[]>(() => {
    const waiting = runningTurnId.value ? turns.value[runningTurnId.value]?.status?.waiting : undefined;
    const shown = waiting && waiting.kind !== 'takeover' ? waiting.approvalId : null;
    return approvals.value.filter((a) => a.id !== shown);
  });

  function applyDetail(d: ConversationDetail): void {
    messages.value = d.messages;
    jobs.value = d.jobs;
    approvals.value = d.approvals;
    repos.value = d.repos;
    spec.value = d.spec;
    project.value = d.project;
    const next: Record<string, TurnView> = {};
    for (const t of d.turns) {
      next[t.id] = {
        id: t.id,
        state: t.status,
        trigger: t.trigger,
        label: t.label,
        suggestion: t.suggestion,
        status: t.final,
        steps: [],
        stepsLoaded: false,
        reply: '',
        stats: t.stats,
        startedAt: t.startedAt,
        endedAt: t.endedAt,
      };
    }
    runningTurnId.value = null;
    if (d.live) {
      const view = next[d.live.turnId];
      if (view) {
        view.status = d.live.status;
        view.steps = d.live.steps;
        view.stepsLoaded = true;
        view.reply = d.live.reply;
      }
      runningTurnId.value = d.live.turnId;
    }
    turns.value = next;
  }

  function close(): void {
    source?.close();
    source = null;
  }

  async function open(id: string | null): Promise<void> {
    close();
    const seq = ++loadSeq;
    conversationId.value = id;
    messages.value = [];
    turns.value = {};
    jobs.value = [];
    approvals.value = [];
    repos.value = [];
    spec.value = null;
    project.value = null;
    runningTurnId.value = null;
    sending.value = false;
    error.value = null;
    if (!id) return;
    try {
      const detail = await api.getConversation(id);
      if (seq !== loadSeq) return;
      applyDetail(detail);
      source = api.openEvents(id, detail.lastEventId, onEvent);
    } catch (err) {
      if (seq === loadSeq) error.value = err instanceof Error ? err.message : '加载对话失败';
    }
  }

  async function resync(): Promise<void> {
    const id = conversationId.value;
    if (!id) return;
    try {
      const detail = await api.getConversation(id);
      if (id === conversationId.value) applyDetail(detail);
    } catch {
      // the stream stays open; the next event or reload fixes it
    }
  }

  function startTurn(turnId: string, startedAt: string, trigger: TurnTrigger = 'user', label: string | null = null): void {
    const known = turns.value[turnId];
    if (known) {
      // Started from the POST's answer: take the server's times.
      Object.assign(known, { startedAt, trigger, label });
    } else {
      turns.value[turnId] = {
        id: turnId,
        state: 'running',
        trigger,
        label,
        suggestion: null,
        status: null,
        steps: [],
        stepsLoaded: true,
        reply: '',
        stats: null,
        startedAt,
        endedAt: null,
      };
      runningTurnId.value = turnId;
    }
  }

  function turnOf(id: string): TurnView | undefined {
    return turns.value[id];
  }

  /** Adds a stored message, or puts it in place of the local copy it came from. */
  function putMessage(message: AgentMessage, clientId?: string): void {
    const mine = messages.value.find((m) => m.id === message.id || (!!clientId && m.id === clientId));
    if (!mine) {
      messages.value.push(message);
      return;
    }
    if (isLocal(mine)) keys.set(message.id, mine.id);
    Object.assign(mine, message);
  }

  function onEvent(ev: AgentEvent): void {
    if (ev.conversationId !== conversationId.value) return;
    switch (ev.type) {
      case 'turn.start':
        if (ev.message) putMessage(ev.message, ev.clientId);
        startTurn(ev.turnId, ev.startedAt, ev.trigger, ev.label);
        if (ev.clientId || ev.trigger !== 'user') sending.value = false;
        break;
      case 'message':
        putMessage(ev.message, ev.clientId);
        break;
      case 'status': {
        const t = turnOf(ev.turnId);
        if (t) {
          const { type: _t, id: _i, conversationId: _c, ...status } = ev;
          t.status = status;
        }
        break;
      }
      case 'step': {
        const t = turnOf(ev.step.turnId);
        // Background work keeps logging after its turn; a log not opened yet is loaded whole later.
        if (!t || !t.stepsLoaded) break;
        const i = t.steps.findIndex((s) => s.id === ev.step.id);
        if (i >= 0) t.steps[i] = ev.step;
        else t.steps.push(ev.step);
        break;
      }
      case 'reply.delta': {
        const t = turnOf(ev.turnId);
        if (t) t.reply += ev.text;
        break;
      }
      case 'reply.reset': {
        const t = turnOf(ev.turnId);
        if (t) t.reply = '';
        break;
      }
      case 'job': {
        const rest = jobs.value.filter((j) => j.id !== ev.job.id);
        if (!isActive(ev.job)) jobs.value = rest;
        else if (rest.length === jobs.value.length) jobs.value = [...rest, ev.job];
        else jobs.value = jobs.value.map((j) => (j.id === ev.job.id ? ev.job : j));
        break;
      }
      case 'approval': {
        const rest = approvals.value.filter((a) => a.id !== ev.approval.id);
        approvals.value = ev.approval.state === 'pending' ? [...rest, ev.approval] : rest;
        break;
      }
      case 'repos':
        repos.value = ev.repos;
        break;
      case 'spec':
        spec.value = ev.spec;
        break;
      case 'project':
        project.value = ev.project;
        options.onProject?.(ev.project);
        break;
      case 'inbox':
        options.onInbox?.();
        break;
      case 'turn.end': {
        const t = turnOf(ev.turnId);
        if (t) {
          t.state = ev.status;
          t.stats = ev.stats;
          t.suggestion = ev.suggestion;
          t.endedAt = new Date().toISOString();
          if (ev.messageId && !messages.value.some((m) => m.id === ev.messageId)) {
            messages.value.push({
              id: ev.messageId,
              conversationId: ev.conversationId,
              turnId: ev.turnId,
              role: 'assistant',
              kind: 'chat',
              content: t.reply.trim(),
              attachments: [],
              createdAt: t.endedAt,
            });
          }
          options.onTurnEnd?.(t);
        }
        if (runningTurnId.value === ev.turnId) runningTurnId.value = null;
        break;
      }
      case 'resync':
        void resync();
        break;
    }
  }

  /** Sends a message. While a turn runs it joins that turn. */
  async function send(content: string, extra: { harness?: string; model?: string; targetUrl?: string } = {}, files: Attachment[] = []): Promise<boolean> {
    const id = conversationId.value;
    const text = content.trim();
    if (!id || (!text && !files.length)) return false;
    error.value = null;
    const joins = runningTurnId.value;
    if (!joins) sending.value = true;
    const clientId = `local_${Date.now()}_${++localSeq}`;
    messages.value.push({
      id: clientId,
      conversationId: id,
      turnId: joins,
      role: 'user',
      kind: joins ? 'interject' : 'chat',
      content: text,
      attachments: files,
      createdAt: new Date().toISOString(),
    });
    // The reactive copy: changes to it re-render.
    const pending = messages.value[messages.value.length - 1];
    try {
      const res = await api.postMessage(id, { content: text, clientId, ...(files.length ? { attachments: files.map((f) => f.id) } : {}), ...extra });
      if (conversationId.value !== id) return true;
      // Usually the stream brought the stored message already; if not, take it from the answer.
      if (isLocal(pending)) {
        keys.set(res.userMessageId, pending.id);
        Object.assign(pending, { id: res.userMessageId, turnId: res.turnId, kind: res.interjected ? 'interject' : 'chat' });
      }
      if (!res.interjected && !turns.value[res.turnId]) startTurn(res.turnId, pending.createdAt);
      sending.value = false;
      return true;
    } catch (err) {
      messages.value = messages.value.filter((m) => m.id !== clientId);
      sending.value = false;
      error.value = err instanceof Error ? err.message : '发送失败';
      return false;
    }
  }

  async function attempt(what: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (err) {
      error.value = err instanceof Error ? err.message : `${what}失败`;
    }
  }

  async function stop(): Promise<void> {
    const id = runningTurnId.value;
    if (id) await attempt('停止', () => api.stopTurn(id));
  }

  const sendToBackground = (turnId: string): Promise<void> => attempt('转到后台', () => api.sendToBackground(turnId));
  const stopJob = (id: string): Promise<void> => attempt('停止后台任务', () => api.stopJob(id));
  const decide = (id: string, approve: boolean): Promise<void> => attempt('提交', () => api.decideApproval(id, approve));

  async function loadSteps(turnId: string): Promise<void> {
    const t = turnOf(turnId);
    if (!t || t.stepsLoaded) return;
    await attempt('读取活动记录', async () => {
      t.steps = await api.fetchSteps(turnId);
      t.stepsLoaded = true;
    });
  }

  onBeforeUnmount(close);

  return {
    conversationId,
    messages,
    turns,
    items,
    jobs,
    repos,
    spec,
    project,
    looseApprovals,
    runningTurnId,
    isRunning,
    sending,
    takeoverTurn,
    waitingReason,
    error,
    open,
    send,
    stop,
    sendToBackground,
    stopJob,
    decide,
    loadSteps,
    close,
  };
}
