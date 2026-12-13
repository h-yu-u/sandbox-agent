import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.QA_BFF_URL || 'http://127.0.0.1:8787',
        changeOrigin: true,
        // The BFF refuses requests without this token when QA_BFF_TOKEN is set.
        headers: process.env.QA_BFF_TOKEN ? { Authorization: `Bearer ${process.env.QA_BFF_TOKEN}` } : {},
      },
    },
  },
});
