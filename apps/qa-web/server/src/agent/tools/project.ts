// Saved projects: the same repositories, address and notes again, without
// telling them again.
import type { RepoService } from '../git/service.js';
import { projectRepos, type ProjectBook } from '../projects.js';
import type { Conversation } from '../types.js';
import type { ToolDef } from './registry.js';

export function projectTools(deps: { projects: ProjectBook; repos: RepoService; targetUrl(conv: Conversation): string }): ToolDef[] {
  const { projects, repos } = deps;

  const open: ToolDef = {
    name: 'project_open',
    description: '打开一个存过的项目：把它的仓库都拉下来，填好网址。用户说要做哪个项目、而它在“存过的项目”里时用。',
    parameters: { type: 'object', properties: { name: { type: 'string', description: '项目名' } }, required: ['name'] },
    label: '项目',
    icon: 'layers',
    risk: 'low',
    target: (a) => (typeof a.name === 'string' ? a.name : undefined),
    template: (a) => `打开项目${typeof a.name === 'string' ? `“${a.name}”` : ''}`,
    async run(args, ctx) {
      const project = projects.find(String(args.name));
      if (!project) return { ok: false, summary: '没有这个项目', content: { ok: false, error: '没有这个项目', projects: projects.list().map((p) => p.name) } };
      const results = await projects.apply(ctx.conversation, project).opened;
      const list = results.map((r, i) => (r.ok ? { repo: r.repo.path, folder: r.repo.dir, branch: r.repo.baseBranch } : { repo: project.repos[i].path, error: r.error }));
      const failed = results.filter((r) => !r.ok).length;
      return {
        ok: !failed,
        summary: failed ? `${failed} 个仓库没拉下来` : results.length ? `${results.length} 个仓库拉好了` : project.targetUrl,
        content: { ok: !failed, project: project.name, targetUrl: project.targetUrl, notes: project.notes, repos: list, ...(failed ? { note: '没拉下来的用 repo_open 再试一次，需要令牌时它会弹卡片。' } : {}) },
      };
    },
  };

  const save: ToolDef = {
    name: 'project_save',
    description:
      '把这个会话的仓库、网址和说明存成项目，下次新会话直接选。用户要求存的时候用；同名的会被更新。' +
      'notes 写怎么跑起来和项目约定，只写确认过的，不写账号、密码和令牌。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: '项目名，短一点' }, notes: { type: 'string', description: '怎么安装、怎么启动、端口、测试命令、约定。不填就保留原来的' } },
      required: ['name'],
    },
    label: '项目',
    icon: 'layers',
    risk: 'low',
    target: (a) => (typeof a.name === 'string' ? a.name : undefined),
    template: () => '把这一组存成项目',
    async run(args, ctx) {
      const saved = projects.save({ name: args.name, notes: args.notes, repos: projectRepos(repos.ready(ctx.conversation.id)), targetUrl: deps.targetUrl(ctx.conversation) });
      if (typeof saved === 'string') return { ok: false, summary: saved, content: { ok: false, error: saved } };
      projects.link(ctx.conversation, saved);
      return { ok: true, summary: `存好了：${saved.name}`, content: { ok: true, project: saved.name, repos: saved.repos.map((r) => r.path), targetUrl: saved.targetUrl } };
    },
  };

  return [open, save];
}
