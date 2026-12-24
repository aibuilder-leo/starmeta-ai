import { describe, expect, it } from 'vitest';
import {
  SetTeamBody, TeamHandoff, TeamMember, TeamRole, TeamTask, TeamTaskView, TeamTimelineQuery, teamTaskIssues,
} from '../src/rd/team';

const task = (overrides: Partial<TeamTask> = {}): TeamTask => TeamTask.parse({
  id: 'task-1', key: 'T1', subject: 'subject', description: 'description', ownerEmployeeId: null,
  state: 'todo', blockedBy: [], writeScopes: [], kind: 'build', revision: 1, ...overrides,
});

describe('team contract', () => {
  it('parses members, tasks, handoffs and set-team bodies', () => {
    expect(TeamRole.options).toEqual(['lead', 'member']);
    expect(TeamMember.safeParse({ employeeId: 'emp-1', role: 'lead', memberSessionId: null, state: 'working' }).success).toBe(true);
    expect(TeamMember.safeParse({ employeeId: 'emp-1', role: 'owner', memberSessionId: null, state: 'working' }).success).toBe(false);
    expect(TeamMember.safeParse({ employeeId: 'emp-1', role: 'member', memberSessionId: 's-1', state: 'left', extra: true }).success).toBe(false);
    expect(TeamHandoff.safeParse({
      id: 'h-1', fromEmployeeId: 'emp-1', toEmployeeId: 'emp-2', text: '请复核', ref: null, at: '2026-11-10T10:00:00.000Z',
    }).success).toBe(true);
    expect(TeamHandoff.safeParse({
      id: 'h-1', fromEmployeeId: 'emp-1', toEmployeeId: 'emp-2', text: 'x'.repeat(1001), ref: 'MR!1', at: '2026-11-10T10:00:00.000Z',
    }).success).toBe(false);
    expect(TeamHandoff.safeParse({
      id: 'h-1', fromEmployeeId: 'emp-1', toEmployeeId: 'emp-2', text: 'x', ref: null, at: 'now',
    }).success).toBe(false);
    expect(SetTeamBody.safeParse({ expectedVersion: 1, memberEmployeeIds: ['emp-1', 'emp-2', 'emp-3'] }).success).toBe(true);
    expect(SetTeamBody.safeParse({ expectedVersion: 1, memberEmployeeIds: ['emp-1', 'emp-2', 'emp-3', 'emp-4'] }).success).toBe(false);
    expect(SetTeamBody.safeParse({ expectedVersion: 0, memberEmployeeIds: [] }).success).toBe(false);
    expect(SetTeamBody.safeParse({ expectedVersion: 1, memberEmployeeIds: [], extra: true }).success).toBe(false);
  });
  it('bounds team tasks by key, scope count and state vocabulary', () => {
    expect(TeamTask.safeParse(task()).success).toBe(true);
    expect(TeamTask.safeParse({ ...task(), key: 'T999' }).success).toBe(true);
    for (const key of ['T1000', 'T', 't1', 'X1', 'T1a']) {
      expect(TeamTask.safeParse({ ...task(), key }).success, key).toBe(false);
    }
    expect(TeamTask.safeParse({ ...task(), writeScopes: Array.from({ length: 20 }, (_, index) => `src/${index}`) }).success).toBe(true);
    expect(TeamTask.safeParse({ ...task(), writeScopes: Array.from({ length: 21 }, (_, index) => `src/${index}`) }).success).toBe(false);
    expect(TeamTask.safeParse({ ...task(), state: 'blocked' }).success).toBe(false);
    expect(TeamTask.safeParse({ ...task(), kind: 'spike' }).success).toBe(false);
    expect(TeamTask.safeParse({ ...task(), revision: 0 }).success).toBe(false);
    expect(TeamTask.safeParse({ ...task(), ownerEmployeeId: 'emp-1' }).success).toBe(true);
    expect(TeamTask.safeParse({ ...task(), extra: true }).success).toBe(false);
  });
});

it('explicitly opts into work activity and uses a single pagination direction', () => {
  expect(TeamTimelineQuery.parse({}).view).toBe('conversation');
  expect(TeamTimelineQuery.parse({ view: 'work', before: 'event:5' }).view).toBe('work');
  expect(TeamTimelineQuery.safeParse({ after: 'a', before: 'b' }).success).toBe(false);
  expect(TeamTimelineQuery.safeParse({ view: 'raw' }).success).toBe(false);
});

it('keeps derived team readiness out of stored or submitted task records', () => {
  const view = { ...task(), ready: false, writeScopeWarnings: [] };
  expect(TeamTaskView.parse(view)).toEqual(view);
  expect(TeamTask.safeParse(view).success).toBe(false);
  expect(TeamTaskView.safeParse({ ...view, ready: 'yes' }).success).toBe(false);
});

