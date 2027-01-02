// The update rules of the status card, applied before anything reaches the
// client:
// - a headline stays up at least `minHeadlineMs` (1.2 s); updates inside that
//   window collapse into the last one;
// - a tool chip shows only for calls still running after `toolDelayMs`
//   (300 ms), so quick calls go to the activity log without flashing;
// - phase changes (waiting, done, error) apply at once.
import type { Approval, StatusPhase, ToolChip, TurnStatus } from './types.js';

export interface StatusGateOptions {
  minHeadlineMs?: number;
  toolDelayMs?: number;
  now?: () => number;
}

export class StatusGate {
  private state: TurnStatus;
  private readonly startedMs: number;
  private lastHeadlineAt = -Infinity;
  private pendingHeadline: string | null = null;
  private headlineTimer: NodeJS.Timeout | null = null;
  private pendingTool: { key: string; chip: ToolChip; timer: NodeJS.Timeout } | null = null;
  private closed = false;
  private readonly minHeadlineMs: number;
  private readonly toolDelayMs: number;
  private readonly now: () => number;

  constructor(
    turnId: string,
    startedAt: string,
    private readonly emit: (status: TurnStatus) => void,
    opts: StatusGateOptions = {},
  ) {
    this.minHeadlineMs = opts.minHeadlineMs ?? 1200;
    this.toolDelayMs = opts.toolDelayMs ?? 300;
    this.now = opts.now ?? Date.now;
    this.startedMs = this.now();
    this.state = { turnId, phase: 'thinking', headline: '', tool: null, step: 0, startedAt, elapsedMs: 0 };
  }

  get snapshot(): TurnStatus {
    return { ...this.state, elapsedMs: this.now() - this.startedMs };
  }

  /** When the headline last changed (ms timestamp), to tell how long the card has been quiet. */
  get headlineChangedAt(): number {
    return this.lastHeadlineAt;
  }

  private push(): void {
    if (this.closed) return;
    this.emit(this.snapshot);
  }

  private applyHeadline(text: string): void {
    this.state.headline = text;
    this.lastHeadlineAt = this.now();
    this.pendingHeadline = null;
    this.push();
  }

  /** Sets the phase; `headline` (optional) goes up with it, skipping the hold. */
  setPhase(phase: StatusPhase, headline?: string): void {
    if (this.closed) return;
    const changed = phase !== this.state.phase;
    this.state.phase = phase;
    if (phase !== 'waiting') delete this.state.waiting;
    if (headline !== undefined) {
      this.clearHeadlineTimer();
      this.applyHeadline(headline);
    } else if (changed) {
      this.push();
    }
  }

  setHeadline(text: string): void {
    const clean = text.trim();
    // A card that waits for the user keeps saying what it waits for.
    if (this.closed || !clean || this.state.phase === 'waiting') return;
    if (clean === this.state.headline && !this.pendingHeadline) return;
    const wait = this.lastHeadlineAt + this.minHeadlineMs - this.now();
    if (wait <= 0) {
      this.applyHeadline(clean);
      return;
    }
    this.pendingHeadline = clean;
    if (!this.headlineTimer) {
      this.headlineTimer = setTimeout(() => {
        this.headlineTimer = null;
        if (this.pendingHeadline) this.applyHeadline(this.pendingHeadline);
      }, wait);
    }
  }

  private clearHeadlineTimer(): void {
    if (this.headlineTimer) clearTimeout(this.headlineTimer);
    this.headlineTimer = null;
    this.pendingHeadline = null;
  }

  /** Counts a step (the card shows "第 N 步"). */
  countStep(): void {
    this.state.step += 1;
  }

  /** A tool call started. Its chip shows once it has run for `toolDelayMs`. */
  toolStart(key: string, chip: ToolChip): void {
    if (this.closed) return;
    if (this.pendingTool) clearTimeout(this.pendingTool.timer);
    const timer = setTimeout(() => {
      if (this.pendingTool?.key !== key) return;
      this.pendingTool = null;
      this.state.tool = chip;
      this.push();
    }, this.toolDelayMs);
    this.pendingTool = { key, chip, timer };
  }

  /** A tool call ended. One that ended before its chip showed leaves no trace on the card. */
  toolEnd(key: string): void {
    if (this.pendingTool?.key === key) {
      clearTimeout(this.pendingTool.timer);
      this.pendingTool = null;
    }
  }

  /** The card waits for the user: to act in the live browser, or to answer `ask`. */
  wait(reason: string, ask?: Pick<Approval, 'id' | 'risk' | 'kind' | 'fields' | 'purpose'>): void {
    if (this.closed) return;
    this.clearHeadlineTimer();
    // The tool that led here is over; its chip must not come back after the answer.
    if (this.pendingTool) this.toolEnd(this.pendingTool.key);
    this.state.tool = null;
    this.state.phase = 'waiting';
    this.state.waiting = !ask
      ? { kind: 'takeover', reason }
      : ask.kind === 'input'
        ? { kind: 'input', reason, approvalId: ask.id, fields: ask.fields, purpose: ask.purpose }
        : { kind: 'approval', reason, approvalId: ask.id, risk: ask.risk };
    this.applyHeadline(reason);
  }

  /** Final state: no more updates after this. Returns the status as it ended. */
  close(phase: 'done' | 'error' | 'stopped' | 'waiting', headline: string): TurnStatus {
    this.clearHeadlineTimer();
    if (this.pendingTool) clearTimeout(this.pendingTool.timer);
    this.pendingTool = null;
    this.state.phase = phase;
    if (phase !== 'waiting') {
      delete this.state.waiting;
      this.state.tool = null;
    }
    this.state.headline = headline;
    const final = this.snapshot;
    this.emit(final);
    this.closed = true;
    return final;
  }
}
