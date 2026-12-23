import { expect, it } from 'vitest';
import type { WpsPilot } from '@starmeta-ai/contracts/rd';
import type { ReadOnlyRounds } from '../src/chat/discussion';
import { WpsGroupBridge } from '../src/p1/wps-groups';
import { WpsConversation, wpsAccountKey } from '../src/p1/wps-conversation';
import { openWpsPair } from './wps-fixture';

async function openGroup() {
  const { options, alice, bob, projectId, actor, configure } = await openWpsPair();
  await configure();
  const rounds = {
    persona: () => '你是主 Agent',
    run: async (_purpose: string, system: string) => {
      if (system.includes('推荐精简团队')) return JSON.stringify({ name: 'WPS 研发专家团', leadEmployeeId: 'E1', employeeIds: ['E1'], reason: '当前项目唯一就绪研发员工' });
      return JSON.stringify({ summary: '修复订单显示', acceptance: ['订单列表显示正确'], delegates: [], reviewEmployeeId: null });
    },
  } as unknown as ReadOnlyRounds;
  const pilot = { projectId, users: [
    { userId: alice.userId, wpsUserId: 'wps-alice' }, { userId: bob.userId, wpsUserId: 'wps-bob' },
  ], groups: ['wps-chat'] };
  const bridge = (config: WpsPilot = pilot, companyId = 'tenant') => new WpsGroupBridge({
    ...options, db: options.store.database, rounds, pilot: config, companyId });
  const input = { projectId, chatId: 'wps-chat', chatType: 'group' as const, requestId: 'wps-message-1', text: '修复订单显示',
    sourceMessageId: 'wps-source-1', caller: actor(bob.userId), active: () => true };
  const scope = { account: 'account-1', origin: 'origin-1' };
  return { options, pilot, bridge, input, scope, actor, projectId, db: options.store.database };
}

it('persists a real internal group work for an authenticated WPS group and keeps confirmation private', async () => {
  const { options, bridge, input, scope, projectId } = await openGroup();
  const groups = bridge();
  const result = await groups.propose(input, scope);
  expect(result.privateText).toContain('群协作任务草稿');
  expect(result.privateText).toContain('确认 ');
  expect(result.groupText).toContain('已生成群协作任务草稿');
  expect(options.store.database.get('SELECT 1 FROM chat_groups WHERE project_id=?', projectId)).toBeTruthy();
  expect(options.store.database.get('SELECT 1 FROM group_works')).toBeTruthy();
  expect(options.chatDb.get('SELECT state FROM wps_group_proposals')).toMatchObject({ state: 'proposed' });
  const followed = await groups.propose({ ...input, requestId: 'wps-message-follow', quoteMsgId: 'wps-source-1', text: '现在进展如何？' }, scope);
  expect(followed.privateText).toContain('仍待发起人私聊确认');
  expect(options.store.database.all('SELECT id FROM group_works')).toHaveLength(1);
  const code = /确认 ([A-F0-9]{8})/u.exec(result.privateText)?.[1];
  expect(code).toBeTruthy();
  const cancelled = await groups.decide({ ...input, chatType: 'p2p', chatId: 'direct', text: `取消 ${code}` }, scope, code!, false);
  expect(cancelled?.privateText).toContain('已取消');
  expect(options.store.database.all('SELECT id FROM tasks WHERE project_id=?', projectId)).toHaveLength(0);
  const nextInput = { ...input, requestId: 'wps-message-2', text: '修复订单筛选' };
  const next = await groups.propose(nextInput, scope);
  const nextCode = /确认 ([A-F0-9]{8})/u.exec(next.privateText)?.[1];
  expect(nextCode).toBeTruthy();
  await expect(groups.decide({ ...nextInput, chatType: 'p2p', chatId: 'direct', active: id => id !== input.chatId }, scope, nextCode!, true))
    .rejects.toMatchObject({ code: 'forbidden' });
  expect(options.store.database.all('SELECT id FROM tasks WHERE project_id=?', projectId)).toHaveLength(0);
  const started = await groups.decide({ ...nextInput, chatType: 'p2p', chatId: 'direct', text: `确认 ${nextCode}` }, scope, nextCode!, true);
  expect(started?.privateText).toContain('工作项 ');
  expect(started?.groupId).toBe('wps-chat');
  expect(options.store.database.all('SELECT id FROM tasks WHERE project_id=?', projectId)).toHaveLength(1);
});

