<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { answerInput, type InputAnswer } from '../services/agentApi';
import type { InputField, InputPurpose } from '../types/agent';

// What the agent needs from the user, filled in right here: a text message
// code, an account, a choice, a Git token. The values go to the server once
// and are used from there; nothing in the chat keeps them. The form sends
// itself, so a rejected answer shows next to the fields and loses nothing.
const props = defineProps<{ id: string; fields: InputField[]; purpose?: InputPurpose }>();

const forPage = computed(() => props.purpose !== 'credential');

const values = reactive<Record<string, string>>(Object.fromEntries(props.fields.map((f) => [f.name, ''])));
const root = ref<HTMLFormElement | null>(null);
const sending = ref<InputAnswer['decision'] | null>(null);
const error = ref('');

const complete = computed(() => props.fields.every((f) => values[f.name].trim() !== ''));

async function answer(a: InputAnswer): Promise<void> {
  if (sending.value) return;
  sending.value = a.decision;
  error.value = '';
  try {
    // Stays busy afterwards: the form goes away when the agent moves on.
    await answerInput(props.id, a);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '没提交上，再试一次';
    sending.value = null;
  }
}

function submit(): void {
  if (complete.value) void answer({ decision: 'fill', values: { ...values } });
}

onMounted(() => {
  // Ready to type, unless the user is in the middle of writing something.
  const at = document.activeElement as (HTMLElement & { value?: string }) | null;
  if (at && at !== document.body && (at.value || at.isContentEditable)) return;
  root.value?.querySelector<HTMLElement>('input, select')?.focus({ preventScroll: true });
});
</script>

<template>
  <form ref="root" class="input-form" autocomplete="off" @submit.prevent="submit">
    <label v-for="f in fields" :key="f.name" class="input-field">
      <span class="input-label">{{ f.label }}</span>
      <select v-if="f.type === 'select'" v-model="values[f.name]" class="input-box" :disabled="!!sending">
        <option value="" disabled>请选择</option>
        <option v-for="o in f.options" :key="o" :value="o">{{ o }}</option>
      </select>
      <input
        v-else
        v-model="values[f.name]"
        class="input-box"
        :class="{ code: f.type === 'code' }"
        :type="f.type === 'password' ? 'password' : 'text'"
        :inputmode="f.type === 'code' ? 'numeric' : undefined"
        :autocomplete="f.type === 'code' ? 'one-time-code' : f.type === 'password' ? 'new-password' : 'off'"
        :placeholder="f.hint"
        :disabled="!!sending"
        maxlength="2000"
        autocapitalize="off"
        spellcheck="false"
      />
    </label>
    <p v-if="error" class="input-error" role="alert">{{ error }}</p>
    <div class="input-actions">
      <button type="submit" class="btn-primary small" :disabled="!complete || !!sending">
        {{ sending === 'fill' ? '正在提交…' : '填好了，继续' }}
      </button>
      <button v-if="forPage" type="button" class="input-link" :disabled="!!sending" @click="answer({ decision: 'manual' })">我去浏览器里弄</button>
      <button type="button" class="input-link" :disabled="!!sending" @click="answer({ decision: 'deny' })">跳过</button>
    </div>
    <p class="input-note">{{ forPage ? '填的内容直接写进页面，不进聊天记录。' : '加密存在服务器上，只用来访问这个地址，不进聊天记录，也不交给模型。' }}</p>
  </form>
</template>

<style scoped>
.input-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.input-field {
  display: flex;
  align-items: center;
  gap: 10px;
}

.input-label {
  flex: 0 0 auto;
  min-width: 64px;
  max-width: 40%;
  font-size: 12.5px;
  color: var(--text);
}

.input-box {
  flex: 1;
  min-width: 0;
  height: 34px;
  padding: 0 10px;
  border: 1px solid #e5cf8f;
  border-radius: 8px;
  background: var(--surface);
  font: inherit;
  font-size: 14px;
  color: var(--text);
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.input-box.code {
  font-size: 16px;
  letter-spacing: 0.18em;
  font-variant-numeric: tabular-nums;
}

.input-box.code::placeholder {
  font-size: 13px;
  letter-spacing: 0;
}

.input-box:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14);
}

.input-box:disabled {
  color: var(--text-muted);
  background: var(--surface-subtle);
}

.input-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  margin-top: 2px;
}

.input-actions .small {
  height: 30px;
  padding: 0 14px;
}

.input-link {
  padding: 4px 0;
  border: 0;
  background: none;
  font: inherit;
  font-size: 12.5px;
  color: var(--text-muted);
  cursor: pointer;
}

.input-link:hover:not(:disabled) {
  color: var(--accent);
  text-decoration: underline;
}

.input-link:disabled {
  opacity: 0.5;
  cursor: default;
}

.input-note,
.input-error {
  margin: 0;
  font-size: 12px;
  color: var(--text-muted);
}

.input-error {
  color: var(--err);
}

/* iOS zooms the page into any field under 16px. */
@media (max-width: 720px) {
  .input-box {
    font-size: 16px;
  }
}
</style>
