<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import * as api from '../services/agentApi';
import type { GitConnection, Repo } from '../types/agent';
import AgentIcon from './AgentIcon.vue';

// The code repositories of this conversation: any Git server, by address,
// and as many as the work needs. A token is asked for when a host wants one;
// it goes to the server once and does not come back.
const props = defineProps<{
  repos: Repo[];
  busy: boolean;
  /** Fetches one. Starts a conversation first when there is none. */
  open: (input: api.OpenRepoInput) => Promise<string>;
}>();
const emit = defineEmits<{ remove: [id: string]; close: [] }>();

/** The row, or the form, something is going on in. */
const NEW = 'new';
interface Said {
  error?: string;
  note?: string;
  /** The host that asked for a token. */
  wantsToken?: string;
}

const form = ref({ url: '', branch: '', token: '', username: '' });
const adding = ref(!props.repos.length);
const more = ref(false);
const working = ref('');
const said = ref<Record<string, Said>>({});
const tokens = ref<Record<string, string>>({});
const connections = ref<GitConnection[]>([]);
const panel = ref<HTMLElement | null>(null);
const urlBox = ref<HTMLInputElement | null>(null);

const pulling = computed(() => !!working.value || props.repos.some((r) => r.state === 'cloning'));
const wantsToken = (id: string, r?: Repo): string => said.value[id]?.wantsToken ?? (r?.state === 'error' ? (r.needToken ?? '') : '');
const problem = (r: Repo): string => said.value[r.id]?.error ?? (r.state === 'error' ? r.error : '');

async function loadConnections(): Promise<void> {
  connections.value = await api.fetchGitConnections().catch(() => []);
}

async function run(id: string, input: api.OpenRepoInput): Promise<boolean> {
  if (working.value) return false;
  working.value = id;
  said.value = { ...said.value, [id]: {} };
  try {
    const note = await props.open(input);
    said.value = { ...said.value, [id]: { note } };
    tokens.value = { ...tokens.value, [id]: '' };
    void loadConnections();
    return true;
  } catch (err) {
    const wants = err instanceof api.ApiError && typeof err.body.needToken === 'string' ? err.body.needToken : '';
    said.value = { ...said.value, [id]: { error: err instanceof Error ? err.message : '没拉下来，再试一次', wantsToken: wants } };
    if (wants) {
      tokens.value = { ...tokens.value, [id]: '' };
      form.value.token = '';
      // The box is there, and not disabled any more, after the next render.
      void nextTick(() => panel.value?.querySelector<HTMLInputElement>(`[data-token="${id}"]`)?.focus());
    }
    return false;
  } finally {
    working.value = '';
  }
}

async function submit(): Promise<void> {
  const f = form.value;
  if (!f.url.trim()) return;
  const before = new Set(props.repos.map((r) => r.id));
  if (!(await run(NEW, { url: f.url, branch: f.branch || undefined, token: f.token || undefined, username: f.username || undefined }))) return;
  form.value = { url: '', branch: '', token: '', username: '' };
  more.value = false;
  adding.value = false;
  await nextTick();
  // What was said belongs to the row that came of it.
  const row = props.repos.find((r) => !before.has(r.id));
  said.value = { ...said.value, [NEW]: {}, ...(row ? { [row.id]: { note: said.value[NEW]?.note } } : {}) };
}

/** Brings one that is here up to date, or tries again. */
function update(r: Repo): void {
  void run(r.id, { url: r.url, token: tokens.value[r.id] || undefined });
}

function startAdding(): void {
  adding.value = true;
  said.value = { ...said.value, [NEW]: {} };
  void nextTick(() => urlBox.value?.focus());
}

async function forget(c: GitConnection): Promise<void> {
  if (!window.confirm(`删除 ${c.host} 的访问令牌？以后拉代码和推送要重新填。`)) return;
  try {
    await api.deleteGitConnection(c.id);
    connections.value = connections.value.filter((x) => x.id !== c.id);
  } catch (err) {
    said.value = { ...said.value, [NEW]: { error: err instanceof Error ? err.message : '没删掉，再试一次' } };
  }
}

