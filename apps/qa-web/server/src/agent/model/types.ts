// The one model interface the main agent uses. Every provider speaks the
// OpenAI-compatible Chat Completions protocol (POST {base_url}/chat/completions,
// with tools, streamed), so Magpie, a vendor's API, vLLM or Ollama all plug in
// the same way.

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type LlmMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: LlmToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/** A tool as the Chat Completions API takes it. */
export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ModelUsage {
  input: number;
  output: number;
}

export type ModelDelta =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; argsDelta?: string }
  | { type: 'done'; finishReason: string; usage?: ModelUsage };

export interface ModelRequest {
  messages: LlmMessage[];
  tools?: ToolSpec[];
  /** "none" asks for a plain answer even though tools are listed. */
  toolChoice?: 'auto' | 'none';
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ChatModel {
  /** Provider id and model name, for the activity log. */
  readonly provider: string;
  readonly model: string;
  stream(req: ModelRequest): AsyncIterable<ModelDelta>;
}

export type ModelRole = 'fast' | 'strong' | 'fallback';

/** A failed model call. `retryable` says whether another model may succeed where this one failed. */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ModelError';
  }
}
