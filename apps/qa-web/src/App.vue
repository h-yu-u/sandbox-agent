<script setup lang="ts">
import ChatPane from './components/ChatPane.vue';
import WorkspacePane from './components/WorkspacePane.vue';
import { useQaStudio } from './composables/useQaStudio';

const studio = useQaStudio();
</script>

<template>
  <div class="studio-shell">
    <div v-if="studio.health.value && !studio.health.value.manager_reachable" class="global-warn">
      未检测到单机 <code>sandbox-manager</code>（请确认已在 <code>127.0.0.1:8080</code> 启动）。
    </div>
    <div class="studio-split">
      <ChatPane
        :sessions="studio.sessions.value"
        :active-session="studio.activeSession.value"
        :items="studio.chatItems.value"
        :jobs="studio.chatJobs.value"
        :approvals="studio.chatApprovals.value"
        :takeover-turn-id="studio.takeoverTurnId.value"
        :inbox="studio.inbox.inbox.value"
        :inbox-error="studio.inbox.error.value"
        :pending-count="studio.inbox.pendingCount.value"
        :target-url="studio.targetUrlInput.value"
        :repos="studio.repos.value"
        :spec="studio.spec.value"
        :repo-panel-open="studio.repoPanelOpen.value"
        :open-repo="studio.openRepo"
        :projects="studio.projects.value"
        :project="studio.project.value"
        :save-project="studio.saveProject"
        :harness="studio.selectedHarness.value"
        :model="studio.selectedModel.value"
        :models="studio.availableModels.value"
        :draft="studio.draft.value"
        :attachments="studio.uploads.items.value"
        :is-uploading="studio.uploads.uploading.value"
        :has-files="studio.uploads.ready.value"
        :is-creating="studio.isCreatingSession.value"
        :is-running="studio.isRunning.value"
        :is-sandbox-busy="studio.isSandboxBusy.value"
        :error-message="studio.chatError.value"
        @update:target-url="(v) => (studio.targetUrlInput.value = v)"
        @update:harness="(v) => (studio.selectedHarness.value = v)"
        @update:model="(v) => (studio.selectedModel.value = v)"
        @update:draft="(v) => (studio.draft.value = v)"
        @update:repo-panel-open="(v) => (studio.repoPanelOpen.value = v)"
        @remove-repo="studio.removeRepo"
        @use-project="studio.applyProject"
        @remove-project="studio.removeProject"
        @select-session="studio.selectSession"
        @create-session="() => studio.createNewSession()"
        @delete-session="studio.removeSession"
        @sync-target-url="studio.syncTargetUrl"
        @update:attachments="studio.uploads.update"
        @send="studio.sendPrompt"
        @stop="studio.stopRun"
        @resume-after-takeover="studio.resumeAfterTakeover"
        @open-report="studio.switchRightTab('report')"
        @open-spec="studio.switchRightTab('spec')"
        @load-steps="studio.loadSteps"
        @background="studio.sendToBackground"
        @decide="studio.inbox.decide"
        @stop-job="studio.inbox.stopJob"
        @open-panel="studio.inbox.refresh"
        @add-memory="studio.inbox.addMemory"
        @delete-memory="studio.inbox.deleteMemory"
        @set-schedule-enabled="studio.inbox.setScheduleEnabled"
        @run-schedule="studio.inbox.runSchedule"
        @delete-schedule="studio.inbox.deleteSchedule"
      />
      <WorkspacePane
        :session="studio.activeSession.value"
        :active-tab="studio.activeTab.value"
        :repos="studio.repos.value"
        :spec="studio.spec.value"
        :is-agreeing="studio.isAgreeing.value"
        :changes="studio.changes.value"
        :is-loading-changes="studio.isLoadingChanges.value"
        :changes-error="studio.changesError.value"
        :is-running="studio.isSandboxBusy.value"
        :is-refreshing-report="studio.isRefreshingReport.value"
        :need-human-reason="studio.activeNeedHuman.value"
        :workspace-files="studio.workspaceFiles.value"
        :replay="studio.replay.value"
        :replay-output="studio.replayOutput.value"
        :is-loading-replay="studio.isLoadingReplay.value"
        :is-replaying="studio.isReplaying.value"
        @switch-tab="studio.switchRightTab"
        @agree-spec="studio.agreeSpec"
        @drop-spec="studio.dropSpec"
        @refresh-report="studio.refreshReport"
        @refresh-files="studio.refreshFiles"
        @create-session="() => studio.createNewSession()"
        @refresh-changes="() => studio.refreshChanges()"
        @add-repo="studio.repoPanelOpen.value = true"
        @deliver="studio.sendPrompt('把这些改动提交，开个 PR。')"
        @refresh-replay="studio.refreshReplay"
        @run-replay="studio.startReplay"
        @stop-replay="studio.stopReplay"
      />
    </div>
  </div>
</template>
