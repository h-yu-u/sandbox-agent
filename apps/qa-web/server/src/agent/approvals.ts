// Approvals: work that could do harm waits here for the user's yes. A request
// holds its caller until someone decides, it times out, or the caller is
// stopped. Nothing in this file lets the model decide for the user.
import crypto from 'node:crypto';
import type { AgentStore } from './store.js';
import type { Approval, ApprovalState } from './types.js';

export interface ApprovalRequest {
  conversationId: string;
  turnId: string;
  jobId?: string | null;
  summary: string;
  risk?: string;
  signal?: AbortSignal;
}

export interface ApprovalCenterOptions {
  /** How long a request waits before it counts as unanswered. */
  timeoutMs?: number;
  onChange?(approval: Approval): void;
}

export class ApprovalCenter {
  private readonly waiting = new Map<string, (state: Exclude<ApprovalState, 'pending'>, note: string) => Approval>();
  private readonly timeoutMs: number;

  constructor(
    private readonly store: AgentStore,
    private readonly opts: ApprovalCenterOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 30 * 60_000;
  }

  /** Creates a request and returns it with a promise of the settled approval. */
  request(req: ApprovalRequest): { approval: Approval; settled: Promise<Approval> } {
    const approval: Approval = {
      id: `apv_${crypto.randomBytes(8).toString('hex')}`,
      conversationId: req.conversationId,
      turnId: req.turnId,
      jobId: req.jobId ?? null,
      summary: req.summary,
      risk: req.risk ?? '',
      state: 'pending',
      note: '',
      createdAt: new Date().toISOString(),
      decidedAt: null,
    };
    this.store.saveApproval(approval);
    const settled = new Promise<Approval>((resolve) => {
      const onAbort = (): void => void settle('cancelled', '');
      const settle = (state: Exclude<ApprovalState, 'pending'>, note: string): Approval => {
        this.waiting.delete(approval.id);
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        const done: Approval = { ...approval, state, note, decidedAt: new Date().toISOString() };
        this.store.saveApproval(done);
        this.opts.onChange?.(done);
        resolve(done);
        return done;
      };
      const timer = setTimeout(() => settle('expired', ''), this.timeoutMs);
      timer.unref?.();
      this.waiting.set(approval.id, settle);
      if (req.signal?.aborted) onAbort();
      else req.signal?.addEventListener('abort', onAbort, { once: true });
    });
    if (this.waiting.has(approval.id)) this.opts.onChange?.(approval);
    return { approval, settled };
  }

  /** The user's decision. Null when the request is gone or already decided. */
  decide(id: string, approve: boolean, note = ''): Approval | null {
    return this.waiting.get(id)?.(approve ? 'approved' : 'denied', note) ?? null;
  }

  isWaiting(id: string): boolean {
    return this.waiting.has(id);
  }

  /** Drops everything still waiting in a conversation (it was deleted). */
  cancelAll(conversationId: string): void {
    for (const a of this.store.listApprovals({ conversationId, pending: true })) this.waiting.get(a.id)?.('cancelled', '');
  }
}
