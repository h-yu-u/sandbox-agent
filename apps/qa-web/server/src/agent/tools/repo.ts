// The main agent's tools for code: fetch a repository, look at what changed,
// and hand the change over. Pushing always asks the user first, here and not
// in the prompt, so no wording can skip it. A missing token is asked for on a
// card and goes to the token store, never to the model or the sub-agent.
import type { GitConnections } from '../git/connections.js';
import { requestName } from '../git/providers.js';
import type { Repo, RepoService } from '../git/service.js';
import type { Changes } from '../git/workspace.js';
import { parseRepoUrl } from '../git/url.js';
import type { ToolContext, ToolDef, ToolResult } from './registry.js';

const MAX_TOKEN_ROUNDS = 3;
/** How much of a diff the main agent reads. */
const MAX_PATCH_CHARS = 14_000;

async function askToken(ctx: ToolContext, host: string, why: string): Promise<string | null> {
  const answer = await ctx.askInput({
    summary: why,
    purpose: 'credential',
    fields: [{ name: 'token', label: '访问令牌', type: 'password', hint: `在 ${host} 的个人设置里生成，要有读写代码的权限` }],
  });
  return answer.state === 'approved' ? answer.values.token.trim() : null;
}

const failure = (error: string, extra: Record<string, unknown> = {}): ToolResult => ({ ok: false, summary: error, content: { ok: false, error, ...extra } });

/** What changed, small enough to read. */
export function changesForModel(c: Changes, withPatch: boolean): Record<string, unknown> {
  let room = MAX_PATCH_CHARS;
  const patches: string[] = [];
  if (withPatch) {
    for (const f of c.files) {
      if (!f.patch || f.patch.length > room) continue;
      patches.push(f.patch);
      room -= f.patch.length;
    }
  }
  return {
    branch: c.branch,
    additions: c.additions,
    deletions: c.deletions,
    files: c.files.slice(0, 80).map((f) => `${f.status} ${f.from ? `${f.from} -> ` : ''}${f.path} +${f.additions} -${f.deletions}`),
    fileCount: c.files.length,
    ...(withPatch ? { patch: patches.join(''), patchComplete: patches.length === c.files.length } : {}),
  };
}

/** Told to the sub-agent with every task, once there is a repository. */
export function repoBrief(repo: Repo): string {
  return (
    `代码仓库 ${repo.path} 已经拉到 ${repo.dir}，基于 ${repo.baseBranch} 分支。` +
    '要改代码时先看仓库里的 README、AGENTS.md、CLAUDE.md 和贡献说明，照项目现有的写法改，只改和任务有关的文件；改完跑相关的测试和类型检查。' +
    '临时文件不要留在仓库里。不要推送，不要改远端地址，也不要找用户要 Git 令牌：推送和开 PR 由主 Agent 在用户同意后做，你不用管。'
  );
}

