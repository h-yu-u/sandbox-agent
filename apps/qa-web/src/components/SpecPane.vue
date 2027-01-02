<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Spec, SpecItem } from '../types/agent';
import AgentIcon from './AgentIcon.vue';

// The plan before anything is built, and the check list afterwards: what gets
// done, how each part is accepted, what the user still has to settle.
const props = defineProps<{ spec: Spec; busy: boolean; sending: boolean }>();
const emit = defineEmits<{ agree: [answers: Record<string, string>]; drop: [] }>();

const STATES: Record<SpecItem['state'], { label: string; icon: string }> = {
  todo: { label: '还没做', icon: '' },
  doing: { label: '正在做', icon: '' },
  passed: { label: '验收通过', icon: 'check' },
  failed: { label: '没通过', icon: 'x' },
  skipped: { label: '不做了', icon: '' },
};

const answers = ref<Record<string, string>>({});
watch(
  () => `${props.spec.conversationId}:${props.spec.version}`,
  () => {
    answers.value = Object.fromEntries(props.spec.questions.map((q) => [q.id, q.answer]));
  },
  { immediate: true },
);

const draft = computed(() => props.spec.state === 'draft');
const open = computed(() => props.spec.questions.filter((q) => !(answers.value[q.id] ?? '').trim()).length);
const passed = computed(() => props.spec.items.filter((i) => i.state === 'passed').length);
const failed = computed(() => props.spec.items.filter((i) => i.state === 'failed').length);
const counted = computed(() => props.spec.items.filter((i) => i.state !== 'skipped').length);
const headline = computed(() => {
  if (draft.value) return '等你确认，还没动手';
  const parts = [`${passed.value} / ${counted.value} 项验收通过`];
  if (failed.value) parts.push(`${failed.value} 项没通过`);
  return parts.join('，');
});

function choose(id: string, value: string): void {
  answers.value = { ...answers.value, [id]: answers.value[id] === value ? '' : value };
}

function drop(): void {
  if (window.confirm('删掉这份方案？代码不受影响。')) emit('drop');
}
</script>

<template>
  <div class="spec-pane">
    <header class="spec-head">
      <div class="spec-title">
        <h2>{{ spec.title }}</h2>
        <p class="spec-state" :class="spec.state">{{ headline }}</p>
      </div>
      <button type="button" class="btn-ghost danger small" :disabled="busy" @click="drop">删掉</button>
    </header>

    <div class="spec-body">
      <p v-if="spec.summary" class="spec-summary">{{ spec.summary }}</p>

      <section v-if="spec.questions.length" class="spec-questions" :class="{ settled: !draft }" aria-labelledby="spec-questions">
        <h3 id="spec-questions">{{ draft ? '需要你定' : '你定过的' }}</h3>
        <div v-for="q in spec.questions" :key="q.id" class="spec-question">
          <p :id="`spec-q-${q.id}`">{{ q.text }}</p>
          <template v-if="draft">
            <div v-if="q.options.length" class="spec-options" role="group" :aria-labelledby="`spec-q-${q.id}`">
              <button
                v-for="(o, i) in q.options"
                :key="o"
                type="button"
                class="spec-option"
                :aria-pressed="answers[q.id] === o"
                @click="choose(q.id, o)"
              >
                {{ o }}<span v-if="i === 0" class="spec-hint">建议</span>
              </button>
            </div>
            <input :value="q.options.includes(answers[q.id]) ? '' : answers[q.id]" class="spec-answer" type="text" maxlength="1000" :aria-labelledby="`spec-q-${q.id}`" :placeholder="q.options.length ? '或者自己写' : '写下你的决定'" @input="(e) => (answers = { ...answers, [q.id]: (e.target as HTMLInputElement).value })" />
          </template>
          <p v-else class="spec-answered">{{ q.answer || '没有回答，由 Agent 判断' }}</p>
        </div>
      </section>

      <ol class="spec-items">
        <li v-for="i in spec.items" :key="i.id" class="spec-item" :class="i.state">
          <span class="spec-mark" :title="STATES[i.state].label">
            <AgentIcon v-if="STATES[i.state].icon" :name="STATES[i.state].icon" :size="13" />
            <template v-else>{{ i.id }}</template>
          </span>
          <div class="spec-item-body">
            <p class="spec-item-title">
              {{ i.title }}
              <span v-if="i.repo" class="spec-repo">{{ i.repo }}</span>
              <span v-if="!draft" class="spec-item-state">{{ STATES[i.state].label }}</span>
            </p>
            <p v-if="i.detail" class="spec-detail">{{ i.detail }}</p>
            <p class="spec-done"><span>验收</span>{{ i.done }}</p>
            <p v-if="i.note" class="spec-note">{{ i.note }}</p>
          </div>
        </li>
      </ol>
    </div>

    <footer v-if="draft" class="spec-foot">
      <p>要改哪里，直接在对话框里说。{{ open ? `还有 ${open} 个问题没答，不答就由 Agent 判断。` : '' }}</p>
      <button type="button" class="btn-primary" :disabled="sending" @click="emit('agree', answers)">就按这个做</button>
    </footer>
  </div>
