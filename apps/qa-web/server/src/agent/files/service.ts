// Files the user gives the agent: a PRD, a prototype, a data sheet, a log.
// The original goes into the conversation's sandbox, where the sub-agent can
// open it; its text is read out there too, so the main agent can read it
// whatever the format. Nothing about one kind of file is special here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { shellQuote } from '../../core/harness.js';
import type { SandboxClient } from '../../services/sandboxClient.js';
import type { AgentStore } from '../store.js';
import type { Attachment, Conversation, FileKind, UploadedFile } from '../types.js';

export type FileSandbox = Pick<SandboxClient, 'writeFile' | 'readFileBytes' | 'deleteFile' | 'runCommand'>;

export interface FileServiceDeps {
  store: AgentStore;
  sandbox: FileSandbox;
  /** The sandbox of a conversation, made when there is none. */
  sandboxOf(conv: Conversation): Promise<string>;
  /** Where files go; tests point it at a folder of their own. */
  root?: string;
  maxBytes?: number;
}

export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 20;
const MAX_FILES = 200;
const EXTRACT_TIMEOUT_MS = 60_000;

const KINDS: Record<FileKind, string> = {
  pdf: 'PDF',
  word: 'Word',
  excel: 'Excel',
  slides: 'PPT',
  html: '网页',
  text: '文本',
  image: '图片',
  media: '音视频',
  archive: '压缩包',
  other: '文件',
};

const extractor = fs.readFileSync(new URL('./extract.py', import.meta.url), 'utf-8');

export class UploadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A name that is safe as the last part of a path, and still the one the user knows. */
export function safeName(raw: string): string {
  const base = raw.normalize('NFC').split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').replace(/\s+/g, ' ').trim().replace(/^[.\-\s]+/, '');
  if (!clean) return 'file';
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : '';
  // File systems take 255 bytes; the text and the pictures get a longer name.
  let stem = ext ? clean.slice(0, dot) : clean;
  while (Buffer.byteLength(stem + ext) > 180) stem = [...stem].slice(0, -1).join('');
  return stem + ext;
}

