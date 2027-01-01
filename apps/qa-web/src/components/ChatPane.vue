<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { Option, Select, Sender } from '@king-design/vue';
import type { MessageSendPayload } from '@king-design/vue';
import type { ChatItem } from '../types/agent';
import type { HarnessKind, ModelOption, QaSession } from '../types/qa';
import { HARNESS_OPTIONS, QUICK_SCENARIOS } from '../utils/qaHelpers';
import TurnStatusCard from './TurnStatusCard.vue';

const props = defineProps<{
  sessions: QaSession[];
  activeSession: QaSession | null;
  items: ChatItem[];
  targetUrl: string;
  harness: HarnessKind;
  model: string;
  models: ModelOption[];
  draft: string;
  isCreating: boolean;
  isRunning: boolean;
  errorMessage: string | null;
}>();

const emit = defineEmits<{
  'update:targetUrl': [value: string];
  'update:harness': [value: HarnessKind];
  'update:model': [value: string];
  'update:draft': [value: string];
  selectSession: [id: string];
  createSession: [];
  deleteSession: [id: string];
  syncTargetUrl: [];
  send: [prompt: string];
  stop: [];
  resumeAfterTakeover: [];
  openReport: [];
  loadSteps: [turnId: string];
}>();

const listRef = ref<HTMLElement | null>(null);
const showAdvanced = ref(false);

const lastKey = computed(() => props.items[props.items.length - 1]?.key ?? '');

function handleMessageSend(payload: MessageSendPayload): void {
  const text = (payload?.value ?? '').trim();
  if (!text) return;
  emit('send', text);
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

// Follow the newest content: a new exchange, the streaming reply, the card's headline and log.
watch(
  () => {
    const last = props.items[props.items.length - 1];
    const t = last?.turn;
    return `${props.items.length}:${last?.reply.length ?? 0}:${t?.status?.headline ?? ''}:${t?.steps.length ?? 0}:${t?.state ?? ''}`;
  },
  async () => {
    await nextTick();
    if (listRef.value) {
      listRef.value.scrollTop = listRef.value.scrollHeight;
    }
  },
);
</script>

<template>
  <aside class="chat-pane">
    <header class="pane-header">
      <div class="brand-row">
        <span class="brand-dot" :class="{ busy: isRunning }" />
        <h1 class="brand-title">QA Studio</h1>
      </div>
      <div class="session-controls">
        <Select
          v-if="sessions.length > 0"
          size="small"
          :width="156"
          :value="activeSession?.id ?? ''"
          :disabled="isRunning"
          @update:value="onSessionSelect"
        >
          <Option
            v-for="s in sessions"
            :key="s.id"
            :value="s.id"
          >
            {{ s.title }}
          </Option>
        </Select>
        <button
          type="button"
          class="btn-secondary"
          :disabled="isCreating || isRunning"
          @click="emit('createSession')"
        >
          {{ isCreating ? '启动中…' : '+ 新会话' }}
        </button>
        <button
          v-if="activeSession"
          type="button"
          class="btn-ghost danger"
          aria-label="删除当前会话"
          :disabled="isRunning"
          @click="confirmDelete"
        >
          删除
        </button>
      </div>
    </header>

    <div class="target-bar">
      <label class="target-label" for="qa-target-url">目标网址</label>
      <input
        id="qa-target-url"
        type="url"
        class="target-input"
        placeholder="https://your-app.example.com 或 http://localhost:3000"
        :value="targetUrl"
        :disabled="isRunning"
        @input="onTargetInput"
        @blur="emit('syncTargetUrl')"
      />
    </div>

    <div v-if="errorMessage" class="alert-banner error" role="alert">
      <span>{{ errorMessage }}</span>
    </div>

    <div ref="listRef" class="chat-scroll">
      <div v-if="items.length === 0" class="empty-chat">
        <p class="empty-title">直接说要做什么，比如“帮我测一下登录页”</p>
        <p class="empty-sub">
          主 Agent 先回你；需要动手时，它会派子 Agent 在右侧真实浏览器里跑，过程显示在一条实时状态消息里。遇到登录或验证码时可以随时点击画面接管。
        </p>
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
          <article class="message-item user">
            <div class="message-meta">
              <span class="message-role">你</span>
            </div>
            <div class="message-bubble">{{ item.message.content }}</div>
          </article>
          <article class="message-item assistant">
            <div class="message-meta">
              <span class="message-role">Agent</span>
            </div>
            <TurnStatusCard
              :turn="item.turn"
              :latest="item.key === lastKey"
              @expand="(id) => emit('loadSteps', id)"
              @takeover-done="emit('resumeAfterTakeover')"
            />
            <div v-if="item.reply" class="message-bubble reply">{{ item.reply }}</div>
            <div
              v-if="item.key === lastKey && item.turn?.state === 'done' && activeSession?.report"
              class="message-actions"
            >
              <button type="button" class="link-btn" @click="emit('openReport')">
                查看结构化测试报告 →
              </button>
            </div>
          </article>
        </template>
      </div>
    </div>

    <div class="sender-wrap">
      <Sender
        :value="draft"
        width="100%"
        :maxHeight="200"
        uploadButton="none"
        :generating="isRunning"
        :loading="isCreating"
        :disabled="isCreating"
        :submitOnEnter="true"
        :clearOnSend="true"
        placeholder="说说要做什么（Enter 发送，Shift+Enter 换行）"
        @update:value="(val: string) => emit('update:draft', val)"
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
