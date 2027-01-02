// Picks the model for a role and falls back down the chain when a model is
// down, slow to start or refuses the request. Collects the streamed deltas
// into one result: the reply text and the assembled tool calls.
import crypto from 'node:crypto';
import { roleChain, type ModelConfig, type RoleTarget, type ToolMode } from './config.js';
import { listProviderModels, OpenAICompatModel, type ListedModel } from './openaiCompat.js';
import { PromptToolModel } from './promptTools.js';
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
  /** How its tool calls are made right now. */
  tools: 'native' | 'prompt';
}

export interface ProbeResult {
  role: ModelRole;
  provider: string;
  model: string;
  ok: boolean;
  toolCalls: boolean;
  tools: 'native' | 'prompt';
  latencyMs: number;
  error?: string;
}

/** An endpoint saying that it, or this model, does not take tools. */
function refusesTools(err: unknown): boolean {
  return (
    err instanceof ModelError &&
    err.status !== null &&
    [400, 404, 422, 501].includes(err.status) &&
    /tool|function[ _-]?call/i.test(err.message) &&
    /support|not (allowed|available|enabled|implemented)|unknown|unrecognized|unexpected|invalid|extra|不支持/i.test(err.message)
  );
}

export class ModelRouter {
  private readonly factory: ModelFactory;
  /** Models found not to take tools; they get the prompt protocol from then on. */
  private readonly promptOnly = new Set<string>();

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

  private toolsFor(t: { provider: string; model: string; tools?: ToolMode }): 'native' | 'prompt' {
    return t.tools === 'prompt' || (t.tools !== 'native' && this.promptOnly.has(`${t.provider}/${t.model}`)) ? 'prompt' : 'native';
  }

  private targets(): { role: ModelRole; target: RoleTarget }[] {
    const { fast, strong, fallback } = this.cfg.roles;
    return [
      ...(fast ? [{ role: 'fast' as const, target: fast }] : []),
      ...(strong ? [{ role: 'strong' as const, target: strong }] : []),
      ...fallback.map((target) => ({ role: 'fallback' as const, target })),
    ];
  }

  roles(): RoleView[] {
    return this.targets().map(({ role, target }) => ({ role, provider: target.provider, model: target.model, tools: this.toolsFor(target) }));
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

  /** One model, moving it to the prompt protocol when its endpoint refuses tools. */
  private async callOne(
    target: RoleTarget,
    req: ModelRequest,
    onText?: (text: string) => void,
  ): Promise<Omit<ModelCallResult, 'failed'>> {
    const mode = this.toolsFor(target);
    try {
      return await this.attempt(target, mode, req, onText);
    } catch (err) {
      if (mode === 'prompt' || !req.tools?.length || (target.tools ?? 'auto') !== 'auto' || req.signal?.aborted || !refusesTools(err)) throw err;
      this.promptOnly.add(`${target.provider}/${target.model}`);
      return await this.attempt(target, 'prompt', req, onText);
    }
  }

  private async attempt(
    target: RoleTarget,
    mode: 'native' | 'prompt',
    req: ModelRequest,
    onText?: (text: string) => void,
  ): Promise<Omit<ModelCallResult, 'failed'>> {
    const model = mode === 'prompt' ? new PromptToolModel(this.factory(target)) : this.factory(target);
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
    const ask = async (t: RoleTarget): Promise<boolean> => {
      const res = await this.callOne(t, {
        messages: [
          { role: 'system', content: 'You are a connectivity check. Call the ping tool with ok=true.' },
          { role: 'user', content: 'ping' },
        ],
        tools: [tool],
        // Room for a reasoning model to think first.
        maxTokens: 512,
      });
      return res.toolCalls.some((c) => c.function.name === 'ping');
    };
    return Promise.all(
      this.targets().map(async ({ role, target }): Promise<ProbeResult> => {
        const { provider, model } = target;
        const started = Date.now();
        const view = (): Pick<ProbeResult, 'role' | 'provider' | 'model' | 'tools' | 'latencyMs'> => ({
          role,
          provider,
          model,
          tools: this.toolsFor(target),
          latencyMs: Date.now() - started,
        });
        try {
          let toolCalls = await ask(target);
          // Some servers drop `tools` without a word. If the prompt protocol works where native calls did not, keep it.
          if (!toolCalls && (target.tools ?? 'auto') === 'auto' && this.toolsFor(target) === 'native') {
            toolCalls = await ask(target);
            if (!toolCalls && (await ask({ ...target, tools: 'prompt' }))) {
              this.promptOnly.add(`${provider}/${model}`);
              toolCalls = true;
            }
          }
          return { ...view(), ok: true, toolCalls };
        } catch (err) {
          return { ...view(), ok: false, toolCalls: false, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
  }
}
