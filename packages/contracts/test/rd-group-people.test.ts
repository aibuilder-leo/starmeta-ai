import { expect, it } from 'vitest';
import { GROUP_USER_LIMIT, GroupCreate, GroupInviteChoices, GroupInviteQuery, GroupSummary } from '../src/rd/browser';

const person = { userId: 'u1', displayName: '项目同事' };
const projectId = 'prj_a';
it('only accepts a scoped name search and returns bounded choices without management data', () => {
  expect(GroupInviteQuery.parse({ projectId })).toEqual({ projectId, query: '' });
  expect(GroupInviteQuery.safeParse({ query: '项目' }).success).toBe(false);
  expect(GroupInviteQuery.safeParse({ projectId, issuer: 'other' }).success).toBe(false);
  const result = { projectId, members: [person], more: false };
  expect(GroupInviteChoices.parse(result)).toEqual(result);
  for (const extra of ['sub', 'issuer', 'role', 'version', 'email']) {
    expect(GroupInviteChoices.safeParse({ ...result, members: [{ ...person, [extra]: 'private' }] }).success).toBe(false);
  }
  expect(GroupInviteChoices.safeParse({ ...result, members: Array(GROUP_USER_LIMIT + 1).fill(person) }).success).toBe(false);
});

it('reads legacy summaries and only accepts display names for group members', () => {
  const group = { projectId, id: 'g1', name: '群', version: 1, canManage: false, updatedAt: 'now', employeeIds: [], userIds: ['u1'] };
  expect(GroupSummary.parse(group)).toEqual(group);
  expect(GroupSummary.parse({ ...group, people: [person] }).people).toEqual([person]);
  expect(GroupSummary.safeParse({ ...group, people: [{ ...person, userId: 'outsider' }] }).success).toBe(false);
  expect(GroupCreate.safeParse({ projectId, name: '群', requestId: 'x', employeeIds: [], people: [person] }).success).toBe(false);
});
