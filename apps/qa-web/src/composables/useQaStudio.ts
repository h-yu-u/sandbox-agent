import { computed, onMounted, ref } from 'vue';
import * as api from '../services/qaApi';
import type {
  ChatMessage,
  HarnessKind,
  HealthResponse,
  QaSession,
  ReplayOverview,
  StreamEvent,
  WorkspaceFileEntry,
} from '../types/qa';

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
  const isRunning = ref(false);
  const isRefreshingReport = ref(false);
  const errorMessage = ref<string | null>(null);

  let streamAbort: AbortController | null = null;

  const activeSession = computed<QaSession | null>(
    () => sessions.value.find((s) => s.id === activeSessionId.value) ?? null,
  );

  const activeNeedHuman = computed<string | null>(() => {
    const msgs = activeSession.value?.messages ?? [];
    const last = msgs[msgs.length - 1];
    if (last?.role === 'assistant' && last.status === 'needs_human') {
      return last.needHumanReason || '请在右侧浏览器完成人工操作后点击继续。';
    }
    return null;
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
      }
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '无法连接 QA 服务';
    } finally {
      isLoadingInit.value = false;
    }
  }

  async function selectSession(sessionId: string): Promise<void> {
    if (isRunning.value || isReplaying.value) return;
    errorMessage.value = null;
    activeSessionId.value = sessionId;
    replay.value = null;
    replayOutput.value = '';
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
    if (!trimmed || isRunning.value) return;
    errorMessage.value = null;

    let session = activeSession.value;
    if (!session) {
      session = await createNewSession();
      if (!session) return;
    }

    const now = new Date().toISOString();
    const userMsg: ChatMessage = {
      id: `local_u_${Date.now()}`,
      role: 'user',
      content: trimmed,
      harness: selectedHarness.value,
      model: selectedModel.value,
      status: 'done',
      steps: [],
      createdAt: now,
    };
    const assistantMsg: ChatMessage = {
      id: `local_a_${Date.now()}`,
      role: 'assistant',
      content: '',
      harness: selectedHarness.value,
      model: selectedModel.value,
      status: 'streaming',
      steps: [],
      createdAt: now,
    };

    session.messages.push(userMsg, assistantMsg);
    session.targetUrl = targetUrlInput.value.trim();
    session.harness = selectedHarness.value;
    session.model = selectedModel.value;
    isRunning.value = true;
    streamAbort = new AbortController();

    const handleEvent = (ev: StreamEvent): void => {
      if (ev.type === 'message_start') {
        assistantMsg.id = ev.messageId;
      } else if (ev.type === 'session') {
        session.harnessSessions[ev.harness] = ev.harnessSessionId;
      } else if (ev.type === 'step') {
        assistantMsg.steps.push(ev.step);
      } else if (ev.type === 'text') {
        assistantMsg.content = ev.replace ? ev.text : assistantMsg.content + ev.text;
      } else if (ev.type === 'need_human') {
        assistantMsg.status = 'needs_human';
        assistantMsg.needHumanReason = ev.reason;
        activeTab.value = 'browser';
      } else if (ev.type === 'report_ready') {
        session.report = ev.report;
        session.artifacts = ev.artifacts;
      } else if (ev.type === 'error') {
        assistantMsg.status = 'error';
        errorMessage.value = ev.message;
      } else if (ev.type === 'done') {
        assistantMsg.status = ev.status;
      }
    };

    try {
      await api.streamChat(
        session.id,
        {
          prompt: trimmed,
          harness: selectedHarness.value,
          model: selectedModel.value,
          targetUrl: targetUrlInput.value.trim(),
        },
        handleEvent,
        streamAbort.signal,
      );
    } catch (err) {
      if (streamAbort?.signal.aborted) {
        assistantMsg.status = 'stopped';
        if (!assistantMsg.content) assistantMsg.content = '任务已手动停止。';
      } else {
        assistantMsg.status = 'error';
        const msg = err instanceof Error ? err.message : '执行失败';
        errorMessage.value = msg;
        if (!assistantMsg.content) assistantMsg.content = `执行出错：${msg}`;
      }
    } finally {
      isRunning.value = false;
      streamAbort = null;
      if (activeTab.value === 'dev') {
        void refreshFiles();
      }
    }
  }

  async function stopRun(): Promise<void> {
    const s = activeSession.value;
    if (!s || !isRunning.value) return;
    streamAbort?.abort();
    try {
      await api.stopSessionRun(s.id);
    } catch {
      // ignore if already finished
    }
  }

  async function resumeAfterTakeover(): Promise<void> {
    await sendPrompt('我已在浏览器中完成人工操作，请用 qa-browser snapshot 确认当前页面状态并继续执行剩余测试与报告生成。');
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
    if (!s || isRunning.value || isReplaying.value) return;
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
    isRefreshingReport,
    errorMessage,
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
