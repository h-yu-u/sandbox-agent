// Uploads against real files: the extractor runs on this machine, as it does in the sandbox.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { safeName } from '../src/agent/files/service.js';
import { createAgentRoutes } from '../src/agent/http.js';
import { AgentStore } from '../src/agent/store.js';
import { say, setup, toolCall, type SetupOptions } from './agentKit.js';
import { LocalSandbox, tempDir } from './gitKit.js';

let root = '';
beforeEach(() => void (root = tempDir()));
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const place = (maxBytes?: number): SetupOptions => ({ uploads: { sandbox: new LocalSandbox(), root: path.join(root, 'uploads'), ...(maxBytes ? { maxBytes } : {}) } });

/** An Office file from its parts; a value that starts with 0x is bytes. */
function zip(parts: Record<string, string>): Buffer {
  const file = path.join(root, 'made.zip');
  execFileSync('python3', ['-I', '-c', 'import sys,json,zipfile\nz=zipfile.ZipFile(sys.argv[1],"w")\nfor k,v in json.load(sys.stdin).items(): z.writestr(k, bytes.fromhex(v[2:]) if v.startswith("0x") else v)\nz.close()', file], { input: JSON.stringify(parts) });
  return fs.readFileSync(file);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const p = (text: string, style = ''): string => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`;
const prd = (): Buffer =>
  zip({
    '[Content_Types].xml': '<Types/>',
    'word/styles.xml': `<w:styles ${W}><w:style w:styleId="2"><w:name w:val="heading 2"/><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style><w:style w:styleId="1"><w:name w:val="heading 1"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style></w:styles>`,
    'word/numbering.xml': `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseCounting"/><w:lvlText w:val="%1、"/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
    'word/_rels/document.xml.rels': '<Relationships><Relationship Id="rId7" Type="x/image" Target="media/a.png"/></Relationships>',
    'word/media/a.png': '0x89504e47',
    'word/comments.xml': `<w:comments ${W}><w:comment w:id="3" w:author="产品">${p('上限待定')}</w:comment></w:comments>`,
    'word/document.xml': `<w:document ${W}><w:body>${p('背景', '1')}${p('运营每天手工导数据。')}${p('范围', '1')}${p('筛选', '2')}${p('导出', '2')}<w:p><w:r><w:t>最多一万行</w:t></w:r><w:del><w:r><w:delText>五千行</w:delText></w:r></w:del><w:r><w:commentReference w:id="3"/></w:r></w:p><w:tbl><w:tr><w:tc>${p('字段')}</w:tc><w:tc>${p('说明')}</w:tc></w:tr><w:tr><w:tc>${p('order_id')}</w:tc><w:tc>${p('订单号')}</w:tc></w:tr></w:tbl><w:p><w:r><w:drawing><a:blip r:embed="rId7"/></w:drawing></w:r></w:p></w:body></w:document>`,
  });

