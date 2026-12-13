import type {
  FindingSeverity,
  HarnessKind,
  QaCase,
  QaFinding,
  QaReport,
  QaStatus,
  TimelineStep,
} from '../types.js';

export interface HarnessCommandInput {
  harness: HarnessKind;
  prompt: string;
  model?: string;
  harnessSessionId?: string;
}

export interface ParsedHarnessChunk {
  harnessSessionId?: string;
  steps: Omit<TimelineStep, 'id' | 'timestamp'>[];
  textDelta?: string;
  finalText?: string;
  needHumanReason?: string;
  errorMessage?: string;
}

export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export function buildPromptWithContext(prompt: string, targetUrl?: string): string {
  const trimmed = prompt.trim();
  const cleanUrl = (targetUrl ?? '').trim();
  if (!cleanUrl || trimmed.includes(cleanUrl)) {
    // A prompt that starts with "-" would be parsed as a CLI flag by the harness.
    return trimmed.startsWith('-') ? `任务要求：${trimmed}` : trimmed;
  }
  return `目标测试地址：${cleanUrl}\n\n任务要求：${trimmed}`;
}

export function buildHarnessCommand(input: HarnessCommandInput): string {
  const parts: string[] = [];
  const model = input.model?.trim();
  const sid = input.harnessSessionId?.trim();

  if (input.harness === 'claude') {
    parts.push('claude', '-p', '--dangerously-skip-permissions', '--output-format', 'stream-json', '--verbose');
    if (sid) parts.push('--resume', shellQuote(sid));
    if (model) parts.push('--model', shellQuote(model));
    parts.push(shellQuote(input.prompt));
    return parts.join(' ');
  }

  if (input.harness === 'codex') {
    parts.push('codex', 'exec', '--skip-git-repo-check', '--json');
    if (model) parts.push('-m', shellQuote(model));
    if (sid) {
      parts.push('resume', shellQuote(sid));
    }
    parts.push(shellQuote(input.prompt));
    return parts.join(' ');
  }

  // opencode
  parts.push('opencode', 'run', '--format', 'json');
  if (model) {
    const qualified = model.includes('magpie/') ? model : `magpie/${model}`;
    parts.push('-m', shellQuote(qualified));
  }
  if (sid) parts.push('-s', shellQuote(sid));
  parts.push(shellQuote(input.prompt));
  return parts.join(' ');
}

const NEED_HUMAN_RE = /^\s*\[NEED_HUMAN\]\s*(.+?)\s*$/m;

export function extractNeedHuman(text: string): string | null {
  const match = NEED_HUMAN_RE.exec(text);
  return match?.[1]?.trim() || null;
}

function summarizeToolCall(name: string, input: unknown): { title: string; detail?: string } {
  if (input && typeof input === 'object') {
    const rec = input as Record<string, unknown>;
    if (typeof rec.command === 'string') {
      return { title: summarizeCommandTitle(rec.command), detail: truncate(rec.command, 400) };
    }
    if (typeof rec.file_path === 'string') {
      return { title: `${name} ${rec.file_path}` };
    }
    if (typeof rec.path === 'string') {
      return { title: `${name} ${rec.path}` };
    }
  }
  return { title: `调用工具：${name}` };
}

function summarizeCommandTitle(command: string): string {
  const cmd = command.trim();
  if (cmd.startsWith('qa-browser goto')) return '打开测试页面';
  if (cmd.startsWith('qa-browser snapshot')) return '读取页面元素结构';
  if (cmd.startsWith('qa-browser click')) return '点击页面元素';
  if (cmd.startsWith('qa-browser type')) return '输入表单内容';
  if (cmd.startsWith('qa-browser screenshot')) return '保存页面截图';
  if (cmd.startsWith('qa-browser eval')) return '执行页面脚本检查';
  if (cmd.startsWith('qa-browser scroll')) return '滚动页面';
  if (cmd.startsWith('qa-browser press')) return '模拟按键操作';
  return `执行命令：${truncate(cmd, 60)}`;
}

