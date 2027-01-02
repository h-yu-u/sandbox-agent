import type { InputField } from '../core/harness.js';
import type { Repo } from './git/service.js';
import type { HarnessKind } from '../types.js';

export type ConversationKind = 'main' | 'side';

export interface Conversation {
  id: string;
  kind: ConversationKind;
  title: string;
  summary: string;
  /** Messages up to this row are covered by `summary`. */
  summaryUpTo: number;
  /** The workspace session (and so the sandbox and live browser) this conversation drives. */
  qaSessionId: string | null;
  /** A sandbox the agent created for a conversation with no QA session. */
  sandboxId: string | null;
  /** The saved project it was started from, or saved as. */
  projectId: string | null;
  /** Sub-agent sessions, so later tasks resume with what the sub-agent already knows. */
  harnessSessions: Partial<Record<HarnessKind, string>>;
  createdAt: string;
  updatedAt: string;
}

/**
 * - chat: starts a turn, or is a turn's reply;
 * - interject: the user wrote while the turn ran;
 * - aside: the agent's quick answer to an interjection;
 * - notice: a line from the system (a background task lost in a restart).
 */
export type MessageKind = 'chat' | 'interject' | 'aside' | 'notice';

export interface AgentMessage {
  id: string;
  conversationId: string;
  turnId: string | null;
  role: 'user' | 'assistant';
  kind: MessageKind;
  content: string;
  /** Files the user sent with it. */
  attachments: Attachment[];
  createdAt: string;
}

export type FileKind = 'pdf' | 'word' | 'excel' | 'slides' | 'html' | 'text' | 'image' | 'media' | 'archive' | 'other';

/** A file as its message shows it. */
export interface Attachment {
  id: string;
  name: string;
  size: number;
  kind: FileKind;
  /** What the main agent is told about it. */
  about: string;
}

/** A file the user gave the conversation. It lives in the sandbox. */
export interface UploadedFile {
  id: string;
  conversationId: string;
  /** Null until it is sent with a message. */
  messageId: string | null;
  sandboxId: string;
  name: string;
  size: number;
  kind: FileKind;
  path: string;
  /** Its text, in the sandbox too. Empty when there is none. */
  textPath: string;
  textChars: number;
  /** Pictures taken out of a document. */
  images: number;
  /** Why it could not be read, or only in part. */
  note: string;
  createdAt: string;
}

/** What started a turn: the user, a finished background task, or a schedule. */
export type TurnTrigger = 'user' | 'job' | 'schedule';

/** The one next step offered as a button under a reply. */
export interface Suggestion {
  label: string;
  /** Sent as the user's message when they press the button. */
  prompt: string;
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
  /** Set while the turn waits for the user: to act in the live browser, to approve something, or to fill something in. */
  waiting?:
    | { kind: 'takeover'; reason: string }
    | { kind: 'approval'; reason: string; approvalId: string; risk: string }
    | { kind: 'input'; reason: string; approvalId: string; fields: InputField[]; purpose: InputPurpose };
}

/** Where a form's values go: typed into the page under test, or kept by the server as a token. */
export type InputPurpose = 'page' | 'credential';

export interface Turn {
  id: string;
  conversationId: string;
  status: TurnState;
  trigger: TurnTrigger;
  /** Shown instead of a user message when something else started the turn. */
  label: string | null;
  startedAt: string;
  endedAt: string | null;
  stats: TurnStats;
  suggestion: Suggestion | null;
  /** The status card's last state, so a reloaded page shows it as it ended. */
  final: TurnStatus | null;
}

export type StepKind = 'model' | 'tool' | 'subagent' | 'say' | 'approval' | 'error';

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

export type JobKind = 'qa' | 'code' | 'task' | 'replay';
export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'stopped' | 'lost';

/** One piece of sandbox work. In the background it outlives the turn that started it. */
export interface Job {
  id: string;
  conversationId: string;
  /** Empty for work a schedule started. */
  turnId: string;
  sandboxId: string;
  kind: JobKind;
  title: string;
  harness: string;
  processId: string | null;
  state: JobState;
  background: boolean;
  /** What it is doing now, or how it ended. */
  headline: string;
  /** The page under test (host and path), to spot a goal tested again and again. */
  target: string;
  createdAt: string;
  updatedAt: string;
}

