import { computed, ref } from 'vue';
import * as api from '../services/agentApi';
import type { Inbox } from '../types/agent';

/** What the assistant panel shows, across conversations: approvals, background work, memories and schedules. */
export function useInbox() {
  const inbox = ref<Inbox>({ approvals: [], jobs: [], memories: [], schedules: [], titles: {} });
  const error = ref<string | null>(null);
  const pendingCount = computed(() => inbox.value.approvals.filter((a) => a.state === 'pending').length);
  let seq = 0;

  async function refresh(): Promise<void> {
    const mine = ++seq;
    try {
      const next = await api.fetchInbox();
      if (mine === seq) inbox.value = next;
    } catch (err) {
      if (mine === seq) error.value = err instanceof Error ? err.message : '读取失败';
    }
  }

  async function act(run: () => Promise<unknown>): Promise<boolean> {
    error.value = null;
    let ok = true;
    try {
      await run();
    } catch (err) {
      ok = false;
      error.value = err instanceof Error ? err.message : '操作失败';
    }
    await refresh();
    return ok;
  }

  return {
    inbox,
    error,
    pendingCount,
    refresh,
    decide: (id: string, approve: boolean) => act(() => api.decideApproval(id, approve)),
    stopJob: (id: string) => act(() => api.stopJob(id)),
    addMemory: (content: string, scope: string) => act(() => api.addMemory(content, scope)),
    deleteMemory: (id: string) => act(() => api.deleteMemory(id)),
    setScheduleEnabled: (id: string, enabled: boolean) => act(() => api.setScheduleEnabled(id, enabled)),
    runSchedule: (id: string) => act(() => api.runSchedule(id)),
    deleteSchedule: (id: string) => act(() => api.deleteSchedule(id)),
  };
}