function truncate(s: string, maxLen: number): string {
  return s.length <= maxLen ? s : `${s.slice(0, maxLen)}…`;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

export function parseHarnessJsonLine(harness: HarnessKind, rawLine: string): ParsedHarnessChunk {
  const line = rawLine.trim();
  if (!line) return { steps: [] };

  let obj: Record<string, unknown> | null = null;
  if (line.startsWith('{')) {
    try {
      obj = asRecord(JSON.parse(line));
    } catch {
      obj = null;
    }
  }

  if (!obj) {
    const needHuman = extractNeedHuman(line);
    return {
      steps: [],
      needHumanReason: needHuman ?? undefined,
    };
  }

  if (harness === 'claude') {
    return parseClaudeEvent(obj);
  }
  if (harness === 'codex') {
    return parseCodexEvent(obj);
  }
  return parseOpenCodeEvent(obj);
}

function parseClaudeEvent(obj: Record<string, unknown>): ParsedHarnessChunk {
  const out: ParsedHarnessChunk = { steps: [] };
  if (typeof obj.session_id === 'string' && obj.session_id) {
    out.harnessSessionId = obj.session_id;
  }

  const eventType = obj.type;
  if (eventType === 'assistant') {
    const msg = asRecord(obj.message);
    const content = Array.isArray(msg?.content) ? msg.content : [];
    for (const block of content) {
      const b = asRecord(block);
      if (!b) continue;
      if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
        out.steps.push({ kind: 'thinking', title: '分析页面与制定步骤', detail: truncate(b.thinking.trim(), 320) });
      } else if (b.type === 'tool_use' && typeof b.name === 'string') {
        const summary = summarizeToolCall(b.name, b.input);
        out.steps.push({ kind: 'tool_call', title: summary.title, detail: summary.detail });
      } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        out.textDelta = (out.textDelta ?? '') + b.text;
        const reason = extractNeedHuman(b.text);
        if (reason) out.needHumanReason = reason;
      }
    }
  } else if (eventType === 'user') {
    const msg = asRecord(obj.message);
    const content = Array.isArray(msg?.content) ? msg.content : [];
    for (const block of content) {
      const b = asRecord(block);
      if (!b || b.type !== 'tool_result') continue;
      const isErr = b.is_error === true;
      const text =
        typeof b.content === 'string'
          ? b.content
          : Array.isArray(b.content)
            ? b.content
                .map((c) => {
                  const rec = asRecord(c);
                  return typeof rec?.text === 'string' ? rec.text : '';
                })
                .filter(Boolean)
                .join('\n')
            : '';
      if (isErr && text) {
        out.steps.push({ kind: 'error', title: '工具执行返回错误', detail: truncate(text.trim(), 280) });
      }
    }
  } else if (eventType === 'result') {
    if (typeof obj.result === 'string' && obj.result.trim()) {
      out.finalText = obj.result.trim();
      const reason = extractNeedHuman(out.finalText);
      if (reason) out.needHumanReason = reason;
    }
    if (obj.is_error === true) {
      out.errorMessage = typeof obj.result === 'string' ? obj.result : 'Claude Code 执行失败';
    }
  }
  return out;
}

function parseCodexEvent(obj: Record<string, unknown>): ParsedHarnessChunk {
  const out: ParsedHarnessChunk = { steps: [] };
  if (typeof obj.thread_id === 'string' && obj.thread_id) {
    out.harnessSessionId = obj.thread_id;
  }
  if (typeof obj.session_id === 'string' && obj.session_id) {
    out.harnessSessionId = obj.session_id;
  }

  const eventType = obj.type;
  if (eventType === 'item.completed' || eventType === 'item.started') {
    const item = asRecord(obj.item);
    const itemType = item?.type;
    if (itemType === 'command_execution' && typeof item?.command === 'string') {
      if (eventType === 'item.started') {
        out.steps.push({
          kind: 'tool_call',
          title: summarizeCommandTitle(item.command),
          detail: truncate(item.command, 400),
        });
      } else if (typeof item.exit_code === 'number' && item.exit_code !== 0) {
        out.steps.push({
          kind: 'error',
          title: `命令退出码 ${item.exit_code}`,
          detail: truncate(String(item.aggregated_output ?? item.command), 280),
        });
      }
    } else if (itemType === 'reasoning' && typeof item?.text === 'string' && item.text.trim()) {
      out.steps.push({ kind: 'thinking', title: '思考中', detail: truncate(item.text.trim(), 320) });
    } else if (itemType === 'agent_message' && typeof item?.text === 'string' && item.text.trim()) {
      out.finalText = item.text.trim();
      const reason = extractNeedHuman(out.finalText);
      if (reason) out.needHumanReason = reason;
    }
  } else if (eventType === 'error' && typeof obj.message === 'string') {
    out.errorMessage = obj.message;
  }
  return out;
}

