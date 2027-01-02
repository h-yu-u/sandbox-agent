// The main agent's tools for code: fetch repositories, look at what changed,
// and hand the change over, across all of them at once. Pushing always asks the user first, here and not
// in the prompt, so no wording can skip it. A missing token is asked for on a
// card and goes to the token store, never to the model or the sub-agent.
import type { GitConnections } from '../git/connections.js';
import { requestName } from '../git/providers.js';
import type { Delivered, Delivery, Repo, RepoChanges, RepoService } from '../git/service.js';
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

/** What changed in every repository, small enough to read. */
export function changesForModel(list: RepoChanges[], withPatch: boolean): Record<string, unknown>[] {
  const changed = list.filter((x) => x.changes?.files.length || x.error);
  const room = { chars: MAX_PATCH_CHARS, files: Math.max(20, Math.floor(80 / Math.max(1, changed.length))) };
  return changed.map(({ repo, changes, error }) => ({ repo: repo.path, ...(changes ? oneForModel(changes, withPatch, room) : { error }) }));
}

function oneForModel(c: Changes, withPatch: boolean, room: { chars: number; files: number }): Record<string, unknown> {
  const patches: string[] = [];
  if (withPatch) {
    for (const f of c.files) {
      if (!f.patch || f.patch.length > room.chars) continue;
      patches.push(f.patch);
      room.chars -= f.patch.length;
    }
  }
  return {
    branch: c.branch,
    additions: c.additions,
    deletions: c.deletions,
    files: c.files.slice(0, room.files).map((f) => `${f.status} ${f.from ? `${f.from} -> ` : ''}${f.path} +${f.additions} -${f.deletions}`),
    fileCount: c.files.length,
    ...(withPatch ? { patch: patches.join(''), patchComplete: patches.length === c.files.length } : {}),
  };
}

/** Told to the sub-agent with every task, once there are repositories. */
export function repoBrief(repos: Repo[]): string {
  const where =
    repos.length === 1
      ? `代码仓库 ${repos[0].path} 已经拉到 ${repos[0].dir}，基于 ${repos[0].baseBranch} 分支。`
      : `这几个代码仓库都已经拉到沙箱里：\n${repos.map((r) => `- ${r.path} 在 ${r.dir}，基于 ${r.baseBranch} 分支`).join('\n')}\n` +
        '只动和任务有关的仓库。一件事要改几个仓库时，先看清它们之间的接口，把路径、字段和错误情况定下来再分别改，两边要对得上。' +
        '能都跑起来就一起跑着验；有一边跑不起来（缺数据库、连不上内部服务）就用 mock 数据验另一边，并在结果里写明哪些没有真的联调过。';
  return (
    where +
    '要改代码时先看仓库里的 README、AGENTS.md、CLAUDE.md 和贡献说明，照项目现有的写法改，只改和任务有关的文件；改完跑相关的测试和类型检查。' +
    '临时文件不要留在仓库里。不要推送，不要改远端地址，也不要找用户要 Git 令牌：推送和开 PR 由主 Agent 在用户同意后做，你不用管。'
  );
}