</template>

<style scoped>
.spec-pane {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg);
}

.spec-head,
.spec-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 20px 12px;
}

.spec-head {
  border-bottom: 1px solid var(--border);
}

.spec-foot {
  flex-wrap: wrap;
  gap: 8px 16px;
  border-top: 1px solid var(--border);
  background: var(--surface);
}

.spec-foot p {
  flex: 1 1 220px;
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-muted);
}

.spec-title {
  min-width: 0;
}

.spec-title h2 {
  margin: 0;
  font-size: 15px;
  overflow-wrap: anywhere;
}

.spec-state {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.spec-state.draft {
  color: var(--warn);
}

.spec-state.done {
  color: var(--ok);
}

.spec-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 18px 20px 24px;
}

.spec-body p {
  margin: 0;
  max-width: 68ch;
  line-height: 1.6;
  overflow-wrap: anywhere;
  white-space: pre-line;
}

.spec-summary {
  font-size: 14px;
}

.spec-questions {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 14px 16px 16px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
}

/* Once answered, what matters is how far the parts are. */
.spec-questions.settled {
  order: 1;
  gap: 8px;
}

.spec-questions.settled .spec-question {
  gap: 1px;
  font-size: 13px;
}

.spec-questions h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.spec-question {
  display: flex;
  flex-direction: column;
  gap: 7px;
  font-size: 13.5px;
}

.spec-options {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.spec-option {
  min-height: 30px;
  padding: 4px 11px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  font: inherit;
  font-size: 13px;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.spec-option:hover {
  border-color: var(--accent);
}

.spec-option[aria-pressed='true'] {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.spec-option:focus-visible,
.spec-answer:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.spec-hint {
  margin-left: 6px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.spec-answer {
  width: 100%;
  max-width: 460px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  font: inherit;
  font-size: 13px;
  color: var(--text);
}

.spec-answered {
  font-weight: 500;
}

.spec-questions.settled .spec-question > p:first-child {
  color: var(--text-muted);
}

.spec-items {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
}

.spec-item {
  display: grid;
  grid-template-columns: 24px minmax(0, 1fr);
  gap: 12px;
  padding: 14px 0;
  border-top: 1px solid var(--border);
}

.spec-item:first-child {
  padding-top: 0;
  border-top: 0;
}

.spec-mark {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--surface-subtle);
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.spec-item.doing .spec-mark {
  background: var(--accent);
  color: #fff;
}

.spec-item.passed .spec-mark {
  background: var(--ok-soft);
  color: var(--ok);
}

.spec-item.failed .spec-mark {
  background: var(--err-soft);
  color: var(--err);
}

.spec-item.skipped {
  opacity: 0.6;
}

.spec-item-body {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  font-size: 13px;
  color: var(--text-muted);
}

.spec-item-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}

.spec-repo,
.spec-item-state {
  margin-left: 6px;
  font-size: 12px;
  font-weight: 400;
  color: var(--text-muted);
}

.spec-item.passed .spec-item-state {
  color: var(--ok);
}

.spec-item.failed .spec-item-state {
  color: var(--err);
}

.spec-item.doing .spec-item-state {
  color: var(--accent);
}

.spec-done span {
  margin-right: 8px;
  color: var(--text);
  font-weight: 500;
}

.spec-note {
  color: var(--text);
}

.spec-item.failed .spec-note {
  color: var(--err);
}

@media (max-width: 720px) {
  .spec-answer {
    font-size: 16px;
  }
}
</style>
