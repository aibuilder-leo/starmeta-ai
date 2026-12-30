import { expect, it } from 'vitest';
import {
  ChatTurn, WpsGatewayRpc, WpsMeetingEntry, wpsGroupProgress, wpsGroupSupplement, wpsTaskNumbers, wpsGroupSyncConfig, wpsGroupUsers, wpsMentionIntent, WpsNotification, WpsPilot, WpsReply, WpsRobotMessage, WpsTurn, WpsWebLogin, WpsWebSession, WpsWebStart,
} from '../src/rd';

it('accepts only bounded personal WPS reads with no caller-selected CLI arguments or credentials', () => {
  const command = WpsGatewayRpc.cliRead.input.shape.operation;
  expect(command.parse({kind:'me'})).toEqual({kind:'me'});
  const dated = {kind:'meetings', days:7, through:'2026-12-27'};
  expect(command.parse(dated)).toEqual(dated);
  for (const change of [{through:'2026-02-30'}, {days:0}, {hostId:'other'}, {includeTranscript:true}])
    expect(command.safeParse({...dated,...change}).success).toBe(false);
  for(const op of [{kind:'send'}, {kind:'me',token:'extra'}, {kind:'document',fileId:'../x'},
    {kind:'meetings',days:61}, {kind:'transcript',meetingId:'abc',args:['--token-type','app']}])
    expect(command.safeParse(op).success).toBe(false);
});

it('requires a sealed grant and no content when continuing a personal read after rotation', () => {
  const grant = {blob:'a'.repeat(60),until:100};
  for (const route of ['cliRead','personalTranscript','document'] as const) {
    const output = WpsGatewayRpc[route].output;
    const checkpoint = {result:{status:'pending'},grant,resume:true};
    expect(output.parse(checkpoint)).toEqual(checkpoint);
    for (const change of [{grant:null},{grant:undefined},{result:{status:'ready',text:'data',truncated:false}},{refresh:'secret'}])
      expect(output.safeParse({...checkpoint,...change}).success).toBe(false);
  }
});

it('keeps WPS web login identity, tokens and redirect targets off the browser protocol', () => {
  const challenge = 'a'.repeat(43);
  const request = { challenge, code: 'temporary' };
  const proof = { companyId: 't', wpsUserId: 'u', expiresIn: 600 };
  expect(WpsWebStart.parse({ appId: 'app', challenge }).challenge).toBe(challenge);
  expect(WpsWebLogin.parse(request)).toEqual(request);
  for (const fields of [{ challenge: '' }, { code: 'x\n' }, { code: 'x'.repeat(2049) }, { ...proof }, { userId: 'u' }, { returnTo: '/' }]) {
    expect(WpsWebLogin.safeParse({ ...request, ...fields }).success).toBe(false);
  }
  expect(WpsGatewayRpc.login.input.safeParse(request).success).toBe(false);
  expect(WpsGatewayRpc.login.output.parse(proof)).toEqual(proof);
  expect(WpsGatewayRpc.login.output.safeParse({ ...proof, access_token: 'extra' }).success).toBe(false);
  expect(WpsGatewayRpc.login.output.safeParse({ ...proof, expiresIn: 0 }).success).toBe(false);
  expect(WpsWebSession.safeParse({ ok: true, ...proof }).success).toBe(false);
});

it('projects only a single line group title through the private gateway', () => {
  const { input, output } = WpsGatewayRpc.groupName;
  expect(input.parse({ chatId: 'team-1' })).toEqual({ chatId: 'team-1' });
  expect(input.safeParse({ chatId: 'team-1', url: '/v7/users' }).success).toBe(false);
  expect(output.parse({ name: '  编辑器 & 联调 🧑‍💻  ' })).toEqual({ name: '编辑器 & 联调 🧑‍💻' });
  for (const name of ['', '   ', '演示\n群', 'a\u202eb', '字'.repeat(61)]) {
    expect(output.safeParse({ name }).success).toBe(false);
  }
  expect(output.safeParse({ name: '讨论组', members: [] }).success).toBe(false);
});

it('limits gateway operations to typed inputs and results', () => {
  expect(WpsGatewayRpc.pull.input.safeParse({ url: 'https://example.org' }).success).toBe(false);
  expect(WpsGatewayRpc.user.output.safeParse({ active: true, email: null }).success).toBe(true);
  expect(WpsGatewayRpc.send.input.safeParse({ target: 'user', text: 'hi', id: '*' }).success).toBe(false);
  expect(WpsGatewayRpc.ack.input.safeParse({ messageId: 'msg' }).success).toBe(false);
});