export function repoTools(deps: { repos: RepoService; connections: GitConnections }): ToolDef[] {
  const { repos, connections } = deps;

  const open: ToolDef = {
    name: 'repo_open',
    description:
      '把一个代码仓库拉到沙箱里，支持 GitHub、GitLab、Gitee 和自建的 Git 服务。要几个仓库（比如前端和后端）就每个调用一次，它们会在同一个沙箱里。' +
      '已经拉过的再调用一次就是更新到最新，带上 branch 就是换分支。' +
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
      // A project may still be on its way.
      if (repos.isMoving(ctx.conversation.id)) await repos.settled(ctx.conversation.id, ctx.signal);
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
    description: '看所有代码仓库里现在有哪些改动：文件、增减行数和 diff，按仓库分开。用户问改了什么，或者提交之前，先用它看一眼。',
    parameters: { type: 'object', properties: {} },
    label: '代码改动',
    icon: 'diff',
    risk: 'low',
    template: () => '看看改了哪些代码',
    async run(_args, ctx) {
      const list = await repos.changes(ctx.conversation);
      if (!list.length) return failure('这个会话还没有代码仓库');
      const changed = list.filter((x) => x.changes?.files.length);
      const sum = (key: 'additions' | 'deletions'): number => changed.reduce((n, x) => n + (x.changes?.[key] ?? 0), 0);
      const files = changed.reduce((n, x) => n + (x.changes?.files.length ?? 0), 0);
      return {
        ok: true,
        summary: changed.length ? `${changed.length > 1 ? `${changed.length} 个仓库，` : ''}${files} 个文件，+${sum('additions')} −${sum('deletions')}` : '没有改动',
        content: { changed: changesForModel(list, true), unchanged: list.filter((x) => x.changes && !x.changes.files.length).map((x) => x.repo.path) },
      };
    },
  };

  const deliver: ToolDef = {
    name: 'repo_deliver',
    description:
      '把改动提交、推到一个新分支并开 PR（GitLab 上是 MR）。几个仓库都有改动时一次就能全交：每个仓库一个 PR，互相带上链接和合并顺序。' +
      '推送前会自动弹一张卡片请用户同意，你不用先调用 ask_approval。同一个分支再调用一次就是把新的改动更新到原来的 PR。只在用户要提交、推送或开 PR 时用。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '提交和 PR 的标题，一行，说清楚改了什么。照仓库已有的习惯写' },
        body: { type: 'string', description: 'PR 的说明：为什么改、改了什么、怎么验证的。没验证过的要写明' },
        branch: { type: 'string', description: '分支名，不填会自动取一个。更新原来的 PR 时不填' },
        repos: {
          type: 'array',
          description: '交哪些仓库，按应该先合的顺序排，一般是被依赖的（比如后端接口）在前。不填就是所有有改动的仓库。各仓库的说明不同时在这里分别写',
          items: {
            type: 'object',
            properties: { name: { type: 'string', description: '仓库，例如 group/repo' }, title: { type: 'string' }, body: { type: 'string' } },
            required: ['name'],
          },
        },
      },
      required: ['title', 'body'],
    },
    label: '提交代码',
    icon: 'git',
    risk: 'low',
    target: (a) => (typeof a.branch === 'string' && a.branch ? a.branch : undefined),
    template: () => '把改动整理好，准备提交',
    async run(args, ctx) {
      const line = (v: unknown): string => String(v ?? '').split('\n')[0].trim().slice(0, 200);
      const text = (v: unknown): string => String(v ?? '').trim().slice(0, 20_000);
      const picked = (Array.isArray(args.repos) ? args.repos : []).flatMap((r: unknown) => {
        const o = typeof r === 'string' ? { name: r } : r && typeof r === 'object' ? (r as Record<string, unknown>) : {};
        return o.name ? [{ name: String(o.name), ...('title' in o && o.title ? { title: line(o.title) } : {}), ...('body' in o && o.body ? { body: text(o.body) } : {}) }] : [];
      });
      const prepared = await repos.prepare(ctx.conversation, {
        title: line(args.title),
        body: text(args.body),
        branch: typeof args.branch === 'string' ? args.branch : undefined,
        ...(picked.length ? { repos: picked } : {}),
      });
      const answer = await ctx.askApproval(repos.describe(prepared));
      if (!answer.approved) {
        return failure('用户没有同意推送', {
          state: answer.state,
          ...(answer.note ? { userSaid: answer.note } : {}),
          note: '改动还在沙箱里，没有推出去。不要换别的办法推。',
        });
      }
      const done: { delivery: Delivery; out: Delivered }[] = [];
      for (const delivery of prepared) done.push({ delivery, out: await send(delivery, ctx) });
      await repos.link(done);
      const results = done.map(({ delivery, out }) => {
        const c = delivery.changes;
        const r = out.repo.request;
        return {
          repo: out.repo.path,
          ...(out.error ? { error: out.error, pushed: out.repo.pushed === delivery.branch } : { kind: requestName(out.repo.provider), url: r?.url ?? null, number: r?.number ?? null, into: out.repo.baseBranch }),
          branch: delivery.branch,
          ...(out.link ? { openItHere: out.link } : {}),
          files: c.files.length,
          additions: c.additions,
          deletions: c.deletions,
        };
      });
      const broken = done.filter((d) => d.out.error);
      const names = done.filter((d) => !d.out.error).map(({ out }) => (out.repo.request ? `${requestName(out.repo.provider)} #${out.repo.request.number}` : out.repo.path));
      return {
        ok: !broken.length,
        summary: [names.join('、'), ...broken.map((d) => (done.length > 1 ? `${d.out.repo.path}：${d.out.error}` : (d.out.error ?? '')))].filter(Boolean).join('；'),
        content: {
          ok: !broken.length,
          results,
          note: broken.length ? '哪些推上去了、哪些没有，要分开说清楚。改动都还在沙箱里。链接原样给用户。' : done.length > 1 ? '把链接原样给用户，并说先合哪个。' : '把链接原样给用户。',
        },
      };
    },
  };

  /** Pushes one repository, asking for a token that may push when the saved one may not. */
  async function send(delivery: Delivery, ctx: ToolContext): Promise<Delivered> {
    for (let round = 1; ; round++) {
      const out = await repos.deliver(delivery, ctx.signal);
      if (!out.needToken || round >= MAX_TOKEN_ROUNDS) return out;
      const token = await askToken(ctx, out.needToken, `${out.error}，填一个能推送的`);
      if (!token) return { ...out, error: `${out.error}，用户没有填` };
      await connections.save({ host: out.needToken, scheme: delivery.repo.scheme, token });
    }
  }

  return [open, changes, deliver];
}
