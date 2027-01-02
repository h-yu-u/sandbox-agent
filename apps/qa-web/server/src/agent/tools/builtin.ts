// The sandbox tools: hand work to a sub-agent, read the QA report, replay
// recorded cases, stop background work, and switch to the strong model for
// planning.
import type { HarnessKind } from '../../types.js';
import { fileBrief, type FileService } from '../files/service.js';
import type { RepoService } from '../git/service.js';
import type { JobHandle, JobManager } from '../jobs.js';
import { projectBrief, type ProjectBook } from '../projects.js';
import { specBrief, type SpecBook } from '../spec.js';
import type { AgentStore } from '../store.js';
import type { SandboxBinding, SandboxOps } from '../subagent.js';
import type { Conversation } from '../types.js';
import type { ToolContext, ToolDef, ToolResult } from './registry.js';
import { changesForModel, repoBrief } from './repo.js';
import { checkReplay, compactReport, readQaReport, replayWork, subAgentWork } from './work.js';

export { compactReport } from './work.js';

export interface SandboxResolver {
  /** The sandbox a conversation's work runs in. May create one. */
  resolve(conv: Conversation): Promise<SandboxBinding>;
}

export interface BuiltinToolDeps {
  store: AgentStore;
  sandbox: SandboxOps;
  sandboxes: SandboxResolver;
  jobs: JobManager;
  /** The conversation's code repositories, when there can be any. */
  repos?: Pick<RepoService, 'ready' | 'changes' | 'touch' | 'isMoving' | 'settled'>;
  /** What the user uploaded. */
  files?: Pick<FileService, 'list'>;
  /** The plan the work follows. */
  specs?: Pick<SpecBook, 'get'>;
  projects?: Pick<ProjectBook, 'of'>;
  /** Work running longer than this moves to the background. 0: never. */
  backgroundAfterMs?: number;
}

const HARNESSES = new Set<HarnessKind>(['claude', 'codex', 'opencode']);

/** Host and path of the page under test, the key for "tested this again". */
export function targetKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

/**
 * Waits for a job in the foreground. It moves to the background when asked
 * to (by the model or the user), when it has to wait in line, or when it
 * runs long; the turn then ends and another one reports the result.
 */
