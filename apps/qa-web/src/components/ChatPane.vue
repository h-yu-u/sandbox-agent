<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { Option, Select, Sender } from '@king-design/vue';
import type { MessageSendPayload, SenderAttachment } from '@king-design/vue';
import type { Approval, ChatItem, Inbox, Job, Project, Repo, Spec } from '../types/agent';
import type { OpenRepoInput } from '../services/agentApi';
import type { HarnessKind, ModelOption, QaSession } from '../types/qa';
import { HARNESS_OPTIONS, QUICK_SCENARIOS } from '../utils/qaHelpers';
import { formatElapsed, specBadge } from '../utils/agentHelpers';
import { UPLOAD_LIMIT } from '../composables/useUploads';
import AgentIcon from './AgentIcon.vue';
import AttachmentChips from './AttachmentChips.vue';
import InputForm from './InputForm.vue';
import AgentPanel from './AgentPanel.vue';
import { LinkText } from './LinkText';
import ProjectPanel from './ProjectPanel.vue';
import RepoPanel from './RepoPanel.vue';
import TurnStatusCard from './TurnStatusCard.vue';

const props = defineProps<{
  sessions: QaSession[];
  activeSession: QaSession | null;
  items: ChatItem[];
  /** Background work in this conversation. */
  jobs: Job[];
  /** Approvals that no status card shows. */
  approvals: Approval[];
  /** The turn waiting for the user in the live browser. */
  takeoverTurnId: string | null;
  inbox: Inbox;
  inboxError: string | null;
  pendingCount: number;
  targetUrl: string;
  /** The code repositories of this conversation. */
  repos: Repo[];
  /** The plan, when there is one. */
  spec: Spec | null;
  repoPanelOpen: boolean;
  openRepo: (input: OpenRepoInput) => Promise<string>;
  projects: Project[];
  /** The saved project this conversation belongs to. */
  project: Project | null;
  saveProject: (input: { name: string; notes: string }) => Promise<void>;
  harness: HarnessKind;
  model: string;
  models: ModelOption[];
  draft: string;
  /** Files waiting in the input box. */
  attachments: SenderAttachment[];
  isUploading: boolean;
  /** One of them is ready to go. */
  hasFiles: boolean;
  isCreating: boolean;
  isRunning: boolean;
  /** Something works in the sandbox, in a turn or in the background. */
  isSandboxBusy: boolean;
  errorMessage: string | null;
}>();

const emit = defineEmits<{
  'update:targetUrl': [value: string];
  'update:harness': [value: HarnessKind];
  'update:model': [value: string];
  'update:draft': [value: string];
  'update:attachments': [value: SenderAttachment[]];
  'update:repoPanelOpen': [value: boolean];
  removeRepo: [id: string];
  useProject: [id: string];
  removeProject: [id: string];
  selectSession: [id: string];
  createSession: [];
  deleteSession: [id: string];
  syncTargetUrl: [];
  send: [prompt: string, withFiles?: boolean];
  stop: [];
  resumeAfterTakeover: [];
  openReport: [];
  openSpec: [];
  loadSteps: [turnId: string];
  background: [turnId: string];
  decide: [approvalId: string, approve: boolean];
  stopJob: [id: string];
  openPanel: [];
  addMemory: [content: string, scope: string];
  deleteMemory: [id: string];
  setScheduleEnabled: [id: string, enabled: boolean];
  runSchedule: [id: string];
  deleteSchedule: [id: string];
}>();

const listRef = ref<HTMLElement | null>(null);
const showAdvanced = ref(false);
const showPanel = ref(false);

// The Sender shows stop or send, never both: while a turn runs it is stop
// until the user types something, which then joins the turn.
const showStop = computed(() => props.isRunning && !props.draft.trim() && !props.attachments.length);
const cannotSend = computed(() => props.isUploading || (!props.draft.trim() && !props.hasFiles));
const placeholder = computed(() =>
  props.isRunning ? '干活时也能说话：提问、补充，或者换个方向' : '说说要做什么，PRD、截图、表格可以直接拖进来',
);

const now = ref(Date.now());
const ticker = setInterval(() => {
  if (props.jobs.length) now.value = Date.now();
}, 1000);
onBeforeUnmount(() => clearInterval(ticker));

function jobElapsed(j: Job): string {
  return formatElapsed(now.value - Date.parse(j.createdAt));
}

function togglePanel(): void {
  showPanel.value = !showPanel.value;
  if (showPanel.value) emit('openPanel');
}

function goTo(conversationId: string): void {
  showPanel.value = false;
  emit('selectSession', conversationId);
}

