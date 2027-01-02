// The plan the user agrees to before something larger is built, and the
// record of which parts of it have been checked.
import type { SpecBook } from '../spec.js';
import type { ToolDef } from './registry.js';

export function specTools(deps: { specs: SpecBook }): ToolDef[] {
  const { specs } = deps;

  const write: ToolDef = {
    name: 'spec_write',
    description:
      '写一份方案给用户确认：要做成什么、拆成哪几项、每一项怎么算做完、还有哪些不清楚。用户给了 PRD、要做新功能、或者改动牵涉好几处时，读完需求和现有代码之后用它，写完就停下等用户点头。' +
      '一两处的小改动不用写。用户要调整方案时，把改好的完整方案再写一次，做完的项会保留。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '要做的事，例如“订单导出”' },
        summary: { type: 'string', description: '两三句话：做成什么样、打算怎么做、明确不做什么' },
        items: {
          type: 'array',
          description: '按动手顺序排，一般 2 到 8 项，每项能单独验收',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '做什么，一句话' },
              detail: { type: 'string', description: '改哪里、怎么改，写到用户能判断对不对' },
              done: { type: 'string', description: '验收标准：在哪里、做什么操作、应该看到什么' },
              repo: { type: 'string', description: '改哪个仓库，只有一个仓库时不填' },
            },
            required: ['title', 'done'],
          },
        },
        questions: {
          type: 'array',
          description: '需求里没写清、猜错了会返工的问题，最多几个。能从需求或代码里找到答案的不要问',
          items: {
            type: 'object',
            properties: { text: { type: 'string' }, options: { type: 'array', items: { type: 'string' }, description: '可选的答案，把你建议的放第一个' } },
            required: ['text'],
          },
        },
        agreed: { type: 'boolean', description: '用户同意过上一版，这次只是照他说的改，才设为 true。第一版总要等用户确认' },
      },
      required: ['title', 'items'],
    },
    label: '方案',
    icon: 'plan',
    risk: 'low',
    target: (a) => (typeof a.title === 'string' ? a.title : undefined),
    template: () => '写一份方案给你确认',
    async run(args, ctx) {
      const spec = specs.write(ctx.conversation, args, args.agreed === true);
      if (typeof spec === 'string') return { ok: false, summary: spec, content: { ok: false, error: spec } };
      if (spec.state === 'draft') ctx.wrapUp('方案已经显示在右侧，等用户确认。用两三句话说重点：打算怎么做、最需要用户定的是什么。不要把方案抄一遍，也不要现在动手。');
      return {
        ok: true,
        summary: `${spec.items.length} 项${spec.questions.length ? `，${spec.questions.length} 个问题` : ''}`,
        content: { ok: true, state: spec.state, items: spec.items.map((i) => ({ id: i.id, title: i.title, state: i.state })), questions: spec.questions.map((q) => ({ id: q.id, text: q.text, answer: q.answer })) },
      };
    },
  };

  const update: ToolDef = {
    name: 'spec_update',
    description:
      '更新方案的进度。用户用话同意了方案，就设 agreed=true；回答了里面的疑问，就写进 answers。' +
      '开始做哪几项就标 doing；按验收标准验过以后标 passed 或 failed，note 写怎么验的、看到了什么。没有验过的不能标 passed。',
    parameters: {
      type: 'object',
      properties: {
        agreed: { type: 'boolean', description: '用户明确同意了方案' },
        answers: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string', description: '疑问的编号' }, answer: { type: 'string' } }, required: ['id', 'answer'] },
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '第几项' },
              state: { type: 'string', enum: ['todo', 'doing', 'passed', 'failed', 'skipped'] },
              note: { type: 'string', description: '怎么验的、结果是什么' },
            },
            required: ['id', 'state'],
          },
        },
      },
    },
    label: '方案',
    icon: 'plan',
    risk: 'low',
    template: (a) => (a.agreed === true ? '记下你同意了方案' : '更新方案的进度'),
    async run(args, ctx) {
      const id = ctx.conversation.id;
      let spec = specs.get(id);
      if (!spec) return { ok: false, summary: '还没有方案', content: { ok: false, error: '还没有方案，先用 spec_write 写。' } };
      const answers = Object.fromEntries((Array.isArray(args.answers) ? args.answers : []).flatMap((a: unknown) => (a && typeof a === 'object' && 'id' in a && 'answer' in a ? [[String(a.id), a.answer]] : [])));
      if (args.agreed === true && spec.state === 'draft' && !specs.heard(spec)) return { ok: false, summary: '用户还没回话', content: { ok: false, error: '方案写好以后用户还没说过话，不能算同意。等他确认。' } };
      if (args.agreed === true) spec = specs.agree(id, answers) ?? spec;
      else if (Object.keys(answers).length) spec = specs.answer(id, answers) ?? spec;
      let problems: string[] = [];
      if (Array.isArray(args.items) && args.items.length) {
        if (spec.state === 'draft') return { ok: false, summary: '方案还没确认', content: { ok: false, error: '用户还没确认方案，不能开始做。用户同意了就带上 agreed=true。' } };
        const marked = specs.mark(id, args.items);
        if (marked) ({ spec, problems } = marked);
      }
      const passed = spec.items.filter((i) => i.state === 'passed').length;
      return {
        ok: !problems.length,
        summary: problems[0] ?? (spec.state === 'draft' ? '还没确认' : `${passed} / ${spec.items.length} 项通过`),
        content: { ok: !problems.length, ...(problems.length ? { problems } : {}), state: spec.state, items: spec.items.map((i) => ({ id: i.id, title: i.title, state: i.state })) },
      };
    },
  };

  return [write, update];
}
