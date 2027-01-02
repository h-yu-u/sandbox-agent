// Model configuration: providers (OpenAI-compatible endpoints) and the model
// each role uses. Read from a YAML file when AGENT_MODELS_FILE is set, else
// from environment variables, with Magpie as the default provider.
//
//   providers:
//     - id: magpie
//       base_url: http://127.0.0.1:3425/v1
//       api_key_env: MAGPIE_API_KEY
//   roles:
//     fast:   { provider: magpie, model: deepseek/deepseek-flash }
//     strong: { provider: magpie, model: claude/claude-sonnet-5-5 }
//     fallback:
//       - { provider: magpie, model: deepseek/deepseek-v4-pro }
import fs from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type { ModelRole } from './types.js';

export interface ProviderConfig {
  id: string;
  /** Base URL that /chat/completions and /models hang off, usually ending in /v1. */
  baseUrl: string;
  apiKey: string;
  /** Extra headers some gateways want. */
  headers: Record<string, string>;
  /** Send stream_options.include_usage (a few servers reject it). */
  includeUsage: boolean;
}

/**
 * How a model is asked to call tools. `native`: the API's tool calls.
 * `prompt`: described in the prompt, for models without them. `auto`: native
 * until the endpoint refuses tools.
 */
export type ToolMode = 'auto' | 'native' | 'prompt';

export interface RoleTarget {
  provider: string;
  model: string;
  tools?: ToolMode;
}

export interface ModelConfig {
  providers: ProviderConfig[];
  roles: Record<'fast' | 'strong', RoleTarget | null> & { fallback: RoleTarget[] };
  /** Time allowed for the first streamed token before trying the next model. */
  firstTokenTimeoutMs: number;
  /** Time allowed for a whole call. */
  requestTimeoutMs: number;
}

const DEFAULT_FAST = 'deepseek/deepseek-flash';

function normalizeBaseUrl(raw: string): string {
  const url = raw.trim().replace(/\/+$/, '');
  return /\/v\d+$/.test(url) ? url : `${url}/v1`;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseTarget(raw: unknown, where: string): RoleTarget | null {
  if (raw === undefined || raw === null) return null;
  const rec = asRecord(raw);
  if (!rec || !str(rec.provider) || !str(rec.model)) {
    throw new Error(`${where}: expected { provider, model }`);
  }
  return { provider: str(rec.provider), model: str(rec.model), ...toolMode(rec.tools, where) };
}

function toolMode(raw: unknown, where: string): { tools?: ToolMode } {
  const mode = str(raw);
  if (!mode || mode === 'auto') return {};
  if (mode !== 'native' && mode !== 'prompt') throw new Error(`${where}: tools must be auto, native or prompt`);
  return { tools: mode };
}

function positiveInt(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Builds a config from a parsed YAML/JSON document. API keys come from the named env vars. */
export function parseModelConfig(doc: unknown, env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const root = asRecord(doc);
  if (!root) throw new Error('model config: expected a mapping at the top level');
  const rawProviders = Array.isArray(root.providers) ? root.providers : [];
  const providers: ProviderConfig[] = [];
  for (const [i, item] of rawProviders.entries()) {
    const rec = asRecord(item);
    const id = str(rec?.id);
    const baseUrl = str(rec?.base_url ?? rec?.baseUrl);
    if (!rec || !id || !baseUrl) throw new Error(`model config: providers[${i}] needs id and base_url`);
    if (providers.some((p) => p.id === id)) throw new Error(`model config: duplicate provider ${id}`);
    const keyEnv = str(rec.api_key_env ?? rec.apiKeyEnv);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(asRecord(rec.headers) ?? {})) {
      if (typeof v === 'string') headers[k] = v;
    }
    providers.push({
      id,
      baseUrl: normalizeBaseUrl(baseUrl),
      apiKey: keyEnv ? (env[keyEnv] ?? '') : str(rec.api_key ?? rec.apiKey),
      headers,
      includeUsage: rec.include_usage !== false && rec.includeUsage !== false,
    });
  }
  if (providers.length === 0) throw new Error('model config: at least one provider is required');

  const roles = asRecord(root.roles) ?? {};
  const fast = parseTarget(roles.fast, 'roles.fast');
  if (!fast) throw new Error('model config: roles.fast is required');
  const strong = parseTarget(roles.strong, 'roles.strong');
  const rawFallback = roles.fallback === undefined ? [] : Array.isArray(roles.fallback) ? roles.fallback : [roles.fallback];
  const fallback = rawFallback.map((t, i) => parseTarget(t, `roles.fallback[${i}]`)).filter((t): t is RoleTarget => !!t);

  for (const t of [fast, strong, ...fallback]) {
    if (t && !providers.some((p) => p.id === t.provider)) {
      throw new Error(`model config: unknown provider ${t.provider}`);
    }
  }
  return {
    providers,
    roles: { fast, strong, fallback },
    firstTokenTimeoutMs: positiveInt(root.first_token_timeout_ms, 8000),
    requestTimeoutMs: positiveInt(root.request_timeout_ms, 120_000),
  };
}

/**
 * Loads the config: AGENT_MODELS_FILE (YAML or JSON) when set, otherwise one
 * provider from AGENT_MODEL_BASE_URL / MAGPIE_URL and the role models from
 * AGENT_MODEL_FAST, AGENT_MODEL_STRONG and AGENT_MODEL_FALLBACK (comma list).
 */
export function loadModelConfig(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const file = str(env.AGENT_MODELS_FILE);
  if (file) {
    return parseModelConfig(parseYaml(fs.readFileSync(file, 'utf-8')), env);
  }
  const baseUrl = str(env.AGENT_MODEL_BASE_URL) || str(env.MAGPIE_URL) || 'http://127.0.0.1:3425';
  const apiKey = str(env.AGENT_MODEL_API_KEY) || str(env.MAGPIE_API_KEY);
  const fast = str(env.AGENT_MODEL_FAST) || DEFAULT_FAST;
  const mode = toolMode(env.AGENT_MODEL_TOOLS, 'AGENT_MODEL_TOOLS');
  const strong = str(env.AGENT_MODEL_STRONG);
  const fallback = str(env.AGENT_MODEL_FALLBACK)
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  return {
    providers: [
      {
        id: 'default',
        baseUrl: normalizeBaseUrl(baseUrl),
        apiKey,
        headers: {},
        includeUsage: env.AGENT_MODEL_INCLUDE_USAGE !== '0',
      },
    ],
    roles: {
      fast: { provider: 'default', model: fast, ...mode },
      strong: strong ? { provider: 'default', model: strong, ...mode } : null,
      fallback: fallback.map((model) => ({ provider: 'default', model, ...mode })),
    },
    firstTokenTimeoutMs: positiveInt(env.AGENT_FIRST_TOKEN_TIMEOUT_MS, 8000),
    requestTimeoutMs: positiveInt(env.AGENT_REQUEST_TIMEOUT_MS, 120_000),
  };
}

/** The models to try for a role, in order: the role's own, then the fallbacks. */
export function roleChain(cfg: ModelConfig, role: ModelRole): RoleTarget[] {
  const first = role === 'strong' ? (cfg.roles.strong ?? cfg.roles.fast) : role === 'fast' ? cfg.roles.fast : null;
  const chain = first ? [first] : [];
  for (const t of cfg.roles.fallback) {
    if (!chain.some((c) => c.provider === t.provider && c.model === t.model)) chain.push(t);
  }
  return chain;
}
