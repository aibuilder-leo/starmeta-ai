import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GATE_POLICY, defaultGatePolicy, GateAction, GatePolicy, GateRuleId, gateLevelRank, isAtLeastAsStrict, validatePolicyTightening,
} from '../src/rd/gate-policy';
import { gateActionDigest } from '../src/rd/gate';

describe('v3 default gate policy', () => {
  it('adds nonprod_release and bumps the policy version', () => {
    expect(GateRuleId.options).toContain('nonprod_release');
    expect(new Set(GateRuleId.options).size).toBe(GateRuleId.options.length);
    const policy = defaultGatePolicy();
    expect(policy.version).toBe('v3-default-1');
    expect(DEFAULT_GATE_POLICY.version).toBe('v3-default-1');
    expect(policy.rules.find((rule) => rule.id === 'nonprod_release')).toEqual({ id: 'nonprod_release', level: 'confirm', params: {} });
    expect(policy.rules.map((rule) => rule.id)).toEqual([...GateRuleId.options]);
  });
  it('keeps every existing rule and level unchanged', () => {
    const policy = defaultGatePolicy();
    expect(policy.rules.filter((rule) => rule.level !== 'confirm').map((rule) => [rule.id, rule.level])).toEqual([['push_branch', 'publish']]);
    expect(policy.rules.find((rule) => rule.id === 'mass_delete')!.params).toEqual({ maxFiles: 5, maxLines: 300 });
    expect(policy.rules.find((rule) => rule.id === 'budget_exceed')!.params).toEqual({ maxExtensions: 2 });
    expect(policy.rules.filter((rule) => !['mass_delete', 'budget_exceed'].includes(rule.id)).every((rule) => Object.keys(rule.params).length === 0)).toBe(true);
    expect(GatePolicy.safeParse(policy).success).toBe(true);
    expect(defaultGatePolicy()).not.toBe(defaultGatePolicy());
    expect(defaultGatePolicy()).toEqual(policy);
  });
  it('rejects duplicate rules and unknown rule ids', () => {
    const policy = defaultGatePolicy();
    expect(GatePolicy.safeParse({ ...policy, rules: [...policy.rules, policy.rules[0]] }).success).toBe(false);
    expect(GatePolicy.safeParse({ ...policy, rules: [...policy.rules, { id: 'unknown_rule', level: 'confirm', params: {} }] }).success).toBe(false);
    expect(GateRuleId.safeParse('unknown_rule').success).toBe(false);
  });
  it('tightens nonprod_release like the other confirm rules', () => {
    expect(gateLevelRank('allow')).toBeLessThan(gateLevelRank('publish'));
    expect(isAtLeastAsStrict('confirm', 'confirm')).toBe(true);
    expect(isAtLeastAsStrict('forbid', 'confirm')).toBe(true);
    expect(isAtLeastAsStrict('publish', 'confirm')).toBe(false);
    const baseline = defaultGatePolicy();
    expect(validatePolicyTightening(baseline, defaultGatePolicy())).toEqual({ ok: true });
    const tighter = defaultGatePolicy();
    tighter.rules.find((rule) => rule.id === 'nonprod_release')!.level = 'forbid';
    expect(validatePolicyTightening(baseline, tighter)).toEqual({ ok: true });
    for (const level of ['publish', 'allow'] as const) {
      const looser = defaultGatePolicy();
      looser.rules.find((rule) => rule.id === 'nonprod_release')!.level = level;
      expect(validatePolicyTightening(baseline, looser)).toEqual({ ok: false, issues: [{ ruleId: 'nonprod_release', reason: 'loosened' }] });
    }
    const missing = defaultGatePolicy();
    missing.rules = missing.rules.filter((rule) => rule.id !== 'nonprod_release');
    expect(validatePolicyTightening(baseline, missing)).toEqual({ ok: false, issues: [{ ruleId: 'nonprod_release', reason: 'missing' }] });
  });
});

describe('v3 release gate action', () => {
  it('accepts a release action with target and commit, and rejects malformed ones', () => {
    const sha = 'a'.repeat(40);
    expect(GateAction.safeParse({ kind: 'release', targetId: 'staging', sha }).success).toBe(true);
    expect(GateAction.safeParse({ kind: 'release', targetId: '', sha }).success).toBe(false);
    expect(GateAction.safeParse({ kind: 'release', targetId: 'staging', sha: 'not-a-sha' }).success).toBe(false);
    // 同一目标与提交的摘要是稳定的，不同提交不同。
    expect(gateActionDigest(GateAction.parse({ kind: 'release', targetId: 'staging', sha }))).toBe(
      gateActionDigest({ kind: 'release', targetId: 'staging', sha }));
    expect(gateActionDigest({ kind: 'release', targetId: 'staging', sha })).not.toBe(
      gateActionDigest({ kind: 'release', targetId: 'staging', sha: 'b'.repeat(40) }));
  });
});
