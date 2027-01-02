// What only the user can settle: work that could do harm waits here for their
// yes, and work that needs a value they know waits for them to fill it in. A
// request holds its caller until someone answers, it times out, or the caller
// is stopped. Nothing in this file lets the model answer for the user.
import crypto from 'node:crypto';
import type { InputField } from '../core/harness.js';
import type { AgentStore } from './store.js';
import type { Approval, ApprovalState, InputPurpose } from './types.js';

export interface ApprovalRequest {
  conversationId: string;
  turnId: string;
  jobId?: string | null;
  summary: string;
  risk?: string;
  /** Makes it a form: what the user should fill in. */
  fields?: InputField[];
  purpose?: InputPurpose;
  signal?: AbortSignal;
}

/** How a request ended. `values` is what the user filled in: it only passes through, and is never stored. */
export interface Settled {
  approval: Approval;
  values: Record<string, string>;
}

const MAX_VALUE = 2000;

/** Checks what the user filled in against the form. Returns the values, or what is wrong with them. */
export function checkValues(fields: InputField[], raw: unknown): { values: Record<string, string> } | { error: string } {
  const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const values: Record<string, string> = {};
  for (const f of fields) {
    const v = given[f.name];
    // A space can be part of a password, nowhere else.
    const text = typeof v === 'string' ? (f.type === 'password' ? v : v.trim()) : '';
    if (!text) return { error: `“${f.label}”还没填` };
    if (text.length > MAX_VALUE) return { error: `“${f.label}”太长了，最多 ${MAX_VALUE} 个字` };
    if (f.type === 'select' && !f.options?.includes(text)) return { error: `“${f.label}”要从选项里选` };
    values[f.name] = text;
  }
  return { values };
}

export interface ApprovalCenterOptions {
  /** How long a request waits before it counts as unanswered. */
  timeoutMs?: number;
  onChange?(approval: Approval): void;
}

export class ApprovalCenter {
  private readonly waiting = new Map<
    string,
    { fields: InputField[]; purpose: InputPurpose; settle(state: Exclude<ApprovalState, 'pending'>, note: string, values?: Record<string, string>): Approval }
  >();
  private readonly timeoutMs: number;

  constructor(
    private readonly store: AgentStore,
    private readonly opts: ApprovalCenterOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 30 * 60_000;
  }

  /** Creates a request and returns it with a promise of how it ends. */
  request(req: ApprovalRequest): { approval: Approval; settled: Promise<Settled> } {
    const fields = req.fields ?? [];
    const approval: Approval = {
      id: `apv_${crypto.randomBytes(8).toString('hex')}`,
      conversationId: req.conversationId,
      turnId: req.turnId,
      jobId: req.jobId ?? null,
      summary: req.summary,
      risk: req.risk ?? '',
      kind: fields.length ? 'input' : 'approval',
      fields,
      purpose: req.purpose ?? 'page',
      state: 'pending',
      note: '',
      createdAt: new Date().toISOString(),
      decidedAt: null,
    };
    this.store.saveApproval(approval);
    const settled = new Promise<Settled>((resolve) => {
      const onAbort = (): void => void settle('cancelled', '');
      const settle = (state: Exclude<ApprovalState, 'pending'>, note: string, values: Record<string, string> = {}): Approval => {
        this.waiting.delete(approval.id);
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        const done: Approval = { ...approval, state, note, decidedAt: new Date().toISOString() };
        this.store.saveApproval(done);
        this.opts.onChange?.(done);
        resolve({ approval: done, values });
        return done;
      };
      const timer = setTimeout(() => settle('expired', ''), this.timeoutMs);
      timer.unref?.();
      this.waiting.set(approval.id, { fields, purpose: approval.purpose, settle });
      if (req.signal?.aborted) onAbort();
      else req.signal?.addEventListener('abort', onAbort, { once: true });
    });
    if (this.waiting.has(approval.id)) this.opts.onChange?.(approval);
    return { approval, settled };
  }

  /** The user's decision; for a form, no means skip it. Null when the request is gone or already settled, or a yes came without the values a form needs. */
  decide(id: string, approve: boolean, note = ''): Approval | null {
    const w = this.waiting.get(id);
    if (!w || (approve && w.fields.length)) return null;
    return w.settle(approve ? 'approved' : 'denied', note);
  }

  /** The user filled in a form. Null when it is gone or already settled. */
  fill(id: string, raw: unknown): Approval | { error: string } | null {
    const w = this.waiting.get(id);
    if (!w) return null;
    if (!w.fields.length) return { error: '这个请求不用填内容' };
    const checked = checkValues(w.fields, raw);
    return 'error' in checked ? checked : w.settle('approved', '', checked.values);
  }

  /** The user would rather do it in the live browser than fill in the form. */
  takeOver(id: string): Approval | null {
    const w = this.waiting.get(id);
    return w?.fields.length && w.purpose === 'page' ? w.settle('manual', '') : null;
  }

  isWaiting(id: string): boolean {
    return this.waiting.has(id);
  }

  /** Drops everything still waiting in a conversation (it was deleted). */
  cancelAll(conversationId: string): void {
    for (const a of this.store.listApprovals({ conversationId, pending: true })) this.waiting.get(a.id)?.settle('cancelled', '');
  }
}
