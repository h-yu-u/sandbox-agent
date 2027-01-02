// Fakes for the main agent's tests: a scripted model, a sandbox that plays
// back harness output, and the whole agent wired around them.
import { ApprovalCenter } from '../src/agent/approvals.js';
import { EventHub } from '../src/agent/events.js';
import { FileService, type FileSandbox } from '../src/agent/files/service.js';
import { loadPersona } from '../src/agent/index.js';
import { GitConnections } from '../src/agent/git/connections.js';
import { SecretBox } from '../src/agent/git/secrets.js';
import { RepoService } from '../src/agent/git/service.js';
import { RepoWorkspace, type GitSandbox } from '../src/agent/git/workspace.js';
import { JobManager } from '../src/agent/jobs.js';
import { MemoryBook } from '../src/agent/memory.js';
import type { ModelConfig } from '../src/agent/model/config.js';
import { ModelRouter } from '../src/agent/model/router.js';
import type { ChatModel, ModelDelta, ModelRequest } from '../src/agent/model/types.js';
import { AgentRuntime, type RuntimeDeps } from '../src/agent/runtime.js';
import { ProjectBook } from '../src/agent/projects.js';
import { Scheduler } from '../src/agent/scheduler.js';
import { SpecBook } from '../src/agent/spec.js';
import { AgentStore } from '../src/agent/store.js';
import { assistantTools } from '../src/agent/tools/assistant.js';
import { builtinTools } from '../src/agent/tools/builtin.js';
import { fileTools } from '../src/agent/tools/files.js';
import { ToolRegistry, type ToolResult } from '../src/agent/tools/registry.js';
import { projectTools } from '../src/agent/tools/project.js';
import { repoTools } from '../src/agent/tools/repo.js';
import { specTools } from '../src/agent/tools/spec.js';
import type { AgentEvent, Job } from '../src/agent/types.js';

export class ScriptedModel implements ChatModel {
  calls: ModelRequest[] = [];
  constructor(
    readonly provider: string,
    readonly model: string,
    private readonly script: (req: ModelRequest, n: number) => AsyncIterable<ModelDelta>,
  ) {}
  stream(req: ModelRequest): AsyncIterable<ModelDelta> {
    this.calls.push(req);
    return this.script(req, this.calls.length);
  }
}

export function cfgOf(fast: string, fallback: string[] = [], strong?: string): ModelConfig {
  return {
    providers: [{ id: 'p', baseUrl: 'http://unused/v1', apiKey: '', headers: {}, includeUsage: true }],
    roles: {
      fast: { provider: 'p', model: fast },
      strong: strong ? { provider: 'p', model: strong } : null,
      fallback: fallback.map((model) => ({ provider: 'p', model })),
    },
    firstTokenTimeoutMs: 50,
    requestTimeoutMs: 2000,
  };
}

export async function* say(text: string): AsyncIterable<ModelDelta> {
  yield { type: 'text', text };
  yield { type: 'done', finishReason: 'stop' };
}