function another(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function attachment(f: UploadedFile): Attachment {
  return { id: f.id, name: f.name, size: f.size, kind: f.kind, about: fileLine(f) };
}

/** One file, as the main agent is told about it. */
export function fileLine(f: UploadedFile): string {
  const about = [KINDS[f.kind], formatSize(f.size)];
  if (f.textChars) about.push(`${f.textChars} 字`);
  if (f.images) about.push(`${f.images} 张图`);
  if (f.note) about.push(f.note);
  return `${f.name}（${about.join('，')}）`;
}

/** Told to the sub-agent with every task, once there are files. */
export function fileBrief(files: UploadedFile[]): string {
  const lines = files.slice(-20).map((f) => `- ${f.path}（${KINDS[f.kind]}${f.textPath && f.kind !== 'text' ? `，文字版 ${f.textPath}` : ''}）`);
  return `用户传的文件在沙箱里，和任务有关就去读，原型图和截图也打开看：\n${lines.join('\n')}`;
}

export class FileService {
  readonly maxBytes: number;
  private readonly root: string;
  /** Names being written, so two files with one name sent together do not meet. */
  private readonly writing = new Set<string>();

  constructor(private readonly deps: FileServiceDeps) {
    this.maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;
    this.root = deps.root ?? '/workspace/uploads';
  }

  list(conversationId: string): UploadedFile[] {
    return this.deps.store.listFiles(conversationId);
  }

  get(conversationId: string, id: string): UploadedFile | null {
    return this.list(conversationId).find((f) => f.id === id) ?? null;
  }

  /** The file with this name, or the only one whose name holds it. */
  find(conversationId: string, name: string): UploadedFile | null {
    const files = this.list(conversationId);
    const exact = files.filter((f) => f.name === name || f.id === name || f.path === name).pop();
    if (exact) return exact;
    const like = files.filter((f) => f.name.toLowerCase().includes(name.toLowerCase()));
    return like.length === 1 ? like[0] : null;
  }

  async add(conv: Conversation, rawName: string, bytes: Buffer): Promise<UploadedFile> {
    if (!bytes.length) throw new UploadError(400, '这是个空文件');
    if (bytes.length > this.maxBytes) throw new UploadError(413, `文件太大，最多 ${formatSize(this.maxBytes)}`);
    const { store, sandbox } = this.deps;
    if (this.list(conv.id).length >= MAX_FILES) throw new UploadError(400, `一个会话最多传 ${MAX_FILES} 个文件`);
    const sandboxId = await this.deps.sandboxOf(conv);
    const wanted = safeName(rawName);
    const taken = new Set(this.list(conv.id).map((f) => f.name));
    const key = (n: string): string => `${conv.id}/${n}`;
    let name = wanted;
    for (let n = 2; taken.has(name) || this.writing.has(key(name)); n++) name = another(wanted, n);
    this.writing.add(key(name));
    try {
      const path = `${this.root}/${name}`;
      const textPath = `${this.root}/.text/${name}.txt`;
      await sandbox.writeFile(sandboxId, path, bytes);
      const read = await this.extract(sandboxId, path, textPath);
      const file: UploadedFile = {
        id: `file_${crypto.randomBytes(6).toString('hex')}`,
        conversationId: conv.id,
        messageId: null,
        sandboxId,
        name,
        size: bytes.length,
        path,
        ...read,
        textPath: read.textChars ? textPath : '',
        createdAt: new Date().toISOString(),
      };
      store.addFile(file);
      return file;
    } finally {
      this.writing.delete(key(name));
    }
  }

  /** Reads the text out of the file, in the sandbox. A file it cannot read is still there for the sub-agent. */
  private async extract(sandboxId: string, path: string, textPath: string): Promise<Pick<UploadedFile, 'kind' | 'textChars' | 'images' | 'note'>> {
    try {
      const res = await this.deps.sandbox.runCommand(sandboxId, `python3 -I - ${shellQuote(path)} ${shellQuote(textPath)}`, { stdin: extractor, timeoutMs: EXTRACT_TIMEOUT_MS });
      const said = JSON.parse(res.stdout.trim().split('\n').pop() ?? '') as { kind: string; chars: number; images: number; note: string };
      return {
        kind: said.kind in KINDS ? (said.kind as FileKind) : 'other',
        textChars: Number(said.chars) || 0,
        images: Number(said.images) || 0,
        note: String(said.note ?? '').slice(0, 200),
      };
    } catch {
      return { kind: 'other', textChars: 0, images: 0, note: '没能读出文字' };
    }
  }

  /** Takes back a file that was not sent yet. */
  async remove(file: UploadedFile): Promise<void> {
    if (file.messageId) throw new UploadError(409, '这个文件已经发出去了');
    this.deps.store.deleteFile(file.id);
    const { sandbox } = this.deps;
    await Promise.all([file.path, file.textPath, file.images ? file.textPath.replace(/\.txt$/, '.files') : ''].filter(Boolean).map((p) => sandbox.deleteFile(file.sandboxId, p, true).catch(() => undefined)));
  }

  async bytes(file: UploadedFile): Promise<Buffer | null> {
    return (await this.deps.sandbox.readFileBytes(file.sandboxId, file.path))?.bytes ?? null;
  }

  /** A part of the file's text. Null when there is none any more. */
  async text(file: UploadedFile, offset: number, limit: number): Promise<{ text: string; total: number } | null> {
    if (!file.textPath) return null;
    const got = await this.deps.sandbox.readFileBytes(file.sandboxId, file.textPath);
    if (!got) return null;
    const all = got.bytes.toString('utf-8');
    return { text: all.slice(offset, offset + limit), total: all.length };
  }
}
