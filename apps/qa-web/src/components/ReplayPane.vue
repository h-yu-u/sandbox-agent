<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ReplayOverview, ReplayRunView } from '../types/qa';
import { artifactUrl } from '../utils/qaHelpers';

const props = defineProps<{
  sessionId: string;
  overview: ReplayOverview | null;
  output: string;
  isLoading: boolean;
  isReplaying: boolean;
  isBusy: boolean;
}>();

const emit = defineEmits<{
  refresh: [report?: string];
  run: [input: { cases: string[]; repeat: number; mode: 'semantic' | 'interactive'; strict: boolean }];
  stop: [];
}>();

const selected = ref<string[]>([]);
const repeat = ref(1);
const mode = ref<'semantic' | 'interactive'>('semantic');
const strict = ref(true);
const lightboxSrc = ref<string | null>(null);
const openRuns = ref<Set<string>>(new Set());

const cases = computed(() => props.overview?.cases ?? []);
const report = computed(() => props.overview?.report ?? null);

// Drop selections of cases that no longer exist.
watch(cases, (list) => {
  const names = new Set(list.map((c) => c.name));
  selected.value = selected.value.filter((n) => names.has(n));
});

// Open failed runs by default when a report is shown.
watch(report, (rep) => {
  openRuns.value = new Set((rep?.runs ?? []).filter((r) => !r.ok).map(runKey));
});

const allSelected = computed(() => cases.value.length > 0 && selected.value.length === cases.value.length);

function toggleAll(): void {
  selected.value = allSelected.value ? [] : cases.value.map((c) => c.name);
}

function runKey(r: ReplayRunView): string {
  return `${r.case}#${r.run}`;
}

function toggleRun(r: ReplayRunView): void {
  const k = runKey(r);
  const next = new Set(openRuns.value);
  if (next.has(k)) next.delete(k);
  else next.add(k);
  openRuns.value = next;
}

function start(): void {
  emit('run', { cases: [...selected.value], repeat: repeat.value, mode: mode.value, strict: strict.value });
}

function formatTime(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN', { hour12: false });
}

const NETWORK_LABEL: Record<string, string> = {
  replay: 'Mock 回放',
  'replay-fallthrough': 'Mock（未命中走真实接口）',
  record: '录制中',
  live: '真实接口',
};

function networkLabel(mode: string): string {
  return NETWORK_LABEL[mode] ?? mode;
}
</script>

