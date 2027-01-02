// The code repository of a conversation: getting it into the sandbox, what
// changed in it, and handing the change over as a pull request.
import { truncate } from '../../core/harness.js';
import type { AgentStore } from '../store.js';
import type { Conversation } from '../types.js';
import { DEFAULT_USERNAME, type GitConnections } from './connections.js';
import { openRequest, requestName, type GitProvider } from './providers.js';
import { isBranchName, parseRepoUrl, workBranch, type RepoRef } from './url.js';
import { GitError, type Changes, type GitAuth, type RepoWorkspace } from './workspace.js';

export interface Repo {
  conversationId: string;
  sandboxId: string;
  url: string;
  scheme: 'https' | 'http';
  host: string;
  path: string;
  name: string;
  provider: GitProvider;
  dir: string;
  /** The branch the change goes into, and the commit it started from. */
  baseBranch: string;
  baseCommit: string;
  state: 'cloning' | 'ready' | 'error';
  error: string;
  /** How far the download is, in percent. */
  progress: number;
  /** The branch the change was pushed to, once it was. */
  pushed: string;
  /** The pull request for it. */
  request: { url: string; number: number; kind: 'PR' | 'MR' } | null;
  updatedAt: string;
}

export interface OpenRepo {
  url: string;
  branch?: string;
  /** A new token for the host. Saved once it has worked. */
  token?: string;
  username?: string;
  signal?: AbortSignal;
  onProgress?(percent: number): void;
}

export type OpenResult = { ok: true; repo: Repo; note: string } | { ok: false; error: string; /** The host wants a token, or another one. */ needToken?: string };

export interface Delivery {
  repo: Repo;
  branch: string;
  commit: string;
  title: string;
  body: string;
  changes: Changes;
}

export interface Delivered {
  repo: Repo;
  error?: string;
  /** The host wants a token, or another one. */
  needToken?: string;
  /** Where to open the pull request by hand. */
  link?: string;
}

export interface RepoServiceDeps {
  store: AgentStore;
  connections: GitConnections;
  workspace: RepoWorkspace;
  /** The sandbox of a conversation, made when there is none. */
  sandboxOf(conv: Conversation): Promise<string>;
  /** Something is at work in the conversation's sandbox. */
  busy(conv: Conversation): boolean;
  onChange?(repo: Repo | null, conversationId: string): void;
  request?: typeof openRequest;
}

const BUSY = '沙箱里还有活在跑，等它做完再来';

export class RepoService {
  private readonly moving = new Set<string>();

  constructor(private readonly deps: RepoServiceDeps) {
    for (const r of deps.store.listRepos<Repo>()) {
      if (r.state === 'cloning') deps.store.saveRepo(r.conversationId, { ...r, state: 'error', error: '服务重启了，没拉完' });
    }
  }

  get(conversationId: string): Repo | null {
    return this.deps.store.getRepo<Repo>(conversationId);
  }

  private save(repo: Repo): Repo {
    const next = { ...repo, updatedAt: new Date().toISOString() };
    // Not when the conversation was deleted meanwhile.
    if (this.deps.store.getConversation(repo.conversationId)) {
      this.deps.store.saveRepo(repo.conversationId, next);
      this.deps.onChange?.(next, repo.conversationId);
    }
    return next;
  }

  /** Forgets the repository. Its folder stays in the sandbox. */
  detach(conversationId: string): void {
    this.deps.store.deleteRepo(conversationId);
    this.deps.onChange?.(null, conversationId);
  }

  private ref(repo: Repo): RepoRef {
    return { scheme: repo.scheme, host: repo.host, path: repo.path, name: repo.name, url: repo.url };
  }

  private auth(at: Pick<RepoRef, 'host' | 'scheme'>): GitAuth | null {
    const access = this.deps.connections.access(at.host, at.scheme);
    return access ? { username: access.connection.username, token: access.token } : null;
  }

  /** A clone, update or push is under way, and with it the token. Nothing else may start in the sandbox then. */
  isMoving(conversationId: string): boolean {
    return this.moving.has(conversationId);
  }

  /** The sub-agent worked on it: tells the UI to look again. */
  touch(conversationId: string): void {
    const repo = this.get(conversationId);
    if (repo?.state === 'ready') this.save(repo);
  }

  /** Clones the repository, or updates it when this conversation has it already. */
  async open(conv: Conversation, input: OpenRepo): Promise<OpenResult> {
    const ref = parseRepoUrl(input.url);
    if ('error' in ref) return { ok: false, error: ref.error };
    const branch = input.branch?.trim() || ref.branch;
    if (branch && !isBranchName(branch)) return { ok: false, error: `“${branch}”不是合法的分支名` };
    if (this.moving.has(conv.id)) return { ok: false, error: '代码还在拉或者在推，稍等一下' };
    // The token is in the sandbox for a moment: nothing else may run there then.
    if (this.deps.busy(conv)) return { ok: false, error: BUSY };
    this.moving.add(conv.id);
    try {
      return await this.openNow(conv, ref, branch, {
        ...input,
        token: input.token?.trim() || ref.credential?.token,
        username: input.username?.trim() || ref.credential?.username,
      });
    } finally {
      this.moving.delete(conv.id);
    }
  }

