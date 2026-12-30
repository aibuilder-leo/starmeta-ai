import { expect, it, vi } from 'vitest';
import type { WpsMeeting, WpsMeetingGrant, WpsPilot } from '@starmeta-ai/contracts/rd';
import { searchMeetingKnowledge } from '../src/knowledge/meetings';
import { ReadOnlyRounds } from '../src/chat/discussion';
import { MeetingNotes } from '../src/chat/meeting-notes';
import { WpsConversation, wpsAccountKey } from '../src/p1/wps-conversation';
import { WpsMinutes } from '../src/p1/wps-minutes';
import type { WpsTransport } from '../src/wps-gateway-client';
import { confirmationCode, openWpsPair } from './wps-fixture';

async function fixture() {
  const pair = await openWpsPair();
  const { alice, bob, projectId, options } = pair, { store, chatDb } = options;
  const pilot: WpsPilot = { projectId, groups: ['team'], users: [{ userId: alice.userId, wpsUserId: 'wps-alice' }, { userId: bob.userId, wpsUserId: 'wps-bob' }] };
  const now = Math.floor(Date.now() / 1000);
  const history = vi.fn<WpsTransport['history']>(async () => ({ messages: [
    { senderId: 'wps-alice', at: now - 60, text: '决定先做异步导出' }, { senderId: 'wps-bob', at: now - 30, text: '需要补充导出测试' }] }));
  const transcript = vi.fn<WpsTransport['transcript']>(async () => ({ text: '林岚：需要修复导出超时', truncated: false }));
  const hostTranscript = vi.fn<NonNullable<WpsTransport['hostTranscript']>>(async () => ({
    status: 'ready', text: '林岚：需要修复导出超时', truncated: false,
  }));
  const notes = new MeetingNotes(store, new ReadOnlyRounds(store, { run: pair.run }, true, () => undefined));
  const minutes = new WpsMinutes({ chatDb, store, notes, access: options.access, gateway: { history, transcript, hostTranscript }, pilot, publicOrigin: 'https://rd.example.test' });
  const conversation = new WpsConversation({ ...options, minutes });
  const saved = () => notes.list(projectId, bob.userId);
  return { ...pair, pilot, conversation, minutes, history, transcript, hostTranscript, saved, store, chatDb, now };
}
const group = { chatId: 'team', chatType: 'group' as const };

async function hostOffer() {
  const pair = await fixture();
  const { minutes, projectId, input, chatDb, now } = pair;
  const request = input(''), account = wpsAccountKey(request.caller, projectId, 'v1');
  const meeting = { meetingId: 'host-only', subject: '导出评审', hostId: 'wps-bob', endedAt: now - 5, resource: null };
  minutes.knownMeetings();
  chatDb.run('UPDATE wps_minutes_since SET at=at-60000');
  const text = minutes.announce(meeting, request.caller, account)!.text;
  const confirmation = /确认码为 ([A-F0-9]{8})/u.exec(text)![1]!;
  const form: WpsMeetingGrant = { projectId, confirmation, code: 'one-time-wps-code', kind: 'minutes' };
  return { ...pair, request, account, meeting, text, form };
}

it('previews a group discussion privately and saves it for the requester only after confirmation', async () => {
  const { conversation, input, actor, alice, history, saved, chatDb, now, tasks } = await fixture();
  const ask = input('整理纪要 最近 4 小时', group);
  const replies = await conversation.handle(ask);
  expect(history).toHaveBeenCalledWith({ chatId: 'team', since: expect.any(Number), until: expect.any(Number) });
  const { since, until } = history.mock.calls[0]![0];
  expect(until - since).toBe(4 * 3600);
  expect(until).toBeGreaterThanOrEqual(now);
  expect(replies[0]).toMatchObject({ target: 'user', text: expect.stringContaining('需要补充导出测试') });
  // 群里只提示查看私聊，不复述内容。
  expect(replies[1]).toEqual({ target: 'chat', text: '请在与星伴的私聊中查看处理结果。' });
  expect(saved()).toHaveLength(0);
  expect(await conversation.handle(ask)).toEqual(replies);
  expect(history).toHaveBeenCalledOnce();
  const code = '确认 ' + confirmationCode(replies);
  expect((await conversation.handle({ ...input(code), caller: actor(alice.userId) }))[0]!.text).toContain('确认码无效');
  expect((await conversation.handle(input(code, group)))[0]!.text).toContain('私聊');
  expect((await conversation.handle(input(code, { bindingKey: 'v2' })))[0]!.text).toContain('确认码无效');
  expect(saved()).toHaveLength(0);
  const done = await conversation.handle(input(code));
  expect(done).toEqual([{ target: 'user', text: expect.stringContaining('需要补充导出测试') }]);
  expect(done[0]!.text).toMatch(/决定先做异步导出[\s\S]*需要补充导出测试/u);
  expect(saved()).toMatchObject([{ source: 'wps_group', actions: [{ state: 'open' }] }]);
  expect(saved()[0]!.text).toMatch(/：决定先做异步导出\n.+：需要补充导出测试$/u);
  expect(chatDb.get('SELECT body,state FROM wps_minutes')).toEqual({ body: null, state: 'confirmed' });
  expect((await conversation.handle(input(code)))[0]!.text).toContain('确认码无效');
  expect(tasks()).toHaveLength(0);
});

