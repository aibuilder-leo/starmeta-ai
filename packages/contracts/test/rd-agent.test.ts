import { describe, expect, it } from 'vitest';
import {
  ErrorCodes,
  RdError,
  assertAcyclic,
  assertEdgeKind,
  canonicalJson,
  inheritBudget,
  initialBudget,
  planHash,
  requestHash,
  runOpenFor,
  statesForView,
  transitionEmployee,
  transitionTask,
  validateSubtasks,
} from '../src/rd/index';

describe('rd-agent 状态转移', () => {
  it('员工只允许文档里的边', () => {
    expect(transitionEmployee('creating', 'probe_ok')).toBe('ready');
    expect(transitionEmployee('creating', 'probe_fail')).toBe('needs_setup');
    expect(transitionEmployee('needs_setup', 'retry')).toBe('creating');
    expect(transitionEmployee('ready', 'pause')).toBe('paused');
    expect(transitionEmployee('paused', 'disable')).toBe('disabled');
    expect(() => transitionEmployee('disabled', 'resume')).toThrow(RdError);
    try {
      transitionEmployee('ready', 'probe_ok');
    } catch (error) {
      expect(error).toBeInstanceOf(RdError);
      expect((error as RdError).code).toBe(ErrorCodes.illegal_transition);
    }
  });

  it('同一 Run 跨等待；只有 retry / rework / scope_upgrade 开新 Run', () => {
    expect(transitionTask('understanding', null, 'ask')).toEqual({ state: 'waiting', waitReason: 'question' });
    expect(transitionTask('waiting', 'question', 'resume_understand')).toEqual({ state: 'understanding', waitReason: null });
    expect(transitionTask('understanding', null, 'draft_plan')).toEqual({ state: 'waiting', waitReason: 'plan' });
    expect(transitionTask('waiting', 'plan', 'confirm')).toEqual({ state: 'running', waitReason: null });
    expect(transitionTask('running', null, 'start_verify')).toEqual({ state: 'verifying', waitReason: null });
    expect(transitionTask('verifying', null, 'verify_pass')).toEqual({ state: 'review', waitReason: 'review' });
    expect(transitionTask('review', 'review', 'accept')).toEqual({ state: 'done', waitReason: null });
    expect(transitionTask('review', 'review', 'rework')).toEqual({ state: 'running', waitReason: null });
    expect(transitionTask('review', 'review', 'scope_upgrade')).toEqual({ state: 'waiting', waitReason: 'plan' });
    expect(transitionTask('running', null, 'scope_upgrade')).toEqual({ state: 'waiting', waitReason: 'plan' });
    expect(transitionTask('failed', null, 'retry')).toEqual({ state: 'running', waitReason: null });
    expect(transitionTask('running', null, 'pause')).toEqual({ state: 'stopped', waitReason: null });
    expect(transitionTask('stopped', null, 'resume')).toEqual({ state: 'running', waitReason: null });
    expect(transitionTask('waiting', 'plan', 'cancel')).toEqual({ state: 'cancelled', waitReason: null });
    expect(() => transitionTask('understanding', null, 'confirm')).toThrow(RdError);
    expect(() => transitionTask('done', null, 'cancel')).toThrow(RdError);
    expect(runOpenFor('answer').newRun).toBe(false);
    expect(runOpenFor('confirm').newRun).toBe(false);
    expect(runOpenFor('resume').newRun).toBe(false);
    expect(runOpenFor('retry')).toEqual({ newRun: true, trigger: 'retry' });
    expect(runOpenFor('rework')).toEqual({ newRun: true, trigger: 'rework' });
    expect(runOpenFor('scope_upgrade')).toEqual({ newRun: true, trigger: 'scope_upgrade' });
  });

  it('列表分区不把待验收放进最近交付', () => {
    expect(statesForView('inbox')).toEqual(['waiting', 'review']);
    expect(statesForView('active')).not.toContain('review');
    expect(statesForView('recent')).not.toContain('review');
    expect(statesForView('recent')).not.toContain('waiting');
  });

  it('runtime failures retain explicit checkpoint recovery and cannot overwrite terminal states', () => {
    for (const state of ['understanding', 'running', 'verifying'] as const) {
      expect(transitionTask(state, null, 'runtime_fail')).toEqual({ state: 'failed', waitReason: null });
    }
    expect(transitionTask('understanding', null, 'block')).toEqual({ state: 'waiting', waitReason: 'resource' });
    expect(transitionTask('understanding', null, 'pause')).toEqual({ state: 'stopped', waitReason: null });
    for (const [state, reason] of [['stopped', null], ['waiting', 'resource']] as const) {
      expect(transitionTask(state, reason, 'resume_understand').state).toBe('understanding');
      expect(transitionTask(state, reason, 'resume_verify').state).toBe('verifying');
    }
    expect(transitionTask('failed', null, 'retry_understand').state).toBe('understanding');
    expect(transitionTask('failed', null, 'retry_verify').state).toBe('verifying');
    for (const state of ['done', 'partial', 'cancelled'] as const) {
      expect(() => transitionTask(state, null, 'runtime_fail')).toThrow(RdError);
      expect(() => transitionTask(state, null, 'cancel')).toThrow(RdError);
    }
    expect(() => transitionTask('review', 'review', 'runtime_fail')).toThrow(RdError);
  });
});