// Another conversation gets a fresh panel. One that the panel itself just started does not: its form is in use.
const repoPanelKey = ref(0);
watch(
  () => props.activeSession?.id,
  (_id, before) => {
    if (before) repoPanelKey.value += 1;
  },
);

const repoLabel = computed(() => {
  const list = props.repos;
  const moving = list.find((r) => r.state === 'cloning');
  if (moving) return `正在拉 ${moving.path}${moving.progress ? ` ${moving.progress}%` : ''}`;
  const broken = list.find((r) => r.state === 'error');
  if (broken) return `${broken.path} 没拉下来`;
  return list.length > 1 ? `${list.length} 个仓库` : (list[0]?.path ?? '代码仓库');
});
const repoState = computed(() => (['cloning', 'error', 'ready'] as const).find((s) => props.repos.some((r) => r.state === s)) ?? 'none');

const lastKey = computed(() => props.items[props.items.length - 1]?.key ?? '');

function handleMessageSend(payload: MessageSendPayload): void {
  emit('send', (payload?.value ?? '').trim(), true);
}

function useQuickScenario(prompt: string): void {
  emit('update:draft', prompt);
}

function onTargetInput(ev: Event): void {
  const target = ev.target as HTMLInputElement;
  emit('update:targetUrl', target.value);
}

function onSessionSelect(val: string | null): void {
  if (val) emit('selectSession', val);
}

function onHarnessSelect(val: HarnessKind | null): void {
  if (val) emit('update:harness', val);
}

function onModelSelect(val: string | null): void {
  if (val) emit('update:model', val);
}

function confirmDelete(): void {
  const s = props.activeSession;
  if (!s) return;
  if (window.confirm(`确认删除会话「${s.title}」及其对应沙箱吗？`)) {
    emit('deleteSession', s.id);
  }
}

// A new exchange brings the newest message into view. The list is laid out from the bottom
// (.chat-scroll), so it follows a streaming reply by itself, and stays put for someone reading back.
watch(
  () => `${props.activeSession?.id ?? ''}:${props.items.length}`,
  async () => {
    await nextTick();
    if (listRef.value) listRef.value.scrollTop = 0;
  },
);
</script>

