import crypto from 'node:crypto';
import http from 'node:http';
import type { AppConfig } from '../config.js';
import {
  buildHarnessCommand,
  buildPromptWithContext,
  normalizeQaReport,
  parseHarnessJsonLine,
  sanitizeArtifactPath,
} from '../core/harness.js';
import {
  CASE_DIR,
  REPORT_DIR,
  REPORT_FILE,
  buildReplayCommand,
  normalizeReplayReport,
  parseReplayRequest,
  summarizeCase,
} from '../core/replay.js';
import type { AgentRouteHandler } from '../agent/http.js';
import type { SandboxClient } from '../services/sandboxClient.js';
import type { SessionStore } from '../services/sessionStore.js';
import { readJsonBody, sendError, sendJson } from './util.js';
import type {
  ChatMessage,
  HarnessKind,
  QaReport,
  QaSession,
  ReplayCaseInfo,
  ReplayOverview,
  ReplayReportView,
  StreamEvent,
  TimelineStep,
} from '../types.js';

const VALID_HARNESSES = new Set<HarnessKind>(['claude', 'codex', 'opencode']);

// Only images are rendered inline. Anything else an agent wrote (HTML, SVG,
// scripts) is served as a download so it can never run on the BFF's origin.
const INLINE_IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function artifactResponseHeaders(relPath: string): Record<string, string> {
  const lower = relPath.toLowerCase();
  const ext = lower.slice(lower.lastIndexOf('.'));
  const headers: Record<string, string> = {
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };
  const image = lower.includes('.') ? INLINE_IMAGE_TYPES[ext] : undefined;
  if (image) {
    headers['Content-Type'] = image;
  } else {
    const name = relPath.split('/').pop() ?? 'artifact';
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
  }
  return headers;
}

const UPLOAD_PATH = /^\/api\/conversations\/[^/?]+\/files(\?|$)/;

/**
 * Refuses requests that do not come from this app's UI: a Host header
 * outside the allowlist (DNS rebinding), an Origin outside the allowlist
 * (another site in the user's browser), a state-changing request that is not
 * JSON, or not plain bytes for an upload (a cross-site form post), or a
 * missing token when one is configured. Returns an error message, or null when
 * the request may proceed.
 */
export function checkRequestAccess(
  cfg: Pick<AppConfig, 'accessToken' | 'allowedOrigins' | 'allowedHosts'>,
  req: Pick<http.IncomingMessage, 'method' | 'headers'> & { url?: string },
): string | null {
  const host = (req.headers.host ?? '').toLowerCase();
  if (!cfg.allowedHosts.includes(host)) return 'Host not allowed';
  const origin = req.headers.origin;
  if (origin !== undefined && !cfg.allowedOrigins.includes(origin)) return 'Origin not allowed';
  const fetchSite = req.headers['sec-fetch-site'];
  if (origin === undefined && fetchSite === 'cross-site') return 'Cross-site request refused';
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    const ct = String(req.headers['content-type'] ?? '');
    const hasBody = req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0';
    // Types a form on another site cannot send. An upload is the file itself, so that one path takes bytes.
    const wanted = UPLOAD_PATH.test(req.url ?? '') ? 'application/octet-stream' : 'application/json';
    if ((hasBody || req.headers['transfer-encoding']) && !ct.toLowerCase().startsWith(wanted)) {
      return `Content-Type must be ${wanted}`;
    }
  }
  if (cfg.accessToken) {
    const auth = String(req.headers.authorization ?? '');
    const expected = `Bearer ${cfg.accessToken}`;
    const a = Buffer.from(auth);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return 'Unauthorized';
  }
  return null;
}