it('scopes each WPS group to 2–7 distinct accounts without limiting private-only installations', () => {
  const a = { userId: 'a', wpsUserId: 'one' }, b = { userId: 'b', wpsUserId: 'two' };
  const pilot = { projectId: 'test', users: [a, b], groups: ['group-a', 'group-b', 'group-c'] };
  expect(WpsPilot.parse(pilot)).toEqual(pilot);
  const all = Array.from({ length: 8 }, (_, i) => ({ userId: 'u' + i, wpsUserId: 'w' + i }));
  expect(WpsPilot.parse({ ...pilot, users: all, groups: [] }).users).toHaveLength(8);
  expect(WpsPilot.parse({ ...pilot, users: [a], groups: [] }).users).toHaveLength(1);
  expect(WpsPilot.safeParse({ ...pilot, users: [], groups: [] }).success).toBe(false);
  for (const count of [2, 3, 4, 5, 6, 7, 8]) {
    const users = all.slice(0, count);
    expect(WpsPilot.safeParse({ ...pilot, users }).success).toBe(count <= 6);
    expect(WpsPilot.safeParse({ ...pilot, users, groups: ['group-a'],
      groupMembers: { 'group-a': users.map(user => user.userId) } }).success).toBe(count <= 7);
  }
  for (const last of [{ userId: 'u4', wpsUserId: 'w5' }, { userId: 'u5', wpsUserId: 'w3' }]) {
    expect(WpsPilot.safeParse({ ...pilot, users: [...all.slice(0, 5), last] }).success).toBe(false);
  }
  for (const users of [[a], [a, a], [a, b, a], [a, { ...b, userId: 'a' }], [a, { ...b, wpsUserId: 'one' }]]) {
    expect(WpsPilot.safeParse({ ...pilot, users }).success).toBe(false);
  }
  expect(WpsPilot.safeParse({ ...pilot, groups: ['*'] }).success).toBe(false);
  expect(WpsPilot.safeParse({ ...pilot, groups: ['group-a', 'group-a'] }).success).toBe(false);
});

it('requires an explicit bot identity and a distinct subset of pilot groups for history recovery', () => {
  const pilot = WpsPilot.parse({ projectId: 'p', users: [{ userId: 'a', wpsUserId: 'x' }, { userId: 'b', wpsUserId: 'y' }],
    groups: ['owned', 'other'] });
  const sync = wpsGroupSyncConfig(pilot);
  const scope = { botId: 'sp-1', groups: ['owned'] };
  expect(sync.parse(scope)).toEqual(scope);
  for (const groups of [[], ['*'], ['owned', 'owned'], ['unknown']]) {
    expect(sync.safeParse({ ...scope, groups }).success).toBe(false);
  }
  expect(sync.safeParse({ groups: scope.groups }).success).toBe(false);
  expect(sync.safeParse({ ...scope, botId: '*' }).success).toBe(false);
});