<template>
  <aside class="chat-pane">
    <header class="pane-header">
      <div class="brand-row">
        <span class="brand-dot" :class="{ busy: isRunning }" />
        <h1 class="brand-title">Sandbox Agent</h1>
      </div>
      <div class="session-controls">
        <Select
          v-if="sessions.length > 0"
          size="small"
          :width="128"
          :value="activeSession?.id ?? ''"
          @update:value="onSessionSelect"
        >
          <Option
            v-for="s in sessions"
            :key="s.id"
            :value="s.id"
          >
            {{ s.title.replace(/^https?:\/\//, '') }}
          </Option>
        </Select>
        <button
          type="button"
          class="btn-secondary"
          :disabled="isCreating"
          @click="emit('createSession')"
        >
          {{ isCreating ? '启动中…' : '+ 新会话' }}
        </button>
        <button
          v-if="activeSession"
          type="button"
          class="panel-toggle danger"
          aria-label="删除当前会话"
          title="删除当前会话"
          :disabled="isRunning"
          @click="confirmDelete"
        >
          <AgentIcon name="trash" :size="15" />
        </button>
        <button
          type="button"
          class="panel-toggle"
          :class="{ active: showPanel }"
          :aria-expanded="showPanel"
          aria-controls="agent-panel"
          title="等你处理的事、后台任务、记忆和定时"
          @click="togglePanel"
        >
          <AgentIcon name="layers" :size="15" />
          <span class="sr-only">助手面板</span>
          <span v-if="pendingCount" class="panel-badge">{{ pendingCount }}</span>
        </button>
      </div>
    </header>

    <AgentPanel
      v-if="showPanel"
      id="agent-panel"
      :inbox="inbox"
      :error="inboxError"
      :active-id="activeSession?.id ?? null"
      :target-url="targetUrl"
      @close="showPanel = false"
      @go-to="goTo"
      @decide="(id, yes) => emit('decide', id, yes)"
      @stop-job="(id) => emit('stopJob', id)"
      @add-memory="(c, s) => emit('addMemory', c, s)"
      @delete-memory="(id) => emit('deleteMemory', id)"
      @set-schedule-enabled="(id, on) => emit('setScheduleEnabled', id, on)"
      @run-schedule="(id) => emit('runSchedule', id)"
      @delete-schedule="(id) => emit('deleteSchedule', id)"
    />

    <div class="target-bar">
      <button
        type="button"
        class="context-chip"
        :class="[repoState, { active: repoPanelOpen }]"
        :aria-expanded="repoPanelOpen"
        :title="repos.length ? repos.map((r) => r.path).join('、') : '要改代码时加仓库，前端后端可以一起加'"
        @click="emit('update:repoPanelOpen', !repoPanelOpen)"
      >
        <AgentIcon name="git" :size="14" />
        <span class="context-text">{{ repoLabel }}</span>
      </button>
      <button v-if="spec" type="button" class="context-chip spec-chip" :class="spec.state" :title="spec.title" @click="emit('openSpec')">
        <AgentIcon name="plan" :size="14" />
        <span class="context-text">方案 {{ specBadge(spec) }}</span>
      </button>
      <label class="context-url">
        <AgentIcon name="globe" :size="14" />
        <span class="sr-only">网址</span>
        <input
          type="url"
          class="target-input"
          placeholder="网址，测网页时填"
          :value="targetUrl"
          :disabled="isRunning"
          @input="onTargetInput"
          @blur="emit('syncTargetUrl')"
        />
      </label>
    </div>

    <RepoPanel
      v-if="repoPanelOpen"
      :key="repoPanelKey"
      :repos="repos"
      :busy="isSandboxBusy"
      :open="openRepo"
      @remove="(id) => emit('removeRepo', id)"
      @close="emit('update:repoPanelOpen', false)"
    >
      <ProjectPanel
        :projects="projects"
        :current="project"
        :repos="repos"
        :target-url="targetUrl"
        :busy="isSandboxBusy"
        :save="saveProject"
        @use="(id) => emit('useProject', id)"
        @remove="(id) => emit('removeProject', id)"
      />
    </RepoPanel>

    <div v-if="errorMessage" class="alert-banner error" role="alert">
      <span>{{ errorMessage }}</span>
    </div>

    <div ref="listRef" class="chat-scroll" :class="{ empty: items.length === 0 }">
      <div v-if="items.length === 0" class="empty-chat">
        <p class="empty-title">想做什么，直接说</p>
        <p class="empty-sub">
          改代码、测网页、查资料、处理数据都行。它在一台云端沙箱里动手，你能在右侧看着，也能随时接手。仓库和网址用得上再填。
        </p>
        <div v-if="projects.length && !repos.length" class="project-start">
          <p class="start-title">从项目开始</p>
          <div class="start-row">
            <button v-for="p in projects.slice(0, 6)" :key="p.id" type="button" class="start-chip" :disabled="isCreating" :title="p.repos.map((r) => r.path).join('、')" @click="emit('useProject', p.id)">
              {{ p.name }}<span v-if="p.repos.length">{{ p.repos.length }} 个仓库</span>
            </button>
          </div>
        </div>
        <div class="scenario-grid">
          <button
            v-for="item in QUICK_SCENARIOS"
            :key="item.id"
            type="button"
            class="scenario-card"
            :disabled="isRunning"
            @click="useQuickScenario(item.prompt)"
          >
            <span class="scenario-label">{{ item.label }}</span>
            <span class="scenario-desc">{{ item.desc }}</span>
          </button>
        </div>
      </div>

      <div v-else class="message-list">
        <template v-for="item in items" :key="item.key">
          <p v-if="item.notice" class="chat-notice">{{ item.notice }}</p>
          <template v-else>
            <article v-for="m in item.users" :key="m.id" class="message-item user">
              <div class="message-meta">
                <span class="message-role">你</span>
              </div>
              <AttachmentChips v-if="m.attachments.length" :conversation-id="m.conversationId" :files="m.attachments" />
              <div v-if="m.content" class="message-bubble">{{ m.content }}</div>
            </article>
            <p v-if="!item.users.length && item.turn?.label" class="chat-notice trigger">
              <AgentIcon :name="item.turn.trigger === 'schedule' ? 'clock' : 'layers'" :size="12" />
              {{ item.turn.label }}
            </p>
            <article class="message-item assistant">
              <div class="message-meta">
                <span class="message-role">Agent</span>
              </div>
              <TurnStatusCard
                :turn="item.turn"
                :latest="item.key === lastKey"
                :takeover="!!item.turn && item.turn.id === takeoverTurnId"
                @expand="(id) => emit('loadSteps', id)"
                @takeover-done="emit('resumeAfterTakeover')"
                @decide="(id, yes) => emit('decide', id, yes)"
                @background="(id) => emit('background', id)"
              />
              <template v-for="m in item.extras" :key="m.id">
                <AttachmentChips v-if="m.attachments.length" class="extra-files" :conversation-id="m.conversationId" :files="m.attachments" />
                <div v-if="m.content" class="message-bubble extra" :class="m.role === 'user' ? 'mine' : 'aside'">{{ m.content }}</div>
              </template>
              <div v-if="item.reply" class="message-bubble reply"><LinkText :text="item.reply" /></div>
              <div
                v-if="item.key === lastKey && item.turn?.state === 'done' && (activeSession?.report || item.turn.suggestion)"
                class="message-actions"
              >
                <button
                  v-if="item.turn.suggestion"
                  type="button"
                  class="suggest-btn"
                  :title="item.turn.suggestion.prompt"
                  @click="emit('send', item.turn.suggestion.prompt)"
                >
                  {{ item.turn.suggestion.label }}
                </button>
                <button v-if="activeSession?.report" type="button" class="link-btn" @click="emit('openReport')">
                  查看结构化测试报告 →
                </button>
              </div>
            </article>
          </template>
        </template>
      </div>
    </div>

    <div v-if="approvals.length || jobs.length" class="work-strip">
      <div v-for="a in approvals" :key="a.id" class="strip-row approval" :class="{ form: a.kind === 'input' }">
        <AgentIcon :name="a.kind === 'input' ? 'edit' : 'shield'" :size="14" />
        <span class="strip-main">
          <span class="strip-title">{{ a.summary }}</span>
          <InputForm v-if="a.kind === 'input'" :id="a.id" class="strip-form" :fields="a.fields" :purpose="a.purpose" />
          <span v-else class="strip-sub">{{ a.risk || '后台任务在等你同意' }}</span>
        </span>
        <template v-if="a.kind !== 'input'">
          <button type="button" class="btn-secondary small" @click="emit('decide', a.id, false)">拒绝</button>
          <button type="button" class="btn-primary small" @click="emit('decide', a.id, true)">同意</button>
        </template>
      </div>
      <div v-for="j in jobs" :key="j.id" class="strip-row">
        <span class="strip-spin" :class="{ still: j.state === 'queued' }" aria-hidden="true" />
        <span class="strip-main">
          <span class="strip-title">{{ j.title }}</span>
          <span class="strip-sub">后台 · {{ j.headline }}</span>
        </span>
        <span class="strip-time">{{ jobElapsed(j) }}</span>
        <button type="button" class="btn-ghost danger small" @click="emit('stopJob', j.id)">停止</button>
      </div>
    </div>

    <div class="sender-wrap">
      <Sender
        :value="draft"
        width="100%"
        :maxHeight="attachments.length ? 300 : 200"
        uploadButton="toolbar"
        :buttonTooltip="{ upload: '传文件：PRD、原型图、表格、日志都行' }"
        :attachments="attachments"
        :uploadProps="{ autoUpload: false, limit: UPLOAD_LIMIT }"
        :dragFile="true"
        :pasteFile="true"
        :sendDisabled="cannotSend && !showStop"
        :generating="showStop"
        :loading="isCreating"
        :disabled="isCreating"
        :submitOnEnter="true"
        :clearOnSend="true"
        :placeholder="placeholder"
        @update:value="(val: string) => emit('update:draft', val)"
        @update:attachments="(next: SenderAttachment[]) => emit('update:attachments', next ?? [])"
        @messageSend="handleMessageSend"
        @stopGenerate="emit('stop')"
      >
        <template #configure>
          <div class="sender-config-bar">
            <button
              type="button"
              class="adv-toggle"
              :class="{ active: showAdvanced }"
              :aria-expanded="showAdvanced"
              @click="showAdvanced = !showAdvanced"
            >
              高级设置
            </button>
            <template v-if="showAdvanced">
              <Select
                size="small"
                :width="120"
                :position="{ my: 'left bottom-8', at: 'left top' }"
                :value="harness"
                :disabled="isRunning"
                title="派活时用哪个子 Agent"
                @update:value="onHarnessSelect"
              >
                <Option
                  v-for="opt in HARNESS_OPTIONS"
                  :key="opt.value"
                  :value="opt.value"
                >
                  {{ opt.label }}
                </Option>
              </Select>
              <Select
                size="small"
                :width="180"
                :position="{ my: 'left bottom-8', at: 'left top' }"
                :filterable="true"
                :value="model"
                :disabled="isRunning"
                title="子 Agent 用的模型"
                @update:value="onModelSelect"
              >
                <Option
                  v-for="m in models"
                  :key="m.id"
                  :value="m.id"
                >
                  {{ m.id }}
                </Option>
              </Select>
            </template>
            <span v-else class="adv-hint">主 Agent 会自己决定是直接回答还是派子 Agent 干活</span>
          </div>
        </template>
      </Sender>
    </div>
  </aside>
</template>
