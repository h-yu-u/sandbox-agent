// Tool registry. Each tool declares its schema, the friendly name and icon
// for the status card, a template headline for when the model leaves
// `intent` empty, and how to run it. Every schema handed to the model gets a
// required `intent`: one sentence for the user, which becomes the headline.
import type { InputAsk } from '../../core/harness.js';
import type { ToolSpec } from '../model/types.js';
import type { ApprovalState, Conversation, InputPurpose, ToolChip } from '../types.js';

export const INTENT_DESCRIPTION = '用一句话告诉用户你为什么做这一步，不超过 20 个字，不写命令名。';

export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
}

export interface ApprovalAnswer {
  approved: boolean;
  state: ApprovalState;
  /** What the user added. */
  note: string;
}

/** How the user answered a form. The values are for the page under test or the token store only: keep them out of steps, results and prompts. */
export interface InputAnswer {
  state: ApprovalState;
  values: Record<string, string>;
}

/** What a tool gets to report progress while it runs. */
export interface ToolContext {
  conversation: Conversation;
  turnId: string;
  /** The activity-log step of this call; sub-agent steps hang under it. */
  stepId: string;
  signal: AbortSignal;
  /** The user's sub-agent preferences from the advanced settings. */
  prefs: { harness?: string; model?: string };
  /** A sub-agent said something for the user: becomes the headline. */
  say(text: string): void;
  /** The work needs a person (log in, solve a CAPTCHA): the card turns to "等你处理". */
  needHuman(reason: string): void;
  /** The card's phase while a sub-agent works. */
  subagentStarted(): void;
  /** A sub-agent step started; returns its id. */
  childStep(step: { label: string; detail?: string; chip?: ToolChip }): string;
  /** A sub-agent step ended. */
  endChildStep(id: string, ok: boolean, detail?: string): void;
  /** Switch the rest of the turn to the strong model. */
  useStrongModel(): void;
  /** Nothing more to do in this turn: the model only gets to say this, without tools. */
  wrapUp(note: string): void;
  /** Ask the user to approve something; resolves when they decide, or nobody does. */
  askApproval(req: { summary: string; risk?: string; jobId?: string; signal?: AbortSignal }): Promise<ApprovalAnswer>;
  /** Ask the user to fill something in. `values` is set only when they did. */
  askInput(req: InputAsk & { purpose?: InputPurpose; jobId?: string; signal?: AbortSignal }): Promise<InputAnswer>;
  /** Resolves when the user presses "转到后台". */
  backgroundRequested: Promise<void>;
  /** The work goes on without the turn: stop driving its status card. */
  detach(): void;
  /** Closes this call's log entry once background work ends. */
  finishStep(ok: boolean, summary?: string): void;
}

export interface ToolResult {
  ok: boolean;
  /** What the model reads back (JSON-serialized). */
  content: unknown;
  /** One line for the activity log. */
  summary?: string;
  /** Set when the work stopped to wait for a person. */
  needHuman?: string;
  /** The work went to the background: its log entry stays open until it ends. */
  background?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
  /** Friendly name on the tool chip, e.g. 浏览器测试. */
  label: string;
  icon: string;
  /** 'high': the user approves every call before it runs. */
  risk: 'low' | 'high';
  /** What the call acts on, for the chip. */
  target?(args: Record<string, unknown>): string | undefined;
  /** Headline when the model gave no intent. */
  template(args: Record<string, unknown>): string;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDef>();

  register(...defs: ToolDef[]): this {
    for (const d of defs) {
      if (this.tools.has(d.name)) throw new Error(`tool ${d.name} registered twice`);
      this.tools.set(d.name, d);
    }
    return this;
  }

  get(name: string): ToolDef | undefined {
    return this.tools.get(name);
  }

  list(): ToolDef[] {
    return [...this.tools.values()];
  }

  /** The tools as the model sees them, each with the required `intent`. */
  specs(): ToolSpec[] {
    return this.list().map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: {
          type: 'object',
          properties: { intent: { type: 'string', description: INTENT_DESCRIPTION }, ...t.parameters.properties },
          required: ['intent', ...(t.parameters.required ?? []).filter((r) => r !== 'intent')],
        },
      },
    }));
  }

  chip(def: ToolDef, args: Record<string, unknown>): ToolChip {
    const target = def.target?.(args);
    return { name: def.name, label: def.label, icon: def.icon, ...(target ? { target } : {}) };
  }
}

/**
 * Checks arguments against a tool's schema: required fields, basic types,
 * enums. Returns an error message for the model, or null.
 */
export function validateArgs(schema: JsonSchemaObject, args: Record<string, unknown>): string | null {
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null || args[key] === '') return `缺少参数 ${key}`;
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    const v = args[key];
    if (v === undefined || v === null) continue;
    const type = prop.type;
    const ok =
      type === 'string'
        ? typeof v === 'string'
        : type === 'integer'
          ? Number.isInteger(v)
          : type === 'number'
            ? typeof v === 'number'
            : type === 'boolean'
              ? typeof v === 'boolean'
              : type === 'array'
                ? Array.isArray(v)
                : true;
    if (!ok) return `参数 ${key} 应为 ${String(type)}`;
    if (Array.isArray(prop.enum) && !prop.enum.includes(v)) return `参数 ${key} 只能是 ${prop.enum.join(' / ')}`;
  }
  return null;
}
