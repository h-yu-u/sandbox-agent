// Projects: a set of repositories, how to run them and where the page is,
// saved once and picked for a new conversation. They belong to the
// workspace, not to a conversation, and never hold a credential.
import crypto from 'node:crypto';
import type { Repo } from './git/service.js';
import { MAX_REPOS, type OpenRepo, type OpenResult } from './git/service.js';
import { isBranchName, parseRepoUrl } from './git/url.js';
import type { AgentStore } from './store.js';
import type { Conversation, Project, ProjectRepo } from './types.js';

const MAX_PROJECTS = 100;
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export interface ProjectInput {
  name?: unknown;
  repos?: unknown;
  targetUrl?: unknown;
  /** Left out: what an older project of this name says stays. */
  notes?: unknown;
}

export interface ProjectDeps {
  store: AgentStore;
  /** Fetches several repositories, one after another. */
  openAll(conv: Conversation, list: OpenRepo[]): Promise<OpenResult[]>;
  setTargetUrl(conv: Conversation, url: string): void;
  onChange?(project: Project, conversationId: string): void;
}

export class ProjectBook {
  constructor(private readonly deps: ProjectDeps) {}

  list(): Project[] {
    return this.deps.store.listProjects();
  }

  find(name: string): Project | null {
    const n = name.trim().toLowerCase();
    return this.list().find((p) => p.id === name || p.name.toLowerCase() === n) ?? null;
  }

  /** The project a conversation was started from, or saved as. */
  of(conversationId: string): Project | null {
    const id = this.deps.store.getConversation(conversationId)?.projectId;
    return id ? (this.list().find((p) => p.id === id) ?? null) : null;
  }

  /** Saves a project; one of the same name is replaced. A string says what is wrong. */
  save(input: ProjectInput): Project | string {
    const name = text(input.name, 60);
    if (!name) return '给项目起个名字';
    const repos: ProjectRepo[] = [];
    for (const r of Array.isArray(input.repos) ? input.repos : []) {
      const given = (r ?? {}) as Record<string, unknown>;
      const ref = parseRepoUrl(text(given.url, 500));
      if ('error' in ref) return ref.error;
      const branch = text(given.branch, 200) || ref.branch || '';
      if (branch && !isBranchName(branch)) return `“${branch}”不是合法的分支名`;
      // The address without credentials, if it came with any.
      if (!repos.some((x) => x.url === ref.url)) repos.push({ url: ref.url, path: ref.path, branch });
    }
    if (repos.length > MAX_REPOS) return `一个项目最多 ${MAX_REPOS} 个仓库`;
    const targetUrl = text(input.targetUrl, 2000);
    if (targetUrl && !/^https?:\/\/\S+$/i.test(targetUrl)) return '网址要以 http:// 或 https:// 开头';
    if (!repos.length && !targetUrl) return '项目里至少要有一个仓库或者一个网址';
    const before = this.find(name);
    if (!before && this.list().length >= MAX_PROJECTS) return `最多存 ${MAX_PROJECTS} 个项目`;
    const now = new Date().toISOString();
    const project: Project = {
      id: before?.id ?? `proj_${crypto.randomBytes(6).toString('hex')}`,
      name,
      repos,
      targetUrl,
      notes: input.notes === undefined ? (before?.notes ?? '') : text(input.notes, 4000),
      createdAt: before?.createdAt ?? now,
      updatedAt: now,
    };
    this.deps.store.saveProject(project);
    return project;
  }

  remove(id: string): boolean {
    return this.deps.store.deleteProject(id);
  }

  /** Says which project a conversation belongs to, without fetching anything. */
  link(conv: Conversation, project: Project): void {
    this.deps.store.updateConversation(conv.id, { projectId: project.id });
    this.deps.onChange?.(project, conv.id);
  }

  /** Sets a conversation up from a project. `opened` is settled when its code is there, or could not be fetched. */
  apply(conv: Conversation, project: Project): { opened: Promise<OpenResult[]> } {
    if (project.targetUrl) this.deps.setTargetUrl(conv, project.targetUrl);
    this.link(conv, project);
    return { opened: project.repos.length ? this.deps.openAll(conv, project.repos.map((r) => ({ url: r.url, branch: r.branch || undefined, keep: true }))) : Promise.resolve([]) };
  }
}

/** What to save a conversation's repositories as. */
export function projectRepos(repos: Repo[]): { url: string; branch: string }[] {
  return repos.map((r) => ({ url: r.url, branch: r.baseBranch }));
}

/** Told to the sub-agent: what the user wrote down about running it. */
export function projectBrief(project: Project): string {
  return project.notes ? `用户给项目“${project.name}”写的说明（怎么跑起来、有什么约定），先照它来，和仓库里的不一致就在结果里说：\n${project.notes}` : '';
}
