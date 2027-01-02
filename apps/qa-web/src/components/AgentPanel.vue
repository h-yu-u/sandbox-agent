<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Approval, Inbox, Job, Schedule } from '../types/agent';
import { describeCron, formatTime } from '../utils/agentHelpers';
import AgentIcon from './AgentIcon.vue';
import InputForm from './InputForm.vue';

// What the agent keeps between turns, across conversations: approvals,
// background work, memories and schedules. Everything here can be undone
// by the user: refused, stopped, forgotten, paused or deleted.
type Tab = 'approvals' | 'jobs' | 'memories' | 'schedules';

const props = defineProps<{
  inbox: Inbox;
  error: string | null;
  activeId: string | null;
  targetUrl: string;
}>();

const emit = defineEmits<{
  close: [];
  goTo: [conversationId: string];
  decide: [id: string, approve: boolean];
  stopJob: [id: string];
  addMemory: [content: string, scope: string];
  deleteMemory: [id: string];
  setScheduleEnabled: [id: string, enabled: boolean];
  runSchedule: [id: string];
  deleteSchedule: [id: string];
}>();

const pending = computed(() => props.inbox.approvals.filter((a) => a.state === 'pending'));
const decided = computed(() => props.inbox.approvals.filter((a) => a.state !== 'pending').slice(0, 10));
const activeJobs = computed(() => props.inbox.jobs.filter((j) => j.state === 'running' || j.state === 'queued'));
const pastJobs = computed(() => props.inbox.jobs.filter((j) => j.state !== 'running' && j.state !== 'queued').slice(0, 10));

const tab = ref<Tab>('approvals');
// Open on what matters now: approvals first, then running work, else memory.
tab.value = pending.value.length ? 'approvals' : activeJobs.value.length ? 'jobs' : 'memories';

const tabs = computed<{ id: Tab; label: string; count: number }[]>(() => [
  { id: 'approvals', label: '等你处理', count: pending.value.length },
  { id: 'jobs', label: '后台', count: activeJobs.value.length },
  { id: 'memories', label: '记忆', count: props.inbox.memories.length },
  { id: 'schedules', label: '定时', count: props.inbox.schedules.length },
]);

const host = computed(() => {
  try {
    return new URL(props.targetUrl).host;
  } catch {
    return '';
  }
});
const newMemory = ref('');
const onlySite = ref(false);

function submitMemory(): void {
  const text = newMemory.value.trim();
  if (!text) return;
  emit('addMemory', text, onlySite.value && host.value ? host.value : 'global');
  newMemory.value = '';
}

const APPROVAL_STATE: Record<Approval['state'], string> = {
  pending: '等你决定',
  approved: '已同意',
  denied: '已拒绝',
  manual: '改成自己处理',
  expired: '超时没人处理',
  cancelled: '已取消',
};
const INPUT_STATE: Partial<typeof APPROVAL_STATE> = { approved: '已填写', denied: '已跳过' };
const stateOf = (a: Approval): string => (a.kind === 'input' ? INPUT_STATE[a.state] : undefined) ?? APPROVAL_STATE[a.state];
const JOB_STATE: Record<Job['state'], string> = {
  queued: '排队中',
  running: '在跑',
  done: '做完了',
  failed: '没做成',
  stopped: '已停止',
  lost: '重启时断了',
};

function lastRun(s: Schedule): string {
  if (!s.lastStatus) return '还没跑过';
  const when = formatTime(s.lastRunAt, s.timezone);
  const how = { running: '正在跑', passed: '通过', failed: '没通过', done: '跑过了' }[s.lastStatus];
  return `上次 ${when} ${how}${s.lastSummary ? `：${s.lastSummary}` : ''}`;
}

function titleOf(id: string): string {
  return props.inbox.titles[id] ?? '已删除的会话';
}

function removeSchedule(s: Schedule): void {
  if (window.confirm(`确认删除定时任务「${s.title}」吗？`)) emit('deleteSchedule', s.id);
}
</script>

