import type { AgentEvent, AgentStep, ConversationDetail } from '../types/agent';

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
    const err = parsed && typeof parsed === 'object' && 'error' in parsed ? String((parsed as { error: unknown }).error) : '';
    throw new Error(err || `HTTP ${resp.status}`);
  }
  return parsed as T;
}

const enc = encodeURIComponent;

export function getConversation(id: string): Promise<ConversationDetail> {
  return json<ConversationDetail>(`/api/conversations/${enc(id)}`);
}

export function postMessage(
  id: string,
  body: { content: string; harness?: string; model?: string; targetUrl?: string },
): Promise<{ turnId: string; userMessageId: string }> {
  return json(`/api/conversations/${enc(id)}/messages`, { method: 'POST', body: JSON.stringify(body) });
}

export async function stopTurn(turnId: string): Promise<void> {
  await json(`/api/turns/${enc(turnId)}/stop`, { method: 'POST' });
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
