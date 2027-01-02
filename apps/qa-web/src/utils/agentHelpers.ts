import type { Spec } from '../types/agent';

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六', '日'];

/** Says a cron expression in words when it is a common one, else returns it as is. */
export function describeCron(cron: string): string {
  const [min, hour, dom, month, dow] = cron.trim().split(/\s+/);
  if (!/^\d+$/.test(min ?? '') || month !== '*') return cron;
  if (hour === '*' && dom === '*' && dow === '*') return `每小时的第 ${Number(min)} 分`;
  if (!/^\d+$/.test(hour ?? '')) return cron;
  const at = `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
  if (dom === '*' && dow === '*') return `每天 ${at}`;
  if (dom === '*' && dow === '1-5') return `工作日 ${at}`;
  if (dom === '*' && /^[0-7](,[0-7])*$/.test(dow ?? '')) return `每周${dow.split(',').map((d) => WEEKDAYS[Number(d)]).join('、')} ${at}`;
  if (dow === '*' && /^\d+$/.test(dom ?? '')) return `每月 ${Number(dom)} 号 ${at}`;
  return cron;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  return `${Math.floor(total / 3600)} 小时 ${Math.floor((total % 3600) / 60)} 分`;
}

/** Short date and time; in the browser's time zone unless another one is named. */
export function formatTime(iso: string | null, timeZone?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone });
}

/** How far the plan is, in a few characters. */
export function specBadge(spec: Spec): string {
  if (spec.state === 'draft') return '待确认';
  const counted = spec.items.filter((i) => i.state !== 'skipped');
  return `${counted.filter((i) => i.state === 'passed').length}/${counted.length}`;
}