export class FakeSandbox {
  cmds: string[] = [];
  files: Record<string, string> = {};
  killed: string[] = [];
  lines: string[] = [];
  /** Lines per process, in start order; falls back to `lines`. */
  runs: string[][] = [];
  hold = false;
  release: (() => void) | null = null;
  async startProcess(_sb: string, cmd: string) {
    this.cmds.push(cmd);
    return { id: `p${this.cmds.length}`, pid: 1, status: 'running' };
  }
  async followProcessLogs(_sb: string, p: string, on: (ev: { type: 'stdout'; data: string }) => void, signal?: AbortSignal) {
    for (const l of this.runs[Number(p.slice(1)) - 1] ?? this.lines) {
      if (this.killed.includes(p)) return 137;
      on({ type: 'stdout', data: `${l}\n` });
      await new Promise((r) => setTimeout(r, 5));
    }
    if (this.hold) {
      await new Promise<void>((resolve, reject) => {
        this.release = resolve;
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    return 0;
  }
  /** Commands run to their end, with what came in on stdin. */
  ran: { cmd: string; stdin?: string }[] = [];
  async runCommand(_sb: string, cmd: string, opts: { stdin?: string } = {}) {
    this.ran.push({ cmd, ...opts });
    return { exitCode: 0, stdout: '' };
  }
  async killProcess(_sb: string, p: string) {
    this.killed.push(p);
  }
  async writeFile(_sb: string, p: string, bytes: Buffer) {
    this.files[p] = bytes.toString();
  }
  async deleteFile(_sb: string, p: string) {
    delete this.files[p];
  }
  async readFileBytes(_sb: string, p: string) {
    const v = this.files[p];
    return v === undefined ? null : { bytes: Buffer.from(v), contentType: 'application/json' };
  }
  async listFiles() {
    return [];
  }
}

export function claudeLine(content: unknown[]): string {
  return JSON.stringify({ type: 'assistant', session_id: 'cc-1', message: { content } });
}

export function bash(command: string) {
  return { type: 'tool_use', name: 'Bash', input: { command } };
}

export async function* toolCall(name: string, args: Record<string, unknown>): AsyncIterable<ModelDelta> {
  const json = JSON.stringify(args);
  yield { type: 'tool_call', index: 0, id: 'call_1', name, argsDelta: json.slice(0, 5) };
  yield { type: 'tool_call', index: 0, argsDelta: json.slice(5) };
  yield { type: 'done', finishReason: 'tool_calls', usage: { input: 100, output: 20 } };
}

export interface SetupOptions {
  backgroundAfterMs?: number;
  limits?: RuntimeDeps['limits'];
  context?: RuntimeDeps['context'];
  suggest?: RuntimeDeps['suggest'];
  targetUrl?: string;
  /** Where Git commands run, when a test needs them to. */
  git?: { sandbox: GitSandbox; root: string; shm: string };
  /** Where uploads go, when a test needs them read. */
  uploads?: { sandbox: FileSandbox; root: string; maxBytes?: number };
  /** Another store, e.g. one reopened from disk. */
  store?: AgentStore;
}

export function setup(script: (req: ModelRequest, n: number) => AsyncIterable<ModelDelta>, opts: SetupOptions = {}) {
  const store = opts.store ?? new AgentStore(':memory:');
  const hub = new EventHub(2000, 'e');
  const sandbox = new FakeSandbox();
  const running: (string | null)[] = [];
  const targetUrl = opts.targetUrl ?? 'https://shop.test';
  const model = new ScriptedModel('magpie', 'fast-m', script);
  const router = new ModelRouter(cfgOf('fast-m'), () => model);
  const approvals = new ApprovalCenter(store, { onChange: (approval) => hub.emit(approval.conversationId, { type: 'approval', approval }) });
  const backgroundDone: { job: Job; result: ToolResult }[] = [];
  const jobs = new JobManager(store, {
    onChange: (job) => hub.emit(job.conversationId, { type: 'job', job }),
    onBackgroundDone: (job, result) => {
      backgroundDone.push({ job, result });
      if (job.turnId) {
        runtime.trigger(job.conversationId, {
          trigger: 'job',
          label: `后台任务做完了：${job.title}`,
          prompt: `[后台任务结果] ${JSON.stringify(result.content)}`,
          waiting: result.needHuman,
          job,
        });
      }
    },
  });
  const connections = new GitConnections(store, SecretBox.fromEnv('k', '/nowhere'), {
    detect: async () => 'gitea',
    whoami: async () => ({ login: 'yu', name: 'Yu', email: 'yu@corp' }),
  });
  const described: { path: string; number: number; body: string }[] = [];
  const repos = new RepoService({
    store,
    connections,
    workspace: new RepoWorkspace(opts.git?.sandbox ?? sandbox, opts.git),
    sandboxOf: async () => 'sb',
    busy: (conv) => jobs.active(conv.id).length > 0,
    onChange: (list, conversationId) => hub.emit(conversationId, { type: 'repos', repos: list }),
    request: async (_h, input) => ({ url: `https://git.corp/${input.path}/pulls/3`, number: 3, created: true }),
    describe: async (_h, input) => {
      described.push(input);
      return true;
    },
  });
  const files = new FileService({ store, sandbox, sandboxOf: async () => 'sb', ...opts.uploads });
  const urls: Record<string, string> = {};
  const projects = new ProjectBook({
    store,
    openAll: (conv, list) => repos.openAll(conv, list),
    setTargetUrl: (conv, to) => void (urls[conv.id] = to),
    onChange: (project, conversationId) => hub.emit(conversationId, { type: 'project', project }),
  });
  const specs = new SpecBook(store, (spec, conversationId) => hub.emit(conversationId, { type: 'spec', spec }));
  const memory = new MemoryBook(store);
  const scheduler = new Scheduler(store, async () => ({ status: 'done', summary: '' }), { timezone: 'Asia/Taipei' });
  const tools = new ToolRegistry().register(
    ...builtinTools({
      store,
      sandbox,
      jobs,
      sandboxes: { resolve: async () => ({ sandboxId: 'sb', targetUrl, setRunning: (p) => running.push(p) }) },
      backgroundAfterMs: opts.backgroundAfterMs,
      repos,
      files,
      specs,
      projects,
    }),
    ...fileTools({ files }),
    ...specTools({ specs }),
    ...repoTools({ repos, connections }),
    ...projectTools({ projects, repos, targetUrl: (conv) => urls[conv.id] ?? targetUrl }),
    ...assistantTools({ store, memory, scheduler, targetUrl: () => targetUrl }),
  );
  const runtime: AgentRuntime = new AgentRuntime({
    store,
    hub,
    models: router,
    tools,
    approvals,
    persona: loadPersona(),
    limits: opts.limits,
    context: opts.context,
    suggest: opts.suggest,
    statusOptions: { minHeadlineMs: 0, toolDelayMs: 0 },
  });
  if (!store.getConversation('qa_1')) store.createConversation({ id: 'qa_1', kind: 'side', title: 't', qaSessionId: 'qa_1' });
  const events: AgentEvent[] = [];
  hub.subscribe('qa_1', null, (e) => events.push(e));
  return { store, hub, sandbox, running, model, router, runtime, events, jobs, approvals, memory, scheduler, tools, repos, described, connections, files, specs, projects, urls, backgroundDone };
}

/** Waits for something to become true, for a few seconds at most. */
export async function until(check: () => unknown, what = 'condition'): Promise<void> {
  for (let i = 0; i < 800; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export function ofType<T extends AgentEvent['type']>(events: AgentEvent[], type: T): Extract<AgentEvent, { type: T }>[] {
  return events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
}