<template>
  <div class="report-pane replay-pane">
    <div class="report-toolbar">
      <div class="report-heading">
        <h2>回放用例</h2>
        <span class="muted">/workspace/.sandbox/replay</span>
      </div>
      <div class="report-actions">
        <button type="button" class="btn-secondary" :disabled="isLoading" @click="emit('refresh')">
          {{ isLoading ? '刷新中…' : '刷新' }}
        </button>
      </div>
    </div>

    <div v-if="cases.length === 0" class="report-empty">
      <p>当前沙箱里还没有录制的用例。</p>
      <p class="muted">
        让 Agent 用 <code>qa-browser record start &lt;名称&gt;</code> 录制一条流程，
        <code>record stop</code> 后用例和接口 Mock 会保存在这里，之后可以反复回放。
      </p>
    </div>

    <div v-else class="report-content">
      <section class="report-section">
        <div class="replay-case-head">
          <label class="replay-check">
            <input type="checkbox" :checked="allSelected" @change="toggleAll" />
            <span>全选（不选则回放全部 {{ cases.length }} 条）</span>
          </label>
        </div>
        <div class="card-stack">
          <label v-for="c in cases" :key="c.name" class="case-card replay-case">
            <input v-model="selected" type="checkbox" :value="c.name" />
            <div class="replay-case-body">
              <div class="case-head">
                <strong>{{ c.name }}</strong>
                <span class="status-tag muted">{{ c.stepCount }} 步</span>
                <span class="status-tag" :class="c.networkMode === 'live' ? 'warn' : 'passed'">
                  {{ networkLabel(c.networkMode) }}
                </span>
              </div>
              <p v-if="c.url" class="report-url">{{ c.url }}</p>
              <p class="replay-steps">{{ c.steps.join(' → ') }}</p>
              <p class="muted">
                <span v-if="c.clock">固定时钟 {{ c.clock }} · </span>录制于 {{ formatTime(c.created) }}
              </p>
            </div>
          </label>
        </div>

        <div class="replay-controls">
          <label>
            每条回放
            <input v-model.number="repeat" type="number" min="1" max="20" class="replay-num" />
            次
          </label>
          <label>
            模式
            <select v-model="mode">
              <option value="semantic">语义（bridge.act）</option>
              <option value="interactive">交互（真实输入事件）</option>
            </select>
          </label>
          <label class="replay-check">
            <input v-model="strict" type="checkbox" />
            <span>严格判定</span>
          </label>
          <button v-if="!isReplaying" type="button" class="btn-primary" :disabled="isBusy" @click="start">
            开始回放{{ selected.length > 0 ? `（${selected.length} 条）` : '' }}
          </button>
          <button v-else type="button" class="btn-secondary" @click="emit('stop')">停止回放</button>
        </div>
        <p v-if="isReplaying" class="muted">回放进行中，可在「实时浏览器」里观看。</p>
        <pre v-if="output" class="replay-output">{{ output }}</pre>
      </section>

      <section v-if="overview && overview.reports.length > 0" class="report-section">
        <div class="replay-report-head">
          <h4>回放报告</h4>
          <select
            :value="report?.file ?? ''"
            @change="emit('refresh', ($event.target as HTMLSelectElement).value)"
          >
            <option v-for="f in overview.reports" :key="f" :value="f">{{ f }}</option>
          </select>
        </div>

        <div v-if="report" class="summary-card">
          <div class="case-head">
            <span class="status-tag" :class="report.ok ? 'passed' : 'failed'">{{ report.ok ? 'passed' : 'failed' }}</span>
            <span class="muted">
              {{ formatTime(report.started) }} · {{ report.mode }} · {{ report.strict ? '严格' : '宽松' }} · 每条 {{ report.repeat }} 次
            </span>
          </div>
          <div class="stat-row">
            <div class="stat-box">
              <span class="stat-num">{{ report.cases.length }}</span>
              <span class="stat-label">用例</span>
            </div>
            <div class="stat-box ok">
              <span class="stat-num">{{ report.passed }}</span>
              <span class="stat-label">通过次数</span>
            </div>
            <div class="stat-box fail">
              <span class="stat-num">{{ report.failed }}</span>
              <span class="stat-label">失败次数</span>
            </div>
            <div class="stat-box warn">
              <span class="stat-num">{{ report.cases.filter((c) => !c.stable).length }}</span>
              <span class="stat-label">不稳定</span>
            </div>
          </div>
          <ul class="replay-summary">
            <li v-for="c in report.cases" :key="c.name">
              <strong>{{ c.name }}</strong>：{{ c.passed }}/{{ c.runs }} 通过
              <span v-if="!c.stable" class="status-tag warn">flaky</span>
            </li>
          </ul>
        </div>
        <p v-else class="muted">这份报告无法解析。</p>

        <div v-if="report" class="card-stack">
          <div v-for="r in report.runs" :key="`${r.case}#${r.run}`" class="case-card">
            <button type="button" class="replay-run-head" @click="toggleRun(r)">
              <span class="status-tag" :class="r.ok ? 'passed' : 'failed'">{{ r.ok ? 'passed' : 'failed' }}</span>
              <strong>{{ r.case }}</strong>
              <span class="muted">第 {{ r.run }} 次 · {{ r.steps.length }} 步 · {{ r.durationMs }} ms · {{ networkLabel(r.networkMode) }}，命中 Mock {{ r.served }} 次</span>
            </button>
            <p v-if="r.error" class="replay-error">{{ r.error }}</p>
            <div v-if="openRuns.has(`${r.case}#${r.run}`)">
              <ol class="replay-step-list">
                <li v-for="s in r.steps" :key="s.index" :class="{ failed: !s.ok }">
                  <span class="status-tag" :class="s.ok ? 'passed' : 'failed'">{{ s.ok ? 'ok' : 'fail' }}</span>
                  <code>{{ s.ref || '-' }}</code> {{ s.action }}
                  <span class="muted">{{ s.mode }} · {{ s.durationMs }} ms</span>
                  <div v-if="s.error" class="replay-error">{{ s.error }}</div>
                  <div v-for="m in s.misses" :key="m" class="replay-miss">未命中 Mock：{{ m }}</div>
                </li>
              </ol>
              <div v-for="m in r.misses" :key="m" class="replay-miss">未命中 Mock：{{ m }}</div>
              <img
                v-if="r.screenshot"
                :src="artifactUrl(sessionId, r.screenshot)"
                :alt="`${r.case} 失败截图`"
                class="inline-shot"
                @click="lightboxSrc = artifactUrl(sessionId, r.screenshot)"
              />
            </div>
          </div>
        </div>
      </section>
    </div>

    <div v-if="lightboxSrc" class="lightbox" @click="lightboxSrc = null">
      <img :src="lightboxSrc" alt="截图放大预览" />
    </div>
  </div>
</template>
