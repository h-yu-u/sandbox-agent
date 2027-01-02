<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { AgentStep, StatusPhase, TurnView } from '../types/agent';
import { formatElapsed } from '../utils/agentHelpers';
import AgentIcon from './AgentIcon.vue';
import InputForm from './InputForm.vue';

// The one status message of a turn. While the turn runs it shows what the
// agent is doing (headline), which tool is working (chip), the step count
// and the time; afterwards it folds into a one-line summary. Opening it
// shows the activity log, with a sub-agent's steps under the task they
// belong to.
const props = defineProps<{
  /** null while the message is on its way and the turn has not started yet. */
  turn: TurnView | null;
  /** The newest turn. */
  latest: boolean;
  /** This turn waits for the user in the live browser: offer the "我已完成" button. */
  takeover: boolean;
}>();

const emit = defineEmits<{
  expand: [turnId: string];
  takeoverDone: [];
  decide: [approvalId: string, approve: boolean];
  background: [turnId: string];
}>();

const open = ref(false);
const now = ref(Date.now());
let ticker: ReturnType<typeof setInterval> | null = null;

const running = computed(() => !props.turn || props.turn.state === 'running');
const phase = computed<StatusPhase>(() => {
  const t = props.turn;
  if (!t || !t.status) return running.value ? 'thinking' : t?.state === 'error' ? 'error' : t?.state === 'stopped' ? 'stopped' : 'done';
  return t.status.phase;
});
const headline = computed(() => {
  const t = props.turn;
  if (t?.status?.headline) return t.status.headline;
  if (running.value) return '正在理解你的问题';
  if (t?.state === 'stopped') return '已停止';
  if (t?.state === 'error') return '出错了';
  return '完成';
});
const chip = computed(() => (running.value && (phase.value === 'tool' || phase.value === 'subagent') ? (props.turn?.status?.tool ?? null) : null));
const chipKey = computed(() => (chip.value ? `${chip.value.name}:${chip.value.target ?? ''}` : ''));
const waitingButton = computed(() => props.takeover && phase.value === 'waiting' && props.turn?.state === 'needs_human');
/** The approval this card asks for, while the turn runs. */
const approval = computed(() => {
  const w = props.turn?.status?.waiting;
  return running.value && phase.value === 'waiting' && w?.kind === 'approval' ? w : null;
});
/** The form this card asks the user to fill in. */
const input = computed(() => {
  const w = props.turn?.status?.waiting;
  return running.value && phase.value === 'waiting' && w?.kind === 'input' ? w : null;
});
// Against double clicks; comes back if the answer never got through.
const deciding = ref(false);
function decide(approve: boolean): void {
  if (!approval.value || deciding.value) return;
  deciding.value = true;
  setTimeout(() => (deciding.value = false), 3000);
  emit('decide', approval.value.approvalId, approve);
}

const elapsedMs = computed(() => {
  const started = Date.parse(props.turn?.startedAt ?? '');
  return Number.isFinite(started) ? Math.max(0, now.value - started) : 0;
});
/** Long sandbox work can go to the background; short work is not worth a button. */
const canBackground = computed(() => running.value && phase.value === 'subagent' && elapsedMs.value > 30_000);

const meta = computed(() => {
  if (!running.value || !props.turn) return '';
  const elapsed = elapsedMs.value;
  const step = props.turn.status?.step ?? 0;
  return step > 0 ? `第 ${step} 步 · ${formatElapsed(elapsed)}` : formatElapsed(elapsed);
});

const indicator = computed(() => {
  switch (phase.value) {
    case 'done':
      return 'check';
    case 'error':
      return 'x';
    case 'stopped':
      return 'stop';
    case 'waiting':
      return { approval: 'shield', input: 'edit', takeover: 'alert' }[props.turn?.status?.waiting?.kind ?? 'takeover'];
    default:
      return chip.value?.icon ?? 'agent';
  }
});

watch(
  running,
  (isRunning) => {
    if (isRunning && !ticker) {
      now.value = Date.now();
      ticker = setInterval(() => (now.value = Date.now()), 1000);
    } else if (!isRunning && ticker) {
      clearInterval(ticker);
      ticker = null;
    }
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  if (ticker) clearInterval(ticker);
});

function toggle(): void {
  if (!props.turn) return;
  open.value = !open.value;
  if (open.value) emit('expand', props.turn.id);
}

