import { z } from 'zod';
import { RunnerPreference } from './runner';

const ChildKey = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
export const ChildSessionRequest = z.object({
  childKey: ChildKey, goal: z.string().min(1).max(2000),
  allowedPaths: z.array(z.string().min(1)).min(1).max(20),
  runnerPref: RunnerPreference.default('auto'), dependsOn: z.array(ChildKey).default([]),
}).strict();
export type ChildSessionRequest = z.infer<typeof ChildSessionRequest>;
