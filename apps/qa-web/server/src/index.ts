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
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close(() => {
      agent.store.close();
      process.exit(0);
    });
    // Open event streams would keep close() waiting.
    server.closeAllConnections();
  });
}
