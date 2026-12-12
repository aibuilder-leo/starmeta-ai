import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { EmployeeTemplate, hasTestIntent, pathPatternWithin, resolveAssignee, templateSkills } from '../src/rd';

const load = (name: string) => EmployeeTemplate.parse(JSON.parse(readFileSync(new URL('../../../templates/rd/' + name + '/template.json', import.meta.url), 'utf8')));
const tester = load('test-engineer');
const reviewer = load('review-engineer-v1.1');
const general = load('fullstack-engineer');
const staff = [general, reviewer, tester].map((t, i) => ({ id: t.templateId, name: ['阿程','小审','小测'][i]!, state: 'ready' as const,
  projectIds: ['p'], position: t.position ?? 'engineer', capabilityCeiling: t.capabilityCeiling }));

describe('岗位契约与自动指派', () => {
  it('accepts only role-specific skills and ceilings, preserving the original review revision', () => {
    expect(templateSkills(tester)).toEqual(['code']);
    expect(templateSkills(reviewer)).toEqual(['review']);
    expect(reviewer.toolCeiling).toEqual(expect.arrayContaining(['starmate_mr_read','starmate_exec']));
    expect(load('review-engineer').capabilityCeiling).toEqual(['read_code','submit_report']);
    for (const invalid of [
      {...tester, writablePaths: []}, {...tester, capabilityCeiling: [...tester.capabilityCeiling, 'publish_branch']},
      {...reviewer, writablePaths: ['test/**']}, {...reviewer, capabilityCeiling: [...reviewer.capabilityCeiling, 'edit_code']},
      {...general, writablePaths: ['test/**']},
    ]) expect(EmployeeTemplate.safeParse(invalid).success).toBe(false);
  });

  it('admits concrete and narrower test patterns and rejects broader, malformed and business paths', () => {
    for (const path of ['test/helpers.ts','test/unit/**','pkg/src/sum.test.ts','pkg/tests/**','test_math.py','math_test.go'])
      expect(pathPatternWithin(path, tester.writablePaths!), path).toBe(true);
    for (const path of ['src/**','pkg/**/*','src/user.ts','test/../src/a.ts','test//sum.ts','C:/test/a.ts','test/[x].ts'])
      expect(pathPatternWithin(path, tester.writablePaths!), path).toBe(false);
  });

  it('prioritizes qualified positions for reviews and test work, preserving explicit picks and mentions', () => {
    const base = { projectId: 'p', employees: staff, taskKind: 'coding' as const, workKind: 'code' as const };
    expect(resolveAssignee({ ...base, goal: '', intentText: '@阿程 补单元测试' })).toMatchObject({ employeeId: tester.templateId, via: 'auto' });
    expect(resolveAssignee({ ...base, goal: '@阿程', intentText: '补单元测试' })).toMatchObject({ employeeId: general.templateId, via: 'mention' });
    expect(resolveAssignee({ ...base, goal: '补单测', intentText: '' })).toMatchObject({ employeeId: general.templateId, via: 'auto' });
    expect(hasTestIntent('update latest data')).toBe(false);
    expect(resolveAssignee({...base, goal:'修复结算'})).toMatchObject({employeeId: general.templateId});
    expect(resolveAssignee({...base, goal:'补单测'})).toMatchObject({employeeId: tester.templateId});
    expect(resolveAssignee({...base, goal:'评审这个 PR', workKind:'review', taskKind:'review'})).toMatchObject({employeeId: reviewer.templateId});
    expect(resolveAssignee({...base, goal:'整理目录', explicitEmployeeId: tester.templateId})).toMatchObject({employeeId: tester.templateId,via:'explicit'});
    expect(resolveAssignee({...base, goal:'@小测 整理目录'})).toMatchObject({employeeId: tester.templateId,via:'mention'});
  });
});
