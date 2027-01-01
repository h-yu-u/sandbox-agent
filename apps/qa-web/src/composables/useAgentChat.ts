import { computed, onBeforeUnmount, ref } from 'vue';
import * as api from '../services/agentApi';
import type { AgentEvent, AgentMessage, ChatItem, ConversationDetail, TurnView } from '../types/agent';

/**
 * Chat with the main agent in one conversation: loads it, follows its event
 * stream, and keeps one TurnView per turn (status card, activity log, reply).
 */
export function useAgentChat(options: { onTurnEnd?: (turn: TurnView) => void } = {}) {
  const conversationId = ref<string | null>(null);
  const messages = ref<AgentMessage[]>([]);
  const turns = ref<Record<string, TurnView>>({});
  const runningTurnId = ref<string | null>(null);
  const sending = ref(false);
  const error = ref<string | null>(null);
  let source: EventSource | null = null;
  let loadSeq = 0;
  // Stored message id -> the local id it replaced, so list keys stay stable.
  const keys = new Map<string, string>();

  const isRunning = computed(() => sending.value || runningTurnId.value !== null);

  /** The turn that ended waiting for the user (e.g. to log in), if it is the latest. */
  const waitingReason = computed<string | null>(() => {
    const last = items.value[items.value.length - 1]?.turn;
    if (!last) return null;
    if (last.status?.phase === 'waiting') return last.status.waiting?.reason ?? last.status.headline;
    return null;
  });

  const items = computed<ChatItem[]>(() => {
    const replies = new Map<string, string>();
    for (const m of messages.value) {
      if (m.role === 'assistant' && m.turnId) replies.set(m.turnId, m.content);
    }
    return messages.value
      .filter((m) => m.role === 'user')
      .map((m) => {
        const turn = m.turnId ? (turns.value[m.turnId] ?? null) : null;
        return { key: keys.get(m.id) ?? m.id, message: m, turn, reply: (m.turnId && replies.get(m.turnId)) || turn?.reply || '' };
      });
  });

  function applyDetail(d: ConversationDetail): void {
    messages.value = d.messages;
    const next: Record<string, TurnView> = {};
    for (const t of d.turns) {
      next[t.id] = {
        id: t.id,
        state: t.status,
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
    runningTurnId.value = null;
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

  function startTurn(turnId: string, startedAt: string): void {
    if (!turns.value[turnId]) {
      turns.value[turnId] = {
        id: turnId,
        state: 'running',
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
    sending.value = false;
  }

  function turnOf(id: string): TurnView | undefined {
    return turns.value[id];
  }

  function onEvent(ev: AgentEvent): void {
    if (ev.conversationId !== conversationId.value) return;
    switch (ev.type) {
      case 'turn.start': {
        const pending = messages.value.find((m) => m.id.startsWith('local_') && m.role === 'user' && !m.turnId);
        if (pending) {
          keys.set(ev.userMessageId, pending.id);
          pending.id = ev.userMessageId;
          pending.turnId = ev.turnId;
        } else if (!messages.value.some((m) => m.id === ev.userMessageId)) {
          // Sent from another tab: the text arrives with the next reload; keep the card meanwhile.
          messages.value.push({ id: ev.userMessageId, conversationId: ev.conversationId, turnId: ev.turnId, role: 'user', content: '…', createdAt: ev.startedAt });
          void resync();
        }
        startTurn(ev.turnId, ev.startedAt);
        break;
      }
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
        if (!t) break;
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
      case 'turn.end': {
        const t = turnOf(ev.turnId);
        if (t) {
          t.state = ev.status;
          t.stats = ev.stats;
          t.endedAt = new Date().toISOString();
          if (ev.messageId && !messages.value.some((m) => m.id === ev.messageId)) {
            messages.value.push({
              id: ev.messageId,
              conversationId: ev.conversationId,
              turnId: ev.turnId,
              role: 'assistant',
              content: t.reply.trim(),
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

  async function send(content: string, extra: { harness?: string; model?: string; targetUrl?: string } = {}): Promise<boolean> {
    const id = conversationId.value;
    const text = content.trim();
    if (!id || !text || isRunning.value) return false;
    error.value = null;
    sending.value = true;
    const local: AgentMessage = {
      id: `local_${Date.now()}`,
      conversationId: id,
      turnId: null,
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
    };
    messages.value.push(local);
    // The reactive copy: changes to it re-render.
    const pending = messages.value[messages.value.length - 1];
    try {
      const res = await api.postMessage(id, { content: text, ...extra });
      // Usually turn.start arrived on the stream already; if not, start the card from the answer.
      if (pending.id.startsWith('local_')) {
        keys.set(res.userMessageId, pending.id);
        pending.id = res.userMessageId;
        pending.turnId = res.turnId;
      }
      startTurn(res.turnId, pending.createdAt);
      return true;
    } catch (err) {
      messages.value = messages.value.filter((m) => m.id !== pending.id);
      sending.value = false;
      error.value = err instanceof Error ? err.message : '发送失败';
      return false;
    }
  }

  async function stop(): Promise<void> {
    const id = runningTurnId.value;
    if (!id) return;
    try {
      await api.stopTurn(id);
    } catch (err) {
      error.value = err instanceof Error ? err.message : '停止失败';
    }
  }

  async function loadSteps(turnId: string): Promise<void> {
    const t = turnOf(turnId);
    if (!t || t.stepsLoaded) return;
    try {
      t.steps = await api.fetchSteps(turnId);
      t.stepsLoaded = true;
    } catch (err) {
      error.value = err instanceof Error ? err.message : '读取活动记录失败';
    }
  }

  onBeforeUnmount(close);

  return {
    conversationId,
    messages,
    turns,
    items,
    runningTurnId,
    isRunning,
    sending,
    waitingReason,
    error,
    open,
    send,
    stop,
    loadSteps,
    close,
  };
}
