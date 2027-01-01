// Long-term memory: short facts the user asked to keep (preferences, test
// accounts, project conventions). Each has a scope, either everywhere or one
// site, and every one is visible and deletable in the UI.
import crypto from 'node:crypto';
import type { AgentStore } from './store.js';
import type { Memory } from './types.js';

export const GLOBAL_SCOPE = 'global';
const MAX_CONTENT = 500;
const MAX_MEMORIES = 200;
/** What goes into the prompt, so memories cannot crowd out the conversation. */
const MAX_PROMPT_CHARS = 4000;

/** The host a conversation's memories are about, or null without a target. */
export function siteScope(targetUrl: string): string | null {
  try {
    return new URL(targetUrl).host || null;
  } catch {
    return null;
  }
}

export class MemoryBook {
  constructor(
    private readonly store: AgentStore,
    private readonly onChange?: () => void,
  ) {}

  /** Saves a memory, or returns why not. Saving the same thing twice keeps one. */
  save(input: { content: string; scope?: string | null; source: Memory['source']; conversationId?: string | null }): Memory | string {
    const content = input.content.trim().replace(/\s+/g, ' ');
    if (!content) return '要记的内容是空的';
    if (content.length > MAX_CONTENT) return `一条记忆最多 ${MAX_CONTENT} 字，拆短一点`;
    const scope = input.scope || GLOBAL_SCOPE;
    const all = this.store.listMemories();
    const same = all.find((m) => m.scope === scope && m.content === content);
    if (same) return same;
    if (all.length >= MAX_MEMORIES) return `已经有 ${MAX_MEMORIES} 条记忆了，先删掉一些`;
    const memory: Memory = {
      id: `mem_${crypto.randomBytes(4).toString('hex')}`,
      scope,
      content,
      source: input.source,
      conversationId: input.conversationId ?? null,
      createdAt: new Date().toISOString(),
    };
    this.store.addMemory(memory);
    this.onChange?.();
    return memory;
  }

  forget(id: string): boolean {
    const ok = this.store.deleteMemory(id);
    if (ok) this.onChange?.();
    return ok;
  }

  list(): Memory[] {
    return this.store.listMemories();
  }

  /** The memories that apply to a conversation, as lines for the system prompt. */
  promptLines(targetUrl: string): string[] {
    const site = siteScope(targetUrl);
    const lines: string[] = [];
    let used = 0;
    for (const m of this.store.listMemories(site ? [GLOBAL_SCOPE, site] : [GLOBAL_SCOPE])) {
      const line = `- [${m.id}] ${m.scope === GLOBAL_SCOPE ? '' : `（${m.scope}）`}${m.content}`;
      used += line.length;
      if (used > MAX_PROMPT_CHARS) break;
      lines.push(line);
    }
    return lines;
  }
}
