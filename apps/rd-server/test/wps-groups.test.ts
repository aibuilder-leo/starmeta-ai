import { expect, it } from 'vitest';
import type { ReadOnlyRounds } from '../src/chat/discussion';
import { WpsGroupBridge } from '../src/p1/wps-groups';
import { openWpsPair } from './wps-fixture';

it('persists a real internal group work for an authenticated WPS group and keeps confirmation private', async () => {
  const { server, options, alice, bob, projectId, actor, configure } = await openWpsPair();
  await configure();
  const rounds = {
    persona: () => '你是主 Agent',
    run: async (_purpose: string, system: string) => {
      if (system.includes('推荐精简团队')) return JSON.stringify({ name: 'WPS 研发专家团', leadEmployeeId: 'E1', employeeIds: ['E1'], reason: '当前项目唯一就绪研发员工' });
      return JSON.stringify({ summary: '修复订单显示', acceptance: ['订单列表显示正确'], delegates: [], reviewEmployeeId: null });
    },
  } as unknown as ReadOnlyRounds;
  const groups = new WpsGroupBridge({ db: options.store.database, chatDb: options.chatDb, store: options.store,
    rounds, access: options.access, start: options.start, pilot: { projectId, users: [
      { userId: bob.userId, wpsUserId: 'wps-bob' }, { userId: alice.userId, wpsUserId: 'wps-alice' },
    ], groups: ['wps-chat'] }, companyId: 'tenant' });
  const input = { projectId, chatId: 'wps-chat', chatType: 'group' as const, requestId: 'wps-message-1', text: '修复订单显示',
    sourceMessageId: 'wps-source-1', caller: actor(bob.userId), active: () => true };
  const scope = { account: 'account-1', origin: 'origin-1' };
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
  const started = await groups.decide({ ...nextInput, chatType: 'p2p', chatId: 'direct', text: `确认 ${nextCode}` }, scope, nextCode!, true);
  expect(started?.privateText).toContain('工作项 ');
  expect(started?.groupId).toBe('wps-chat');
  expect(options.store.database.all('SELECT id FROM tasks WHERE project_id=?', projectId)).toHaveLength(1);
  void server;
});
