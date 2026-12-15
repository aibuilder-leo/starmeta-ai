import { expect, it } from 'vitest';
import { DecisionBody } from '../src/rd/index';

it('binds manual confirmation to ordered, unique check positions on one evidence record', () => {
  const decision = { expectedVersion: 3, decision: 'accept' };
  expect(DecisionBody.parse(decision)).toEqual(decision);
  const manualConfirmation = { evidenceId: 'ev_1', checkIndexes: [0, 2] };
  expect(DecisionBody.parse({ ...decision, manualConfirmation }).manualConfirmation).toEqual(manualConfirmation);
  for (const checkIndexes of [[], [-1], [2, 1], [1, 1], [0.1]]) {
    expect(DecisionBody.safeParse({ ...decision, manualConfirmation: { ...manualConfirmation, checkIndexes } }).success).toBe(false);
  }
  expect(DecisionBody.safeParse({ ...decision, manualConfirmation: { ...manualConfirmation, evidenceId: '' } }).success).toBe(false);
  for (const other of ['partial', 'reject']) {
    expect(DecisionBody.safeParse({ ...decision, decision: other, manualConfirmation }).success).toBe(false);
  }
});
