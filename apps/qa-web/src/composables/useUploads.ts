import { computed, shallowRef } from 'vue';
import type { SenderAttachment } from '@king-design/vue';
import * as api from '../services/agentApi';
import type { Attachment } from '../types/agent';

/** What the input box takes; the server checks again. */
export const UPLOAD_LIMIT = 20;

/**
 * The files waiting in the input box. Each goes to the server as soon as it
 * is added, so a message only carries ids. `conversation` gives the
 * conversation they belong to, starting one when there is none.
 */
export function useUploads(conversation: () => Promise<string | null>) {
  const items = shallowRef<SenderAttachment[]>([]);
  const done = new Map<SenderAttachment['uid'], { conversationId: string; file: Attachment }>();
  const running = new Map<SenderAttachment['uid'], AbortController>();
  /** What waits in the box of a conversation that is not open now. */
  const elsewhere = new Map<string, SenderAttachment[]>();

  const uploading = computed(() => items.value.some((a) => a.status === 'loading'));
  const ready = computed(() => items.value.some((a) => a.status === 'done'));

  function patch(uid: SenderAttachment['uid'], change: Partial<SenderAttachment>): void {
    const apply = (list: SenderAttachment[]): SenderAttachment[] => list.map((a) => (a.uid === uid ? { ...a, ...change } : a));
    items.value = apply(items.value);
    for (const [id, list] of elsewhere) elsewhere.set(id, apply(list));
  }

  async function upload(item: SenderAttachment): Promise<void> {
    const raw = item.raw;
    if (!raw) return;
    const stop = new AbortController();
    running.set(item.uid, stop);
    try {
      const id = await conversation();
      if (!id) throw new Error('会话没有建成');
      if (stop.signal.aborted) return;
      const file = await api.uploadFile(id, raw.name || '粘贴的文件', raw, stop.signal);
      if (stop.signal.aborted) void api.removeFile(id, file.id).catch(() => undefined);
      else {
        done.set(item.uid, { conversationId: id, file });
        patch(item.uid, { status: 'done', percent: 100 });
      }
    } catch (err) {
      if (!stop.signal.aborted) patch(item.uid, { status: 'error', errorText: err instanceof Error ? err.message : '没传上去' });
    } finally {
      running.delete(item.uid);
    }
  }

  function drop(item: SenderAttachment): void {
    running.get(item.uid)?.abort();
    const sent = done.get(item.uid);
    done.delete(item.uid);
    if (sent) void api.removeFile(sent.conversationId, sent.file.id).catch(() => undefined);
  }

  /** The input box added or removed something. How far an upload is, is known here and not there. */
  function update(next: SenderAttachment[]): void {
    const known = new Map(items.value.map((a) => [a.uid, a]));
    const added = next.filter((a) => !known.has(a.uid));
    const kept = new Set(next.map((a) => a.uid));
    const gone = items.value.filter((a) => !kept.has(a.uid));
    items.value = next.map((a) => known.get(a.uid) ?? { ...a, status: 'loading' });
    gone.forEach(drop);
    for (const a of added) void upload(a);
  }

  /** Hands over what is ready and empties the box. `back` returns it there when the message did not get through. */
  function take(): { files: Attachment[]; back: () => void } {
    const sent = items.value.filter((a) => done.has(a.uid));
    const files = sent.map((a) => done.get(a.uid)!.file);
    const left = items.value.filter((a) => a.status === 'loading');
    const held = sent.map((a) => [a.uid, done.get(a.uid)!] as const);
    sent.forEach((a) => done.delete(a.uid));
    items.value = left;
    return {
      files,
      back: () => {
        held.forEach(([uid, file]) => done.set(uid, file));
        items.value = [...sent, ...items.value];
      },
    };
  }

  /** Another conversation is open: its box comes back as it was left. */
  function show(from: string | null, to: string | null): void {
    if (from) elsewhere.set(from, items.value);
    items.value = (to && elsewhere.get(to)) || [];
    if (to) elsewhere.delete(to);
  }

  return { items, uploading, ready, update, take, show };
}