<template>
  <section class="agent-panel" aria-label="助手面板">
    <div class="panel-tabs" role="tablist">
      <button
        v-for="t in tabs"
        :key="t.id"
        type="button"
        role="tab"
        class="panel-tab"
        :class="{ active: tab === t.id, alert: t.id === 'approvals' && t.count > 0 }"
        :aria-selected="tab === t.id"
        @click="tab = t.id"
      >
        {{ t.label }}<span v-if="t.count" class="panel-count">{{ t.count }}</span>
      </button>
      <button type="button" class="panel-close" aria-label="关闭助手面板" @click="emit('close')">
        <AgentIcon name="x" :size="14" />
      </button>
    </div>

    <p v-if="error" class="panel-error" role="alert">{{ error }}</p>

    <div class="panel-body">
      <template v-if="tab === 'approvals'">
        <p v-if="!pending.length && !decided.length" class="panel-empty">
          Agent 要在线上提交、发消息、花钱或删数据之前，会先在这里等你点头。要你填验证码、账号时也在这里。
        </p>
        <article v-for="a in pending" :key="a.id" class="panel-item warn">
          <div class="item-title">{{ a.summary }}</div>
          <div v-if="a.risk" class="item-sub">{{ a.risk }}</div>
          <InputForm v-if="a.kind === 'input'" :id="a.id" class="item-form" :fields="a.fields" :purpose="a.purpose" />
          <div class="item-foot">
            <button type="button" class="item-link" @click="emit('goTo', a.conversationId)">{{ titleOf(a.conversationId) }}</button>
            <span class="item-gap" />
            <template v-if="a.kind !== 'input'">
              <button type="button" class="btn-secondary small" @click="emit('decide', a.id, false)">拒绝</button>
              <button type="button" class="btn-primary small" @click="emit('decide', a.id, true)">同意</button>
            </template>
          </div>
        </article>
        <article v-for="a in decided" :key="a.id" class="panel-item past">
          <div class="item-title">{{ a.summary }}</div>
          <div class="item-sub">{{ stateOf(a) }} · {{ formatTime(a.decidedAt) }}{{ a.note ? ` · ${a.note}` : '' }}</div>
        </article>
      </template>

      <template v-else-if="tab === 'jobs'">
        <p v-if="!inbox.jobs.length" class="panel-empty">跑得久的任务会放到后台，关掉页面也继续，做完在聊天里告诉你。</p>
        <article v-for="j in activeJobs" :key="j.id" class="panel-item">
          <div class="item-title">{{ j.title }}</div>
          <div class="item-sub">{{ JOB_STATE[j.state] }} · {{ j.headline }}</div>
          <div class="item-foot">
            <button type="button" class="item-link" @click="emit('goTo', j.conversationId)">{{ titleOf(j.conversationId) }}</button>
            <span class="item-gap" />
            <button type="button" class="btn-secondary small" @click="emit('stopJob', j.id)">停止</button>
          </div>
        </article>
        <article v-for="j in pastJobs" :key="j.id" class="panel-item past">
          <div class="item-title">{{ j.title }}</div>
          <div class="item-sub">{{ JOB_STATE[j.state] }} · {{ formatTime(j.updatedAt) }} · {{ titleOf(j.conversationId) }}</div>
        </article>
      </template>

      <template v-else-if="tab === 'memories'">
        <form class="memory-form" @submit.prevent="submitMemory">
          <input v-model="newMemory" type="text" maxlength="500" class="target-input" placeholder="加一条，比如“回复尽量短”" aria-label="新的记忆" />
          <button type="submit" class="btn-primary" :disabled="!newMemory.trim()">记住</button>
          <label v-if="host" class="memory-scope"><input v-model="onlySite" type="checkbox" /> 只用在 {{ host }}</label>
        </form>
        <p v-if="!inbox.memories.length" class="panel-empty">还没有记忆。聊天里说“记住…”也会存到这里，说“忘掉…”就删掉。内容明文保存，别放重要密码。</p>
        <article v-for="m in inbox.memories" :key="m.id" class="panel-item row">
          <div class="item-main">
            <div class="item-title plain">{{ m.content }}</div>
            <div class="item-sub">
              {{ m.scope === 'global' ? '到处适用' : m.scope }} · {{ m.source === 'manual' ? '你手动加的' : '聊天里记下的' }} · {{ formatTime(m.createdAt) }}
            </div>
          </div>
          <button type="button" class="btn-ghost danger small" @click="emit('deleteMemory', m.id)">忘掉</button>
        </article>
      </template>

      <template v-else>
        <p v-if="!inbox.schedules.length" class="panel-empty">
          还没有定时任务。在聊天里说“每天早上 9 点回放一遍登录用例”就能建，通过时不打扰，失败才说。
        </p>
        <article v-for="s in inbox.schedules" :key="s.id" class="panel-item" :class="{ paused: !s.enabled }">
          <div class="item-title">{{ s.title }}</div>
          <div class="item-sub">
            {{ describeCron(s.cron) }}（{{ s.timezone }}） · {{ s.enabled ? `下次 ${formatTime(s.nextRunAt, s.timezone)}` : '已暂停' }}
          </div>
          <div class="item-sub" :class="{ err: s.lastStatus === 'failed' }">{{ lastRun(s) }}</div>
          <div class="item-foot">
            <button type="button" class="item-link" @click="emit('goTo', s.conversationId)">{{ titleOf(s.conversationId) }}</button>
            <span class="item-gap" />
            <button type="button" class="btn-ghost small" :disabled="s.lastStatus === 'running'" @click="emit('runSchedule', s.id)">现在跑</button>
            <button type="button" class="btn-ghost small" @click="emit('setScheduleEnabled', s.id, !s.enabled)">{{ s.enabled ? '暂停' : '恢复' }}</button>
            <button type="button" class="btn-ghost danger small" @click="removeSchedule(s)">删除</button>
          </div>
        </article>
      </template>
    </div>
  </section>