async function settle(handle: JobHandle, ctx: ToolContext, opts: { background: boolean; afterMs: number }): Promise<ToolResult> {
  const toBackground = (why: string): Promise<ToolResult> | ToolResult => {
    if (!handle.detach()) return handle.done;
    return {
      ok: true,
      background: true,
      summary: handle.queued ? '已排队，在后台等前一个任务做完' : '转到后台继续',
      content: {
        background: true,
        jobId: handle.job.id,
        queued: handle.queued,
        note: `${why}不要等它，也不要编结果：用一句话告诉用户你在后台继续，做完会在这里说。`,
      },
    };
  };
  if (handle.queued) return toBackground('沙箱里还有一个任务在跑，这个任务已经排队，轮到了会自动开始。');
  if (opts.background) return toBackground('任务已在后台开始。');
  let timer: NodeJS.Timeout | null = null;
  const long = new Promise<'long'>((resolve) => {
    if (opts.afterMs <= 0) return;
    const check = (wait: number): void => {
      // Never fold the card away while it waits for the user.
      timer = setTimeout(() => (handle.awaitingUser() ? check(Math.min(opts.afterMs, 15_000)) : resolve('long')), wait);
    };
    check(opts.afterMs);
  });
  try {
    const first = await Promise.race([handle.done.then(() => 'done' as const), long, ctx.backgroundRequested.then(() => 'asked' as const)]);
    if (first === 'done') return await handle.done;
    return await toBackground(first === 'asked' ? '用户把任务转到了后台。' : '任务跑得比较久，已经转到后台。');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function builtinTools(deps: BuiltinToolDeps): ToolDef[] {
  const { store, sandbox, sandboxes, jobs } = deps;
  const afterMs = deps.backgroundAfterMs ?? 5 * 60_000;

  const runInSandbox: ToolDef = {
    name: 'run_in_sandbox',
    description:
      '把需要动手的任务交给沙箱里的子 Agent：kind=qa 在右侧真实浏览器里测试页面（打开、点击、填表、截图、写测试报告、录制回放用例）；' +
      'kind=code 看代码、改代码、跑测试和构建；kind=task 其它任何要动手的事（查网页资料、处理数据和文件、写脚本、写文档）。' +
      '子 Agent 看不到对话历史，task 要写清楚目标、范围和验收标准。闲聊、解释、追问报告不要用它。' +
      '结果里的 report 和 subAgentReply 是你转述的唯一依据。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['qa', 'code', 'task'], description: 'qa：浏览器测试；code：看代码、改代码、跑测试；task：其它要动手的事' },
        task: { type: 'string', description: '给子 Agent 的完整任务描述' },
        background: {
          type: 'boolean',
          description: '预计要好几分钟以上（全站巡检、多条流程），或用户说不用等时设为 true，任务在后台跑，做完再通知用户',
        },
      },
      required: ['kind', 'task'],
    },
    label: '子 Agent',
    icon: 'agent',
    risk: 'low',
    target: (a) => (a.kind === 'code' ? '编码' : a.kind === 'task' ? '动手做' : '浏览器测试'),
    template: (a) => (a.kind === 'code' ? '交给编码子 Agent 处理' : a.kind === 'task' ? '交给子 Agent 去做' : '交给测试子 Agent 去浏览器里跑'),
    async run(args, ctx) {
      const kind = args.kind === 'code' || args.kind === 'task' ? args.kind : 'qa';
      const pref = ctx.prefs.harness as HarnessKind | undefined;
      const harness: HarnessKind = pref && HARNESSES.has(pref) ? pref : kind === 'code' ? 'codex' : 'claude';
      const binding = await sandboxes.resolve(ctx.conversation);
      const handle = jobs.start({
        conversation: ctx.conversation,
        turnId: ctx.turnId,
        sandboxId: binding.sandboxId,
        kind,
        title: typeof args.intent === 'string' && args.intent.trim() ? args.intent.trim() : String(args.task),
        harness,
        target: kind === 'qa' ? targetKey(binding.targetUrl) : '',
        ctx,
        run: async (jobCtx, hooks) => {
          const conv = ctx.conversation;
          if (deps.repos?.isMoving(conv.id)) {
            jobCtx.say('等代码拉完就开始');
            await deps.repos.settled(conv.id, jobCtx.signal);
          }
          const code = (deps.repos?.ready(conv.id) ?? []).filter((r) => r.sandboxId === binding.sandboxId);
          const files = (deps.files?.list(conv.id) ?? []).filter((f) => f.messageId && f.sandboxId === binding.sandboxId);
          const spec = deps.specs?.get(conv.id);
          const project = deps.projects?.of(conv.id);
          const task = [
            String(args.task),
            spec && spec.state !== 'done' ? specBrief(spec) : '',
            code.length ? repoBrief(code) : '',
            project ? projectBrief(project) : '',
            files.length ? fileBrief(files) : '',
          ]
            .filter(Boolean)
            .join('\n\n');
          const result = await subAgentWork({ store, sandbox, binding, kind, harness, model: ctx.prefs.model, task }, jobCtx, hooks);
          if (!code.length || !deps.repos) return result;
          // What the sub-agent really changed, next to what it says it changed.
          const changed = await deps.repos.changes(conv);
          deps.repos.touch(conv.id);
          return { ...result, content: { ...(result.content as Record<string, unknown>), repoChanges: changesForModel(changed, false) } };
        },
      });
      return settle(handle, ctx, { background: args.background === true, afterMs });
    },
  };

  const reportRead: ToolDef = {
    name: 'report_read',
    description: '读取当前沙箱里最近一次测试报告（用例、发现的问题、总结）。用户追问测试结果时先用它，不用重新测试。',
    parameters: { type: 'object', properties: {} },
    label: '测试报告',
    icon: 'report',
    risk: 'low',
    template: () => '翻一下上次的测试报告',
    async run(_args, ctx) {
      const binding = await sandboxes.resolve(ctx.conversation);
      const report = await readQaReport(sandbox, binding.sandboxId);
      if (!report) {
        const running = jobs.active(ctx.conversation.id).some((j) => j.kind === 'qa');
        return {
          ok: true,
          summary: '还没有测试报告',
          content: { exists: false, ...(running ? { note: '有测试还在跑，报告在它结束时才写好。' } : {}) },
        };
      }
      return { ok: true, summary: `报告 ${report.status}`, content: { exists: true, report: compactReport(report) } };
    },
  };

  const replayRun: ToolDef = {
    name: 'replay_run',
    description:
      '回放录制好的用例（接口走录制的 Mock），用来做回归、确认问题是否修好、检查用例是否稳定。cases 为空时回放全部用例。',
    parameters: {
      type: 'object',
      properties: {
        cases: { type: 'array', items: { type: 'string' }, description: '用例名，留空表示全部' },
        repeat: { type: 'integer', description: '每个用例回放几次，1 到 20，默认 1' },
        background: { type: 'boolean', description: '用例很多、要跑好几分钟时设为 true' },
      },
    },
    label: '回放',
    icon: 'replay',
    risk: 'low',
    target: (a) => (Array.isArray(a.cases) && a.cases.length ? a.cases.join('、') : '全部用例'),
    template: () => '回放录好的用例',
    async run(args, ctx) {
      const invalid = checkReplay(args.cases, args.repeat);
      if (invalid) return { ok: false, summary: invalid, content: { ok: false, error: invalid } };
      const binding = await sandboxes.resolve(ctx.conversation);
      const cases = (args.cases as string[] | undefined) ?? [];
      const repeat = typeof args.repeat === 'number' ? args.repeat : 1;
      const handle = jobs.start({
        conversation: ctx.conversation,
        turnId: ctx.turnId,
        sandboxId: binding.sandboxId,
        kind: 'replay',
        title: cases.length ? `回放 ${cases.join('、')}` : '回放全部用例',
        harness: 'replay',
        ctx,
        run: (jobCtx, hooks) => replayWork({ sandbox, binding, cases, repeat }, jobCtx, hooks),
      });
      return settle(handle, ctx, { background: args.background === true, afterMs });
    },
  };

  const jobStop: ToolDef = {
    name: 'job_stop',
    description: '停掉一个后台任务。用户说不用跑了、先停掉后台那个时用。id 在“当前情况”的后台任务里。',
    parameters: { type: 'object', properties: { id: { type: 'string', description: '后台任务的 id' } }, required: ['id'] },
    label: '后台任务',
    icon: 'stop',
    risk: 'low',
    template: () => '停掉后台任务',
    async run(args, ctx) {
      const job = jobs.active(ctx.conversation.id).find((j) => j.id === args.id);
      if (!job) return { ok: false, summary: '没有这个后台任务', content: { ok: false, error: '没有在跑的这个任务，可能已经结束了。' } };
      jobs.stop(job.id);
      return { ok: true, summary: `停掉：${job.title}`, content: { ok: true, stopped: job.title } };
    },
  };

  const plan: ToolDef = {
    name: 'plan',
    description: '任务复杂、要分好几步或要权衡方案时先调用它，切换到更强的规划模型，再开始干活。简单任务不要用。',
    parameters: {
      type: 'object',
      properties: { goal: { type: 'string', description: '要规划的目标' } },
      required: ['goal'],
    },
    label: '规划',
    icon: 'plan',
    risk: 'low',
    template: () => '先想清楚步骤',
    async run(_args, ctx) {
      ctx.useStrongModel();
      return {
        ok: true,
        summary: '切换到规划模型',
        content: { ok: true, note: '已切换到规划模型。先想清楚步骤，再逐步调用工具；不要把计划写成长回复发给用户。' },
      };
    },
  };

  return [runInSandbox, reportRead, replayRun, jobStop, plan];
}
