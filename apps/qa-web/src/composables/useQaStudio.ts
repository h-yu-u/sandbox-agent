import { computed, onMounted, ref, watch } from 'vue';
import * as api from '../services/qaApi';
import type { HarnessKind, HealthResponse, QaSession, ReplayOverview, WorkspaceFileEntry } from '../types/qa';
import { useAgentChat } from './useAgentChat';
import { useInbox } from './useInbox';

export type RightTab = 'browser' | 'report' | 'replay' | 'dev';

export function useQaStudio() {
  const health = ref<HealthResponse | null>(null);
  const sessions = ref<QaSession[]>([]);
  const activeSessionId = ref<string | null>(null);
  const targetUrlInput = ref('');
  const selectedHarness = ref<HarnessKind>('claude');
  const selectedModel = ref('deepseek/deepseek-flash');
  const draft = ref('');
  const activeTab = ref<RightTab>('browser');
  const workspaceFiles = ref<WorkspaceFileEntry[]>([]);
  const replay = ref<ReplayOverview | null>(null);
  const replayOutput = ref('');
  const isLoadingReplay = ref(false);
  const isReplaying = ref(false);

  const isLoadingInit = ref(true);
  const isCreatingSession = ref(false);
  const isRefreshingReport = ref(false);
  const errorMessage = ref<string | null>(null);

  const inbox = useInbox();

  // The chat goes to the main agent: one conversation per QA session (same id).
  const agent = useAgentChat({
    onInbox: () => void inbox.refresh(),
    onTurnEnd: () => {
      void refreshReport();
      if (activeTab.value === 'dev') void refreshFiles();
    },
  });
  const isRunning = computed(() => agent.isRunning.value);
  /** The agent is using the sandbox, or about to: in a turn or in the background. */
  const isSandboxBusy = computed(() => isRunning.value || agent.jobs.value.length > 0);
  const chatError = computed(() => errorMessage.value ?? agent.error.value ?? inbox.error.value);

  const activeSession = computed<QaSession | null>(
    () => sessions.value.find((s) => s.id === activeSessionId.value) ?? null,
  );

  const activeNeedHuman = computed<string | null>(() => agent.waitingReason.value);

  // A takeover request brings the live browser to the front.
  watch(activeNeedHuman, (reason) => {
    if (reason) activeTab.value = 'browser';
  });

  const availableModels = computed(() => {
    const models = activeSession.value?.models ?? [];
    if (models.length > 0) return models;
    return [
      { id: 'deepseek/deepseek-flash', endpoints: [] },
      { id: 'deepseek/deepseek-v4-pro', endpoints: [] },
      { id: 'claude/claude-sonnet-5-5', endpoints: [] },
      { id: 'codex/gpt-6.3-astra', endpoints: [] },
    ];
  });

  function syncControlsFromSession(session: QaSession | null): void {
    if (!session) return;
    targetUrlInput.value = session.targetUrl;
    selectedHarness.value = session.harness;
    if (session.model) selectedModel.value = session.model;
  }

  function upsertSession(updated: QaSession): void {
    const idx = sessions.value.findIndex((s) => s.id === updated.id);
    if (idx >= 0) {
      sessions.value[idx] = updated;
    } else {
      sessions.value.unshift(updated);
    }
  }

  async function init(): Promise<void> {
    isLoadingInit.value = true;
    errorMessage.value = null;
    try {
      const [h, list] = await Promise.all([api.fetchHealth(), api.listSessions()]);
      health.value = h;
      sessions.value = list;
      if (list.length > 0) {
        activeSessionId.value = list[0].id;
        syncControlsFromSession(list[0]);
        void agent.open(list[0].id);
      }
      void inbox.refresh();
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '无法连接 QA 服务';
    } finally {
      isLoadingInit.value = false;
    }
  }

  async function selectSession(sessionId: string): Promise<void> {
    // Turns and background work go on without the page; a replay from the UI does not.
    if (isReplaying.value || sessionId === activeSessionId.value) return;
    if (!sessions.value.some((s) => s.id === sessionId)) return;
    errorMessage.value = null;
    activeSessionId.value = sessionId;
    replay.value = null;
    replayOutput.value = '';
    void agent.open(sessionId);
    try {
      const fresh = await api.getSession(sessionId);
      upsertSession(fresh);
      syncControlsFromSession(fresh);
      if (activeTab.value === 'dev') {
        await refreshFiles();
      } else if (activeTab.value === 'replay') {
        await refreshReplay();
      }
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '加载会话失败';
    }
  }

  async function createNewSession(): Promise<QaSession | null> {
    if (isCreatingSession.value) return null;
    isCreatingSession.value = true;
    errorMessage.value = null;
    try {
      const created = await api.createSession({
        targetUrl: targetUrlInput.value.trim(),
        harness: selectedHarness.value,
        model: selectedModel.value,
      });
      upsertSession(created);
      activeSessionId.value = created.id;
      syncControlsFromSession(created);
      activeTab.value = 'browser';
      await agent.open(created.id);
      return created;
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '创建测试沙箱失败';
      return null;
    } finally {
      isCreatingSession.value = false;
    }
  }

  async function removeSession(sessionId: string): Promise<void> {
    errorMessage.value = null;
    try {
      await api.deleteSession(sessionId);
      sessions.value = sessions.value.filter((s) => s.id !== sessionId);
      if (activeSessionId.value === sessionId) {
        activeSessionId.value = sessions.value[0]?.id ?? null;
        syncControlsFromSession(activeSession.value);
        void agent.open(activeSessionId.value);
      }
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '删除会话失败';
    }
  }

  async function syncTargetUrl(): Promise<void> {
    const s = activeSession.value;
    if (!s || s.targetUrl === targetUrlInput.value.trim()) return;
    try {
      const updated = await api.updateSession(s.id, { targetUrl: targetUrlInput.value.trim() });
      upsertSession(updated);
    } catch {
      // non-fatal; sent again on chat
    }
  }

  async function sendPrompt(promptText: string): Promise<void> {
    const trimmed = promptText.trim();
    if (!trimmed) return;
    errorMessage.value = null;

    let session = activeSession.value;
    if (!session) {
      session = await createNewSession();
      if (!session) return;
    }
    if (agent.conversationId.value !== session.id) await agent.open(session.id);
    session.targetUrl = targetUrlInput.value.trim();
    session.harness = selectedHarness.value;
    session.model = selectedModel.value;
    const sent = await agent.send(trimmed, {
      harness: selectedHarness.value,
      model: selectedModel.value,
      targetUrl: targetUrlInput.value.trim(),
    });
    // The input cleared itself on send: give the text back when it did not get through.
    draft.value = sent ? '' : trimmed;
  }

  async function stopRun(): Promise<void> {
    await agent.stop();
  }

  async function resumeAfterTakeover(): Promise<void> {
    await sendPrompt('我已经在右侧浏览器里处理好了，继续吧。');
  }

  async function refreshReport(): Promise<void> {
    const s = activeSession.value;
    if (!s || isRefreshingReport.value) return;
    isRefreshingReport.value = true;
    try {
      const data = await api.fetchReport(s.id);
      s.report = data.report;
      s.artifacts = data.artifacts;
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '刷新报告失败';
    } finally {
      isRefreshingReport.value = false;
    }
  }

  async function refreshFiles(): Promise<void> {
    const s = activeSession.value;
    if (!s) return;
    workspaceFiles.value = await api.fetchWorkspaceFiles(s.id);
  }

  async function refreshReplay(report?: string): Promise<void> {
    const s = activeSession.value;
    if (!s || isLoadingReplay.value) return;
    isLoadingReplay.value = true;
    try {
      replay.value = await api.fetchReplay(s.id, report);
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '读取回放用例失败';
    } finally {
      isLoadingReplay.value = false;
    }
  }

  async function startReplay(input: {
    cases: string[];
    repeat: number;
    mode: 'semantic' | 'interactive';
    strict: boolean;
  }): Promise<void> {
    const s = activeSession.value;
    if (!s || isSandboxBusy.value || isReplaying.value) return;
    isReplaying.value = true;
    replayOutput.value = '';
    errorMessage.value = null;
    try {
      const res = await api.runReplay(s.id, input);
      replay.value = res.overview;
      replayOutput.value = res.stopped ? `${res.output}\n回放已手动停止。` : res.output;
      if (!res.report && !res.stopped) {
        errorMessage.value = `回放没有生成报告（退出码 ${res.exitCode ?? '未知'}）`;
      }
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '回放失败';
    } finally {
      isReplaying.value = false;
    }
  }

  async function stopReplay(): Promise<void> {
    const s = activeSession.value;
    if (!s || !isReplaying.value) return;
    try {
      await api.stopSessionRun(s.id);
    } catch {
      // ignore if already finished
    }
  }

  async function switchRightTab(tab: RightTab): Promise<void> {
    activeTab.value = tab;
    if (tab === 'replay') {
      await refreshReplay();
    } else if (tab === 'report') {
      await refreshReport();
    } else if (tab === 'dev') {
      await refreshFiles();
    }
  }

  onMounted(() => {
    void init();
  });

  return {
    health,
    sessions,
    activeSession,
    activeSessionId,
    activeNeedHuman,
    availableModels,
    targetUrlInput,
    selectedHarness,
    selectedModel,
    draft,
    activeTab,
    workspaceFiles,
    isLoadingInit,
    isCreatingSession,
    isRunning,
    isSandboxBusy,
    isRefreshingReport,
    errorMessage,
    chatError,
    chatItems: agent.items,
    chatJobs: agent.jobs,
    chatApprovals: agent.looseApprovals,
    takeoverTurnId: computed(() => agent.takeoverTurn.value?.id ?? null),
    loadSteps: agent.loadSteps,
    sendToBackground: agent.sendToBackground,
    inbox,
    selectSession,
    createNewSession,
    removeSession,
    syncTargetUrl,
    sendPrompt,
    stopRun,
    resumeAfterTakeover,
    refreshReport,
    refreshFiles,
    switchRightTab,
    replay,
    replayOutput,
    isLoadingReplay,
    isReplaying,
    refreshReplay,
    startReplay,
    stopReplay,
  };
}
