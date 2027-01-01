// HTTP API of the main agent:
//   GET    /api/conversations                  list
//   POST   /api/conversations                  create (kind main or side)
//   GET    /api/conversations/{id}             messages, turns, the running turn
//   DELETE /api/conversations/{id}
//   POST   /api/conversations/{id}/messages    send; starts a turn (409 while one runs)
//   GET    /api/conversations/{id}/events      SSE, resumes with Last-Event-ID or ?after=
//   POST   /api/turns/{id}/stop                stop a turn
//   GET    /api/turns/{id}/steps               the turn's activity log
//   GET    /api/models                         roles and listed models; ?probe=1 tests each role
import crypto from 'node:crypto';
import type http from 'node:http';
import { readJsonBody, sendError, sendJson } from '../http/util.js';
import type { QaSession } from '../types.js';
import type { EventHub } from './events.js';
import type { ModelRouter } from './model/router.js';
import { BusyError, type AgentRuntime } from './runtime.js';
import type { AgentStore } from './store.js';
import type { AgentEvent, Conversation } from './types.js';

export interface AgentRouteDeps {
  runtime: AgentRuntime;
  store: AgentStore;
  hub: EventHub;
  models: Pick<ModelRouter, 'roles' | 'listModels' | 'probe'>;
  /** The QA session with this id, whose conversation is created on first use. */
  qaSession?(id: string): QaSession | undefined;
  /** Saves the target URL the UI sent with a message onto the QA session. */
  setTargetUrl?(conv: Conversation, url: string): void;
  heartbeatMs?: number;
}

export type AgentRouteHandler = (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => Promise<boolean>;

function cleanPref(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() && v.length <= 200 ? v.trim() : undefined;
}

export function createAgentRoutes(deps: AgentRouteDeps): AgentRouteHandler {
  const { runtime, store, hub } = deps;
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

    const convMatch = /^\/api\/conversations\/([^/]+)(\/messages|\/events)?$/.exec(p);
    if (convMatch) {
      const id = decodeURIComponent(convMatch[1]);
      const sub = convMatch[2] ?? '';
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
          lastEventId: hub.currentId(conv.id),
        });
        return true;
      }
      if (sub === '' && method === 'DELETE') {
        const live = runtime.runningTurn(conv.id);
        if (live) runtime.stop(live.turnId);
        store.deleteConversation(conv.id);
        sendJson(res, 200, { deleted: conv.id });
        return true;
      }
      if (sub === '/messages' && method === 'POST') {
        const body = await readJsonBody(req);
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        if (!content) {
          sendError(res, 400, 'content is required');
          return true;
        }
        if (content.length > 20_000) {
          sendError(res, 400, 'content is too long');
          return true;
        }
        if (typeof body.targetUrl === 'string') deps.setTargetUrl?.(conv, body.targetUrl.trim());
        try {
          const started = runtime.postMessage(conv.id, content, { harness: cleanPref(body.harness), model: cleanPref(body.model) });
          started.done.catch((err) => console.error('[agent] turn failed:', err));
          sendJson(res, 202, { turnId: started.turnId, userMessageId: started.userMessageId });
        } catch (err) {
          if (err instanceof BusyError) sendError(res, 409, err.message);
          else throw err;
        }
        return true;
      }
      if (sub === '/events' && method === 'GET') {
        streamEvents(req, res, conv, url);
        return true;
      }
      sendError(res, 405, 'Method not allowed');
      return true;
    }

    const turnMatch = /^\/api\/turns\/([^/]+)\/(stop|steps)$/.exec(p);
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
      if (turnMatch[2] === 'steps' && method === 'GET') {
        sendJson(res, 200, { steps: store.listSteps(turnId) });
        return true;
      }
      sendError(res, 405, 'Method not allowed');
      return true;
    }

    return false;
  };
}
