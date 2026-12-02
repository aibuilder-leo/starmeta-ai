import { describe, expect, it } from 'vitest';
import { canStartReplacementExecution, isExecutionSettled, nextRetryDecision } from '../src/rd';

describe('execution recovery', () => {
  it('reconciles unknown external effects before retry', () => {
    expect(nextRetryDecision('external_unknown', 9)).toBe('reconcile_first');
    expect(nextRetryDecision('policy_denied', 0)).toBe('give_up');
    expect(nextRetryDecision('verification_failed', 0)).toBe('retry_same_session');
    expect(nextRetryDecision('verification_failed', 2)).toBe('retry_fresh_session');
    expect(nextRetryDecision('verification_failed', 3)).toBe('give_up');
  });
  it('only replaces confirmed settled executions', () => {
    expect(canStartReplacementExecution(null)).toBe(true);
    expect(isExecutionSettled('succeeded')).toBe(true);
    expect(canStartReplacementExecution('stop_unconfirmed')).toBe(false);
    expect(canStartReplacementExecution('reconciling')).toBe(false);
    expect(canStartReplacementExecution('stopped_confirmed')).toBe(true);
  });
});
