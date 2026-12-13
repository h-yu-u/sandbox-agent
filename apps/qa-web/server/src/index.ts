import { loadConfig } from './config.js';
import { createQaServer } from './http/server.js';
import { SandboxClient } from './services/sandboxClient.js';
import { SessionStore } from './services/sessionStore.js';

const cfg = loadConfig();
const sandbox = new SandboxClient(cfg);
const store = new SessionStore(cfg.dataDir);
const server = createQaServer(cfg, sandbox, store);

server.listen(cfg.port, cfg.host, () => {
  console.log(
    `[qa-bff] listening on http://${cfg.host}:${cfg.port} (manager=${cfg.managerUrl}, image=${cfg.harnessImage})`,
  );
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
