// Tool calls for models that cannot make them natively: the tools go into
// the system prompt, and the model asks for one by answering with
// {"tool": name, "args": {...}}. A fallback only; native calls are better.
import crypto from 'node:crypto';
import type { ChatModel, LlmMessage, ModelDelta, ModelRequest, ToolSpec } from './types.js';

function toolPrompt(tools: ToolSpec[]): string {
  const list = tools
    .map((t) => `- ${t.function.name}：${t.function.description}\n  参数（JSON Schema）：${JSON.stringify(t.function.parameters)}`)
    .join('\n');
  return [
    '# 工具',
    '需要用工具时，整条回复只输出一个 JSON 对象，前后不要有别的文字：{"tool":"工具名","args":{…}}',
    '一次只调用一个工具，拿到 [工具结果] 后再决定下一步。不需要工具时直接用普通文字回答，不要输出 JSON。',
    list,
  ].join('\n\n');
}

/** Rewrites a tool-calling transcript into plain user and assistant messages. */
export function toPlainMessages(messages: LlmMessage[], tools?: ToolSpec[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  const names = new Map<string, string>();
  const add = (role: 'user' | 'assistant', content: string): void => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content = `${last.content ?? ''}\n\n${content}`;
    else out.push({ role, content });
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      add('user', `[工具结果 ${names.get(m.tool_call_id) ?? ''}] ${m.content}`);
    } else if (m.role === 'assistant') {
      const parts = m.content ? [m.content] : [];
      for (const c of m.tool_calls ?? []) {
        names.set(c.id, c.function.name);
        let args: unknown = {};
        try {
          args = JSON.parse(c.function.arguments);
        } catch {
          // keep {}
        }
        parts.push(JSON.stringify({ tool: c.function.name, args }));
      }
      if (parts.length) add('assistant', parts.join('\n'));
    } else if (m.role === 'user') {
      add('user', m.content);
    } else {
      out.push({ role: 'system', content: m.content });
    }
  }
  if (tools?.length) {
    const sys = out[0]?.role === 'system' ? out[0] : null;
    if (sys) sys.content = `${sys.content}\n\n${toolPrompt(tools)}`;
    else out.unshift({ role: 'system', content: toolPrompt(tools) });
  }
  return out;
}

/** Finds a tool call in text that may have a code fence or stray words around the JSON. */
export function parseToolCall(text: string, known: Set<string>): { name: string; args: Record<string, unknown> } | null {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
      let v: unknown;
      try {
        v = JSON.parse(text.slice(start, end + 1));
      } catch {
        continue;
      }
      const rec = v as { tool?: unknown; name?: unknown; args?: unknown; arguments?: unknown };
      const name = typeof rec.tool === 'string' ? rec.tool : typeof rec.name === 'string' ? rec.name : '';
      const args = rec.args ?? rec.arguments ?? {};
      if (known.has(name) && args && typeof args === 'object' && !Array.isArray(args)) return { name, args: args as Record<string, unknown> };
      break;
    }
  }
  return null;
}

/** Where a tool call could begin: a brace or code fence at the start of a line. */
const MAYBE_CALL = /(^|\n)[ \t]*(\{|```)/;

export class PromptToolModel implements ChatModel {
  readonly provider: string;
  readonly model: string;

  constructor(private readonly inner: ChatModel) {
    this.provider = inner.provider;
    this.model = inner.model;
  }

  async *stream(req: ModelRequest): AsyncIterable<ModelDelta> {
    const tools = req.toolChoice === 'none' ? undefined : req.tools;
    const plain: ModelRequest = { ...req, messages: toPlainMessages(req.messages, tools), tools: undefined, toolChoice: undefined };
    if (!tools?.length) {
      yield* this.inner.stream(plain);
      return;
    }
    const known = new Set(tools.map((t) => t.function.name));
    let sent = 0;
    let text = '';
    let holding = false;
    for await (const d of this.inner.stream(plain)) {
      if (d.type === 'text') {
        text += d.text;
        if (!holding) {
          const m = MAYBE_CALL.exec(text.slice(sent));
          const upTo = m ? sent + m.index : /(^|\n)[ \t`]*$/.test(text.slice(sent)) ? sent : text.length;
          if (upTo > sent) yield { type: 'text', text: text.slice(sent, upTo) };
          sent = Math.max(sent, upTo);
          holding = !!m;
        }
      } else if (d.type === 'done') {
        const call = holding ? parseToolCall(text.slice(sent), known) : null;
        if (call) {
          yield {
            type: 'tool_call',
            index: 0,
            id: `call_${crypto.randomBytes(6).toString('hex')}`,
            name: call.name,
            argsDelta: JSON.stringify(call.args),
          };
          yield { ...d, finishReason: 'tool_calls' };
          return;
        }
        if (text.length > sent) yield { type: 'text', text: text.slice(sent) };
        yield d;
        return;
      } else {
        yield d;
      }
    }
  }
}