// A project brought its own: the empty form is in the way then.
watch(
  () => props.repos.length,
  (now, before) => {
    if (now > before && !working.value && !form.value.url) adding.value = false;
  },
);

onMounted(() => {
  void loadConnections();
  if (adding.value) urlBox.value?.focus();
});
</script>

<template>
  <section ref="panel" class="repo-panel" aria-label="代码仓库">
    <header class="repo-head">
      <h2>代码仓库</h2>
      <button type="button" class="repo-close" aria-label="收起" @click="emit('close')"><AgentIcon name="x" :size="14" /></button>
    </header>

    <ul v-if="repos.length" class="repo-list">
      <li v-for="r in repos" :key="r.id" class="repo-row" :class="r.state">
        <div class="repo-main">
          <p class="repo-name">{{ r.path }}</p>
          <p class="repo-sub">
            {{ r.host }}<template v-if="r.baseBranch"> · {{ r.baseBranch }}</template>
            <template v-if="r.request">
              · <a class="text-link" :href="r.request.url" target="_blank" rel="noopener noreferrer">{{ r.request.kind }} #{{ r.request.number }} ↗</a>
            </template>
            <template v-else-if="r.pushed"> · 已推到 {{ r.pushed }}</template>
          </p>
        </div>
        <div class="repo-actions">
          <span v-if="r.state === 'cloning'" class="repo-state">正在拉{{ r.progress ? ` ${r.progress}%` : '…' }}</span>
          <button v-else type="button" class="btn-ghost small" :disabled="pulling || busy" @click="update(r)">
            {{ working === r.id ? '更新中…' : r.state === 'error' ? '再试一次' : '拉最新' }}
          </button>
          <button
            type="button"
            class="btn-ghost danger small"
            :disabled="pulling || busy"
            :aria-label="`移除 ${r.path}`"
            title="只是不再关联，沙箱里的文件还在"
            @click="emit('remove', r.id)"
          >
            移除
          </button>
        </div>
        <label v-if="wantsToken(r.id, r)" class="repo-field repo-wide">
          <span>{{ wantsToken(r.id, r) }} 的访问令牌</span>
          <input v-model="tokens[r.id]" :data-token="r.id" class="repo-box" type="password" autocomplete="new-password" maxlength="2000" :disabled="pulling" @keydown.enter.prevent="update(r)" />
        </label>
        <p v-if="problem(r)" class="repo-error repo-wide" role="alert">{{ problem(r) }}</p>
        <p v-else-if="said[r.id]?.note" class="repo-note repo-wide" role="status">{{ said[r.id]?.note }}</p>
      </li>
    </ul>

    <button v-if="!adding && repos.length" type="button" class="repo-add" :disabled="pulling || busy" @click="startAdding">+ 再加一个仓库</button>
    <form v-else class="repo-form" autocomplete="off" @submit.prevent="submit">
      <label class="repo-field">
        <span>仓库地址</span>
        <input
          ref="urlBox"
          v-model="form.url"
          class="repo-box"
          type="text"
          inputmode="url"
          placeholder="https://主机/组/仓库"
          maxlength="500"
          autocapitalize="off"
          spellcheck="false"
          :disabled="pulling"
        />
      </label>
      <template v-if="more || wantsToken(NEW)">
        <label class="repo-field">
          <span>{{ wantsToken(NEW) ? `${wantsToken(NEW)} 的访问令牌` : '访问令牌' }}</span>
          <input
            v-model="form.token"
            :data-token="NEW"
            class="repo-box"
            type="password"
            autocomplete="new-password"
            placeholder="要能读写代码；公开仓库可以不填"
            maxlength="2000"
            :disabled="pulling"
          />
        </label>
        <div v-if="more" class="repo-pair">
          <label class="repo-field">
            <span>分支</span>
            <input v-model="form.branch" class="repo-box" type="text" placeholder="默认分支" maxlength="200" autocapitalize="off" spellcheck="false" :disabled="pulling" />
          </label>
          <label class="repo-field">
            <span>用户名</span>
            <input v-model="form.username" class="repo-box" type="text" placeholder="一般不用填" maxlength="200" autocapitalize="off" spellcheck="false" :disabled="pulling" />
          </label>
        </div>
      </template>
      <p v-if="said[NEW]?.error" class="repo-error" role="alert">{{ said[NEW]?.error }}</p>
      <div class="repo-actions">
        <button type="submit" class="btn-primary small" :disabled="pulling || busy || !form.url.trim()">{{ working === NEW ? '正在拉…' : '拉代码' }}</button>
        <button v-if="!more" type="button" class="repo-link" @click="more = true">{{ wantsToken(NEW) ? '分支和用户名' : '令牌和分支' }}</button>
        <button v-if="repos.length" type="button" class="repo-link" @click="adding = false">取消</button>
      </div>
      <p class="repo-hint">GitHub、GitLab、Gitee、GitCode、Gitea 和自建的 Git 服务都行，前端后端分开的可以都加上。令牌加密存在服务器上，不交给模型。</p>
    </form>

    <p v-if="busy" class="repo-note">Agent 正在用沙箱，等它做完再换代码。</p>

    <slot />

    <div v-if="connections.length" class="repo-tokens">
      <h3>存了令牌的服务</h3>
      <div v-for="c in connections" :key="c.id" class="repo-token">
        <AgentIcon name="key" :size="13" />
        <span class="repo-token-host">{{ c.host }}</span>
        <span class="repo-token-who">{{ c.account }}</span>
        <button type="button" class="btn-ghost danger small" @click="forget(c)">删除</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.repo-panel {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 60%;
  overflow-y: auto;
  padding: 12px 16px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}

