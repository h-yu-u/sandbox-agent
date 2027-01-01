import { createAgentService } from './agent/index.js';
import { loadConfig } from './config.js';
import { createQaServer } from './http/server.js';
import { SandboxClient } from './services/sandboxClient.js';
import { SessionStore } from './services/sessionStore.js';

const cfg = loadConfig();
const sandbox = new SandboxClient(cfg);
const store = new SessionStore(cfg.dataDir);
const agent = createAgentService({ cfg, sandbox, sessions: store });
const server = createQaServer(cfg, sandbox, store, {
  agentRoutes: agent.routes,
  onSessionDeleted: agent.onSessionDeleted,
  onSessionStop: agent.onSessionStop,
});

server.listen(cfg.port, cfg.host, () => {
  console.log(
    `[qa-bff] listening on http://${cfg.host}:${cfg.port} (manager=${cfg.managerUrl}, image=${cfg.harnessImage})`,
  );
  const roles = agent.router.roles().map((r) => `${r.role}=${r.provider}/${r.model}`).join(', ');
  console.log(`[qa-bff] main agent models: ${roles}`);
  agent.start();
  // Finds out early whether each model answers and can call tools.
  if (process.env.AGENT_PROBE_ON_START !== '0') {
    void agent.router.probe().then((results) => {
      for (const r of results) {
        const state = !r.ok ? `not usable: ${r.error}` : !r.toolCalls ? 'answers, but did not call a tool' : r.tools === 'prompt' ? 'ok, tools through the prompt' : 'ok';
        console.log(`[qa-bff] model ${r.role}=${r.provider}/${r.model} ${state} (${r.latencyMs} ms)`);
      }
    });
  }
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close(() => {
      agent.close();
      process.exit(0);
    });
    // Open event streams would keep close() waiting.
    server.closeAllConnections();
  });
}
