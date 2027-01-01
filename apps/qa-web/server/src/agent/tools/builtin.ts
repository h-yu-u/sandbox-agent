// The tools of the first phase: hand work to a sub-agent in the sandbox,
// read the QA report, replay recorded cases, and switch to the strong model
// for planning.
import crypto from 'node:crypto';
import { normalizeQaReport } from '../../core/harness.js';
import { REPORT_DIR, buildReplayCommand, normalizeReplayReport, parseReplayRequest } from '../../core/replay.js';
import type { HarnessKind, QaReport } from '../../types.js';
import type { AgentStore } from '../store.js';
import { runSubAgent, type SandboxBinding, type SandboxOps } from '../subagent.js';
import type { Conversation } from '../types.js';
import type { ToolDef } from './registry.js';

export interface SandboxResolver {
  /** The sandbox a conversation's work runs in. May create one. */
  resolve(conv: Conversation): Promise<SandboxBinding>;
}

export interface BuiltinToolDeps {
  store: AgentStore;
  sandbox: SandboxOps;
  sandboxes: SandboxResolver;
}

const HARNESSES = new Set<HarnessKind>(['claude', 'codex', 'opencode']);

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** The report as the model reads it: short, capped, no paths it cannot use. */
export function compactReport(r: QaReport): Record<string, unknown> {
  return {
    title: r.title,
    status: r.status,
    summary: truncate(r.summary, 1200),
    cases: r.cases.slice(0, 30).map((c) => ({ name: c.name, status: c.status, detail: truncate(c.detail, 300), screenshot: !!c.screenshot })),
    findings: r.findings.slice(0, 30).map((f) => ({ severity: f.severity, title: f.title, detail: truncate(f.detail, 400), screenshot: !!f.screenshot })),
    artifactCount: r.artifacts.length,
  };
}

async function readQaReport(sandbox: SandboxOps, sandboxId: string): Promise<QaReport | null> {
  const file = await sandbox.readFileBytes(sandboxId, 'report.json').catch(() => null);
  if (!file) return null;
  try {
    return normalizeQaReport(JSON.parse(file.bytes.toString('utf-8')));
  } catch {
    return null;
  }
}

