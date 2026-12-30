import { expect, it, vi } from 'vitest';
import { TaskCards } from '../src/chat/task-cards';
import { wpsAccountKey, WpsConversation } from '../src/p1/wps-conversation';
import { issuer } from './p1-pair';
import { cleanup, confirmationCode, confirmationCode as code, openWpsPair as fixture } from './wps-fixture';
const group = { chatType: 'group' as const, chatId: 'team' };

it('keeps group progress read-only when no group bridge is installed', async () => {
  const { conversation, input, run } = await fixture();
  const replies = await conversation.handle(input('派活 查看进度', group));
  expect(replies[0]!.text).toContain('工作台');
  expect(replies[0]!.card).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
});

it('continues a private chat by owner and current binding, including after restart, and honors deletion', async () => {
  const { conversation, options, actor, input, alice, bob, run } = await fixture();
  const request = input('只讨论一下，暂不派活');
  const first = await conversation.handle(request);
  expect(first).toEqual([{ target: 'user', text: '回复 ' + request.text }]);
  expect(await conversation.handle(request)).toEqual(first);
  const resumed = new WpsConversation(options);
  await resumed.handle(input('继续讨论'));
  await resumed.handle({ ...input('另一个人'), caller: actor(alice.userId) });
  await resumed.handle(input('重新绑定', { bindingKey: 'v2' }));
  const ids = run.mock.calls.map(([turn]) => turn.chatId);
  expect(ids).toHaveLength(4);
  expect(ids[1]).toBe(ids[0]);
  expect(new Set(ids).size).toBe(3);
  const owner = issuer + '\u0000' + bob.userId;
  expect(options.chat.get(owner, ids[0]!).turns).toHaveLength(2);
  await options.chat.remove(owner, ids[0]!);
  await resumed.handle(input('新对话'));
  expect(run.mock.calls.at(-1)![0].chatId).not.toBe(ids[0]);
  expect(options.chatDb.all('SELECT id FROM chat_task_cards')).toHaveLength(0);
  const current = await resumed.handle(input('安排开发'));
  expect(current[0]!.text).toContain('需求 · 新对话');
  expect(current[0]!.text).not.toContain('暂不派活');
  let active = true;
  run.mockImplementationOnce(async ({ emit }) => { active = false; emit('撤权后不得返回'); });
  await expect(resumed.handle({ ...input('继续'), active: () => active })).rejects.toMatchObject({ code: 'forbidden' });
  expect(options.chatDb.get('SELECT state,reply FROM chat_turns ORDER BY seq DESC LIMIT 1')).toMatchObject({ state: 'cancelled', reply: '' });
});

it('isolates each group mention, privately previews the draft and checks the sender, group and binding before cancellation', async () => {
  const { conversation, input, actor, alice, options, tasks } = await fixture();
  await conversation.handle(input('私聊内容不得出群'));
  const ask = input('修复订单显示', group);
  const draft = await conversation.handle(ask);
  const confirm = code(draft);
  expect(await conversation.handle(ask)).toEqual(draft);
  expect(draft[0]!.text).toContain('验收条件\n1. 修复订单显示');
  expect(draft[0]!.text).toContain('开发同事');
  expect(draft[1]).toEqual({ target: 'chat', text: '请在与星伴的私聊中查看处理结果。' });
  const other = await conversation.handle(input('增加测试', group));
  expect(other[1]).toEqual(draft[1]);
  expect(JSON.stringify(other)).not.toContain('修复订单显示');
  const rows = options.chatDb.all<{ chat_id: string }>('SELECT chat_id FROM chat_task_cards');
  expect(new Set(rows.map(c => c.chat_id)).size).toBe(2);
  expect(options.chatDb.all('SELECT 1 FROM chat_turns t JOIN chat_task_cards c ON c.chat_id=t.chat_id')).toHaveLength(0);
  const action = '确认 ' + confirm;
  for (const invalid of [{ ...input(action, group), caller: actor(alice.userId) },
    input(action, { ...group, chatId: 'other' }), input(action, { bindingKey: 'rebound' })])
    expect((await conversation.handle(invalid))[0]!.text).toContain('确认码无效');
  expect((await conversation.handle(input('取消' + confirm)))[0]!.text).toContain('已取消');
  expect((await conversation.handle(input(action, group)))[0]!.text).toContain('已取消');
  expect(tasks()).toHaveLength(0);
});

