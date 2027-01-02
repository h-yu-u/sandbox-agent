// Runs a coding harness (Claude Code, Codex, OpenCode) in the sandbox as a
// sub-agent. Its tool calls become child steps, its `agent-say` calls become
// the status headline, and its final text comes back to the main agent as
// material: the sub-agent never talks to the user directly.
import { buildHarnessCommand, buildPromptWithContext, parseHarnessJsonLine, type InputAsk, type StepIcon } from '../core/harness.js';
import type { SandboxClient } from '../services/sandboxClient.js';
import type { HarnessKind } from '../types.js';
import type { ToolContext } from './tools/registry.js';

export type SandboxOps = Pick<
  SandboxClient,
  'startProcess' | 'followProcessLogs' | 'killProcess' | 'runCommand' | 'readFileBytes' | 'deleteFile' | 'listFiles'
>;

/** Where a conversation's sandbox work runs, and how to tell the QA session it is busy. */
export interface SandboxBinding {
  sandboxId: string;
  targetUrl: string;
  setRunning(processId: string | null): void;
  /** Something the agent did not start (a replay from the UI) is using the sandbox. */
  busyElsewhere?(): boolean;
}

export const CHIP_LABELS: Record<StepIcon, string> = {
  browser: '浏览器',
  terminal: '终端',
  file: '文件',
  search: '搜索',
  tool: '工具',
};

/** Repeated in every task, because a sub-agent forgets the SOP on long runs. */
export const SUBAGENT_SPEAKING_RULES =
  '说话要求：进入新页面或新阶段、发现问题、改计划或卡住时，先运行 agent-say "一句人话" 告诉用户你在做什么，不写命令名。' +
  '页面要填只有用户知道的内容（账号、密码、短信验证码、地址）时，先单独运行 agent-say --need-input "要填什么" --field "名字:标签:类型"（类型是 text、password、code 或 select，每项一个 --field），然后停下，用户填好后会让你继续。' +
  '必须在页面里亲手操作的（滑块、图形验证码、扫码、支付确认）才运行 agent-say --need-human "要用户做什么"，然后停下。' +
  '向生产环境提交、发消息、花钱、删数据之前，先单独运行 agent-say --need-approval "要做什么"，然后停下，用户同意后会让你继续。';

/** A sub-agent that asked for approval or for values gets this long to stop by itself. */
const APPROVAL_GRACE_MS = 15_000;

export interface SubAgentInput {
  sandbox: SandboxOps;
  binding: SandboxBinding;
  harness: HarnessKind;
  model?: string;
  task: string;
  resumeId?: string;
  ctx: ToolContext;
  onProcess?(processId: string): void;
  approvalGraceMs?: number;
}

export interface SubAgentResult {
  exitCode: number | null;
  finalText: string;
  harnessSessionId?: string;
  needHuman?: string;
  /** It wants the user's approval for this, and stopped. */
  needApproval?: string;
  /** It wants the user to fill these in, and stopped. */
  needInput?: InputAsk;
  processId: string;
  errors: string[];
  stopped: boolean;
  steps: number;
}

export async function runSubAgent(input: SubAgentInput): Promise<SubAgentResult> {
  const { sandbox, binding, harness, ctx } = input;
  const prompt = buildPromptWithContext(`${input.task.trim()}\n\n${SUBAGENT_SPEAKING_RULES}`, binding.targetUrl);
  const cmd = buildHarnessCommand({ harness, prompt, model: input.model, harnessSessionId: input.resumeId });
  const proc = await sandbox.startProcess(binding.sandboxId, cmd, `agent-${harness}`);
  input.onProcess?.(proc.id);
  binding.setRunning(proc.id);
  ctx.subagentStarted();

  const result: SubAgentResult = { exitCode: null, finalText: '', processId: proc.id, errors: [], stopped: false, steps: 0 };
  let openStep: string | null = null;
  const closeOpen = (ok: boolean, detail?: string): void => {
    if (openStep) ctx.endChildStep(openStep, ok, detail);
    openStep = null;
  };

  const onAbort = (): void => {
    sandbox.killProcess(binding.sandboxId, proc.id).catch(() => undefined);
  };
  ctx.signal.addEventListener('abort', onAbort, { once: true });

  // Asking the user only means something if the work really stops: a
  // sub-agent that goes on instead, or lingers, is killed. Its session
  // survives, so it resumes once the user answered.
  let graceTimer: NodeJS.Timeout | null = null;
  let held = false;
  const holdForAnswer = (): void => {
    if (held) return;
    held = true;
    sandbox.killProcess(binding.sandboxId, proc.id).catch(() => undefined);
  };

  const handleLine = (line: string): void => {
    const parsed = parseHarnessJsonLine(harness, line);
    if (result.needApproval || result.needInput) {
      if (parsed.harnessSessionId) result.harnessSessionId = parsed.harnessSessionId;
      if (parsed.finalText) result.finalText = parsed.finalText;
      if (parsed.steps.some((st) => st.kind === 'tool_call')) holdForAnswer();
      return;
    }
    if (parsed.harnessSessionId) result.harnessSessionId = parsed.harnessSessionId;
    for (const say of parsed.says ?? []) {
      if (say.needHuman || say.needApproval || say.fields) continue;
      ctx.say(say.text);
    }
    for (const st of parsed.steps) {
      if (st.kind === 'tool_call') {
        closeOpen(true);
        const icon = (st.icon ?? 'tool') as StepIcon;
        const label = CHIP_LABELS[icon] ?? CHIP_LABELS.tool;
        openStep = ctx.childStep({
          label: st.title,
          detail: st.detail,
          chip: { name: icon, label, icon, target: st.target ? `${st.title} ${st.target}` : st.title },
        });
        result.steps += 1;
      } else if (st.kind === 'error') {
        const detail = st.detail ? `${st.title}：${st.detail}` : st.title;
        closeOpen(false, detail);
        result.errors.push(detail);
        if (result.errors.length > 20) result.errors.shift();
      }
    }
    if (parsed.textDelta) result.finalText += parsed.textDelta;
    if (parsed.finalText) result.finalText = parsed.finalText;
    if (parsed.needHumanReason) {
      result.needHuman = parsed.needHumanReason;
      ctx.needHuman(parsed.needHumanReason);
    }
    if (parsed.needApproval || parsed.needInput) {
      // One question at a time: an approval first, the form can be asked for again.
      if (parsed.needApproval) result.needApproval = parsed.needApproval;
      else result.needInput = parsed.needInput;
      closeOpen(true);
      graceTimer = setTimeout(holdForAnswer, input.approvalGraceMs ?? APPROVAL_GRACE_MS);
    }
    if (parsed.errorMessage) result.errors.push(parsed.errorMessage);
  };

  let buf = '';
  try {
    result.exitCode = await sandbox.followProcessLogs(
      binding.sandboxId,
      proc.id,
      (ev) => {
        if (ev.type !== 'stdout' || !ev.data) return;
        buf += ev.data;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          handleLine(line);
        }
      },
      ctx.signal,
    );
    if (buf.trim()) handleLine(buf);
    closeOpen(result.exitCode === 0 || result.exitCode === null);
  } catch (err) {
    closeOpen(false);
    if (!ctx.signal.aborted) throw err;
    result.stopped = true;
  } finally {
    if (graceTimer) clearTimeout(graceTimer);
    ctx.signal.removeEventListener('abort', onAbort);
    binding.setRunning(null);
  }
  return result;
}
