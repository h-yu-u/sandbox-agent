<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import * as api from '../services/agentApi';
import type { GitConnection, Repo } from '../types/agent';
import AgentIcon from './AgentIcon.vue';

// The code repository of this conversation: any Git server, by address. A
// token is asked for when the host wants one; it goes to the server once and
// does not come back.
const props = defineProps<{
  repo: Repo | null;
  busy: boolean;
  /** Fetches it. Starts a conversation first when there is none. */
  open: (input: api.OpenRepoInput) => Promise<string>;
}>();
const emit = defineEmits<{ remove: []; close: [] }>();

const form = ref({ url: '', branch: '', token: '', username: '' });
const replacing = ref(false);
const more = ref(false);
/** The host that asked for a token. */
const wantsToken = ref('');
const working = ref(false);
const error = ref('');
const note = ref('');
const connections = ref<GitConnection[]>([]);
const urlBox = ref<HTMLInputElement | null>(null);
const tokenBox = ref<HTMLInputElement | null>(null);

const ready = computed(() => props.repo?.state === 'ready' && !replacing.value);
const cloning = computed(() => working.value || props.repo?.state === 'cloning');
const showToken = computed(() => more.value || !!wantsToken.value);

async function loadConnections(): Promise<void> {
  connections.value = await api.fetchGitConnections().catch(() => []);
}

async function run(input: api.OpenRepoInput): Promise<void> {
  if (working.value) return;
  working.value = true;
  error.value = '';
  note.value = '';
  try {
    note.value = await props.open(input);
    form.value = { url: '', branch: '', token: '', username: '' };
    wantsToken.value = '';
    replacing.value = false;
    void loadConnections();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '没拉下来，再试一次';
    wantsToken.value = err instanceof api.ApiError && typeof err.body.needToken === 'string' ? err.body.needToken : '';
    if (wantsToken.value) {
      form.value.token = '';
      // The box is there, and not disabled any more, after the next render.
      void nextTick(() => tokenBox.value?.focus());
    }
  } finally {
    working.value = false;
  }
}

function submit(): void {
  const f = form.value;
  if (!f.url.trim()) return;
  void run({ url: f.url, branch: f.branch || undefined, token: f.token || undefined, username: f.username || undefined });
}

/** Brings the repository that is here up to date. */
function update(): void {
  if (!props.repo) return;
  form.value.url = props.repo.url;
  void run({ url: props.repo.url, token: form.value.token || undefined });
}

function startReplacing(): void {
  replacing.value = true;
  note.value = '';
  form.value = { url: '', branch: '', token: '', username: '' };
  void nextTick(() => urlBox.value?.focus());
}

async function forget(c: GitConnection): Promise<void> {
  if (!window.confirm(`删除 ${c.host} 的访问令牌？以后拉代码和推送要重新填。`)) return;
  try {
    await api.deleteGitConnection(c.id);
    connections.value = connections.value.filter((x) => x.id !== c.id);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '没删掉，再试一次';
  }
}

watch(
  () => props.repo?.state,
  (state) => {
    if (state === 'error' && !working.value) error.value = props.repo?.error ?? '';
    if (state === 'error' && !form.value.url) form.value.url = props.repo?.url ?? '';
  },
  { immediate: true },
);

onMounted(() => {
  void loadConnections();
  if (!ready.value) urlBox.value?.focus();
});
</script>

<template>
  <section class="repo-panel" aria-label="代码仓库">
    <header class="repo-head">
      <h2>代码仓库</h2>
      <button type="button" class="repo-close" aria-label="收起" @click="emit('close')"><AgentIcon name="x" :size="14" /></button>
    </header>

    <div v-if="ready && repo" class="repo-current">
      <p class="repo-name">{{ repo.path }}</p>
      <p class="repo-sub">{{ repo.host }} · 基于 {{ repo.baseBranch }}</p>
      <p v-if="repo.request" class="repo-sub">
        <a class="text-link" :href="repo.request.url" target="_blank" rel="noopener noreferrer">{{ repo.request.kind }} #{{ repo.request.number }} ↗</a>
      </p>
      <p v-else-if="repo.pushed" class="repo-sub">已推到 {{ repo.pushed }}</p>
      <label v-if="wantsToken" class="repo-field">
        <span>{{ wantsToken }} 的访问令牌</span>
        <input ref="tokenBox" v-model="form.token" class="repo-box" type="password" autocomplete="new-password" maxlength="2000" />
      </label>
      <div class="repo-actions">
        <button type="button" class="btn-secondary small" :disabled="cloning || busy" @click="update">{{ cloning ? '更新中…' : '拉最新代码' }}</button>
        <button type="button" class="btn-ghost small" :disabled="cloning || busy" @click="startReplacing">换一个</button>
        <button type="button" class="btn-ghost danger small" :disabled="cloning || busy" title="只是不再关联，沙箱里的文件还在" @click="emit('remove')">移除</button>
      </div>
    </div>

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
          :disabled="cloning"
        />
      </label>
      <template v-if="showToken">
        <label class="repo-field">
          <span>{{ wantsToken ? `${wantsToken} 的访问令牌` : '访问令牌' }}</span>
          <input
            ref="tokenBox"
            v-model="form.token"
            class="repo-box"
            type="password"
            autocomplete="new-password"
            placeholder="要能读写代码；公开仓库可以不填"
            maxlength="2000"
            :disabled="cloning"
          />
        </label>
        <div v-if="more" class="repo-pair">
          <label class="repo-field">
            <span>分支</span>
            <input v-model="form.branch" class="repo-box" type="text" placeholder="默认分支" maxlength="200" autocapitalize="off" spellcheck="false" :disabled="cloning" />
          </label>
          <label class="repo-field">
            <span>用户名</span>
            <input v-model="form.username" class="repo-box" type="text" placeholder="一般不用填" maxlength="200" autocapitalize="off" spellcheck="false" :disabled="cloning" />
          </label>
        </div>
      </template>
      <div class="repo-actions">
        <button type="submit" class="btn-primary small" :disabled="cloning || busy || !form.url.trim()">
          {{ cloning ? (repo?.state === 'cloning' && repo.progress ? `正在拉 ${repo.progress}%` : '正在拉…') : '拉代码' }}
        </button>
        <button v-if="!more" type="button" class="repo-link" @click="more = true">{{ wantsToken ? '分支和用户名' : '令牌和分支' }}</button>
        <button v-if="replacing" type="button" class="repo-link" @click="replacing = false">取消</button>
      </div>
      <p class="repo-hint">GitHub、GitLab、Gitee、GitCode、Gitea 和自建的 Git 服务都行。令牌加密存在服务器上，不交给模型。</p>
    </form>

    <p v-if="error" class="repo-error" role="alert">{{ error }}</p>
    <p v-else-if="note" class="repo-note" role="status">{{ note }}</p>
    <p v-if="busy" class="repo-note">Agent 正在用沙箱，等它做完再换代码。</p>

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

.repo-form,
.repo-current {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.repo-current {
  gap: 4px;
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
  font-size: 14px;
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

.repo-current .repo-actions {
  margin-top: 6px;
  gap: 6px;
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
