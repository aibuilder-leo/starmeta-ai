import { describe, expect, it } from 'vitest';
import { acceptanceMappingIssues } from '../src/rd';
import type { AcceptanceCheck } from '../src/rd';

const check = (text: string, commandIds: string[] = [], required = true): AcceptanceCheck => ({ text, commandIds, required });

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
