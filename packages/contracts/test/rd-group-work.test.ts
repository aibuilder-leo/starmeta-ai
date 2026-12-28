import { describe, expect, it } from 'vitest';
import {
  GroupAutoRequest, GroupCreate, GroupDelegationPlan, GroupPatch, GroupRecommendation, GroupTeam, GroupWorkPlan, GroupWorkRequest, GroupWorkStart, ParallelPlan,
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
  it('accepts only the new demand and optional lead, never conversation context, invitees or approvals', () => {
    const auto = { projectId: 'p', text: '实现折扣', requestId: 'a' };
    expect(GroupAutoRequest.parse(auto)).toEqual(auto);
    expect(GroupAutoRequest.parse({ ...auto, leadEmployeeId: 'e', diffOnly: true }).leadEmployeeId).toBe('e');
    for (const extra of [{ text: ' ' }, { text: 'a'.repeat(4001) }, { userIds: ['u'] }, { history: [] }, { approved: true }, { leadEmployeeId: '' }])
      expect(GroupAutoRequest.safeParse({ ...auto, ...extra }).success).toBe(false);
    const demand = { requestId: 'a', text: auto.text, expectedVersion: 1 };
    expect(GroupWorkRequest.parse(demand).autoStart).toBeUndefined();
    expect(GroupWorkRequest.parse({ ...demand, autoStart: true }).autoStart).toBe(true);
    expect(GroupWorkRequest.safeParse({ ...demand, autoStart: 'yes' }).success).toBe(false);
  });
  it('keeps a temporary coding assistant separate from named delegates and read-only analysis', () => {
    const helper = { assistantTask:'修复导出', delegates:[] };
    const plan = { ...helper, summary:'导出', acceptance:['回归通过'], reviewEmployeeId:null };
    expect(GroupWorkPlan.parse(plan)).toEqual(plan);
    expect(GroupWorkPlan.safeParse({ ...plan, workKind:'analysis' }).success).toBe(false);
    expect(GroupWorkPlan.safeParse({ ...plan, assistantTask:' ' }).success).toBe(false);
    const group = { groupId:'g', groupVersion:1, workId:'w', ...helper };
    expect(GroupTeam.parse(group)).toEqual(group);
    const delegates = [{ employeeId:'b', subject:'实现' }];
    expect(GroupTeam.safeParse({ ...group, delegates }).success).toBe(false);
    expect(GroupWorkPlan.safeParse({ ...plan, delegates }).success).toBe(false);
    expect(GroupAutoRequest.safeParse({ projectId:'p', text:'实现', requestId:'r', assistantTask:'越过分工' }).success).toBe(false);
  });
  it('allows a single group delegate without weakening other teams or mixing reviewer duties', () => {
    const one = { reason: '协同', lanes: [{ key: 'ui', ownerEmployeeId: 'b', writeScopes: ['app'], subject: '实现' }] };
    expect(GroupDelegationPlan.safeParse(one).success).toBe(true);
    expect(ParallelPlan.safeParse(one).success).toBe(false);
    const row = { employeeId: 'b', subject: '实现' };
    const plan = { summary: '开发', acceptance: ['通过'], delegates: [row], reviewEmployeeId: 'c' };
    expect(GroupWorkPlan.safeParse(plan).success).toBe(true);
    const analysis = { ...plan, workKind: 'analysis', delegates: [], reviewEmployeeId: null };
    expect(GroupWorkPlan.parse(analysis)).toEqual(analysis);
    expect(GroupWorkPlan.safeParse({ ...analysis, delegates: [row] }).success).toBe(false);
    expect(GroupWorkPlan.safeParse({ ...analysis, reviewEmployeeId: 'c' }).success).toBe(false);
    expect(GroupWorkPlan.safeParse({ ...plan, delegates: [row,row] }).success).toBe(false);
    expect(GroupWorkPlan.safeParse({ ...plan, reviewEmployeeId: 'b' }).success).toBe(false);
  });
});
