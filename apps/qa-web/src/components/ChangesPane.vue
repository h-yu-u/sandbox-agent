<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ChangedFile, Changes, Repo, RepoChanges } from '../types/agent';
import { parsePatch, type PatchRow } from '../utils/patch';
import AgentIcon from './AgentIcon.vue';

// What changed in the code, repository by repository and file by file,
// before it goes anywhere.
const props = defineProps<{
  repos: Repo[];
  changes: RepoChanges[] | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
}>();
const emit = defineEmits<{ refresh: []; addRepo: []; deliver: [] }>();

/** Rows shown of one file before the rest is asked for. */
const ROWS = 400;
const LABELS: Record<ChangedFile['status'], string> = { added: '新增', modified: '修改', deleted: '删除', renamed: '改名' };

interface Group {
  repo: Repo;
  changes: Changes | null;
  error: string | null;
  files: { key: string; file: ChangedFile; rows: PatchRow[] }[];
}

const closed = ref<Record<string, boolean>>({});
const whole = ref<Record<string, boolean>>({});

const ready = computed(() => props.repos.filter((r) => r.state === 'ready'));
const cloning = computed(() => props.repos.find((r) => r.state === 'cloning') ?? null);
const groups = computed<Group[]>(() =>
  ready.value.map((repo) => {
    const own = props.changes?.find((c) => c.repoId === repo.id);
    return {
      repo,
      changes: own?.changes ?? null,
      error: own?.error ?? null,
      files: (own?.changes?.files ?? []).map((file) => ({ key: `${repo.id}:${file.path}`, file, rows: file.patch ? parsePatch(file.patch) : [] })),
    };
  }),
);
/** With several repositories, one without changes is only named. */
const shownGroups = computed(() => (groups.value.length > 1 ? groups.value.filter((g) => g.files.length || g.error) : groups.value));
const untouched = computed(() => (groups.value.length > 1 ? groups.value.filter((g) => g.changes && !g.files.length) : []));
const total = computed(() => ({
  files: groups.value.reduce((n, g) => n + g.files.length, 0),
  additions: groups.value.reduce((n, g) => n + (g.changes?.additions ?? 0), 0),
  deletions: groups.value.reduce((n, g) => n + (g.changes?.deletions ?? 0), 0),
}));
/** Something here is in no pull request yet. */
const waiting = computed(() => groups.value.filter((g) => g.files.length && (!g.repo.request || g.changes?.dirty)));
const single = computed(() => (ready.value.length === 1 ? groups.value[0] : null));

/** Long lists start closed, so the file names stay in view. */
const isOpen = (key: string): boolean => !(closed.value[key] ?? total.value.files > 12);
function toggle(key: string): void {
  closed.value = { ...closed.value, [key]: isOpen(key) };
}

function emptyReason(f: ChangedFile): string {
  if (f.binary) return '二进制文件，不显示内容';
  if (f.status === 'renamed') return '只改了名字';
  if (!f.additions && !f.deletions) return '内容没有变化';
  return '改动太大，没有显示';
}

watch(
  () => props.repos.map((r) => r.id).join(),
  (now, before) => {
    // Another conversation, not one more repository.
    if (before && now.startsWith(before)) return;
    closed.value = {};
    whole.value = {};
  },
);
</script>

