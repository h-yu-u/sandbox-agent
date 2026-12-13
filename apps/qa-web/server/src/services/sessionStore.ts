import fs from 'node:fs';
import path from 'node:path';
import type { QaSession } from '../types.js';

export class SessionStore {
  private readonly filePath: string;
  private readonly sessions = new Map<string, QaSession>();

  constructor(dataDir: string) {
    this.filePath = path.resolve(dataDir, 'sessions.json');
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as QaSession[];
      if (!Array.isArray(raw)) return;
      for (const s of raw) {
        if (s && typeof s.id === 'string') {
          s.runningProcessId = null;
          this.sessions.set(s.id, s);
        }
      }
    } catch {
      // start fresh if snapshot is corrupted
    }
  }

  persist(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp`;
    const list = this.list();
    // Sessions hold sandbox tokens (inside vncUrl): keep the file private.
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.filePath);
  }

  list(): QaSession[] {
    return [...this.sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): QaSession | undefined {
    return this.sessions.get(id);
  }

  set(session: QaSession): void {
    session.updatedAt = new Date().toISOString();
    this.sessions.set(session.id, session);
    this.persist();
  }

  delete(id: string): boolean {
    const ok = this.sessions.delete(id);
    if (ok) this.persist();
    return ok;
  }
}