function parseOpenCodeEvent(obj: Record<string, unknown>): ParsedHarnessChunk {
  const out: ParsedHarnessChunk = { steps: [] };
  if (typeof obj.sessionID === 'string' && obj.sessionID) {
    out.harnessSessionId = obj.sessionID;
  }

  const eventType = obj.type;
  const part = asRecord(obj.part);
  if (eventType === 'text' && typeof part?.text === 'string' && part.text.trim()) {
    out.textDelta = part.text;
    const reason = extractNeedHuman(part.text);
    if (reason) out.needHumanReason = reason;
  } else if (eventType === 'tool_use' && part) {
    const toolName = typeof part.tool === 'string' ? part.tool : 'tool';
    const state = asRecord(part.state);
    const summary = summarizeToolCall(toolName, state?.input);
    out.steps.push({ kind: 'tool_call', title: summary.title, detail: summary.detail });
  } else if (eventType === 'error') {
    const err = asRecord(obj.error);
    out.errorMessage = typeof err?.message === 'string' ? err.message : 'OpenCode 执行失败';
  }
  return out;
}

export function sanitizeArtifactPath(relPath: string): string | null {
  const cleaned = relPath.trim().replace(/^\/+/, '').replace(/^workspace\//, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('\\')) return null;
  const segments = cleaned.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return segments.join('/');
}

const VALID_QA_STATUS = new Set<QaStatus>(['passed', 'failed', 'needs_human', 'partial']);
const VALID_CASE_STATUS = new Set<QaCase['status']>(['passed', 'failed', 'skipped', 'blocked']);
const VALID_SEVERITY = new Set<FindingSeverity>(['critical', 'high', 'medium', 'low', 'info']);

export function normalizeQaReport(raw: unknown): QaReport | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const status: QaStatus = VALID_QA_STATUS.has(rec.status as QaStatus)
    ? (rec.status as QaStatus)
    : 'partial';

  const rawCases = Array.isArray(rec.cases) ? rec.cases : [];
  const cases: QaCase[] = [];
  for (const item of rawCases) {
    const c = asRecord(item);
    if (!c || typeof c.name !== 'string') continue;
    const shot = typeof c.screenshot === 'string' ? sanitizeArtifactPath(c.screenshot) ?? undefined : undefined;
    cases.push({
      name: c.name,
      status: VALID_CASE_STATUS.has(c.status as QaCase['status']) ? (c.status as QaCase['status']) : 'passed',
      detail: typeof c.detail === 'string' ? c.detail : '',
      screenshot: shot,
    });
  }

  const rawFindings = Array.isArray(rec.findings) ? rec.findings : [];
  const findings: QaFinding[] = [];
  for (const item of rawFindings) {
    const f = asRecord(item);
    if (!f || typeof f.title !== 'string') continue;
    const shot = typeof f.screenshot === 'string' ? sanitizeArtifactPath(f.screenshot) ?? undefined : undefined;
    findings.push({
      severity: VALID_SEVERITY.has(f.severity as FindingSeverity) ? (f.severity as FindingSeverity) : 'medium',
      title: f.title,
      detail: typeof f.detail === 'string' ? f.detail : '',
      screenshot: shot,
    });
  }

  const rawArtifacts = Array.isArray(rec.artifacts) ? rec.artifacts : [];
  const artifacts: string[] = [];
  for (const a of rawArtifacts) {
    if (typeof a !== 'string') continue;
    const safe = sanitizeArtifactPath(a);
    if (safe && !artifacts.includes(safe)) artifacts.push(safe);
  }

  return {
    title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : '自动化 QA 报告',
    target_url: typeof rec.target_url === 'string' ? rec.target_url.trim() : '',
    status,
    summary: typeof rec.summary === 'string' ? rec.summary.trim() : '',
    generated_at: typeof rec.generated_at === 'string' ? rec.generated_at : new Date().toISOString(),
    cases,
    findings,
    artifacts,
  };
}