.repo-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.repo-head h2,
.repo-tokens h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.repo-tokens h3 {
  font-size: 12px;
  color: var(--text-muted);
}

.repo-close {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border: 0;
  border-radius: 7px;
  background: none;
  color: var(--text-muted);
  cursor: pointer;
}

.repo-close:hover {
  background: var(--surface-subtle);
}

.repo-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.repo-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.repo-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 6px 10px;
  padding: 9px 8px 9px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
}

.repo-row.error {
  border-color: #fecaca;
}

.repo-wide {
  grid-column: 1 / -1;
  padding-right: 4px;
}

.repo-state {
  padding-right: 6px;
  font-size: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.repo-add {
  align-self: flex-start;
  padding: 4px 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 13px;
  color: var(--accent);
  cursor: pointer;
}

.repo-add:disabled {
  color: var(--text-muted);
  cursor: default;
}

.repo-name,
.repo-sub,
.repo-hint,
.repo-note,
.repo-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
  overflow-wrap: anywhere;
}

.repo-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
}

.repo-error {
  color: var(--err);
}

.repo-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  font-size: 12px;
  color: var(--text-muted);
}

.repo-pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.repo-box {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  font: inherit;
  font-size: 13px;
  color: var(--text);
}

.repo-box:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14);
}

.repo-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
}

.repo-row .repo-actions {
  flex-wrap: nowrap;
  gap: 2px;
}

.repo-link {
  padding: 4px 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12.5px;
  color: var(--text-muted);
  cursor: pointer;
}

.repo-link:hover {
  color: var(--accent);
  text-decoration: underline;
}

.repo-tokens {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}

.repo-token {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--text-muted);
}

.repo-token-host {
  color: var(--text);
}

.repo-token-who {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* iOS zooms the page into any field under 16px. */
@media (max-width: 720px) {
  .repo-box {
    font-size: 16px;
  }
}
</style>