describe('rd-agent 图边', () => {
  it('只接受 dependsOn，拒绝 parallel_with 与环', () => {
    expect(() => assertEdgeKind({ kind: 'dependsOn' })).not.toThrow();
    expect(() => assertEdgeKind({})).not.toThrow();
    expect(() => assertEdgeKind({ kind: 'parallel_with' })).toThrow(RdError);
    expect(() => assertEdgeKind({ kind: 'integrates_into' })).toThrow(RdError);
    expect(() => assertAcyclic([
      { from: 'a', to: 'b', kind: 'dependsOn' },
      { from: 'b', to: 'c' },
    ])).not.toThrow();
    try {
      assertAcyclic([
        { from: 'a', to: 'b', kind: 'after' },
      ]);
    } catch (error) {
      expect((error as RdError).code).toBe(ErrorCodes.illegal_edge);
    }
    expect(() => assertAcyclic([
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
    ])).toThrow(RdError);
  });

  it('子任务校验拒绝评审可写、worker 再委派和超深', () => {
    expect(() => validateSubtasks([
      { clientKey: 'a1', role: 'analyze', title: '读', writable: false, dependsOn: [] },
      { clientKey: 'w1', role: 'implement', title: '写', writable: true, dependsOn: ['a1'] },
      { clientKey: 'integ', role: 'integrate', title: '合', dependsOn: ['w1'] },
    ], { callerRole: 'manager' })).not.toThrow();
    expect(() => validateSubtasks([
      { clientKey: 'r1', role: 'review', title: '审', writable: true, dependsOn: [] },
    ], { callerRole: 'manager' })).toThrow(RdError);
    expect(() => validateSubtasks([
      { clientKey: 'm2', role: 'manager', title: '再委派', dependsOn: [] },
    ], { callerRole: 'manager' })).toThrow(RdError);
    expect(() => validateSubtasks([
      { clientKey: 'a', role: 'analyze', title: 'a', edgeKind: 'parallel_with' },
    ])).toThrow(RdError);
    expect(() => validateSubtasks([
      { clientKey: 'a', role: 'analyze', title: 'a' },
    ], { callerRole: 'implement' })).toThrow(RdError);
  });
});

describe('rd-agent 幂等与计划哈希', () => {
  it('相同语义不同键序得到同一哈希，预算继承不清零', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
    const body = { goal: '修复导出', employeeId: 'emp_1' };
    expect(requestHash(body)).toBe(requestHash({ employeeId: 'emp_1', goal: '修复导出' }));
    expect(requestHash(body)).not.toBe(requestHash({ ...body, goal: '另一个目标' }));
    const plan = {
      goal: '修复导出',
      context: { baseline: 'abc' },
      stages: [{ name: '编码', detail: '写 BOM' }],
      acceptance: ['测试通过'],
      allowedPaths: ['src/**'],
      forbidden: ['合并'],
      delivery: 'merge_request',
    };
    expect(planHash(plan)).toBe(planHash({ ...plan, acceptance: ['测试通过'] }));
    expect(planHash(plan)).not.toBe(planHash({ ...plan, delivery: 'diff' }));
    expect(planHash(plan)).toBe(planHash({ ...plan, acceptanceChecks: [] }));
    expect(planHash(plan)).not.toBe(planHash({ ...plan, acceptanceChecks: [{ text: '测试通过', commandIds: ['regression'], required: true }] }));
    const budget = initialBudget({ spentMs: 50, verifyFails: 2, humanRetries: 1 });
    expect(inheritBudget(budget)).toEqual(budget);
    expect(inheritBudget(budget)).not.toBe(budget);
  });
});
