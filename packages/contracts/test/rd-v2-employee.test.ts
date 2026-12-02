import { describe, expect, it } from 'vitest';
import { CreateEmployeeV2Body, parseMention, resolveAssignee } from '../src/rd';
import type { AgentCapability, EmployeeState } from '../src/rd';

const employee = (id: string, name: string, state: EmployeeState, projectIds: string[], capabilityCeiling: AgentCapability[]) => ({ id, name, state, projectIds, capabilityCeiling });
const employees = [employee('1', '阿程', 'ready', ['p'], ['edit_code']), employee('2', '阿程程', 'ready', ['p'], ['submit_report']), employee('3', '待定', 'paused', [], [])];
describe('employees', () => {
  it('matches names at token boundaries and prefers longest', () => {
    expect(parseMention('@阿程程，修复', ['阿程', '阿程程'])).toEqual({ name: '阿程程', goalWithoutMention: '，修复' });
    expect(parseMention('a@阿程', ['阿程'])).toBeNull();
    expect(parseMention('请 @阿程。看一下', ['阿程'])?.name).toBe('阿程');
  });
  it('resolves explicit, mention, fallback and errors', () => {
    const base = { goal: '@阿程程 review', projectId: 'p', taskKind: 'review' as const, employees };
    expect(resolveAssignee(base)).toMatchObject({ ok: true, employeeId: '2', via: 'mention' });
    expect(resolveAssignee({ ...base, explicitEmployeeId: '1' })).toMatchObject({ ok: true, employeeId: '2', via: 'auto', reassignedFrom: '1', reassignReason: 'kind_mismatch' });
    expect(resolveAssignee({ ...base, explicitEmployeeId: '3' })).toMatchObject({ reassignReason: 'not_ready' });
    expect(resolveAssignee({ ...base, explicitEmployeeId: 'missing' })).toEqual({ ok: false, reason: 'unknown_employee' });
    expect(resolveAssignee({ ...base, goal: 'none', projectId: 'other' })).toEqual({ ok: false, reason: 'no_eligible_employee' });
    expect(resolveAssignee({ ...base, goal: 'none' })).toMatchObject({ employeeId: '2', via: 'auto' });
    const unbound = [...employees, employee('4', 'unbound', 'ready', [], ['submit_report'])];
    expect(resolveAssignee({ ...base, employees: unbound, explicitEmployeeId: '4' })).toMatchObject({ reassignReason: 'not_bound' });
  });
  it('trims names and rejects duplicates', () => {
    const body = { requestId: 'r', name: ' 阿程 ', templateId: 't', projectIds: ['p'] };
    expect(CreateEmployeeV2Body.parse(body).name).toBe('阿程');
    expect(CreateEmployeeV2Body.safeParse({ ...body, projectIds: ['p', 'p'] }).success).toBe(false);
  });
});
