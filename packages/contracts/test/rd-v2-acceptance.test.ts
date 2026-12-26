import { describe, expect, it } from 'vitest';
import { acceptanceMappingIssues, optionalAcceptanceFailures } from '../src/rd';
import type { AcceptanceCheck } from '../src/rd';

const check = (text: string, commandIds: string[] = [], required = true): AcceptanceCheck => ({ text, commandIds, required });

describe('optional acceptance failures', () => {
  const plan = ['兼容检查', '人工对照'];
  const mappings = [check(plan[0]!, ['compat'], false)];
  const commands = [{ id: 'unit', required: true }, { id: 'compat', required: false }];
  const tests = [{ commandId: 'unit', status: 'pass' }, { commandId: 'compat', status: 'fail' }];
  const rows = [{ text: plan[0]!, result: 'fail' }, { text: plan[1]!, result: 'unverified' },
    { text: '固定提交源码保持不变', result: 'fail' }];
  it('identifies the exact optional failure without excusing a platform check or a manual item', () => {
    expect([...optionalAcceptanceFailures(plan, mappings, commands, tests, rows)]).toEqual([0]);
    expect(rows.map(r => r.result)).toEqual(['fail', 'unverified', 'fail']);
    const namedLikeSource = [rows[2]!.text];
    expect([...optionalAcceptanceFailures(namedLikeSource, [check(namedLikeSource[0]!, ['compat'], false)],
      commands, tests, [rows[2]!, rows[2]!])]).toEqual([0]);
  });
  it('checks uniqueness on the failed criterion while preserving unrelated, individually confirmed rows', () => {
    const repeatedManual = [plan[1]!, plan[0]!, plan[1]!];
    const result = [rows[1]!, rows[0]!, rows[1]!, rows[2]!];
    expect([...optionalAcceptanceFailures(repeatedManual, mappings, commands, tests, result)]).toEqual([1]);
    expect(optionalAcceptanceFailures(repeatedManual, mappings, commands, tests,
      [rows[0]!, rows[1]!, rows[1]!, rows[2]!]).size).toBe(0);
    expect(optionalAcceptanceFailures([plan[0]!, plan[0]!], mappings, commands, tests, [rows[0]!, rows[0]!]).size).toBe(0);
  });
  it('requires the exact frozen plan, a unique mapping, and an actual optional command failure', () => {
    for (const links of [undefined, [], [...mappings, ...mappings], [check(plan[0]!, ['compat'])],
      [check(plan[0]!, ['unknown', 'compat'], false)], [check(plan[0]!, ['unit'], false)]])
      expect(optionalAcceptanceFailures(plan, links, commands, tests, rows).size).toBe(0);
    for (const current of [[...plan].reverse(), [], [plan[0]!,plan[0]!]])
      expect(optionalAcceptanceFailures(current, mappings, commands, tests, rows).size).toBe(0);
    for (const frozen of [[], [...commands,...commands], commands.map(c=>({...c, required: true}))])
      expect(optionalAcceptanceFailures(plan, mappings, frozen, tests, rows).size).toBe(0);
    for (const actual of [[], [...tests, ...tests], [{commandId:'compat',status:'unknown'}]])
      expect(optionalAcceptanceFailures(plan, mappings, commands, actual, rows).size).toBe(0);
  });
});

describe('plan acceptance mapping contract (OQ-RD12 / X4 fix)', () => {
  it('accepts no mappings and verbatim mappings with known commands', () => {
    expect(acceptanceMappingIssues(['验收一', '验收二'], undefined)).toEqual([]);
    expect(acceptanceMappingIssues(['验收一', '验收二'], [])).toEqual([]);
    expect(acceptanceMappingIssues(['验收一'], [check('验收一', ['test-1'])], ['test-1'])).toEqual([]);
    expect(acceptanceMappingIssues(['验收一'], [check('验收一', [], false)])).toEqual([]);
  });

  it('rejects mapping text that is not copied verbatim from an acceptance item', () => {
    expect(acceptanceMappingIssues(['验收一'], [check('验收一（改写）', ['test-1'])])).toEqual([
      { index: 0, text: '验收一（改写）', kind: 'text_not_in_acceptance' },
    ]);
  });

  it('rejects a required mapping without any command', () => {
    expect(acceptanceMappingIssues(['验收一'], [check('验收一', [], true)])).toEqual([
      { index: 0, text: '验收一', kind: 'required_without_command' },
    ]);
  });

  it('rejects unknown command ids only when a known list is supplied', () => {
    const mapping = [check('验收一', ['test-1'])];
    expect(acceptanceMappingIssues(['验收一'], mapping)).toEqual([]);
    expect(acceptanceMappingIssues(['验收一'], mapping, ['test-2'])).toEqual([
      { index: 0, text: '验收一', kind: 'unknown_command', commandId: 'test-1' },
    ]);
  });

  it('reports every issue deterministically in mapping order', () => {
    const issues = acceptanceMappingIssues(['验收一'], [check('改写一', []), check('验收一', ['missing'])], ['test-1']);
    expect(issues).toEqual([
      { index: 0, text: '改写一', kind: 'text_not_in_acceptance' },
      { index: 0, text: '改写一', kind: 'required_without_command' },
      { index: 1, text: '验收一', kind: 'unknown_command', commandId: 'missing' },
    ]);
  });
});
