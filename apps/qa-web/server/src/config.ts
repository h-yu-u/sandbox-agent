export interface AppConfig {
  host: string;
  port: number;
  managerUrl: string;
  managerApiKey: string;
  harnessImage: string;
  dataDir: string;
  /** Optional shared secret; when set every /api request must send it as a Bearer token. */
  accessToken: string;
  /** Origins allowed to call the BFF (browser requests carrying an Origin header). */
  allowedOrigins: string[];
  /** Host header values accepted, to defeat DNS rebinding. */
  allowedHosts: string[];
}

function splitList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const portRaw = env.QA_BFF_PORT ?? '8787';
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid QA_BFF_PORT: ${portRaw}`);
  }
  const managerUrl = (env.SANDBOX_MANAGER_URL ?? 'http://127.0.0.1:8080').replace(/\/+$/, '');
  const host = env.QA_BFF_HOST ?? '127.0.0.1';
  const allowedHosts = splitList(env.QA_ALLOWED_HOSTS);
  if (allowedHosts.length === 0) {
    for (const h of new Set([host, '127.0.0.1', 'localhost', '[::1]'])) allowedHosts.push(`${h}:${port}`);
  }
  const allowedOrigins = splitList(env.QA_ALLOWED_ORIGINS);
  if (allowedOrigins.length === 0) {
    allowedOrigins.push('http://127.0.0.1:5173', 'http://localhost:5173');
  }
  return {
    host,
    port,
    managerUrl,
    managerApiKey: env.MANAGER_API_KEY ?? 'dev',
    harnessImage: env.SANDBOX_HARNESS_IMAGE ?? 'sandbox-agent/sandbox-harness:dev',
    dataDir: env.QA_DATA_DIR ?? '.data',
    accessToken: env.QA_BFF_TOKEN ?? '',
    allowedOrigins,
    allowedHosts: allowedHosts.map((h) => h.toLowerCase()),
  };
}
