// What a message sent while a turn runs means: a question to answer now,
// something to add, a change of direction, or stop.
import type { ModelRequest, ModelRole } from './model/types.js';
import type { AgentStep } from './types.js';

export type InterjectKind = 'question' | 'add' | 'redirect' | 'stop';

export interface Verdict {
  kind: InterjectKind;
  /** What to tell the user right away. */
  reply: string;
}

const TAIL = '[吧了啊呀。.!！~～\\s]*';
const STOP = new RegExp(`^(停|停下|停止|停一下|先停|先停下|别做了|别测了|别跑了|不用了|取消|stop)${TAIL}$`, 'i');
const YES = new RegExp(`^(同意|批准|可以|可以的|行|好|好的|没问题|确认|ok|yes)${TAIL}$`, 'i');
const NO = new RegExp(`^(拒绝|不同意|不批准|不行|不可以|不要|别|(先)?跳过|(先)?不填|no)${TAIL}$`, 'i');

/** Messages that need no model to read. Approval words only count as an answer while an approval waits. */
export function quickIntent(text: string): 'stop' | 'yes' | 'no' | null {
  const t = text.trim();
  if (STOP.test(t)) return 'stop';
  if (YES.test(t)) return 'yes';
  if (NO.test(t)) return 'no';
  return null;
}

const SYSTEM = `你是一个正在干活的同事。用户在你干活的时候又发来一条消息，判断它是哪一类，并写一句马上回给用户的话。

类别：
- question：问进度、问刚才的情况、闲聊。只根据下面的活动记录回答，记录里没有的就说还不知道。不影响手上的活。
- add：补充要求、多测一项、提供账号之类的信息。会等手上这一步做完再处理。
- redirect：改变目标、否定现在的做法、要求先做别的。会马上放下手上这一步。
- stop：要求停下来，不做了。

拿不准是 add 还是 redirect 时选 add。
回话用中文，最多两句，像同事说话，不报命令名和技术细节，不说“好的！”。

只输出一个 JSON 对象，不要有别的文字：{"kind":"question|add|redirect|stop","reply":"…"}`;

export interface InterjectContext {
  request: string;
  headline: string;
  elapsed: string;
  steps: AgentStep[];
  text: string;
  /** What the card is waiting for the user to do. */
  waitingFor?: string;
}

function activity(ctx: InterjectContext): string {
  const lines = ctx.steps
    .filter((s) => s.kind !== 'model')
    .slice(-20)
    .map((s) => {
      const mark = s.kind === 'say' ? '说' : s.ok === true ? '完成' : s.ok === false ? '失败' : '进行中';
      const detail = s.ok === false && s.detail ? `（${s.detail.slice(0, 120)}）` : '';
      return `- [${mark}] ${s.label}${detail}`;
    });
  return [
    `手上的活：${ctx.request.slice(0, 800)}`,
    `现在：${ctx.headline}，已经 ${ctx.elapsed}`,
    ...(ctx.waitingFor ? [ctx.waitingFor] : []),
    `活动记录：\n${lines.join('\n') || '- 刚开始'}`,
    `用户刚发来：${ctx.text.slice(0, 2000)}`,
  ].join('\n\n');
}

const KINDS = new Set<string>(['question', 'add', 'redirect', 'stop']);

/** Reads the model's JSON, with or without a code fence or words around it. */
export function parseVerdict(raw: string): Verdict | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(raw.slice(start, end + 1)) as { kind?: unknown; reply?: unknown };
    if (typeof v.kind !== 'string' || !KINDS.has(v.kind)) return null;
    return { kind: v.kind as InterjectKind, reply: typeof v.reply === 'string' ? v.reply.trim().slice(0, 400) : '' };
  } catch {
    return null;
  }
}

/** Asks the fast model. When it cannot tell, the message is queued: nothing is lost and nothing is interrupted. */
export async function readInterjection(
  models: { call(role: ModelRole, req: ModelRequest): Promise<{ text: string }> },
  ctx: InterjectContext,
  signal?: AbortSignal,
): Promise<Verdict> {
  try {
    const res = await models.call('fast', {
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: activity(ctx) },
      ],
      signal,
    });
    const verdict = parseVerdict(res.text);
    if (verdict) return verdict;
  } catch {
    // fall through
  }
  return { kind: 'add', reply: '收到，做完手上这一步就处理。' };
}
