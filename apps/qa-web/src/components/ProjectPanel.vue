<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import type { Project, Repo } from '../types/agent';

// Saved projects, below the repositories: save what is set up here, or set
// up what was saved.
const props = defineProps<{
  projects: Project[];
  /** The one this conversation was started from, or saved as. */
  current: Project | null;
  repos: Repo[];
  targetUrl: string;
  busy: boolean;
  save: (input: { name: string; notes: string }) => Promise<void>;
}>();
const emit = defineEmits<{ use: [id: string]; remove: [id: string] }>();

const editing = ref(false);
const saving = ref(false);
const error = ref('');
const form = ref({ name: '', notes: '' });
const nameBox = ref<HTMLInputElement | null>(null);
const formBox = ref<HTMLFormElement | null>(null);

const canSave = computed(() => props.repos.some((r) => r.state === 'ready') || !!props.targetUrl.trim());
const replaces = computed(() => props.projects.some((p) => p.name.toLowerCase() === form.value.name.trim().toLowerCase()));

function describe(p: Project): string {
  return [p.repos.map((r) => r.path.split('/').pop()).join('、'), p.targetUrl.replace(/^https?:\/\//, '').replace(/\/$/, '')].filter(Boolean).join(' · ');
}

function start(): void {
  form.value = { name: props.current?.name ?? '', notes: props.current?.notes ?? '' };
  error.value = '';
  editing.value = true;
  void nextTick(() => {
    nameBox.value?.focus({ preventScroll: true });
    formBox.value?.scrollIntoView({ block: 'nearest' });
  });
}

async function submit(): Promise<void> {
  if (saving.value || !form.value.name.trim()) return;
  saving.value = true;
  error.value = '';
  try {
    await props.save({ name: form.value.name, notes: form.value.notes });
    editing.value = false;
  } catch (err) {
    error.value = err instanceof Error ? err.message : '没存上，再试一次';
  } finally {
    saving.value = false;
  }
}

function remove(p: Project): void {
  if (window.confirm(`删除项目“${p.name}”？仓库和已有的会话不受影响。`)) emit('remove', p.id);
}
</script>

<template>
  <div v-if="projects.length || canSave" class="project-panel">
    <div class="project-head">
      <h3>项目</h3>
      <button v-if="canSave && !editing" type="button" class="project-link" @click="start">{{ current ? '更新或另存' : '把这一组存成项目' }}</button>
    </div>

    <form v-if="editing" ref="formBox" class="project-form" autocomplete="off" @submit.prevent="submit">
      <label class="project-field">
        <span>名字</span>
        <input ref="nameBox" v-model="form.name" class="project-box" type="text" maxlength="60" placeholder="例如 商城" :disabled="saving" />
      </label>
      <label class="project-field">
        <span>怎么跑起来，有什么约定</span>
        <textarea v-model="form.notes" class="project-box" rows="4" maxlength="4000" placeholder="先起后端：go run ./cmd/api，端口 8080。前端 pnpm dev。不要写密码和令牌。" :disabled="saving" />
      </label>
      <p class="project-note">会存下现在的仓库、分支和网址。{{ replaces ? '已经有同名的项目，会更新它。' : '' }}</p>
      <p v-if="error" class="project-error" role="alert">{{ error }}</p>
      <div class="project-actions">
        <button type="submit" class="btn-primary small" :disabled="saving || !form.name.trim()">{{ saving ? '正在存…' : replaces ? '更新' : '存下来' }}</button>
        <button type="button" class="project-link" @click="editing = false">取消</button>
      </div>
    </form>

    <ul v-if="projects.length" class="project-list">
      <li v-for="p in projects" :key="p.id" class="project-row">
        <div class="project-main">
          <p class="project-name">{{ p.name }}<span v-if="p.id === current?.id" class="project-now">当前</span></p>
          <p class="project-sub">{{ describe(p) }}</p>
        </div>
        <button v-if="p.id !== current?.id" type="button" class="btn-ghost small" :disabled="busy" title="把它的仓库和网址加到这个会话" @click="emit('use', p.id)">用</button>
        <button type="button" class="btn-ghost danger small" :aria-label="`删除项目 ${p.name}`" @click="remove(p)">删除</button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.project-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}

.project-head,
.project-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.project-actions {
  justify-content: flex-start;
}

.project-head h3 {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
}

.project-link {
  padding: 4px 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12.5px;
  color: var(--accent);
  cursor: pointer;
}

.project-link:hover {
  text-decoration: underline;
}

.project-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.project-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-muted);
}

.project-box {
  width: 100%;
  min-height: 34px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  font: inherit;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text);
  resize: vertical;
}

.project-box:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14);
}

.project-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.project-row {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 0;
}

.project-main {
  flex: 1;
  min-width: 0;
}

.project-name,
.project-sub,
.project-note,
.project-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
}

.project-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}

.project-now {
  margin-left: 6px;
  font-size: 11.5px;
  font-weight: 400;
  color: var(--ok);
}

.project-sub {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-error {
  color: var(--err);
}

@media (max-width: 720px) {
  .project-box {
    font-size: 16px;
  }
}
</style>
