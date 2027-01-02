import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import * as agentApi from '../services/agentApi';
import * as api from '../services/qaApi';
import type { Project, RepoChanges } from '../types/agent';
import type { HarnessKind, HealthResponse, QaSession, ReplayOverview, WorkspaceFileEntry } from '../types/qa';
import { useAgentChat } from './useAgentChat';
import { useInbox } from './useInbox';
import { useUploads } from './useUploads';

export type RightTab = 'browser' | 'spec' | 'changes' | 'report' | 'replay' | 'dev';

/** What the server calls a session nobody named; the first message names it. */
const UNNAMED = '新会话';
const CHANGES_POLL_MS = 6000;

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
  const changes = ref<RepoChanges[] | null>(null);
  const isLoadingChanges = ref(false);
  const changesError = ref<string | null>(null);
  const repoPanelOpen = ref(false);
  const isLoadingReplay = ref(false);
  const isReplaying = ref(false);

  const isLoadingInit = ref(true);
  const isCreatingSession = ref(false);
  const isRefreshingReport = ref(false);
  const errorMessage = ref<string | null>(null);

  const inbox = useInbox();

  // The chat goes to the main agent: one conversation per session (same id).
  const agent = useAgentChat({
    onInbox: () => void inbox.refresh(),
    onProject: (project) => {
      // Set on the server already. Here too, or the next message would put the old one back.
      if (project.targetUrl) targetUrlInput.value = project.targetUrl;
      void refreshProjects();
    },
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

  const uploads = useUploads(async () => (activeSession.value ?? (await createNewSession()))?.id ?? null);

  // A new plan comes to the front: the work waits for it. Without one its tab is gone.
  watch(
    () => [agent.conversationId.value, agent.spec.value?.state === 'draft' ? agent.spec.value.version : null, !!agent.spec.value] as const,
    ([id, version, there], [idBefore, versionBefore]) => {
      if (!there && activeTab.value === 'spec') activeTab.value = 'browser';
      else if (version && (id !== idBefore || version !== versionBefore) && !activeNeedHuman.value) activeTab.value = 'spec';
    },
  );

  const isAgreeing = ref(false);
  async function agreeSpec(answers: Record<string, string>): Promise<void> {
    const id = agent.conversationId.value;
    if (!id || isAgreeing.value) return;
    isAgreeing.value = true;
    try {
      const res = await agentApi.agreeSpec(id, answers);
      if (agent.conversationId.value !== id) return;
      agent.spec.value = res.spec;
      await sendPrompt(res.message);
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '没有记下来，再试一次';
    } finally {
      isAgreeing.value = false;
    }
  }

  async function dropSpec(): Promise<void> {
    const id = agent.conversationId.value;
    if (!id) return;
    try {
      await agentApi.dropSpec(id);
      if (agent.conversationId.value === id) agent.spec.value = null;
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '没删掉，再试一次';
    }
  }

  const countFiles = (list: RepoChanges[] | null): number => (list ?? []).reduce((n, c) => n + (c.changes?.files.length ?? 0), 0);

  let changesSeq = 0;
  /** Reads what changed in the code. Quiet: a poll, which shows no spinner and no error. */
  async function refreshChanges(quiet = false): Promise<void> {
    const id = agent.conversationId.value;
    if (!id || !agent.repos.value.some((r) => r.state === 'ready')) {
      changes.value = null;
      return;
    }
    const seq = ++changesSeq;
    if (!quiet) isLoadingChanges.value = true;
    try {
      const next = await agentApi.fetchChanges(id);
      if (seq !== changesSeq || id !== agent.conversationId.value) return;
      const first = countFiles(next) > 0 && !!changes.value && !countFiles(changes.value);
      changes.value = next;
      changesError.value = null;
      // The first change of a conversation brings its view to the front.
      if (first && activeTab.value === 'browser' && !activeNeedHuman.value) activeTab.value = 'changes';
    } catch (err) {
      if (seq === changesSeq && !quiet) changesError.value = err instanceof Error ? err.message : '读取改动失败';
    } finally {
      if (seq === changesSeq) isLoadingChanges.value = false;
    }
  }

  // The server says so whenever a repository was fetched, worked on or pushed.
  watch(
    () => [agent.conversationId.value, ...agent.repos.value.filter((r) => r.state === 'ready').map((r) => `${r.id}@${r.updatedAt}`)].join(' '),
    (_now, before) => {
      if (before?.split(' ')[0] !== String(agent.conversationId.value ?? '')) changes.value = null;
      void refreshChanges(!!changes.value);
    },
  );
  const changesPoll = setInterval(() => {
    if (activeTab.value === 'changes' && isSandboxBusy.value && !document.hidden) void refreshChanges(true);
  }, CHANGES_POLL_MS);
  onBeforeUnmount(() => clearInterval(changesPoll));

  async function openRepo(input: agentApi.OpenRepoInput): Promise<string> {
    const session = activeSession.value ?? (await createNewSession());
    if (!session) throw new Error(errorMessage.value ?? '创建沙箱失败');
    const res = await agentApi.openRepo(session.id, input);
    if (agent.conversationId.value === session.id) {
      const known = agent.repos.value.some((r) => r.id === res.repo.id);
      agent.repos.value = known ? agent.repos.value.map((r) => (r.id === res.repo.id ? res.repo : r)) : [...agent.repos.value, res.repo];
    }
    return res.note;
  }

  const projects = ref<Project[]>([]);
  async function refreshProjects(): Promise<void> {
    projects.value = await agentApi.fetchProjects().catch(() => projects.value);
  }

  /** Sets the open conversation up from a project, or a new one when there is none. */
  async function applyProject(id: string): Promise<void> {
    errorMessage.value = null;
    const session = activeSession.value ?? (await createNewSession());
    if (!session) return;
    try {
      const project = await agentApi.applyProject(session.id, id);
      if (agent.conversationId.value !== session.id) return;
      agent.project.value = project;
      if (project.targetUrl) {
        session.targetUrl = project.targetUrl;
        targetUrlInput.value = project.targetUrl;
      }
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '项目没打开，再试一次';
      void refreshProjects();
    }
  }

  async function saveProject(input: { name: string; notes: string }): Promise<void> {
    const id = agent.conversationId.value ?? undefined;
    const saved = await agentApi.saveProject({
      ...input,
      targetUrl: targetUrlInput.value.trim(),
      repos: agent.repos.value.filter((r) => r.state === 'ready').map((r) => ({ url: r.url, branch: r.baseBranch })),
      conversationId: id,
    });
    if ((agent.conversationId.value ?? undefined) === id) agent.project.value = saved;
    await refreshProjects();
  }

  async function removeProject(id: string): Promise<void> {
    try {
      await agentApi.deleteProject(id);
      projects.value = projects.value.filter((p) => p.id !== id);
      if (agent.project.value?.id === id) agent.project.value = null;
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '没删掉，再试一次';
    }
  }

  async function removeRepo(repoId: string): Promise<void> {
    const id = agent.conversationId.value;
    if (!id) return;
    try {
      await agentApi.removeRepo(id, repoId);
      if (agent.conversationId.value === id) agent.repos.value = agent.repos.value.filter((r) => r.id !== repoId);
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '移除失败';
    }
  }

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
      void refreshProjects();
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '连不上服务';
    } finally {
      isLoadingInit.value = false;
    }
  }

  async function selectSession(sessionId: string): Promise<void> {
    // Turns and background work go on without the page; a replay from the UI does not.
    if (isReplaying.value || sessionId === activeSessionId.value) return;
    if (!sessions.value.some((s) => s.id === sessionId)) return;
    errorMessage.value = null;
    uploads.show(activeSessionId.value, sessionId);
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

  async function createNewSession(title?: string): Promise<QaSession | null> {
    if (isCreatingSession.value) return null;
    isCreatingSession.value = true;
    errorMessage.value = null;
    try {
      const created = await api.createSession({
        title,
        targetUrl: targetUrlInput.value.trim(),
        harness: selectedHarness.value,
        model: selectedModel.value,
      });
      upsertSession(created);
      // Files added before there was a session came here with it.
      if (activeSessionId.value) uploads.show(activeSessionId.value, created.id);
      activeSessionId.value = created.id;
      syncControlsFromSession(created);
      activeTab.value = 'browser';
      await agent.open(created.id);
      return created;
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : '创建沙箱失败';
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
        uploads.show(sessionId, sessions.value[0]?.id ?? null);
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

  /** `withFiles`: typed in the input box, so what waits there goes along. */
  async function sendPrompt(promptText: string, withFiles = false): Promise<void> {
    const trimmed = promptText.trim();
    const attached = withFiles ? uploads.take() : { files: [], back: () => undefined };
    if (!trimmed && !attached.files.length) return;
    errorMessage.value = null;

    const title = (trimmed.split('\n')[0] || attached.files[0].name).slice(0, 24);
    let session = activeSession.value;
    if (!session) {
      session = await createNewSession(title);
      if (!session) return attached.back();
    } else if (session.title === UNNAMED) {
      session.title = title;
      void api.updateSession(session.id, { title }).catch(() => undefined);
    }
    if (agent.conversationId.value !== session.id) await agent.open(session.id);
    session.targetUrl = targetUrlInput.value.trim();
    session.harness = selectedHarness.value;
    session.model = selectedModel.value;
    const sent = await agent.send(trimmed, {
      harness: selectedHarness.value,
      model: selectedModel.value,
      targetUrl: targetUrlInput.value.trim(),
    }, attached.files);
    // The input cleared itself on send: give everything back when it did not get through.
    draft.value = sent ? '' : trimmed;
    if (!sent) attached.back();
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
    } else if (tab === 'changes') {
      await refreshChanges();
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
    repos: agent.repos,
    spec: agent.spec,
    isAgreeing,
    agreeSpec,
    dropSpec,
    repoPanelOpen,
    openRepo,
    removeRepo,
    projects,
    project: agent.project,
    applyProject,
    saveProject,
    removeProject,
    uploads,
    changes,
    isLoadingChanges,
    changesError,
    refreshChanges,
    replay,
    replayOutput,
    isLoadingReplay,
    isReplaying,
    refreshReplay,
    startReplay,
    stopReplay,
  };
}
