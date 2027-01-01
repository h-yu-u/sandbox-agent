// A ChatModel for any OpenAI-compatible endpoint: streams
// POST {base_url}/chat/completions and turns the SSE chunks into ModelDeltas.
import type { ProviderConfig } from './config.js';
import { ModelError, type ChatModel, type ModelDelta, type ModelRequest, type ModelUsage } from './types.js';

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function usageOf(raw: unknown): ModelUsage | undefined {
  const u = asRecord(raw);
  if (!u) return undefined;
  const input = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
  const output = Number(u.completion_tokens ?? u.output_tokens ?? 0);
  return Number.isFinite(input) && Number.isFinite(output) ? { input, output } : undefined;
}

/** Status codes worth trying another model for: overload, rate limits, timeouts, server errors. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/**
 * Reads one chunk (a parsed `data:` line, or a whole non-streamed response)
 * into deltas. `state` carries finish_reason and usage to the end.
 */
export function chunkDeltas(
  chunk: unknown,
  state: { finishReason: string; usage?: ModelUsage; toolCallSlots: number },
): ModelDelta[] {
  const out: ModelDelta[] = [];
  const rec = asRecord(chunk);
  if (!rec) return out;
  if (rec.error) {
    const err = asRecord(rec.error);
    throw new ModelError(String(err?.message ?? rec.error), null, true);
  }
  const usage = usageOf(rec.usage);
  if (usage) state.usage = usage;
  const choices = Array.isArray(rec.choices) ? rec.choices : [];
  const choice = asRecord(choices[0]);
  if (!choice) return out;
  // Streamed chunks carry `delta`; a non-streamed response carries `message`.
  const delta = asRecord(choice.delta) ?? asRecord(choice.message);
  if (delta) {
    if (typeof delta.content === 'string' && delta.content) out.push({ type: 'text', text: delta.content });
    const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const [pos, raw] of calls.entries()) {
      const call = asRecord(raw);
      if (!call) continue;
      const fn = asRecord(call.function);
      // Some servers leave out `index`; their calls arrive whole, one per entry.
      const index = typeof call.index === 'number' ? call.index : state.toolCallSlots + pos;
      out.push({
        type: 'tool_call',
        index,
        id: typeof call.id === 'string' && call.id ? call.id : undefined,
        name: typeof fn?.name === 'string' && fn.name ? fn.name : undefined,
        argsDelta: typeof fn?.arguments === 'string' ? fn.arguments : fn?.arguments ? JSON.stringify(fn.arguments) : undefined,
      });
    }
    if (calls.length && calls.every((c) => typeof asRecord(c)?.index !== 'number')) state.toolCallSlots += calls.length;
  }
  if (typeof choice.finish_reason === 'string' && choice.finish_reason) state.finishReason = choice.finish_reason;
  return out;
}

export class OpenAICompatModel implements ChatModel {
  readonly provider: string;

  constructor(
    private readonly cfg: ProviderConfig,
    readonly model: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.provider = cfg.id;
  }

  async *stream(req: ModelRequest): AsyncIterable<ModelDelta> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: req.messages,
      stream: true,
    };
    if (this.cfg.includeUsage) body.stream_options = { include_usage: true };
    if (req.tools?.length) {
      body.tools = req.tools;
      body.tool_choice = req.toolChoice ?? 'auto';
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;

    let resp: Response;
    try {
      resp = await this.fetchImpl(`${this.cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          ...(this.cfg.apiKey ? { Authorization: `Bearer ${this.cfg.apiKey}` } : {}),
          ...this.cfg.headers,
        },
        body: JSON.stringify(body),
        signal: req.signal,
      });
    } catch (err) {
      if (req.signal?.aborted) throw err;
      throw new ModelError(`无法连接模型服务 ${this.cfg.id}：${err instanceof Error ? err.message : String(err)}`, null, true);
    }
    if (!resp.ok) {
      const text = (await resp.text().catch(() => '')).slice(0, 500);
      let msg = text;
      try {
        const parsed = asRecord(JSON.parse(text));
        const err = asRecord(parsed?.error);
        if (typeof err?.message === 'string') msg = err.message;
        else if (typeof parsed?.error === 'string') msg = parsed.error;
      } catch {
        // keep the raw text
      }
      // A 400/404 can mean "this model does not take tools" or "no such model": another model may work.
      throw new ModelError(`模型 ${this.model} 返回 ${resp.status}：${msg}`, resp.status, isRetryableStatus(resp.status) || resp.status === 400 || resp.status === 404);
    }

    const state = { finishReason: 'stop', usage: undefined as ModelUsage | undefined, toolCallSlots: 0 };
    const contentType = resp.headers.get('content-type') ?? '';
    if (!resp.body || contentType.includes('application/json')) {
      // Not every "compatible" server streams. Take the whole answer at once.
      const parsed: unknown = JSON.parse(await resp.text());
      yield* chunkDeltas(parsed, state);
      yield { type: 'done', finishReason: state.finishReason, usage: state.usage };
      return;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let finished = false;
    try {
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          if (data === '[DONE]') {
            finished = true;
            break;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          yield* chunkDeltas(parsed, state);
        }
      }
    } finally {
      reader.cancel().catch(() => undefined);
    }
    yield { type: 'done', finishReason: state.finishReason, usage: state.usage };
  }
}

export interface ListedModel {
  id: string;
  /** Endpoints the gateway says the model serves natively (Magpie lists these). */
  endpoints: string[];
}

/** Reads GET {base_url}/models. Returns [] when the provider does not answer. */
export async function listProviderModels(cfg: ProviderConfig, fetchImpl: typeof fetch = fetch): Promise<ListedModel[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetchImpl(`${cfg.baseUrl}/models`, {
      headers: { ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}), ...cfg.headers },
      signal: controller.signal,
    });
    if (!resp.ok) return [];
    const rec = asRecord(await resp.json());
    const data = Array.isArray(rec?.data) ? rec.data : [];
    const out: ListedModel[] = [];
    for (const item of data) {
      const m = asRecord(item);
      if (!m || typeof m.id !== 'string') continue;
      const eps = Array.isArray(m.native_endpoints) ? m.native_endpoints.filter((e): e is string => typeof e === 'string') : [];
      out.push({ id: m.id, endpoints: eps });
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
