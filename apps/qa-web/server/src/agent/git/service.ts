// The code repositories of a conversation: getting them into the sandbox,
// what changed in them, and handing the change over as pull requests. One
// piece of work often spans several (a front end and its back end), so
// everything here takes a list; a single repository is a list of one.
import crypto from 'node:crypto';
import { truncate } from '../../core/harness.js';
import type { AgentStore } from '../store.js';
import type { Conversation } from '../types.js';
import { DEFAULT_USERNAME, type GitConnections } from './connections.js';
import { describeRequest, openRequest, requestName, type GitProvider } from './providers.js';
import { isBranchName, parseRepoUrl, workBranch, type RepoRef } from './url.js';
import { GitError, type Changes, type GitAuth, type RepoWorkspace } from './workspace.js';

export const MAX_REPOS = 8;

export interface Repo {
  id: string;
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
  /** The host that wants a token, or another one. */
  needToken?: string;
  /** How far the download is, in percent. */
  progress: number;
  /** The branch the change was pushed to, once it was, and the last commit there. */
  pushed: string;
  pushedCommit: string;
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
  /** Keep it on the list when it cannot be fetched, to try again there. */
  keep?: boolean;
  signal?: AbortSignal;
  onProgress?(percent: number): void;
}

export type OpenResult = { ok: true; repo: Repo; note: string } | { ok: false; error: string; /** The host wants a token, or another one. */ needToken?: string };

export interface RepoChanges {
  repo: Repo;
  changes: Changes | null;
  error?: string;
}

export interface Delivery {
  repo: Repo;
  branch: string;
  commit: string;
  title: string;
  body: string;
  changes: Changes;
}

export interface PrepareInput {
  title: string;
  body: string;
  branch?: string;
  /** Which repositories, in the order they should be merged. All with changes when left out. */
  repos?: { name: string; title?: string; body?: string }[];
}

export interface Delivered {
  repo: Repo;
  /** A new pull request was opened for it, not an older one updated. */
  created?: boolean;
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
  onChange?(repos: Repo[], conversationId: string): void;
  request?: typeof openRequest;
  describe?: typeof describeRequest;
}

const BUSY = '沙箱里还有活在跑，等它做完再来';
const NONE = '这个会话还没有代码仓库';

const size = (c: Changes): string => `${c.files.length} 个文件（+${c.additions} −${c.deletions}）`;

