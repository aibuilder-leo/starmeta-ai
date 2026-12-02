import { describe, expect, it } from 'vitest';
import {
  AuthorizationSnapshot, budgetExceeded, classifyCommand, classifyDeletion, classifyWrite, defaultGatePolicy, deletionCovered, deletionGateRules,
  deletionStats, GateDecisionBody, GatePolicy, gateActionDigest, inheritBudget, initialBudget, NETWORK_EGRESS_CHANNELS, networkEgressEnforcement,
  nextBudgetLimit, removedLineCount, transitionGate, validatePolicyTightening,
} from '../src/rd';
import type { Budget } from '../src/rd';

describe('v2 gates', () => {
  it('only tightens levels and deletion thresholds and rejects duplicates', () => {
    const baseline = defaultGatePolicy();
    const next = defaultGatePolicy();
    expect(validatePolicyTightening(baseline, next)).toEqual({ ok: true });
    next.rules.find((r) => r.id === 'push_branch')!.level = 'allow';
    expect(validatePolicyTightening(baseline, next)).toMatchObject({ ok: false, issues: [{ ruleId: 'push_branch', reason: 'loosened' }] });
    next.rules = next.rules.filter((r) => r.id !== 'push_branch');
    next.rules.find((r) => r.id === 'mass_delete')!.params.maxFiles = 6;
    expect(validatePolicyTightening(baseline, next)).toMatchObject({ ok: false, issues: expect.arrayContaining([{ ruleId: 'push_branch', reason: 'missing' }, { ruleId: 'mass_delete', reason: 'param_loosened' }]) });
    expect(GatePolicy.safeParse({ ...baseline, rules: [...baseline.rules, baseline.rules[0]] }).success).toBe(false);
    expect(defaultGatePolicy().rules.find((r) => r.id === 'mass_delete')!.params.maxFiles).toBe(5);
    expect(classifyDeletion({ files: 5, lines: 300 }, baseline)).toEqual([]);
    expect(classifyDeletion({ files: 6, lines: 0 }, baseline)).toEqual(['mass_delete']);
  });
  it('canonicalizes sets, not arguments or versions', () => {
    expect(gateActionDigest({ kind: 'write_paths', paths: ['b', 'a'] })).toBe(gateActionDigest({ kind: 'write_paths', paths: ['a', 'b'] }));
    const action = { kind: 'dependency' as const, manager: 'npm', changes: [{ name: 'a', to: '1' }] };
    expect(gateActionDigest(action)).not.toBe(gateActionDigest({ ...action, changes: [{ name: 'a', to: '2' }] }));
    expect(gateActionDigest({ kind: 'command', commandId: 'c', argv: ['a', 'b'] })).not.toBe(gateActionDigest({ kind: 'command', commandId: 'c', argv: ['b', 'a'] }));
  });
  it('detects write rules at boundaries', () => {
    const opts = { allowedPaths: ['src/'], migrationDirs: ['src/migrations'] };
    expect(classifyWrite(['src/a/package.json', '.github/workflows/x.yml', 'src/Dockerfile.dev', 'src/migrations/a.sql', 'src2/a', '../src/a'], opts)).toEqual(['dependency_change', 'ci_config', 'db_migration', 'out_of_scope']);
    expect(classifyWrite(['src/a.ts'], opts)).toEqual([]);
    expect(classifyWrite(['src/requirements-dev.txt'], opts)).toEqual(['dependency_change']);
    expect(classifyWrite(['src/a.ts', '../escape'], { allowedPaths: [], isInScope: (path) => path.startsWith('src/') })).toEqual(['out_of_scope']);
    expect(classifyWrite(['src/a.ts'], { allowedPaths: ['other'], isInScope: (path) => path.startsWith('src/') })).toEqual([]);
  });
  it('detects package manager mutations and not routine commands', () => {
    for (const command of [['npm', 'install'], ['/usr/local/bin/npm', 'i', 'lodash'], ['pnpm', 'add', 'x'], ['python3', '-m', 'pip', 'install', 'x'], ['go', 'mod', 'tidy']]) expect(classifyCommand(command)).toEqual(['dependency_change']);
    for (const command of [['npm', 'ci'], ['pnpm', 'install'], ['pnpm', 'install', '--frozen-lockfile'], ['ls']]) expect(classifyCommand(command)).toEqual([]);
  });
  it('requires meaningful rejection notes and permits only pending decisions', () => {
    expect(GateDecisionBody.safeParse({ expectedVersion: 1, decision: 'reject', note: '  ' }).success).toBe(false);
    expect(GateDecisionBody.safeParse({ expectedVersion: 1, decision: 'approve_with_changes', note: 'changed' }).success).toBe(true);
    expect(transitionGate('pending', 'approve')).toBe('approved');
    expect(() => transitionGate('approved', 'reject')).toThrow();
  });
});