  private async openNow(conv: Conversation, ref: RepoRef, branch: string | undefined, input: OpenRepo): Promise<OpenResult> {
    const { connections, workspace } = this.deps;
    const given = input.token ? { username: input.username || connections.find(ref.host)?.username || DEFAULT_USERNAME, token: input.token } : null;
    const auth = given ?? this.auth(ref);
    const sandboxId = await this.deps.sandboxOf(conv);
    const before = this.get(conv.id);
    const same = before?.state === 'ready' && before.url === ref.url && before.sandboxId === sandboxId && (!branch || branch === before.baseBranch);

    const failed = (err: unknown): { ok: false; error: string; needToken?: string } => {
      if (!(err instanceof GitError)) return { ok: false, error: err instanceof Error ? truncate(err.message, 300) : String(err) };
      switch (err.kind) {
        case 'auth':
          return {
            ok: false,
            needToken: ref.host,
            error: auth ? `${ref.host} 没有接受这个令牌，可能过期了，或者没有 ${ref.path} 的权限` : `拉 ${ref.path} 需要 ${ref.host} 的访问令牌`,
          };
        case 'missing':
          return { ok: false, needToken: ref.host, error: `在 ${ref.host} 上找不到 ${ref.path}，地址不对，或者这个令牌看不到它` };
        case 'branch':
          return { ok: false, error: `${ref.path} 里没有“${branch ?? ''}”这个分支` };
        case 'network':
          return { ok: false, error: `沙箱连不上 ${ref.host}：${truncate(err.message, 200)}` };
        default:
          return { ok: false, error: truncate(err.message, 400) };
      }
    };
    const keepToken = async (): Promise<void> => {
      if (given) await connections.save({ host: ref.host, scheme: ref.scheme, token: given.token, username: given.username });
    };

    if (same && before && (await workspace.exists(sandboxId, before.dir))) {
      try {
        const { behind, moved } = await workspace.sync(sandboxId, ref, before.dir, before.baseBranch, { auth, signal: input.signal });
        await keepToken();
        const head = moved ? await workspace.head(sandboxId, before.dir) : null;
        const repo = this.save({ ...before, ...(head ? { baseCommit: head.commit } : {}) });
        const note = !behind
          ? '已经是最新的'
          : moved
            ? `更新了 ${behind} 个提交`
            : `origin/${before.baseBranch} 上有 ${behind} 个新提交，本地有改动，没有自动合并`;
        return { ok: true, repo, note };
      } catch (err) {
        return failed(err);
      }
    }

    const draft: Repo = {
      conversationId: conv.id,
      sandboxId,
      url: ref.url,
      scheme: ref.scheme,
      host: ref.host,
      path: ref.path,
      name: ref.name,
      provider: connections.find(ref.host)?.provider ?? 'other',
      dir: workspace.dir(ref),
      baseBranch: branch ?? '',
      baseCommit: '',
      state: 'cloning',
      error: '',
      progress: 0,
      pushed: '',
      request: null,
      updatedAt: '',
    };
    this.save(draft);
    try {
      if (await workspace.exists(sandboxId, draft.dir)) {
        return await this.fail(before, draft, { ok: false, error: `沙箱里已经有 ${draft.dir}，新开一个会话再拉` });
      }
      let last = 0;
      const got = await workspace.clone(sandboxId, ref, {
        branch,
        auth,
        signal: input.signal,
        onProgress: (percent) => {
          if (percent < last + 5 && percent !== 100) return;
          last = percent;
          this.deps.onChange?.({ ...draft, progress: percent }, conv.id);
          input.onProgress?.(percent);
        },
      });
      await keepToken();
      const who = connections.find(ref.host);
      await workspace.setAuthor(sandboxId, got.dir, { name: who?.authorName || 'Sandbox Agent', email: who?.authorEmail || 'agent@sandbox.local' });
      const repo = this.save({
        ...draft,
        provider: who?.provider ?? draft.provider,
        baseBranch: got.branch || draft.baseBranch,
        baseCommit: got.commit,
        state: 'ready',
        progress: 100,
      });
      return { ok: true, repo, note: '拉好了' };
    } catch (err) {
      return await this.fail(before, draft, failed(err));
    }
  }

  /** A repository that could not be fetched does not replace one that works. */
  private async fail<T extends { ok: false; error: string }>(before: Repo | null, draft: Repo, result: T): Promise<T> {
    this.save(before?.state === 'ready' ? before : { ...draft, state: 'error', error: result.error });
    return result;
  }