export function builtinTools(deps: BuiltinToolDeps): ToolDef[] {
  const { store, sandbox, sandboxes } = deps;

  const runInSandbox: ToolDef = {
    name: 'run_in_sandbox',
    description:
      '把需要动手的任务交给沙箱里的子 Agent：kind=qa 在右侧真实浏览器里测试页面（打开、点击、填表、截图、写测试报告、录制回放用例）；kind=code 改代码、跑测试。' +
      '子 Agent 看不到对话历史，task 要写清楚目标、范围和验收标准。闲聊、解释、追问报告不要用它。' +
      '结果里的 report 和 subAgentReply 是你转述的唯一依据。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['qa', 'code'], description: 'qa：浏览器测试；code：改代码或跑测试' },
        task: { type: 'string', description: '给子 Agent 的完整任务描述' },
      },
      required: ['kind', 'task'],
    },
    label: '子 Agent',
    icon: 'agent',
    risk: 'low',
    target: (a) => (a.kind === 'code' ? '编码' : '浏览器测试'),
    template: (a) => (a.kind === 'code' ? '交给编码子 Agent 处理' : '交给测试子 Agent 去浏览器里跑'),
    async run(args, ctx) {
      const kind = args.kind === 'code' ? 'code' : 'qa';
      const pref = ctx.prefs.harness as HarnessKind | undefined;
      const harness: HarnessKind = pref && HARNESSES.has(pref) ? pref : kind === 'code' ? 'codex' : 'claude';
      const binding = await sandboxes.resolve(ctx.conversation);
      if (kind === 'qa') {
        // A report left by an earlier run must not be read as this run's.
        await sandbox.deleteFile(binding.sandboxId, 'report.json').catch(() => undefined);
      }
      const conv = store.getConversation(ctx.conversation.id) ?? ctx.conversation;
      const jobId = `job_${crypto.randomBytes(6).toString('hex')}`;
      store.createJob({ id: jobId, turnId: ctx.turnId, sandboxId: binding.sandboxId, harness, processId: null, state: 'running' });
      let res;
      try {
        res = await runSubAgent({
          sandbox,
          binding,
          harness,
          model: ctx.prefs.model,
          task: String(args.task),
          resumeId: conv.harnessSessions[harness],
          ctx,
          onProcess: (pid) => store.updateJob(jobId, { processId: pid }),
        });
      } catch (err) {
        store.updateJob(jobId, { state: 'failed' });
        throw err;
      }
      const ok = !res.stopped && (res.exitCode === 0 || res.exitCode === null);
      store.updateJob(jobId, { state: res.stopped ? 'stopped' : ok ? 'done' : 'failed' });
      if (res.harnessSessionId) {
        const latest = store.getConversation(conv.id) ?? conv;
        store.updateConversation(conv.id, { harnessSessions: { ...latest.harnessSessions, [harness]: res.harnessSessionId } });
      }
      const report = kind === 'qa' ? await readQaReport(sandbox, binding.sandboxId) : null;
      const summary = report
        ? `报告 ${report.status}：${report.cases.length} 条用例，${report.findings.length} 个问题`
        : res.stopped
          ? '子 Agent 已停止'
          : `子 Agent 结束，退出码 ${res.exitCode ?? '未知'}`;
      return {
        ok,
        summary,
        needHuman: res.needHuman,
        content: {
          ok,
          stopped: res.stopped,
          exitCode: res.exitCode,
          needHuman: res.needHuman ?? null,
          steps: res.steps,
          subAgentReply: truncate(res.finalText.trim(), 3000),
          errors: res.errors.slice(-3).map((e) => truncate(e, 300)),
          report: report ? compactReport(report) : null,
        },
      };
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
      if (!report) return { ok: true, summary: '还没有测试报告', content: { exists: false } };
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
      },
    },
    label: '回放',
    icon: 'replay',
    risk: 'low',
    target: (a) => (Array.isArray(a.cases) && a.cases.length ? a.cases.join('、') : '全部用例'),
    template: () => '回放录好的用例',
    async run(args, ctx) {
      const input = parseReplayRequest({ cases: args.cases ?? [], repeat: args.repeat ?? 1 });
      if (typeof input === 'string') return { ok: false, summary: input, content: { ok: false, error: input } };
      const binding = await sandboxes.resolve(ctx.conversation);
      const proc = await sandbox.startProcess(binding.sandboxId, buildReplayCommand(input), 'agent-replay');
      binding.setRunning(proc.id);
      ctx.subagentStarted();
      const child = ctx.childStep({
        label: '回放录制的用例',
        chip: { name: 'browser', label: '浏览器', icon: 'browser', target: '回放录制的用例' },
      });
      const onAbort = (): void => {
        sandbox.killProcess(binding.sandboxId, proc.id).catch(() => undefined);
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      let output = '';
      let exitCode: number | null = null;
      let stopped = false;
      try {
        exitCode = await sandbox.followProcessLogs(
          binding.sandboxId,
          proc.id,
          (ev) => {
            if ((ev.type === 'stdout' || ev.type === 'stderr') && ev.data) output = (output + ev.data).slice(-4000);
          },
          ctx.signal,
        );
      } catch (err) {
        if (!ctx.signal.aborted) throw err;
        stopped = true;
      } finally {
        ctx.signal.removeEventListener('abort', onAbort);
        binding.setRunning(null);
      }
      const file = await sandbox.readFileBytes(binding.sandboxId, `${REPORT_DIR}/${input.reportFile}`).catch(() => null);
      let report = null;
      if (file) {
        try {
          report = normalizeReplayReport(input.reportFile, JSON.parse(file.bytes.toString('utf-8')));
        } catch {
          report = null;
        }
      }
      const ok = !stopped && !!report?.ok;
      ctx.endChildStep(child, ok, report ? `通过 ${report.passed}，失败 ${report.failed}` : undefined);
      return {
        ok,
        summary: report ? `回放通过 ${report.passed}，失败 ${report.failed}` : stopped ? '回放已停止' : '回放没有生成报告',
        content: report
          ? {
              ok: report.ok,
              passed: report.passed,
              failed: report.failed,
              cases: report.cases,
              failures: report.runs
                .filter((r) => !r.ok)
                .slice(0, 10)
                .map((r) => ({
                  case: r.case,
                  run: r.run,
                  error: truncate(r.error, 300),
                  failedStep: r.steps.find((s) => !s.ok)?.action ?? null,
                })),
            }
          : { ok: false, stopped, exitCode, output: truncate(output.trim(), 1500) },
      };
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

  return [runInSandbox, reportRead, replayRun, plan];
}
