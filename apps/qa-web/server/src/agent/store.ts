// SQLite storage for conversations, messages, turns, steps and jobs. Uses
// node:sqlite (Node 22.13+), so there is no native module to build. One file
// is enough for a single BFF; a shared database can replace it later.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { GitConnection } from './git/connections.js';
import type { Repo } from './git/service.js';
import type {
  AgentMessage,
  AgentStep,
  Approval,
  Attachment,
  Conversation,
  ConversationKind,
  Job,
  Memory,
  MessageKind,
  Project,
  Schedule,
  Spec,
  Suggestion,
  Turn,
  TurnState,
  TurnStats,
  TurnStatus,
  TurnTrigger,
  UploadedFile,
} from './types.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversation (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  qa_session_id TEXT,
  sandbox_id TEXT,
  harness_sessions TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS message (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS message_conv ON message (conversation_id, created_at);
CREATE TABLE IF NOT EXISTS turn (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  stats TEXT NOT NULL DEFAULT '{}',
  final_status TEXT
);
CREATE INDEX IF NOT EXISTS turn_conv ON turn (conversation_id, started_at);
CREATE TABLE IF NOT EXISTS step (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL,
  parent_id TEXT,
  kind TEXT NOT NULL,
  tool TEXT,
  label TEXT NOT NULL,
  detail TEXT,
  ok INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  model TEXT,
  tokens INTEGER,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS step_turn ON step (turn_id, seq);
CREATE TABLE IF NOT EXISTS job (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL,
  sandbox_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  process_id TEXT,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS approval (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  job_id TEXT,
  summary TEXT NOT NULL,
  risk TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS approval_state ON approval (state, created_at);
CREATE TABLE IF NOT EXISTS memory (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  conversation_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS schedule (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  kind TEXT NOT NULL,
  cases TEXT NOT NULL DEFAULT '[]',
  repeat INTEGER NOT NULL DEFAULT 1,
  task TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT,
  last_run_at TEXT,
  last_status TEXT,
  last_summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS code_repo (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS code_repo_conv ON code_repo (conversation_id);
CREATE TABLE IF NOT EXISTS project (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS spec (
  conversation_id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS file (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id TEXT,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS file_conv ON file (conversation_id);
CREATE TABLE IF NOT EXISTS git_connection (
  id TEXT PRIMARY KEY,
  host TEXT NOT NULL UNIQUE,
  data TEXT NOT NULL,
  token TEXT NOT NULL
);
`;

/** Columns added after the first release, so an existing agent.db keeps working. */
const ADDED_COLUMNS: [table: string, column: string, decl: string][] = [
  ['conversation', 'summary_upto', 'INTEGER NOT NULL DEFAULT 0'],
  ['conversation', 'project_id', 'TEXT'],
  ['message', 'kind', "TEXT NOT NULL DEFAULT 'chat'"],
  ['message', 'attachments', "TEXT NOT NULL DEFAULT '[]'"],
  ['turn', 'trigger_kind', "TEXT NOT NULL DEFAULT 'user'"],
  ['turn', 'label', 'TEXT'],
  ['turn', 'suggestion', 'TEXT'],
  ['job', 'conversation_id', "TEXT NOT NULL DEFAULT ''"],
  ['job', 'kind', "TEXT NOT NULL DEFAULT 'qa'"],
  ['job', 'title', "TEXT NOT NULL DEFAULT ''"],
  ['job', 'background', 'INTEGER NOT NULL DEFAULT 0'],
  ['job', 'headline', "TEXT NOT NULL DEFAULT ''"],
  ['job', 'target', "TEXT NOT NULL DEFAULT ''"],
  ['approval', 'kind', "TEXT NOT NULL DEFAULT 'approval'"],
  ['approval', 'fields', "TEXT NOT NULL DEFAULT '[]'"],
  ['approval', 'purpose', "TEXT NOT NULL DEFAULT 'page'"],
];

type Row = Record<string, unknown>;

function s(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function sn(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function json<T>(v: unknown, fallback: T): T {
  if (typeof v !== 'string' || !v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

export const EMPTY_STATS: TurnStats = { elapsedMs: 0, toolCalls: 0, steps: 0, tokens: { input: 0, output: 0 }, models: [] };

export class AgentStore {
  private readonly db: DatabaseSync;
  private stepSeq = 0;
  /** Jobs that were running when the BFF last stopped; their conversations are told at startup. */
  readonly lostJobs: Job[];

  /** `file` is a path, or ':memory:' for tests. */
  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    for (const [table, column, decl] of ADDED_COLUMNS) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
      if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS job_conv ON job (conversation_id)');
    this.moveOldRepos();
    const row = this.db.prepare('SELECT MAX(seq) AS m FROM step').get() as Row | undefined;
    this.stepSeq = Number(row?.m ?? 0) || 0;
    // A turn that was running when the BFF stopped cannot resume: close it.
    const now = new Date().toISOString();
    this.db.prepare("UPDATE turn SET status = 'error', ended_at = ? WHERE status = 'running'").run(now);
    this.lostJobs = (this.db.prepare("SELECT * FROM job WHERE state IN ('running', 'queued')").all() as Row[]).map((r) => this.job(r));
    this.db.prepare("UPDATE job SET state = 'lost', updated_at = ? WHERE state IN ('running', 'queued')").run(now);
    this.db.prepare("UPDATE approval SET state = 'expired', decided_at = ? WHERE state = 'pending'").run(now);
    this.db.prepare("UPDATE schedule SET last_status = 'failed', last_summary = '服务重启，这次没跑完' WHERE last_status = 'running'").run();
  }

  close(): void {
    this.db.close();
  }

  // ---- conversations ----

  private conv(row: Row): Conversation {
    return {
      id: s(row.id),
      kind: s(row.kind) === 'main' ? 'main' : 'side',
      title: s(row.title),
      summary: s(row.summary),
      summaryUpTo: Number(row.summary_upto ?? 0) || 0,
      qaSessionId: sn(row.qa_session_id),
      sandboxId: sn(row.sandbox_id),
      projectId: sn(row.project_id),
      harnessSessions: json(row.harness_sessions, {}),
      createdAt: s(row.created_at),
      updatedAt: s(row.updated_at),
    };
  }

  createConversation(input: {
    id: string;
    kind: ConversationKind;
    title: string;
    qaSessionId?: string | null;
    sandboxId?: string | null;
  }): Conversation {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO conversation (id, kind, title, qa_session_id, sandbox_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.id, input.kind, input.title, input.qaSessionId ?? null, input.sandboxId ?? null, now, now);
    return this.getConversation(input.id) as Conversation;
  }

  getConversation(id: string): Conversation | null {
    const row = this.db.prepare('SELECT * FROM conversation WHERE id = ?').get(id) as Row | undefined;
    return row ? this.conv(row) : null;
  }

  listConversations(): Conversation[] {
    return (this.db.prepare('SELECT * FROM conversation ORDER BY updated_at DESC').all() as Row[]).map((r) => this.conv(r));
  }

  updateConversation(id: string, patch: Partial<Pick<Conversation, 'title' | 'summary' | 'summaryUpTo' | 'sandboxId' | 'projectId' | 'harnessSessions'>>): void {
    const cur = this.getConversation(id);
    if (!cur) return;
    const next = { ...cur, ...patch };
    this.db
      .prepare('UPDATE conversation SET title = ?, summary = ?, summary_upto = ?, sandbox_id = ?, project_id = ?, harness_sessions = ?, updated_at = ? WHERE id = ?')
      .run(next.title, next.summary, next.summaryUpTo, next.sandboxId, next.projectId, JSON.stringify(next.harnessSessions), new Date().toISOString(), id);
  }

  deleteConversation(id: string): void {
    const turns = this.db.prepare('SELECT id FROM turn WHERE conversation_id = ?').all(id) as Row[];
    for (const t of turns) {
      this.db.prepare('DELETE FROM step WHERE turn_id = ?').run(s(t.id));
      this.db.prepare('DELETE FROM job WHERE turn_id = ?').run(s(t.id));
    }
    for (const table of ['job', 'approval', 'schedule', 'code_repo', 'file', 'spec']) {
      this.db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(id);
    }
    this.db.prepare('DELETE FROM turn WHERE conversation_id = ?').run(id);
    this.db.prepare('DELETE FROM message WHERE conversation_id = ?').run(id);
    this.db.prepare('DELETE FROM conversation WHERE id = ?').run(id);
  }

  // ---- code repositories ----

  /** The repositories of a conversation in the order they were added, or everyone's. */
  listRepos(conversationId?: string): Repo[] {
    const rows = conversationId
      ? this.db.prepare('SELECT data FROM code_repo WHERE conversation_id = ? ORDER BY rowid').all(conversationId)
      : this.db.prepare('SELECT data FROM code_repo ORDER BY rowid').all();
    return (rows as Row[]).flatMap((r) => json<Repo | null>(r.data, null) ?? []);
  }

  saveRepo(repo: Repo): void {
    this.db
      .prepare('INSERT INTO code_repo (id, conversation_id, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
      .run(repo.id, repo.conversationId, JSON.stringify(repo));
  }

  deleteRepo(id: string): void {
    this.db.prepare('DELETE FROM code_repo WHERE id = ?').run(id);
  }

  /** The first release knew one repository per conversation, in a table of its own. */
  private moveOldRepos(): void {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'repo'").get()) return;
    for (const r of this.db.prepare('SELECT data FROM repo').all() as Row[]) {
      const repo = json<Repo | null>(r.data, null);
      if (repo) this.saveRepo({ ...repo, id: `repo_${crypto.randomBytes(6).toString('hex')}`, pushedCommit: '' });
    }
    this.db.exec('DROP TABLE repo');
  }

  // ---- projects ----

  listProjects(): Project[] {
    const rows = this.db.prepare('SELECT data FROM project').all() as Row[];
    return rows
      .map((r) => json<Project | null>(r.data, null))
      .filter((p): p is Project => p !== null)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  saveProject(project: Project): void {
    this.db.prepare('INSERT INTO project (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data').run(project.id, JSON.stringify(project));
  }

  deleteProject(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM project WHERE id = ?').run(id).changes) > 0;
  }

  // ---- plans ----

  getSpec(conversationId: string): Spec | null {
    const row = this.db.prepare('SELECT data FROM spec WHERE conversation_id = ?').get(conversationId) as Row | undefined;
    return row ? json<Spec | null>(row.data, null) : null;
  }

  saveSpec(spec: Spec): void {
    this.db
      .prepare('INSERT INTO spec (conversation_id, data) VALUES (?, ?) ON CONFLICT(conversation_id) DO UPDATE SET data = excluded.data')
      .run(spec.conversationId, JSON.stringify(spec));
  }

  deleteSpec(conversationId: string): void {
    this.db.prepare('DELETE FROM spec WHERE conversation_id = ?').run(conversationId);
  }

  // ---- files the user gave ----

  addFile(f: UploadedFile): void {
    if (!this.getConversation(f.conversationId)) return;
    this.db.prepare('INSERT INTO file (id, conversation_id, message_id, data) VALUES (?, ?, ?, ?)').run(f.id, f.conversationId, f.messageId, JSON.stringify(f));
  }

  listFiles(conversationId: string): UploadedFile[] {
    return (this.db.prepare('SELECT message_id, data FROM file WHERE conversation_id = ? ORDER BY rowid').all(conversationId) as Row[]).flatMap((r) => {
      const f = json<UploadedFile | null>(r.data, null);
      return f ? [{ ...f, messageId: sn(r.message_id) }] : [];
    });
  }

  deleteFile(id: string): void {
    this.db.prepare('DELETE FROM file WHERE id = ?').run(id);
  }

  /** Saved Git tokens, still encrypted. */
  listGitConnections(): { connection: GitConnection; sealed: string }[] {
    return (this.db.prepare('SELECT data, token FROM git_connection ORDER BY host').all() as Row[]).flatMap((r) => {
      const connection = json<GitConnection | null>(r.data, null);
      return connection ? [{ connection, sealed: s(r.token) }] : [];
    });
  }

  saveGitConnection(c: GitConnection, sealed: string): void {
    this.db
      .prepare('INSERT INTO git_connection (id, host, data, token) VALUES (?, ?, ?, ?) ON CONFLICT(host) DO UPDATE SET data = excluded.data, token = excluded.token')
      .run(c.id, c.host, JSON.stringify(c), sealed);
  }

  deleteGitConnection(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM git_connection WHERE id = ?').run(id).changes) > 0;
  }

  // ---- messages ----

  addMessage(m: AgentMessage): void {
    // A turn can finish after its conversation was deleted: drop its messages.
    if (!this.db.prepare('SELECT 1 FROM conversation WHERE id = ?').get(m.conversationId)) return;
    this.db
      .prepare('INSERT INTO message (id, conversation_id, turn_id, role, kind, content, attachments, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(m.id, m.conversationId, m.turnId, m.role, m.kind, m.content, JSON.stringify(m.attachments), m.createdAt);
    for (const a of m.attachments) this.db.prepare('UPDATE file SET message_id = ? WHERE id = ? AND conversation_id = ?').run(m.id, a.id, m.conversationId);
    this.db.prepare('UPDATE conversation SET updated_at = ? WHERE id = ?').run(m.createdAt, m.conversationId);
  }

  private message(r: Row): AgentMessage {
    return {
      id: s(r.id),
      conversationId: s(r.conversation_id),
      turnId: sn(r.turn_id),
      role: s(r.role) === 'user' ? 'user' : 'assistant',
      kind: (s(r.kind) || 'chat') as MessageKind,
      content: s(r.content),
      attachments: json<Attachment[]>(r.attachments, []),
      createdAt: s(r.created_at),
    };
  }

  /** The conversation's messages, oldest first; `limit` keeps the newest ones. */
  listMessages(conversationId: string, limit = 500): AgentMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM message WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ?')
      .all(conversationId, limit) as Row[];
    return rows.reverse().map((r) => this.message(r));
  }

  /** Messages after row `after` (the part the summary does not cover), with their row numbers. */
  messagesAfter(conversationId: string, after: number): (AgentMessage & { row: number })[] {
    const rows = this.db
      .prepare('SELECT rowid AS row_no, * FROM message WHERE conversation_id = ? AND rowid > ? ORDER BY rowid')
      .all(conversationId, after) as Row[];
    return rows.map((r) => ({ ...this.message(r), row: Number(r.row_no) }));
  }

  /** Moves an interjection that came too late into the turn it starts. */
  moveMessage(id: string, turnId: string, kind: MessageKind): AgentMessage | null {
    this.db.prepare('UPDATE message SET turn_id = ?, kind = ? WHERE id = ?').run(turnId, kind, id);
    const row = this.db.prepare('SELECT * FROM message WHERE id = ?').get(id) as Row | undefined;
    return row ? this.message(row) : null;
  }

  // ---- turns ----

  private turn(row: Row): Turn {
    return {
      id: s(row.id),
      conversationId: s(row.conversation_id),
      status: s(row.status) as TurnState,
      trigger: (s(row.trigger_kind) || 'user') as TurnTrigger,
      label: sn(row.label),
      startedAt: s(row.started_at),
      endedAt: sn(row.ended_at),
      stats: { ...EMPTY_STATS, ...json<Partial<TurnStats>>(row.stats, {}) },
      suggestion: json<Suggestion | null>(row.suggestion, null),
      final: json<TurnStatus | null>(row.final_status, null),
    };
  }

  createTurn(t: { id: string; conversationId: string; startedAt: string; trigger?: TurnTrigger; label?: string | null }): void {
    this.db
      .prepare("INSERT INTO turn (id, conversation_id, status, trigger_kind, label, started_at, stats) VALUES (?, ?, 'running', ?, ?, ?, ?)")
      .run(t.id, t.conversationId, t.trigger ?? 'user', t.label ?? null, t.startedAt, JSON.stringify(EMPTY_STATS));
  }

  endTurn(id: string, status: TurnState, stats: TurnStats, final: TurnStatus, suggestion: Suggestion | null = null): void {
    this.db
      .prepare('UPDATE turn SET status = ?, ended_at = ?, stats = ?, final_status = ?, suggestion = ? WHERE id = ?')
      .run(status, new Date().toISOString(), JSON.stringify(stats), JSON.stringify(final), suggestion ? JSON.stringify(suggestion) : null, id);
  }

  getTurn(id: string): Turn | null {
    const row = this.db.prepare('SELECT * FROM turn WHERE id = ?').get(id) as Row | undefined;
    return row ? this.turn(row) : null;
  }

  listTurns(conversationId: string, limit = 200): Turn[] {
    const rows = this.db
      .prepare('SELECT * FROM turn WHERE conversation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?')
      .all(conversationId, limit) as Row[];
    return rows.reverse().map((r) => this.turn(r));
  }

  // ---- steps ----

  upsertStep(st: AgentStep): void {
    const exists = this.db.prepare('SELECT 1 FROM step WHERE id = ?').get(st.id);
    if (exists) {
      this.db
        .prepare('UPDATE step SET label = ?, detail = ?, ok = ?, ended_at = ?, model = ?, tokens = ? WHERE id = ?')
        .run(st.label, st.detail, st.ok === null ? null : st.ok ? 1 : 0, st.endedAt, st.model, st.tokens, st.id);
      return;
    }
    this.stepSeq += 1;
    this.db
      .prepare(
        `INSERT INTO step (id, turn_id, parent_id, kind, tool, label, detail, ok, started_at, ended_at, model, tokens, seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        st.id,
        st.turnId,
        st.parentId,
        st.kind,
        st.tool,
        st.label,
        st.detail,
        st.ok === null ? null : st.ok ? 1 : 0,
        st.startedAt,
        st.endedAt,
        st.model,
        st.tokens,
        this.stepSeq,
      );
  }

  listSteps(turnId: string): AgentStep[] {
    const rows = this.db.prepare('SELECT * FROM step WHERE turn_id = ? ORDER BY seq').all(turnId) as Row[];
    return rows.map((r) => ({
      id: s(r.id),
      turnId: s(r.turn_id),
      parentId: sn(r.parent_id),
      kind: s(r.kind) as AgentStep['kind'],
      tool: sn(r.tool),
      label: s(r.label),
      detail: sn(r.detail),
      ok: r.ok === null || r.ok === undefined ? null : Number(r.ok) === 1,
      startedAt: s(r.started_at),
      endedAt: sn(r.ended_at),
      model: sn(r.model),
      tokens: r.tokens === null || r.tokens === undefined ? null : Number(r.tokens),
    }));
  }

  // ---- jobs ----

  private job(r: Row): Job {
    return {
      id: s(r.id),
      conversationId: s(r.conversation_id),
      turnId: s(r.turn_id),
      sandboxId: s(r.sandbox_id),
      kind: (s(r.kind) || 'qa') as Job['kind'],
      title: s(r.title),
      harness: s(r.harness),
      processId: sn(r.process_id),
      state: s(r.state) as Job['state'],
      background: Number(r.background) === 1,
      headline: s(r.headline),
      target: s(r.target),
      createdAt: s(r.created_at),
      updatedAt: s(r.updated_at),
    };
  }

  saveJob(j: Job): void {
    this.db
      .prepare(
        `INSERT INTO job (id, conversation_id, turn_id, sandbox_id, kind, title, harness, process_id, state, background, headline, target, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET sandbox_id = excluded.sandbox_id, process_id = excluded.process_id, state = excluded.state,
           background = excluded.background, headline = excluded.headline, target = excluded.target, updated_at = excluded.updated_at`,
      )
      .run(
        j.id,
        j.conversationId,
        j.turnId,
        j.sandboxId,
        j.kind,
        j.title,
        j.harness,
        j.processId,
        j.state,
        j.background ? 1 : 0,
        j.headline,
        j.target,
        j.createdAt,
        j.updatedAt,
      );
  }

  listJobs(filter: { conversationId?: string; turnId?: string; limit?: number } = {}): Job[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.conversationId) {
      where.push('conversation_id = ?');
      args.push(filter.conversationId);
    }
    if (filter.turnId) {
      where.push('turn_id = ?');
      args.push(filter.turnId);
    }
    const sql = `SELECT * FROM job ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, filter.limit ?? 50) as Row[]).map((r) => this.job(r));
  }

  /** How many browser tests of this page have finished in a conversation. */
  countTests(conversationId: string, target: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM job WHERE conversation_id = ? AND kind = 'qa' AND state = 'done' AND target = ?")
      .get(conversationId, target) as Row | undefined;
    return Number(row?.n ?? 0);
  }

  // ---- approvals ----

  private approval(r: Row): Approval {
    return {
      id: s(r.id),
      conversationId: s(r.conversation_id),
      turnId: s(r.turn_id),
      jobId: sn(r.job_id),
      summary: s(r.summary),
      risk: s(r.risk),
      kind: r.kind === 'input' ? 'input' : 'approval',
      fields: json<Approval['fields']>(r.fields, []),
      purpose: r.purpose === 'credential' ? 'credential' : 'page',
      state: s(r.state) as Approval['state'],
      note: s(r.note),
      createdAt: s(r.created_at),
      decidedAt: sn(r.decided_at),
    };
  }

  saveApproval(a: Approval): void {
    this.db
      .prepare(
        `INSERT INTO approval (id, conversation_id, turn_id, job_id, summary, risk, kind, fields, purpose, state, note, created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET state = excluded.state, note = excluded.note, decided_at = excluded.decided_at`,
      )
      .run(a.id, a.conversationId, a.turnId, a.jobId, a.summary, a.risk, a.kind, JSON.stringify(a.fields), a.purpose, a.state, a.note, a.createdAt, a.decidedAt);
  }

  getApproval(id: string): Approval | null {
    const row = this.db.prepare('SELECT * FROM approval WHERE id = ?').get(id) as Row | undefined;
    return row ? this.approval(row) : null;
  }

  listApprovals(filter: { conversationId?: string; pending?: boolean; limit?: number } = {}): Approval[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.conversationId) {
      where.push('conversation_id = ?');
      args.push(filter.conversationId);
    }
    if (filter.pending) where.push("state = 'pending'");
    const sql = `SELECT * FROM approval ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, filter.limit ?? 50) as Row[]).map((r) => this.approval(r));
  }

  // ---- memories ----

  private memory(r: Row): Memory {
    return {
      id: s(r.id),
      scope: s(r.scope),
      content: s(r.content),
      source: s(r.source) === 'manual' ? 'manual' : 'chat',
      conversationId: sn(r.conversation_id),
      createdAt: s(r.created_at),
    };
  }

  addMemory(m: Memory): void {
    this.db
      .prepare('INSERT INTO memory (id, scope, content, source, conversation_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(m.id, m.scope, m.content, m.source, m.conversationId, m.createdAt);
  }

  /** Memories, newest first. With `scopes`, only those. */
  listMemories(scopes?: string[]): Memory[] {
    const rows = scopes
      ? (this.db
          .prepare(`SELECT * FROM memory WHERE scope IN (${scopes.map(() => '?').join(', ') || 'NULL'}) ORDER BY rowid DESC`)
          .all(...scopes) as Row[])
      : (this.db.prepare('SELECT * FROM memory ORDER BY rowid DESC').all() as Row[]);
    return rows.map((r) => this.memory(r));
  }

  deleteMemory(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM memory WHERE id = ?').run(id).changes) > 0;
  }

  // ---- schedules ----

  private schedule(r: Row): Schedule {
    return {
      id: s(r.id),
      conversationId: s(r.conversation_id),
      title: s(r.title),
      cron: s(r.cron),
      timezone: s(r.timezone),
      kind: s(r.kind) === 'task' ? 'task' : 'replay',
      cases: json<string[]>(r.cases, []),
      repeat: Number(r.repeat) || 1,
      task: s(r.task),
      enabled: Number(r.enabled) === 1,
      nextRunAt: sn(r.next_run_at),
      lastRunAt: sn(r.last_run_at),
      lastStatus: sn(r.last_status) as Schedule['lastStatus'],
      lastSummary: s(r.last_summary),
      createdAt: s(r.created_at),
    };
  }

  saveSchedule(x: Schedule): void {
    this.db
      .prepare(
        `INSERT INTO schedule (id, conversation_id, title, cron, timezone, kind, cases, repeat, task, enabled, next_run_at, last_run_at, last_status, last_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, next_run_at = excluded.next_run_at, last_run_at = excluded.last_run_at,
           last_status = excluded.last_status, last_summary = excluded.last_summary`,
      )
      .run(
        x.id,
        x.conversationId,
        x.title,
        x.cron,
        x.timezone,
        x.kind,
        JSON.stringify(x.cases),
        x.repeat,
        x.task,
        x.enabled ? 1 : 0,
        x.nextRunAt,
        x.lastRunAt,
        x.lastStatus,
        x.lastSummary,
        x.createdAt,
      );
  }

  getSchedule(id: string): Schedule | null {
    const row = this.db.prepare('SELECT * FROM schedule WHERE id = ?').get(id) as Row | undefined;
    return row ? this.schedule(row) : null;
  }

  listSchedules(conversationId?: string): Schedule[] {
    const rows = conversationId
      ? (this.db.prepare('SELECT * FROM schedule WHERE conversation_id = ? ORDER BY rowid').all(conversationId) as Row[])
      : (this.db.prepare('SELECT * FROM schedule ORDER BY rowid').all() as Row[]);
    return rows.map((r) => this.schedule(r));
  }

  deleteSchedule(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM schedule WHERE id = ?').run(id).changes) > 0;
  }
}
