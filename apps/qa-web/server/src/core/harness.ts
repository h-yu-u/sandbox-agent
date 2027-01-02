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
  /** What the sub-agent wants the user to approve (`agent-say --need-approval`). */
  needApproval?: string;
  /** What the sub-agent wants the user to fill in (`agent-say --need-input`). */
  needInput?: InputAsk;
  errorMessage?: string;
  /** Lines the sub-agent said with `agent-say`, in order. */
  says?: AgentSay[];
}

/** One value the user fills in on a card. */
export interface InputField {
  /** How the sub-agent refers to the value. */
  name: string;
  label: string;
  type: 'text' | 'password' | 'code' | 'select';
  hint?: string;
  /** For `select`. */
  options?: string[];
}

export interface InputAsk {
  summary: string;
  fields: InputField[];
}

/** One `agent-say` call: a sentence for the user, or a request for a human, for approval or for values. */
export interface AgentSay {
  text: string;
  needHuman: boolean;
  needApproval?: boolean;
  /** Set for `--need-input`. */
  fields?: InputField[];
}

const MAX_FIELDS = 6;
const FIELD_TYPES = new Set<string>(['text', 'password', 'code', 'select']);

/** Reads `--field` values: "name:label:type[:hint or options]". A model may get them slightly wrong, so this fills gaps instead of failing. */
export function parseInputFields(specs: string[], summary: string): InputField[] {
  const out: InputField[] = [];
  for (const spec of specs) {
    if (out.length >= MAX_FIELDS) break;
    const [rawName = '', rawLabel = '', rawType = '', ...rest] = spec.split(/[:：]/).map((p) => p.trim());
    let name = /^[A-Za-z][\w-]{0,31}$/.test(rawName) ? rawName : `value${out.length + 1}`;
    while (out.some((f) => f.name === name)) name += '_';
    const extra = rest.join(':').trim();
    const options = extra.split(/[,，]/).map((o) => o.trim()).filter(Boolean).slice(0, 30);
    let type = (FIELD_TYPES.has(rawType.toLowerCase()) ? rawType.toLowerCase() : 'text') as InputField['type'];
    if (type === 'select' && options.length === 0) type = 'text';
    const label = truncate(rawLabel || rawName || summary, 40);
    if (!label) continue;
    out.push({ name, label, type, ...(type === 'select' ? { options } : extra ? { hint: truncate(extra, 60) } : {}) });
  }
  return out.length ? out : [{ name: 'value', label: truncate(summary, 40), type: 'text' }];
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

/**
 * Splits a shell command into words, honouring single quotes, double quotes
 * and backslashes. Control operators (`&&`, `||`, `;`, `|`, newlines) become
 * their own words so callers can cut the command into simple commands. It is
 * a reader for display, not a shell: anything it cannot follow stays a word.
 */
export function shellWords(command: string): string[] {
  const words: string[] = [];
  let cur = '';
  let has = false;
  let i = 0;
  const push = (): void => {
    if (has) words.push(cur);
    cur = '';
    has = false;
  };
  while (i < command.length) {
    const ch = command[i];
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end < 0 ? command.length : end;
      cur += command.slice(i + 1, stop);
      has = true;
      i = stop + 1;
    } else if (ch === '"') {
      i += 1;
      while (i < command.length && command[i] !== '"') {
        if (command[i] === '\\' && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) {
          cur += command[i + 1];
          i += 2;
        } else {
          cur += command[i];
          i += 1;
        }
      }
      has = true;
      i += 1;
    } else if (ch === '\\' && i + 1 < command.length) {
      cur += command[i + 1];
      has = true;
      i += 2;
    } else if (ch === ' ' || ch === '\t') {
      push();
      i += 1;
    } else if (ch === '\n' || ch === ';') {
      push();
      words.push(ch === ';' ? ';' : '\n');
      i += 1;
    } else if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      push();
      words.push(ch + ch);
      i += 2;
    } else if (ch === '|') {
      push();
      words.push('|');
      i += 1;
    } else {
      cur += ch;
      has = true;
      i += 1;
    }
  }
  push();
  return words;
}

const CONTROL_WORDS = new Set(['&&', '||', ';', '|', '\n']);

