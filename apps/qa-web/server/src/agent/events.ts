// Per-conversation event stream. Every event gets an id "<epoch>-<seq>";
// recent events stay in a ring buffer so a client that reconnects with
// Last-Event-ID gets what it missed. An id from before a restart, or older
// than the buffer, gets a `resync` and the client reloads the conversation.
import type { AgentEvent, AgentEventBody } from './types.js';

type Listener = (ev: AgentEvent) => void;

interface Channel {
  seq: number;
  buffer: AgentEvent[];
  listeners: Set<Listener>;
}

export class EventHub {
  private readonly channels = new Map<string, Channel>();
  readonly epoch: string;

  constructor(
    private readonly bufferSize = 2000,
    epoch = Date.now().toString(36),
  ) {
    this.epoch = epoch;
  }

  private channel(conversationId: string): Channel {
    let ch = this.channels.get(conversationId);
    if (!ch) {
      ch = { seq: 0, buffer: [], listeners: new Set() };
      this.channels.set(conversationId, ch);
    }
    return ch;
  }

  emit(conversationId: string, body: AgentEventBody): AgentEvent {
    const ch = this.channel(conversationId);
    ch.seq += 1;
    const ev = { ...body, id: `${this.epoch}-${ch.seq}`, conversationId } as AgentEvent;
    ch.buffer.push(ev);
    if (ch.buffer.length > this.bufferSize) ch.buffer.splice(0, ch.buffer.length - this.bufferSize);
    for (const l of ch.listeners) {
      try {
        l(ev);
      } catch {
        // one broken subscriber must not stop the others
      }
    }
    return ev;
  }

  /** Tells every open page, whichever conversation it shows. */
  broadcast(body: AgentEventBody): void {
    for (const [id, ch] of this.channels) if (ch.listeners.size) this.emit(id, body);
  }

  /**
   * Subscribes to a conversation. With `lastEventId`, first returns the
   * events after it (`missed`), or `resync: true` when they are gone.
   */
  subscribe(
    conversationId: string,
    lastEventId: string | null,
    listener: Listener,
  ): { missed: AgentEvent[]; resync: boolean; unsubscribe: () => void } {
    const ch = this.channel(conversationId);
    let missed: AgentEvent[] = [];
    let resync = false;
    if (lastEventId) {
      const [epoch, seqRaw] = lastEventId.split('-');
      const seq = Number.parseInt(seqRaw ?? '', 10);
      if (epoch !== this.epoch || !Number.isFinite(seq) || seq > ch.seq) {
        resync = true;
      } else if (seq < ch.seq) {
        const oldest = ch.buffer.length ? Number.parseInt(ch.buffer[0].id.split('-')[1], 10) : ch.seq + 1;
        if (seq + 1 < oldest) resync = true;
        else missed = ch.buffer.filter((e) => Number.parseInt(e.id.split('-')[1], 10) > seq);
      }
    }
    ch.listeners.add(listener);
    return { missed, resync, unsubscribe: () => ch.listeners.delete(listener) };
  }

  /** The id of the conversation's newest event ("<epoch>-0" before any). */
  currentId(conversationId: string): string {
    return `${this.epoch}-${this.channels.get(conversationId)?.seq ?? 0}`;
  }

  listenerCount(conversationId: string): number {
    return this.channels.get(conversationId)?.listeners.size ?? 0;
  }
}