  private ready(conv: Conversation): Repo {
    const repo = this.get(conv.id);
    if (!repo || repo.state !== 'ready') throw new Error('这个会话还没有代码仓库');
    return repo;
  }

  async changes(conv: Conversation): Promise<Changes> {
    const repo = this.ready(conv);
    return this.deps.workspace.changes(repo.sandboxId, repo.dir, repo.baseCommit);
  }

  /** Commits the change on its branch, ready to be pushed. Nothing has left the sandbox yet. */
  async prepare(conv: Conversation, input: { title: string; body: string; branch?: string }): Promise<Delivery> {
    const repo = this.ready(conv);
    if (this.deps.busy(conv)) throw new Error(BUSY);
    const { workspace } = this.deps;
    const before = await workspace.changes(repo.sandboxId, repo.dir, repo.baseCommit);
    if (!before.files.length) throw new Error('没有改动可以提交');
    const wanted = input.branch?.trim();
    if (wanted && !isBranchName(wanted)) throw new Error(`“${wanted}”不是合法的分支名`);
    const current = before.branch && before.branch !== repo.baseBranch ? before.branch : '';
    const branch = wanted || current || workBranch(input.title);
    if (branch === repo.baseBranch) throw new Error(`不直接推 ${repo.baseBranch}，换一个分支名`);
    const message = input.body ? `${input.title}\n\n${input.body}\n` : `${input.title}\n`;
    const commit = await workspace.commit(repo.sandboxId, repo.dir, branch, message);
    const changes = { ...before, branch, dirty: false };
    return { repo, branch, commit, title: input.title, body: input.body, changes };
  }

  /** What the user is asked before `deliver`. */
  describe(d: Delivery): { summary: string; risk: string } {
    const { repo, changes } = d;
    const kind = requestName(repo.provider);
    const size = `${changes.files.length} 个文件的改动（+${changes.additions} −${changes.deletions}）`;
    const update = repo.request && repo.pushed === d.branch;
    return {
      summary: update
        ? `把新的改动推到 ${repo.path} 的 ${d.branch}，更新 ${kind} #${repo.request?.number}`
        : `把 ${size}推到 ${repo.path} 的 ${d.branch} 分支，开 ${kind} 合到 ${repo.baseBranch}`,
      risk: `只推这个分支，不直接改 ${repo.baseBranch}`,
    };
  }

  /** Pushes the prepared commit and opens the pull request. Only after the user agreed. */
  async deliver(d: Delivery, signal?: AbortSignal): Promise<Delivered> {
    const conv = this.deps.store.getConversation(d.repo.conversationId);
    // The answer may have taken a while: something may have started since.
    if (!conv || this.moving.has(conv.id) || this.deps.busy(conv)) return { repo: d.repo, error: BUSY };
    this.moving.add(conv.id);
    try {
      return await this.deliverNow(d, signal);
    } finally {
      this.moving.delete(conv.id);
    }
  }

  private async deliverNow(d: Delivery, signal?: AbortSignal): Promise<Delivered> {
    const { repo } = d;
    const ref = this.ref(repo);
    const access = this.deps.connections.access(repo.host, repo.scheme);
    let said: string;
    try {
      said = await this.deps.workspace.push(repo.sandboxId, ref, repo.dir, d.commit, d.branch, {
        auth: access ? { username: access.connection.username, token: access.token } : null,
        signal,
      });
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
      if (err.kind === 'auth' || err.kind === 'missing') {
        return { repo, needToken: repo.host, error: access ? `令牌没有推送 ${repo.path} 的权限` : `推送需要 ${repo.host} 的访问令牌` };
      }
      if (err.kind === 'rejected') return { repo, error: `远端没有接受推送，没有强推：${truncate(err.message, 300)}` };
      return { repo, error: truncate(err.message, 300) };
    }
    // Most servers answer a push with a link to open the pull request by hand.
    const link = /https?:\/\/[^\s"'<>]+/.exec(said.split('\n').filter((l) => l.startsWith('remote:')).join('\n'))?.[0];
    let next: Repo = { ...repo, pushed: d.branch, request: repo.pushed === d.branch ? repo.request : null };
    // Asked for even when there is one: it may have been merged or closed since.
    const kind = requestName(repo.provider);
    const made = access
      ? await (this.deps.request ?? openRequest)(access, { path: repo.path, title: d.title, body: d.body, head: d.branch, base: repo.baseBranch })
      : { error: `没有 ${repo.host} 的令牌` };
    if ('error' in made) {
      next = this.save(next);
      if (next.request) return { repo: next };
      return { repo: next, error: `分支推上去了，${kind} 没开成：${made.error}`, ...(link ? { link } : {}) };
    }
    next = this.save({ ...next, request: { ...made, kind } });
    return { repo: next };
  }
}
