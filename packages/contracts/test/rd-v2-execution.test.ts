import { describe, expect, it } from 'vitest';
import { AnswersBody, canStartReplacementExecution, executionAnswers, ExecutionEvent, ExecutionInput, ExecutionResult, ExecutionSpec, WpsAction,
  ExecutionHandleStates, ExecutionTransition, planHash, PublishedPlanInput, transitionExecution, UpdateProjectRetrospectiveBody } from '../src/rd';

const hash = `sha256:${'a'.repeat(64)}`;
const baseSha = '1'.repeat(40);
const input = () => ({
  goal: '检查并修改合成仓库', taskKind: 'coding', publicNumber: 'T-1001', baseSha, planConfirmed: false,
  planHash: null, answers: [], plan: null, notes: [], rework: [], previousReport: null, failureEvidence: null,
  delivery: null, allowedPaths: [], protectedPaths: ['.git/**'], commands: [],
  environmentCapabilities: ['read_code'], publisherCapabilities: [], autonomyPolicy: 'v2_publish',
  gateDecisions: { approved: [], rejected: [] }, migrationDirs: [], configBinding: { bundleHash: hash },
});
const spec = () => ({
  schemaVersion: 1, submissionId: 'submission-1', sessionId: 'session-1', runId: 'run-1', attemptId: 'attempt-1',
  epoch: 1, nodeType: 'understand', inputDigest: hash, authorization: null, approvedGateDigests: [],
  rejectedGateDigests: [], deadlineAt: '2030-01-01T00:00:00Z', baseSha, sourceBundleDigest: hash, runnerKind: 'cloud',
});

