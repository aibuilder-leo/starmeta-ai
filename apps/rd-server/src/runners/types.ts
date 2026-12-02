import type { ExecutionEvent, ExecutionInput, ExecutionResult, ExecutionSpec, RunnerKind } from '@starmeta-ai/contracts/rd';
import type { AttemptContext, RuntimeResult } from '../runtime';

export interface RunnerHealth { available: boolean; freeSlots: number; reason?: string }
export interface Runner {
  readonly id: string;
  readonly kind: RunnerKind;
  readonly label: string;
  health(): RunnerHealth;
  run(req: AttemptContext): Promise<RuntimeResult>;
}

export type RemoteState = 'accepted' | 'running' | 'succeeded' | 'failed' | 'stopped_confirmed' | 'stop_unconfirmed';
export interface RemoteExecutionClient {
  health(): RunnerHealth;
  submit(spec: ExecutionSpec, input: ExecutionInput, sourceBundle?: string): Promise<{ executionId: string }>;
  lookupSubmission(submissionId: string): Promise<{ executionId: string } | null>;
  status(id: string): Promise<{ state: RemoteState; leaseUntil: string; epoch: number }>;
  events(id: string, afterSeq: number): Promise<ExecutionEvent[]>;
  renewLease(id: string, epoch: number): Promise<{ leaseUntil: string }>;
  cancel(id: string, epoch: number): Promise<void>;
  reconcile(id: string): Promise<{ state: RemoteState; result?: ExecutionResult }>;
  fetchCandidate(id: string): Promise<string>;
}
