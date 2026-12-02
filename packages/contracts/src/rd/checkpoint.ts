import { z } from 'zod';
import { ContentHash, GitCommitSha } from './evidence';

export const CheckpointKinds = ['plan_published', 'stage_done', 'verify_done', 'before_gate', 'before_runner_switch'] as const;
export const Checkpoint = z.object({
  sessionId: z.string().min(1), runId: z.string().min(1), epoch: z.number().int().positive(), seq: z.number().int().positive(),
  kind: z.enum(CheckpointKinds), headSha: GitCommitSha.nullable(), workspaceDigest: ContentHash, planHash: ContentHash,
  stageIndex: z.number().int().nonnegative(), createdAt: z.string().datetime(),
}).strict();
export type Checkpoint = z.infer<typeof Checkpoint>;
export const FailureClass = z.enum(['runtime_transient', 'verification_failed', 'external_unknown', 'policy_denied', 'budget_exhausted']);
export type FailureClass = z.infer<typeof FailureClass>;
export interface RetryPolicy { maxStageRetries: number; freshSessionAfter: number }
export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze({ maxStageRetries: 3, freshSessionAfter: 2 });
export function nextRetryDecision(failure: FailureClass, attemptsSoFar: number, policy: Readonly<RetryPolicy> = DEFAULT_RETRY_POLICY): 'retry_same_session' | 'retry_fresh_session' | 'reconcile_first' | 'give_up' {
  if (failure === 'policy_denied' || failure === 'budget_exhausted') return 'give_up';
  if (failure === 'external_unknown') return 'reconcile_first';
  if (attemptsSoFar >= policy.maxStageRetries) return 'give_up';
  return attemptsSoFar >= policy.freshSessionAfter ? 'retry_fresh_session' : 'retry_same_session';
}
export const ExecutionHandleStates = ['submitting', 'accepted', 'running', 'cancel_requested', 'stopped_confirmed', 'succeeded', 'failed', 'reconciling', 'stop_unconfirmed'] as const;
export type ExecutionHandleState = (typeof ExecutionHandleStates)[number];
export function isExecutionSettled(state: ExecutionHandleState): boolean {
  return state === 'stopped_confirmed' || state === 'succeeded' || state === 'failed';
}
export function canStartReplacementExecution(previous: ExecutionHandleState | null): boolean {
  return previous === null || isExecutionSettled(previous);
}