it('prevents group confirmation of private cards and rejects changed, expired or revoked drafts', async () => {
  const { conversation, options, input, setRole, tasks, bob } = await fixture();
  const { chatDb, chat, cards } = options;
  const draft = await conversation.handle(input('/do 修复页面'));
  const action = input('确认 ' + code(draft));
  expect((await conversation.handle({ ...action, ...group }))[0]!.text).toContain('确认码无效');
  const owner = issuer + '\u0000' + bob.userId;
  const ctx = { owner, chatId: chat.list(owner)[0]!.id, authorize: () => {} };
  const card = await cards.latest(ctx);
  await cards.adjust(ctx, card.id, { expectedVersion: card.version, acceptance: ['任务范围已修改'] });
  expect((await conversation.handle(action))[0]!.text).toContain('确认码无效');
  const next = code(await conversation.handle(input('安排开发：更新页面')));
  chatDb.run('UPDATE wps_proposals SET expires_at=0');
  expect((await conversation.handle(input('确认' + next)))[0]!.text).toContain('已过期');
  const last = code(await conversation.handle(input('派活 更新首页')));
  const confirm = input('确认 ' + last);
  await expect(conversation.handle({ ...confirm, active: () => false })).rejects.toMatchObject({ code: 'forbidden' });
  await setRole('viewer');
  await expect(conversation.handle(confirm)).rejects.toMatchObject({ code: 'forbidden' });
  await expect(conversation.handle(input('/do 改动页面'))).rejects.toMatchObject({ code: 'forbidden' });
  expect(tasks()).toHaveLength(0);
});

it('renders a native approval card and updates the same card for confirmation, cancellation and expiry', async () => {
  const { conversation, input, options, tasks, configure } = await fixture();
  await configure();
  const draft = await conversation.handle(input('派活 修复审批卡'));
  const code = confirmationCode(draft);
  const { caller, projectId, bindingKey } = input('本人');
  const account = wpsAccountKey(caller, projectId, bindingKey);
  const card = draft[0]!.card;
  expect(card).toMatchObject({ kind: 'approval', cardId: code, actions: [
    { key: `confirm:${code}`, label: '确认启动' }, { key: `cancel:${code}`, label: '取消任务' },
  ] });
  expect(card?.native.i18n_items[0]?.value).toMatchObject({ header: { template: 'blue' } });

  expect(await conversation.handle(input(`确认 ${code}`, { sourceMessageId: 'card:unknown' }))).toEqual([]);
  conversation.recordApprovalCard(code, account, 'wps-card-confirm');
  expect(await conversation.handle(input(`确认 ${code}`, { sourceMessageId: 'card:another-message' }))).toEqual([]);
  expect(tasks()).toHaveLength(0);
  const confirmed = await conversation.handle(input(`确认 ${code}`, { sourceMessageId: 'card:wps-card-confirm' }));
  expect(confirmed[0]!.card?.updateMessageId).toBe('wps-card-confirm');
  expect(confirmed[0]!.card?.native.i18n_items[0]?.value).toMatchObject({ header: { template: 'green' } });
  expect(confirmed[0]!.card?.actions).toEqual([]);
  expect(JSON.stringify(confirmed[0]!.card?.native)).not.toContain(code);
  expect((await conversation.handle(input(`取消 ${code}`)))[0]).toEqual({ target: 'user', text: expect.stringContaining('已确认') });
  expect(tasks()).toHaveLength(1);

  const cancelledDraft = await conversation.handle(input('派活 取消卡片'));
  const cancelledCode = confirmationCode(cancelledDraft);
  conversation.recordApprovalCard(cancelledCode, account, 'wps-card-cancel');
  const cancelled = await conversation.handle(input(`取消 ${cancelledCode}`, { sourceMessageId: 'card:wps-card-cancel' }));
  expect(cancelled[0]!.card?.updateMessageId).toBe('wps-card-cancel');
  expect(cancelled[0]!.card?.native.i18n_items[0]?.value).toMatchObject({ header: { template: 'grey' } });

  const expiredDraft = await conversation.handle(input('派活 过期卡片'));
  const expiredCode = confirmationCode(expiredDraft);
  conversation.recordApprovalCard(expiredCode, account, 'wps-card-expired');
  options.chatDb.run('UPDATE wps_proposals SET expires_at=0 WHERE code=?', expiredCode);
  const expired = await conversation.handle(input(`确认 ${expiredCode}`, { sourceMessageId: 'card:wps-card-expired' }));
  expect(expired[0]!.card?.updateMessageId).toBe('wps-card-expired');
  expect(expired[0]!.card?.native.i18n_items[0]?.value).toMatchObject({ header: { template: 'orange' } });
  expect(expired[0]!.card?.actions).toEqual([]);
  expect(tasks()).toHaveLength(1);
});

it('does not turn chat output or example confirmation codes into an actionable card', async () => {
  const { conversation, input } = await fixture();
  const replies = await conversation.handle(input('示例：任务草稿「确认 ABCD1234」'));
  expect(replies[0]!.text).toContain('ABCD1234');
  expect(replies[0]!.card).toBeUndefined();
});