it('summarizes a long meeting privately without shortening or losing saved action items', async () => {
  const { conversation, input, history, saved, now } = await fixture();
  const long = '需要核对' + '甲'.repeat(125) + '，禁止提交。';
  history.mockResolvedValueOnce({ messages: ['决定保留老入口', '决定增加试用入口', '决定周五演示',
    long, '待办二', '待办三', '待办四'].map((text, i) => ({ text, senderId: 'wps-alice', at: now - 15 + i })) });
  const preview = await conversation.handle(input('整理纪要', group));
  const replies = await conversation.handle(input('确认 ' + confirmationCode(preview)));
  expect(replies).toHaveLength(1);
  expect(replies[0]?.target).toBe('user');
  const text = replies[0]!.text;
  expect(text).toMatch(/3 件事[\s\S]+保留老入口[\s\S]+4 项待办[\s\S]+禁止提交[\s\S]+其余内容[\s\S]+noteId=/);
  expect(text).not.toMatch(/周五演示|待办四/);
  expect(saved()[0]?.actions).toHaveLength(4);
  expect(saved()[0]?.summary.decisions).toHaveLength(3);
});

it('isolates group previews within a larger pilot and expires the draft on a roster change', async () => {
  const { conversation, input, history, saved, pilot, alice, bob, now } = await fixture();
  pilot.users.push({ userId: 'third', wpsUserId: 'wps-third' });
  pilot.groupMembers = { team: [alice.userId, bob.userId] };
  history.mockResolvedValueOnce({ messages: [
    { senderId: 'wps-bob', at: now, text: '本群测试' }, { senderId: 'wps-third', at: now, text: '其他群内容' },
  ] });
  const replies = await conversation.handle(input('整理纪要', group));
  expect(replies[0]!.text).toContain('本群测试');
  expect(replies[0]!.text).not.toContain('其他群内容');
  const confirmation = input('确认 ' + confirmationCode(replies));
  await expect(conversation.handle({ ...confirmation, active: chatId => chatId !== group.chatId }))
    .rejects.toMatchObject({ code: 'forbidden' });
  expect(saved()).toHaveLength(0);
  pilot.groupMembers.team = [bob.userId, 'third'];
  const result = await conversation.handle(input('确认 ' + confirmationCode(replies)));
  expect(result[0]!.text).toContain('确认码无效');
  expect(saved()).toHaveLength(0);
});

it('drops cancelled or expired drafts, and saves nothing when history is unavailable or access was revoked', async () => {
  const { conversation, input, history, saved, chatDb, setRole } = await fixture();
  const cancelled = confirmationCode(await conversation.handle(input('整理纪要', group)));
  expect((await conversation.handle(input('取消 ' + cancelled)))[0]!.text).toContain('已取消');
  const late = confirmationCode(await conversation.handle(input('整理纪要', group)));
  chatDb.run("UPDATE wps_minutes SET expires_at=? WHERE state='proposed'", Date.now() - 1000);
  expect((await conversation.handle(input('确认 ' + late)))[0]!.text).toContain('确认码无效');
  expect(chatDb.get('SELECT 1 FROM wps_minutes WHERE body IS NOT NULL')).toBeUndefined();
  history.mockRejectedValueOnce(new Error('wps_gateway_unavailable'));
  expect((await conversation.handle(input('整理纪要', group)))[0]!.text).toContain('暂时读不到群消息');
  history.mockResolvedValueOnce({ messages: [] });
  expect((await conversation.handle(input('整理纪要', group)))[0]!.text).toContain('没有可以整理的文字消息');
  const revoked = confirmationCode(await conversation.handle(input('整理纪要', group)));
  await setRole('viewer');
  await expect(conversation.handle(input('确认 ' + revoked))).rejects.toThrow();
  expect(saved()).toHaveLength(0);
});

