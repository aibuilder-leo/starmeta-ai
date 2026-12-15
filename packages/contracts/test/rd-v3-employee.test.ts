import { describe, expect, it } from 'vitest';
import {
  capabilitiesOf, CreateEmployeeV3Body, EmployeeSkill, resolveAssignee, SKILL_CAPABILITIES, skillLabel, UpdateEmployeeSkillsBody, EmployeeProjectChange,
} from '../src/rd';
import type { AgentCapability, EmployeeState } from '../src/rd';
import { ONBOARDING_SKILLS } from '../src/rd/browser';

const employee = (
  id: string, name: string, state: EmployeeState, projectIds: string[], capabilityCeiling: AgentCapability[],
) => ({ id, name, state, projectIds, capabilityCeiling });
const employees = [
  employee('e-code', 'alice', 'ready', ['p'], capabilitiesOf(['code'])),
  employee('e-review', 'bob', 'ready', ['p'], capabilitiesOf(['review'])),
  employee('e-observe', 'carol', 'ready', ['p'], capabilitiesOf(['observe'])),
  employee('e-release', 'dave', 'ready', ['p'], capabilitiesOf(['release'])),
  employee('e-offline', 'erin', 'offline', ['p'], capabilitiesOf(['code'])),
];

describe('v3 employee skills', () => {
  it('allows a reviewer to submit the onboarding report without granting observation or writing', () => {
    expect(ONBOARDING_SKILLS).toEqual(['review', 'observe']);
    for (const skill of ONBOARDING_SKILLS) {
      expect(capabilitiesOf([skill])).toEqual(expect.arrayContaining(['read_code', 'submit_report']));
    }
    expect(capabilitiesOf(['review'])).toEqual(['read_code', 'submit_report', 'comment_mr']);
  });

  it('derives the capability ceiling from skills and always includes read_code', () => {
    expect(EmployeeSkill.options).toEqual(['code', 'review', 'observe', 'release','research']);
    expect(SKILL_CAPABILITIES).toEqual({
      code: ['edit_code', 'run_tests', 'publish_branch', 'create_mr'],
      review: ['submit_report', 'comment_mr'],
      observe: ['submit_report', 'observe_systems'],
      release: ['trigger_pipeline'],
      research: ['web_research'],
    });
    expect(capabilitiesOf([])).toEqual(['read_code']);
    expect(capabilitiesOf(['code'])).toEqual(['read_code', 'edit_code', 'run_tests', 'publish_branch', 'create_mr']);
    expect(capabilitiesOf(['review', 'observe'])).toEqual(['read_code', 'submit_report', 'comment_mr', 'observe_systems']);
    expect(capabilitiesOf(['release'])).toEqual(['read_code', 'trigger_pipeline']);
    expect(capabilitiesOf(['code', 'code'])).toEqual(capabilitiesOf(['code']));
    expect(capabilitiesOf(['release', 'code', 'review', 'observe'])).toHaveLength(9);
  });

  it('labels responsibilities by the number of selected skills (PRD FR-3.9)', () => {
    expect(skillLabel([])).toBe('未设定');
    expect(skillLabel(['code'])).toBe('开发');
    expect(skillLabel(['review'])).toBe('评审');
    expect(skillLabel(['observe'])).toBe('运行分析');
    expect(skillLabel(['release'])).toBe('发布');
    expect(skillLabel(['release', 'review'])).toBe('评审·发布');
    expect(skillLabel(['observe', 'code'])).toBe('开发·运行分析');
    expect(skillLabel(['code', 'review', 'observe'])).toBe('综合');
    expect(skillLabel(['code', 'review', 'observe', 'release'])).toBe('综合');
  });

  it('validates v3 employee creation and skill updates', () => {
    const body = { requestId: 'r', name: ' 阿程 ', skills: ['code', 'review'], projectIds: ['p'] };
    expect(CreateEmployeeV3Body.parse(body)).toMatchObject({ name: '阿程', responsibility: '', skills: ['code', 'review'] });
    expect(CreateEmployeeV3Body.safeParse({ ...body, responsibility: '负责支付' }).success).toBe(true);
    expect(CreateEmployeeV3Body.parse({ ...body, projectIds: undefined }).projectIds).toEqual([]);
    expect(CreateEmployeeV3Body.parse({ ...body, projectIds: [] }).projectIds).toEqual([]);
    expect(EmployeeProjectChange.safeParse({ expectedVersion: 1 }).success).toBe(true);
    expect(EmployeeProjectChange.safeParse({ expectedVersion: 0 }).success).toBe(false);
    expect(EmployeeProjectChange.safeParse({ expectedVersion: 1, owner: 'other' }).success).toBe(false);
    for (const invalid of [
      { ...body, name: 'a@b' },
      { ...body, name: '' },
      { ...body, skills: [] },
      { ...body, skills: ['code', 'code'] },
      { ...body, skills: ['unknown'] },
      { ...body, projectIds: [''] },
      { ...body, projectIds: ['p', 'p'] },
      { ...body, projectIds: Array.from({ length: 11 }, (_, index) => `p${index}`) },
      { ...body, responsibility: 'x'.repeat(201) },
      { ...body, extra: true },
    ]) expect(CreateEmployeeV3Body.safeParse(invalid).success).toBe(false);
    expect(UpdateEmployeeSkillsBody.parse({ expectedVersion: 2, skills: ['observe'] })).toEqual({ expectedVersion: 2, skills: ['observe'] });
    for (const invalid of [
      { expectedVersion: 0, skills: ['code'] },
      { expectedVersion: 1.5, skills: ['code'] },
      { expectedVersion: 1, skills: [] },
      { expectedVersion: 1, skills: ['review', 'review'] },
      { expectedVersion: 1, skills: ['code'], extra: true },
    ]) expect(UpdateEmployeeSkillsBody.safeParse(invalid).success).toBe(false);
  });

  it('assigns by work kind, ignoring employees without the required capability', () => {
    const base = { goal: 'none', projectId: 'p', taskKind: 'coding' as const, employees };
    expect(resolveAssignee({ ...base, workKind: 'code' })).toMatchObject({ ok: true, employeeId: 'e-code', via: 'auto' });
    expect(resolveAssignee({ ...base, workKind: 'review' })).toMatchObject({ ok: true, employeeId: 'e-review' });
    expect(resolveAssignee({ ...base, workKind: 'analysis' })).toMatchObject({ ok: true, employeeId: 'e-observe' });
    expect(resolveAssignee({ ...base, workKind: 'release' })).toMatchObject({ ok: true, employeeId: 'e-release' });
    // 不传 workKind 时按 v2 的 taskKind 判断（评审类只需 submit_report）。
    expect(resolveAssignee(base)).toMatchObject({ ok: true, employeeId: 'e-code' });
    expect(resolveAssignee({ ...base, taskKind: 'review' })).toMatchObject({ ok: true, employeeId: 'e-review' });
  });

  it('breaks ties by active work items, then name and id', () => {
    const base = { goal: 'none', projectId: 'p', taskKind: 'coding' as const };
    const code = [employee('e-a', 'alice', 'ready', ['p'], capabilitiesOf(['code'])), employee('e-z', 'zoe', 'ready', ['p'], capabilitiesOf(['code']))];
    const activeCount = (counts: Record<string, number>) => (employeeId: string) => counts[employeeId] ?? 0;
    expect(resolveAssignee({ ...base, employees: code, workKind: 'code', activeCount: activeCount({ 'e-a': 3, 'e-z': 0 }) }))
      .toMatchObject({ ok: true, employeeId: 'e-z' });
    expect(resolveAssignee({ ...base, employees: code, workKind: 'code', activeCount: activeCount({ 'e-a': 1, 'e-z': 1 }) }))
      .toMatchObject({ ok: true, employeeId: 'e-a' });
    // 未给 workKind 时不使用 activeCount，保持原来的名字排序。
    expect(resolveAssignee({ ...base, employees: code, activeCount: activeCount({ 'e-a': 9, 'e-z': 0 }) }))
      .toMatchObject({ ok: true, employeeId: 'e-a' });
  });

  it('reassigns explicit or mentioned employees that cannot take the work kind', () => {
    const base = { goal: 'none', projectId: 'p', taskKind: 'review' as const, employees, workKind: 'analysis' as const };
    expect(resolveAssignee({ ...base, explicitEmployeeId: 'e-review' }))
      .toMatchObject({ ok: true, employeeId: 'e-observe', via: 'auto', reassignedFrom: 'e-review', reassignReason: 'kind_mismatch' });
    expect(resolveAssignee({ ...base, goal: '@alice 看看告警' }))
      .toMatchObject({ ok: true, employeeId: 'e-observe', via: 'auto', reassignedFrom: 'e-code', reassignReason: 'kind_mismatch' });
    expect(resolveAssignee({ ...base, explicitEmployeeId: 'e-offline' }))
      .toMatchObject({ ok: true, employeeId: 'e-observe', reassignReason: 'not_ready' });
    const unbound = [...employees, employee('e-unbound', 'unbound', 'ready', [], capabilitiesOf(['observe']))];
    expect(resolveAssignee({ ...base, employees: unbound, explicitEmployeeId: 'e-unbound' }))
      .toMatchObject({ ok: true, employeeId: 'e-observe', reassignReason: 'not_bound' });
    expect(resolveAssignee({ ...base, explicitEmployeeId: 'missing' })).toEqual({ ok: false, reason: 'unknown_employee' });
    expect(resolveAssignee({ ...base, employees: [], explicitEmployeeId: 'e-review' })).toEqual({ ok: false, reason: 'unknown_employee' });
    expect(resolveAssignee({ ...base, goal: 'none', employees: [employee('e-p', 'pat', 'paused', ['p'], capabilitiesOf(['observe']))] }))
      .toEqual({ ok: false, reason: 'no_eligible_employee' });
    expect(resolveAssignee({ ...base, projectId: 'other' })).toEqual({ ok: false, reason: 'no_eligible_employee' });
  });

  it('takes the proposal target kind into account', () => {
    const base = { goal: 'none', projectId: 'p', taskKind: 'coding' as const, employees };
    expect(resolveAssignee({ ...base, workKind: 'proposal' })).toMatchObject({ ok: true, employeeId: 'e-code' });
    expect(resolveAssignee({ ...base, workKind: 'proposal', taskKind: 'review' })).toMatchObject({ ok: true, employeeId: 'e-code' });
  });
});