export function repoTools(deps: { repos: RepoService; connections: GitConnections }): ToolDef[] {
  const { repos, connections } = deps;

  const open: ToolDef = {
    name: 'repo_open',
    description:
      '把代码仓库拉到沙箱里，支持 GitHub、GitLab、Gitee 和自建的 Git 服务。已经拉过的仓库再调用一次就是更新到最新。' +
      '需要访问令牌时会自动弹卡片让用户填，你不要在聊天里要令牌。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '仓库地址，例如 https://git.example.com/group/repo' },
        branch: { type: 'string', description: '从哪个分支开始，不填就是默认分支' },
      },
      required: ['url'],
    },
    label: '代码仓库',
    icon: 'git',
    risk: 'low',
    target: (a) => {
      const ref = parseRepoUrl(String(a.url ?? ''));
      return 'error' in ref ? undefined : ref.path;
    },
    template: () => '把代码拉下来',
    async run(args, ctx) {
      let token: string | undefined;
      let said = 0;
      for (let round = 1; ; round++) {
        const res = await repos.open(ctx.conversation, {
          url: String(args.url),
          branch: typeof args.branch === 'string' ? args.branch : undefined,
          token,
          signal: ctx.signal,
          onProgress: (percent) => {
            // A few lines for a big repository, none for a small one.
            if (percent < said + 30 || percent >= 100) return;
            said = percent;
            ctx.say(`正在拉代码，${percent}%`);
          },
        });
        if (res.ok) {
          const r = res.repo;
          return {
            ok: true,
            summary: `${r.path}，${res.note}`,
            content: { ok: true, repo: r.path, folder: r.dir, branch: r.baseBranch, note: res.note },
          };
        }
        if (!res.needToken || round >= MAX_TOKEN_ROUNDS) return failure(res.error);
        const given = await askToken(ctx, res.needToken, token ? `${res.error}，换一个再试` : res.error);
        if (!given) return failure(`${res.error}，用户没有填`, { note: '不要再要令牌。告诉用户没有令牌拉不了这个仓库，问他要不要换一个能访问的。' });
        token = given;
      }
    },
  };

  const changes: ToolDef = {
    name: 'repo_changes',
    description: '看代码仓库里现在有哪些改动：文件、增减行数和 diff。用户问改了什么，或者提交之前，先用它看一眼。',
    parameters: { type: 'object', properties: {} },
    label: '代码改动',
    icon: 'diff',
    risk: 'low',
    template: () => '看看改了哪些代码',
    async run(_args, ctx) {
      if (!repos.get(ctx.conversation.id)) return failure('这个会话还没有代码仓库');
      const c = await repos.changes(ctx.conversation);
      return {
        ok: true,
        summary: c.files.length ? `${c.files.length} 个文件，+${c.additions} −${c.deletions}` : '没有改动',
        content: changesForModel(c, true),
      };
    },
  };

  const deliver: ToolDef = {
    name: 'repo_deliver',
    description:
      '把仓库里的改动提交、推到一个新分支并开 PR（GitLab 上是 MR）。推送前会自动弹卡片请用户同意，你不用先调用 ask_approval。' +
      '同一个分支再调用一次就是把新的改动更新到原来的 PR。只在用户要提交、推送或开 PR 时用。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '提交和 PR 的标题，一行，说清楚改了什么。照仓库已有的习惯写' },
        body: { type: 'string', description: 'PR 的说明：为什么改、改了什么、怎么验证的。没验证过的要写明' },
        branch: { type: 'string', description: '分支名，不填会自动取一个。更新原来的 PR 时不填' },
      },
      required: ['title', 'body'],
    },
    label: '提交代码',
    icon: 'git',
    risk: 'low',
    target: (a) => (typeof a.branch === 'string' && a.branch ? a.branch : undefined),
    template: () => '把改动整理好，准备提交',
    async run(args, ctx) {
      const title = String(args.title).split('\n')[0].trim().slice(0, 200);
      const prepared = await repos.prepare(ctx.conversation, {
        title,
        body: String(args.body ?? '').trim().slice(0, 20_000),
        branch: typeof args.branch === 'string' ? args.branch : undefined,
      });
      const answer = await ctx.askApproval(repos.describe(prepared));
      if (!answer.approved) {
        return failure('用户没有同意推送', {
          state: answer.state,
          ...(answer.note ? { userSaid: answer.note } : {}),
          note: '改动还在沙箱里，没有推出去。不要换别的办法推。',
        });
      }
      for (let round = 1; ; round++) {
        const out = await repos.deliver(prepared, ctx.signal);
        if (out.needToken && round < MAX_TOKEN_ROUNDS) {
          const token = await askToken(ctx, out.needToken, `${out.error}，填一个能推送的`);
          if (!token) return failure(out.error ?? '', { note: '用户没有填令牌，改动还在沙箱里，没有推出去。' });
          await connections.save({ host: out.needToken, scheme: prepared.repo.scheme, token });
          continue;
        }
        const c = prepared.changes;
        const r = out.repo.request;
        const kind = requestName(out.repo.provider);
        if (out.error) return failure(out.error, { pushed: out.repo.pushed || null, branch: prepared.branch, ...(out.link ? { openItHere: out.link } : {}) });
        return {
          ok: true,
          summary: r ? `${kind} #${r.number}` : `推到了 ${prepared.branch}`,
          content: { ok: true, kind, url: r?.url ?? null, number: r?.number ?? null, branch: prepared.branch, into: out.repo.baseBranch, files: c.files.length, additions: c.additions, deletions: c.deletions, note: '把链接原样给用户。' },
        };
      }
    },
  };

  return [open, changes, deliver];
}
