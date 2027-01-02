// The few API calls that differ between Git hosts: who a token belongs to,
// and opening a pull request (a merge request on GitLab). Cloning and pushing
// are plain Git and work everywhere; a host this file does not know only
// loses the automatic pull request.

export type GitProvider = 'github' | 'gitlab' | 'gitee' | 'gitcode' | 'gitea' | 'other';

export const PROVIDERS: readonly GitProvider[] = ['github', 'gitlab', 'gitee', 'gitcode', 'gitea', 'other'];

export interface GitHost {
  provider: GitProvider;
  scheme: 'https' | 'http';
  host: string;
  token: string;
}

export interface ChangeRequest {
  url: string;
  number: number;
}

const TIMEOUT_MS = 15_000;

const KNOWN: Record<string, GitProvider> = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
  'gitee.com': 'gitee',
  'gitcode.com': 'gitcode',
  'gitea.com': 'gitea',
  'codeberg.org': 'gitea',
};

export function requestName(provider: GitProvider): 'PR' | 'MR' {
  return provider === 'gitlab' ? 'MR' : 'PR';
}

function apiBase(h: Pick<GitHost, 'provider' | 'scheme' | 'host'>): string {
  switch (h.provider) {
    case 'github':
      return h.host === 'github.com' ? 'https://api.github.com' : `${h.scheme}://${h.host}/api/v3`;
    case 'gitlab':
      return `${h.scheme}://${h.host}/api/v4`;
    case 'gitee':
      return `${h.scheme}://${h.host}/api/v5`;
    case 'gitcode':
      return h.host === 'gitcode.com' ? 'https://api.gitcode.com/api/v5' : `${h.scheme}://${h.host}/api/v5`;
    case 'gitea':
      return `${h.scheme}://${h.host}/api/v1`;
    case 'other':
      return '';
  }
}

interface Reply {
  status: number;
  body: unknown;
}

