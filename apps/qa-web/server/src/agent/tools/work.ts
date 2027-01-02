// What a job does in the sandbox: run a sub-agent on a task (pausing for the
// user's approval when it asks), or replay recorded cases. Shared by the
// tools and the scheduler.
import { normalizeQaReport } from '../../core/harness.js';
import { REPORT_DIR, buildReplayCommand, normalizeReplayReport, parseReplayRequest } from '../../core/replay.js';
import type { HarnessKind, QaReport, ReplayReportView } from '../../types.js';
import type { AgentStore } from '../store.js';
import { runSubAgent, type SandboxBinding, type SandboxOps, type SubAgentResult } from '../subagent.js';
import type { ToolContext, ToolResult } from './registry.js';

export interface WorkHooks {
  onProcess(processId: string): void;
}

/** How many times one task may stop to ask for approval. */
const MAX_APPROVAL_ROUNDS = 8;

const BUSY: ToolResult = {
  ok: false,
  summary: '沙箱正被占用',
  content: { ok: false, error: '沙箱里正在跑用户从界面发起的回放，等它结束再试。' },
};

export function truncate(s: string, max: number): string {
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

export async function readQaReport(sandbox: SandboxOps, sandboxId: string): Promise<QaReport | null> {
  const file = await sandbox.readFileBytes(sandboxId, 'report.json').catch(() => null);
  if (!file) return null;
  try {
    return normalizeQaReport(JSON.parse(file.bytes.toString('utf-8')));
  } catch {
    return null;
  }
}

export interface SubAgentWork {
  store: AgentStore;
  sandbox: SandboxOps;
  binding: SandboxBinding;
  kind: 'qa' | 'code';
  harness: HarnessKind;
  model?: string;
  task: string;
}

export async function subAgentWork(w: SubAgentWork, ctx: ToolContext, hooks: WorkHooks): Promise<ToolResult> {
  const { store, sandbox, binding, kind, harness } = w;
  if (binding.busyElsewhere?.()) return BUSY;
  if (kind === 'qa') {
    // A report left by an earlier run must not be read as this run's.
    await sandbox.deleteFile(binding.sandboxId, 'report.json').catch(() => undefined);
  }
  const convId = ctx.conversation.id;
  const approvals: { summary: string; decision: string; note?: string }[] = [];
  let task = w.task;
  let resumeId = (store.getConversation(convId) ?? ctx.conversation).harnessSessions[harness];
  let steps = 0;
  let res: SubAgentResult;
  for (;;) {
    res = await runSubAgent({ sandbox, binding, harness, model: w.model, task, resumeId, ctx, onProcess: hooks.onProcess });
    steps += res.steps;
    if (res.harnessSessionId) {
      resumeId = res.harnessSessionId;
      const latest = store.getConversation(convId);
      if (latest) store.updateConversation(convId, { harnessSessions: { ...latest.harnessSessions, [harness]: resumeId } });
    }
    if (!res.needApproval || res.stopped) break;
    // Keep the sandbox reserved while the user decides.
    binding.setRunning(res.processId);
    const answer = await ctx.askApproval({ summary: res.needApproval }).finally(() => binding.setRunning(null));
    approvals.push({ summary: res.needApproval, decision: answer.state, ...(answer.note ? { note: answer.note } : {}) });
    if (!answer.approved || approvals.length >= MAX_APPROVAL_ROUNDS) break;
    const granted = `用户同意了你请求的操作：“${res.needApproval}”。${answer.note ? `用户补充：${answer.note}。` : ''}只做这一件获批的事，再接着完成原来的任务。`;
    task = resumeId ? granted : `${w.task}\n\n${granted}`;
  }

  const refused = !!res.needApproval && approvals[approvals.length - 1]?.decision !== 'approved';
  const ok = !res.stopped && (refused || res.exitCode === 0 || res.exitCode === null);
  const report = kind === 'qa' ? await readQaReport(sandbox, binding.sandboxId) : null;
  const summary = report
    ? `报告 ${report.status}：${report.cases.length} 条用例，${report.findings.length} 个问题`
    : res.stopped
      ? '子 Agent 已停止'
      : refused
        ? '没有获得同意，停在这一步'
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
      ...(approvals.length ? { approvals } : {}),
      steps,
      subAgentReply: truncate(res.finalText.trim(), 3000),
      errors: res.errors.slice(-3).map((e) => truncate(e, 300)),
      report: report ? compactReport(report) : null,
    },
  };
}

export interface ReplayWork {
  sandbox: SandboxOps;
  binding: SandboxBinding;
  cases: string[];
  repeat: number;
}

/** Checks a replay request the way the replay API does. Returns an error message or null. */
export function checkReplay(cases: unknown, repeat: unknown): string | null {
  const input = parseReplayRequest({ cases: cases ?? [], repeat: repeat ?? 1 });
  return typeof input === 'string' ? input : null;
}

export async function replayWork(w: ReplayWork, ctx: ToolContext, hooks: WorkHooks): Promise<ToolResult> {
  const { sandbox, binding } = w;
  const input = parseReplayRequest({ cases: w.cases, repeat: w.repeat });
  if (typeof input === 'string') return { ok: false, summary: input, content: { ok: false, error: input } };
  if (binding.busyElsewhere?.()) return BUSY;
  const proc = await sandbox.startProcess(binding.sandboxId, buildReplayCommand(input), 'agent-replay');
  hooks.onProcess(proc.id);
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
  let report: ReplayReportView | null = null;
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
}
