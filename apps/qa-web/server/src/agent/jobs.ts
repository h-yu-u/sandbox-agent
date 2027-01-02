// Sandbox work as jobs. A job starts attached to the turn that asked for it;
// when it runs long, or the agent puts it there, it moves to the background
// and outlives the turn. A sandbox has one browser, so its jobs run one at a
// time: a job for a busy sandbox waits in line.
import crypto from 'node:crypto';
import type { AgentStore } from './store.js';
import type { ToolContext, ToolResult } from './tools/registry.js';
import type { Conversation, Job, JobKind } from './types.js';

export interface JobSpec {
  conversation: Conversation;
  turnId: string;
  sandboxId: string;
  kind: JobKind;
  title: string;
  harness: string;
  target?: string;
  /** The turn's progress surface. Left out for scheduled work, which has no turn. */
  ctx?: ToolContext;
  run(ctx: ToolContext, hooks: { onProcess(processId: string): void }): Promise<ToolResult>;
}

export interface JobHandle {
  readonly job: Job;
  /** Settles when the work ends. A failure to run at all comes back as a result, not a rejection. */
  readonly done: Promise<ToolResult>;
  /** True while another job holds the sandbox. */
  readonly queued: boolean;
  /** True while it waits for the user: an approval, or a takeover. */
  awaitingUser(): boolean;
  /** Moves the job to the background, away from the turn's status card. False when it has already ended. */
  detach(): boolean;
  stop(): void;
}

export interface JobManagerOptions {
  onChange?(job: Job): void;
  /** A background job ended by itself (not stopped). */
  onBackgroundDone?(job: Job, result: ToolResult): void;
}

interface Entry {
  job: Job;
  controller: AbortController;
  handle: JobHandle;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** A progress surface for work with no turn behind it: nothing is logged, approvals cannot be asked. */
function headlessContext(conversation: Conversation, signal: AbortSignal): ToolContext {
  return {
    conversation,
    turnId: '',
    stepId: '',
    signal,
    prefs: {},
    say() {},
    needHuman() {},
    subagentStarted() {},
    childStep: () => '',
    endChildStep() {},
    useStrongModel() {},
    wrapUp() {},
    askApproval: async () => ({ approved: false, state: 'cancelled', note: '' }),
    askInput: async () => ({ state: 'cancelled', values: {} }),
    backgroundRequested: new Promise(() => undefined),
    detach() {},
    finishStep() {},
  };
}

export class JobManager {
  private readonly live = new Map<string, Entry>();
  /** The last job in line for each sandbox. */
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(
    private readonly store: AgentStore,
    private readonly opts: JobManagerOptions = {},
  ) {}

  /** Jobs running or waiting, oldest first. */
  active(conversationId?: string): Job[] {
    return [...this.live.values()].map((e) => e.job).filter((j) => !conversationId || j.conversationId === conversationId);
  }

  isBusy(sandboxId: string): boolean {
    return this.tails.has(sandboxId);
  }

  ownsProcess(sandboxId: string, processId: string): boolean {
    return this.active().some((j) => j.sandboxId === sandboxId && j.processId === processId);
  }

  stop(id: string): boolean {
    const e = this.live.get(id);
    if (!e) return false;
    e.controller.abort();
    return true;
  }

  stopAll(conversationId: string): void {
    for (const j of this.active(conversationId)) this.stop(j.id);
  }

