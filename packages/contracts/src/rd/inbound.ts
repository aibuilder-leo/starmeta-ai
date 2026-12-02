import { z } from 'zod';
import { ErrorCodes, RdError } from './errors';

export const InboundSource = z.enum(['web', 'im_wps', 'schedule', 'gitlab_event', 'api']);
export type InboundSource = z.infer<typeof InboundSource>;
export const InboundEnvelope = z.object({
  source: InboundSource, dedupeKey: z.string().min(1).max(300), occurredAt: z.string().datetime(),
  actor: z.object({ kind: z.enum(['local_user', 'im_user', 'gitlab_user', 'system', 'api_client']), externalId: z.string().min(1).max(200) }).strict(),
  projectHint: z.string().optional(), employeeHint: z.string().optional(), text: z.string().max(8000),
  refs: z.record(z.string(), z.string().max(500)).default({}), triggerId: z.string().optional(),
}).strict();
export type InboundEnvelope = z.infer<typeof InboundEnvelope>;
export function inboundDedupeKey(source: InboundSource, externalId: string): string {
  if (!externalId.trim()) throw new RdError(ErrorCodes.validation, 'External ID is required');
  return `${source}:${externalId}`;
}
export const OutboxStates = ['pending', 'sending', 'sent', 'failed_retryable', 'failed_final', 'unknown'] as const;
export type OutboxState = (typeof OutboxStates)[number];
export function transitionOutbox(from: OutboxState, event: 'claim' | 'ack' | 'retryable_error' | 'final_error' | 'timeout' | 'reconciled_sent' | 'reconciled_missing'): OutboxState {
  const edges: Record<string, OutboxState> = {
    'pending:claim': 'sending', 'failed_retryable:claim': 'sending', 'sending:ack': 'sent',
    'sending:retryable_error': 'failed_retryable', 'sending:final_error': 'failed_final', 'sending:timeout': 'unknown',
    'unknown:reconciled_sent': 'sent', 'unknown:reconciled_missing': 'failed_retryable',
  };
  const next = edges[`${from}:${event}`];
  if (!next) throw new RdError(ErrorCodes.illegal_transition, 'Invalid outbox transition');
  return next;
}
export const OUTBOX_MAX_ATTEMPTS = 6;
export function outboxBackoffMs(attempt: number): number { return Math.min(1000 * 2 ** attempt, 15 * 60 * 1000); }
