// Picks the model for a role and falls back down the chain when a model is
// down, slow to start or refuses the request. Collects the streamed deltas
// into one result: the reply text and the assembled tool calls.
import crypto from 'node:crypto';
import { roleChain, type ModelConfig, type RoleTarget } from './config.js';
import { listProviderModels, OpenAICompatModel, type ListedModel } from './openaiCompat.js';
import {
  ModelError,
  type ChatModel,
  type LlmToolCall,
  type ModelRequest,
  type ModelRole,
  type ModelUsage,
  type ToolSpec,
} from './types.js';

export interface ModelAttempt {
  provider: string;
  model: string;
  error: string;
}

export interface ModelCallResult {
  text: string;
  toolCalls: LlmToolCall[];
  finishReason: string;
  usage?: ModelUsage;
  provider: string;
  model: string;
  latencyMs: number;
  /** Models tried before the one that answered. */
  failed: ModelAttempt[];
}

export type ModelFactory = (target: RoleTarget) => ChatModel;

export interface RoleView {
  role: ModelRole;
  provider: string;
  model: string;
}

export interface ProbeResult {
  role: ModelRole;
  provider: string;
  model: string;
  ok: boolean;
  toolCalls: boolean;
  latencyMs: number;
  error?: string;
}

export class ModelRouter {
  private readonly factory: ModelFactory;

  constructor(
    readonly cfg: ModelConfig,
    factory?: ModelFactory,
  ) {
    this.factory =
      factory ??
      ((t) => {
        const provider = cfg.providers.find((p) => p.id === t.provider);
        if (!provider) throw new Error(`unknown provider ${t.provider}`);
        return new OpenAICompatModel(provider, t.model);
      });
  }

  roles(): RoleView[] {
    const out: RoleView[] = [];
    const { fast, strong, fallback } = this.cfg.roles;
    if (fast) out.push({ role: 'fast', ...fast });
    if (strong) out.push({ role: 'strong', ...strong });
    for (const f of fallback) out.push({ role: 'fallback', ...f });
    return out;
  }

  /**
   * Calls the role's model, streaming text to `onText`. A model that fails
   * before sending any text (error, timeout before the first token, refused
   * request) is skipped for the next one in the chain; once text reached the
   * user the call cannot move to another model and the error is thrown.
   */
  async call(role: ModelRole, req: ModelRequest, onText?: (text: string) => void): Promise<ModelCallResult> {
    const chain = roleChain(this.cfg, role);
    if (chain.length === 0) throw new ModelError('没有配置可用的模型', null, false);
    const failed: ModelAttempt[] = [];
    for (const [i, target] of chain.entries()) {
      const last = i === chain.length - 1;
      try {
        return { ...(await this.callOne(target, req, onText)), failed };
      } catch (err) {
        if (req.signal?.aborted) throw err;
        const e = err instanceof ModelError ? err : new ModelError(err instanceof Error ? err.message : String(err), null, true);
        if (last || !e.retryable || (e as ModelError & { textSent?: boolean }).textSent) {
          (e as ModelError & { failed?: ModelAttempt[] }).failed = failed;
          throw e;
        }
        failed.push({ provider: target.provider, model: target.model, error: e.message });
      }
    }
    throw new ModelError('没有可用的模型', null, false);
  }

  private async callOne(
    target: RoleTarget,
    req: ModelRequest,
    onText?: (text: string) => void,
  ): Promise<Omit<ModelCallResult, 'failed'>> {
    const model = this.factory(target);
    const local = new AbortController();
    const signal = req.signal ? AbortSignal.any([req.signal, local.signal]) : local.signal;
    let timedOut: 'first' | 'total' | null = null;
    let firstTimer: NodeJS.Timeout | null = setTimeout(() => {
      timedOut = 'first';
      local.abort();
    }, this.cfg.firstTokenTimeoutMs);
    const totalTimer = setTimeout(() => {
      timedOut = 'total';
      local.abort();
    }, this.cfg.requestTimeoutMs);
    const started = Date.now();
    let text = '';
    let textSent = false;
    let finishReason = 'stop';
    let usage: ModelUsage | undefined;
    const slots = new Map<number, { id?: string; name?: string; args: string }>();
    try {
      for await (const d of model.stream({ ...req, signal })) {
        if (firstTimer) {
          clearTimeout(firstTimer);
          firstTimer = null;
        }
        if (d.type === 'text') {
          text += d.text;
          if (onText) {
            onText(d.text);
            textSent = true;
          }
        } else if (d.type === 'tool_call') {
          const slot = slots.get(d.index) ?? { args: '' };
          if (d.id) slot.id = d.id;
          if (d.name) slot.name = (slot.name ?? '') === d.name ? d.name : (slot.name ?? '') + d.name;
          if (d.argsDelta) slot.args += d.argsDelta;
          slots.set(d.index, slot);
        } else if (d.type === 'done') {
          finishReason = d.finishReason;
          usage = d.usage;
        }
      }
    } catch (err) {
      if (req.signal?.aborted) throw err;
      const e =
        timedOut === 'first'
          ? new ModelError(`模型 ${target.model} 首个 token 超时`, null, true)
          : timedOut === 'total'
            ? new ModelError(`模型 ${target.model} 响应超时`, null, true)
            : err instanceof ModelError
              ? err
              : new ModelError(`模型 ${target.model} 流式响应中断：${err instanceof Error ? err.message : String(err)}`, null, true);
      Object.assign(e, { textSent });
      throw e;
    } finally {
      if (firstTimer) clearTimeout(firstTimer);
      clearTimeout(totalTimer);
    }
    const toolCalls: LlmToolCall[] = [...slots.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, s]) => !!s.name)
      .map(([, s]) => ({
        id: s.id ?? `call_${crypto.randomBytes(6).toString('hex')}`,
        type: 'function' as const,
        function: { name: s.name as string, arguments: s.args.trim() || '{}' },
      }));
    return {
      text,
      toolCalls,
      finishReason,
      usage,
      provider: model.provider,
      model: model.model,
      latencyMs: Date.now() - started,
    };
  }

  /** Models each provider lists on GET /models. */
  async listModels(): Promise<{ provider: string; baseUrl: string; models: ListedModel[] }[]> {
    return Promise.all(
      this.cfg.providers.map(async (p) => ({ provider: p.id, baseUrl: p.baseUrl, models: await listProviderModels(p) })),
    );
  }

  /** Sends each role's model a tiny request with one tool, to see whether it answers and calls tools. */
  async probe(): Promise<ProbeResult[]> {
    const tool: ToolSpec = {
      type: 'function',
      function: {
        name: 'ping',
        description: 'Reply to a ping.',
        parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      },
    };
    return Promise.all(
      this.roles().map(async (r): Promise<ProbeResult> => {
        const started = Date.now();
        try {
          const res = await this.callOne(
            { provider: r.provider, model: r.model },
            {
              messages: [
                { role: 'system', content: 'You are a connectivity check. Call the ping tool with ok=true.' },
                { role: 'user', content: 'ping' },
              ],
              tools: [tool],
              maxTokens: 64,
            },
          );
          return { ...r, ok: true, toolCalls: res.toolCalls.some((c) => c.function.name === 'ping'), latencyMs: Date.now() - started };
        } catch (err) {
          return { ...r, ok: false, toolCalls: false, latencyMs: Date.now() - started, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
  }
}