  start(spec: JobSpec): JobHandle {
    const now = new Date().toISOString();
    const queued = this.tails.has(spec.sandboxId);
    const job: Job = {
      id: `job_${crypto.randomBytes(6).toString('hex')}`,
      conversationId: spec.conversation.id,
      turnId: spec.turnId,
      sandboxId: spec.sandboxId,
      kind: spec.kind,
      title: truncate(spec.title, 80),
      harness: spec.harness,
      processId: null,
      state: queued ? 'queued' : 'running',
      background: !spec.ctx,
      headline: queued ? '排队中，等前一个任务做完' : '准备开始',
      target: spec.target ?? '',
      createdAt: now,
      updatedAt: now,
    };
    const controller = new AbortController();
    const base = spec.ctx ?? headlessContext(spec.conversation, controller.signal);
    const update = (patch: Partial<Job>): void => {
      Object.assign(job, patch, { updatedAt: new Date().toISOString() });
      this.store.saveJob(job);
      this.opts.onChange?.({ ...job });
    };
    update({});
    let awaitingUser = false;

    // While attached, stopping the turn (or this tool call) stops the job. Once in the background it does not.
    const onTurnAbort = (): void => controller.abort();
    if (base.signal.aborted) controller.abort();
    else base.signal.addEventListener('abort', onTurnAbort, { once: true });

    const ctx: ToolContext = {
      ...base,
      signal: controller.signal,
      say: (text) => {
        base.say(text);
        update({ headline: truncate(text, 200) });
      },
      childStep: (s) => {
        if (job.headline === '准备开始') update({ headline: s.label });
        return base.childStep(s);
      },
      needHuman: (reason) => {
        awaitingUser = true;
        base.needHuman(reason);
        update({ headline: `等你处理：${truncate(reason, 100)}` });
      },
      askApproval: async (req) => {
        awaitingUser = true;
        update({ headline: `等你同意：${truncate(req.summary, 100)}` });
        const res = await base.askApproval({ ...req, jobId: job.id, signal: controller.signal });
        awaitingUser = false;
        update({ headline: res.approved ? '你同意了，继续' : '没有获得同意' });
        return res;
      },
      askInput: async (req) => {
        awaitingUser = true;
        update({ headline: `等你填写：${truncate(req.summary, 100)}` });
        const res = await base.askInput({ ...req, jobId: job.id, signal: controller.signal });
        awaitingUser = false;
        update({ headline: res.state === 'approved' ? '你填好了，继续' : '没有填写，接着做别的' });
        return res;
      },
    };

    const previous = this.tails.get(spec.sandboxId) ?? Promise.resolve();
    const done = (async (): Promise<ToolResult> => {
      await this.untilFree(previous, controller.signal);
      let result: ToolResult;
      if (controller.signal.aborted) {
        result = { ok: false, summary: '还没开始就停止了', content: { ok: false, stopped: true } };
      } else {
        if (job.state === 'queued') update({ state: 'running', headline: '准备开始' });
        try {
          result = await spec.run(ctx, { onProcess: (processId) => update({ processId }) });
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          result = { ok: false, summary: truncate(error, 200), content: { ok: false, error: truncate(error, 500) } };
        }
      }
      return result;
    })();

    // The next job in line waits for this one, and this one only leaves the line when its predecessor has too.
    const tail = Promise.allSettled([previous, done]);
    this.tails.set(spec.sandboxId, tail);
    void tail.then(() => {
      if (this.tails.get(spec.sandboxId) === tail) this.tails.delete(spec.sandboxId);
    });

    const settled = done.then((result) => {
      base.signal.removeEventListener('abort', onTurnAbort);
      this.live.delete(job.id);
      const stopped = controller.signal.aborted;
      update({
        state: stopped ? 'stopped' : result.ok ? 'done' : 'failed',
        headline: stopped ? '已停止' : (result.summary ?? (result.ok ? '做完了' : '没做成')),
      });
      if (job.background) {
        base.finishStep(result.ok, result.summary);
        if (!stopped) this.opts.onBackgroundDone?.({ ...job }, result);
      }
      return result;
    });

    const handle: JobHandle = {
      job,
      done: settled,
      queued,
      awaitingUser: () => awaitingUser,
      detach: () => {
        if (job.background) return true;
        if (!this.live.has(job.id)) return false;
        base.signal.removeEventListener('abort', onTurnAbort);
        base.detach();
        update({ background: true });
        return true;
      },
      stop: () => controller.abort(),
    };
    this.live.set(job.id, { job, controller, handle });
    return handle;
  }

  /** Waits for the sandbox, giving up at once when the job is stopped. */
  private async untilFree(previous: Promise<unknown>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        signal.removeEventListener('abort', finish);
        resolve();
      };
      signal.addEventListener('abort', finish, { once: true });
      previous.then(finish, finish);
    });
  }
}
