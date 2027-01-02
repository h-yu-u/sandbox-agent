// Wires the main agent into the BFF: storage, the model router, the tools,
// and the sandbox each conversation works in. A conversation with the id of a
// session drives that session's sandbox and live browser.
// The module only reaches outside src/agent for the sandbox client, the
// harness parsers and the session store, so it can move to its own
// service later.
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { SandboxClient } from '../services/sandboxClient.js';
import type { SessionStore } from '../services/sessionStore.js';
import type { QaSession } from '../types.js';
import { ApprovalCenter } from './approvals.js';
import { EventHub } from './events.js';
import { FileService } from './files/service.js';
import { GitConnections } from './git/connections.js';
import { RepoService } from './git/service.js';
import { SecretBox } from './git/secrets.js';
import { RepoWorkspace } from './git/workspace.js';
import { createAgentRoutes, type AgentRouteHandler } from './http.js';
import { JobManager } from './jobs.js';
import { MemoryBook } from './memory.js';
import { loadModelConfig } from './model/config.js';
import { ModelRouter } from './model/router.js';
import { AgentRuntime, formatDuration } from './runtime.js';
import { ProjectBook } from './projects.js';
import { Scheduler, type RunOutcome } from './scheduler.js';
import { SpecBook, specLines } from './spec.js';
import { AgentStore } from './store.js';
import type { SandboxBinding, SandboxOps } from './subagent.js';
import { assistantTools, formatWhen } from './tools/assistant.js';
import { builtinTools, type SandboxResolver } from './tools/builtin.js';
import { fileTools } from './tools/files.js';
import { ToolRegistry, type ToolResult } from './tools/registry.js';
import { projectTools } from './tools/project.js';
import { repoTools } from './tools/repo.js';
import { specTools } from './tools/spec.js';
import { replayWork } from './tools/work.js';
import type { Conversation, Job, Schedule, Spec, Suggestion } from './types.js';

export interface AgentService {
  routes: AgentRouteHandler;
  runtime: AgentRuntime;
  store: AgentStore;
  router: ModelRouter;
  scheduler: Scheduler;
  /** Starts the scheduler and tells conversations about work lost in a restart. */
  start(): void;
  /** The QA session was deleted: stop its work and drop its conversation. */
  onSessionDeleted(sessionId: string): void;
  /** The QA session's stop button: stop its running turn and background work too. */
  onSessionStop(sessionId: string): void;
  close(): void;
}

export function loadPersona(): string {
  return fs.readFileSync(new URL('./persona.md', import.meta.url), 'utf-8');
}

/** Tested this many times by hand, a page is worth a scheduled replay. */
const TESTS_BEFORE_SCHEDULE = 3;

