import { expect, it } from 'vitest';
import type { WpsPilot } from '@starmeta-ai/contracts/rd';
import type { ReadOnlyRounds } from '../src/chat/discussion';
import { WpsGroupBridge } from '../src/p1/wps-groups';
import { WpsConversation, wpsAccountKey } from '../src/p1/wps-conversation';
import { fixtureConfirmation } from '../scripts/fixture-confirmation';
import { openWpsPair } from './wps-fixture';

async function openGroup(analysis = false) {
  const { options, alice, bob, projectId, actor, configure } = await openWpsPair(analysis ? ['code', 'observe'] : ['code']);
  await configure();
  const rounds = {
    persona: () => '你是主 Agent',
    run: async (_purpose: string, system: string) => {
      if (system.includes('推荐精简团队')) return JSON.stringify({ name: 'WPS 研发专家团', leadEmployeeId: 'E1', employeeIds: ['E1'], reason: '当前项目唯一就绪研发员工' });
      if (analysis) return JSON.stringify({ workKind: 'analysis', summary: '核对订单流程', acceptance: ['说明流程和依据'], delegates: [], reviewEmployeeId: null });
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
  return { options, pilot, bridge, input, scope, actor, projectId, alice, db: options.store.database };
}

it('refreshes the bound title without invalidating pending work, importing messages or editing a historical group', async () => {
  const { db, bridge, pilot, input, scope } = await openGroup();
  const groups = bridge();
  const draft = await groups.propose(input, scope);
  const row = () => db.get<{ id: string; name: string; version: number; updated_at: string }>(
    'SELECT id,name,version,updated_at FROM chat_groups')!;
  const original = row();
  const calls: string[] = [];
  let title = '验收小组';
  const read = async ({ chatId }: { chatId: string }) => { calls.push(chatId); return { name: title }; };
  const refresh = () => groups.refreshNames(read, () => true);
  await refresh();
  expect(row()).toEqual({ ...original, name: title });
  expect(groups.source(original.id)).toBe('linked');
  title = '产品 & 研发联调';
  await refresh();
  expect(row()).toEqual({ ...original, name: title });
  await groups.refreshNames(async () => { throw new Error('unavailable'); }, () => true);
  expect(row().name).toBe(title);
  const history = bridge({ ...pilot, groups: [] });
  expect(history.source(original.id)).toBe('history');
  await history.refreshNames(read, () => true);
  await groups.refreshNames(read, () => false);
  await bridge(pilot, 'another-company').refreshNames(read, () => true);
  expect(calls).toEqual([input.chatId, input.chatId]);
  const code = /确认 ([A-F0-9]{8})/u.exec(draft.privateText)![1]!;
  expect((await groups.decide({ ...input, chatType: 'p2p', chatId: 'direct' }, scope, code, false))?.privateText).toContain('已取消');
  expect(db.all('SELECT id FROM tasks')).toHaveLength(0);
});

it('rechecks membership after awaiting WPS and skips dissolved groups', async () => {
  const { db, bridge, input, scope } = await openGroup();
  const groups = bridge();
  await groups.propose(input, scope);
  const original = db.get('SELECT name,version FROM chat_groups');
  let calls = 0;
  await groups.refreshNames(async () => {
    calls++;
    db.run("DELETE FROM chat_group_members WHERE member_kind='user'");
    return { name: '不应同步' };
  }, () => true);
  expect(db.get('SELECT name,version FROM chat_groups')).toEqual(original);
  db.run('UPDATE chat_groups SET archived=1');
  await groups.refreshNames(async () => { calls++; return { name: '不应恢复' }; }, () => true);
  expect(calls).toBe(1);
  expect(db.get('SELECT archived FROM chat_groups')).toMatchObject({ archived: 1 });
});

it('persists a real internal group work for an authenticated WPS group and keeps confirmation private', async () => {
  const { options, bridge, input, scope, projectId } = await openGroup();
  const groups = bridge();
  const result = await groups.propose(input, scope);
  expect(result.privateText).toContain('群协作任务草稿');
  expect(result.privateText).toContain('确认 ');
  expect(result.groupText).toMatch(/建议由.+牵头.*还没开工，请发起人在私聊里确认分工/);
  expect(result.groupText).not.toContain(input.text);
  expect(result.groupText).not.toContain(result.approvalCode!);
  expect(options.store.database.get('SELECT 1 FROM chat_groups WHERE project_id=?', projectId)).toBeTruthy();
  expect(options.store.database.get('SELECT 1 FROM group_works')).toBeTruthy();
  expect(options.chatDb.get('SELECT state FROM wps_group_proposals')).toMatchObject({ state: 'proposed' });
  const followed = await groups.propose({ ...input, requestId: 'wps-message-follow', quoteMsgId: 'wps-source-1', text: '现在进展如何？' }, scope);
  expect(followed.privateText).toContain('任务还没开始。请发起人在私聊里确认草稿');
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
  expect(options.store.database.get('SELECT task_kind,work_kind FROM tasks WHERE project_id=?', projectId))
    .toMatchObject({ task_kind: 'coding', work_kind: 'code' });
  expect(options.store.database.all('SELECT id FROM tasks WHERE project_id=?', projectId)).toHaveLength(1);
});

it('freezes read-only group delivery at approval and completes the P1 report on that same work item', async () => {
  const { options, bridge, input, db, alice } = await openGroup(true);
  const conversation = new WpsConversation({ ...options, groups: bridge() });
  const request = { ...input, text: '派活 只读分析订单流程，给出报告，不修改代码', bindingKey: 'binding' };
  const pending = await conversation.handle(request);
  const card = pending[0]!.card!;
  expect(pending[0]!.text).toContain('只读分析，仅交付报告');
  expect(db.all('SELECT id FROM tasks')).toHaveLength(0);
  const decision = { ...request, requestId: 'decide-1', chatType: 'p2p' as const, chatId: 'direct', text: '确认 ' + card.cardId };
  const reply = await conversation.handle(decision);
  expect(reply.find(item => item.target === 'chat')?.text).toContain('只读分析');
  const row = db.get<{ id: string }>('SELECT task_id AS id FROM group_works')!;
  const task = () => options.store.mustTask(row.id);
  expect(task()).toMatchObject({ work_kind: 'analysis', task_kind: 'review', channel: 'im_wps' });
  expect(JSON.parse(task().source_ref_json)).toMatchObject({ stage: 'analysis', buildEmployeeId: null,
    reviewEmployeeId: null, groupTeam: { delegates: [] } });
  await options.start.drain();
  await expect.poll(() => task().state, { timeout: 25_000 }).toBe('review');
  expect(options.store.getPlan(task().plan_version_id!)?.delivery).toBe('analysis_report');
  expect(options.store.artifacts(row.id).some(a => a.kind === 'report')).toBe(true);
  const path = '/sessions/' + row.id;
  const original=task();
  const change={...request,requestId:'more',sourceMessageId:'more-wps',quoteMsgId:request.sourceMessageId,
    text:'补一下验收条件，空订单显示为零，金额保留两位。'};
  const update=await conversation.handle(change);
  expect(update[0]!.text).toContain('尚未修改计划');
  expect(update[0]!.text).toContain('空订单');
  expect(update[1]!.text).not.toContain('空订单');
  expect(update[0]!.card).toBeUndefined();
  await conversation.handle({...change,requestId:'redelivery'});
  expect(options.store.inputs(row.id).filter(i=>i.kind==='pending_scope')).toMatchObject([{text:change.text}]);
  expect(task()).toMatchObject({version:original.version,plan_version_id:original.plan_version_id,state:'review'});
  expect((await alice.read(path+'/team-timeline')).json().items).toContainEqual(expect.objectContaining({
    supplement:'pending_scope',text:change.text}));
  const conflict=await conversation.handle({...change,requestId:'conflict',text:'T-99998 补充验收条件，不要覆盖。'});
  expect(conflict[0]!.text).toContain('请回复原派活消息');
  for (const [index,text] of [task().public_number+' 的修复进度怎么样了？','这个问题修复了吗？','这个任务现在做到哪一步了？'].entries()) {
    const replies=await conversation.handle({...request,text,requestId:'query-'+index,sourceMessageId:'state-'+index});
    expect(replies[0]!.text).toContain(task().public_number+' 等待验收');
    expect(replies[0]!.card).toBeUndefined();
  }
  expect(db.all('SELECT id FROM group_works')).toHaveLength(1);
  const { deliveries, mr } = (await alice.read(path)).json();
  expect(mr).toBeFalsy();
  const accepted = await alice.write('POST', path + '/deliveries/1/decision', {
    expectedVersion: task().version, decision: 'accept', ...fixtureConfirmation(deliveries[0].evidence),
  }, 'accept-report');
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect(task().state).toBe('done');
  const progress = await conversation.handle({ ...request, requestId: 'check', sourceMessageId: 'follow-up',
    text: '现在进展如何？', quoteMsgId: request.sourceMessageId });
  expect(progress.find(item => item.target === 'chat')?.text).toContain('工作项 ' + task().public_number + ' 已完成，交付版本 v1');
  expect(progress[0]!.card).toBeUndefined();
  await conversation.handle({ ...decision, requestId: 'decide-2' });
  expect(db.all('SELECT id FROM group_works')).toHaveLength(1);
  expect(db.all('SELECT id FROM tasks')).toHaveLength(1);
  const next=await conversation.handle({...change,requestId:'another',sourceMessageId:'new-wps',text:'另开任务，分析退款流程'});
  expect(next[0]!.card).toBeDefined();
  expect(db.all('SELECT id FROM group_works')).toHaveLength(2);
  expect(db.all('SELECT id FROM tasks')).toHaveLength(1);
}, 90_000);

it('never plans work for a progress query with a missing or unmatched reference', async () => {
  const { options, bridge, input, db } = await openGroup();
  const conversation = new WpsConversation({ ...options, groups: bridge() });
  for (const [i, query] of [{ text: '派活 查看进度' }, { text: '查看进度', quoteMsgId: 'unrelated' }].entries()) {
    const replies = await conversation.handle({ ...input, bindingKey: 'binding', ...query, requestId: 'query-' + i });
    expect(replies[0]!.text).toContain('回复原派活消息');
    expect(replies[0]!.card).toBeUndefined();
  }
  expect(options.chatDb.all('SELECT work_id FROM wps_group_proposals')).toEqual([]);
  expect(db.all('SELECT id FROM group_works')).toEqual([]);
  expect(db.all('SELECT id FROM chat_groups')).toEqual([]);
});

it('refuses a read-only request instead of falling back to a development assignment', async () => {
  const { bridge, input, scope, db } = await openGroup();
  await expect(bridge().propose({ ...input, text: '只读分析订单校验流程，不修改代码' }, scope))
    .rejects.toMatchObject({ code: 'assignment_invalid' });
  expect(db.all('SELECT id FROM group_works')).toHaveLength(0);
});

it('keeps conversation-only requests out of repository work even with a dispatch prefix', async () => {
  const { options, bridge, input, db } = await openGroup();
  const conversation = new WpsConversation({ ...options, groups: bridge() });
  const messages = ['请只回复收到，不创建业务任务', '派活 先向我询问缺少的编号并等待答复，不读写仓库，不发布'];
  for (const [i, text] of messages.entries()) {
    const reply = await conversation.handle({ ...input, text, requestId: 'chat-' + i, bindingKey: 'binding' });
    expect(reply[0]).toMatchObject({ target: 'user', text: expect.stringContaining('未创建工作项') });
    expect(reply[0]!.card).toBeUndefined();
  }
  expect(db.all('SELECT id FROM group_works')).toHaveLength(0);
  expect(db.all('SELECT id FROM tasks')).toHaveLength(0);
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
