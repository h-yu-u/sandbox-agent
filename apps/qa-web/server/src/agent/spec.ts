// The plan for a piece of work the user wants to see before it is built:
// what gets done, how each part will be accepted, and what is still unclear.
// One per conversation. It is written by the main agent, agreed to by the
// user, and then kept up to date part by part while the work goes on.
import type { AgentStore } from './store.js';
import type { Conversation, Spec, SpecItem, SpecItemState, SpecQuestion } from './types.js';

export const ITEM_STATES: readonly SpecItemState[] = ['todo', 'doing', 'passed', 'failed', 'skipped'];
const MAX_ITEMS = 30;
const MAX_QUESTIONS = 10;

export const STATE_WORDS: Record<SpecItemState, string> = { todo: '没做', doing: '在做', passed: '通过', failed: '没通过', skipped: '不做了' };

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const objects = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)) : []);

export interface SpecInput {
  title?: unknown;
  summary?: unknown;
  items?: unknown;
  questions?: unknown;
}

export class SpecBook {
  constructor(
    private readonly store: AgentStore,
    private readonly onChange?: (spec: Spec | null, conversationId: string) => void,
  ) {}

  get(conversationId: string): Spec | null {
    return this.store.getSpec(conversationId);
  }

  private save(spec: Spec): Spec {
    const open = spec.items.some((i) => i.state !== 'passed' && i.state !== 'skipped');
    const next: Spec = { ...spec, state: spec.state === 'draft' ? 'draft' : open ? 'agreed' : 'done', updatedAt: new Date().toISOString() };
    if (this.store.getConversation(spec.conversationId)) {
      this.store.saveSpec(next);
      this.onChange?.(next, spec.conversationId);
    }
    return next;
  }

  /** Writes a plan, or a new version of it. What was already done and answered stays. A string says what is wrong. */
  write(conv: Conversation, input: SpecInput, settled = false): Spec | string {
    const title = text(input.title, 120);
    if (!title) return '方案要有标题';
    const given = objects(input.items);
    if (!given.length) return 'items 至少写一项';
    if (given.length > MAX_ITEMS) return `最多 ${MAX_ITEMS} 项，合并一些`;
    const before = this.get(conv.id);
    // A change to what the user agreed to before. A first plan always waits for a yes.
    const agreed = settled && !!before && before.state !== 'draft';
    const items: SpecItem[] = [];
    for (const [i, it] of given.entries()) {
      const name = text(it.title, 160);
      const done = text(it.done, 600);
      if (!name || !done) return `第 ${i + 1} 项要有 title 和 done（怎么算做完）`;
      const old = before?.items.find((o) => o.title === name);
      items.push({
        id: String(i + 1),
        title: name,
        detail: text(it.detail, 1200),
        done,
        repo: text(it.repo, 200),
        // Accepted against another bar than it has now.
        state: old && old.done === done ? old.state : 'todo',
        note: old && old.done === done ? old.note : '',
      });
    }
    const questions: SpecQuestion[] = objects(input.questions)
      .slice(0, MAX_QUESTIONS)
      .flatMap((q, i) => {
        const words = text(q.text, 400);
        if (!words) return [];
        const options = (Array.isArray(q.options) ? q.options : []).map((o) => text(o, 120)).filter(Boolean).slice(0, 5);
        return [{ id: String(i + 1), text: words, options, answer: before?.questions.find((o) => o.text === words)?.answer ?? '' }];
      });
    const now = new Date().toISOString();
    return this.save({
      conversationId: conv.id,
      title,
      summary: text(input.summary, 1200),
      items,
      questions,
      state: agreed ? 'agreed' : 'draft',
      version: (before?.version ?? 0) + 1,
      writtenAt: now,
      agreedAt: agreed ? now : null,
      createdAt: before?.createdAt ?? now,
      updatedAt: now,
    });
  }

  /** The user said something since the plan was written. Without that nobody can have agreed to it. */
  heard(spec: Spec): boolean {
    return this.store.listMessages(spec.conversationId, 50).some((m) => m.role === 'user' && m.createdAt >= spec.writtenAt);
  }

  /** The user said yes, maybe with answers to what was open. */
  agree(conversationId: string, answers: Record<string, unknown> = {}): Spec | null {
    const spec = this.get(conversationId);
    if (!spec) return null;
    return this.save({
      ...this.answered(spec, answers),
      state: 'agreed',
      agreedAt: spec.agreedAt ?? new Date().toISOString(),
    });
  }

