// Repository addresses, as people paste them: https, git@host:path, ssh://,
// a link to a branch page, or owner/repo for GitHub. Everything is turned
// into the HTTPS address, because access goes by token.

export interface RepoRef {
  scheme: 'https' | 'http';
  /** Host, with the port when there is one. */
  host: string;
  /** owner/repo, or group/subgroup/repo on GitLab. */
  path: string;
  /** The last part of the path. */
  name: string;
  /** What git clones, without credentials. */
  url: string;
  /** The branch the link pointed at. */
  branch?: string;
  /** Credentials that were part of the pasted address. */
  credential?: { username: string; token: string };
}

const HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i;
const SEGMENT = /^[\w.~%+-]+$/;
/** Pages of a repository that may follow its path in a link. */
const PAGE = new Set(['tree', 'blob', 'pull', 'pulls', 'issues', 'commit', 'commits', 'branches', 'merge_requests', 'src', 'releases', 'actions']);

export function parseRepoUrl(raw: string): RepoRef | { error: string } {
  const text = raw.trim();
  const bad = { error: '仓库地址看不懂，填 https://主机/组/仓库 这样的地址' };
  if (!text || text.length > 500 || /\s/.test(text)) return bad;

  let scheme: 'https' | 'http' = 'https';
  let host = '';
  let rest = '';
  let credential: RepoRef['credential'];
  const scp = /^(?:[\w.-]+@)([\w.-]+):(?!\/\/)(.+)$/.exec(text);
  if (scp) {
    [, host, rest] = scp;
  } else if (/^[a-z]+:\/\//i.test(text)) {
    let u: URL;
    try {
      u = new URL(text);
    } catch {
      return bad;
    }
    if (u.protocol === 'ssh:' || u.protocol === 'git:') host = u.hostname;
    else if (u.protocol === 'https:' || u.protocol === 'http:') host = u.host;
    else return bad;
    if (u.protocol === 'http:') scheme = 'http';
    if (u.protocol.startsWith('http') && (u.password || u.username)) {
      const username = decodeURIComponent(u.username);
      const password = decodeURIComponent(u.password);
      credential = password ? { username, token: password } : { username: '', token: username };
    }
    rest = u.pathname;
  } else {
    const parts = text.split('/');
    if (parts.length === 2 && !/[.:]/.test(parts[0])) {
      host = 'github.com';
      rest = text;
    } else {
      host = parts[0];
      rest = parts.slice(1).join('/');
    }
  }
  host = host.toLowerCase();
  if (!HOST.test(host)) return bad;

  let segments = rest.split('/').filter(Boolean);
  let branch: string | undefined;
  const cut = segments.findIndex((seg, i) => i >= 2 && (seg === '-' || PAGE.has(seg)));
  if (cut > 0) {
    let page = segments.slice(cut);
    segments = segments.slice(0, cut);
    if (page[0] === '-') page = page.slice(1);
    // GitHub, GitLab and Gitee: /tree/<branch>; Gitea: /src/branch/<branch>.
    const at = page[0] === 'tree' ? 1 : page[0] === 'src' && page[1] === 'branch' ? 2 : 0;
    const named = at ? decodeURIComponent(page.slice(at).join('/')) : '';
    if (named && isBranchName(named)) branch = named;
  }
  if (segments.length) segments[segments.length - 1] = segments[segments.length - 1].replace(/\.git$/i, '');
  if (segments.length < 2 || segments.some((seg) => !SEGMENT.test(seg) || /^\.+$/.test(seg) || seg.startsWith('-'))) return bad;
  const path = segments.join('/');
  return {
    scheme,
    host,
    path,
    name: segments[segments.length - 1],
    url: `${scheme}://${host}/${path}.git`,
    ...(branch ? { branch } : {}),
    ...(credential?.token ? { credential } : {}),
  };
}

/** The rules of `git check-ref-format --branch` that matter here. */
export function isBranchName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 200 &&
    !/[\s~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|\/\/|\/\.|\.lock(\/|$)/.test(name) &&
    !/^[-/.]|[/.]$/.test(name) &&
    name !== '@' &&
    name !== 'HEAD'
  );
}

/** A branch name for a change, e.g. agent/fix-cart-0102-1830. */
export function workBranch(title: string, now = new Date()): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  const two = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
  return `agent/${slug ? `${slug}-` : ''}${stamp}`;
}
