// SQLite storage for conversations, messages, turns, steps and jobs. Uses
// node:sqlite (Node 22.13+), so there is no native module to build. One file
// is enough for a single BFF; a shared database can replace it later.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentMessage,
  AgentStep,
  Conversation,
  ConversationKind,
  Job,
  Turn,
  TurnState,
  TurnStats,
  TurnStatus,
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
`;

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

  /** `file` is a path, or ':memory:' for tests. */
  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    const row = this.db.prepare('SELECT MAX(seq) AS m FROM step').get() as Row | undefined;
    this.stepSeq = Number(row?.m ?? 0) || 0;
    // A turn that was running when the BFF stopped cannot resume: close it.
    const now = new Date().toISOString();
    this.db.prepare("UPDATE turn SET status = 'error', ended_at = ? WHERE status = 'running'").run(now);
    this.db.prepare("UPDATE job SET state = 'lost', updated_at = ? WHERE state = 'running'").run(now);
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
      qaSessionId: sn(row.qa_session_id),
      sandboxId: sn(row.sandbox_id),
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

  updateConversation(id: string, patch: Partial<Pick<Conversation, 'title' | 'summary' | 'sandboxId' | 'harnessSessions'>>): void {
    const cur = this.getConversation(id);
    if (!cur) return;
    const next = { ...cur, ...patch };
    this.db
      .prepare('UPDATE conversation SET title = ?, summary = ?, sandbox_id = ?, harness_sessions = ?, updated_at = ? WHERE id = ?')
      .run(next.title, next.summary, next.sandboxId, JSON.stringify(next.harnessSessions), new Date().toISOString(), id);
  }

  deleteConversation(id: string): void {
    const turns = this.db.prepare('SELECT id FROM turn WHERE conversation_id = ?').all(id) as Row[];
    for (const t of turns) {
      this.db.prepare('DELETE FROM step WHERE turn_id = ?').run(s(t.id));
      this.db.prepare('DELETE FROM job WHERE turn_id = ?').run(s(t.id));
    }
    this.db.prepare('DELETE FROM turn WHERE conversation_id = ?').run(id);
    this.db.prepare('DELETE FROM message WHERE conversation_id = ?').run(id);
    this.db.prepare('DELETE FROM conversation WHERE id = ?').run(id);
  }

  // ---- messages ----

  addMessage(m: AgentMessage): void {
    // A turn can finish after its conversation was deleted: drop its messages.
    if (!this.db.prepare('SELECT 1 FROM conversation WHERE id = ?').get(m.conversationId)) return;
    this.db
      .prepare('INSERT INTO message (id, conversation_id, turn_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(m.id, m.conversationId, m.turnId, m.role, m.content, m.createdAt);
    this.db.prepare('UPDATE conversation SET updated_at = ? WHERE id = ?').run(m.createdAt, m.conversationId);
  }

  /** The conversation's messages, oldest first; `limit` keeps the newest ones. */
  listMessages(conversationId: string, limit = 500): AgentMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM message WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(conversationId, limit) as Row[];
    return rows.reverse().map((r) => ({
      id: s(r.id),
      conversationId: s(r.conversation_id),
      turnId: sn(r.turn_id),
      role: s(r.role) === 'user' ? 'user' : 'assistant',
      content: s(r.content),
      createdAt: s(r.created_at),
    }));
  }

  // ---- turns ----

  private turn(row: Row): Turn {
    return {
      id: s(row.id),
      conversationId: s(row.conversation_id),
      status: s(row.status) as TurnState,
      startedAt: s(row.started_at),
      endedAt: sn(row.ended_at),
      stats: { ...EMPTY_STATS, ...json<Partial<TurnStats>>(row.stats, {}) },
      final: json<TurnStatus | null>(row.final_status, null),
    };
  }

  createTurn(t: { id: string; conversationId: string; startedAt: string }): void {
    this.db
      .prepare("INSERT INTO turn (id, conversation_id, status, started_at, stats) VALUES (?, ?, 'running', ?, ?)")
      .run(t.id, t.conversationId, t.startedAt, JSON.stringify(EMPTY_STATS));
  }

  endTurn(id: string, status: TurnState, stats: TurnStats, final: TurnStatus): void {
    this.db
      .prepare('UPDATE turn SET status = ?, ended_at = ?, stats = ?, final_status = ? WHERE id = ?')
      .run(status, new Date().toISOString(), JSON.stringify(stats), JSON.stringify(final), id);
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

  createJob(j: Omit<Job, 'createdAt' | 'updatedAt'>): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO job (id, turn_id, sandbox_id, harness, process_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(j.id, j.turnId, j.sandboxId, j.harness, j.processId, j.state, now, now);
  }

  updateJob(id: string, patch: Partial<Pick<Job, 'processId' | 'state'>>): void {
    const row = this.db.prepare('SELECT * FROM job WHERE id = ?').get(id) as Row | undefined;
    if (!row) return;
    this.db
      .prepare('UPDATE job SET process_id = ?, state = ?, updated_at = ? WHERE id = ?')
      .run(patch.processId ?? sn(row.process_id), patch.state ?? s(row.state), new Date().toISOString(), id);
  }

  listJobs(turnId: string): Job[] {
    return (this.db.prepare('SELECT * FROM job WHERE turn_id = ? ORDER BY created_at').all(turnId) as Row[]).map((r) => ({
      id: s(r.id),
      turnId: s(r.turn_id),
      sandboxId: s(r.sandbox_id),
      harness: s(r.harness),
      processId: sn(r.process_id),
      state: s(r.state) as Job['state'],
      createdAt: s(r.created_at),
      updatedAt: s(r.updated_at),
    }));
  }
}