  private answered(spec: Spec, answers: Record<string, unknown>): Spec {
    return { ...spec, questions: spec.questions.map((q) => ({ ...q, answer: text(answers[q.id], 1000) || q.answer })) };
  }

  answer(conversationId: string, answers: Record<string, unknown>): Spec | null {
    const spec = this.get(conversationId);
    return spec ? this.save(this.answered(spec, answers)) : null;
  }

  /** Records how far parts of it are. Returns what it could not use. */
  mark(conversationId: string, marks: unknown): { spec: Spec; problems: string[] } | null {
    const spec = this.get(conversationId);
    if (!spec) return null;
    const problems: string[] = [];
    const items = spec.items.map((i) => ({ ...i }));
    for (const m of objects(marks)) {
      const item = items.find((i) => i.id === String(m.id));
      const state = m.state as SpecItemState;
      const note = text(m.note, 600);
      if (!item) problems.push(`没有第 ${String(m.id)} 项`);
      else if (!ITEM_STATES.includes(state)) problems.push(`第 ${item.id} 项：state 只能是 ${ITEM_STATES.join(' / ')}`);
      // "Passed" has to come with what was looked at.
      else if ((state === 'passed' || state === 'failed') && !note) problems.push(`第 ${item.id} 项：写明怎么验的、看到了什么，没验过不能标${STATE_WORDS[state]}`);
      else Object.assign(item, { state, note: note || (state === 'doing' ? '' : item.note) });
    }
    return { spec: this.save({ ...spec, items }), problems };
  }

  remove(conversationId: string): void {
    this.store.deleteSpec(conversationId);
    this.onChange?.(null, conversationId);
  }
}

function itemLine(i: SpecItem): string {
  return `${i.id}. ${i.title}${i.repo ? `（${i.repo}）` : ''}${i.detail ? `：${i.detail}` : ''}\n   验收：${i.done}`;
}

/** The lines the main agent sees in every turn. */
export function specLines(spec: Spec): string[] {
  const settled = spec.items.filter((i) => i.state === 'passed' || i.state === 'skipped').length;
  const state =
    spec.state === 'draft' ? '用户还没确认，先不要动手改代码。用户同意了就用 spec_update 记下来再开始' : spec.state === 'done' ? '都做完了' : `用户已确认，${settled} / ${spec.items.length} 项做完`;
  const clip = (s: string): string => (s.length > 220 ? `${s.slice(0, 220)}…` : s);
  return [
    `- 方案“${spec.title}”（${state}）：`,
    ...spec.items.map((i) => `  - ${i.id} [${STATE_WORDS[i.state]}] ${i.title}${i.repo ? `（${i.repo}）` : ''}。验收：${clip(i.done)}${i.note ? `。记录：${clip(i.note)}` : ''}`),
    ...spec.questions.map((q) => `  - 疑问 ${q.id}：${clip(q.text)} ${q.answer ? `用户答：${clip(q.answer)}` : '还没答'}`),
  ];
}

/** Told to the sub-agent: the whole, of which its task is a part. Before the user agreed, only to leave it alone. */
export function specBrief(spec: Spec): string {
  if (spec.state === 'draft') return `方案“${spec.title}”还在等用户确认：不要动手做它里面的内容。任务只是了解情况时，只读不改。`;
  const answers = spec.questions.filter((q) => q.answer).map((q) => `- ${q.text} 用户答：${q.answer}`);
  return (
    `用户确认过的方案“${spec.title}”，给你看全貌。这次只做上面任务里说的部分，按它的验收标准检查自己做的，做不到或者和方案对不上就在结果里说明：\n` +
    (spec.summary ? `${spec.summary}\n` : '') +
    spec.items.filter((i) => i.state !== 'skipped').map(itemLine).join('\n') +
    (answers.length ? `\n确认过的问题：\n${answers.join('\n')}` : '')
  );
}

/** What the user's "yes" says in the chat. */
export function agreedMessage(spec: Spec): string {
  const answers = spec.questions.filter((q) => q.answer).map((q) => `${q.text} ${q.answer}`);
  return ['就按这个方案做。', ...answers].join('\n');
}
