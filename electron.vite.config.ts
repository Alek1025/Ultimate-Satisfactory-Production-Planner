import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

export default defineConfig({
  main: {
    build: {
      outDir: 'out/main',
      rollupOptions: { input: {
        main: resolve('src/desktop/main.ts'),
        engine: resolve('src/desktop/engine.ts'),
        solver: resolve('src/desktop/solver.ts'),
        'solver-thread': resolve('src/solver/process/thread.ts'),
      } },
    },
  },
  preload: {
    build: {
      outDir: 'out/preload',
      rollupOptions: { input: { preload: resolve('src/desktop/preload.ts') }, output: { format: 'cjs', entryFileNames: '[name].cjs' } },
    },
  },
  renderer: {
    root: 'desktop',
    plugins: [react()],
    build: {
      outDir: resolve('out/renderer'),
      rollupOptions: { input: resolve('desktop/index.html') },
    },
  },
});
