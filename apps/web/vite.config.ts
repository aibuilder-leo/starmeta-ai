import react from '@vitejs/plugin-react';
import { dshClientBundle } from './dsh-client-bundle.ts';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, projectRoot, '');
  const target = process.env.STARMATE_URL ?? env.STARMATE_URL ?? 'http://127.0.0.1:4010';
  const proxy = { '/rd-api': { target, changeOrigin: true, rewrite: (path: string) => path.replace(/^\/rd-api/, '') } };
  return {
    // The same image serves the root and shared-host installations. The server sets <base>.
    base: './',
    plugins: [dshClientBundle(), react()],
    resolve: { dedupe: ['react', 'react-dom', '@deepseek-ai/cordis'] },
    // Only Vite's default VITE_ prefix reaches the browser. Server credentials stay private.
    envDir: projectRoot,
    server: {
      host: '127.0.0.1',
      proxy,
    },
    preview: {
      host: '127.0.0.1',
      proxy,
    },
  };
});