it('reads a meeting transcript only after its host confirms, retries a late transcript and never announces twice', async () => {
  const { conversation, minutes, input, actor, alice, bob, projectId, transcript, saved, now, chatDb, store } = await fixture();
  const meeting: WpsMeeting = { meetingId: 'meeting-1', subject: '导出评审', hostId: 'wps-bob', endedAt: now - 300, resource: { kind: 'recordings', id: 'r1' } };
  const caller = actor(bob.userId), account = wpsAccountKey(caller, projectId, 'v1');
  // 启用后先查到空列表，之后结束的会议才提醒，即使发现时已经过了一会儿。
  expect(minutes.knownMeetings()).toEqual([]);
  chatDb.run('UPDATE wps_minutes_since SET at=at-600000');
  expect(minutes.announce({ ...meeting, meetingId: 'old', endedAt: now - 3600 }, caller, account)).toBeUndefined();
  const text = minutes.announce(meeting, caller, account)!.text;
  expect(text).toContain('还没有读取会议内容');
  expect(text).toContain('仅供你本人检索');
  const recovery = await conversation.handle(input('待确认会议'));
  expect(recovery).toEqual([{ target: 'user', text: text + '\nhttps://rd.example.test/#/v3/meetings/' + projectId + '?shell=3' }]);
  expect((await conversation.handle({ ...input('待确认会议'), caller: actor(alice.userId) }))[0]!.text).toBe('目前没有待确认的会议。');
  expect(searchMeetingKnowledge(store.database, projectId, '导出', bob.userId)).toEqual([]);
  expect(minutes.announce(meeting, caller, account)).toBeUndefined();
  expect(minutes.knownMeetings()).toEqual(['meeting-1']);
  expect(transcript).not.toHaveBeenCalled();
  const code = '确认 ' + confirmationCode([{ target: 'user', text }]);
  expect((await conversation.handle({ ...input(code), caller: actor(alice.userId) }))[0]!.text).toContain('确认码无效');
  transcript.mockResolvedValueOnce({ text: null, truncated: false });
  expect((await conversation.handle(input(code)))[0]!.text).toContain('还在生成');
  transcript.mockRejectedValueOnce(new Error('denied'));
  expect((await conversation.handle(input(code)))[0]!.text).toContain('核对会议内容读取权限');
  expect(saved()).toHaveLength(0);
  const done = await conversation.handle(input(code));
  expect(done).toEqual([{ target: 'user', text: expect.stringContaining('需要修复导出超时') }]);
  expect(transcript).toHaveBeenLastCalledWith({ meetingId: 'meeting-1', hostId: meeting.hostId, resource: meeting.resource });
  expect(saved()).toMatchObject([{ title: '导出评审', source: 'wps_meeting', knowledgeIndexed: true }]);
  expect(done[0]?.text).toContain('已收录到个人纪要');
  expect((await conversation.handle(input('待确认会议')))[0]!.text).toBe('目前没有待确认的会议。');
  const [hit] = searchMeetingKnowledge(store.database, projectId, '导出超时怎么解决？', bob.userId);
  expect(hit).toMatchObject({ documentId: saved()[0]!.id, title: '导出评审', text: '林岚：需要修复导出超时' });
  expect(searchMeetingKnowledge(store.database, 'another', '导出', bob.userId)).toEqual([]);
  expect(searchMeetingKnowledge(store.database, projectId, '无关事项', bob.userId)).toEqual([]);
  const answer = await conversation.handle(input('导出超时怎么解决？', group));
  expect(answer[0]).toMatchObject({ target: 'user', text: expect.stringContaining('[纪要1] 导出评审') });
  expect(answer[0]!.text).toContain('noteId=' + hit!.documentId);
  expect(answer[1]).toEqual({ target: 'chat', text: '已在私聊中回复你的问题。' });
  expect((await conversation.handle(input('导出超时怎么解决？')))[0]!.text).not.toContain('[纪要1]');
  await conversation.handle(input(code));
  expect(saved()).toHaveLength(1);
  expect(transcript).toHaveBeenCalledTimes(3);
  expect(minutes.knownMeetings()).toEqual(['meeting-1']);
});

