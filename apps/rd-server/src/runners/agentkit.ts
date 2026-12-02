import type { ExecutionInput, ExecutionSpec } from '@starmeta-ai/contracts/rd';
import type { RemoteExecutionClient, RemoteState } from './types';

// AgentKit admission and transport remain blocked on the P0/P2 gates in rd-agentkit-runtime-plan.md.
export class AgentKitClient implements RemoteExecutionClient {
  health() { return { available: false, freeSlots: 0, reason: 'agentkit_not_admitted' }; }
  async submit(_spec: ExecutionSpec, _input: ExecutionInput, _sourceBundle?: string): Promise<{ executionId: string }> { throw new Error('agentkit_not_admitted'); }
  async lookupSubmission(_submissionId: string): Promise<{ executionId: string } | null> { throw new Error('agentkit_not_admitted'); }
  async status(_id: string): Promise<{ state: RemoteState; leaseUntil: string; epoch: number }> { throw new Error('agentkit_not_admitted'); }
  async events(_id: string, _afterSeq: number): Promise<never> { throw new Error('agentkit_not_admitted'); }
  async renewLease(_id: string, _epoch: number): Promise<{ leaseUntil: string }> { throw new Error('agentkit_not_admitted'); }
  async cancel(_id: string, _epoch: number): Promise<void> { throw new Error('agentkit_not_admitted'); }
  async reconcile(_id: string): Promise<never> { throw new Error('agentkit_not_admitted'); }
  async fetchCandidate(_id: string): Promise<string> { throw new Error('agentkit_not_admitted'); }
}
