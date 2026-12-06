import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

const maxWorkers = Math.max(2, Math.floor(availableParallelism() / 2));

// Existing RD boundary and reliability assertions.
export default defineConfig({ test: { include: ['apps/rd-server/test/{runtime-boundaries,reliability,review-regressions,verification,review-report,publisher,dependency-cache,coding-artifacts,coding-delivery,v2-sessions,v2-triggers,v2-runners,v2-tree,v2-knowledge,v2-wps,v2-runtime-guards,v2-publish-reconcile,gitlab-preflight,github-and-projects,knowledge-agentkit,knowledge-snapshots,knowledge-session,v3-verify,v3-candidate-gate,v3-platform,edit-file,search}.test.ts'], testTimeout: 60000, hookTimeout: 60000, pool: 'forks', maxWorkers, env: { STARMATE_LOG_LEVEL: process.env.STARMATE_LOG_LEVEL ?? 'silent' } } });
