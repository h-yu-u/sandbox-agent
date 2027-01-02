// Git tokens, one per host. A token is encrypted when stored, is used only
// by this server and for the seconds a clone or push takes, and never goes
// out through the API, a prompt or a log.
import crypto from 'node:crypto';
import type { AgentStore } from '../store.js';
import { detectProvider, whoami, type GitHost, type GitProvider } from './providers.js';
import type { SecretBox } from './secrets.js';

/** A saved token as the UI sees it. */
export interface GitConnection {
  id: string;
  host: string;
  scheme: 'https' | 'http';
  provider: GitProvider;
  /** The user name sent with the token. Most hosts accept any. */
  username: string;
  /** Whose token it is, when the host says so. */
  account: string;
  authorName: string;
  authorEmail: string;
  createdAt: string;
}

export interface SaveConnection {
  host: string;
  scheme: 'https' | 'http';
  token: string;
  username?: string;
  provider?: GitProvider;
  authorName?: string;
  authorEmail?: string;
}

export const DEFAULT_USERNAME = 'oauth2';

export class GitConnections {
  constructor(
    private readonly store: AgentStore,
    private readonly box: SecretBox,
    private readonly lookup: { detect: typeof detectProvider; whoami: typeof whoami } = { detect: detectProvider, whoami },
  ) {}

  list(): GitConnection[] {
    return this.store.listGitConnections().map((c) => c.connection);
  }

  find(host: string): GitConnection | null {
    return this.list().find((c) => c.host === host) ?? null;
  }

  /** The token for a host. Null when there is none, or it was sealed with a key that is gone. */
  token(host: string): string | null {
    const row = this.store.listGitConnections().find((c) => c.connection.host === host);
    return row ? this.box.open(row.sealed) : null;
  }

  /** The token and where to use it. Not over http when it was given for https: it would travel in the clear. */
  access(host: string, scheme: 'https' | 'http'): (GitHost & { connection: GitConnection }) | null {
    const connection = this.find(host);
    if (connection?.scheme === 'https' && scheme === 'http') return null;
    const token = this.token(host);
    return connection && token ? { provider: connection.provider, scheme: connection.scheme, host, token, connection } : null;
  }

  /** Saves a token, in place of the one the host had. */
  async save(input: SaveConnection): Promise<GitConnection> {
    const before = this.find(input.host);
    const provider = input.provider ?? (before && before.provider !== 'other' ? before.provider : await this.lookup.detect(input.scheme, input.host));
    const who = await this.lookup.whoami({ provider, scheme: input.scheme, host: input.host, token: input.token });
    const connection: GitConnection = {
      id: before?.id ?? `git_${crypto.randomBytes(6).toString('hex')}`,
      host: input.host,
      scheme: input.scheme,
      provider,
      username: input.username?.trim() || before?.username || DEFAULT_USERNAME,
      account: who?.login ?? '',
      authorName: input.authorName?.trim() || who?.name || before?.authorName || '',
      authorEmail: input.authorEmail?.trim() || who?.email || before?.authorEmail || '',
      createdAt: before?.createdAt ?? new Date().toISOString(),
    };
    this.store.saveGitConnection(connection, this.box.seal(input.token));
    return connection;
  }

  remove(id: string): boolean {
    return this.store.deleteGitConnection(id);
  }
}
