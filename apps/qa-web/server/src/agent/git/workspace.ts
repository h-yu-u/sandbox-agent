// Git in the sandbox. Commands that need the token (clone, fetch, push) get
// it from a file in memory that they delete first thing, and run Git in a
// fresh repository of their own, so nothing the sub-agent left in the working
// copy (hooks, a credential helper, a rewritten address) is used with it.
// Everything else runs without the token.
import { shellQuote } from '../../core/harness.js';
import type { SandboxClient } from '../../services/sandboxClient.js';
import type { RepoRef } from './url.js';

export type GitSandbox = Pick<SandboxClient, 'startProcess' | 'followProcessLogs' | 'killProcess' | 'runCommand'>;

export interface GitAuth {
  username: string;
  token: string;
}

export type GitFailure = 'auth' | 'missing' | 'branch' | 'network' | 'rejected' | 'stopped' | 'other';

export class GitError extends Error {
  constructor(
    readonly kind: GitFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface ChangedFile {
  path: string;
  /** Before a rename. */
  from?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  binary: boolean;
  /** The file's part of the unified diff; missing when the whole is too long. */
  patch?: string;
}

export interface Changes {
  branch: string;
  files: ChangedFile[];
  additions: number;
  deletions: number;
  /** Commits on top of the base. */
  commits: number;
  /** Some of it is not committed yet. */
  dirty: boolean;
  /** Patches were left out because the diff is too long. */
  truncated: boolean;
}

const MAX_PATCH = 1_500_000;
const LOCAL_TIMEOUT_MS = 60_000;

/** Git without the surprises a working copy can hold. */
const SAFE = '-c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.quotePath=false';
/** The same with the repository's hooks, for a commit. */
const WITH_HOOKS = '-c core.fsmonitor=false -c core.quotePath=false';

export function classify(output: string, hadToken: boolean): GitFailure {
  if (/Remote branch .* not found|couldn't find remote ref/i.test(output)) return 'branch';
  if (/could not read (Username|Password)|Authentication failed|Invalid username or|HTTP Basic: Access denied|returned error: 40[13]|Access denied|Permission .*denied/i.test(output)) return 'auth';
  // Hosts answer "not found" for a private repository when nobody is signed in.
  if (/not found|does not exist|returned error: 404|doesn't exist/i.test(output)) return hadToken ? 'missing' : 'auth';
  if (/\[rejected\]|\[remote rejected\]|non-fast-forward|fetch first|pre-receive hook declined/i.test(output)) return 'rejected';
  if (/Could not resolve|Failed to connect|Connection (refused|reset|timed out)|unable to access|timed out|SSL|certificate/i.test(output)) return 'network';
  return 'other';
}

/** The lines of Git's output worth showing. */
function tail(output: string): string {
  const lines = output
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(Receiving|Resolving|Counting|Compressing|Enumerating|Updating|Writing|remote: (Counting|Compressing|Enumerating|Total))/.test(l));
  return lines.slice(-6).join('\n').slice(0, 600);
}

export class RepoWorkspace {
  constructor(
    private readonly sandbox: GitSandbox,
    /** Where things go; tests point these at a folder of their own. */
    private readonly at: { root: string; shm: string } = { root: '/workspace/code', shm: '/dev/shm' },
  ) {}

  dir(name: string): string {
    return `${this.at.root}/${name}`;
  }

  /** Which repository is in a folder: null when the folder is not there, '' when it is something else. */
  async originOf(sandboxId: string, dir: string): Promise<string | null> {
    const q = shellQuote(dir);
    const out = await this.local(sandboxId, `if [ -e ${q} ]; then echo "at $(git -C ${q} config --get remote.origin.url 2>/dev/null)"; fi`);
    return out.startsWith('at ') ? out.slice(3).trim() : null;
  }

  /** Runs a script that talks to the remote, with the token when there is one. */
  private async remote(
    sandboxId: string,
    origin: string,
    script: string,
    opts: { auth: GitAuth | null; signal?: AbortSignal; onProgress?(percent: number): void },
  ): Promise<string> {
    const { auth, signal } = opts;
    let head = 'export LANG=C LC_ALL=C GIT_TERMINAL_PROMPT=0 GIT_ASKPASS= GIT_CONFIG_GLOBAL=/dev/null\n';
    const file = auth ? `${this.at.shm}/agent-git-${Math.random().toString(36).slice(2, 10)}` : '';
    if (auth) {
      const put = await this.sandbox.runCommand(sandboxId, `umask 077 && cat > ${shellQuote(file)}`, { stdin: `${auth.username}\n${auth.token}\n` });
      if (put.exitCode !== 0) throw new GitError('other', '令牌没能送进沙箱');
      head +=
        `{ IFS= read -r GIT_U; IFS= read -r GIT_T; } < ${shellQuote(file)}; rm -f ${shellQuote(file)}; export GIT_U GIT_T\n` +
        // Only for this address: a redirect elsewhere gets nothing.
        `H='!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "$GIT_U" "$GIT_T"; }; f'\n` +
        `git() { command git -c credential.helper= -c ${shellQuote(`credential.${origin}.helper=`)}"$H" ${SAFE} "$@"; }\n`;
    } else {
      head += `git() { command git -c credential.helper= ${SAFE} "$@"; }\n`;
    }
    // The script deletes the file first thing, unless it was stopped before that.
    const wipe = async (): Promise<void> => {
      if (file) await this.sandbox.runCommand(sandboxId, `rm -f ${shellQuote(file)}`).catch(() => undefined);
    };
    const proc = await this.sandbox.startProcess(sandboxId, head + script, 'git').catch(async (err: unknown) => {
      await wipe();
      throw err;
    });
    const onAbort = (): void => void this.sandbox.killProcess(sandboxId, proc.id).catch(() => undefined);
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    let out = '';
    let clean = false;
    try {
      const code = await this.sandbox.followProcessLogs(sandboxId, proc.id, (ev) => {
        if (!ev.data) return;
        out = (out + ev.data).slice(-200_000);
        const seen = [...ev.data.matchAll(/Receiving objects:\s+(\d+)%/g)].pop();
        if (seen) opts.onProgress?.(Number(seen[1]));
      });
      if (auth) out = out.replaceAll(auth.token, '•••');
      if (signal?.aborted) throw new GitError('stopped', '已停止');
      if (code !== 0) throw new GitError(classify(out, !!auth), tail(out) || `git 退出码 ${code}`);
      clean = true;
      return out;
    } finally {
      if (!clean) await wipe();
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async local(sandboxId: string, script: string, stdin?: string, timeoutMs = LOCAL_TIMEOUT_MS): Promise<string> {
    const res = await this.sandbox.runCommand(sandboxId, `export LANG=C LC_ALL=C; git() { command git ${SAFE} "$@"; }; ${script}`, { timeoutMs, ...(stdin === undefined ? {} : { stdin }) });
    if (res.exitCode !== 0) throw new GitError('other', tail(res.stdout) || `git 退出码 ${res.exitCode}`);
    return res.stdout;
  }

  /** Clones into a new folder. */
  async clone(
    sandboxId: string,
    ref: RepoRef,
    dir: string,
    opts: { branch?: string; auth: GitAuth | null; signal?: AbortSignal; onProgress?(percent: number): void },
  ): Promise<{ dir: string; branch: string; commit: string }> {
    const q = shellQuote(dir);
    const tmp = shellQuote(`${dir}.part`);
    await this.remote(
      sandboxId,
      `${ref.scheme}://${ref.host}`,
      `mkdir -p ${shellQuote(this.at.root)} && rm -rf ${tmp} && ` +
        `git clone --progress ${opts.branch ? `--branch ${shellQuote(opts.branch)} ` : ''}-- ${shellQuote(ref.url)} ${tmp} 2>&1 && mv ${tmp} ${q}`,
      opts,
    );
    return { dir, ...(await this.head(sandboxId, dir)) };
  }

  /** The name commits in this folder are made under. */
  async setAuthor(sandboxId: string, dir: string, author: { name: string; email: string }): Promise<void> {
    const q = shellQuote(dir);
    await this.local(sandboxId, `git -C ${q} config user.name ${shellQuote(author.name)} && git -C ${q} config user.email ${shellQuote(author.email)} 2>&1`);
  }

  /** The branch the remote starts from, as it was when this was cloned. */
  async defaultBranch(sandboxId: string, dir: string): Promise<string> {
    return (await this.local(sandboxId, `git -C ${shellQuote(dir)} rev-parse --abbrev-ref origin/HEAD`)).trim().replace(/^origin\//, '');
  }

  /** Where the work in a folder left `base`. */
  async forkPoint(sandboxId: string, dir: string, base: string): Promise<string> {
    return (await this.local(sandboxId, `git -C ${shellQuote(dir)} merge-base HEAD ${shellQuote(`refs/remotes/origin/${base}`)}`)).trim();
  }

  /** Goes to another branch of the remote, unless something here would get in the way. Fetch first. */
  async switchTo(sandboxId: string, dir: string, branch: string): Promise<'done' | 'missing' | 'dirty'> {
    const b = shellQuote(branch);
    const remote = shellQuote(`refs/remotes/origin/${branch}`);
    const out = await this.local(
      sandboxId,
      `cd ${shellQuote(dir)} && if ! git rev-parse -q --verify ${remote} >/dev/null; then echo missing; elif [ -n "$(git status --porcelain)" ]; then echo dirty; ` +
        `else { git checkout -q ${b} -- 2>/dev/null || git checkout -q -b ${b} ${remote}; } 2>&1 && { git merge -q --ff-only ${remote} >/dev/null 2>&1 || true; } && echo done; fi`,
    );
    return out.trim().split('\n').pop() as 'done' | 'missing' | 'dirty';
  }

  /** Whether the folder is there and is a repository. */
  async exists(sandboxId: string, dir: string): Promise<boolean> {
    return (await this.sandbox.runCommand(sandboxId, `test -e ${shellQuote(`${dir}/.git`)}`)).exitCode === 0;
  }

  async head(sandboxId: string, dir: string): Promise<{ branch: string; commit: string }> {
    const out = await this.local(sandboxId, `git -C ${shellQuote(dir)} rev-parse --abbrev-ref HEAD && git -C ${shellQuote(dir)} rev-parse HEAD`);
    const [branch, commit] = out.trim().split('\n');
    return { branch: branch === 'HEAD' ? '' : branch, commit };
  }

  /** A repository of its own that borrows the working copy's objects, for commands that carry the token. */
  private bare(dir: string): string {
    return `T=$(mktemp -d) && trap 'rm -rf "$T"' EXIT && git init -q --bare "$T" && printf '%s\\n' ${shellQuote(`${dir}/.git/objects`)} > "$T/objects/info/alternates" && `;
  }

  /** Brings the remote's branches up to date. Moves the base branch forward only when nothing was changed here. */
  async sync(
    sandboxId: string,
    ref: RepoRef,
    dir: string,
    base: string,
    opts: { auth: GitAuth | null; signal?: AbortSignal },
  ): Promise<{ behind: number; moved: boolean }> {
    const q = shellQuote(dir);
    await this.remote(
      sandboxId,
      `${ref.scheme}://${ref.host}`,
      `${this.bare(dir)}git --git-dir="$T" fetch -q ${shellQuote(ref.url)} '+refs/heads/*:refs/heads/*' 2>&1 && ` +
        `unset GIT_T && command git ${SAFE} -C ${q} fetch -q "$T" '+refs/heads/*:refs/remotes/origin/*' 2>&1`,
      opts,
    );
    const remote = shellQuote(`origin/${base}`);
    const out = await this.local(
      sandboxId,
      `cd ${q} && N=$(git rev-list --count HEAD..${remote}) && if [ "$N" != 0 ] && [ -z "$(git status --porcelain)" ] && git merge -q --ff-only ${remote} >/dev/null 2>&1; then echo "$N moved"; else echo "$N"; fi`,
    );
    const [n, moved] = out.trim().split(' ');
    return { behind: Number(n) || 0, moved: moved === 'moved' };
  }

  /** Everything that differs from `base`: commits, edits and new files. Leaves the index alone. */
  async changes(sandboxId: string, dir: string, base: string): Promise<Changes> {
    const mark = `--${Math.random().toString(36).slice(2, 12)}--`;
    const diff = `git diff --cached --no-color --no-ext-diff --no-textconv -M`;
    const b = shellQuote(base);
    const out = await this.local(
      sandboxId,
      // -p: by its time Git knows which files to read again although size and time match.
      `cd ${shellQuote(dir)} && I=$(mktemp) && trap 'rm -f "$I"' EXIT && cp -p "$(git rev-parse --git-path index)" "$I" && ` +
        `git rev-parse --abbrev-ref HEAD && git rev-list --count ${b}..HEAD && git status --porcelain | head -c 1 | wc -c && ` +
        `export GIT_INDEX_FILE="$I" && git add -A 2>/dev/null && ` +
        `echo ${mark} && ${diff} --name-status -z ${b} && echo ${mark} && ${diff} --numstat -z ${b} && echo ${mark} && ${diff} ${b} | head -c ${MAX_PATCH}`,
    );
    const [info = '', names = '', stats = '', patch = ''] = out.split(`${mark}\n`);
    const [branch = '', commits = '0', dirty = '0'] = info.trim().split('\n').map((l) => l.trim());
    const files = parseNames(names);
    const counts = parseNumstat(stats);
    const patches = patch.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git '));
    const truncated = patch.length >= MAX_PATCH || patches.length < files.length;
    files.forEach((f, i) => {
      Object.assign(f, counts[i] ?? {});
      // The last patch may be cut in the middle.
      if (!f.binary && patches[i] && !(truncated && i === patches.length - 1)) f.patch = patches[i];
    });
    return {
      branch: branch === 'HEAD' ? '' : branch,
      files,
      additions: files.reduce((n, f) => n + f.additions, 0),
      deletions: files.reduce((n, f) => n + f.deletions, 0),
      commits: Number(commits) || 0,
      dirty: dirty !== '0',
      truncated,
    };
  }

  /** Commits what is left on `branch`, which is made when it does not exist. Runs the repository's own hooks. */
  async commit(sandboxId: string, dir: string, branch: string, message: string): Promise<string> {
    const b = shellQuote(branch);
    const out = await this.local(
      sandboxId,
      // From a file: a hook may read what comes in.
      `M=$(mktemp) && trap 'rm -f "$M"' EXIT && cat > "$M" && exec </dev/null && ` +
        `cd ${shellQuote(dir)} && { [ "$(git rev-parse --abbrev-ref HEAD)" = ${b} ] || git checkout -q -b ${b}; } 2>&1 && git add -A 2>&1 && ` +
        `{ git diff --cached --quiet || command git ${WITH_HOOKS} commit -q -F "$M" 2>&1; } && git rev-parse HEAD`,
      message,
      180_000,
    );
    return out.trim().split('\n').pop() ?? '';
  }

  /** Pushes one commit to one branch. Never forces. Returns what the server said. */
  async push(sandboxId: string, ref: RepoRef, dir: string, commit: string, branch: string, opts: { auth: GitAuth | null; signal?: AbortSignal }): Promise<string> {
    return this.remote(
      sandboxId,
      `${ref.scheme}://${ref.host}`,
      `${this.bare(dir)}git --git-dir="$T" push ${shellQuote(ref.url)} ${shellQuote(`${commit}:refs/heads/${branch}`)} 2>&1`,
      opts,
    );
  }
}

const STATUS: Record<string, ChangedFile['status']> = { A: 'added', D: 'deleted', R: 'renamed' };

function parseNames(raw: string): ChangedFile[] {
  const parts = raw.split('\0');
  const files: ChangedFile[] = [];
  for (let i = 0; i + 1 < parts.length; ) {
    const code = parts[i++].trim()[0] ?? '';
    const renamed = code === 'R' || code === 'C';
    const from = renamed ? parts[i++] : undefined;
    const path = parts[i++];
    if (!code || !path) break;
    files.push({ path, ...(from ? { from } : {}), status: STATUS[code] ?? 'modified', additions: 0, deletions: 0, binary: false });
  }
  return files;
}

function parseNumstat(raw: string): Pick<ChangedFile, 'additions' | 'deletions' | 'binary'>[] {
  const parts = raw.split('\0');
  const out: Pick<ChangedFile, 'additions' | 'deletions' | 'binary'>[] = [];
  for (let i = 0; i < parts.length; i++) {
    const m = /^\s*(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i]);
    if (!m) continue;
    out.push({ additions: Number(m[1]) || 0, deletions: Number(m[2]) || 0, binary: m[1] === '-' });
    // A rename leaves the name empty and puts both names in the next two parts.
    if (!m[3]) i += 2;
  }
  return out;
}
