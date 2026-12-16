import { describe, expect, it } from 'vitest';
import {
  GroupCreate, GroupDelegationPlan, GroupPatch, GroupRecommendation, GroupWorkPlan, GroupWorkRequest, GroupWorkStart, ParallelPlan,
} from '../src/rd/browser';

describe('group work contracts', () => {
  const input = { name: '团队', projectId: 'p', employeeIds: ['a','b'], requestId: 'request' };
  const team = { mode: 'manual', leadEmployeeId: 'a' };
  it('keeps discussion groups valid and requires an invited lead for development', () => {
    expect(GroupCreate.parse(input).team).toBeUndefined();
    expect(GroupCreate.parse({ ...input, team }).team).toEqual(team);
    expect(GroupCreate.safeParse({ ...input, team, employeeIds: ['b'] }).success).toBe(false);
    expect(GroupPatch.safeParse({ expectedVersion: 2, team, employeeIds: [] }).success).toBe(false);
    expect(GroupRecommendation.safeParse({ name: '组', leadEmployeeId: 'a', employeeIds: ['b'], reason: '建议' }).success).toBe(false);
  });
  it('binds confirmation to a specific group version and forbids client-supplied assignments', () => {
    const request = { expectedVersion: 1, requestId: 'x', text: '请求' };
    expect(GroupWorkRequest.parse(request)).toEqual(request);
    expect(GroupWorkRequest.parse({ ...request, diffOnly: true }).diffOnly).toBe(true);
    expect(GroupWorkRequest.safeParse({ ...request, text: ' ' }).success).toBe(false);
    expect(GroupWorkStart.safeParse({ expectedVersion: 0 }).success).toBe(false);
    expect(GroupWorkStart.safeParse({ expectedVersion: 1, leadEmployeeId: 'a' }).success).toBe(false);
  });
  it('allows a single group delegate without weakening other teams or mixing reviewer duties', () => {
    const one = { reason: '协同', lanes: [{ key: 'ui', ownerEmployeeId: 'b', writeScopes: ['app'], subject: '实现' }] };
    expect(GroupDelegationPlan.safeParse(one).success).toBe(true);
    expect(ParallelPlan.safeParse(one).success).toBe(false);
    const row = { employeeId: 'b', subject: '实现' };
    const plan = { summary: '开发', acceptance: ['通过'], delegates: [row], reviewEmployeeId: 'c' };
    expect(GroupWorkPlan.safeParse(plan).success).toBe(true);
    expect(GroupWorkPlan.safeParse({ ...plan, delegates: [row,row] }).success).toBe(false);
    expect(GroupWorkPlan.safeParse({ ...plan, reviewEmployeeId: 'b' }).success).toBe(false);
  });
});
