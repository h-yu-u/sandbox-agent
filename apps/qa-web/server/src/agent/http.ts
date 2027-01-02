// HTTP API of the main agent:
//   GET    /api/conversations                  list
//   POST   /api/conversations                  create (kind main or side)
//   GET    /api/conversations/{id}             messages, turns, the running turn, background work
//   DELETE /api/conversations/{id}
//   POST   /api/conversations/{id}/messages    send; starts a turn, or joins the running one
//   GET    /api/conversations/{id}/events      SSE, resumes with Last-Event-ID or ?after=
//   POST   /api/turns/{id}/stop                stop a turn
//   POST   /api/turns/{id}/background          move its sandbox work to the background
//   GET    /api/turns/{id}/steps               the turn's activity log
//   POST   /api/conversations/{id}/files?name= upload a file (the body is the file); send its id with a message
//   GET, DELETE /api/conversations/{id}/files/{fileId}   the original; take back one that was not sent
//   GET, POST /api/conversations/{id}/repos    its code repositories; fetch one: { url, branch?, token?, username? }
//   DELETE /api/conversations/{id}/repos/{repoId}
//   GET    /api/conversations/{id}/changes     what changed in each repository, with the diff
//   GET    /api/conversations/{id}/spec        the plan; POST { answers? } agrees to it and returns what to say; DELETE drops it
//   POST   /api/conversations/{id}/project     { projectId } sets it up from a project; the code follows over the events
//   GET, POST /api/projects                    saved sets of repositories { name, repos: [{ url, branch? }], targetUrl?, notes? }
//   DELETE /api/projects/{id}
//   GET    /api/git/connections                hosts with a saved token; DELETE /api/git/connections/{id}
//   GET    /api/inbox                          approvals, background work, memories, schedules
//   POST   /api/approvals/{id}                 { decision: approve | deny, note? }; a form takes
//                                              { decision: fill, values }, deny (skip) or manual
//   POST   /api/jobs/{id}/stop
//   GET, POST /api/memory, DELETE /api/memory/{id}
//   GET, POST /api/schedules, PATCH, DELETE /api/schedules/{id}, POST /api/schedules/{id}/run
//   GET    /api/models                         roles and listed models; ?probe=1 tests each role
import crypto from 'node:crypto';
import type http from 'node:http';
import { BodyTooLarge, readBytes, readJsonBody, sendError, sendJson } from '../http/util.js';
import type { QaSession } from '../types.js';
import type { ApprovalCenter } from './approvals.js';
import type { EventHub } from './events.js';
import { MAX_FILES_PER_MESSAGE, UploadError, attachment, formatSize, type FileService } from './files/service.js';
import type { GitConnections } from './git/connections.js';
import type { RepoService } from './git/service.js';
import type { JobManager } from './jobs.js';
import type { MemoryBook } from './memory.js';
import type { ModelRouter } from './model/router.js';
import type { AgentRuntime } from './runtime.js';
import type { ProjectBook } from './projects.js';
import type { Scheduler } from './scheduler.js';
import { agreedMessage, type SpecBook } from './spec.js';
import type { AgentStore } from './store.js';
import type { AgentEvent, Conversation } from './types.js';

export interface AgentRouteDeps {
  runtime: AgentRuntime;
  store: AgentStore;
  hub: EventHub;
  models: Pick<ModelRouter, 'roles' | 'listModels' | 'probe'>;
  jobs: JobManager;
  approvals: ApprovalCenter;
  memory: MemoryBook;
  scheduler: Scheduler;
  repos: RepoService;
  connections: GitConnections;
  files: FileService;
  specs: SpecBook;
  projects: ProjectBook;
  /** The QA session with this id, whose conversation is created on first use. */
  qaSession?(id: string): QaSession | undefined;
  /** Saves the target URL and sub-agent settings the UI sent with a message onto the QA session. */
  onMessage?(conv: Conversation, prefs: { targetUrl?: string; harness?: string; model?: string }): void;
  heartbeatMs?: number;
}

export type AgentRouteHandler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>;

function cleanPref(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() && v.length <= 200 ? v.trim() : undefined;
}