export class RepoService {
  /** Conversations whose code is on the move, and when it is over. */
  private readonly moving = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: RepoServiceDeps) {
    for (const r of deps.store.listRepos()) {
      if (r.state === 'cloning') deps.store.saveRepo({ ...r, state: 'error', error: '服务重启了，没拉完' });
    }
  }

  list(conversationId: string): Repo[] {
    return this.deps.store.listRepos(conversationId);
  }

  ready(conversationId: string): Repo[] {
    return this.list(conversationId).filter((r) => r.state === 'ready');
  }

  get(conversationId: string, id: string): Repo | null {
    return this.list(conversationId).find((r) => r.id === id) ?? null;
  }

  /** The repository someone means by `name`: its path, its name, its folder or its address. */
  find(conversationId: string, name: string): Repo | null {
    const all = this.ready(conversationId);
    const n = name.trim().replace(/\/+$/, '').toLowerCase();
    const exact = all.find((r) => [r.path, r.dir, r.id, r.url, r.url.replace(/\.git$/, '')].some((x) => x.toLowerCase() === n));
    if (exact) return exact;
    const named = all.filter((r) => r.name.toLowerCase() === n || r.dir.split('/').pop()?.toLowerCase() === n);
    return named.length === 1 ? named[0] : null;
  }

  private emit(conversationId: string, now?: Repo): void {
    const repos = this.list(conversationId);
    this.deps.onChange?.(now ? repos.map((r) => (r.id === now.id ? now : r)) : repos, conversationId);
  }

  private save(repo: Repo): Repo {
    const next = { ...repo, updatedAt: new Date().toISOString() };
    // Not when the conversation was deleted meanwhile.
    if (this.deps.store.getConversation(repo.conversationId)) {
      this.deps.store.saveRepo(next);
      this.emit(repo.conversationId);
    }
    return next;
  }

  /** Forgets a repository. Its folder stays in the sandbox. */
  detach(conversationId: string, id: string): boolean {
    if (!this.get(conversationId, id)) return false;
    this.deps.store.deleteRepo(id);
    this.emit(conversationId);
    return true;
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

  /** Resolves when nothing of it is on the move any more, or `signal` ends the wait. */
  async settled(conversationId: string, signal?: AbortSignal): Promise<void> {
    while (this.moving.has(conversationId) && !signal?.aborted) {
      await Promise.race([this.moving.get(conversationId), ...(signal ? [new Promise((r) => signal.addEventListener('abort', r, { once: true }))] : [])]);
    }
  }

  private async alone<T>(conversationId: string, work: () => Promise<T>): Promise<T> {
    const running = work();
    this.moving.set(
      conversationId,
      running.then(
        () => undefined,
        () => undefined,
      ),
    );
    try {
      return await running;
    } finally {
      this.moving.delete(conversationId);
    }
  }

  /** The sub-agent worked on them: tells the UI to look again. */
  touch(conversationId: string): void {
    const at = new Date().toISOString();
    for (const r of this.ready(conversationId)) this.deps.store.saveRepo({ ...r, updatedAt: at });
    this.emit(conversationId);
  }

  /** Clones a repository, or updates it when this conversation has it already. */
  async open(conv: Conversation, input: OpenRepo): Promise<OpenResult> {
    const ref = parseRepoUrl(input.url);
    if ('error' in ref) return { ok: false, error: ref.error };
    const branch = input.branch?.trim() || ref.branch;
    if (branch && !isBranchName(branch)) return { ok: false, error: `“${branch}”不是合法的分支名` };
    if (this.moving.has(conv.id)) return { ok: false, error: '代码还在拉或者在推，稍等一下' };
    // The token is in the sandbox for a moment: nothing else may run there then.
    if (this.deps.busy(conv)) return { ok: false, error: BUSY };
    return this.alone(conv.id, () =>
      this.openNow(conv, ref, branch, {
        ...input,
        token: input.token?.trim() || ref.credential?.token,
        username: input.username?.trim() || ref.credential?.username,
      }),
    );
  }

  /** Fetches several, one after another. All are on the list from the start; one that fails does not stop the rest. */
  async openAll(conv: Conversation, list: OpenRepo[]): Promise<OpenResult[]> {
    const why = this.moving.has(conv.id) ? '代码还在拉或者在推，稍等一下' : this.deps.busy(conv) ? BUSY : '';
    if (why) return list.map(() => ({ ok: false, error: why }));
    return this.alone(conv.id, async () => {
      const refs = list.map((x) => parseRepoUrl(x.url));
      const sandboxId = await this.deps.sandboxOf(conv);
      for (const [i, ref] of refs.entries()) {
        const have = this.list(conv.id);
        if ('error' in ref || have.length >= MAX_REPOS || have.some((r) => r.url === ref.url)) continue;
        this.deps.store.saveRepo(this.draft(conv, sandboxId, ref, list[i].branch));
      }
      this.emit(conv.id);
      const out: OpenResult[] = [];
      for (const [i, ref] of refs.entries()) {
        if ('error' in ref) {
          out.push({ ok: false, error: ref.error });
          continue;
        }
        try {
          out.push(await this.openNow(conv, ref, list[i].branch || ref.branch, list[i]));
        } catch (err) {
          const error = err instanceof Error ? truncate(err.message, 300) : String(err);
          const left = this.list(conv.id).find((r) => r.url === ref.url && r.state === 'cloning');
          if (left) this.save({ ...left, state: 'error', error });
          out.push({ ok: false, error });
        }
      }
      return out;
    });
  }

  private draft(conv: Conversation, sandboxId: string, ref: RepoRef, branch = '', id = `repo_${crypto.randomBytes(6).toString('hex')}`): Repo {
    return {
      id,
      conversationId: conv.id,
      sandboxId,
      url: ref.url,
      scheme: ref.scheme,
      host: ref.host,
      path: ref.path,
      name: ref.name,
      provider: this.deps.connections.find(ref.host)?.provider ?? 'other',
      dir: '',
      baseBranch: branch,
      baseCommit: '',
      state: 'cloning',
      error: '',
      progress: 0,
      pushed: '',
      pushedCommit: '',
      request: null,
      updatedAt: new Date().toISOString(),
    };
  }

  private async openNow(conv: Conversation, ref: RepoRef, branch: string | undefined, input: OpenRepo): Promise<OpenResult> {
    const { connections, workspace } = this.deps;
    const given = input.token ? { username: input.username || connections.find(ref.host)?.username || DEFAULT_USERNAME, token: input.token } : null;
    const auth = given ?? this.auth(ref);
    const mine = this.list(conv.id);
    const before = mine.find((r) => r.url === ref.url) ?? null;
    if (!before && mine.length >= MAX_REPOS) return { ok: false, error: `一个会话最多 ${MAX_REPOS} 个仓库` };
    const sandboxId = await this.deps.sandboxOf(conv);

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

    if (before?.state === 'ready' && before.sandboxId === sandboxId && (await workspace.exists(sandboxId, before.dir))) {
      try {
        const res = await this.update(before, ref, branch, { auth, signal: input.signal });
        await keepToken();
        return res.ok ? { ...res, repo: this.save(res.repo) } : res;
      } catch (err) {
        return failed(err);
      }
    }

    const draft = this.draft(conv, sandboxId, ref, branch, before?.id);
    this.save(draft);
    try {
      const place = await this.place(sandboxId, ref, new Set(mine.filter((r) => r.id !== draft.id && r.sandboxId === sandboxId).map((r) => r.dir)));
      let got: { branch: string; commit: string };
      let note = '拉好了';
      if (place.there) {
        // Removed from the list earlier, or left by a run that was cut off.
        let base = await workspace.defaultBranch(sandboxId, place.dir);
        await workspace.sync(sandboxId, ref, place.dir, base, { auth, signal: input.signal });
        if (branch && branch !== base) {
          const went = await workspace.switchTo(sandboxId, place.dir, branch);
          if (went !== 'done') throw new GitError(went === 'missing' ? 'branch' : 'other', `${place.dir} 里有上次没提交的改动，换不了分支`);
          base = branch;
        }
        got = { branch: base, commit: await workspace.forkPoint(sandboxId, place.dir, base) };
        note = '沙箱里已经有了，接着用';
      } else {
        let last = 0;
        got = await workspace.clone(sandboxId, ref, place.dir, {
          branch,
          auth,
          signal: input.signal,
          onProgress: (percent) => {
            if (percent < last + 5 && percent !== 100) return;
            last = percent;
            this.emit(conv.id, { ...draft, progress: percent });
            input.onProgress?.(percent);
          },
        });
      }
      await keepToken();
      const who = connections.find(ref.host);
      await workspace.setAuthor(sandboxId, place.dir, { name: who?.authorName || 'Sandbox Agent', email: who?.authorEmail || 'agent@sandbox.local' });
      const repo = this.save({
        ...draft,
        dir: place.dir,
        provider: who?.provider ?? draft.provider,
        baseBranch: got.branch || draft.baseBranch,
        baseCommit: got.commit,
        state: 'ready',
        progress: 100,
      });
      return { ok: true, repo, note };
    } catch (err) {
      const out = failed(err);
      // One that could not be fetched does not replace one that works.
      if (before?.state === 'ready') this.save(before);
      else if (before || input.keep) this.save({ ...draft, state: 'error', error: out.error, ...(out.needToken ? { needToken: out.needToken } : {}) });
      else this.detach(conv.id, draft.id);
      return out;
    }
  }

  private async update(before: Repo, ref: RepoRef, branch: string | undefined, opts: { auth: GitAuth | null; signal?: AbortSignal }): Promise<OpenResult> {
    const { workspace } = this.deps;
    const { sandboxId, dir } = before;
    const { behind, moved } = await workspace.sync(sandboxId, ref, dir, before.baseBranch, opts);
    if (branch && branch !== before.baseBranch) {
      const went = await workspace.switchTo(sandboxId, dir, branch);
      if (went === 'missing') return { ok: false, error: `${ref.path} 里没有“${branch}”这个分支` };
      if (went !== 'done') return { ok: false, error: `${ref.path} 里有没提交的改动，先提交或者丢掉，再换到 ${branch}` };
      const { commit } = await workspace.head(sandboxId, dir);
      return { ok: true, repo: { ...before, baseBranch: branch, baseCommit: commit, pushed: '', pushedCommit: '', request: null }, note: `换到了 ${branch} 分支` };
    }
    const head = moved ? await workspace.head(sandboxId, dir) : null;
    const note = !behind
      ? '已经是最新的'
      : moved
        ? `更新了 ${behind} 个提交`
        : `origin/${before.baseBranch} 上有 ${behind} 个新提交，本地有改动，没有自动合并`;
    return { ok: true, repo: { ...before, ...(head ? { baseCommit: head.commit } : {}) }, note };
  }

  /** A folder for it: its own name, or a longer one when another repository has that. */
  private async place(sandboxId: string, ref: RepoRef, used: Set<string>): Promise<{ dir: string; there: boolean }> {
    const { workspace } = this.deps;
    const owner = ref.path.split('/').slice(-2)[0];
    const names = [ref.name, `${owner}-${ref.name}`, ...Array.from({ length: 8 }, (_, i) => `${ref.name}-${i + 2}`)];
    for (const name of names) {
      const dir = workspace.dir(name);
      if (used.has(dir)) continue;
      const origin = await workspace.originOf(sandboxId, dir);
      if (origin === null) return { dir, there: false };
      if (origin === ref.url) return { dir, there: true };
    }
    throw new GitError('other', `沙箱里叫 ${ref.name} 的文件夹太多了，新开一个会话再拉`);
  }

  /** What changed, repository by repository. */
  async changes(conv: Conversation): Promise<RepoChanges[]> {
    return Promise.all(
      this.ready(conv.id).map(async (repo) => {
        try {
          return { repo, changes: await this.deps.workspace.changes(repo.sandboxId, repo.dir, repo.baseCommit) };
        } catch (err) {
          return { repo, changes: null, error: err instanceof Error ? truncate(err.message, 300) : '读不出改动' };
        }
      }),
    );
  }

  /** Commits the changes on their branches, ready to be pushed. Nothing has left the sandbox yet. */
  async prepare(conv: Conversation, input: PrepareInput): Promise<Delivery[]> {
    const ready = this.ready(conv.id);
    if (!ready.length) throw new Error(NONE);
    if (this.deps.busy(conv)) throw new Error(BUSY);
    const { workspace } = this.deps;
    const picked = (input.repos ?? []).map((p) => {
      const repo = this.find(conv.id, p.name);
      if (!repo) throw new Error(`没有叫“${p.name}”的仓库，现在有：${ready.map((r) => r.path).join('、')}`);
      return { repo, title: p.title?.trim() || input.title, body: p.body?.trim() || input.body };
    });
    const list = picked.length ? picked.filter((p, i) => picked.findIndex((x) => x.repo.id === p.repo.id) === i) : ready.map((repo) => ({ repo, title: input.title, body: input.body }));
    const wanted = input.branch?.trim();
    if (wanted && !isBranchName(wanted)) throw new Error(`“${wanted}”不是合法的分支名`);

    const work: (Omit<Delivery, 'commit'>)[] = [];
    // The same name everywhere, so it shows what belongs together.
    const fresh = workBranch(input.title);
    for (const { repo, title, body } of list) {
      const changes = await workspace.changes(repo.sandboxId, repo.dir, repo.baseCommit);
      if (!changes.files.length) continue;
      const current = changes.branch && changes.branch !== repo.baseBranch ? changes.branch : '';
      const branch = wanted || current || fresh;
      if (branch === repo.baseBranch) throw new Error(`不直接推 ${repo.baseBranch}，换一个分支名`);
      work.push({ repo, branch, title, body, changes: { ...changes, branch, dirty: false } });
    }
    if (!work.length) throw new Error('没有改动可以提交');
    const out: Delivery[] = [];
    for (const w of work) {
      const commit = await workspace.commit(w.repo.sandboxId, w.repo.dir, w.branch, w.body ? `${w.title}\n\n${w.body}\n` : `${w.title}\n`).catch((err: unknown) => {
        throw new Error(`${w.repo.path} 没能提交：${err instanceof Error ? err.message : String(err)}`);
      });
      // Everything in it is on the server already.
      if (commit !== w.repo.pushedCommit) out.push({ ...w, commit });
    }
    if (!out.length) throw new Error('改动都已经推上去了，没有新的');
    return out;
  }

  /** What the user is asked before `deliver`. */
  describe(list: Delivery[]): { summary: string; risk: string } {
    const isUpdate = (d: Delivery): boolean => !!d.repo.request && d.repo.pushed === d.branch;
    const bases = [...new Set(list.map((d) => d.repo.baseBranch))].join('、');
    if (list.length === 1) {
      const [d] = list;
      const kind = requestName(d.repo.provider);
      return {
        summary: isUpdate(d)
          ? `把新的改动推到 ${d.repo.path} 的 ${d.branch}，更新 ${kind} #${d.repo.request?.number}`
          : `把 ${d.changes.files.length} 个文件的改动（+${d.changes.additions} −${d.changes.deletions}）推到 ${d.repo.path} 的 ${d.branch} 分支，开 ${kind} 合到 ${d.repo.baseBranch}`,
        risk: `只推这个分支，不直接改 ${bases}`,
      };
    }
    const branches = [...new Set(list.map((d) => d.branch))];
    const line = (d: Delivery): string => {
      const kind = requestName(d.repo.provider);
      return `${d.repo.path} ${size(d.changes)}，${isUpdate(d) ? `更新 ${kind} #${d.repo.request?.number}` : `开 ${kind} 合到 ${d.repo.baseBranch}`}${branches.length > 1 ? `，分支 ${d.branch}` : ''}`;
    };
    return {
      summary: `推 ${list.length} 个仓库的改动：\n${list.map(line).join('；\n')}`,
      risk: `${branches.length > 1 ? '只推这些分支' : `只推 ${branches[0]} 分支`}，不直接改 ${bases}`,
    };
  }

  /** Pushes a prepared commit and opens the pull request. Only after the user agreed. */
  async deliver(d: Delivery, signal?: AbortSignal): Promise<Delivered> {
    const conv = this.deps.store.getConversation(d.repo.conversationId);
    // The answer may have taken a while: something may have started since.
    if (!conv || this.moving.has(conv.id) || this.deps.busy(conv)) return { repo: d.repo, error: BUSY };
    return this.alone(conv.id, () => this.deliverNow(d, signal));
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
    let next: Repo = { ...repo, pushed: d.branch, pushedCommit: d.commit, request: repo.pushed === d.branch ? repo.request : null };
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
    next = this.save({ ...next, request: { url: made.url, number: made.number, kind } });
    return { repo: next, created: made.created };
  }

  /**
   * Writes into each new pull request which others belong to it, and the
   * order to merge them in. Never touches the text of one that was there
   * before.
   */
  async link(list: { delivery: Delivery; out: Delivered }[]): Promise<void> {
    const all = list.filter((x) => x.out.repo.request);
    if (all.length < 2) return;
    const chinese = /[\u4e00-\u9fff]/.test(list.map((x) => x.delivery.title + x.delivery.body).join(''));
    await Promise.all(
      all
        .filter((x) => x.out.created)
        .map(async ({ delivery, out }) => {
          const { repo } = out;
          const access = this.deps.connections.access(repo.host, repo.scheme);
          if (!access || !repo.request) return;
          const lines = all.map((x, i) => {
            const r = x.out.repo;
            const here = r.id === repo.id ? (chinese ? '（这个）' : ' (this one)') : '';
            return `${i + 1}. ${r.path} ${r.request?.url}${here}`;
          });
          const head = chinese ? '这件事改了几个仓库，按这个顺序合：' : 'Part of one change across repositories. Merge in this order:';
          const body = `${delivery.body ? `${delivery.body}\n\n---\n\n` : ''}${head}\n\n${lines.join('\n')}\n`;
          await (this.deps.describe ?? describeRequest)(access, { path: repo.path, number: repo.request.number, body });
        }),
    );
  }
}
