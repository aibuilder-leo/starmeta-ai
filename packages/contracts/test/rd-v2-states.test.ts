import { describe, expect, it } from 'vitest';
import { transitionTask, runOpenFor, statesForView, SessionInboxStates, WaitReasons } from '../src/rd';
import type { TaskEvent, TaskState, WaitReason } from '../src/rd';

describe('v2 task transitions', () => {
  const added: [TaskState, WaitReason | null, TaskEvent, TaskState, WaitReason | null][] = [
    ['queued', null, 'dispatch', 'understanding', null], ['understanding', null, 'publish_plan', 'running', null],
    ...(['understanding', 'running', 'verifying'] as TaskState[]).map((s): [TaskState, null, TaskEvent, TaskState, WaitReason] => [s, null, 'gate_open', 'waiting', 'gate']),
    ['waiting', 'gate', 'gate_approve', 'running', null], ['waiting', 'gate', 'gate_reject', 'running', null],
    ['waiting', 'question', 'question_timeout', 'understanding', null], ['running', null, 'runner_lost', 'stopped', null],
    ['verifying', null, 'runner_lost', 'stopped', null], ['stopped', null, 'recover', 'running', null],
    ['running', null, 'children_settled', 'running', null], ['review', 'review', 'mark_done', 'done', null],
    ['review', 'review', 'mr_merged', 'done', null],
  ];
  it('accepts every v2 edge and rejects it by default', () => {
    for (const [state, reason, event, next, waitReason] of added) {
      expect(transitionTask(state, reason, event, 'v2_publish')).toEqual({ state: next, waitReason });
      expect(() => transitionTask(state, reason, event)).toThrow();
    }
    expect(transitionTask('queued', null, 'cancel', 'v2_publish').state).toBe('cancelled');
  });
  it('preserves v1 and removes only the specified plan edges in v2', () => {
    const removed: [TaskState, WaitReason | null, TaskEvent][] = [
      ['understanding', null, 'draft_plan'], ['understanding', null, 'present_plan'], ['waiting', 'question', 'present_plan'],
      ['waiting', 'plan', 'confirm'], ['running', null, 'scope_upgrade'], ['verifying', null, 'scope_upgrade'],
      ['review', 'review', 'scope_upgrade'], ['review', 'review', 'partial'],
    ];
    for (const [state, reason, event] of removed) {
      expect(() => transitionTask(state, reason, event, 'v2_publish')).toThrow();
      expect(() => transitionTask(state, reason, event)).not.toThrow();
    }
    expect(transitionTask('stopped', null, 'resume_verify', 'v2_publish').state).toBe('verifying');
    expect(runOpenFor('gate_decision').newRun).toBe(false);
    expect(runOpenFor('recover').newRun).toBe(false);
    expect(statesForView('inbox')).toEqual(['waiting', 'review']);
    expect(SessionInboxStates).toContain('failed');
  });
});

describe('R2 publish and R1 budget transitions', () => {
  const v2Only: [TaskState, WaitReason | null, TaskEvent, TaskState, WaitReason | null][] = [
    ['verifying', null, 'publish_unknown', 'waiting', 'publish'],
    ['waiting', 'publish', 'publish_confirmed', 'review', 'review'],
    ['waiting', 'publish', 'publish_retry', 'verifying', null],
    ['waiting', 'publish', 'publish_conflict', 'failed', null],
    ['waiting', 'gate', 'budget_stop', 'failed', null],
  ];
  it('adds publish and budget_stop edges only for v2', () => {
    for (const [state, reason, event, next, waitReason] of v2Only) {
      expect(transitionTask(state, reason, event, 'v2_publish')).toEqual({ state: next, waitReason });
      try {
        transitionTask(state, reason, event);
        throw new Error('v1 must reject the edge');
      } catch (error) {
        expect((error as { code?: string }).code).toBe('illegal_transition');
      }
    }
    expect(WaitReasons).toContain('publish');
  });
  it('keeps waiting/publish non-pausable but cancellable', () => {
    try {
      transitionTask('waiting', 'publish', 'pause', 'v2_publish');
      throw new Error('pause must be illegal');
    } catch (error) {
      expect((error as { code?: string }).code).toBe('illegal_transition');
    }
    expect(() => transitionTask('waiting', 'publish', 'pause')).toThrow();
    expect(transitionTask('waiting', 'publish', 'cancel', 'v2_publish')).toEqual({ state: 'cancelled', waitReason: null });
    expect(transitionTask('waiting', 'gate', 'pause', 'v2_publish')).toEqual({ state: 'stopped', waitReason: null });
    expect(() => transitionTask('waiting', 'publish', 'resume', 'v2_publish')).toThrow();
  });
});
