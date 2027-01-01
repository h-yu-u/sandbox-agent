// Scheduled work. A `replay` schedule replays recorded cases and only speaks
// up when they fail; a `task` schedule starts a turn with its instruction.
// Times come from cron expressions in the schedule's own time zone.
import crypto from 'node:crypto';
import { Cron } from 'croner';
import type { AgentStore } from './store.js';
import { checkReplay } from './tools/work.js';
import type { Schedule, ScheduleKind } from './types.js';

export interface ScheduleInput {
  conversationId: string;
  title: string;
  cron: string;
  kind: ScheduleKind;
  cases?: string[];
  repeat?: number;
  task?: string;
}

export interface RunOutcome {
  status: 'passed' | 'failed' | 'done';
  summary: string;
}

export interface SchedulerOptions {
  timezone?: string;
  /** How often due schedules are looked for. */
  tickMs?: number;
  /** A run missed by more than this (the BFF was down) is skipped, not made up. */
  graceMs?: number;
  /** Two runs of one schedule may not be closer than this. */
  minGapMs?: number;
  now?: () => number;
  onChange?(): void;
}

const MAX_PER_CONVERSATION = 20;

export class Scheduler {
  readonly timezone: string;
  private timer: NodeJS.Timeout | null = null;
  private readonly running = new Set<string>();
  private readonly tickMs: number;
  private readonly graceMs: number;
  private readonly minGapMs: number;
  private readonly now: () => number;

  constructor(
    private readonly store: AgentStore,
    private readonly execute: (s: Schedule) => Promise<RunOutcome>,
    private readonly opts: SchedulerOptions = {},
  ) {
    this.timezone = opts.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.tickMs = opts.tickMs ?? 15_000;
    this.graceMs = opts.graceMs ?? 60 * 60_000;
    this.minGapMs = opts.minGapMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private nextRun(cron: string, timezone: string, after: number): Date | null {
    return new Cron(cron, { timezone, paused: true }).nextRun(new Date(after));
  }

  /** Creates a schedule, or returns why it cannot be one. */
  create(input: ScheduleInput): Schedule | string {
    const cron = input.cron.trim().replace(/\s+/g, ' ');
    if (cron.split(' ').length !== 5) return 'cron 要写成 5 段：分 时 日 月 周，例如每天早上 9 点是 0 9 * * *';
    let first: Date | null;
    try {
      const job = new Cron(cron, { timezone: this.timezone, paused: true });
      const runs = job.nextRuns(24, new Date(this.now()));
      first = runs[0] ?? null;
      if (runs.some((r, i) => i > 0 && r.getTime() - runs[i - 1].getTime() < this.minGapMs)) {
        return `太频繁了，两次之间至少隔 ${Math.round(this.minGapMs / 60_000)} 分钟`;
      }
    } catch (err) {
      return `cron 写得不对：${err instanceof Error ? err.message : String(err)}`;
    }
    if (!first) return '这个时间以后都不会再到了';
    const title = input.title.trim().slice(0, 60);
    if (!title) return '缺少标题';
    if (input.kind === 'task' && !input.task?.trim()) return 'kind=task 时要写 task';
    if (input.kind === 'replay') {
      const invalid = checkReplay(input.cases, input.repeat);
      if (invalid) return invalid;
    }
    if (this.store.listSchedules(input.conversationId).length >= MAX_PER_CONVERSATION) {
      return `一个会话最多 ${MAX_PER_CONVERSATION} 个定时任务，先删掉几个`;
    }
    const schedule: Schedule = {
      id: `sch_${crypto.randomBytes(5).toString('hex')}`,
      conversationId: input.conversationId,
      title,
      cron,
      timezone: this.timezone,
      kind: input.kind,
      cases: input.kind === 'replay' ? (input.cases ?? []) : [],
      repeat: input.repeat ?? 1,
      task: input.kind === 'task' ? (input.task ?? '').trim().slice(0, 4000) : '',
      enabled: true,
      nextRunAt: first.toISOString(),
      lastRunAt: null,
      lastStatus: null,
      lastSummary: '',
      createdAt: new Date(this.now()).toISOString(),
    };
    this.store.saveSchedule(schedule);
    this.opts.onChange?.();
    return schedule;
  }

  setEnabled(id: string, enabled: boolean): Schedule | null {
    const s = this.store.getSchedule(id);
    if (!s) return null;
    s.enabled = enabled;
    s.nextRunAt = enabled ? (this.nextRun(s.cron, s.timezone, this.now())?.toISOString() ?? null) : null;
    this.store.saveSchedule(s);
    this.opts.onChange?.();
    return s;
  }

  remove(id: string): boolean {
    const ok = this.store.deleteSchedule(id);
    if (ok) this.opts.onChange?.();
    return ok;
  }

  /** Runs a schedule now, outside its times. False when it is gone or already running. */
  runNow(id: string): boolean {
    const s = this.store.getSchedule(id);
    if (!s || this.running.has(id)) return false;
    void this.run(s);
    return true;
  }

  /** Starts what is due. */
  tick(): void {
    const now = this.now();
    for (const s of this.store.listSchedules()) {
      if (!s.enabled || !s.nextRunAt) continue;
      const due = Date.parse(s.nextRunAt);
      if (due > now) continue;
      // Move on first: a run that fails or hangs must not run again on the next tick.
      s.nextRunAt = this.nextRun(s.cron, s.timezone, now)?.toISOString() ?? null;
      this.store.saveSchedule(s);
      if (now - due > this.graceMs) {
        this.opts.onChange?.();
        continue;
      }
      if (!this.running.has(s.id)) void this.run(s);
    }
  }

  private async run(s: Schedule): Promise<void> {
    this.running.add(s.id);
    this.record(s.id, { lastRunAt: new Date(this.now()).toISOString(), lastStatus: 'running', lastSummary: '' });
    let outcome: RunOutcome;
    try {
      outcome = await this.execute(s);
    } catch (err) {
      outcome = { status: 'failed', summary: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
    }
    this.running.delete(s.id);
    this.record(s.id, { lastStatus: outcome.status, lastSummary: outcome.summary });
  }

  private record(id: string, patch: Partial<Schedule>): void {
    // Read again: the user may have paused or deleted it meanwhile.
    const cur = this.store.getSchedule(id);
    if (!cur) return;
    this.store.saveSchedule({ ...cur, ...patch });
    this.opts.onChange?.();
  }
}