/** Cuts a command into simple commands, unwrapping `bash -lc '<script>'` (as Codex runs them). */
export function simpleCommands(command: string, depth = 0): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  for (const w of shellWords(command)) {
    if (CONTROL_WORDS.has(w)) {
      if (cur.length) out.push(cur);
      cur = [];
    } else {
      cur.push(w);
    }
  }
  if (cur.length) out.push(cur);
  if (depth < 2) {
    const unwrapped: string[][] = [];
    for (const words of out) {
      const shell = words[0]?.split('/').pop() ?? '';
      if (['bash', 'sh', 'zsh'].includes(shell) && words.length === 3 && /^-\w*c$/.test(words[1])) {
        unwrapped.push(...simpleCommands(words[2], depth + 1));
      } else {
        unwrapped.push(words);
      }
    }
    return unwrapped;
  }
  return out;
}

function isAgentSay(words: string[]): boolean {
  return (words[0]?.split('/').pop() ?? '') === 'agent-say';
}

function parseAgentSayWords(words: string[]): AgentSay | null {
  let needHuman = false;
  let needApproval = false;
  let needInput = false;
  const fields: string[] = [];
  const rest: string[] = [];
  for (let i = 1; i < words.length; i += 1) {
    const w = words[i];
    if (w === '--need-human') needHuman = true;
    else if (w === '--need-approval') needApproval = true;
    else if (w === '--need-input') needInput = true;
    else if (w === '--field') fields.push(words[(i += 1)] ?? '');
    else if (w.startsWith('--field=')) fields.push(w.slice('--field='.length));
    else rest.push(w);
  }
  const text = truncate(rest.join(' ').trim(), 200);
  if (!text) return null;
  return { text, needHuman, ...(needApproval ? { needApproval } : {}), ...(needInput ? { fields: parseInputFields(fields, text) } : {}) };
}

/**
 * Reads a shell command for `agent-say` calls. `says` are the sentences in
 * order; `rest` is the command without them (empty when it was only
 * agent-say), so the caller can still show the real work as a step.
 */
export function extractAgentSays(command: string): { says: AgentSay[]; rest: string } {
  const says: AgentSay[] = [];
  const rest: string[] = [];
  for (const words of simpleCommands(command)) {
    if (isAgentSay(words)) {
      const say = parseAgentSayWords(words);
      if (say) says.push(say);
    } else {
      rest.push(words.join(' '));
    }
  }
  return { says, rest: says.length ? rest.join(' && ') : command };
}

export type StepIcon = 'browser' | 'terminal' | 'file' | 'search' | 'tool';

export interface CommandView {
  title: string;
  icon: StepIcon;
  /** What the step acts on, for the status card's tool chip (a host, a ref, a file). */
  target?: string;
}

function flagValue(words: string[], flag: string): string | undefined {
  const i = words.indexOf(flag);
  return i >= 0 && i + 1 < words.length ? words[i + 1] : undefined;
}

function shortUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const p = u.pathname === '/' ? '' : u.pathname;
    return truncate(`${u.host}${p}`, 48);
  } catch {
    return truncate(raw, 48);
  }
}

function describeQaBrowser(words: string[]): CommandView {
  const [sub, sub2] = [words[1] ?? '', words[2] ?? ''];
  const ref = flagValue(words, '--ref');
  const view = (title: string, target?: string): CommandView => ({ title, icon: 'browser', target });
  switch (sub) {
    case 'goto':
      return view('打开测试页面', words[2] ? shortUrl(words[2]) : undefined);
    case 'snapshot':
      return view('读取页面元素结构');
    case 'click':
      return view('点击页面元素', ref);
    case 'type':
      return view('输入表单内容', ref);
    case 'screenshot':
      return view('保存页面截图', words[2]?.split('/').pop());
    case 'eval':
      return view('执行页面脚本检查');
    case 'scroll':
      return view('滚动页面');
    case 'press':
      return view('模拟按键操作', words[2]);
    case 'idle':
      return view('等待页面稳定');
    case 'env':
      return view('设置测试环境');
    case 'network':
      return view('查看接口 Mock 状态');
    case 'replay':
      return view('回放录制的用例');
    case 'record':
      if (sub2 === 'start') return view('开始录制用例', words[3]);
      if (sub2 === 'stop') return view('保存录制的用例');
      return view('查看录制状态');
    case 'agent':
      if (sub2 === 'status') return view('检查组件桥接');
      if (sub2 === 'snapshot') return view('读取组件列表');
      if (sub2 === 'query') return view('查找页面组件');
      if (sub2 === 'act') return view('操作页面组件', ref);
      return view('调用组件桥接');
    default:
      return view('操作浏览器');
  }
}