it('keeps a smaller group pinned when a pilot grows and rejects ambiguous or unknown members', () => {
  const users = Array.from({ length: 6 }, (_, i) => ({ userId: 'u' + i, wpsUserId: 'w' + i }));
  const pilot = { projectId: 'test', users, groups: ['old', 'new'] };
  const parsed = WpsPilot.parse({ ...pilot, groupMembers: { old: ['u0', 'u1'] } });
  expect(wpsGroupUsers(parsed, 'old')).toEqual(users.slice(0, 2));
  expect(wpsGroupUsers(parsed, 'new')).toEqual(users);
  expect(wpsGroupUsers(parsed, 'unknown')).toEqual([]);
  const larger = { ...pilot, users: [...users, { userId: 'u6', wpsUserId: 'w6' }, { userId: 'u7', wpsUserId: 'w7' }] };
  const groupMembers = { old: ['u0', 'u1'], new: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'] };
  expect(WpsPilot.safeParse({ ...larger, groupMembers }).success).toBe(true);
  expect(WpsPilot.safeParse({ ...larger, groupMembers: { old: groupMembers.old } }).success).toBe(false);
  expect(WpsPilot.safeParse({ ...larger, groupMembers: { ...groupMembers, new: ['u1', ...groupMembers.new] } }).success).toBe(false);
  for (const groupMembers of [{ old: ['u0'] }, { old: ['u1', 'u1'] }, { old: ['u1', 'other'] }, { unknown: ['u0', 'u1'] }]) {
    expect(WpsPilot.safeParse({ ...pilot, groupMembers }).success).toBe(false);
  }
});

it('binds both approval actions to one draft and removes them from terminal updates', () => {
  const approval = { kind: 'approval', cardId: 'ABCDEF01', native: { config: {}, i18n_items: [{ key: 'zh-CN', value: {} }] },
    actions: [{ key: 'confirm:ABCDEF01', label: '确认启动' }, { key: 'cancel:ABCDEF01', label: '取消任务' }] };
  const valid = (card: unknown) => WpsReply.safeParse({ target: 'user', text: '任务审批', card }).success;
  expect(valid(approval)).toBe(true);
  expect(valid({ ...approval, cardId: 'ABCDEF02' })).toBe(false);
  expect(valid({ ...approval, actions: [] })).toBe(false);
  expect(valid({ ...approval, updateMessageId: 'original' })).toBe(false);
  expect(valid({ ...approval, actions: [], updateMessageId: 'original' })).toBe(true);
});

it('keeps caller identity and destination out of external text and replies', () => {
  const body = { chatId: 'g', chatType: 'group', text: '派活 修复排版' };
  const event = { ...body, companyId: 'tenant', senderId: 'user', messageId: 'm', sendTime: 123 };
  expect(WpsRobotMessage.parse(event)).toEqual(event);
  expect(WpsRobotMessage.safeParse({ ...event, projectId: 'other' }).success).toBe(false);
  expect(WpsTurn.safeParse({ ...body, requestId: 'm', projectId: 'p', bindingKey: 'k' }).success).toBe(true);
  expect(WpsReply.safeParse({ target: 'user', text: '提醒', userId: 'other' }).success).toBe(false);
  expect(WpsNotification.safeParse({ projectId: 'p', taskId: 't', userId: 'a', since: new Date().toISOString(), kind: 'gate' }).success).toBe(true);
});

it('recognizes only whole progress queries, including older dispatch-prefixed replies', () => {
  for (const text of ['T-1001 的修复进度怎么样了？','这个问题修复了吗？','请问 T-1001 完成了吗？','t-1001 现在进展如何？',
    '这个任务现在做到哪一步了？','T-1001 处理得怎么样了？','现在进展到哪里了？']) {
    expect(wpsGroupProgress(text),text).toBe(true);
    expect(wpsMentionIntent(text)).toBe('question');
  }
  expect(wpsTaskNumbers('T-1003 和 t-1003，不是 T-1004')).toEqual(['T-1003','T-1004']);
  expect(wpsGroupSupplement('T-1003 补一下验收条件，金额保留两位。')).toBe(true);
  expect(wpsGroupSupplement('另开任务，补一下验收条件。')).toBe(false);
  expect(wpsGroupSupplement('派活 修复结算，补充验收条件。')).toBe(false);
  expect(wpsGroupSupplement('请给 T-1003 补充要求，限定北区。')).toBe(true);
  expect(wpsGroupSupplement('请再补充一条验收条件，空订单为零。')).toBe(true);
  for (const text of ['查看进度', '派活 查看进度', ' /do 查询进展 ', '进度如何？', '现在进展怎么样?', '安排开发：进展'])
    expect(wpsGroupProgress(text), text).toBe(true);
  for (const text of ['派活 查看进度页面加个筛选', '进度条', '开发查看进度功能', '派活 修复订单', '整理纪要', ''])
    expect(wpsGroupProgress(text), text).toBe(false);
});

it('answers only clear questions in a group and treats everything else as a draft request', () => {
  for (const text of ['为什么导出会超时？', '订单表的索引是什么', '这个接口支持分页吗', '请问发布窗口在周几', '缓存多久过期?'])
    expect(wpsMentionIntent(text), text).toBe('question');
  // A request phrased as a question, or anything unclear, still becomes a draft that needs confirmation.
  for (const text of ['能不能帮我加个导出按钮？', '修复订单显示', '发布到 staging 吗？', '导出要支持按日期筛选', '为什么不直接修复这个问题？', '', '  '])
    expect(wpsMentionIntent(text), text).toBe('request');
});

it('allows the workbench to advertise personal meeting confirmation without sending credentials',()=>{
  const query={known:[],sinceMs:123,personalConfirmation:true};
  expect(WpsGatewayRpc.meetings.input.parse(query)).toEqual(query);
  expect(WpsGatewayRpc.meetings.input.safeParse({...query,token:'extra'}).success).toBe(false);
});

it('reports a primary-only connection without suggesting an OAuth challenge or returning data',()=>{
  expect(WpsMeetingEntry.safeParse({personal:'import_only',launch:null}).success).toBe(true);
  for(const method of ['meetingAccess','cliRead','personalTranscript','document'] as const) {
    const schema=WpsGatewayRpc[method].output;
    expect(schema.safeParse({result:{status:'primary_only'}}).success).toBe(true);
    expect(schema.safeParse({result:{status:'primary_only',userCode:'ABCD-1234'}}).success).toBe(false);
  }
});

it('bounds transient meeting counts and rejects content, terminal progress and public meeting buttons', () => {
  const progress = {stage:'reading', found:12, target:5, checked:1, read:1};
  const turn = {id:crypto.randomUUID(), text:'上周的会议', reply:'', state:'running', createdAt:new Date().toISOString()};
  expect(ChatTurn.parse({...turn,meetingProgress:progress}).meetingProgress).toEqual(progress);
  for (const change of [{target:6},{read:2},{checked:5},{meetingId:'secret'}])
    expect(ChatTurn.safeParse({...turn,meetingProgress:{...progress,...change}}).success).toBe(false);
  expect(ChatTurn.safeParse({...turn,state:'completed',meetingProgress:progress}).success).toBe(false);
  const input = WpsGatewayRpc.send.input;
  const pending = {state:'pending',subject:'会议',code:'1234ABCD',endedAt:123,expiresAt:456,indexed:false};
  const send = {id:'wps-a',target:'user',text:'会议',meetingCard:pending};
  expect(input.parse(send)).toEqual(send);
  for (const change of [{target:'chat'},{targetId:'other'},{replyTo:'other'},{meetingCard:{...pending,url:'untrusted'}},
    {meetingCard:{...pending,state:'confirmed',messageId:'id'}}]) expect(input.safeParse({...send,...change}).success).toBe(false);
});