async function call(h: GitHost, method: string, path: string, body?: Record<string, unknown>): Promise<Reply> {
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'sandbox-agent' };
  if (h.provider === 'gitlab') headers['PRIVATE-TOKEN'] = h.token;
  else if (h.provider === 'gitea') headers.Authorization = `token ${h.token}`;
  else headers.Authorization = `Bearer ${h.token}`;
  let payload = body;
  if (h.provider === 'gitee' || h.provider === 'gitcode') {
    // These two document the token as a parameter, GitCode always in the address.
    if (body && h.provider === 'gitee') payload = { ...body, access_token: h.token };
    else path += `${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(h.token)}`;
  }
  const resp = await fetch(apiBase(h) + path, {
    method,
    headers: { ...headers, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
    // A redirect would carry the token to an address the user did not enter.
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await resp.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // an error page
  }
  return { status: resp.status, body: parsed };
}

function field(v: unknown, ...keys: string[]): unknown {
  let cur = v;
  for (const k of keys) cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[k] : undefined;
  return cur;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function reason(r: Reply): string {
  const errors = field(r.body, 'errors');
  const first = Array.isArray(errors) ? str(field(errors[0], 'message')) : '';
  const msg = field(r.body, 'message');
  const said = first || (Array.isArray(msg) ? msg.map(String).join('；') : str(msg)) || str(field(r.body, 'error_message')) || str(field(r.body, 'error'));
  return `${said || '没有说明原因'}（${r.status}）`.slice(0, 300);
}

/** Works out what runs on a host by its name, or by which API answers. */
export async function detectProvider(scheme: 'https' | 'http', host: string): Promise<GitProvider> {
  const known = KNOWN[host];
  if (known) return known;
  // Without the token: nobody has said yet what this host is.
  const answers = async (path: string, ok: (r: Response, text: string) => boolean): Promise<boolean> => {
    try {
      const r = await fetch(`${scheme}://${host}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
      return ok(r, await r.text());
    } catch {
      return false;
    }
  };
  const [gitlab, gitea, github] = await Promise.all([
    answers('/api/v4/version', (r, t) => r.status === 401 && t.includes('"message"')),
    answers('/api/v1/version', (r, t) => r.status === 200 && t.includes('"version"')),
    answers('/api/v3/meta', (r) => r.headers.has('x-github-request-id') || r.headers.has('x-github-enterprise-version')),
  ]);
  return gitlab ? 'gitlab' : gitea ? 'gitea' : github ? 'github' : 'other';
}

/** Whose token it is. Null when the host has no API here, or does not say. */
export async function whoami(h: GitHost): Promise<{ login: string; name: string; email: string } | null> {
  if (h.provider === 'other') return null;
  try {
    const r = await call(h, 'GET', '/user');
    if (r.status !== 200) return null;
    const login = str(field(r.body, 'login')) || str(field(r.body, 'username'));
    if (!login) return null;
    const id = field(r.body, 'id');
    const email =
      str(field(r.body, 'email')) ||
      str(field(r.body, 'commit_email')) ||
      (h.host === 'github.com' ? `${String(id)}+${login}@users.noreply.github.com` : '');
    return { login, name: str(field(r.body, 'name')) || login, email };
  } catch {
    return null;
  }
}

function request(v: unknown): ChangeRequest | null {
  const url = str(field(v, 'html_url')) || str(field(v, 'web_url'));
  const number = Number(field(v, 'number') ?? field(v, 'iid'));
  return /^https?:\/\//.test(url) && Number.isFinite(number) ? { url, number } : null;
}

export interface OpenRequestInput {
  /** owner/repo */
  path: string;
  title: string;
  body: string;
  /** The branch with the change, and the one it goes into. */
  head: string;
  base: string;
}

function requestsAt(h: GitHost, path: string): string {
  return h.provider === 'gitlab' ? `/projects/${encodeURIComponent(path)}/merge_requests` : `/repos/${path}/pulls`;
}

/** Opens a pull request, or finds the one that is already open for the branch. `created` tells which. */
export async function openRequest(h: GitHost, input: OpenRequestInput): Promise<(ChangeRequest & { created: boolean }) | { error: string }> {
  if (h.provider === 'other') return { error: '不认识这个 Git 服务的接口' };
  const gitlab = h.provider === 'gitlab';
  const at = requestsAt(h, input.path);
  try {
    const owner = input.path.split('/')[0];
    const query = gitlab
      ? `?state=opened&source_branch=${encodeURIComponent(input.head)}`
      : `?state=open&head=${encodeURIComponent(h.provider === 'github' ? `${owner}:${input.head}` : input.head)}`;
    const open = await call(h, 'GET', at + query);
    if (open.status === 200 && Array.isArray(open.body)) {
      const mine = open.body.find((r) => (str(field(r, 'head', 'ref')) || str(field(r, 'source_branch'))) === input.head);
      const found = mine ? request(mine) : null;
      if (found) return { ...found, created: false };
    }
    const made = await call(
      h,
      'POST',
      at,
      gitlab
        ? { title: input.title, description: input.body, source_branch: input.head, target_branch: input.base }
        : { title: input.title, body: input.body, head: input.head, base: input.base },
    );
    const done = made.status >= 200 && made.status < 300 ? request(made.body) : null;
    return done ? { ...done, created: true } : { error: reason(made) };
  } catch (err) {
    return { error: err instanceof Error && err.name === 'TimeoutError' ? '等了 15 秒没有回应' : `连不上 ${h.host}` };
  }
}

/** Changes the description of a request. False when the host did not take it. */
export async function describeRequest(h: GitHost, input: { path: string; number: number; body: string }): Promise<boolean> {
  if (h.provider === 'other') return false;
  const at = `${requestsAt(h, input.path)}/${input.number}`;
  try {
    const r = await (h.provider === 'gitlab' ? call(h, 'PUT', at, { description: input.body }) : call(h, 'PATCH', at, { body: input.body }));
    return r.status >= 200 && r.status < 300;
  } catch {
    return false;
  }
}
