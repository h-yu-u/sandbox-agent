// Replay support: reads the cases that `qa-browser record` saved and the
// reports that `sandboxd replay` wrote under /workspace/.sandbox/replay, and
// builds the command that replays cases. Everything read from the sandbox is
// untrusted, so it is normalized into small view types here.
import { shellQuote, sanitizeArtifactPath } from './harness.js';
import type { ReplayCaseInfo, ReplayReportView, ReplayRunView, ReplayStepView } from '../types.js';

export const REPLAY_DIR = '.sandbox/replay';
export const CASE_DIR = `${REPLAY_DIR}/cases`;
export const REPORT_DIR = `${REPLAY_DIR}/reports`;

/** Case names as sandboxd accepts them. */
export const CASE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Report files as `sandboxd replay` names them (plus the ones the BFF picks). */
export const REPORT_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/;

export type ReplayMode = 'semantic' | 'interactive';

export interface ReplayRunInput {
  cases: string[];
  repeat: number;
  mode: ReplayMode;
  strict: boolean;
  reportFile: string;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function str(v: unknown, max = 2000): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Parses the replay request body; returns an error message for bad input. */
export function parseReplayRequest(body: Record<string, unknown>, now = new Date()): ReplayRunInput | string {
  const cases: string[] = [];
  if (body.cases !== undefined) {
    if (!Array.isArray(body.cases)) return 'cases must be an array of case names';
    for (const c of body.cases) {
      if (typeof c !== 'string' || !CASE_NAME.test(c)) return `invalid case name: ${String(c)}`;
      if (!cases.includes(c)) cases.push(c);
    }
  }
  const repeatRaw = body.repeat === undefined ? 1 : Number(body.repeat);
  if (!Number.isInteger(repeatRaw) || repeatRaw < 1 || repeatRaw > 20) return 'repeat must be 1-20';
  const mode = body.mode === undefined ? 'semantic' : body.mode;
  if (mode !== 'semantic' && mode !== 'interactive') return 'mode must be semantic or interactive';
  const strict = body.strict === undefined ? true : body.strict === true;
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return { cases, repeat: repeatRaw, mode, strict, reportFile: `${stamp}-studio.json` };
}

/** The shell command that replays the chosen cases (all cases when none). */
export function buildReplayCommand(input: ReplayRunInput): string {
  const parts = [
    'sandboxd',
    'replay',
    '-repeat',
    String(input.repeat),
    '-mode',
    input.mode,
    `-strict=${input.strict}`,
    '-out',
    `${REPORT_DIR}/${input.reportFile}`,
  ];
  if (input.cases.length === 0) {
    parts.push(CASE_DIR);
  } else {
    for (const c of input.cases) parts.push(`${CASE_DIR}/${c}.json`);
  }
  return parts.map(shellQuote).join(' ');
}

/** Summarizes a case file. The name is the file's, which is what replay selects by. */
export function summarizeCase(file: string, raw: unknown): ReplayCaseInfo | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const name = file.replace(/\.json$/, '');
  const steps = Array.isArray(rec.steps) ? rec.steps : [];
  const env = asRecord(rec.env);
  const net = asRecord(env?.network);
  const labels: string[] = [];
  for (const s of steps.slice(0, 50)) {
    const st = asRecord(s);
    if (!st) continue;
    const label = str(st.label, 60) || str(st.ref, 60);
    const action = str(st.action, 40);
    labels.push(label ? `${label} · ${action}` : action);
  }
  return {
    name,
    file,
    url: str(asRecord(rec.app)?.url, 500),
    stepCount: steps.length,
    steps: labels,
    networkMode: str(net?.mode, 40) || 'live',
    clock: str(env?.clock, 40),
    created: str(rec.created, 40),
  };
}

function normalizeStep(raw: unknown): ReplayStepView | null {
  const s = asRecord(raw);
  if (!s) return null;
  const misses = Array.isArray(s.network_misses) ? s.network_misses : [];
  return {
    index: num(s.index),
    ref: str(s.ref, 200),
    action: str(s.action, 100),
    mode: str(s.mode, 20),
    ok: s.ok === true,
    error: str(s.error),
    durationMs: num(s.duration_ms),
    misses: misses
      .map((m) => asRecord(m))
      .filter((m): m is Record<string, unknown> => m !== null)
      .map((m) => `${str(m.method, 10)} ${str(m.url, 500)}`),
  };
}

function normalizeRun(raw: unknown): ReplayRunView | null {
  const r = asRecord(raw);
  if (!r) return null;
  const steps = (Array.isArray(r.steps) ? r.steps : [])
    .map(normalizeStep)
    .filter((s): s is ReplayStepView => s !== null);
  const net = asRecord(r.network);
  const netMisses = Array.isArray(net?.misses) ? net!.misses : [];
  const shot = str(r.screenshot, 1000);
  return {
    case: str(r.case, 128),
    run: num(r.run),
    ok: r.ok === true,
    error: str(r.error),
    durationMs: num(r.duration_ms),
    started: str(r.started, 40),
    screenshot: shot ? sanitizeArtifactPath(shot) ?? undefined : undefined,
    steps,
    networkMode: str(asRecord(net?.config)?.mode, 40) || 'live',
    served: num(net?.served),
    misses: (netMisses as unknown[])
      .map((m) => asRecord(m))
      .filter((m): m is Record<string, unknown> => m !== null)
      .map((m) => `${str(m.method, 10)} ${str(m.url, 500)}`),
  };
}

/** Normalizes a report written by `sandboxd replay`. */
export function normalizeReplayReport(file: string, raw: unknown): ReplayReportView | null {
  const rec = asRecord(raw);
  if (!rec || !Array.isArray(rec.runs)) return null;
  const runs = rec.runs.map(normalizeRun).filter((r): r is ReplayRunView => r !== null);
  const summary = asRecord(rec.summary) ?? {};
  const cases = Object.entries(summary).map(([name, v]) => {
    const s = asRecord(v) ?? {};
    return { name: name.slice(0, 128), runs: num(s.runs), passed: num(s.passed), stable: s.stable !== false };
  });
  return {
    file,
    ok: rec.ok === true,
    mode: str(rec.mode, 20),
    strict: rec.strict !== false,
    repeat: num(rec.repeat),
    passed: num(rec.passed),
    failed: num(rec.failed),
    started: str(rec.started, 40),
    cases,
    runs,
  };
}