describe('execution contracts', () => {
  it('accepts one option or a bounded free-text answer per entry and marks free text in the execution input', () => {
    const option = { questionId: 'q1', optionId: 'o' };
    const text = { questionId: 'q2', text: '自己的回答' };
    const body = { expectedVersion: 1, answers: [option, { ...text, text: '  自己的回答  ' }] };
    const action = { actionId: 'a', sender: { userId: 'user', name: '用户' }, sessionId: 's', kind: 'answer' };
    expect(AnswersBody.parse(body).answers).toEqual([option, text]);
    expect(WpsAction.parse({ ...action, ...body })).toMatchObject({ answers: [option, text] });
    for (const invalid of [{ questionId: 'q' }, { ...text, text: ' ' }, { ...text, text: 'a'.repeat(501) }, { ...text, optionId: 'o' }]) {
      expect(AnswersBody.safeParse({ ...body, answers: [invalid] }).success).toBe(false);
      expect(WpsAction.safeParse({ ...action, ...body, answers: [invalid] }).success).toBe(false);
    }
    const marked = [option, { ...text, source: 'untrusted_question_answer' }];
    expect(ExecutionInput.parse({ ...input(), answers: executionAnswers([option, text]) }).answers).toEqual(marked);
    expect(ExecutionInput.safeParse({ ...input(), answers: [text] }).success).toBe(false);
  });

  it('uses strict serializable specs and sanitized inputs', () => {
    expect(ExecutionSpec.parse(spec())).toEqual(spec());
    expect(ExecutionInput.parse(input())).toEqual(input());
    expect(ExecutionInput.parse({ ...input(), rememberAllowed: false }).rememberAllowed).toBe(false);
    expect(ExecutionSpec.safeParse({ ...spec(), cwd: '/tmp/private' }).success).toBe(false);
    expect(ExecutionSpec.safeParse({ ...spec(), sessionId: '/tmp/private' }).success).toBe(false);
    expect(ExecutionInput.safeParse({ ...input(), configBinding: { bundleHash: hash, bundlePath: '/private/bundle' } }).success).toBe(false);
    expect(ExecutionInput.safeParse({ ...input(), commands: [{ id: 'test', kind: 'test', argv: ['node'], cwd: '/tmp', required: true, timeoutMs: 1000, resultFormat: 'exit_code' }] }).success).toBe(false);
    const serialized = JSON.stringify([ExecutionSpec.parse(spec()), ExecutionInput.parse(input())]);
    expect(serialized).not.toMatch(/\/Users\/|\/tmp\/|Bearer |sk-[A-Za-z0-9_-]{12,}/);
  });
  it('rejects invented result fields and validates candidate bundle digests', () => {
    const delivery = { type: 'submit_delivery', changedPaths: ['src/a.ts'], candidateBundleDigest: hash };
    expect(ExecutionResult.parse(delivery)).toEqual(delivery);
    expect(ExecutionResult.safeParse({ ...delivery, claimedSha: baseSha }).success).toBe(false);
    expect(ExecutionResult.safeParse({ ...delivery, changedPaths: ['../escape'] }).success).toBe(false);
    expect(ExecutionEvent.safeParse({ executionId: 'r', seq: 0, epoch: 1, kind: 'progress', at: spec().deadlineAt, payload: {} }).success).toBe(false);
  });
  it('binds nonempty child plans to the authorization plan hash without changing legacy hashes', () => {
    const draft = { goal: 'g', context: {}, stages: [], acceptance: [], allowedPaths: ['src/**'], forbidden: [], delivery: 'diff' };
    const child = { childKey: 'api', goal: 'implement', allowedPaths: ['src/api/**'], runnerPref: 'local', dependsOn: [] };
    expect(planHash({ ...draft, children: [] })).toBe(planHash(draft));
    expect(planHash({ ...draft, children: [child] })).not.toBe(planHash(draft));
    expect(PublishedPlanInput.parse({ summary: 's', stages: [{ title: 'x' }], allowedPaths: ['src/**'], acceptance: ['ok'], delivery: 'diff' }).children).toEqual([]);
    expect(PublishedPlanInput.safeParse({ summary: 's', stages: [{ title: 'x' }], allowedPaths: ['src/**'], acceptance: ['ok'], delivery: 'diff', children: Array(5).fill(child) }).success).toBe(false);
  });
  it('permits only the prescribed lifecycle transitions', () => {
    const allowed = {
      submitting: { accept: 'accepted', reject: 'failed' },
      accepted: { start: 'running', cancel: 'cancel_requested', lost: 'reconciling' },
      running: { succeed: 'succeeded', fail: 'failed', cancel: 'cancel_requested', lost: 'reconciling' },
      cancel_requested: { confirm_stop: 'stopped_confirmed', stop_timeout: 'stop_unconfirmed', lost: 'reconciling' },
      stop_unconfirmed: { confirm_stop: 'stopped_confirmed', lost: 'reconciling' },
      reconciling: { reconciled_running: 'running', reconciled_succeeded: 'succeeded', reconciled_failed: 'failed',
        reconciled_stopped: 'stopped_confirmed', stop_timeout: 'stop_unconfirmed', cancel: 'cancel_requested' },
    } as const;
    for (const from of ExecutionHandleStates) for (const event of ExecutionTransition.options) {
      const expected = (allowed as Partial<Record<typeof from, Partial<Record<typeof event, string>>>>)[from]?.[event];
      if (expected) expect(transitionExecution(from, event)).toBe(expected);
      else expect(() => transitionExecution(from, event)).toThrow();
    }
    for (const state of ['submitting', 'accepted', 'running', 'cancel_requested', 'reconciling', 'stop_unconfirmed'] as const) expect(canStartReplacementExecution(state)).toBe(false);
    expect(transitionExecution(transitionExecution('running', 'lost'), 'stop_timeout')).toBe('stop_unconfirmed');
    expect(transitionExecution(transitionExecution('stop_unconfirmed', 'lost'), 'reconciled_stopped')).toBe('stopped_confirmed');
  });

  it('parses only the retrospective switch fields', () => {
    expect(UpdateProjectRetrospectiveBody.parse({ expectedVersion: 1, enabled: true })).toEqual({ expectedVersion: 1, enabled: true });
    expect(UpdateProjectRetrospectiveBody.safeParse({ expectedVersion: 1, enabled: true, extra: 1 }).success).toBe(false);
    expect(UpdateProjectRetrospectiveBody.safeParse({ expectedVersion: 1, enabled: 'yes' }).success).toBe(false);
  });
});
