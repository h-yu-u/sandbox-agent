// The agent may end a reply with one suggested next step, written as
//   <next>按钮文字|点击后替用户发送的话</next>
// It becomes a button. This filter takes it out of the streamed text, so the
// tag never flashes by.
import type { Suggestion } from './types.js';

const OPEN = '<next>';
const CLOSE = '</next>';

export class ReplyFilter {
  private held = '';
  private inTag = false;
  private tag = '';
  suggestion: Suggestion | null = null;

  /** Takes a piece of streamed text, returns what the user may see now. */
  push(text: string): string {
    if (this.inTag) {
      this.tag += text;
      this.closeTag();
      return '';
    }
    this.held += text;
    const at = this.held.indexOf(OPEN);
    if (at >= 0) {
      const out = this.held.slice(0, at);
      this.tag = this.held.slice(at + OPEN.length);
      this.held = '';
      this.inTag = true;
      this.closeTag();
      return out;
    }
    // Hold back a tail that could be the start of the tag.
    let keep = 0;
    for (let n = Math.min(OPEN.length - 1, this.held.length); n > 0; n--) {
      if (OPEN.startsWith(this.held.slice(-n))) {
        keep = n;
        break;
      }
    }
    const out = this.held.slice(0, this.held.length - keep);
    this.held = this.held.slice(this.held.length - keep);
    return out;
  }

  /** The stream ended: returns text that was held back for nothing. */
  end(): string {
    if (this.inTag) {
      this.read(this.tag);
      this.tag = '';
      return '';
    }
    const out = this.held;
    this.held = '';
    return out;
  }

  private closeTag(): void {
    const at = this.tag.indexOf(CLOSE);
    if (at < 0) return;
    this.read(this.tag.slice(0, at));
    this.tag = '';
  }

  private read(raw: string): void {
    const clean = raw.replace(CLOSE, '').trim();
    const bar = clean.indexOf('|');
    const label = (bar >= 0 ? clean.slice(0, bar) : clean).trim();
    const prompt = (bar >= 0 ? clean.slice(bar + 1) : clean).trim();
    if (!this.suggestion && label && prompt && label.length <= 30 && prompt.length <= 400) this.suggestion = { label, prompt };
  }
}
