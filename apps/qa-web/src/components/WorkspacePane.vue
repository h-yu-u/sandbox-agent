<script setup lang="ts">
import type { QaSession, ReplayOverview, WorkspaceFileEntry } from '../types/qa';
import type { RightTab } from '../composables/useQaStudio';
import ReplayPane from './ReplayPane.vue';
import ReportPane from './ReportPane.vue';

defineProps<{
  session: QaSession | null;
  activeTab: RightTab;
  isRunning: boolean;
  isRefreshingReport: boolean;
  needHumanReason: string | null;
  workspaceFiles: WorkspaceFileEntry[];
  replay: ReplayOverview | null;
  replayOutput: string;
  isLoadingReplay: boolean;
  isReplaying: boolean;
}>();

const emit = defineEmits<{
  switchTab: [tab: RightTab];
  refreshReport: [];
  refreshFiles: [];
  createSession: [];
  refreshReplay: [report?: string];
  runReplay: [input: { cases: string[]; repeat: number; mode: 'semantic' | 'interactive'; strict: boolean }];
  stopReplay: [];
}>();
</script>

<template>
  <main class="workspace-pane">
    <header class="workspace-bar">
      <div class="tab-group" role="tablist" aria-label="工作区视图">
        <button
          type="button"
          role="tab"
          class="tab-btn"
          :class="{ active: activeTab === 'browser' }"
          :aria-selected="activeTab === 'browser'"
          @click="emit('switchTab', 'browser')"
        >
          实时浏览器
        </button>
        <button
          type="button"
          role="tab"
          class="tab-btn"
          :class="{ active: activeTab === 'report' }"
          :aria-selected="activeTab === 'report'"
          @click="emit('switchTab', 'report')"
        >
          测试报告
          <span v-if="session?.report" class="tab-badge" :class="session.report.status">
            {{ session.report.cases.length }}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          class="tab-btn"
          :class="{ active: activeTab === 'replay' }"
          :aria-selected="activeTab === 'replay'"
          @click="emit('switchTab', 'replay')"
        >
          回放用例
          <span v-if="replay?.report" class="tab-badge" :class="replay.report.ok ? 'passed' : 'failed'">
            {{ replay.cases.length }}
          </span>
        </button>
        <button
          type="button"
          role="tab"
          class="tab-btn"
          :class="{ active: activeTab === 'dev' }"
          :aria-selected="activeTab === 'dev'"
          @click="emit('switchTab', 'dev')"
        >
          开发者视图
        </button>
      </div>

      <div v-if="session" class="browser-status">
        <span v-if="needHumanReason" class="live-pill warn">等待接管 · 直接点击画面操作</span>
        <span v-else-if="isReplaying" class="live-pill running">正在回放用例</span>
        <span v-else-if="isRunning" class="live-pill running">Agent 正在操作浏览器</span>
        <span v-else class="live-pill ready">浏览器就绪 · 可直接点击接管</span>
        <a :href="session.vncUrl" target="_blank" rel="noopener noreferrer" class="ext-link">
          独立窗口打开 ↗
        </a>
      </div>
    </header>

    <div v-if="!session" class="workspace-empty">
      <div class="workspace-empty-card">
        <h2>启动你的云端 QA 浏览器</h2>
        <p>每个会话都会分配一个独立隔离的 Chromium 沙箱，你可以实时观看 Agent 执行，并在需要时接管鼠标键盘。</p>
        <button type="button" class="btn-primary" @click="emit('createSession')">
          立即启动浏览器会话
        </button>
      </div>
    </div>

    <div v-else class="workspace-body">
      <div v-show="activeTab === 'browser'" class="vnc-stage">
        <iframe
          :key="session.sandboxId"
          :src="session.vncUrl"
          class="vnc-frame"
          title="沙箱实时浏览器"
        />
      </div>

      <ReportPane
        v-if="activeTab === 'report'"
        :session-id="session.id"
        :report="session.report"
        :artifacts="session.artifacts"
        :is-refreshing="isRefreshingReport"
        @refresh="emit('refreshReport')"
      />

      <ReplayPane
        v-if="activeTab === 'replay'"
        :session-id="session.id"
        :overview="replay"
        :output="replayOutput"
        :is-loading="isLoadingReplay"
        :is-replaying="isReplaying"
        :is-busy="isRunning || isReplaying"
        @refresh="(r) => emit('refreshReplay', r)"
        @run="(i) => emit('runReplay', i)"
        @stop="emit('stopReplay')"
      />

      <div v-if="activeTab === 'dev'" class="dev-pane">
        <div class="dev-meta-card">
          <div><strong>Sandbox ID:</strong> <code>{{ session.sandboxId }}</code></div>
          <div><strong>Harness:</strong> <code>{{ session.harness }}</code> · <strong>Model:</strong> <code>{{ session.model }}</code></div>
          <div><strong>Magpie 同步模型数:</strong> {{ session.models.length }}</div>
          <div><strong>Sandbox API:</strong> <code>{{ session.apiUrl }}</code></div>
        </div>

        <div class="dev-files-header">
          <h3>/workspace 文件列表</h3>
          <button type="button" class="btn-secondary" @click="emit('refreshFiles')">刷新</button>
        </div>

        <ul v-if="workspaceFiles.length > 0" class="dev-file-list">
          <li v-for="f in workspaceFiles" :key="f.path" class="dev-file-row">
            <span class="file-kind">{{ f.is_dir ? 'DIR' : 'FILE' }}</span>
            <code>{{ f.path }}</code>
            <span v-if="!f.is_dir" class="file-size">{{ f.size }} B</span>
          </li>
        </ul>
        <p v-else class="muted">暂无工作区文件。</p>
      </div>
    </div>
  </main>
</template>