describe('R1 deletion measurement', () => {
  it('counts removed lines as a conservative multiset difference', () => {
    expect(removedLineCount('', '')).toBe(0);
    expect(removedLineCount('', 'a\nb')).toBe(0);
    expect(removedLineCount('a\nb\nc', '')).toBe(3);
    expect(removedLineCount('a\nb\nc', '\n')).toBe(3);
    expect(removedLineCount('a\nb\nc', 'a\nc')).toBe(1);
    expect(removedLineCount('a', 'a\nb')).toBe(0);
    expect(removedLineCount('a\nb', 'b\na')).toBe(0);
    expect(removedLineCount('a\na\nb', 'a\nb')).toBe(1);
    expect(removedLineCount('a\na', 'a')).toBe(1);
    expect(removedLineCount('a\na', 'a\na\na')).toBe(0);
    expect(removedLineCount('a\r\nb\r\n', 'a\nb')).toBe(0);
    expect(removedLineCount('a\n', 'a')).toBe(0);
    expect(removedLineCount('a\n\nb', 'a\nb')).toBe(1);
  });
  it('builds deletion stats for modified, deleted, added and unchanged files', () => {
    const stats = deletionStats([
      { path: 'src/b.ts', baseText: '1\n2', nextText: null },
      { path: 'src/a.ts', baseText: '1\n2\n3', nextText: '1' },
      { path: 'src/c.ts', baseText: '1', nextText: '   \n' },
      { path: 'README.md', baseText: null, nextText: 'new' },
      { path: 'src/d.ts', baseText: 'same', nextText: 'same' },
    ]);
    expect(stats).toEqual({ files: ['src/a.ts', 'src/b.ts', 'src/c.ts'], deletedFiles: 2, deletedLines: 5 });
    expect(deletionStats([
      { path: 'src/z.ts', baseText: 'a', nextText: 'b' },
      { path: 'src/z.ts', baseText: 'a', nextText: 'a' },
    ])).toEqual({ files: ['src/z.ts'], deletedFiles: 0, deletedLines: 1 });
    expect(deletionStats([])).toEqual({ files: [], deletedFiles: 0, deletedLines: 0 });
    expect(deletionStats([{ path: 'src/x.ts', baseText: null, nextText: null }])).toEqual({ files: [], deletedFiles: 0, deletedLines: 0 });
    // Binary markers never contribute lines: modified binaries are not deletions; deleted binaries count a file.
    expect(deletionStats([
      { path: 'assets/a.bin', baseText: '', nextText: '', baseBinary: true, nextBinary: true },
      { path: 'assets/b.bin', baseText: '', nextText: null, baseBinary: true },
      { path: 'assets/c.bin', baseText: 'line1\nline2', nextText: '', nextBinary: true },
    ])).toEqual({ files: ['assets/b.bin', 'assets/c.bin'], deletedFiles: 1, deletedLines: 2 });
    expect(deletionStats([{ path: 'assets/d.bin', baseText: '', nextText: '', baseBinary: true, nextBinary: true }]))
      .toEqual({ files: [], deletedFiles: 0, deletedLines: 0 });
    expect(deletionStats([{ path: 'assets/e.bin', baseText: '', nextText: '', baseBinary: true }]))
      .toEqual({ files: ['assets/e.bin'], deletedFiles: 1, deletedLines: 0 });
    expect(deletionStats([{ path: 'b/x.ts', baseText: 'a', nextText: null }, { path: 'a/x.ts', baseText: 'a', nextText: null }]).files)
      .toEqual(['a/x.ts', 'b/x.ts']);
  });
  it('covers approved deletions only by subset of paths and line budget', () => {
    expect(deletionCovered({ paths: ['src/a.ts', 'src/b.ts'], deletedLines: 10 }, { paths: ['src/a.ts'], deletedLines: 5 })).toBe(true);
    expect(deletionCovered({ paths: ['src/a.ts'], deletedLines: 10 }, { paths: ['src/a.ts', 'src/b.ts'], deletedLines: 5 })).toBe(false);
    expect(deletionCovered({ paths: ['src/a.ts'], deletedLines: 5 }, { paths: ['src/a.ts'], deletedLines: 6 })).toBe(false);
    expect(deletionCovered({ paths: ['src/a.ts'], deletedLines: 5 }, { paths: ['src/a.ts'], deletedLines: 5 })).toBe(true);
    expect(deletionCovered({ paths: [], deletedLines: 0 }, { paths: [], deletedLines: 0 })).toBe(true);
  });
  it('gates strictly above thresholds and always on protected paths', () => {
    const policy = defaultGatePolicy();
    expect(classifyDeletion({ files: 5, lines: 300 }, policy)).toEqual([]);
    expect(classifyDeletion({ files: 6, lines: 0 }, policy)).toEqual(['mass_delete']);
    expect(classifyDeletion({ files: 0, lines: 301 }, policy)).toEqual(['mass_delete']);
    expect(classifyDeletion({ files: 1, lines: 1 }, policy, { paths: ['src/a.ts'], protectedPaths: ['src'] })).toEqual(['mass_delete']);
    expect(classifyDeletion({ files: 1, lines: 1 }, policy, { paths: ['src/a.ts'], protectedPaths: [] })).toEqual([]);
    expect(classifyDeletion({ files: 1, lines: 1 }, policy, { paths: ['other/a.ts'], protectedPaths: ['deploy'] })).toEqual([]);
    const tight = defaultGatePolicy();
    tight.rules.find((r) => r.id === 'mass_delete')!.params = { maxFiles: 2, maxLines: 10 };
    expect(classifyDeletion({ files: 2, lines: 10 }, tight)).toEqual([]);
    expect(classifyDeletion({ files: 3, lines: 10 }, tight)).toEqual(['mass_delete']);
    const withoutParams = defaultGatePolicy();
    withoutParams.rules.find((r) => r.id === 'mass_delete')!.params = {};
    expect(classifyDeletion({ files: 0, lines: 0 }, withoutParams)).toEqual(['mass_delete']);
    const longBase = Array.from({ length: 301 }, (_, index) => `line ${index}`).join('\n');
    const stats = deletionStats([{ path: 'src/a.ts', baseText: longBase, nextText: '' }]);
    expect(stats).toEqual({ files: ['src/a.ts'], deletedFiles: 1, deletedLines: 301 });
    expect(deletionGateRules(stats, policy)).toEqual(['mass_delete']);
    const deleteSix = deletionStats(Array.from({ length: 6 }, (_, index) => ({ path: `src/f${index}.ts`, baseText: 'one line', nextText: null })));
    expect(deleteSix).toEqual({ files: ['src/f0.ts', 'src/f1.ts', 'src/f2.ts', 'src/f3.ts', 'src/f4.ts', 'src/f5.ts'], deletedFiles: 6, deletedLines: 6 });
    expect(deletionGateRules(deleteSix, policy)).toEqual(['mass_delete']);
    expect(deletionGateRules(deletionStats([{ path: 'src/a.ts', baseText: '1', nextText: '2' }]), policy)).toEqual([]);
  });
});