/** For a form, approved means filled in, denied means skipped, and manual that the user does it in the browser instead. */
export type ApprovalState = 'pending' | 'approved' | 'denied' | 'manual' | 'expired' | 'cancelled';

/** Something only the user can settle: a yes or no, or a form to fill in. */
export interface Approval {
  id: string;
  conversationId: string;
  turnId: string;
  jobId: string | null;
  summary: string;
  /** Why it needs a yes: what happens if it goes wrong. */
  risk: string;
  kind: 'approval' | 'input';
  /** What to fill in. What the user typed is never kept here. */
  fields: InputField[];
  purpose: InputPurpose;
  state: ApprovalState;
  /** What the user added when deciding. */
  note: string;
  createdAt: string;
  decidedAt: string | null;
}

export interface Memory {
  id: string;
  /** 'global', or the host of the site it is about. */
  scope: string;
  content: string;
  source: 'chat' | 'manual';
  conversationId: string | null;
  createdAt: string;
}

export type ScheduleKind = 'replay' | 'task';

export interface Schedule {
  id: string;
  conversationId: string;
  title: string;
  cron: string;
  timezone: string;
  kind: ScheduleKind;
  /** replay: the cases (empty = all). */
  cases: string[];
  repeat: number;
  /** task: what the agent is asked to do. */
  task: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: 'running' | 'passed' | 'failed' | 'done' | null;
  lastSummary: string;
  createdAt: string;
}

export interface ProjectRepo {
  url: string;
  /** owner/repo */
  path: string;
  /** Where to start from. Empty is the default branch. */
  branch: string;
}

/** A set of repositories, how to run them and where the page is, saved for the next conversation. */
export interface Project {
  id: string;
  name: string;
  repos: ProjectRepo[];
  targetUrl: string;
  /** How to run it, and what to know about it. In the user's words. */
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export type SpecItemState = 'todo' | 'doing' | 'passed' | 'failed' | 'skipped';

/** One part of the plan, with the bar it has to clear. */
export interface SpecItem {
  id: string;
  title: string;
  detail: string;
  /** How to tell that it is done. */
  done: string;
  /** Which repository it changes. Empty when there is only one, or none. */
  repo: string;
  state: SpecItemState;
  /** How it was checked, and what came of it. */
  note: string;
}

export interface SpecQuestion {
  id: string;
  text: string;
  /** Answers to pick from, the suggested one first. */
  options: string[];
  answer: string;
}

/** The plan of a piece of work. Nothing is built from a draft. */
export interface Spec {
  conversationId: string;
  title: string;
  summary: string;
  items: SpecItem[];
  questions: SpecQuestion[];
  state: 'draft' | 'agreed' | 'done';
  version: number;
  /** When this version was written. Only what the user says later can agree to it. */
  writtenAt: string;
  agreedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AgentEventBody =
  | {
      type: 'turn.start';
      turnId: string;
      trigger: TurnTrigger;
      label: string | null;
      userMessageId: string | null;
      /** The message that started the turn, so every open page can show it. */
      message: AgentMessage | null;
      /** Echoes the sender's own id for the message. */
      clientId?: string;
      startedAt: string;
    }
  | ({ type: 'status' } & TurnStatus)
  | { type: 'step'; step: AgentStep }
  /** A message added or changed outside the normal reply: an interjection, its answer, a notice. */
  | { type: 'message'; message: AgentMessage; clientId?: string }
  | { type: 'reply.delta'; turnId: string; text: string }
  /** Text streamed as a reply turned out to precede a tool call: the client drops it. */
  | { type: 'reply.reset'; turnId: string }
  | { type: 'turn.end'; turnId: string; status: TurnState; stats: TurnStats; messageId: string | null; suggestion: Suggestion | null }
  | { type: 'job'; job: Job }
  | { type: 'approval'; approval: Approval }
  /** A code repository of the conversation was fetched, changed or removed: all of them as they are now. */
  | { type: 'repos'; repos: Repo[] }
  /** The plan was written, agreed to, or went on. */
  | { type: 'spec'; spec: Spec | null }
  /** The conversation was set up from a project, or saved as one. */
  | { type: 'project'; project: Project }
  /** Approvals, tasks, memories or schedules changed somewhere: refetch the inbox. */
  | { type: 'inbox' }
  /** Events were missed (restart, or too far behind): reload the conversation. */
  | { type: 'resync' };

export type AgentEvent = AgentEventBody & { id: string; conversationId: string };