describe('teamTaskIssues', () => {
  it('accepts disjoint scopes and acyclic known dependencies', () => {
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', writeScopes: ['src/a'] }),
      task({ id: 'task-2', key: 'T2', writeScopes: ['src/b'], blockedBy: ['task-1'] }),
      task({ id: 'task-3', key: 'T3', writeScopes: ['docs'], blockedBy: ['task-2'] }),
    ])).toEqual([]);
    expect(teamTaskIssues([])).toEqual([]);
  });
  it('reports overlapping write scopes across tasks with prefix semantics', () => {
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', writeScopes: ['src'] }),
      task({ id: 'task-2', key: 'T2', writeScopes: ['src/a.ts'] }),
    ])).toEqual(['write_scope_overlap']);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', writeScopes: ['src/**'] }),
      task({ id: 'task-2', key: 'T2', writeScopes: ['src/a/b.ts'] }),
    ])).toEqual(['write_scope_overlap']);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', writeScopes: ['src'] }),
      task({ id: 'task-2', key: 'T2', writeScopes: ['src'] }),
    ])).toEqual(['write_scope_overlap']);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', writeScopes: ['src'] }),
      task({ id: 'task-2', key: 'T2', writeScopes: ['srcx/a.ts'] }),
    ])).toEqual([]);
    expect(teamTaskIssues([task({ id: 'task-1', key: 'T1', writeScopes: ['src', 'src/a.ts'] })])).toEqual([]);
  });
  it('reports unknown dependencies and dependency cycles', () => {
    expect(teamTaskIssues([task({ id: 'task-1', key: 'T1', blockedBy: ['missing'] })])).toEqual(['unknown_blocked_by']);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', blockedBy: ['task-2'] }),
      task({ id: 'task-2', key: 'T2', blockedBy: ['task-1'] }),
    ])).toEqual(['dependency_cycle']);
    expect(teamTaskIssues([task({ id: 'task-1', key: 'T1', blockedBy: ['task-1'] })])).toEqual(['dependency_cycle']);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1' }),
      task({ id: 'task-2', key: 'T2', blockedBy: ['task-1'] }),
      task({ id: 'task-3', key: 'T3', blockedBy: ['task-2', 'task-1'] }),
    ])).toEqual([]);
  });
  it('rejects a reviewer that owns the build task it reviews', () => {
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', kind: 'build', ownerEmployeeId: 'emp-1' }),
      task({ id: 'task-2', key: 'T2', kind: 'review', ownerEmployeeId: 'emp-1', blockedBy: ['task-1'] }),
    ])).toEqual(['reviewer_is_owner']);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', kind: 'build', ownerEmployeeId: 'emp-1' }),
      task({ id: 'task-2', key: 'T2', kind: 'test', ownerEmployeeId: 'emp-1', blockedBy: ['task-1'] }),
    ])).toEqual(['reviewer_is_owner']);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', kind: 'build', ownerEmployeeId: 'emp-1' }),
      task({ id: 'task-2', key: 'T2', kind: 'review', ownerEmployeeId: 'emp-2', blockedBy: ['task-1'] }),
    ])).toEqual([]);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', kind: 'other', ownerEmployeeId: 'emp-1' }),
      task({ id: 'task-2', key: 'T2', kind: 'review', ownerEmployeeId: 'emp-1', blockedBy: ['task-1'] }),
    ])).toEqual([]);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', kind: 'build', ownerEmployeeId: null }),
      task({ id: 'task-2', key: 'T2', kind: 'review', ownerEmployeeId: 'emp-1', blockedBy: ['task-1'] }),
    ])).toEqual([]);
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', kind: 'build', ownerEmployeeId: 'emp-1' }),
      task({ id: 'task-2', key: 'T2', kind: 'review', ownerEmployeeId: null, blockedBy: ['task-1'] }),
    ])).toEqual([]);
    expect(teamTaskIssues([task({ id: 'task-1', key: 'T1', kind: 'build', ownerEmployeeId: 'emp-1' })])).toEqual([]);
  });
  it('reports duplicate task keys', () => {
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1' }),
      task({ id: 'task-2', key: 'T1' }),
    ])).toEqual(['duplicate_key']);
  });
  it('returns unique codes in a stable order', () => {
    expect(teamTaskIssues([
      task({ id: 'task-1', key: 'T1', kind: 'build', ownerEmployeeId: 'emp-1', writeScopes: ['src'] }),
      task({ id: 'task-2', key: 'T1', kind: 'review', ownerEmployeeId: 'emp-1', writeScopes: ['src/a.ts'], blockedBy: ['task-1', 'missing'] }),
    ])).toEqual(['write_scope_overlap', 'unknown_blocked_by', 'reviewer_is_owner', 'duplicate_key']);
  });
});
