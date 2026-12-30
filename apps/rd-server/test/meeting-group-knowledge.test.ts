import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { CallerContext, GroupMessage, WpsMeeting } from '@starmeta-ai/contracts/rd';
import { ReadOnlyRounds } from '../src/chat/discussion';
import { MeetingNotes } from '../src/chat/meeting-notes';
import { openChatDatabase, type ChatRun } from '../src/chat/service';
import { wpsAccountKey } from '../src/p1/wps-conversation';
import { WpsMinutes } from '../src/p1/wps-minutes';
import { hire, removeTestDir, tempServer } from './helpers';

it('cites a host-confirmed WPS decision in its project group and keeps it out of other groups and direct chats', async () => {
  const projectId = 'prj_demo', other = 'prj_other';
  const question = '雪松归档方案的验收编号是什么？';
  const decision = '雪松归档方案的验收编号为 LY3742。';
  const transcript = vi.fn(async () => ({ text: '未收录的开场白。' + decision + '\npassword=syntheticOnly', truncated: false }));
  const requests: string[] = [];
  const prompts: ChatRun[] = [];
  const runtime = { async run(input: ChatRun) {
    requests.push(input.text);
    if (input.text.includes('未收录的开场白')) {
      input.emit(JSON.stringify({ discussion: [], decisions: [decision], todos: [], candidates: [], details: [] }));
      return;
    }
    prompts.push(input);
    input.emit(input.system?.includes(decision) ? 'LY3742 [纪要1]' : '没有相关资料。');
  } };
  const server = tempServer({ chatRuntime: runtime });
  const { store } = server.cp;
  const chatDb = openChatDatabase(':memory:');
  const rounds = new ReadOnlyRounds(store, runtime, false, () => undefined);
  try {
    await server.ready;
    const { id: employeeId } = await hire(server.cp, '小林');
    store.insertProject({ id: other, name: '其他项目', displayHttpUrl: 'https://example.test/other', baseBranch: 'main',
      repoPath: server.dir, testCommands: [], protectedPaths: [], conventionsRef: null });
    store.bindEmployeeProject(employeeId, other);
    const caller: CallerContext = { kind: 'user', issuer: 'https://id.example.test', subjectId: 'host', traceId: randomUUID() };
    const account = wpsAccountKey(caller, projectId, 'v1');
    const notes = new MeetingNotes(store, rounds);
    const minutes = new WpsMinutes({ store, chatDb, notes, gateway: { transcript, history: async () => ({ messages: [] }) },
      access: { require: () => ({ projectId, role: 'owner' }) },
      pilot: { projectId, groups: [], users: [{ userId: 'host', wpsUserId: 'wps-host' }, { userId: 'member', wpsUserId: 'wps-member' }] } });
    minutes.knownMeetings();
    chatDb.run('UPDATE wps_minutes_since SET at=at-60000');
    const meeting: WpsMeeting = { meetingId: 'test-meeting', subject: '雪松评审', hostId: 'wps-host',
      endedAt: Math.floor(Date.now() / 1000) - 10, resource: { kind: 'minutes', id: 'test-minutes' } };
    const prompt = minutes.announce({ ...meeting, subject: meeting.subject + ' token=syntheticOnly' }, caller, account)!.text;
    expect(prompt).not.toContain('syntheticOnly');
    expect(prompt).toContain('仅供你本人检索');
    expect(transcript).not.toHaveBeenCalled();
    const code = /「确认 ([A-F0-9]{8})」/u.exec(prompt)![1]!;
    await minutes.decide({ projectId, caller, active: () => true, requestId: randomUUID(), chatType: 'p2p', chatId: 'private' }, account, code, true);
    expect(transcript).toHaveBeenCalledOnce();
    const [note] = notes.list(projectId, caller.subjectId);
    expect(note).toMatchObject({ source: 'wps_meeting', knowledgeIndexed: true });
    expect(requests[0]).toContain('[REDACTED]');
    expect(JSON.stringify([note, requests])).not.toContain('syntheticOnly');

    const headers = { authorization: 'Bearer dev-session' };
    const post = (url: string, payload: object) => server.app.inject({ method: 'POST', url, headers, payload });
    const askGroup = async (id: string) => {
      const group = await post('/api/groups', { requestId: randomUUID(), name: '讨论组', employeeIds: [employeeId], projectId: id });
      expect(group.statusCode, group.body).toBe(201);
      const url = '/api/groups/' + group.json().id + '/messages';
      const sent = await post(url, { requestId: randomUUID(), text: '@小林 ' + question, mentionIds: [employeeId] });
      expect(sent.statusCode, sent.body).toBe(202);
      const latest = async () => (await server.app.inject({ url, headers })).json<{ messages: GroupMessage[] }>().messages.at(-1)!;
      await expect.poll(async () => (await latest()).state).toBe('posted');
      return latest();
    };
    const reply = await askGroup(projectId);
    expect(reply).toMatchObject({ authorId: employeeId, text: '没有相关资料。' });
    expect(reply.meetingSources).toBeUndefined();
    expect(prompts[0]!.system).not.toContain(decision);
    const hidden = await server.app.inject({ url: '/api/meetings?projectId=' + projectId + '&noteId=' + note!.id, headers });
    expect(hidden.statusCode).toBe(404);
    expect(prompts[0]!.system).not.toContain('未收录的开场白');
    expect((await askGroup(other)).meetingSources).toBeUndefined();
    const denied = await server.app.inject({ url: '/api/meetings?projectId=' + other + '&noteId=' + note!.id, headers });
    expect(denied.statusCode).toBe(404);
    const chat = await post('/api/chats', { employeeId });
    expect(chat.statusCode, chat.body).toBe(201);
    const url = '/api/chats/' + chat.json().id;
    await post(url + '/messages', { requestId: randomUUID(), text: question });
    await expect.poll(async () => (await server.app.inject({ url, headers })).json().turns[0].reply).toBe('没有相关资料。');
    expect(prompts).toHaveLength(3);
    for (const input of prompts.slice(1)) expect(JSON.stringify(input)).not.toMatch(/LY3742|雪松评审|纪要1/);
  } finally {
    await rounds.close();
    chatDb.raw.close();
    await server.release();
    removeTestDir(server.dir);
  }
});
