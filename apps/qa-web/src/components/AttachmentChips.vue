<script setup lang="ts">
import { ref } from 'vue';
import { fileUrl } from '../services/agentApi';
import type { Attachment } from '../types/agent';
import { formatSize } from '../utils/agentHelpers';
import AgentIcon from './AgentIcon.vue';

// The files a message came with: pictures as thumbnails, the rest by name.
defineProps<{ conversationId: string; files: Attachment[] }>();
const broken = ref(new Set<string>());
const isPicture = (f: Attachment): boolean => f.kind === 'image' && /\.(png|jpe?g|gif|webp)$/i.test(f.name) && !broken.value.has(f.id);
</script>

<template>
  <ul class="file-chips" aria-label="附件">
    <li v-for="f in files" :key="f.id">
      <a class="file-chip" :class="{ picture: isPicture(f) }" :href="fileUrl(conversationId, f.id)" target="_blank" rel="noopener" :title="f.about">
        <img v-if="isPicture(f)" :src="fileUrl(conversationId, f.id)" :alt="f.name" loading="lazy" @error="broken.add(f.id)" />
        <template v-else>
          <AgentIcon :name="f.kind === 'image' ? 'image' : 'file'" :size="15" />
          <span class="file-name">{{ f.name }}</span>
          <span class="file-size">{{ formatSize(f.size) }}</span>
        </template>
      </a>
    </li>
  </ul>
</template>

<style scoped>
.file-chips {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  max-width: 100%;
  margin: 0;
  padding: 0;
  list-style: none;
}

.file-chips li {
  min-width: 0;
  max-width: 100%;
}

.file-chip {
  display: flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
  min-height: 34px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  font-size: 12.5px;
  color: var(--text);
  text-decoration: none;
}

.file-chip:hover,
.file-chip:focus-visible {
  border-color: var(--accent);
}

.file-chip svg {
  flex: none;
  color: var(--text-muted);
}

.file-chip.picture {
  padding: 0;
  overflow: hidden;
}

.file-chip img {
  display: block;
  max-width: 180px;
  max-height: 140px;
  object-fit: cover;
}

.file-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-size {
  flex: none;
  color: var(--text-muted);
  font-size: 11.5px;
}
</style>
