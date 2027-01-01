import type {
  HarnessKind,
  HealthResponse,
  QaReport,
  QaSession,
  ReplayOverview,
  ReplayReportView,
  StreamEvent,
  WorkspaceFileEntry,
} from '../types/qa';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await resp.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text };
  }
  if (!resp.ok) {
    const errMsg =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string'
        ? parsed.error
        : `HTTP ${resp.status}`;
    throw new Error(errMsg);
  }
  return parsed as T;
}

export function fetchHealth(): Promise<HealthResponse> {
  return fetchJson<HealthResponse>('/api/health');
}

export async function listSessions(): Promise<QaSession[]> {
  const res = await fetchJson<{ sessions: QaSession[] }>('/api/sessions');
  return res.sessions;
}

export async function createSession(input: {
  title?: string;
  targetUrl?: string;
  harness?: HarnessKind;
  model?: string;
}): Promise<QaSession> {
  const res = await fetchJson<{ session: QaSession }>('/api/sessions', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.session;
}

export async function getSession(sessionId: string): Promise<QaSession> {
  const res = await fetchJson<{ session: QaSession }>(`/api/sessions/${encodeURIComponent(sessionId)}`);
  return res.session;
}

export async function updateSession(
  sessionId: string,
  patch: Partial<Pick<QaSession, 'title' | 'targetUrl' | 'harness' | 'model'>>,
): Promise<QaSession> {
  const res = await fetchJson<{ session: QaSession }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return res.session;
}

export async function deleteSession(sessionId: string): Promise<void> {
  await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

export async function stopSessionRun(sessionId: string): Promise<void> {
  await fetchJson(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST' });
}

export function fetchReport(sessionId: string): Promise<{ report: QaReport | null; artifacts: string[] }> {
  return fetchJson<{ report: QaReport | null; artifacts: string[] }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/report`,
  );
}

export function fetchReplay(sessionId: string, report?: string): Promise<ReplayOverview> {
  const q = report ? `?report=${encodeURIComponent(report)}` : '';
  return fetchJson<ReplayOverview>(`/api/sessions/${encodeURIComponent(sessionId)}/replay${q}`);
}

export interface ReplayRunResult {
  exitCode: number | null;
  stopped: boolean;
  output: string;
  report: ReplayReportView | null;
  overview: ReplayOverview;
}

export function runReplay(
  sessionId: string,
  input: { cases: string[]; repeat: number; mode: 'semantic' | 'interactive'; strict: boolean },
): Promise<ReplayRunResult> {
  return fetchJson<ReplayRunResult>(`/api/sessions/${encodeURIComponent(sessionId)}/replay`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function fetchWorkspaceFiles(sessionId: string): Promise<WorkspaceFileEntry[]> {
  const res = await fetchJson<{ entries: WorkspaceFileEntry[] }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/files`,
  );
  return res.entries;
}

export async function streamChat(
  sessionId: string,
  payload: { prompt: string; harness: HarnessKind; model: string; targetUrl?: string },
  onEvent: (ev: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const resp = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => '');
    let msg = text || `HTTP ${resp.status}`;
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // keep raw text
    }
    throw new Error(msg);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      for (const rawLine of frame.split('\n')) {
        if (!rawLine.startsWith('data:')) continue;
        const jsonText = rawLine.slice(5).trim();
        if (!jsonText) continue;
        try {
          onEvent(JSON.parse(jsonText) as StreamEvent);
        } catch {
          // ignore malformed SSE chunk
        }
      }
    }
  }
}
