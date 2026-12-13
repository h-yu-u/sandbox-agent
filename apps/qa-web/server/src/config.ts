export interface AppConfig {
  host: string;
  port: number;
  managerUrl: string;
  managerApiKey: string;
  harnessImage: string;
  dataDir: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const portRaw = env.QA_BFF_PORT ?? '8787';
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid QA_BFF_PORT: ${portRaw}`);
  }
  const managerUrl = (env.SANDBOX_MANAGER_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
  return {
    host: env.QA_BFF_HOST ?? '127.0.0.1',
    port,
    managerUrl,
    managerApiKey: env.MANAGER_API_KEY ?? 'dev',
    harnessImage: env.SANDBOX_HARNESS_IMAGE ?? 'sandbox-agent/sandbox-harness:dev',
    dataDir: env.QA_DATA_DIR ?? '.data',
  };
}