interface LogRow {
  step: AgentStep;
  children: AgentStep[];
}

const log = computed<LogRow[]>(() => {
  const steps = props.turn?.steps ?? [];
  const rows: LogRow[] = [];
  const byId = new Map<string, LogRow>();
  for (const s of steps) {
    if (s.parentId && byId.has(s.parentId)) {
      byId.get(s.parentId)!.children.push(s);
      continue;
    }
    const row = { step: s, children: [] };
    rows.push(row);
    byId.set(s.id, row);
  }
  return rows;
});

function offset(s: AgentStep): string {
  const t0 = Date.parse(props.turn?.startedAt ?? '');
  const t = Date.parse(s.startedAt);
  if (!Number.isFinite(t0) || !Number.isFinite(t)) return '';
  const sec = Math.max(0, Math.round((t - t0) / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${sec % 60}s`;
}

const TOOL_ICONS: Record<string, string> = {
  run_in_sandbox: 'agent',
  report_read: 'report',
  replay_run: 'replay',
  plan: 'plan',
  job_stop: 'stop',
  memory_save: 'memory',
  memory_forget: 'memory',
  schedule_create: 'clock',
  schedule_cancel: 'clock',
  ask_approval: 'shield',
  repo_open: 'git',
  repo_changes: 'diff',
  repo_deliver: 'git',
};

function stepIcon(s: AgentStep): string {
  if (s.kind === 'say') return 'say';
  if (s.kind === 'model') return 'model';
  if (s.kind === 'error') return 'x';
  if (s.kind === 'approval') return s.label.startsWith('请你填写') ? 'edit' : 'shield';
  if (s.kind === 'subagent') return s.tool ?? 'tool';
  return TOOL_ICONS[s.tool ?? ''] ?? 'tool';
}

function stepState(s: AgentStep): 'run' | 'ok' | 'fail' | 'none' {
  if (s.kind === 'say' || s.kind === 'model') return 'none';
  if (s.ok === false) return 'fail';
  if (s.ok === true) return 'ok';
  return running.value ? 'run' : 'none';
}
</script>

<template>
  <section class="turn-card" :class="[`phase-${phase}`, { running, open, latest }]">
    <button
      type="button"
      class="turn-head"
      :aria-expanded="open"
      :disabled="!turn"
      :title="turn ? (open ? '收起活动记录' : '展开活动记录') : undefined"
      @click="toggle"
    >
      <span class="turn-indicator" aria-hidden="true">
        <span v-if="phase === 'thinking'" class="dots"><i /><i /><i /></span>
        <template v-else>
          <span v-if="phase === 'tool' || phase === 'subagent'" class="ring" />
          <AgentIcon :name="indicator" :size="13" />
        </template>
      </span>
      <span class="turn-main">
        <span class="headline-wrap" aria-live="polite">
          <Transition name="headline" mode="out-in" type="transition">
            <span :key="headline" class="turn-headline">{{ headline }}</span>
          </Transition>
        </span>
        <Transition name="chip" mode="out-in" type="transition">
          <span v-if="chip" :key="chipKey" class="turn-chip">
            <AgentIcon :name="chip.icon" :size="12" />
            <span class="chip-label">{{ chip.label }}</span>
            <span v-if="chip.target" class="chip-target">· {{ chip.target }}</span>
          </span>
        </Transition>
      </span>
      <span v-if="meta" class="turn-meta">{{ meta }}</span>
      <span v-if="turn" class="turn-caret"><AgentIcon name="chevron" :size="12" /></span>
    </button>

    <div v-if="waitingButton" class="turn-actions">
      <span class="turn-actions-hint">在右侧浏览器里处理好以后：</span>
      <button type="button" class="btn-primary small" @click="emit('takeoverDone')">我已完成</button>
    </div>

    <div v-if="approval" class="turn-actions">
      <span class="turn-actions-hint">{{ approval.risk || '同意只对这一件事、这一次有效' }}</span>
      <button type="button" class="btn-secondary small" :disabled="deciding" @click="decide(false)">拒绝</button>
      <button type="button" class="btn-primary small" :disabled="deciding" @click="decide(true)">同意</button>
    </div>
    <InputForm v-else-if="input" :id="input.approvalId" :key="input.approvalId" class="turn-form" :fields="input.fields" :purpose="input.purpose" />
    <div v-else-if="canBackground && turn" class="turn-actions quiet">
      <button type="button" class="turn-link" @click="emit('background', turn.id)">不等了，转到后台</button>
    </div>

    <ol v-if="open && turn" class="turn-log">
      <li v-if="!turn.stepsLoaded" class="log-empty">读取中…</li>
      <li v-else-if="log.length === 0" class="log-empty">这一轮没有调用工具。</li>
      <li v-for="row in log" :key="row.step.id" class="log-row" :class="[`kind-${row.step.kind}`, `state-${stepState(row.step)}`]">
        <div class="log-line" :title="row.step.detail ?? undefined">
          <span class="log-icon"><AgentIcon :name="stepIcon(row.step)" :size="12" /></span>
          <span class="log-label">{{ row.step.label }}</span>
          <span class="log-time">{{ offset(row.step) }}</span>
        </div>
        <div v-if="row.step.kind === 'model' && row.step.detail" class="log-detail">{{ row.step.detail }}</div>
        <div v-else-if="row.step.ok === false && row.step.detail" class="log-detail err">{{ row.step.detail }}</div>
        <ol v-if="row.children.length" class="log-children">
          <li
            v-for="c in row.children"
            :key="c.id"
            class="log-row child"
            :class="[`kind-${c.kind}`, `state-${stepState(c)}`]"
          >
            <div class="log-line" :title="c.detail ?? undefined">
              <span class="log-icon"><AgentIcon :name="stepIcon(c)" :size="11" /></span>
              <span class="log-label">{{ c.kind === 'say' ? `“${c.label}”` : c.label }}</span>
              <span class="log-time">{{ offset(c) }}</span>
            </div>
            <div v-if="c.ok === false && c.detail" class="log-detail err">{{ c.detail }}</div>
          </li>
        </ol>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.turn-card {
  --card-accent: var(--accent);
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  transition:
    border-color 0.3s ease,
    background-color 0.3s ease,
    box-shadow 0.3s ease;
}

.turn-card.running {
  border-color: #c7d7fe;
  box-shadow: 0 1px 2px rgba(37, 99, 235, 0.06);
}

.turn-head {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 12px;
  border: 0;
  background: transparent;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
  border-radius: 12px;
}

.turn-head:disabled {
  cursor: default;
}

.turn-head:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.turn-indicator {
  position: relative;
  flex: none;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  color: var(--card-accent);
  background: var(--accent-soft);
  transition:
    color 0.3s ease,
    background-color 0.3s ease;
}

.dots {
  display: flex;
  gap: 3px;
}

.dots i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: currentColor;
  animation: breathe 1.2s ease-in-out infinite;
}

.dots i:nth-child(2) {
  animation-delay: 0.15s;
}

.dots i:nth-child(3) {
  animation-delay: 0.3s;
}

.ring {
  position: absolute;
  inset: 0;
  border-radius: 50%;
  border: 2px solid transparent;
  border-top-color: currentColor;
  border-right-color: currentColor;
  opacity: 0.55;
  animation: spin 1.4s linear infinite;
}

.turn-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.headline-wrap {
  display: block;
  min-height: 20px;
}

.turn-headline {
  display: inline-block;
  max-width: 100%;
  font-size: 13.5px;
  font-weight: 500;
  line-height: 20px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: top;
}

.phase-thinking .turn-headline {
  color: transparent;
  background: linear-gradient(90deg, var(--text-muted) 0%, var(--text-muted) 38%, #93b4fd 50%, var(--text-muted) 62%, var(--text-muted) 100%);
  background-size: 250% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  animation: shimmer 1.8s linear infinite;
}

.turn-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
}

.chip-label {
  color: var(--text);
}

.chip-target {
  overflow: hidden;
  text-overflow: ellipsis;
}

.turn-meta {
  flex: none;
  font-size: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.turn-caret {
  flex: none;
  display: grid;
  color: var(--text-muted);
  transition: transform 0.2s ease;
}

.turn-card.open .turn-caret {
  transform: rotate(90deg);
}

/* waiting for the user: amber pulse */
.phase-waiting {
  --card-accent: var(--warn);
  border-color: #fcd34d;
  background: var(--warn-soft);
  animation: amber 2s ease-in-out infinite;
}

.phase-waiting .turn-indicator {
  background: #fef3c7;
}

/* An older takeover request, already answered: no pulse. */
.phase-waiting:not(.latest) {
  animation: none;
  background: var(--surface-subtle);
  border-color: #fde68a;
}

/* A takeover request is an instruction: show all of it. */
.phase-waiting .turn-headline {
  white-space: pre-line;
}

/* done: folds into a quiet line */
.phase-done {
  --card-accent: var(--ok);
  background: var(--surface-subtle);
  border-color: transparent;
}

.phase-done .turn-indicator {
  background: var(--ok-soft);
}

.phase-done .turn-headline {
  font-weight: 400;
  color: var(--text-muted);
  font-size: 12.5px;
}

.phase-error,
.phase-stopped {
  --card-accent: var(--err);
  border-color: #fecaca;
}

.phase-error .turn-indicator,
.phase-stopped .turn-indicator {
  background: var(--err-soft);
}

.phase-stopped .turn-headline {
  color: var(--text-muted);
}

.turn-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 0 12px 10px 46px;
  font-size: 12px;
  color: var(--warn);
}

.turn-form {
  padding: 2px 12px 12px 46px;
}

/* No pulse around a form being filled in. */
.phase-waiting:focus-within {
  animation: none;
}

.turn-actions-hint {
  flex: 1;
  min-width: 0;
}

.turn-actions.quiet {
  padding-bottom: 8px;
}

.turn-link {
  padding: 2px 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--text-muted);
  cursor: pointer;
}

.turn-link:hover {
  color: var(--accent);
  text-decoration: underline;
}

.turn-actions .small {
  flex: none;
  height: 28px;
  padding: 0 14px;
}

.turn-log {
  margin: 0;
  padding: 4px 12px 10px 46px;
  list-style: none;
  border-top: 1px dashed var(--border);
  max-height: 320px;
  overflow: auto;
}

.log-empty {
  padding: 6px 0;
  font-size: 12px;
  color: var(--text-muted);
}

.log-row {
  padding: 3px 0;
}

.log-line {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  line-height: 18px;
}

.log-icon {
  display: grid;
  flex: none;
  color: var(--text-muted);
}

.log-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.log-time {
  flex: none;
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.log-detail {
  margin: 1px 0 0 18px;
  font-size: 11px;
  color: var(--text-muted);
  white-space: pre-wrap;
  word-break: break-all;
}

.log-detail.err {
  color: var(--err);
}

.kind-model .log-label,
.kind-model .log-icon {
  color: var(--text-muted);
  font-size: 11.5px;
}

.kind-say .log-label {
  color: var(--text-muted);
  font-style: italic;
}

.state-ok > .log-line .log-icon {
  color: var(--ok);
}

.state-fail > .log-line .log-icon,
.kind-error .log-icon {
  color: var(--err);
}

.state-run > .log-line .log-icon {
  color: var(--accent);
  animation: breathe 1.2s ease-in-out infinite;
}

.log-children {
  margin: 2px 0 0 5px;
  padding: 0 0 0 12px;
  list-style: none;
  border-left: 2px solid var(--border);
}

/* transitions: headline fades, chip slides in from the right */
.headline-enter-active,
.headline-leave-active {
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}

.headline-enter-from {
  opacity: 0;
  transform: translateY(4px);
}

.headline-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

.chip-enter-active {
  transition:
    opacity 0.22s ease-out,
    transform 0.22s ease-out;
}

.chip-leave-active {
  transition: opacity 0.12s ease-in;
}

.chip-enter-from {
  opacity: 0;
  transform: translateX(12px);
}

.chip-leave-to {
  opacity: 0;
}

@keyframes breathe {
  0%,
  100% {
    opacity: 0.3;
    transform: scale(0.8);
  }
  50% {
    opacity: 1;
    transform: scale(1);
  }
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes shimmer {
  from {
    background-position: 100% 0;
  }
  to {
    background-position: -150% 0;
  }
}

@keyframes amber {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.32);
  }
  50% {
    box-shadow: 0 0 0 5px rgba(245, 158, 11, 0);
  }
}

/* "Reduce motion": no shimmer, spin or pulse; colors still change. */
@media (prefers-reduced-motion: reduce) {
  .turn-card,
  .turn-card *,
  .turn-card *::before,
  .turn-card *::after {
    animation: none !important;
    transition: none !important;
  }

  .phase-thinking .turn-headline {
    color: var(--text-muted);
    background: none;
  }
}
</style>