</template>

<style scoped>
.agent-panel {
  flex: none;
  display: flex;
  flex-direction: column;
  max-height: 52%;
  border-bottom: 1px solid var(--border);
  background: #fafbfc;
}

.panel-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 8px 12px 0;
}

.panel-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  font: inherit;
  font-size: 13px;
  color: var(--text-muted);
  cursor: pointer;
}

.panel-tab.active {
  color: var(--text);
  font-weight: 600;
  border-bottom-color: var(--accent);
}

.panel-count {
  min-width: 17px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface-subtle);
  font-size: 11px;
  font-weight: 600;
  line-height: 17px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}

.panel-tab.alert .panel-count {
  background: var(--warn-soft);
  color: var(--warn);
}

.panel-close {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  margin-left: auto;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
}

.panel-close:hover {
  background: var(--surface-subtle);
}

.panel-error {
  margin: 8px 16px 0;
  font-size: 12px;
  color: var(--err);
}

.panel-body {
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px 14px;
  border-top: 1px solid var(--border);
}

.panel-empty {
  margin: 4px 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-muted);
}

.panel-item {
  flex: none;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
}

.panel-item.warn {
  border-color: #fcd34d;
  background: var(--warn-soft);
}

.panel-item.past {
  padding: 2px 2px 6px;
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  background: none;
}

.panel-item.past .item-title {
  font-weight: 400;
}

.panel-item.paused .item-title {
  color: var(--text-muted);
}

.panel-item.row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.item-main {
  flex: 1;
  min-width: 0;
}

.item-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.item-title.plain {
  font-weight: 400;
}

.item-sub {
  margin-top: 2px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
  overflow-wrap: anywhere;
}

.item-sub.err {
  color: var(--err);
}

.item-form {
  margin: 8px 0 4px;
}

.item-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}

.item-gap {
  flex: 1;
}

.item-link {
  min-width: 0;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12px;
  color: var(--accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.memory-form {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.memory-form .btn-primary {
  height: 32px;
}

.memory-scope {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  font-size: 12px;
  color: var(--text-muted);
}
</style>
