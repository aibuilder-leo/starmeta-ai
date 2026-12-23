import { expect, it, vi } from 'vitest';
import type { WpsMeeting, WpsPilot } from '@starmeta-ai/contracts/rd';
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
  const notes = new MeetingNotes(store, new ReadOnlyRounds(store, { run: pair.run }, true, () => undefined));
  const minutes = new WpsMinutes({ chatDb, store, notes, access: options.access, gateway: { history, transcript }, pilot, publicOrigin: 'https://rd.example.test' });
  const conversation = new WpsConversation({ ...options, minutes });
  const saved = () => notes.list(projectId);
  return { ...pair, pilot, conversation, minutes, history, transcript, saved, store, chatDb, now };
}
const group = { chatId: 'team', chatType: 'group' as const };

it('previews a group discussion privately and shares it with the project only after the requester confirms', async () => {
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
  expect(done).toEqual([{ target: 'user', text: expect.stringContaining('需要补充导出测试') },
    { target: 'chat', targetId: 'team', text: expect.stringContaining('决定 1 项，行动项 1 项') }]);
  expect(saved()).toMatchObject([{ source: 'wps_group', actions: [{ state: 'open' }] }]);
  expect(saved()[0]!.text).toMatch(/：决定先做异步导出\n.+：需要补充导出测试$/u);
  expect(chatDb.get('SELECT body,state FROM wps_minutes')).toEqual({ body: null, state: 'confirmed' });
  expect((await conversation.handle(input(code)))[0]!.text).toContain('确认码无效');
  expect(tasks()).toHaveLength(0);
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
  const { conversation, minutes, input, actor, alice, bob, projectId, transcript, saved, now, chatDb } = await fixture();
  const meeting: WpsMeeting = { meetingId: 'meeting-1', subject: '导出评审', hostId: 'wps-bob', endedAt: now - 300, resource: { kind: 'recordings', id: 'r1' } };
  const caller = actor(bob.userId), account = wpsAccountKey(caller, projectId, 'v1');
  // 启用后先查到空列表，之后结束的会议才提醒，即使发现时已经过了一会儿。
  expect(minutes.knownMeetings()).toEqual([]);
  chatDb.run('UPDATE wps_minutes_since SET at=at-600000');
  expect(minutes.announce({ ...meeting, meetingId: 'old', endedAt: now - 3600 }, caller, account)).toBeUndefined();
  const text = minutes.announce(meeting, caller, account)!;
  expect(text).toContain('还没有读取会议内容');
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
  expect(transcript).toHaveBeenLastCalledWith({ meetingId: 'meeting-1', resource: meeting.resource });
  expect(saved()).toMatchObject([{ title: '导出评审', source: 'wps_meeting' }]);
  expect(minutes.knownMeetings()).toEqual(['meeting-1']);
});