it('closes an expired group draft in place and never starts it on a delayed private command', async () => {
  const { options, bridge, input, db } = await openGroup();
  const conversation = new WpsConversation({ ...options, groups: bridge() });
  const request = { ...input, bindingKey: 'binding' };
  const account = wpsAccountKey(request.caller, request.projectId, request.bindingKey);
  const draft = await conversation.handle(request);
  const code = draft[0]!.card!.cardId;
  conversation.recordApprovalCard(code, account, 'private-message');
  options.chatDb.run('UPDATE wps_group_proposals SET expires_at=0 WHERE code=?', code);
  expect(conversation.pendingUpdates()).toMatchObject([{ outcome: 'expired', message_id: 'private-message' }]);
  conversation.updated(account, code, 'private-message');
  expect(conversation.pendingUpdates()).toEqual([]);
  const late = await conversation.handle({ ...request, chatId: 'direct', chatType: 'p2p', text: '确认 ' + code });
  expect(late).toEqual([{ target: 'user', text: expect.stringContaining('已过期') }]);
  const quoted = await conversation.handle({ ...request, requestId: 'follow', quoteMsgId: input.sourceMessageId, text: '派活 进展' });
  expect(quoted[0]!.text).toContain('已过期');
  expect(db.all('SELECT id FROM tasks WHERE project_id=?', input.projectId)).toHaveLength(0);
});

it('keeps an existing pair private when enabling a separate six-person WPS group', async () => {
  const { db, bridge, pilot, input, scope, actor, projectId } = await openGroup();
  const draft = await bridge().propose(input, scope);
  const code = /确认 ([A-F0-9]{8})/u.exec(draft.privateText)![1]!;
  const direct = { ...input, chatType: 'p2p' as const, chatId: 'direct' };
  const extra = ['c', 'd', 'e', 'f'].map(userId => ({ userId, wpsUserId: 'wps-' + userId }));
  for (const { userId } of extra) {
    db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES(?,?,?,?)', userId, input.caller.issuer, userId, userId);
    db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES(?,?,'member')", projectId, userId);
  }
  const expanded = { projectId, users: [...extra, ...pilot.users], groups: [input.chatId, 'six'] };
  const unpinned = bridge(expanded);
  await expect(unpinned.propose(input, scope)).rejects.toMatchObject({ code: 'forbidden' });
  await expect(unpinned.decide(direct, scope, code, true)).rejects.toMatchObject({ code: 'forbidden' });
  const original = pilot.users.map(p => p.userId).reverse();
  const pinned = bridge({ ...expanded, groupMembers: { [input.chatId]: original } });
  const outsider = actor('f');
  await expect(pinned.propose({ ...input, caller: outsider, quoteMsgId: input.sourceMessageId }, scope))
    .rejects.toMatchObject({ code: 'forbidden' });
  await expect(pinned.decide({ ...direct, caller: outsider }, scope, code, true)).rejects.toMatchObject({ code: 'forbidden' });
  await pinned.propose({ ...input, chatId: 'six', caller: outsider, requestId: 'new', sourceMessageId: 'six-1' },
    { account: 'other', origin: 'six' });
  const people = (id: string) => db.all<{ member_id: string }>(`SELECT m.member_id FROM chat_group_members m
    JOIN wps_group_bindings b ON b.group_id=m.group_id WHERE b.chat_id=? AND m.member_kind='user'`, id).map(m => m.member_id).sort();
  expect(people(input.chatId)).toEqual(original.toSorted());
  expect(people('six')).toEqual(expanded.users.map(p => p.userId).sort());
  expect(db.all('SELECT 1 FROM tasks WHERE project_id=?', projectId)).toHaveLength(0);
  expect((await pinned.decide(direct, scope, code, true))?.groupId).toBe(input.chatId);
});

it('rejects tenant, project and internal membership changes before replay or confirmation', async () => {
  const { db, bridge, pilot, input, scope } = await openGroup();
  const groups = bridge();
  const draft = await groups.propose(input, scope);
  const code = /确认 ([A-F0-9]{8})/u.exec(draft.privateText)![1]!;
  const verify = async (target: WpsGroupBridge) => {
    await expect(target.propose(input, scope)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(target.decide({ ...input, chatType: 'p2p', chatId: 'direct' }, scope, code, true))
      .rejects.toMatchObject({ code: 'forbidden' });
  };
  await verify(bridge(pilot, 'other-tenant'));
  db.run("UPDATE wps_group_bindings SET project_id='prj_demo'");
  await verify(groups);
  db.run('UPDATE wps_group_bindings SET project_id=?', pilot.projectId);
  db.run("DELETE FROM chat_group_members WHERE member_kind='user' AND member_id=?", pilot.users[0]!.userId);
  await verify(groups);
  expect(db.all('SELECT 1 FROM tasks WHERE project_id=?', pilot.projectId)).toHaveLength(0);
});