/** A step title and chip for a shell command, as the user should read it. */
export function describeCommand(command: string): CommandView {
  const cmds = simpleCommands(command.trim()).filter((w) => !isAgentSay(w) && w[0] !== 'cd');
  const words = cmds.find((w) => w[0] === 'qa-browser' || (w[0] === 'sandboxd' && w[1] === 'replay')) ?? cmds[0];
  if (!words || words.length === 0) return { title: `执行命令：${truncate(command.trim(), 60)}`, icon: 'terminal' };
  if (words[0] === 'qa-browser') return describeQaBrowser(words);
  if (words[0] === 'sandboxd' && words[1] === 'replay') return { title: '回放录制的用例', icon: 'browser' };
  return { title: `执行命令：${truncate(words.join(' '), 60)}`, icon: 'terminal' };
}

function basename(p: string): string {
  return p.split('/').filter(Boolean).pop() ?? p;
}

/** Title and chip for one harness tool call (Claude Code's Bash/Read/Edit…, OpenCode's bash/read…). */
export function describeToolCall(name: string, input: unknown): CommandView & { detail?: string } {
  const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const lower = name.toLowerCase();
  if (typeof rec.command === 'string') {
    return { ...describeCommand(rec.command), detail: truncate(rec.command, 400) };
  }
  const file =
    typeof rec.file_path === 'string' ? rec.file_path : typeof rec.filePath === 'string' ? rec.filePath : undefined;
  if (file || typeof rec.path === 'string') {
    const p = file ?? String(rec.path);
    const verb = /write/.test(lower) ? '写入' : /edit/.test(lower) ? '修改' : /read/.test(lower) ? '读取' : name;
    if (/grep|glob|search/.test(lower)) {
      return { title: `搜索 ${basename(p)}`, icon: 'search', target: basename(p) };
    }
    return { title: `${verb} ${basename(p)}`, icon: 'file', target: basename(p) };
  }
  if (/grep|glob|search/.test(lower) && typeof rec.pattern === 'string') {
    return { title: `搜索 ${truncate(rec.pattern, 40)}`, icon: 'search', target: truncate(rec.pattern, 40) };
  }
  if (/todo/.test(lower)) return { title: '更新待办清单', icon: 'tool' };
  return { title: `调用工具：${name}`, icon: 'tool' };
}

/**
 * Adds one harness tool call to `out`: `agent-say` calls become says (and a
 * need-human request), the rest of the command becomes a step.
 */
function addToolCall(out: ParsedHarnessChunk, name: string, input: unknown): void {
  const rec = asRecord(input);
  if (rec && typeof rec.command === 'string') {
    const { says, rest } = extractAgentSays(rec.command);
    if (says.length) {
      out.says = [...(out.says ?? []), ...says];
      for (const say of says) {
        if (say.needHuman) out.needHumanReason = say.text;
        if (say.needApproval) out.needApproval = say.text;
        if (say.fields) out.needInput = { summary: say.text, fields: say.fields };
      }
      if (!rest.trim()) return;
      const view = describeCommand(rest);
      out.steps.push({ kind: 'tool_call', title: view.title, detail: truncate(rec.command, 400), icon: view.icon, target: view.target });
      return;
    }
  }
  const view = describeToolCall(name, input);
  out.steps.push({ kind: 'tool_call', title: view.title, detail: view.detail, icon: view.icon, target: view.target });
}

export function truncate(s: string, maxLen: number): string {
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
        addToolCall(out, b.name, b.input);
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
        addToolCall(out, 'shell', { command: item.command });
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
    addToolCall(out, toolName, state?.input);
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
