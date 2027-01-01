import type { HarnessKind } from '../types.js';

export type ConversationKind = 'main' | 'side';

export interface Conversation {
  id: string;
  kind: ConversationKind;
  title: string;
  summary: string;
  /** The QA Studio session (and so the sandbox and live browser) this conversation drives. */
  qaSessionId: string | null;
  /** A sandbox the agent created for a conversation with no QA session. */
  sandboxId: string | null;
  /** Sub-agent sessions, so later tasks resume with what the sub-agent already knows. */
  harnessSessions: Partial<Record<HarnessKind, string>>;
  createdAt: string;
  updatedAt: string;
}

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

/** The tool line on the status card: icon, friendly name and what it acts on. */
export interface ToolChip {
  name: string;
  label: string;
  icon: string;
  target?: string;
}

/** The one status message of a turn, updated in place. */
export interface TurnStatus {
  turnId: string;
  phase: StatusPhase;
  headline: string;
  tool: ToolChip | null;
  /** Steps so far: the agent's tool calls plus the sub-agent's. */
  step: number;
  startedAt: string;
  elapsedMs: number;
  /** Set while the turn waits for the user, e.g. to log in in the live browser. */
  waiting?: { kind: 'takeover'; reason: string };
}

export interface Turn {
  id: string;
  conversationId: string;
  status: TurnState;
  startedAt: string;
  endedAt: string | null;
  stats: TurnStats;
  /** The status card's last state, so a reloaded page shows it as it ended. */
  final: TurnStatus | null;
}

export type StepKind = 'model' | 'tool' | 'subagent' | 'say' | 'error';

export interface AgentStep {
  id: string;
  turnId: string;
  /** The agent's tool call a sub-agent step belongs to. */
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

export interface Job {
  id: string;
  turnId: string;
  sandboxId: string;
  harness: string;
  processId: string | null;
  state: 'running' | 'done' | 'failed' | 'stopped' | 'lost';
  createdAt: string;
  updatedAt: string;
}

export type AgentEventBody =
  | { type: 'turn.start'; turnId: string; userMessageId: string; startedAt: string }
  | ({ type: 'status' } & TurnStatus)
  | { type: 'step'; step: AgentStep }
  | { type: 'reply.delta'; turnId: string; text: string }
  /** Text streamed as a reply turned out to precede a tool call: the client drops it. */
  | { type: 'reply.reset'; turnId: string }
  | { type: 'turn.end'; turnId: string; status: TurnState; stats: TurnStats; messageId: string | null }
  /** Events were missed (restart, or too far behind): reload the conversation. */
  | { type: 'resync' };

export type AgentEvent = AgentEventBody & { id: string; conversationId: string };
