// Lets the main agent read what the user uploaded. It gets the text; a
// picture or a scan it can only hand on, because the main model may not see.
import type { FileService } from '../files/service.js';
import type { ToolDef } from './registry.js';

const PAGE_CHARS = 12_000;
/** A tool result is cut at 16 000 characters of JSON, where line breaks and quotes count twice. */
const PAGE_JSON_CHARS = 15_000;

function fit(text: string): string {
  let out = text;
  for (let over = JSON.stringify(out).length - PAGE_JSON_CHARS; over > 0; over = JSON.stringify(out).length - PAGE_JSON_CHARS) out = out.slice(0, out.length - Math.ceil(over / 2));
  return out;
}

export function fileTools(deps: { files: FileService }): ToolDef[] {
  const { files } = deps;
  const read: ToolDef = {
    name: 'file_read',
    description:
      '读用户传的文件（PRD、需求文档、表格、日志等）的文字，PDF、Word、Excel、PPT、网页和各种文本都能读。一次最多一万二千字，没读完就按返回的 next 接着读。' +
      '图片和扫描件读不出文字，要看内容就派子 Agent 打开 path。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '文件名' },
        offset: { type: 'integer', description: '从第几个字开始，默认 0' },
      },
      required: ['name'],
    },
    label: '文件',
    icon: 'file',
    risk: 'low',
    target: (a) => (typeof a.name === 'string' ? a.name : undefined),
    template: (a) => `读一下${typeof a.name === 'string' ? a.name : '文件'}`,
    async run(args, ctx) {
      const file = files.find(ctx.conversation.id, String(args.name).trim());
      if (!file) {
        const names = files.list(ctx.conversation.id).map((f) => f.name);
        return { ok: false, summary: '没有这个文件', content: { ok: false, error: names.length ? '没有叫这个名字的文件' : '用户还没有传过文件', files: names } };
      }
      const offset = Math.max(0, Number(args.offset) || 0);
      const got = await files.text(file, offset, PAGE_CHARS);
      if (!got) {
        return {
          ok: true,
          summary: file.kind === 'image' ? '是图片，要派子 Agent 看' : '读不出文字',
          content: { name: file.name, kind: file.kind, path: file.path, text: null, note: `${file.note || '没有能读的文字'}。需要里面的内容时，派子 Agent 打开 path 看，不要猜。` },
        };
      }
      const text = fit(got.text);
      const end = offset + text.length;
      return {
        ok: true,
        summary: end < got.total ? `读到 ${end} / ${got.total} 字` : `${got.total} 字，读完了`,
        content: { name: file.name, path: file.path, from: offset, total: got.total, ...(end < got.total ? { next: end } : {}), ...(file.note ? { note: file.note } : {}), text },
      };
    },
  };
  return [read];
}