/** Pictures a browser can show without running anything. Every other file is a download. */
const SHOWN: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

function sendFile(res: http.ServerResponse, name: string, bytes: Buffer): void {
  const type = SHOWN[name.split('.').pop()?.toLowerCase() ?? ''];
  res.writeHead(200, {
    'Content-Type': type ?? 'application/octet-stream',
    'Content-Length': bytes.length,
    'Content-Disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, max-age=3600',
  });
  res.end(bytes);
}

export function createAgentRoutes(deps: AgentRouteDeps): AgentRouteHandler {
  const { runtime, store, hub, jobs, approvals, memory, scheduler } = deps;
  const heartbeatMs = deps.heartbeatMs ?? 15_000;

  /** The conversation, created for a QA session the first time it is used. */
  function conversation(id: string): Conversation | null {
    const existing = store.getConversation(id);
    if (existing) return existing;
    const session = deps.qaSession?.(id);
    if (!session) return null;
    return store.createConversation({ id, kind: 'side', title: session.title, qaSessionId: session.id });
  }

  function streamEvents(req: http.IncomingMessage, res: http.ServerResponse, conv: Conversation, url: URL): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const write = (ev: AgentEvent): void => {
      if (!res.writableEnded) res.write(`id: ${ev.id}\ndata: ${JSON.stringify(ev)}\n\n`);
    };
    res.write('retry: 2000\n\n');
    const header = req.headers['last-event-id'];
    const lastId = (typeof header === 'string' && header) || url.searchParams.get('after') || null;
    const sub = hub.subscribe(conv.id, lastId, write);
    if (sub.resync) {
      res.write(`id: ${hub.currentId(conv.id)}\ndata: ${JSON.stringify({ type: 'resync', conversationId: conv.id })}\n\n`);
    }
    for (const ev of sub.missed) write(ev);
    const beat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, heartbeatMs);
    const cleanup = (): void => {
      clearInterval(beat);
      sub.unsubscribe();
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  return async (req, res, url) => {
    const method = req.method ?? 'GET';
    const p = url.pathname;

    if (p === '/api/models' && method === 'GET') {
      const [providers, probe] = await Promise.all([
        deps.models.listModels(),
        url.searchParams.get('probe') === '1' ? deps.models.probe() : Promise.resolve(null),
      ]);
      sendJson(res, 200, { roles: deps.models.roles(), providers, probe });
      return true;
    }

    if (p === '/api/conversations') {
      if (method === 'GET') {
        sendJson(res, 200, { conversations: store.listConversations() });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const kind = body.kind === 'main' ? 'main' : 'side';
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 100) : kind === 'main' ? '主聊' : '旁聊';
        const conv = store.createConversation({ id: `conv_${crypto.randomBytes(6).toString('hex')}`, kind, title });
        sendJson(res, 201, { conversation: conv });
        return true;
      }
    }

    const convMatch = /^\/api\/conversations\/([^/]+)(?:(\/messages|\/events|\/repos|\/changes|\/files|\/spec|\/project)(?:\/([^/]+))?)?$/.exec(p);
    if (convMatch) {
      const id = decodeURIComponent(convMatch[1]);
      const sub = convMatch[2] ?? '';
      const item = convMatch[3] ? decodeURIComponent(convMatch[3]) : '';
      const conv = conversation(id);
      if (!conv) {
        sendError(res, 404, `Conversation not found: ${id}`);
        return true;
      }
      if (sub === '' && method === 'GET') {
        const live = runtime.runningTurn(conv.id);
        sendJson(res, 200, {
          conversation: conv,
          messages: store.listMessages(conv.id),
          turns: store.listTurns(conv.id),
          live: live ? { ...live, steps: store.listSteps(live.turnId) } : null,
          jobs: jobs.active(conv.id).filter((j) => j.background),
          approvals: store.listApprovals({ conversationId: conv.id, pending: true }),
          repos: deps.repos.list(conv.id),
          spec: deps.specs.get(conv.id),
          project: deps.projects.of(conv.id),
          lastEventId: hub.currentId(conv.id),
        });
        return true;
      }
      if (sub === '' && method === 'DELETE') {
        jobs.stopAll(conv.id);
        runtime.forget(conv.id);
        approvals.cancelAll(conv.id);
        store.deleteConversation(conv.id);
        sendJson(res, 200, { deleted: conv.id });
        return true;
      }
      if (sub === '/messages' && method === 'POST') {
        const body = await readJsonBody(req);
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        const ids = Array.isArray(body.attachments) ? body.attachments.slice(0, MAX_FILES_PER_MESSAGE + 1) : [];
        if (!content && !ids.length) {
          sendError(res, 400, 'content is required');
          return true;
        }
        if (ids.length > MAX_FILES_PER_MESSAGE) {
          sendError(res, 400, `一条消息最多带 ${MAX_FILES_PER_MESSAGE} 个文件`);
          return true;
        }
        const files = ids.map((f) => (typeof f === 'string' ? deps.files.get(conv.id, f) : null));
        if (!files.every((f) => f !== null)) {
          sendError(res, 400, '有文件找不到了，重新传一次');
          return true;
        }
        if (content.length > 20_000) {
          sendError(res, 400, 'content is too long');
          return true;
        }
        const prefs = { harness: cleanPref(body.harness), model: cleanPref(body.model) };
        deps.onMessage?.(conv, { ...prefs, ...(typeof body.targetUrl === 'string' ? { targetUrl: body.targetUrl.trim() } : {}) });
        const posted = runtime.postMessage(conv.id, content, prefs, cleanPref(body.clientId), files.map(attachment));
        posted.done.catch((err) => console.error('[agent] turn failed:', err));
        sendJson(res, 202, { turnId: posted.turnId, userMessageId: posted.userMessageId, interjected: posted.interjected });
        return true;
      }
      if (sub === '/files') {
        const file = item ? deps.files.get(conv.id, item) : null;
        if (item && !file) {
          sendError(res, 404, '文件找不到了');
          return true;
        }
        try {
          if (!file && method === 'POST') {
            const bytes = await readBytes(req, deps.files.maxBytes);
            sendJson(res, 201, { file: attachment(await deps.files.add(conv, url.searchParams.get('name') ?? '', bytes)) });
            return true;
          }
          if (file && method === 'GET') {
            const bytes = await deps.files.bytes(file);
            if (!bytes) sendError(res, 404, '沙箱里已经没有这个文件了');
            else sendFile(res, file.name, bytes);
            return true;
          }
          if (file && method === 'DELETE') {
            await deps.files.remove(file);
            sendJson(res, 200, { deleted: file.id });
            return true;
          }
        } catch (err) {
          if (err instanceof BodyTooLarge) sendError(res, 413, `文件太大，最多 ${formatSize(deps.files.maxBytes)}`);
          else if (err instanceof UploadError) sendError(res, err.status, err.message);
          else throw err;
          return true;
        }
      }
      if (sub === '/repos') {
        if (!item && method === 'GET') {
          sendJson(res, 200, { repos: deps.repos.list(conv.id) });
          return true;
        }
        if (!item && method === 'POST') {
          const body = await readJsonBody(req);
          const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() && v.length <= 2000 ? v.trim() : undefined);
          const out = await deps.repos.open(conv, { url: text(body.url) ?? '', branch: text(body.branch), token: text(body.token), username: text(body.username) });
          // 422, so the form can tell "give me a token" from a broken server.
          if (out.ok) sendJson(res, 200, { repo: out.repo, note: out.note });
          else sendJson(res, 422, { error: out.error, needToken: out.needToken ?? null });
          return true;
        }
        if (item && method === 'DELETE') {
          if (deps.repos.detach(conv.id, item)) sendJson(res, 200, { deleted: item });
          else sendError(res, 404, `Repository not found: ${item}`);
          return true;
        }
      }
      if (sub === '/project' && !item && method === 'POST') {
        const body = await readJsonBody(req);
        const project = typeof body.projectId === 'string' ? deps.projects.list().find((x) => x.id === body.projectId) : undefined;
        if (!project) {
          sendError(res, 404, '没有这个项目，可能已经删了');
          return true;
        }
        // Not waited for: a clone can take minutes, and every step of it is an event.
        void deps.projects.apply(conv, project).opened.catch(() => undefined);
        sendJson(res, 200, { project });
        return true;
      }
      if (sub === '/spec') {
        if (method === 'GET') {
          sendJson(res, 200, { spec: deps.specs.get(conv.id) });
          return true;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const spec = deps.specs.agree(conv.id, body.answers && typeof body.answers === 'object' ? (body.answers as Record<string, unknown>) : {});
          if (spec) sendJson(res, 200, { spec, message: agreedMessage(spec) });
          else sendError(res, 404, '还没有方案');
          return true;
        }
        if (method === 'DELETE') {
          deps.specs.remove(conv.id);
          sendJson(res, 200, { spec: null });
          return true;
        }
      }
      if (sub === '/changes' && method === 'GET') {
        const list = await deps.repos.changes(conv);
        sendJson(res, 200, { changes: list.map((x) => ({ repoId: x.repo.id, changes: x.changes, error: x.error ?? null })) });
        return true;
      }
      if (sub === '/events' && method === 'GET') {
        streamEvents(req, res, conv, url);
        return true;
      }
      sendError(res, 405, 'Method not allowed');
      return true;
    }

    const turnMatch = /^\/api\/turns\/([^/]+)\/(stop|steps|background)$/.exec(p);
    if (turnMatch) {
      const turnId = decodeURIComponent(turnMatch[1]);
      const turn = store.getTurn(turnId);
      if (!turn) {
        sendError(res, 404, `Turn not found: ${turnId}`);
        return true;
      }
      if (turnMatch[2] === 'stop' && method === 'POST') {
        sendJson(res, 200, { stopped: runtime.stop(turnId) });
        return true;
      }
      if (turnMatch[2] === 'background' && method === 'POST') {
        sendJson(res, 200, { moved: runtime.sendToBackground(turnId) });
        return true;
      }
      if (turnMatch[2] === 'steps' && method === 'GET') {
        sendJson(res, 200, { steps: store.listSteps(turnId) });
        return true;
      }
      sendError(res, 405, 'Method not allowed');
      return true;
    }

    if (p === '/api/projects') {
      if (method === 'GET') {
        sendJson(res, 200, { projects: deps.projects.list() });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const saved = deps.projects.save({ name: body.name, repos: body.repos, targetUrl: body.targetUrl, notes: body.notes });
        if (typeof saved === 'string') {
          sendError(res, 422, saved);
          return true;
        }
        const from = typeof body.conversationId === 'string' ? store.getConversation(body.conversationId) : null;
        if (from) deps.projects.link(from, saved);
        sendJson(res, 200, { project: saved });
        return true;
      }
    }
    const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(p);
    if (projectMatch && method === 'DELETE') {
      const id = decodeURIComponent(projectMatch[1]);
      if (deps.projects.remove(id)) sendJson(res, 200, { deleted: id });
      else sendError(res, 404, `Project not found: ${id}`);
      return true;
    }

    if (p === '/api/git/connections' && method === 'GET') {
      sendJson(res, 200, { connections: deps.connections.list() });
      return true;
    }
    const gitMatch = /^\/api\/git\/connections\/([^/]+)$/.exec(p);
    if (gitMatch && method === 'DELETE') {
      const id = decodeURIComponent(gitMatch[1]);
      if (deps.connections.remove(id)) sendJson(res, 200, { deleted: id });
      else sendError(res, 404, `Connection not found: ${id}`);
      return true;
    }

    if (p === '/api/inbox' && method === 'GET') {
      const titles: Record<string, string> = {};
      for (const c of store.listConversations()) titles[c.id] = deps.qaSession?.(c.id)?.title ?? c.title;
      const recent = store.listApprovals({ limit: 30 });
      sendJson(res, 200, {
        approvals: recent,
        jobs: [...jobs.active(), ...store.listJobs({ limit: 20 }).filter((j) => j.background && j.state !== 'running' && j.state !== 'queued')],
        memories: memory.list(),
        schedules: store.listSchedules(),
        titles,
      });
      return true;
    }

    const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(p);
    if (approvalMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const id = decodeURIComponent(approvalMatch[1]);
      const asked = store.getApproval(id);
      const allowed = asked?.kind !== 'input' ? ['approve', 'deny'] : asked.purpose === 'page' ? ['fill', 'deny', 'manual'] : ['fill', 'deny'];
      if (typeof body.decision !== 'string' || !allowed.includes(body.decision)) {
        sendError(res, 400, `decision must be ${allowed.join(' or ')}`);
        return true;
      }
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
      const approval =
        body.decision === 'fill'
          ? approvals.fill(id, body.values)
          : body.decision === 'manual'
            ? approvals.takeOver(id)
            : approvals.decide(id, body.decision === 'approve', note);
      if (approval && 'error' in approval) sendError(res, 400, approval.error);
      else if (approval) sendJson(res, 200, { approval });
      else if (store.getApproval(id)) sendError(res, 409, '这个请求已经处理过，或者过期了');
      else sendError(res, 404, `Approval not found: ${id}`);
      return true;
    }

    const jobMatch = /^\/api\/jobs\/([^/]+)\/stop$/.exec(p);
    if (jobMatch && method === 'POST') {
      sendJson(res, 200, { stopped: jobs.stop(decodeURIComponent(jobMatch[1])) });
      return true;
    }

    if (p === '/api/memory') {
      if (method === 'GET') {
        sendJson(res, 200, { memories: memory.list() });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const saved = memory.save({
          content: typeof body.content === 'string' ? body.content : '',
          scope: cleanPref(body.scope),
          source: 'manual',
        });
        if (typeof saved === 'string') sendError(res, 400, saved);
        else sendJson(res, 201, { memory: saved });
        return true;
      }
    }
    const memoryMatch = /^\/api\/memory\/([^/]+)$/.exec(p);
    if (memoryMatch && method === 'DELETE') {
      const id = decodeURIComponent(memoryMatch[1]);
      if (memory.forget(id)) sendJson(res, 200, { deleted: id });
      else sendError(res, 404, `Memory not found: ${id}`);
      return true;
    }

    if (p === '/api/schedules') {
      if (method === 'GET') {
        sendJson(res, 200, { schedules: store.listSchedules() });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const conv = typeof body.conversationId === 'string' ? conversation(body.conversationId) : null;
        if (!conv) {
          sendError(res, 404, 'Conversation not found');
          return true;
        }
        const str = (v: unknown): string => (typeof v === 'string' ? v : '');
        const made = scheduler.create({
          conversationId: conv.id,
          title: str(body.title),
          cron: str(body.cron),
          kind: body.kind === 'task' ? 'task' : 'replay',
          cases: Array.isArray(body.cases) ? body.cases.filter((c): c is string => typeof c === 'string') : [],
          repeat: typeof body.repeat === 'number' ? body.repeat : 1,
          task: str(body.task),
        });
        if (typeof made === 'string') sendError(res, 400, made);
        else sendJson(res, 201, { schedule: made });
        return true;
      }
    }
    const scheduleMatch = /^\/api\/schedules\/([^/]+)(\/run)?$/.exec(p);
    if (scheduleMatch) {
      const id = decodeURIComponent(scheduleMatch[1]);
      if (!store.getSchedule(id)) {
        sendError(res, 404, `Schedule not found: ${id}`);
        return true;
      }
      if (scheduleMatch[2] && method === 'POST') {
        sendJson(res, 202, { started: scheduler.runNow(id) });
        return true;
      }
      if (!scheduleMatch[2] && method === 'PATCH') {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') sendError(res, 400, 'enabled must be true or false');
        else sendJson(res, 200, { schedule: scheduler.setEnabled(id, body.enabled) });
        return true;
      }
      if (!scheduleMatch[2] && method === 'DELETE') {
        scheduler.remove(id);
        sendJson(res, 200, { deleted: id });
        return true;
      }
    }

    return false;
  };
}
