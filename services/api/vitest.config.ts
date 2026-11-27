import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { maxWorkers: 1, fileParallelism: false, hookTimeout: 120_000, testTimeout: 60_000 } });
