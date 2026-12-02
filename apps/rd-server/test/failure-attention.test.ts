import { describe, expect, it } from 'vitest';
import { FAILURE_ATTENTION_TEXT, GENERIC_FAILURE_ATTENTION_TEXT, failureAttentionText } from '../src/control-plane';
import { FakeRuntime, type RuntimeFailureCode } from '../src/runtime';
import { hire, removeTestDir, tempServer, toPlan } from './helpers';

/**
 * Y1-8（第三轮复核问题 8）：首页失败摘要原来只覆盖 5 个失败码，运行时失败与验证失败的
 * 常见码都落到通用文案。表必须按平台失败码给固定中文文案，表外的码用统一通用文案，
 * 任何情况下都不使用 `failure.message` 原文（其中可能含运行器/模型上游私有内容）。
 */
const RUNTIME_CODES: RuntimeFailureCode[] = [
  'runtime_max_tokens', 'runtime_model_upstream', 'runtime_model_budget', 'runtime_missing_finish',
  'runtime_cancelled', 'runtime_timeout', 'runtime_child_exited', 'runtime_turn_blocked',
  // Y1-10（第三轮复核问题 10）：平台提示词/路由变化后旧会话恢复的绑定不一致。
  'runtime_task_configuration_changed',
];
const REVIEW_CODES = [
  'invalid_report', 'baseline_mismatch', 'invalid_evidence_path', 'invalid_evidence_lines',
  'invalid_evidence_quote', 'missing_required_section', 'evidence_unavailable',
];
const PLATFORM_CODES = ['execution_failed', 'execution_timeout', 'integration_conflict', 'verification_failed',
  'budget_exhausted', 'publish_conflict', 'fenced'];

describe('failure attention copy', () => {
  it.each([...RUNTIME_CODES, ...REVIEW_CODES, ...PLATFORM_CODES])('%s has fixed platform copy', (code) => {
    expect(FAILURE_ATTENTION_TEXT[code], `failure code ${code}`).toBeTruthy();
    const text = failureAttentionText(code);
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(120);
    expect(text).not.toContain('内部原文');
    expect(text).not.toMatch(/^[a-z_]+$/);
  });

  it('covers the common runtime and verification categories explicitly', () => {
    expect(failureAttentionText('execution_failed')).toContain('执行失败');
    expect(failureAttentionText('runtime_model_upstream')).toContain('模型');
    expect(failureAttentionText('verification_failed')).toContain('验证');
    expect(failureAttentionText('runtime_task_configuration_changed')).toBe('平台规则已升级，请新开会话');
  });

  it('falls back to the generic copy for unknown or missing codes', () => {
    expect(failureAttentionText('not_a_platform_code')).toBe(GENERIC_FAILURE_ATTENTION_TEXT);
    expect(failureAttentionText(undefined)).toBe(GENERIC_FAILURE_ATTENTION_TEXT);
    expect(GENERIC_FAILURE_ATTENTION_TEXT).not.toContain('内部原文');
  });

  it('shows the fixed verification-failure copy on the session card', async () => {
    const runtime = new FakeRuntime();
    runtime.plantFailure = true;
    const opened = tempServer({ runtime });
    try {
      const employee = await hire(opened.cp);
      const planned = await toPlan(opened.cp, employee.id, '验证失败文案');
      const started = await opened.cp.start(planned.taskId, {
        expectedVersion: planned.answered.body.task.version,
        planVersionId: planned.answered.body.plan?.id ?? '',
      }, 'failure-attention-verify');
      expect(started.body.task.state).toBe('failed');
      // Y1-8: the verify-exhaustion path now carries a platform failure code; retry stays available.
      expect(started.body.failure).toMatchObject({ code: 'verification_failed', retryable: true, recoveryAction: 'retry' });
      const card = opened.cp.listSessions('inbox').tasks.find((task) => task.id === planned.taskId);
      expect(card?.attention).toEqual({ kind: 'failed', text: '平台验证未通过，需要人工核对证据' });
      expect(JSON.stringify(card)).not.toContain('内部原文');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('never puts an unknown failure code or the raw failure message on the card', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const created = await opened.cp.createSession({ requestId: 'failure-attention-unknown', goal: '未知失败码', runnerPref: 'local' }, 'failure-attention-unknown');
      const id = created.body.task.id;
      opened.cp.store.systemPatch(id, { state: 'failed', wait_reason: null,
        failure_json: JSON.stringify({ code: 'new_runner_code_not_in_table', message: '内部原文：运行器私有诊断', retryable: true, recoveryAction: 'retry' }) });
      const card = opened.cp.listSessions('inbox').tasks.find((task) => task.id === id);
      expect(card?.attention).toEqual({ kind: 'failed', text: GENERIC_FAILURE_ATTENTION_TEXT });
      expect(JSON.stringify(card)).not.toContain('内部原文');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});