it('requires a private host grant for a restricted offer and indexes and cites the selected transcript only once', async () => {
  const { minutes, projectId, input, conversation, store, saved, chatDb, hostTranscript, transcript, request, account, meeting, text, form } = await hostOffer();
  expect(text).toContain('还没有读取会议内容');
  expect(text).toContain('仅供你本人检索');
  expect(text).not.toContain('已有会后资料');
  expect(await conversation.handle(input('待确认会议'))).toEqual([{ target: 'user', text: text + '\nhttps://rd.example.test/#/v3/meetings/' + projectId + '?shell=3' }]);
  expect((await conversation.handle(input('确认 ' + form.confirmation)))[0]!.text).toContain('个人授权');
  expect(minutes.pendingGrants(account, request.caller)).toBe(1);
  expect(minutes.announce(meeting, request.caller, account)).toBeUndefined();
  expect(transcript).not.toHaveBeenCalled();
  expect(hostTranscript).not.toHaveBeenCalled();
  expect(saved()).toEqual([]);
  const first = minutes.grant(request, account, form);
  expect(await minutes.grant(request, account, { ...form, code: 'concurrent' })).toMatchObject({
    saved: false, message: expect.stringContaining('正在处理'),
  });
  const done = await first;
  expect(done).toEqual({ saved: true, message: expect.stringContaining('已收录到个人纪要') });
  expect(done.message).not.toContain(form.code);
  expect(await minutes.grant(request, account, { ...form, code: 'after-save' })).toMatchObject({ saved: false });
  expect(hostTranscript).toHaveBeenCalledOnce();
  expect(hostTranscript).toHaveBeenCalledWith({ meetingId: meeting.meetingId, endedAt: meeting.endedAt, hostId: meeting.hostId, kind: 'minutes', code: form.code });
  expect(minutes.pendingGrants(account, request.caller)).toBe(0);
  expect(chatDb.get('SELECT state,body,preview FROM wps_minutes')).toEqual({ state: 'confirmed', body: null, preview: '' });
  expect(saved()).toMatchObject([{ title: meeting.subject, source: 'wps_meeting', knowledgeIndexed: true }]);
  const noteId = saved()[0]!.id;
  expect(searchMeetingKnowledge(store.database, projectId, '导出超时', request.caller.subjectId)).toMatchObject([{ documentId: noteId }]);
  const [answer] = await conversation.handle(input('导出超时怎么解决？', group));
  expect(answer!.text).toContain('[纪要1] 导出评审');
  expect(answer!.text).toContain('noteId=' + noteId);
});

it('retries host access failures with the same confirmation, fresh WPS codes and a different source', async () => {
  const { minutes, saved, chatDb, hostTranscript, request, account, form } = await hostOffer();
  for (const [status, hint] of [['identity', '主持人本人'], ['forbidden', '访问权限'], ['pending', '还在生成'],
    ['empty', '普通纪要还是云录制'], ['unavailable', '暂时无法读取']] as const) {
    hostTranscript.mockResolvedValueOnce({ status });
    const code = 'one-time-' + status;
    const result = await minutes.grant(request, account, { ...form, code });
    expect(result).toEqual({ saved: false, message: expect.stringContaining(hint) });
    expect(result.message).not.toContain(code);
    expect(JSON.stringify(chatDb.get('SELECT * FROM wps_minutes'))).not.toContain(code);
    expect(minutes.pendingGrants(account, request.caller)).toBe(1);
    expect(saved()).toEqual([]);
  }
  expect(await minutes.grant(request, account, { ...form, kind: 'recordings' })).toMatchObject({ saved: true });
  expect(hostTranscript).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'recordings', code: form.code }));
  expect(saved()).toHaveLength(1);
});

it('honors a private cancellation during a host read and never reopens the same meeting', async () => {
  const { minutes, conversation, input, saved, chatDb, hostTranscript, request, account, meeting, form } = await hostOffer();
  const cancel = input('取消 ' + form.confirmation);
  hostTranscript.mockImplementationOnce(async () => {
    await conversation.handle(cancel);
    return { status: 'ready', text: '林岚：需要修复导出超时', truncated: false };
  });
  expect(await minutes.grant(request, account, form)).toMatchObject({ saved: false });
  expect(chatDb.get('SELECT state,body,preview FROM wps_minutes')).toEqual({ state: 'cancelled', body: null, preview: '' });
  expect(minutes.pendingGrants(account, request.caller)).toBe(0);
  expect(minutes.announce(meeting, request.caller, account)).toBeUndefined();
  expect(await minutes.grant(request, account, { ...form, code: 'after-cancel' })).toMatchObject({ saved: false });
  expect(hostTranscript).toHaveBeenCalledOnce();
  expect(saved()).toEqual([]);
});

