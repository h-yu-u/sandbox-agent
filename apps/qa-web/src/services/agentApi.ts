import type { AgentEvent, AgentStep, Approval, Attachment, ConversationDetail, GitConnection, Inbox, Memory, Project, Repo, RepoChanges, Schedule, Spec } from '../types/agent';

/** What the server answered instead. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
  }
}

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...init,
    headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...(init?.headers ?? {}) },
  });
  const text = await resp.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: text };
  }
  if (!resp.ok) {
    const body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    throw new ApiError('error' in body ? String(body.error) : `HTTP ${resp.status}`, body);
  }
  return parsed as T;
}

const enc = encodeURIComponent;

export function getConversation(id: string): Promise<ConversationDetail> {
  return json<ConversationDetail>(`/api/conversations/${enc(id)}`);
}

export function postMessage(
  id: string,
  body: { content: string; clientId: string; attachments?: string[]; harness?: string; model?: string; targetUrl?: string },
): Promise<{ turnId: string; userMessageId: string; interjected: boolean }> {
  return json(`/api/conversations/${enc(id)}/messages`, { method: 'POST', body: JSON.stringify(body) });
}

/** Puts a file into the conversation's sandbox. The body is the file itself. */
export async function uploadFile(conversationId: string, name: string, file: Blob, signal?: AbortSignal): Promise<Attachment> {
  const res = await json<{ file: Attachment }>(`/api/conversations/${enc(conversationId)}/files?name=${enc(name)}`, {
    method: 'POST',
    body: file,
    headers: { 'Content-Type': 'application/octet-stream' },
    signal,
  });
  return res.file;
}

/** Takes back a file that was not sent with a message. */
export async function removeFile(conversationId: string, fileId: string): Promise<void> {
  await json(`/api/conversations/${enc(conversationId)}/files/${enc(fileId)}`, { method: 'DELETE' });
}

export const fileUrl = (conversationId: string, fileId: string): string => `/api/conversations/${enc(conversationId)}/files/${enc(fileId)}`;

export async function stopTurn(turnId: string): Promise<void> {
  await json(`/api/turns/${enc(turnId)}/stop`, { method: 'POST' });
}

export async function sendToBackground(turnId: string): Promise<boolean> {
  return (await json<{ moved: boolean }>(`/api/turns/${enc(turnId)}/background`, { method: 'POST' })).moved;
}

export function fetchInbox(): Promise<Inbox> {
  return json<Inbox>('/api/inbox');
}

export async function decideApproval(id: string, approve: boolean, note = ''): Promise<Approval> {
  const res = await json<{ approval: Approval }>(`/api/approvals/${enc(id)}`, {
    method: 'POST',
    body: JSON.stringify({ decision: approve ? 'approve' : 'deny', note }),
  });
  return res.approval;
}

/** What the user does with a form: fill it in, skip it, or do it in the live browser. */
export type InputAnswer = { decision: 'fill'; values: Record<string, string> } | { decision: 'deny' | 'manual' };

export async function answerInput(id: string, answer: InputAnswer): Promise<void> {
  await json(`/api/approvals/${enc(id)}`, { method: 'POST', body: JSON.stringify(answer) });
}

export interface OpenRepoInput {
  url: string;
  branch?: string;
  /** Saved for the host once it has worked. */
  token?: string;
  username?: string;
}

/** Fetches a repository into the conversation's sandbox, or updates it when it is there. */
export function openRepo(conversationId: string, input: OpenRepoInput): Promise<{ repo: Repo; note: string }> {
  return json(`/api/conversations/${enc(conversationId)}/repos`, { method: 'POST', body: JSON.stringify(input) });
}

export async function removeRepo(conversationId: string, repoId: string): Promise<void> {
  await json(`/api/conversations/${enc(conversationId)}/repos/${enc(repoId)}`, { method: 'DELETE' });
}

export async function fetchProjects(): Promise<Project[]> {
  return (await json<{ projects: Project[] }>('/api/projects')).projects;
}

/** Saves a project; one of the same name is replaced. `conversationId` becomes part of it. */
export async function saveProject(input: { name: string; notes: string; targetUrl: string; repos: { url: string; branch: string }[]; conversationId?: string }): Promise<Project> {
  return (await json<{ project: Project }>('/api/projects', { method: 'POST', body: JSON.stringify(input) })).project;
}

export async function deleteProject(id: string): Promise<void> {
  await json(`/api/projects/${enc(id)}`, { method: 'DELETE' });
}

/** Sets a conversation up from a project. The repositories follow as events. */
export async function applyProject(conversationId: string, projectId: string): Promise<Project> {
  return (await json<{ project: Project }>(`/api/conversations/${enc(conversationId)}/project`, { method: 'POST', body: JSON.stringify({ projectId }) })).project;
}

/** Agrees to the plan. The answer holds what to say in the chat, which is what starts the work. */
export function agreeSpec(conversationId: string, answers: Record<string, string>): Promise<{ spec: Spec; message: string }> {
  return json(`/api/conversations/${enc(conversationId)}/spec`, { method: 'POST', body: JSON.stringify({ answers }) });
}

export async function dropSpec(conversationId: string): Promise<void> {
  await json(`/api/conversations/${enc(conversationId)}/spec`, { method: 'DELETE' });
}

export async function fetchChanges(conversationId: string): Promise<RepoChanges[]> {
  return (await json<{ changes: RepoChanges[] }>(`/api/conversations/${enc(conversationId)}/changes`)).changes;
}

export async function fetchGitConnections(): Promise<GitConnection[]> {
  return (await json<{ connections: GitConnection[] }>('/api/git/connections')).connections;
}

export async function deleteGitConnection(id: string): Promise<void> {
  await json(`/api/git/connections/${enc(id)}`, { method: 'DELETE' });
}

export async function stopJob(id: string): Promise<void> {
  await json(`/api/jobs/${enc(id)}/stop`, { method: 'POST' });
}

export async function addMemory(content: string, scope: string): Promise<Memory> {
  return (await json<{ memory: Memory }>('/api/memory', { method: 'POST', body: JSON.stringify({ content, scope }) })).memory;
}

export async function deleteMemory(id: string): Promise<void> {
  await json(`/api/memory/${enc(id)}`, { method: 'DELETE' });
}

export async function setScheduleEnabled(id: string, enabled: boolean): Promise<Schedule> {
  return (await json<{ schedule: Schedule }>(`/api/schedules/${enc(id)}`, { method: 'PATCH', body: JSON.stringify({ enabled }) })).schedule;
}

export async function runSchedule(id: string): Promise<boolean> {
  return (await json<{ started: boolean }>(`/api/schedules/${enc(id)}/run`, { method: 'POST' })).started;
}

export async function deleteSchedule(id: string): Promise<void> {
  await json(`/api/schedules/${enc(id)}`, { method: 'DELETE' });
}

export async function fetchSteps(turnId: string): Promise<AgentStep[]> {
  const res = await json<{ steps: AgentStep[] }>(`/api/turns/${enc(turnId)}/steps`);
  return res.steps;
}

/**
 * Opens the conversation's event stream from `after` (the lastEventId of the
 * detail just loaded), so nothing between the load and the stream is lost.
 * EventSource reconnects by itself and resumes with Last-Event-ID.
 */
export function openEvents(id: string, after: string, onEvent: (ev: AgentEvent) => void): EventSource {
  const es = new EventSource(`/api/conversations/${enc(id)}/events?after=${enc(after)}`);
  es.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(msg.data) as AgentEvent);
    } catch {
      // ignore a malformed frame
    }
  };
  return es;
}
