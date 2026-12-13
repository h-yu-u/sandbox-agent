<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import { Option, Select, Sender } from '@king-design/vue';
import type { MessageSendPayload } from '@king-design/vue';
import type { HarnessKind, ModelOption, QaSession } from '../types/qa';
import { HARNESS_OPTIONS, QUICK_SCENARIOS } from '../utils/qaHelpers';

const props = defineProps<{
  sessions: QaSession[];
  activeSession: QaSession | null;
  targetUrl: string;
  harness: HarnessKind;
  model: string;
  models: ModelOption[];
  draft: string;
  isCreating: boolean;
  isRunning: boolean;
  needHumanReason: string | null;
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
}>();

const listRef = ref<HTMLElement | null>(null);
const expandedSteps = ref<Record<string, boolean>>({});

function toggleSteps(msgId: string): void {
  expandedSteps.value[msgId] = !expandedSteps.value[msgId];
}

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

watch(
  () => {
    const msgs = props.activeSession?.messages ?? [];
    const last = msgs[msgs.length - 1];
    return `${msgs.length}:${last?.content.length ?? 0}:${last?.steps.length ?? 0}`;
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

    <div v-if="needHumanReason" class="takeover-banner" role="status">
      <div class="takeover-text">
        <strong>需要你在右侧浏览器接管</strong>
        <p>{{ needHumanReason }}</p>
      </div>
      <button
        type="button"
        class="btn-primary"
        :disabled="isRunning"
        @click="emit('resumeAfterTakeover')"
      >
        我已完成，继续执行
      </button>
    </div>

    <div ref="listRef" class="chat-scroll">
      <div v-if="!activeSession || activeSession.messages.length === 0" class="empty-chat">
        <p class="empty-title">用自然语言描述要测试的页面和流程</p>
        <p class="empty-sub">
          Agent 会在右侧真实 Chromium 中自动执行、截图存证并生成报告；遇到登录或验证码时可随时点击画面接管。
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
        <article
          v-for="msg in activeSession.messages"
          :key="msg.id"
          class="message-item"
          :class="msg.role"
        >
          <div class="message-meta">
            <span class="message-role">{{ msg.role === 'user' ? '你' : 'QA Agent' }}</span>
            <span v-if="msg.role === 'assistant' && msg.harness" class="meta-chip">
              {{ msg.harness }} · {{ msg.model }}
            </span>
            <span v-if="msg.status === 'streaming'" class="status-tag running">执行中</span>
            <span v-else-if="msg.status === 'needs_human'" class="status-tag warn">等待接管</span>
            <span v-else-if="msg.status === 'error'" class="status-tag error">异常</span>
            <span v-else-if="msg.status === 'stopped'" class="status-tag muted">已停止</span>
          </div>

          <div v-if="msg.role === 'assistant' && msg.steps.length > 0" class="steps-box">
            <button
              type="button"
              class="steps-toggle"
              @click="toggleSteps(msg.id)"
            >
              <span>执行轨迹（{{ msg.steps.length }} 步）</span>
              <span>{{ expandedSteps[msg.id] ? '收起' : '展开' }}</span>
            </button>
            <ul v-if="expandedSteps[msg.id] || msg.status === 'streaming'" class="steps-list">
              <li
                v-for="step in msg.steps"
                :key="step.id"
                class="step-row"
                :class="step.kind"
              >
                <span class="step-dot" />
                <div class="step-body">
                  <div class="step-title">{{ step.title }}</div>
                  <code v-if="step.detail && expandedSteps[msg.id]" class="step-detail">{{ step.detail }}</code>
                </div>
              </li>
            </ul>
          </div>

          <div v-if="msg.content" class="message-bubble">
            {{ msg.content }}
          </div>
          <div v-else-if="msg.status === 'streaming'" class="message-bubble typing">
            正在驱动浏览器并分析页面…
          </div>

          <div
            v-if="msg.role === 'assistant' && msg.status === 'done' && activeSession.report"
            class="message-actions"
          >
            <button type="button" class="link-btn" @click="emit('openReport')">
              查看结构化测试报告 →
            </button>
          </div>
        </article>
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
        placeholder="描述要执行的浏览器测试或流程（Enter 发送，Shift+Enter 换行）"
        @update:value="(val: string) => emit('update:draft', val)"
        @messageSend="handleMessageSend"
        @stopGenerate="emit('stop')"
      >
        <template #configure>
          <div class="sender-config-bar">
            <Select
              size="small"
              :width="128"
              :position="{ my: 'left bottom-8', at: 'left top' }"
              :value="harness"
              :disabled="isRunning"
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
              :width="196"
              :position="{ my: 'left bottom-8', at: 'left top' }"
              :filterable="true"
              :value="model"
              :disabled="isRunning"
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
          </div>
        </template>
      </Sender>
    </div>
  </aside>
</template>
