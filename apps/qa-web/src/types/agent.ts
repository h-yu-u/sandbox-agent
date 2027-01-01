// Mirrors server/src/agent/types.ts: the main agent's conversations, turns,
// activity log and event stream.

export interface AgentMessage {
  id: string;
  conversationId: string;
  turnId: string | null;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

export type TurnState = 'running' | 'done' | 'needs_human' | 'stopped' | 'error';

export interface TurnStats {
  elapsedMs: number;
  toolCalls: number;
  steps: number;
  tokens: { input: number; output: number };
  models: string[];
}

export type StatusPhase = 'thinking' | 'tool' | 'subagent' | 'waiting' | 'done' | 'error' | 'stopped';

export interface ToolChip {
  name: string;
  label: string;
  icon: string;
  target?: string;
}

export interface TurnStatus {
  turnId: string;
  phase: StatusPhase;
  headline: string;
  tool: ToolChip | null;
  step: number;
  startedAt: string;
  elapsedMs: number;
  waiting?: { kind: 'takeover'; reason: string };
}

export interface AgentTurn {
  id: string;
  conversationId: string;
  status: TurnState;
  startedAt: string;
  endedAt: string | null;
  stats: TurnStats;
  final: TurnStatus | null;
}

export type StepKind = 'model' | 'tool' | 'subagent' | 'say' | 'error';

export interface AgentStep {
  id: string;
  turnId: string;
  parentId: string | null;
  kind: StepKind;
  tool: string | null;
  label: string;
  detail: string | null;
  ok: boolean | null;
  startedAt: string;
  endedAt: string | null;
  model: string | null;
  tokens: number | null;
}

export interface ConversationInfo {
  id: string;
  kind: 'main' | 'side';
  title: string;
  qaSessionId: string | null;
}

export interface ConversationDetail {
  conversation: ConversationInfo;
  messages: AgentMessage[];
  turns: AgentTurn[];
  live: { turnId: string; status: TurnStatus; reply: string; steps: AgentStep[] } | null;
  lastEventId: string;
}

type EventBase = { id: string; conversationId: string };

export type AgentEvent = EventBase &
  (
    | { type: 'turn.start'; turnId: string; userMessageId: string; startedAt: string }
    | ({ type: 'status' } & TurnStatus)
    | { type: 'step'; step: AgentStep }
    | { type: 'reply.delta'; turnId: string; text: string }
    | { type: 'reply.reset'; turnId: string }
    | { type: 'turn.end'; turnId: string; status: TurnState; stats: TurnStats; messageId: string | null }
    | { type: 'resync' }
  );

/** A turn as the chat shows it: the status card, its activity log and the reply. */
export interface TurnView {
  id: string;
  state: TurnState;
  status: TurnStatus | null;
  steps: AgentStep[];
  stepsLoaded: boolean;
  /** The reply while it streams; the stored message once the turn ended. */
  reply: string;
  stats: TurnStats | null;
  startedAt: string;
  endedAt: string | null;
}

/** One exchange in the chat: the user's message, the turn it started and the reply. */
export interface ChatItem {
  /** Stable across the swap from the local message id to the stored one. */
  key: string;
  message: AgentMessage;
  turn: TurnView | null;
  reply: string;
}
