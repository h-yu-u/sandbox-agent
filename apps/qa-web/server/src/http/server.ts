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
import type { SandboxClient } from '../services/sandboxClient.js';
import type { SessionStore } from '../services/sessionStore.js';
import type { ChatMessage, HarnessKind, QaReport, QaSession, StreamEvent, TimelineStep } from '../types.js';

const VALID_HARNESSES = new Set<HarnessKind>(['claude', 'codex', 'opencode']);

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res: http.ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1_000_000) {
      throw new Error('Request body too large');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf-8').trim();
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function guessContentType(relPath: string, fallback: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.md') || lower.endsWith('.txt') || lower.endsWith('.ts') || lower.endsWith('.js')) {
    return 'text/plain; charset=utf-8';
  }
  return fallback;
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

export function createQaServer(
  cfg: AppConfig,
  sandbox: SandboxClient,
  store: SessionStore,
): http.Server {
  const activeAbort = new Map<string, AbortController>();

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
    store.set(session);
    return { report, artifacts };
  }

  return http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlObj = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = urlObj.pathname;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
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
            : targetUrl || `QA 会话 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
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
        res.writeHead(200, {
          'Content-Type': guessContentType(safe, file.contentType),
          'Cache-Control': 'no-cache',
        });
        res.end(file.bytes);
        return;
      }

      if (method === 'POST' && rest === '/stop') {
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

      if (method === 'POST' && rest === '/chat') {
        if (session.runningProcessId) {
          sendError(res, 409, 'A QA task is already running in this session');
          return;
        }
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

        const proc = await sandbox.startProcess(session.sandboxId, cmd, `qa-${harness}`);
        session.runningProcessId = proc.id;
        store.set(session);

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
          const refreshed = await refreshReportAndArtifacts(session);
          writeSse(res, {
            type: 'report_ready',
            report: refreshed.report,
            artifacts: refreshed.artifacts,
          });
          writeSse(res, { type: 'done', exitCode, status: assistantMsg.status });
          store.set(session);
          res.end();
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
}