describe('R1 budget and network contracts', () => {
  it('detects exceeded budget dimensions and ignores unmeasured cost', () => {
    const base = initialBudget({ maxWallMs: 100 });
    expect(budgetExceeded(base)).toEqual([]);
    expect(budgetExceeded({ ...base, spentMs: 99 })).toEqual([]);
    expect(budgetExceeded({ ...base, spentMs: 100 })).toEqual(['wall_ms']);
    expect(budgetExceeded({ ...base, spentMs: 101, maxModelCostMilli: 0, spentModelCostMilli: 999 })).toEqual(['wall_ms']);
    const withoutCostLimit: Budget = { maxWallMs: 100, maxVerifyFails: 3, spentMs: 0, verifyFails: 0, costUnknown: true, humanRetries: 0, spentModelCostMilli: 999 };
    expect(budgetExceeded(withoutCostLimit)).toEqual([]);
    const costed = initialBudget({ maxWallMs: 100, maxModelCostMilli: 50 });
    expect(budgetExceeded({ ...costed, spentModelCostMilli: 49 })).toEqual([]);
    expect(budgetExceeded({ ...costed, spentModelCostMilli: 50 })).toEqual(['model_cost']);
    expect(budgetExceeded({ ...costed, spentMs: 100, spentModelCostMilli: 50 })).toEqual(['wall_ms', 'model_cost']);
  });
  it('extends budget limits by one initial step and stays compatible with old data', () => {
    expect(nextBudgetLimit(initialBudget({ maxWallMs: 1000 }), 'wall_ms')).toBe(2000);
    expect(nextBudgetLimit(initialBudget({ maxWallMs: 5000, baseWallMs: 1000 }), 'wall_ms')).toBe(6000);
    const legacy: Budget = { maxWallMs: 1000, maxVerifyFails: 3, spentMs: 0, verifyFails: 0, costUnknown: true, humanRetries: 0 };
    expect(nextBudgetLimit(legacy, 'wall_ms')).toBe(2000);
    expect(nextBudgetLimit(legacy, 'model_cost')).toBe(0);
    expect(nextBudgetLimit(initialBudget({ maxWallMs: 1000, maxModelCostMilli: 300 }), 'model_cost')).toBe(600);
    expect(nextBudgetLimit(initialBudget({ maxWallMs: 1000, maxModelCostMilli: 300, baseModelCostMilli: 100 }), 'model_cost')).toBe(400);
  });
  it('records baseline budget fields without breaking old callers', () => {
    const budget = initialBudget();
    expect(budget.baseWallMs).toBe(budget.maxWallMs);
    expect(Object.prototype.hasOwnProperty.call(budget, 'maxModelCostMilli')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(budget, 'baseModelCostMilli')).toBe(false);
    expect(initialBudget({ maxWallMs: 5000 })).toMatchObject({ maxWallMs: 5000, baseWallMs: 5000 });
    expect(initialBudget({ maxWallMs: 5000, maxModelCostMilli: 300 })).toMatchObject({ maxModelCostMilli: 300, baseModelCostMilli: 300 });
    expect(initialBudget({ maxModelCostMilli: 300, baseModelCostMilli: 100 })).toMatchObject({ maxModelCostMilli: 300, baseModelCostMilli: 100 });
    expect(inheritBudget({ ...budget, budgetExtensions: 1, spentModelCostMilli: 7 })).toMatchObject({ budgetExtensions: 1, spentModelCostMilli: 7 });
  });
  it('tightens budget extension count but permits a stricter policy', () => {
    const baseline = defaultGatePolicy();
    expect(baseline.rules.find((r) => r.id === 'budget_exceed')!.params).toEqual({ maxExtensions: 2 });
    const tighter = defaultGatePolicy();
    tighter.rules.find((r) => r.id === 'budget_exceed')!.params = { maxExtensions: 1 };
    expect(validatePolicyTightening(baseline, tighter)).toEqual({ ok: true });
    const looser = defaultGatePolicy();
    looser.rules.find((r) => r.id === 'budget_exceed')!.params = { maxExtensions: 3 };
    expect(validatePolicyTightening(baseline, looser)).toMatchObject({ ok: false, issues: [{ ruleId: 'budget_exceed', reason: 'param_loosened' }] });
    const missing = defaultGatePolicy();
    missing.rules.find((r) => r.id === 'budget_exceed')!.params = {};
    expect(validatePolicyTightening(baseline, missing)).toMatchObject({ ok: false, issues: [{ ruleId: 'budget_exceed', reason: 'param_loosened' }] });
    const legacyBaseline = defaultGatePolicy();
    legacyBaseline.rules.find((r) => r.id === 'budget_exceed')!.params = {};
    const candidate = defaultGatePolicy();
    candidate.rules.find((r) => r.id === 'budget_exceed')!.params = { maxExtensions: 9 };
    expect(validatePolicyTightening(legacyBaseline, candidate)).toMatchObject({ ok: false, issues: [{ ruleId: 'budget_exceed', reason: 'param_loosened' }] });
    const legacyTwo = defaultGatePolicy();
    legacyTwo.rules.find((r) => r.id === 'budget_exceed')!.params = {};
    const candidateTwo = defaultGatePolicy();
    candidateTwo.rules.find((r) => r.id === 'budget_exceed')!.params = { maxExtensions: 2 };
    expect(validatePolicyTightening(legacyTwo, candidateTwo)).toEqual({ ok: true });
    const legacyMass = defaultGatePolicy();
    legacyMass.rules.find((r) => r.id === 'mass_delete')!.params = {};
    const candidateMass = defaultGatePolicy();
    candidateMass.rules.find((r) => r.id === 'mass_delete')!.params = { maxFiles: 6, maxLines: 300 };
    expect(validatePolicyTightening(legacyMass, candidateMass)).toMatchObject({ ok: false, issues: [{ ruleId: 'mass_delete', reason: 'param_loosened' }] });
  });
  it('makes the missing network egress channel explicit and rejects networkAllow', () => {
    expect(NETWORK_EGRESS_CHANNELS).toEqual([]);
    expect(NETWORK_EGRESS_CHANNELS.length).toBe(0);
    expect(networkEgressEnforcement()).toBe('os_denied');
    const snapshot = {
      schemaVersion: 1, taskKind: 'coding', planHash: `sha256:${'a'.repeat(64)}`, epoch: 1,
      capabilities: ['read_code'], allowedPaths: ['src'], protectedPaths: [], commands: ['test'], networkAllow: [],
      budget: { maxWallMs: 1000, maxModelCostMilli: 0, maxRetries: 1 }, gatePolicyVersion: 'v2-default-1', approvedGateIds: [],
    };
    expect(AuthorizationSnapshot.safeParse(snapshot).success).toBe(true);
    const parsed = AuthorizationSnapshot.safeParse({ ...snapshot, networkAllow: ['example.com'] });
    expect(parsed.success).toBe(false);
    expect(parsed.success ? [] : parsed.error.issues).toMatchObject([{ path: ['networkAllow'], message: 'networkAllow must be empty' }]);
  });
});
