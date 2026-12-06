import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

const maxWorkers = Math.max(2, Math.floor(availableParallelism() / 2));

export default defineConfig({ test: { include: ['apps/rd-server/test/**/*.test.ts', 'packages/contracts/test/**/*.test.ts'], testTimeout: 60000, hookTimeout: 60000, pool: 'forks', maxWorkers, env: { STARMATE_LOG_LEVEL: process.env.STARMATE_LOG_LEVEL ?? 'silent' } } });