<template>
  <div class="changes-pane">
    <div v-if="!ready.length" class="changes-empty">
      <p class="changes-empty-title">{{ cloning ? `正在拉 ${cloning.path}…` : '还没有代码仓库' }}</p>
      <p class="muted">{{ cloning ? '拉好以后，改动会显示在这里。' : '加上要改的仓库，Agent 改了哪些代码会显示在这里，你看过再提交。' }}</p>
      <button v-if="!cloning" type="button" class="btn-primary" @click="emit('addRepo')">添加代码仓库</button>
    </div>

    <template v-else>
      <header class="changes-head">
        <div class="changes-title">
          <h2>{{ single ? single.repo.path : `${ready.length} 个仓库` }}</h2>
          <p class="changes-sub">
            <template v-if="single">
              <span>{{ single.changes?.branch || single.repo.baseBranch }}</span>
              <span v-if="single.changes?.branch && single.changes.branch !== single.repo.baseBranch">→ {{ single.repo.baseBranch }}</span>
            </template>
            <template v-if="total.files">
              <span>{{ total.files }} 个文件</span>
              <span class="plus">+{{ total.additions }}</span>
              <span class="minus">−{{ total.deletions }}</span>
            </template>
            <span v-else-if="!single">{{ ready.map((r) => r.path).join('、') }}</span>
          </p>
        </div>
        <div class="changes-actions">
          <a v-if="single?.repo.request" class="btn-secondary changes-request" :href="single.repo.request.url" target="_blank" rel="noopener noreferrer">{{ single.repo.request.kind }} #{{ single.repo.request.number }} ↗</a>
          <button type="button" class="btn-secondary" :disabled="loading" @click="emit('refresh')">{{ loading ? '读取中…' : '刷新' }}</button>
          <button v-if="waiting.length" type="button" class="btn-primary" :disabled="busy" title="会先让你确认，再推送" @click="emit('deliver')">
            {{ waiting.every((g) => g.repo.request) ? `更新到 ${waiting[0].repo.request?.kind}` : '提交并开 PR' }}
          </button>
        </div>
      </header>

      <p v-if="error" class="changes-error" role="alert">{{ error }}</p>
      <div v-else-if="!shownGroups.some((g) => g.files.length || g.error)" class="changes-empty">
        <p class="changes-empty-title">{{ changes ? '还没有改动' : '正在读取改动…' }}</p>
        <p class="muted">Agent 改了代码，这里会列出每个文件改了什么。</p>
      </div>

      <div v-else class="changes-list">
        <section v-for="g in shownGroups" :key="g.repo.id" class="change-group" :aria-label="g.repo.path">
          <header v-if="!single" class="group-head">
            <AgentIcon name="git" :size="14" />
            <h3>{{ g.repo.path }}</h3>
            <span class="group-branch">{{ g.changes?.branch || g.repo.baseBranch }}<template v-if="g.changes?.branch && g.changes.branch !== g.repo.baseBranch"> → {{ g.repo.baseBranch }}</template></span>
            <span v-if="g.changes" class="change-count"><span class="plus">+{{ g.changes.additions }}</span> <span class="minus">−{{ g.changes.deletions }}</span></span>
            <a v-if="g.repo.request" class="text-link group-request" :href="g.repo.request.url" target="_blank" rel="noopener noreferrer">{{ g.repo.request.kind }} #{{ g.repo.request.number }} ↗</a>
          </header>
          <p v-if="g.error" class="group-error" role="alert">{{ g.error }}</p>
          <p v-if="g.changes?.truncated" class="muted">改动很大，只显示了一部分内容。</p>
          <article v-for="{ key, file: f, rows } in g.files" :key="key" class="change-file">
            <button type="button" class="change-name" :aria-expanded="isOpen(key)" @click="toggle(key)">
              <AgentIcon name="chevron" :size="13" class="change-caret" :class="{ open: isOpen(key) }" />
              <span class="change-path"><span v-if="f.from" class="change-from">{{ f.from }} → </span>{{ f.path }}</span>
              <span class="change-kind" :class="f.status">{{ LABELS[f.status] }}</span>
              <span v-if="!f.binary" class="change-count"><span class="plus">+{{ f.additions }}</span> <span class="minus">−{{ f.deletions }}</span></span>
            </button>
            <template v-if="isOpen(key)">
              <div v-if="rows.length" class="change-body">
                <table class="change-table">
                  <tbody>
                    <tr v-for="(r, i) in whole[key] ? rows : rows.slice(0, ROWS)" :key="i" :class="r.kind">
                      <td class="num">{{ r.before ?? '' }}</td>
                      <td class="num">{{ r.after ?? '' }}</td>
                      <td class="code">{{ r.text }}</td>
                    </tr>
                  </tbody>
                </table>
                <button v-if="!whole[key] && rows.length > ROWS" type="button" class="change-more" @click="whole = { ...whole, [key]: true }">
                  显示剩下的 {{ rows.length - ROWS }} 行
                </button>
              </div>
              <p v-else class="change-none">{{ emptyReason(f) }}</p>
            </template>
          </article>
        </section>
        <p v-if="untouched.length" class="muted">没有改动：{{ untouched.map((g) => g.repo.path).join('、') }}</p>
      </div>
    </template>
  </div>