it('checks host, account binding, project, private channel and current dispatch rights before saving a grant', async () => {
  const { minutes, input, alice, actor, saved, hostTranscript, setRole, projectId, request, account, form } = await hostOffer();
  const other = actor(alice.userId), otherAccount = wpsAccountKey(other, projectId, 'v1');
  expect(minutes.pendingGrants(otherAccount, other)).toBe(0);
  expect(await minutes.grant({ ...request, caller: other }, otherAccount, form)).toMatchObject({ saved: false });
  expect(await minutes.grant(request, wpsAccountKey(request.caller, projectId, 'v2'), form)).toMatchObject({ saved: false });
  expect(await minutes.grant(request, account, { ...form, projectId: 'another' })).toMatchObject({ saved: false });
  expect(await minutes.grant(input('', group), account, form)).toMatchObject({ saved: false });
  await expect(minutes.grant({ ...request, active: () => false }, account, form)).rejects.toMatchObject({ code: 'forbidden' });
  expect(hostTranscript).not.toHaveBeenCalled();
  hostTranscript.mockImplementationOnce(async () => {
    await setRole('viewer');
    return { status: 'ready', text: '林岚：需要修复导出超时', truncated: false };
  });
  await expect(minutes.grant(request, account, form)).rejects.toMatchObject({ code: 'forbidden' });
  expect(() => minutes.pendingGrants(account, request.caller)).toThrow();
  expect(saved()).toEqual([]);
});

