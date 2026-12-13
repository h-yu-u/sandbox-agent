<script setup lang="ts">
import { computed, ref } from 'vue';
import type { QaReport } from '../types/qa';
import { artifactUrl, formatReportMarkdown, isImageArtifact } from '../utils/qaHelpers';

const props = defineProps<{
  sessionId: string;
  report: QaReport | null;
  artifacts: string[];
  isRefreshing: boolean;
}>();

const emit = defineEmits<{
  refresh: [];
}>();

const lightboxSrc = ref<string | null>(null);
const copiedNotice = ref(false);

const imageArtifacts = computed(() => props.artifacts.filter(isImageArtifact));

const stats = computed(() => {
  const cases = props.report?.cases ?? [];
  const passed = cases.filter((c) => c.status === 'passed').length;
  const failed = cases.filter((c) => c.status === 'failed').length;
  return { total: cases.length, passed, failed, findings: props.report?.findings.length ?? 0 };
});

async function copyMarkdown(): Promise<void> {
  if (!props.report) return;
  const md = formatReportMarkdown(props.report);
  await navigator.clipboard.writeText(md);
  copiedNotice.value = true;
  window.setTimeout(() => {
    copiedNotice.value = false;
  }, 2000);
}
</script>

<template>
  <div class="report-pane">
    <div class="report-toolbar">
      <div class="report-heading">
        <h2>QA 测试报告</h2>
        <span v-if="report" class="status-tag" :class="report.status">{{ report.status }}</span>
      </div>
      <div class="report-actions">
        <button
          type="button"
          class="btn-secondary"
          :disabled="isRefreshing"
          @click="emit('refresh')"
        >
          {{ isRefreshing ? '刷新中…' : '刷新报告' }}
        </button>
        <button
          v-if="report"
          type="button"
          class="btn-secondary"
          @click="copyMarkdown"
        >
          {{ copiedNotice ? '已复制 Markdown' : '复制 Markdown' }}
        </button>
      </div>
    </div>

    <div v-if="!report && imageArtifacts.length === 0" class="report-empty">
      <p>当前会话还没有生成测试报告。</p>
      <p class="muted">在左侧发送测试任务后，Agent 会自动截图并生成 <code>/workspace/report.json</code>。</p>
    </div>

    <div v-else class="report-content">
      <section v-if="report" class="summary-card">
        <h3>{{ report.title }}</h3>
        <p v-if="report.target_url" class="report-url">{{ report.target_url }}</p>
        <p class="report-summary">{{ report.summary }}</p>
        <div class="stat-row">
          <div class="stat-box">
            <span class="stat-num">{{ stats.total }}</span>
            <span class="stat-label">总用例</span>
          </div>
          <div class="stat-box ok">
            <span class="stat-num">{{ stats.passed }}</span>
            <span class="stat-label">通过</span>
          </div>
          <div class="stat-box fail">
            <span class="stat-num">{{ stats.failed }}</span>
            <span class="stat-label">失败</span>
          </div>
          <div class="stat-box warn">
            <span class="stat-num">{{ stats.findings }}</span>
            <span class="stat-label">发现缺陷</span>
          </div>
        </div>
      </section>

      <section v-if="report && report.findings.length > 0" class="report-section">
        <h4>问题与缺陷</h4>
        <div class="card-stack">
          <div v-for="(f, idx) in report.findings" :key="idx" class="finding-card">
            <div class="finding-head">
              <span class="severity-chip" :class="f.severity">{{ f.severity }}</span>
              <strong>{{ f.title }}</strong>
            </div>
            <p>{{ f.detail }}</p>
            <img
              v-if="f.screenshot"
              :src="artifactUrl(sessionId, f.screenshot)"
              :alt="f.title"
              class="inline-shot"
              @click="lightboxSrc = artifactUrl(sessionId, f.screenshot)"
            />
          </div>
        </div>
      </section>

      <section v-if="report && report.cases.length > 0" class="report-section">
        <h4>用例明细</h4>
        <div class="card-stack">
          <div v-for="(c, idx) in report.cases" :key="idx" class="case-card">
            <div class="case-head">
              <span class="status-tag" :class="c.status">{{ c.status }}</span>
              <strong>{{ c.name }}</strong>
            </div>
            <p>{{ c.detail }}</p>
            <img
              v-if="c.screenshot"
              :src="artifactUrl(sessionId, c.screenshot)"
              :alt="c.name"
              class="inline-shot"
              @click="lightboxSrc = artifactUrl(sessionId, c.screenshot)"
            />
          </div>
        </div>
      </section>

      <section v-if="imageArtifacts.length > 0" class="report-section">
        <h4>截图存证（{{ imageArtifacts.length }}）</h4>
        <div class="gallery-grid">
          <figure
            v-for="img in imageArtifacts"
            :key="img"
            class="gallery-item"
            @click="lightboxSrc = artifactUrl(sessionId, img)"
          >
            <img :src="artifactUrl(sessionId, img)" :alt="img" />
            <figcaption>{{ img }}</figcaption>
          </figure>
        </div>
      </section>
    </div>

    <div v-if="lightboxSrc" class="lightbox" @click="lightboxSrc = null">
      <img :src="lightboxSrc" alt="截图放大预览" />
    </div>
  </div>
</template>