</template>

<style scoped>
.changes-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}

.changes-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  margin: auto;
  padding: 24px;
  text-align: center;
}

.changes-empty .muted {
  max-width: 320px;
  margin: 0 0 8px;
  line-height: 1.6;
}

.changes-empty-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.changes-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 14px 20px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}

.changes-title {
  min-width: 0;
}

.changes-title h2 {
  margin: 0;
  font-size: 15px;
  overflow-wrap: anywhere;
}

.changes-sub {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 8px;
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.changes-actions {
  display: flex;
  gap: 8px;
}

.changes-request {
  display: inline-flex;
  align-items: center;
  text-decoration: none;
}

.changes-error {
  margin: 16px 20px;
  font-size: 13px;
  color: var(--err);
}

.changes-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 20px 24px;
}

.changes-list .muted {
  margin: 0;
}

.change-group {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.change-group + .change-group {
  margin-top: 12px;
}

.group-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  color: var(--text-muted);
}

.group-head h3 {
  margin: 0;
  font-size: 13.5px;
  color: var(--text);
  overflow-wrap: anywhere;
}

.group-branch,
.group-request {
  font-size: 12px;
}

.group-request {
  margin-left: auto;
}

.group-error {
  margin: 0;
  font-size: 12.5px;
  color: var(--err);
}

.plus {
  color: var(--ok);
}

.minus {
  color: var(--err);
}

.change-file {
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  overflow: hidden;
}

.change-name {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 12px;
  border: 0;
  background: none;
  font: inherit;
  font-size: 13px;
  text-align: left;
  color: var(--text);
  cursor: pointer;
}

.change-name:hover {
  background: var(--surface-subtle);
}

.change-caret {
  flex: none;
  color: var(--text-muted);
  transition: transform 0.15s ease;
}

.change-caret.open {
  transform: rotate(90deg);
}

.change-path {
  flex: 1;
  min-width: 0;
  font-weight: 500;
  overflow-wrap: anywhere;
}

.change-from {
  color: var(--text-muted);
}

.change-kind {
  flex: none;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--surface-subtle);
  color: var(--text-muted);
}

.change-kind.added {
  background: var(--ok-soft);
  color: var(--ok);
}

.change-kind.deleted {
  background: var(--err-soft);
  color: var(--err);
}

.change-count {
  flex: none;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.change-body {
  border-top: 1px solid var(--border);
  overflow-x: auto;
}

.change-table {
  min-width: 100%;
  border-collapse: collapse;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, 'PingFang SC', monospace;
  font-size: 12px;
  line-height: 1.6;
  tab-size: 4;
}

.change-table td {
  padding: 0 10px;
  white-space: pre;
  vertical-align: top;
}

.change-table .num {
  width: 1%;
  min-width: 42px;
  padding: 0 8px;
  text-align: right;
  color: #98a2b3;
  user-select: none;
  font-variant-numeric: tabular-nums;
}

.change-table .add {
  background: #ecfdf3;
}

.change-table .del {
  background: #fef2f2;
}

.change-table .add .code::before {
  content: '+ ';
  color: var(--ok);
}

.change-table .del .code::before {
  content: '- ';
  color: var(--err);
}

.change-table .same .code::before {
  content: '  ';
}

.change-table .hunk {
  background: var(--surface-subtle);
}

.change-table .hunk .code,
.change-table .note .code {
  color: var(--text-muted);
}

.change-table .hunk .code::before {
  content: '⋯ ';
}

.change-more {
  width: 100%;
  padding: 8px;
  border: 0;
  border-top: 1px solid var(--border);
  background: var(--surface-subtle);
  font: inherit;
  font-size: 12px;
  color: var(--accent);
  cursor: pointer;
}

.change-none {
  margin: 0;
  padding: 10px 14px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  color: var(--text-muted);
}

@media (max-width: 720px) {
  .changes-head,
  .changes-list {
    padding-left: 12px;
    padding-right: 12px;
  }

  .change-table .num:first-child {
    display: none;
  }
}
</style>