it('does not add indexing to a host grant when it was disabled at notification time', async () => {
  vi.stubEnv('STARMATE_MEETING_KNOWLEDGE', '0');
  try {
    const { minutes, request, account, form, text, store, saved, projectId } = await hostOffer();
    expect(text).not.toContain('仅供你本人检索');
    vi.stubEnv('STARMATE_MEETING_KNOWLEDGE', '1');
    expect(await minutes.grant(request, account, form)).toMatchObject({ saved: true });
    expect(saved()).toHaveLength(1);
    expect(saved()[0]!.knowledgeIndexed).toBeUndefined();
    expect(searchMeetingKnowledge(store.database, projectId, '导出超时', request.caller.subjectId)).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
});

it('rolls back a failed index with the note and retries the same offer without duplicate actions', async () => {
  const { minutes, actor, bob, projectId, now, chatDb, store, input, conversation, saved } = await fixture();
  const caller = actor(bob.userId);
  minutes.knownMeetings();
  chatDb.run('UPDATE wps_minutes_since SET at=at-60000');
  const meeting: WpsMeeting = { meetingId: 'retry', subject: '超时评审', hostId: 'wps-bob', endedAt: now - 5, resource: { kind: 'minutes', id: 'm' } };
  const text = minutes.announce(meeting, caller, wpsAccountKey(caller, projectId, 'v1'))!.text;
  const command = '确认 ' + confirmationCode([{ target: 'user', text }]);
  const db = store.database;
  db.exec("CREATE TEMP TRIGGER reject_terms BEFORE INSERT ON meeting_knowledge_terms BEGIN SELECT RAISE(ABORT, 'disk'); END;");
  expect((await conversation.handle(input(command)))[0]!.text).toContain('同一个确认码重试');
  minutes.recordCard(wpsAccountKey(caller, projectId, 'v1'), command.slice(-8), 'retry-card');
  const retry = (await conversation.handle(input(command)))[0]!.text;
  expect(retry).toContain('原卡的「确认整理」');
  expect(retry).not.toContain('确认码');
  expect(minutes.cardUpdates()).toEqual([]);
  expect(saved()).toEqual([]);
  expect(db.get('SELECT 1 FROM meeting_knowledge')).toBeUndefined();
  db.exec('DROP TRIGGER reject_terms');
  expect((await conversation.handle(input(command)))[0]!.text).toContain('已收录');
  expect(minutes.cardUpdates()).toMatchObject([{message_id:'retry-card',state:'confirmed'}]);
  expect(saved()).toMatchObject([{ knowledgeIndexed: true, actions: [{ text: '林岚：需要修复导出超时' }] }]);
});

it('defaults configured WPS deployments to meetings on and rejects an invalid pilot scope', async () => {
  const { meetingConfig } = await import('../src/wps-meeting-config');
  const pilot = { projectId: 'p', users: [{ userId: 'one', wpsUserId: 'wps-one' }], groups: [] };
  expect(meetingConfig({}, pilot).meetings).toBe(true);
  expect(meetingConfig({ STARMATE_WPS_MEETINGS: '0' }, pilot).meetings).toBe(false);
  expect(() => meetingConfig({ STARMATE_WPS_MEETINGS: 'false' }, pilot)).toThrow();
  expect(() => meetingConfig({ STARMATE_WPS_MEETING_HOSTS: 'someone-else' }, pilot)).toThrow();
});

it('refreshes app permissions without user uploads, limits selection to the bound host and consumes an offer once', async () => {
  const { minutes, account, request, meeting, transcript, saved, form } = await hostOffer();
  const resource = { kind:'minutes' as const,id:'native' };
  const meetings = vi.fn(async () => ({meetings:[{ ...meeting, resource },{...meeting,hostId:'other',resource}]}));
  const select = (ticket?:string) => minutes.hosted(request, account, meeting.hostId, {meetings, transcript}, ticket);
  const {WpsHostedResult}=await import('@starmeta-ai/contracts/rd');
  const list = WpsHostedResult.parse(await select());
  expect(list.meetings).toHaveLength(1);
  expect(meetings).toHaveBeenCalledWith(expect.objectContaining({hostId:'wps-bob'}));
  expect((await select('0'.repeat(64))).noteId).toBeUndefined();
  expect(transcript).not.toHaveBeenCalled();
  const key = list.meetings[0]!.ticket;
  const first = await select(key);
  expect(first.noteId).toBeTruthy();
  expect((await select(key)).noteId).toEqual(first.noteId);
  expect(transcript).toHaveBeenCalledOnce();
  expect(saved()).toMatchObject([{source:'wps_meeting'}]);
  expect((await minutes.grant(request,account,form)).saved).toBe(false);
});

it('pages a year through bounded windows, binds cursors and supports a specific historical month',async()=>{
  const {minutes,account,request,meeting,transcript}=await hostOffer();
  const meetings=vi.fn().mockResolvedValueOnce({meetings:[],nextPage:'provider-page'}).mockResolvedValue({meetings:[]});
  const page=(cursor?:string,key=account)=>minutes.hosted(request,key,meeting.hostId,{meetings,transcript},undefined,
    {range:'year',...(cursor?{cursor}:{})});
  const first=await page();
  expect(first.next).toBeTruthy();
  expect(JSON.stringify(first)).not.toContain('provider-page');
  expect((await page(first.next,'other')).message).toBeTruthy();
  const second=await page(first.next);
  await page(second.next);
  const ranges=meetings.mock.calls.map(c=>c[0].window);
  expect(ranges[1].page).toBe('provider-page');
  expect(ranges[2].to).toBe(ranges[0].from-1);
  expect(ranges.every(w=>w.to-w.from<=60*86400)).toBe(true);
  const older=await minutes.hosted(request,account,meeting.hostId,{meetings,transcript},undefined,{range:'calendar',month:'2025-02'});
  expect(older.period).toBe('2025-02-01 至 2025-02-28');
  expect(transcript).not.toHaveBeenCalled();
});

it('only updates the delivered personal meeting card on terminal state, not on wrong-user or duplicate decisions', async()=>{
  const {minutes,account,form,conversation,input,actor,alice,saved,chatDb}=await hostOffer();
  minutes.recordCard(account,form.confirmation,'original');
  const cmd='取消 '+form.confirmation;
  await conversation.handle({...input(cmd),caller:actor(alice.userId)});
  expect(minutes.cardUpdates()).toEqual([]);
  await conversation.handle(input(cmd));
  await conversation.handle(input('确认 '+form.confirmation));
  const [update]=minutes.cardUpdates();
  expect(update).toMatchObject({account_key:account,message_id:'original',state:'cancelled'});
  expect(saved()).toHaveLength(0);
  minutes.cardUpdated(update!.id,'different');
  expect(minutes.cardUpdates()).toEqual([update]);
  minutes.cardUpdated(update!.id,'original');
  expect(minutes.cardUpdates()).toEqual([]);
  expect(chatDb.get('SELECT state FROM wps_minutes')).toEqual({state:'cancelled'});
});

it('expires meeting buttons after the offer deadline and retains the pending update for retry',async()=>{
  const {minutes,account,form,chatDb}=await hostOffer();
  minutes.recordCard(account,form.confirmation,'expired');
  chatDb.run('UPDATE wps_minutes SET expires_at=?',Date.now()-1);
  minutes.expire();
  expect(minutes.cardUpdates()).toMatchObject([{message_id:'expired',state:'expired'}]);
});
