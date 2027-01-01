// Wires the main agent into the QA Studio BFF: storage, the model router,
// the tools, and the sandbox each conversation works in. A conversation with
// the id of a QA session drives that session's sandbox and live browser.
// The module only reaches outside src/agent for the sandbox client, the
// harness parsers and the QA session store, so it can move to its own
// service later.
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { SandboxClient } from '../services/sandboxClient.js';
import type { SessionStore } from '../services/sessionStore.js';
import { EventHub } from './events.js';
import { createAgentRoutes, type AgentRouteHandler } from './http.js';
import { loadModelConfig } from './model/config.js';
import { ModelRouter } from './model/router.js';
import { AgentRuntime } from './runtime.js';
import { AgentStore } from './store.js';
import type { SandboxBinding } from './subagent.js';
import { builtinTools, type SandboxResolver } from './tools/builtin.js';
import { ToolRegistry } from './tools/registry.js';
import type { Conversation } from './types.js';

export interface AgentService {
  routes: AgentRouteHandler;
  runtime: AgentRuntime;
  store: AgentStore;
  router: ModelRouter;
  /** The QA session was deleted: stop its turn and drop its conversation. */
  onSessionDeleted(sessionId: string): void;
  /** The QA session's stop button: stop its running turn too. */
  onSessionStop(sessionId: string): void;
}

export function loadPersona(): string {
  return fs.readFileSync(new URL('./persona.md', import.meta.url), 'utf-8');
}

export function createAgentService(opts: {
  cfg: AppConfig;
  sandbox: SandboxClient;
  sessions: SessionStore;
  env?: NodeJS.ProcessEnv;
  dbFile?: string;
}): AgentService {
  const { cfg, sandbox, sessions } = opts;
  const store = new AgentStore(opts.dbFile ?? path.join(cfg.dataDir, 'agent.db'));
  const hub = new EventHub();
  const router = new ModelRouter(loadModelConfig(opts.env));

  const resolver: SandboxResolver = {
    async resolve(conv: Conversation): Promise<SandboxBinding> {
      if (conv.qaSessionId) {
        const session = sessions.get(conv.qaSessionId);
        if (!session) throw new Error('这个会话的沙箱已经不在了');
        return {
          sandboxId: session.sandboxId,
          targetUrl: session.targetUrl,
          setRunning(processId) {
            session.runningProcessId = processId;
            // Saves unless the session was deleted meanwhile.
            if (sessions.get(session.id) === session) sessions.set(session);
          },
        };
      }
      let sandboxId = store.getConversation(conv.id)?.sandboxId ?? conv.sandboxId;
      if (!sandboxId) {
        const sb = await sandbox.createSandbox(cfg.harnessImage);
        await sandbox.waitSandboxReady(sb.id);
        sandboxId = sb.id;
        store.updateConversation(conv.id, { sandboxId });
      }
      return { sandboxId, targetUrl: '', setRunning() {} };
    },
  };

  const tools = new ToolRegistry().register(...builtinTools({ store, sandbox, sandboxes: resolver }));
  const runtime = new AgentRuntime({
    store,
    hub,
    models: router,
    tools,
    persona: loadPersona(),
    context(conv) {
      const lines = [`- 现在时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`];
      const session = conv.qaSessionId ? sessions.get(conv.qaSessionId) : undefined;
      if (session) {
        lines.push(session.targetUrl ? `- 目标网址：${session.targetUrl}` : '- 用户还没填目标网址，需要测试时先问一句。');
        lines.push('- 沙箱已就绪，右侧是它的实时浏览器，用户可以随时接管。');
      } else {
        lines.push('- 需要动手时会自动准备一个沙箱。');
      }
      return lines.join('\n');
    },
    isBusy(conv) {
      const session = conv.qaSessionId ? sessions.get(conv.qaSessionId) : undefined;
      return !!session?.runningProcessId;
    },
  });

  const routes = createAgentRoutes({
    runtime,
    store,
    hub,
    models: router,
    qaSession: (id) => sessions.get(id),
    setTargetUrl(conv, url) {
      const session = conv.qaSessionId ? sessions.get(conv.qaSessionId) : undefined;
      if (session && session.targetUrl !== url) {
        session.targetUrl = url;
        sessions.set(session);
      }
    },
  });

  return {
    routes,
    runtime,
    store,
    router,
    onSessionDeleted(sessionId) {
      const live = runtime.runningTurn(sessionId);
      if (live) runtime.stop(live.turnId);
      if (store.getConversation(sessionId)) store.deleteConversation(sessionId);
    },
    onSessionStop(sessionId) {
      const live = runtime.runningTurn(sessionId);
      if (live) runtime.stop(live.turnId);
    },
  };
}