function writeSse(res: http.ServerResponse, event: StreamEvent): void {
  if (res.writableEnded) return;
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function pickInitialModel(harness: HarnessKind, models: QaSession['models']): string {
  const ids = models.map((m) => m.id);
  const prefs: Record<HarnessKind, string[]> = {
    claude: ['deepseek/deepseek-flash', 'claude/claude-sonnet', 'claude/'],
    codex: ['deepseek/deepseek-flash', 'codex/gpt-', 'codex/'],
    opencode: ['deepseek/deepseek-flash', 'deepseek/'],
  };
  for (const p of prefs[harness]) {
    const hit = ids.find((id) => id.startsWith(p));
    if (hit) return hit;
  }
  return ids[0] ?? 'deepseek/deepseek-flash';
}

/** Optional parts mounted beside the QA routes: the main agent's API and its hooks. */
export interface QaServerExtras {
  agentRoutes?: AgentRouteHandler;
  onSessionDeleted?(sessionId: string): void;
  onSessionStop?(sessionId: string): void;
}

export function createQaServer(
  cfg: AppConfig,
  sandbox: SandboxClient,
  store: SessionStore,
  extras: QaServerExtras = {},
): http.Server {
  const activeAbort = new Map<string, AbortController>();
  // Sessions with a chat between its 409 check and its end. Claimed
  // synchronously, before any await, so two requests cannot both start a run.
  const busy = new Set<string>();

  // Saves the session unless it was deleted meanwhile (a DELETE during a run
  // must not be undone by the run's own cleanup).
  function saveIfLive(session: QaSession): void {
    if (store.get(session.id) === session) store.set(session);
  }

  async function refreshReportAndArtifacts(session: QaSession): Promise<{
    report: QaReport | null;
    artifacts: string[];
  }> {
    let report: QaReport | null = session.report;
    const rawReport = await sandbox.readFileBytes(session.sandboxId, 'report.json');
    if (rawReport) {
      try {
        report = normalizeQaReport(JSON.parse(rawReport.bytes.toString('utf-8')));
      } catch {
        // ignore invalid partial JSON
      }
    }

    const entries = await sandbox.listFiles(session.sandboxId, 'artifacts', true);
    const artifacts: string[] = [];
    for (const e of entries) {
      if (e.is_dir) continue;
      const safe = sanitizeArtifactPath(e.path || `artifacts/${e.name}`);
      if (safe && !artifacts.includes(safe)) artifacts.push(safe);
    }
    if (report) {
      for (const a of report.artifacts) {
        if (!artifacts.includes(a)) artifacts.push(a);
      }
    }
    session.report = report;
    session.artifacts = artifacts;
    saveIfLive(session);
    return { report, artifacts };
  }

  async function readJsonFile(sandboxId: string, relPath: string): Promise<unknown> {
    const file = await sandbox.readFileBytes(sandboxId, relPath);
    if (!file) return null;
    try {
      return JSON.parse(file.bytes.toString('utf-8'));
    } catch {
      return null;
    }
  }

  // Cases saved by `qa-browser record` and reports written by `sandboxd
  // replay`, newest report first. `wanted` picks a report other than the
  // newest.
  async function loadReplayOverview(session: QaSession, wanted?: string): Promise<ReplayOverview> {
    const caseEntries = (await sandbox.listFiles(session.sandboxId, CASE_DIR, false))
      .filter((e) => !e.is_dir && REPORT_FILE.test(e.name))
      .map((e) => e.name)
      .sort()
      .slice(0, 100);
    const cases: ReplayCaseInfo[] = [];
    for (const name of caseEntries) {
      const info = summarizeCase(name, await readJsonFile(session.sandboxId, `${CASE_DIR}/${name}`));
      if (info) cases.push(info);
    }
    const reports = (await sandbox.listFiles(session.sandboxId, REPORT_DIR, false))
      .filter((e) => !e.is_dir && REPORT_FILE.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse()
      .slice(0, 50);
    const pick = wanted && reports.includes(wanted) ? wanted : reports[0];
    let report: ReplayReportView | null = null;
    if (pick) {
      report = normalizeReplayReport(pick, await readJsonFile(session.sandboxId, `${REPORT_DIR}/${pick}`));
    }
    return { cases, reports, report };
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlObj = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = urlObj.pathname;

    // No CORS headers: the UI reaches the BFF same-origin through vite's proxy,
    // so the browser keeps every other site from reading responses.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const denied = method === 'OPTIONS' ? 'CORS is not enabled' : checkRequestAccess(cfg, req);
    if (denied) {
      sendError(res, 403, denied);
      return;
    }

    try {
      if (method === 'GET' && pathname === '/api/health') {
        const managerOk = await sandbox.checkHealth();
        sendJson(res, 200, {
          status: 'ok',
          manager_reachable: managerOk,
          harness_image: cfg.harnessImage,
        });
        return;
      }

      if (extras.agentRoutes && (await extras.agentRoutes(req, res, urlObj))) {
        return;
      }

      if (method === 'GET' && pathname === '/api/sessions') {
        sendJson(res, 200, { sessions: store.list() });
        return;
      }

      if (method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const targetUrl = typeof body.targetUrl === 'string' ? body.targetUrl.trim() : '';
        const title =
          typeof body.title === 'string' && body.title.trim()
            ? body.title.trim()
            : targetUrl || '新会话';
        const harness: HarnessKind = VALID_HARNESSES.has(body.harness as HarnessKind)
          ? (body.harness as HarnessKind)
          : 'claude';

        const sb = await sandbox.createSandbox(cfg.harnessImage);
        await sandbox.waitSandboxReady(sb.id);
        const models = await sandbox.listModels(sb.id);
        const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
        const model = requestedModel || pickInitialModel(harness, models);

        const now = new Date().toISOString();
        const session: QaSession = {
          id: `qa_${crypto.randomBytes(6).toString('hex')}`,
          title,
          targetUrl,
          sandboxId: sb.id,
          vncUrl: sb.vnc_url,
          apiUrl: sb.api_url,
          ideUrl: sb.ide_url,
          previewUrl: sb.preview_url,
          harness,
          model,
          harnessSessions: {},
          models,
          messages: [],
          report: null,
          artifacts: [],
          runningProcessId: null,
          createdAt: now,
          updatedAt: now,
        };
        store.set(session);
        sendJson(res, 201, { session });
        return;
      }

      const sessionMatch = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(pathname);
      if (!sessionMatch) {
        sendError(res, 404, 'Not found');
        return;
      }

      const sessionId = decodeURIComponent(sessionMatch[1]);
      const rest = sessionMatch[2] ?? '';
      const session = store.get(sessionId);
      if (!session) {
        sendError(res, 404, `Session not found: ${sessionId}`);
        return;
      }

      if (method === 'GET' && rest === '') {
        await refreshReportAndArtifacts(session);
        sendJson(res, 200, { session });
        return;
      }

      if (method === 'PATCH' && rest === '') {
        const body = await readJsonBody(req);
        if (typeof body.title === 'string' && body.title.trim()) session.title = body.title.trim();
        if (typeof body.targetUrl === 'string') session.targetUrl = body.targetUrl.trim();
        if (VALID_HARNESSES.has(body.harness as HarnessKind)) session.harness = body.harness as HarnessKind;
        if (typeof body.model === 'string' && body.model.trim()) session.model = body.model.trim();
        store.set(session);
        sendJson(res, 200, { session });
        return;
      }

      if (method === 'DELETE' && rest === '') {
        extras.onSessionDeleted?.(sessionId);
        activeAbort.get(sessionId)?.abort();
        activeAbort.delete(sessionId);
        try {
          await sandbox.deleteSandbox(session.sandboxId);
        } catch {
          // sandbox might already be gone
        }
        store.delete(sessionId);
        sendJson(res, 200, { deleted: sessionId });
        return;
      }

      if (method === 'GET' && rest === '/report') {
        const data = await refreshReportAndArtifacts(session);
        sendJson(res, 200, data);
        return;
      }

      if (method === 'GET' && rest === '/files') {
        const entries = await sandbox.listFiles(session.sandboxId, '', true);
        sendJson(res, 200, { entries });
        return;
      }

      if (method === 'GET' && rest.startsWith('/artifacts/')) {
        const rawRel = decodeURIComponent(rest.slice('/artifacts/'.length));
        const safe = sanitizeArtifactPath(rawRel);
        if (!safe) {
          sendError(res, 400, 'Invalid artifact path');
          return;
        }
        const file = await sandbox.readFileBytes(session.sandboxId, safe);
        if (!file) {
          sendError(res, 404, 'Artifact not found');
          return;
        }
        res.writeHead(200, artifactResponseHeaders(safe));
        res.end(file.bytes);
        return;
      }

      if (method === 'POST' && rest === '/stop') {
        extras.onSessionStop?.(sessionId);
        const procId = session.runningProcessId;
        activeAbort.get(sessionId)?.abort();
        activeAbort.delete(sessionId);
        if (procId) {
          try {
            await sandbox.killProcess(session.sandboxId, procId);
          } catch {
            // process may have exited already
          }
        }
        session.runningProcessId = null;
        store.set(session);
        sendJson(res, 200, { stopped: true });
        return;
      }

      if (method === 'GET' && rest === '/replay') {
        const wanted = urlObj.searchParams.get('report') ?? undefined;
        sendJson(res, 200, await loadReplayOverview(session, wanted));
        return;
      }

      if (method === 'POST' && rest === '/replay') {
        if (session.runningProcessId || busy.has(sessionId)) {
          sendError(res, 409, 'A QA task is already running in this session');
          return;
        }
        busy.add(sessionId);
        try {
          await runReplay(req, res, session);
        } finally {
          busy.delete(sessionId);
        }
        return;
      }

      if (method === 'POST' && rest === '/chat') {
        if (session.runningProcessId || busy.has(sessionId)) {
          sendError(res, 409, 'A QA task is already running in this session');
          return;
        }
        busy.add(sessionId);
        try {
          await runChat(req, res, session);
        } finally {
          busy.delete(sessionId);
        }
        return;
      }

      sendError(res, 404, 'Not found');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Internal server error';
      console.error(`[qa-bff] ${method} ${pathname} error:`, msg);
      if (!res.headersSent) {
        sendError(res, 500, msg);
      } else if (!res.writableEnded) {
        writeSse(res, { type: 'error', message: msg });
        res.end();
      }
    }
  });

  // Replays saved cases with `sandboxd replay` and answers once it has
  // finished, with the new report. The run shows in the live browser, and
  // POST /stop ends it like a chat run.
  async function runReplay(req: http.IncomingMessage, res: http.ServerResponse, session: QaSession): Promise<void> {
    const sessionId = session.id;
    const input = parseReplayRequest(await readJsonBody(req));
    if (typeof input === 'string') {
      sendError(res, 400, input);
      return;
    }
    const proc = await sandbox.startProcess(session.sandboxId, buildReplayCommand(input), 'qa-replay');
    session.runningProcessId = proc.id;
    saveIfLive(session);
    const controller = new AbortController();
    activeAbort.set(sessionId, controller);
    let output = '';
    let exitCode: number | null = null;
    let stopped = false;
    try {
      exitCode = await sandbox.followProcessLogs(
        session.sandboxId,
        proc.id,
        (ev) => {
          if ((ev.type === 'stdout' || ev.type === 'stderr') && ev.data && output.length < 20_000) {
            output += ev.data;
          }
        },
        controller.signal,
      );
    } catch (err) {
      if (!controller.signal.aborted) throw err;
      stopped = true;
    } finally {
      activeAbort.delete(sessionId);
      session.runningProcessId = null;
      saveIfLive(session);
    }
    const overview = await loadReplayOverview(session, input.reportFile);
    const report = overview.report?.file === input.reportFile ? overview.report : null;
    sendJson(res, 200, { exitCode, stopped, output: output.slice(0, 20_000), report, overview });
  }

  async function runChat(req: http.IncomingMessage, res: http.ServerResponse, session: QaSession): Promise<void> {
    const sessionId = session.id;
    const body = await readJsonBody(req);
    const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!rawPrompt) {
      sendError(res, 400, 'prompt is required');
      return;
    }
    const harness: HarnessKind = VALID_HARNESSES.has(body.harness as HarnessKind)
      ? (body.harness as HarnessKind)
      : session.harness;
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : session.model;
    if (typeof body.targetUrl === 'string') {
      session.targetUrl = body.targetUrl.trim();
    }
    session.harness = harness;
    session.model = model;

    const now = new Date().toISOString();
    const userMsg: ChatMessage = {
      id: `msg_${crypto.randomBytes(5).toString('hex')}`,
      role: 'user',
      content: rawPrompt,
      harness,
      model,
      status: 'done',
      steps: [],
      createdAt: now,
    };
    const assistantMsg: ChatMessage = {
      id: `msg_${crypto.randomBytes(5).toString('hex')}`,
      role: 'assistant',
      content: '',
      harness,
      model,
      status: 'streaming',
      steps: [],
      createdAt: now,
    };
    session.messages.push(userMsg, assistantMsg);

    const promptForHarness = buildPromptWithContext(rawPrompt, session.targetUrl);
    const cmd = buildHarnessCommand({
      harness,
      prompt: promptForHarness,
      model,
      harnessSessionId: session.harnessSessions[harness],
    });

    // A report left by an earlier run must not be shown as this run's.
    await sandbox.deleteFile(session.sandboxId, 'report.json').catch(() => undefined);
    session.report = null;

    let proc: Awaited<ReturnType<SandboxClient['startProcess']>>;
    try {
      proc = await sandbox.startProcess(session.sandboxId, cmd, `qa-${harness}`);
    } catch (err) {
      assistantMsg.status = 'error';
      assistantMsg.content = `启动任务失败：${err instanceof Error ? err.message : String(err)}`;
      saveIfLive(session);
      throw err;
    }
    session.runningProcessId = proc.id;
    saveIfLive(session);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    writeSse(res, { type: 'message_start', messageId: assistantMsg.id, processId: proc.id });

    const controller = new AbortController();
    activeAbort.set(sessionId, controller);
    req.on('close', () => {
      // Keep process running only if stop wasn't requested; detach SSE stream cleanly.
    });

    let stdoutBuf = '';
    let stepCounter = 0;

    const handleLine = (line: string): void => {
      const parsed = parseHarnessJsonLine(harness, line);
      if (parsed.harnessSessionId && session.harnessSessions[harness] !== parsed.harnessSessionId) {
        session.harnessSessions[harness] = parsed.harnessSessionId;
        writeSse(res, {
          type: 'session',
          harness,
          harnessSessionId: parsed.harnessSessionId,
        });
      }
      for (const st of parsed.steps) {
        stepCounter += 1;
        const step: TimelineStep = {
          id: `${assistantMsg.id}_s${stepCounter}`,
          ...st,
          timestamp: new Date().toISOString(),
        };
        assistantMsg.steps.push(step);
        writeSse(res, { type: 'step', step });
      }
      for (const say of parsed.says ?? []) {
        if (say.needHuman) continue;
        stepCounter += 1;
        const step: TimelineStep = {
          id: `${assistantMsg.id}_s${stepCounter}`,
          kind: 'info',
          title: say.text,
          timestamp: new Date().toISOString(),
        };
        assistantMsg.steps.push(step);
        writeSse(res, { type: 'step', step });
      }
      if (parsed.textDelta) {
        assistantMsg.content += parsed.textDelta;
        writeSse(res, { type: 'text', text: parsed.textDelta });
      }
      if (parsed.finalText) {
        assistantMsg.content = parsed.finalText;
        writeSse(res, { type: 'text', text: parsed.finalText, replace: true });
      }
      if (parsed.needHumanReason) {
        assistantMsg.needHumanReason = parsed.needHumanReason;
        assistantMsg.status = 'needs_human';
        writeSse(res, { type: 'need_human', reason: parsed.needHumanReason });
      }
      if (parsed.errorMessage) {
        assistantMsg.status = 'error';
        writeSse(res, { type: 'error', message: parsed.errorMessage });
      }
    };

    let exitCode: number | null = null;
    try {
      exitCode = await sandbox.followProcessLogs(
        session.sandboxId,
        proc.id,
        (ev) => {
          if (ev.type === 'stdout' && ev.data) {
            stdoutBuf += ev.data;
            let nl: number;
            while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
              const line = stdoutBuf.slice(0, nl);
              stdoutBuf = stdoutBuf.slice(nl + 1);
              handleLine(line);
            }
          }
        },
        controller.signal,
      );
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf);
      }
      if (assistantMsg.status === 'streaming') {
        assistantMsg.status = exitCode === 0 || exitCode === null ? 'done' : 'error';
      }
    } catch (err) {
      if (controller.signal.aborted) {
        assistantMsg.status = 'stopped';
        if (!assistantMsg.content) assistantMsg.content = '任务已手动停止。';
      } else {
        assistantMsg.status = 'error';
        const msg = err instanceof Error ? err.message : String(err);
        writeSse(res, { type: 'error', message: msg });
      }
    } finally {
      activeAbort.delete(sessionId);
      session.runningProcessId = null;
      const refreshed =
        store.get(sessionId) === session
          ? await refreshReportAndArtifacts(session).catch(() => ({
              report: session.report,
              artifacts: session.artifacts,
            }))
          : { report: session.report, artifacts: session.artifacts };
      writeSse(res, {
        type: 'report_ready',
        report: refreshed.report,
        artifacts: refreshed.artifacts,
      });
      writeSse(res, { type: 'done', exitCode, status: assistantMsg.status });
      saveIfLive(session);
      res.end();
    }
  }

  return server;
}
