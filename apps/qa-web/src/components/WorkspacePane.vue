<script setup lang="ts">
import type { QaSession, ReplayOverview, WorkspaceFileEntry } from '../types/qa';
import { computed } from 'vue';
import type { Repo, RepoChanges, Spec } from '../types/agent';
import type { RightTab } from '../composables/useQaStudio';
import ChangesPane from './ChangesPane.vue';
import ReplayPane from './ReplayPane.vue';
import ReportPane from './ReportPane.vue';
import SpecPane from './SpecPane.vue';
import { specBadge } from '../utils/agentHelpers';

const props = defineProps<{
  session: QaSession | null;
  activeTab: RightTab;
  repos: Repo[];
  /** The plan, when there is one. */
  spec: Spec | null;
  isAgreeing: boolean;
  changes: RepoChanges[] | null;
  isLoadingChanges: boolean;
  changesError: string | null;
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
  agreeSpec: [answers: Record<string, string>];
  dropSpec: [];
  refreshReport: [];
  refreshFiles: [];
  createSession: [];
  refreshChanges: [];
  addRepo: [];
  deliver: [];
  refreshReplay: [report?: string];
  runReplay: [input: { cases: string[]; repeat: number; mode: 'semantic' | 'interactive'; strict: boolean }];
  stopReplay: [];
}>();

const changedFiles = computed(() => (props.changes ?? []).reduce((n, c) => n + (c.changes?.files.length ?? 0), 0));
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
          浏览器
        </button>
        <button
          v-if="spec"
          type="button"
          role="tab"
          class="tab-btn"
          :class="{ active: activeTab === 'spec' }"
          :aria-selected="activeTab === 'spec'"
          @click="emit('switchTab', 'spec')"
        >
          方案
          <span class="tab-badge" :class="spec.state === 'draft' ? 'warn' : spec.state === 'done' ? 'passed' : 'info'">{{ specBadge(spec) }}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="tab-btn"
          :class="{ active: activeTab === 'changes' }"
          :aria-selected="activeTab === 'changes'"
          @click="emit('switchTab', 'changes')"
        >
          改动
          <span v-if="changedFiles" class="tab-badge info">{{ changedFiles }}</span>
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
          文件
        </button>
      </div>

      <div v-if="session" class="browser-status">
        <span v-if="needHumanReason" class="live-pill warn">等待接管 · 直接点击画面操作</span>
        <span v-else-if="isReplaying" class="live-pill running">正在回放用例</span>
        <span v-else-if="isRunning" class="live-pill running">Agent 正在用这台沙箱</span>
        <span v-else class="live-pill ready">沙箱就绪 · 浏览器可直接点</span>
        <a v-if="activeTab === 'browser'" :href="session.vncUrl" target="_blank" rel="noopener noreferrer" class="ext-link">独立窗口打开 ↗</a>
        <a v-else-if="session.ideUrl" :href="session.ideUrl" target="_blank" rel="noopener noreferrer" class="ext-link">在编辑器里打开 ↗</a>
      </div>
    </header>

    <div v-if="!session" class="workspace-empty">
      <div class="workspace-empty-card">
        <h2>Agent 在这里动手</h2>
        <p>每个会话有一台独立的云端沙箱，带浏览器、终端和编辑器。你能实时看它做事，需要时自己接手。</p>
        <button type="button" class="btn-primary" @click="emit('createSession')">
          启动沙箱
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

      <SpecPane v-if="activeTab === 'spec' && spec" :spec="spec" :busy="isRunning" :sending="isAgreeing" @agree="(a) => emit('agreeSpec', a)" @drop="emit('dropSpec')" />

      <ChangesPane
        v-if="activeTab === 'changes'"
        :repos="repos"
        :changes="changes"
        :loading="isLoadingChanges"
        :error="changesError"
        :busy="isRunning"
        @refresh="emit('refreshChanges')"
        @add-repo="emit('addRepo')"
        @deliver="emit('deliver')"
      />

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
