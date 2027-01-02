// Mirrors server/src/agent/types.ts: the main agent's conversations, turns,
// activity log and event stream.

/** interject: sent while the turn ran; aside: the quick answer to it; notice: a line from the system. */
export type MessageKind = 'chat' | 'interject' | 'aside' | 'notice';

export interface AgentMessage {
  id: string;
  conversationId: string;
  turnId: string | null;
  role: 'user' | 'assistant';
  kind: MessageKind;
  content: string;
  attachments: Attachment[];
  createdAt: string;
}

/** A file the user sent with a message. */
export interface Attachment {
  id: string;
  name: string;
  size: number;
  kind: 'pdf' | 'word' | 'excel' | 'slides' | 'html' | 'text' | 'image' | 'media' | 'archive' | 'other';
  /** Type, size and how much text was read, in words. */
  about: string;
}

export type TurnTrigger = 'user' | 'job' | 'schedule';

export interface Suggestion {
  label: string;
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
  waiting?:
    | { kind: 'takeover'; reason: string }
    | { kind: 'approval'; reason: string; approvalId: string; risk: string }
    | { kind: 'input'; reason: string; approvalId: string; fields: InputField[]; purpose: InputPurpose };
}

/** Where a form's values go: into the page under test, or to the server as a token. */
export type InputPurpose = 'page' | 'credential';

/** One thing the user is asked to fill in. */
export interface InputField {
  name: string;
  label: string;
  type: 'text' | 'password' | 'code' | 'select';
  hint?: string;
  options?: string[];
}

export interface AgentTurn {
  id: string;
  conversationId: string;
  status: TurnState;
  trigger: TurnTrigger;
  label: string | null;
  suggestion: Suggestion | null;
  startedAt: string;
  endedAt: string | null;
  stats: TurnStats;
  final: TurnStatus | null;
}

export type StepKind = 'model' | 'tool' | 'subagent' | 'say' | 'approval' | 'error';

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

export interface Job {
  id: string;
  conversationId: string;
  turnId: string;
  kind: 'qa' | 'code' | 'task' | 'replay';
  title: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'stopped' | 'lost';
  background: boolean;
  headline: string;
  createdAt: string;
  updatedAt: string;
}

export interface Approval {
  id: string;
  conversationId: string;
  turnId: string;
  summary: string;
  risk: string;
  /** 'input' is a form to fill in: approved means filled in, denied skipped, manual done in the browser. */
  kind: 'approval' | 'input';
  fields: InputField[];
  purpose: InputPurpose;
  state: 'pending' | 'approved' | 'denied' | 'manual' | 'expired' | 'cancelled';
  note: string;
  createdAt: string;
  decidedAt: string | null;
}

/** One of the conversation's code repositories, in its sandbox. */
export interface Repo {
  id: string;
  url: string;
  host: string;
  /** owner/repo */
  path: string;
  dir: string;
  baseBranch: string;
  state: 'cloning' | 'ready' | 'error';
  error: string;
  /** The host that wants a token, or another one. */
  needToken?: string;
  /** How far the download is, in percent. */
  progress: number;
  /** The branch the change was pushed to, once it was. */
  pushed: string;
  request: { url: string; number: number; kind: 'PR' | 'MR' } | null;
  updatedAt: string;
}

export interface ChangedFile {
  path: string;
  from?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  binary: boolean;
  /** Missing for binary files, and when the whole diff is too long. */
  patch?: string;
}

/** What differs from the commit the repository was fetched at. */
export interface Changes {
  branch: string;
  files: ChangedFile[];
  additions: number;
  deletions: number;
  commits: number;
  dirty: boolean;
  truncated: boolean;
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

/** What changed in one repository. `changes` is null when it could not be read. */
export interface RepoChanges {
  repoId: string;
  changes: Changes | null;
  error: string | null;
}

/** A Git host with a saved token. The token itself never comes back. */
export interface GitConnection {
  id: string;
  host: string;
  provider: string;
  account: string;
}

export interface Memory {
  id: string;
  /** 'global', or the host it is about. */
  scope: string;
  content: string;
  source: 'chat' | 'manual';
  createdAt: string;
}

export interface Schedule {
  id: string;
  conversationId: string;
  title: string;
  cron: string;
  timezone: string;
  kind: 'replay' | 'task';
  cases: string[];
  task: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: 'running' | 'passed' | 'failed' | 'done' | null;
  lastSummary: string;
}

/** Everything the assistant panel shows, across conversations. */
export interface Inbox {
  approvals: Approval[];
  jobs: Job[];
  memories: Memory[];
  schedules: Schedule[];
  /** Conversation titles by id. */
  titles: Record<string, string>;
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
  /** Background work that is running or waiting. */
  jobs: Job[];
  /** Approvals still waiting for the user. */
  approvals: Approval[];
  repos: Repo[];
  spec: Spec | null;
  project: Project | null;
  lastEventId: string;
}

type EventBase = { id: string; conversationId: string };

export type AgentEvent = EventBase &
  (
    | {
        type: 'turn.start';
        turnId: string;
        trigger: TurnTrigger;
        label: string | null;
        userMessageId: string | null;
        message: AgentMessage | null;
        clientId?: string;
        startedAt: string;
      }
    | { type: 'message'; message: AgentMessage; clientId?: string }
    | { type: 'job'; job: Job }
    | { type: 'approval'; approval: Approval }
    | { type: 'repos'; repos: Repo[] }
    | { type: 'spec'; spec: Spec | null }
    | { type: 'project'; project: Project }
    | { type: 'inbox' }
    | ({ type: 'status' } & TurnStatus)
    | { type: 'step'; step: AgentStep }
    | { type: 'reply.delta'; turnId: string; text: string }
    | { type: 'reply.reset'; turnId: string }
    | { type: 'turn.end'; turnId: string; status: TurnState; stats: TurnStats; messageId: string | null; suggestion: Suggestion | null }
    | { type: 'resync' }
  );

/** A turn as the chat shows it: the status card, its activity log and the reply. */
export interface TurnView {
  id: string;
  state: TurnState;
  trigger: TurnTrigger;
  label: string | null;
  suggestion: Suggestion | null;
  status: TurnStatus | null;
  steps: AgentStep[];
  stepsLoaded: boolean;
  /** The reply while it streams; the stored message once the turn ended. */
  reply: string;
  stats: TurnStats | null;
  startedAt: string;
  endedAt: string | null;
}

/** One exchange in the chat: what started it, the turn's card, what was said meanwhile, and the reply. */
export interface ChatItem {
  /** Stable across the swap from the local message id to the stored one. */
  key: string;
  /** Empty when a background task or a schedule started the turn. */
  users: AgentMessage[];
  turn: TurnView | null;
  /** Interjections and their quick answers, in order. */
  extras: AgentMessage[];
  reply: string;
  /** Set for a system line that belongs to no turn. */
  notice: string | null;
}
