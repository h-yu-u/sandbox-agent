import { h, type FunctionalComponent } from 'vue';

const URL_IN_TEXT = /https?:\/\/[^\s<>"'，。；：！？、（）【】《》“”]+/g;

/** Plain text with its web addresses clickable. */
export const LinkText: FunctionalComponent<{ text: string }> = ({ text }) => {
  const out: ReturnType<typeof h>[] = [];
  let at = 0;
  for (const m of text.matchAll(URL_IN_TEXT)) {
    const url = m[0].replace(/[.,;:!?)\]]+$/, '');
    out.push(h('span', text.slice(at, m.index)), h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: 'text-link' }, url));
    at = m.index + url.length;
  }
  out.push(h('span', text.slice(at)));
  return out;
};
LinkText.props = ['text'];