it('validates model output, previews the sole eligible developer and leaves ambiguous assignments for the sender', async () => {
  const { options, input, tasks, alice } = await fixture();
  const model = { title: '修复移动端排版', acceptance: ['窄屏下显示完整文字'], workType: 'bugfix',
    signals: [], needsDesign: false, reasons: ['小范围修改'], assignments: [] };
  const prompts: string[] = [];
  const cards = new TaskCards(options.chatDb, options.chat, { run: async ({ text, emit }) => {
    prompts.push(text);
    emit(JSON.stringify(model));
  } }, options.store, false);
  cleanup.push(() => cards.close());
  const conversation = new WpsConversation({ ...options, cards });
  await conversation.handle(input('私聊内容'));
  const mention = input('修复移动端排版', group);
  const draft = await conversation.handle(mention);
  expect(prompts[0]).toContain('修复移动端排版');
  expect(prompts[0]).not.toContain('私聊内容');
  expect(draft[0]!.text).toContain('开发同事');
  expect(draft[0]!.text).toContain('窄屏下显示完整文字');
  const token = code(draft);
  expect((await conversation.handle(input('取消 ' + token, group)))[0]!.text).toContain('已取消');
  const second = await alice.write('POST', '/employees', { requestId: 'dev-2', name: '另一位开发', responsibility: '开发',
    skills: ['code'], templateId: 'fullstack-engineer', projectIds: [mention.projectId] }, 'hire2');
  expect(second.statusCode, second.body).toBe(201);
  const ambiguous = await conversation.handle(input('派活 修复桌面排版'));
  expect(ambiguous[0]!.text).toContain('调整分工');
  expect(ambiguous[0]!.text).not.toContain('「确认 ');
  model.acceptance = [];
  const incomplete = await conversation.handle(input('派活 修复页面'));
  expect(incomplete[0]!.text).toContain('请补一句做成什么样算完成');
  expect(incomplete[0]!.text).not.toContain('「确认 ');
  expect(tasks()).toHaveLength(0);
});

it('checks the binding again after async preparation and starts only one native work item under the sender with gate protections', async () => {
  const { conversation, options, input, tasks, cp, configure, bob } = await fixture();
  const { store } = options;
  await configure();
  const token = code(await conversation.handle(input('修复显示【依赖】', group)));
  expect(tasks()).toHaveLength(0);
  let active = true;
  const prepare = cp.prepareP1Start.bind(cp);
  vi.spyOn(cp, 'prepareP1Start').mockImplementationOnce(async (...args) => {
    const insert = await prepare(...args);
    active = false;
    return insert;
  });
  await expect(conversation.handle({ ...input('确认 ' + token), active: () => active })).rejects.toMatchObject({ code: 'forbidden' });
  expect(tasks()).toHaveLength(0);
  const resumed = new WpsConversation(options);
  const [reply, groupReply] = await Promise.all([resumed.handle(input('确认 ' + token)), resumed.handle(input('确认 ' + token, group))]);
  expect(reply).toHaveLength(1);
  expect(reply[0]!.text).toContain('https://rd.example.test/#/v3/w/');
  expect(groupReply[1]).toEqual({ target: 'chat', text: '请在与星伴的私聊中查看处理结果。' });
  expect((await resumed.handle(input('确认 ' + token)))[0]!.text).toContain('已确认');
  expect(tasks()).toHaveLength(1);
  const taskId = tasks()[0]!.id;
  expect(store.mustTask(taskId)).toMatchObject({ created_by_user_id: bob.userId, responsible_user_id: bob.userId, source_kind: 'task_card', channel: 'im_wps' });
  const view = async () => (await bob.read('/sessions/' + taskId)).json();
  await expect.poll(async () => (await view()).handling?.kind, { timeout: 45_000 }).toBe('gate');
  expect((await view()).p1Features.approvableGateIds).toEqual([]);
}, 90_000);

it('answers a clear group question privately without drafting a task, and keeps requests as drafts', async () => {
  const { conversation, input, options, tasks } = await fixture();
  const question = await conversation.handle(input('为什么导出会超时？', group));
  expect(question).toEqual([{ target: 'user', text: '回复 为什么导出会超时？' }, { target: 'chat', text: '已在私聊中回复你的问题。' }]);
  expect(options.chatDb.all('SELECT id FROM chat_task_cards')).toHaveLength(0);
  // Each group question gets its own empty thread, like a group draft.
  await conversation.handle(input('订单表的索引是什么', group));
  expect(options.chatDb.all('SELECT chat_id FROM wps_threads')).toHaveLength(2);
  const request = await conversation.handle(input('能不能帮我加个导出按钮？', group));
  expect(request[0]!.text).toContain('任务草稿（未启动）');
  expect(request[1]).toEqual({ target: 'chat', text: '请在与星伴的私聊中查看处理结果。' });
  expect(tasks()).toHaveLength(0);
});