describe('reading uploads', () => {
  it('reads a Word file with its numbers, tables, comments and pictures', async () => {
    const kit = setup(() => say('好'), place());
    const f = await kit.files.add(kit.store.getConversation('qa_1')!, 'PRD.docx', prd());
    expect(f).toMatchObject({ kind: 'word', images: 1, note: '', messageId: null });
    const { text, total } = (await kit.files.text(f, 0, 10_000))!;
    expect(text).toContain('# 一、 背景');
    expect(text).toContain('## 1. 筛选');
    expect(text).toContain('## 2. 导出');
    expect(text).toContain('最多一万行[批注3]');
    expect(text).not.toContain('五千行');
    expect(text).toContain('| order_id | 订单号 |');
    expect(text).toContain('- [批注3] 产品：上限待定');
    const picture = /\[图片：(.+?)\]/.exec(text)![1];
    expect(fs.readFileSync(picture).toString('hex')).toBe('89504e47');
    expect(total).toBe(text.length);
    expect((await kit.files.text(f, 2, 2))!.text).toBe(text.slice(2, 4));
  });

  it('reads sheets, slides, pages, old encodings and archives', async () => {
    const kit = setup(() => say('好'), place());
    const read = async (name: string, bytes: Buffer): Promise<string> => {
      const f = await kit.files.add(kit.store.getConversation('qa_1')!, name, bytes);
      return `${f.kind}|${f.note}|${(await kit.files.text(f, 0, 10_000))?.text ?? ''}`;
    };
    const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const sheet = zip({
      '[Content_Types].xml': '<Types/>',
      'xl/workbook.xml': `<workbook ${R}><sheets><sheet name="需求" r:id="rId1"/><sheet name="旧" state="hidden" r:id="rId2"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>编号</t></si><si><r><t>截</t></r><r><t>止</t></r></si></sst>',
      'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="170" formatCode="yyyy&quot;年&quot;m"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="170"/></cellXfs></styleSheet>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row><c r="A2"><v>1.5</v></c><c r="C2" s="1"><v>46402</v></c></row></sheetData></worksheet>',
      'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
    });
    expect(await read('需求.xlsx', sheet)).toBe('excel||## 需求\n\n| 编号 |  | 截止 |\n| --- | --- | --- |\n| 1.5 |  | 2027-01-15 |\n\n## 旧（隐藏的表）\n\n（空）');
    const slides = zip({
      '[Content_Types].xml': '<Types/>',
      'ppt/presentation.xml': `<p xmlns:p="p" ${R}><p:sldIdLst><p:sldId id="256" r:id="rId9"/></p:sldIdLst></p>`,
      'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId9" Target="slides/slide4.xml"/></Relationships>',
      'ppt/slides/slide4.xml': '<s><sp><txBody><p><r><t>方</t></r><r><t>案</t></r></p></txBody></sp></s>',
    });
    expect(await read('a.pptx', slides)).toBe('slides||## 第 1 页\n\n方案');
    expect(await read('p.html', Buffer.from('<h1>标题</h1><script>alert(1)</script><p>正文</p>'))).toBe('html||# 标题\n\n正文');
    expect(await read('旧.txt', Buffer.from('d6d0cec4', 'hex'))).toBe('text||中文');
    expect(await read('图.zip', zip({ '原型/首页.png': '0x00' }))).toContain('archive||压缩包里有 1 个文件');
    expect(await read('a.png', Buffer.from('89504e47', 'hex'))).toBe('image||');
    expect(await read('old.doc', Buffer.from('d0cf11e0a1b11ae1', 'hex'))).toMatch(/^word\|旧版 Office 格式/);
    expect(await read('bad.docx', Buffer.from('PK\u0003\u0004junk'))).toMatch(/^other\|文件读不了/);
    expect(await read('core.bin', Buffer.from([1, 0, 2, 0]))).toBe('other||');
  });

  it.skipIf(spawnSync('pdftotext', ['-v']).error)('reads a PDF, and says when it is a scan', async () => {
    const pdf = (stream: string): Buffer => {
      const objects = [
        '<</Type/Catalog/Pages 2 0 R>>',
        '<</Type/Pages/Kids[3 0 R]/Count 1>>',
        '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
        `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
        '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
      ];
      let out = '%PDF-1.4\n';
      const at = objects.map((o, i) => {
        const pos = out.length;
        out += `${i + 1} 0 obj\n${o}\nendobj\n`;
        return pos;
      });
      const start = out.length;
      out += `xref\n0 6\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${start}\n%%EOF`;
      return Buffer.from(out);
    };
    const kit = setup(() => say('好'), place());
    const conv = kit.store.getConversation('qa_1')!;
    const text = await kit.files.add(conv, 'PRD.pdf', pdf('BT /F1 18 Tf 20 100 Td (Export orders as CSV) Tj ET'));
    expect(text).toMatchObject({ kind: 'pdf', note: '' });
    expect((await kit.files.text(text, 0, 1000))!.text).toMatch(/^## 第 1 页\n\n\s*Export orders as CSV$/);
    expect(await kit.files.add(conv, 'scan.pdf', pdf(''))).toMatchObject({ kind: 'pdf', textChars: 0, note: expect.stringContaining('扫描件') });
  });

  it('keeps names safe and apart', async () => {
    expect(safeName('../../etc/passwd')).toBe('passwd');
    expect(safeName('C:\\docs\\需求 v2.docx')).toBe('需求 v2.docx');
    expect(safeName('--rf\u202e.env')).toBe('rf.env');
    expect(safeName(' ..')).toBe('file');
    const long = safeName(`${'需'.repeat(200)}.docx`);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(180);
    expect(long).toMatch(/\.docx$/);
    const kit = setup(() => say('好'), place(10));
    const conv = kit.store.getConversation('qa_1')!;
    const made = await Promise.all(['a', 'b', 'c'].map((x) => kit.files.add(conv, "it's.txt", Buffer.from(x))));
    expect(made.map((f) => f.name).sort()).toEqual(["it's-2.txt", "it's-3.txt", "it's.txt"]);
    expect(await Promise.all(made.map(async (f) => (await kit.files.text(f, 0, 9))!.text))).toEqual(['a', 'b', 'c']);
    await expect(kit.files.add(conv, 'big.txt', Buffer.alloc(11))).rejects.toThrow('文件太大');
  });
});

/** What the model was told by its tool calls. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const toolResults = (kit: ReturnType<typeof setup>): any[] => kit.model.calls.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(String(m.content)));

describe('uploads in a conversation', () => {
  it('sends a file with a message, lets the main agent read it, and tells the sub-agent', async () => {
    const kit = setup((req, n) => {
      if (n === 1) return toolCall('file_read', { intent: '读需求', name: 'PRD' });
      if (n === 2) return toolCall('run_in_sandbox', { intent: '照着改', kind: 'code', task: '做导出' });
      return say(`读到了${req.messages.length}`);
    }, place());
    const conv = kit.store.getConversation('qa_1')!;
    const f = await kit.files.add(conv, 'PRD.docx', prd());
    const unsent = await kit.files.add(conv, '草稿.txt', Buffer.from('没发出去'));
    await kit.runtime.postMessage('qa_1', '', {}, undefined, [{ id: f.id, name: f.name, size: f.size, kind: f.kind, about: 'PRD.docx（Word）' }]).done;
    expect(kit.model.calls[0].messages[1]).toEqual({ role: 'user', content: '[附件] PRD.docx（Word）' });
    const [read] = toolResults(kit);
    expect(read).toMatchObject({ name: 'PRD.docx', from: 0, text: expect.stringContaining('运营每天手工导数据') });
    expect(read.next).toBeUndefined();
    expect(kit.sandbox.cmds[0]).toContain(f.path);
    expect(kit.sandbox.cmds[0]).not.toContain(unsent.path);
    expect(kit.store.listMessages('qa_1')[0].attachments).toMatchObject([{ id: f.id, name: 'PRD.docx' }]);
    await expect(kit.files.remove(kit.files.get('qa_1', f.id)!)).rejects.toThrow('已经发出去');
    await kit.files.remove(unsent);
    expect(fs.existsSync(unsent.path)).toBe(false);
  });

  it('hands out a long file in parts, and says when there is no text', async () => {
    const long = Array.from({ length: 4000 }, (_, i) => `"第${i}行"`).join('\n');
    const kit = setup((_r, n) => (n === 1 ? toolCall('file_read', { intent: '读', name: 'log.txt' }) : n === 2 ? toolCall('file_read', { intent: '看图', name: 'a.png' }) : say('好')), place());
    const conv = kit.store.getConversation('qa_1')!;
    await kit.files.add(conv, 'log.txt', Buffer.from(long));
    await kit.files.add(conv, 'a.png', Buffer.from('89504e47', 'hex'));
    await kit.runtime.postMessage('qa_1', '看看').done;
    const [part, picture] = toolResults(kit);
    expect(part.total).toBe(long.length);
    expect(part.text).toBe(long.slice(0, part.next));
    expect(part.next).toBeGreaterThan(5000);
    expect(picture).toMatchObject({ kind: 'image', text: null, note: expect.stringContaining('派子 Agent') });
  });

  it('takes, serves and gives back files over HTTP', async () => {
    const kit = setup(() => say('好'), place(64));
    const routes = createAgentRoutes({ ...kit, models: kit.router });
    const srv = http.createServer(async (req, res) => {
      if (!(await routes(req, res, new URL(req.url ?? '/', 'http://x')))) res.writeHead(404).end('{}');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/conversations/qa_1`;
    const put = (name: string, body: string | Buffer) => fetch(`${at}/files?name=${encodeURIComponent(name)}`, { method: 'POST', body: typeof body === 'string' ? body : new Uint8Array(body) });
    try {
      const res = await put('页面.html', '<script>alert(1)</script>你好');
      expect(res.status).toBe(201);
      const { file } = (await res.json()) as { file: { id: string } };
      expect(file).toMatchObject({ name: '页面.html', kind: 'html', about: expect.stringContaining('2 字') });
      expect(JSON.stringify(file)).not.toContain(root);
      const got = await fetch(`${at}/files/${file.id}`);
      expect(await got.text()).toContain('你好');
      expect(got.headers.get('content-disposition')).toMatch(/^attachment; filename\*=UTF-8''%E9/);
      expect(got.headers.get('content-type')).toBe('application/octet-stream');
      expect((await put('big.bin', Buffer.alloc(65))).status).toBe(413);
      expect((await put('empty.txt', '')).status).toBe(400);
      const post = (body: unknown) => fetch(`${at}/messages`, { method: 'POST', body: JSON.stringify(body) });
      expect((await post({ content: '', attachments: ['file_nope'] })).status).toBe(400);
      expect((await post({ content: '', attachments: [] })).status).toBe(400);
      expect((await post({ content: '', attachments: [file.id] })).status).toBe(202);
      expect((await fetch(`${at}/files/${file.id}`, { method: 'DELETE' })).status).toBe(409);
      expect((await fetch(`${at}/files/file_other`)).status).toBe(404);
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });

  it('opens a database from before uploads', () => {
    const file = path.join(root, 'agent.db');
    const old = new AgentStore(file);
    old.createConversation({ id: 'c', kind: 'side', title: 't' });
    old.close();
    const again = new AgentStore(file);
    again.addMessage({ id: 'm', conversationId: 'c', turnId: null, role: 'user', kind: 'chat', content: 'x', attachments: [], createdAt: '1' });
    expect(again.listMessages('c')[0].attachments).toEqual([]);
    again.close();
  });
});