function envMs(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Offers a scheduled replay on every third finished test of the same page, unless one exists. */
export function suggestSchedule(store: AgentStore, conv: Conversation, jobs: Job[]): Suggestion | null {
  const tested = jobs.find((j) => j.kind === 'qa' && j.state === 'done' && j.target);
  if (!tested || store.listSchedules(conv.id).some((s) => s.kind === 'replay')) return null;
  const times = store.countTests(conv.id, tested.target);
  if (times < TESTS_BEFORE_SCHEDULE || times % TESTS_BEFORE_SCHEDULE !== 0) return null;
  return {
    label: `测过 ${times} 次了，做成每天自动回归`,
    prompt: '把这个页面做成每天早上 9 点的定时回归。还没有录好的用例就先录一个核心流程，回放稳定以后再建定时任务。',
  };
}

/** A plan that waits for a yes gets a button for it, when nothing in it is open. */
export function suggestAgreement(spec: Spec | null): Suggestion | null {
  if (spec?.state !== 'draft' || spec.questions.some((q) => !q.answer)) return null;
  return { label: '就按这个做', prompt: '就按这个方案做。' };
}

export function createAgentService(opts: {
  cfg: AppConfig;
  sandbox: SandboxOps & Pick<SandboxClient, 'createSandbox' | 'waitSandboxReady' | 'writeFile'>;
  sessions: SessionStore;
  env?: NodeJS.ProcessEnv;
  dbFile?: string;
}): AgentService {
  const { cfg, sandbox, sessions } = opts;
  const env = opts.env ?? process.env;
  const store = new AgentStore(opts.dbFile ?? path.join(cfg.dataDir, 'agent.db'));
  const hub = new EventHub();
  const router = new ModelRouter(loadModelConfig(env));
  const inboxChanged = (): void => hub.broadcast({ type: 'inbox' });

  const sessionOf = (conv: Conversation): QaSession | undefined => (conv.qaSessionId ? sessions.get(conv.qaSessionId) : undefined);
  const targetUrl = (conv: Conversation): string => sessionOf(conv)?.targetUrl ?? '';

  const approvals = new ApprovalCenter(store, {
    timeoutMs: envMs(env.AGENT_APPROVAL_TIMEOUT_MS, 30 * 60_000),
    onChange(approval) {
      hub.emit(approval.conversationId, { type: 'approval', approval });
      inboxChanged();
    },
  });

  const jobs = new JobManager(store, {
    onChange(job) {
      hub.emit(job.conversationId, { type: 'job', job });
    },
    onBackgroundDone(job, result) {
      // A scheduled replay reports through its schedule.
      if (job.turnId) reportJob(job, result);
    },
  });

  function reportJob(job: Job, result: ToolResult): void {
    const took = formatDuration(Date.parse(job.updatedAt) - Date.parse(job.createdAt));
    runtime.trigger(job.conversationId, {
      trigger: 'job',
      label: `后台任务${result.ok ? '做完了' : '没做成'}：${job.title}`,
      prompt:
        `[后台任务结果] 你之前放到后台的“${job.title}”结束了，用时 ${took}。下面是它的结果，是你转述的唯一依据。` +
        `用你自己的话告诉用户，先说结论。\n${JSON.stringify(result.content ?? null).slice(0, 16_000)}`,
      waiting: result.needHuman,
      job,
    });
  }

  const resolver: SandboxResolver = {
    async resolve(conv: Conversation): Promise<SandboxBinding> {
      if (conv.qaSessionId) {
        const session = sessions.get(conv.qaSessionId);
        if (!session) throw new Error('这个会话的沙箱已经不在了');
        return {
          sandboxId: session.sandboxId,
          targetUrl: session.targetUrl,
          setRunning(processId) {
            session.runningProcessId = processId;
            // Saves unless the session was deleted meanwhile.
            if (sessions.get(session.id) === session) sessions.set(session);
          },
          busyElsewhere: () =>
            repos.isMoving(conv.id) || (!!session.runningProcessId && !jobs.ownsProcess(session.sandboxId, session.runningProcessId)),
        };
      }
      let sandboxId = store.getConversation(conv.id)?.sandboxId ?? conv.sandboxId;
      if (!sandboxId) {
        const sb = await sandbox.createSandbox(cfg.harnessImage);
        await sandbox.waitSandboxReady(sb.id);
        sandboxId = sb.id;
        store.updateConversation(conv.id, { sandboxId });
      }
      return { sandboxId, targetUrl: '', setRunning() {}, busyElsewhere: () => repos.isMoving(conv.id) };
    },
  };

  const connections = new GitConnections(store, SecretBox.fromEnv(env.AGENT_SECRET_KEY, path.join(cfg.dataDir, 'secret.key')));
  const repos = new RepoService({
    store,
    connections,
    workspace: new RepoWorkspace(sandbox),
    sandboxOf: async (conv) => (await resolver.resolve(conv)).sandboxId,
    busy: (conv) => jobs.active(conv.id).length > 0 || !!sessionOf(conv)?.runningProcessId,
    onChange: (list, conversationId) => hub.emit(conversationId, { type: 'repos', repos: list }),
  });

  const files = new FileService({
    store,
    sandbox,
    sandboxOf: async (conv) => (await resolver.resolve(conv)).sandboxId,
    maxBytes: envMs(env.AGENT_UPLOAD_MAX_MB, 50) * 1024 * 1024,
  });

  const projects = new ProjectBook({
    store,
    openAll: (conv, list) => repos.openAll(conv, list),
    setTargetUrl(conv, url) {
      const session = sessionOf(conv);
      if (!session || session.targetUrl === url) return;
      session.targetUrl = url;
      sessions.set(session);
    },
    onChange: (project, conversationId) => hub.emit(conversationId, { type: 'project', project }),
  });

  const specs = new SpecBook(store, (spec, conversationId) => hub.emit(conversationId, { type: 'spec', spec }));
  const memory = new MemoryBook(store, inboxChanged);

  async function runSchedule(s: Schedule): Promise<RunOutcome> {
    const conv = store.getConversation(s.conversationId);
    if (!conv) throw new Error('会话已经删除');
    if (s.kind === 'task') {
      runtime.trigger(conv.id, {
        trigger: 'schedule',
        label: `定时任务：${s.title}`,
        prompt: `[定时任务] 用户之前定的“${s.title}”到点了，现在做：${s.task}`,
      });
      return { status: 'done', summary: '已经开始，结果在聊天里' };
    }
    const binding = await resolver.resolve(conv);
    const handle = jobs.start({
      conversation: conv,
      turnId: '',
      sandboxId: binding.sandboxId,
      kind: 'replay',
      title: s.title,
      harness: 'replay',
      run: (ctx, hooks) => replayWork({ sandbox, binding, cases: s.cases, repeat: s.repeat }, ctx, hooks),
    });
    const result = await handle.done;
    const summary = result.summary ?? '';
    if (result.ok) return { status: 'passed', summary };
    // Stopped by the user: nothing to report.
    if (handle.job.state === 'stopped') return { status: 'failed', summary };
    // Passing runs stay quiet; a failure is worth interrupting for.
    const ran = typeof (result.content as { failed?: unknown } | null)?.failed === 'number';
    runtime.trigger(conv.id, {
      trigger: 'schedule',
      label: `${ran ? '定时回归没通过' : '定时回归没跑成'}：${s.title}`,
      prompt:
        (ran
          ? `[定时回归失败] “${s.title}”刚跑完，没有全部通过。告诉用户哪条挂了、挂在哪一步，问要不要去看看。`
          : `[定时回归没跑成] “${s.title}”到点了，但没有跑起来。告诉用户原因，不要说成用例没通过。`) +
        '下面是结果，是你转述的唯一依据。\n' +
        JSON.stringify(result.content ?? null).slice(0, 16_000),
    });
    return { status: 'failed', summary };
  }

  const scheduler = new Scheduler(store, runSchedule, { timezone: env.AGENT_TIMEZONE, onChange: inboxChanged });

  const tools = new ToolRegistry().register(
    ...builtinTools({ store, sandbox, sandboxes: resolver, jobs, repos, files, specs, projects, backgroundAfterMs: envMs(env.AGENT_BACKGROUND_AFTER_MS, 5 * 60_000) }),
    ...fileTools({ files }),
    ...specTools({ specs }),
    ...repoTools({ repos, connections }),
    ...projectTools({ projects, repos, targetUrl }),
    ...assistantTools({ store, memory, scheduler, targetUrl }),
  );

  const runtime: AgentRuntime = new AgentRuntime({
    store,
    hub,
    models: router,
    tools,
    approvals,
    persona: loadPersona(),
    limits: { turnTokens: envMs(env.AGENT_TURN_TOKEN_BUDGET, 400_000) || Number.POSITIVE_INFINITY },
    context(conv) {
      const now = new Date().toLocaleString('zh-CN', { hour12: false, timeZone: scheduler.timezone, weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      const lines = [`- 现在时间：${now}（${scheduler.timezone}）`];
      const session = sessionOf(conv);
      if (session) {
        lines.push(session.targetUrl ? `- 目标网址：${session.targetUrl}` : '- 没有填目标网址。只有要测网页、又不知道测哪个地址时才问。');
        lines.push('- 沙箱已就绪，右侧是它的实时浏览器，用户可以随时接管。');
      } else {
        lines.push('- 需要动手时会自动准备一个沙箱。');
      }
      const project = projects.of(conv.id);
      if (project) lines.push(`- 项目：${project.name}${project.notes ? `。用户写的说明：${project.notes.replace(/\s*\n\s*/g, '；').slice(0, 1200)}` : ''}`);
      const code = repos.list(conv.id);
      for (const repo of code) {
        if (repo.state === 'ready') {
          const handed = repo.request
            ? `，改动在 ${repo.request.kind} #${repo.request.number}（${repo.request.url}）`
            : repo.pushed
              ? `，改动推到了 ${repo.pushed} 分支`
              : '';
          lines.push(`- 代码仓库：${repo.path}（${repo.host}），在沙箱的 ${repo.dir}，基于 ${repo.baseBranch} 分支${handed}`);
        } else if (repo.state === 'cloning') lines.push(`- 正在拉代码仓库 ${repo.path}，还没拉完。`);
        else lines.push(`- 代码仓库 ${repo.path} 没拉下来：${repo.error}。用到它时再用 repo_open 试一次（${repo.url}）。`);
      }
      if (!code.length) lines.push('- 没有代码仓库。用户给了仓库地址，或者要改某个仓库的代码时，用 repo_open 拉。');
      const saved = project ? [] : projects.list().slice(0, 20);
      if (saved.length) lines.push(`- 存过的项目（用 project_open 打开）：${saved.map((p) => p.name).join('、')}`);
      const sent = files.list(conv.id).filter((f) => f.messageId);
      if (sent.length) lines.push(`- 用户传过的文件（用 file_read 读）：${sent.slice(-20).map((f) => f.name).join('、')}`);
      const spec = specs.get(conv.id);
      if (spec) lines.push(...specLines(spec));
      const hosts = connections.list().map((c) => (c.account ? `${c.host}（${c.account}）` : c.host));
      if (hosts.length) lines.push(`- 已经存了访问令牌的 Git 服务：${hosts.join('、')}`);
      for (const j of jobs.active(conv.id)) {
        const ran = formatDuration(Date.now() - Date.parse(j.createdAt));
        lines.push(`- 后台任务 ${j.id}：${j.title}，${j.state === 'queued' ? '在排队' : `已经跑了 ${ran}，现在：${j.headline}`}`);
      }
      for (const s of store.listSchedules(conv.id)) {
        const last = s.lastStatus ? `，上次${s.lastStatus === 'passed' ? '通过' : s.lastStatus === 'failed' ? '没通过' : '跑过'}` : '';
        lines.push(`- 定时任务 ${s.id}：${s.title}（${s.cron}），${s.enabled ? `下次 ${formatWhen(s.nextRunAt, s.timezone)}` : '已暂停'}${last}`);
      }
      const remembered = memory.promptLines(session?.targetUrl ?? '');
      if (remembered.length) lines.push('', '## 你记得的事', '', ...remembered);
      return lines.join('\n');
    },
    defaultPrefs(conv) {
      const session = sessionOf(conv);
      return session ? { harness: session.harness, model: session.model || undefined } : {};
    },
    suggest: (conv, done) => suggestAgreement(specs.get(conv.id)) ?? suggestSchedule(store, conv, done),
  });

  const routes = createAgentRoutes({
    runtime,
    store,
    hub,
    models: router,
    jobs,
    approvals,
    memory,
    scheduler,
    repos,
    connections,
    files,
    specs,
    projects,
    qaSession: (id) => sessions.get(id),
    onMessage(conv, prefs) {
      const session = sessionOf(conv);
      if (!session) return;
      const next = {
        targetUrl: prefs.targetUrl ?? session.targetUrl,
        harness: prefs.harness === 'claude' || prefs.harness === 'codex' || prefs.harness === 'opencode' ? prefs.harness : session.harness,
        model: prefs.model ?? session.model,
      };
      if (next.targetUrl === session.targetUrl && next.harness === session.harness && next.model === session.model) return;
      Object.assign(session, next);
      sessions.set(session);
    },
  });

  const stopWork = (conversationId: string): void => {
    const live = runtime.runningTurn(conversationId);
    if (live) runtime.stop(live.turnId);
    jobs.stopAll(conversationId);
  };

  return {
    routes,
    runtime,
    store,
    router,
    scheduler,
    start() {
      for (const job of store.lostJobs) {
        // Its process may still be driving the browser with nobody listening.
        if (job.processId) void sandbox.killProcess(job.sandboxId, job.processId).catch(() => undefined);
        if (store.getConversation(job.conversationId) && job.turnId) {
          runtime.notice(job.conversationId, `服务重启了一下，“${job.title}”没跑完就断了。要重新跑的话说一声。`);
        }
      }
      scheduler.start();
    },
    onSessionDeleted(sessionId) {
      stopWork(sessionId);
      runtime.forget(sessionId);
      approvals.cancelAll(sessionId);
      if (store.getConversation(sessionId)) store.deleteConversation(sessionId);
      inboxChanged();
    },
    onSessionStop: stopWork,
    close() {
      scheduler.stop();
      store.close();
    },
  };
}
