import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import type { MeetingNote, TaskCard } from '@starmeta-ai/contracts/rd';
import { openServer } from '../src/boot';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';
import { issuer, openPair } from './p1-pair';

const headers = { authorization: 'Bearer dev-session' };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function open() {
  const server = tempServer();
  cleanup.push(async () => { if (server.cp.store.database.raw.isOpen) await server.release(); removeTestDir(server.dir); });
  await server.ready;
  acknowledgeCloud(server);
  const post = (url: string, payload: object) => server.app.inject({ method: 'POST', url, headers: { ...headers, 'idempotency-key': randomUUID() }, payload });
  const notes = async () => (await server.app.inject({ url: '/api/meetings?projectId=prj_demo', headers })).json().notes as MeetingNote[];
  const meet = async (text: string) => {
    const response = await post('/api/meetings', { requestId: randomUUID(), projectId: 'prj_demo', title: '导出评审', text });
    expect(response.statusCode, response.body).toBe(201);
    return response.json() as MeetingNote;
  };
  const draft = async (meetingActionId: string, text: string) => {
    const chat = await post('/api/chats', { projectId: 'prj_demo' });
    expect(chat.statusCode, chat.body).toBe(201);
    return post(`/api/chats/${chat.json().id}/task-card`, { requestId: randomUUID(), text, meetingActionId });
  };
  const start = (card: TaskCard) => post(`/api/chats/${card.chatId}/task-card/${card.id}/start`, { expectedVersion: card.version, requestId: randomUUID() });
  return { server, post, notes, meet, draft, start };
}

it('extracts one tracked item per task with only stated owners and dates, and closes items by hand', async () => {
  const { post, notes, meet } = await open();
  const note = await meet('决定先做异步导出。由王磊负责补充导出测试，2026-12-25 前完成。需要更新值班表');
  expect(note.source).toBe('manual');
  expect(note.actions).toMatchObject([
    { text: '由王磊负责补充导出测试，2026-12-25 前完成', kind: 'development', owner: '王磊', due: '2026-12-25', state: 'open', task: null },
    { text: '需要更新值班表', owner: null, due: null, state: 'open' },
  ]);
  const [, item] = note.actions!;
  const path = '/api/meetings/actions/' + item!.id;
  const done = await post(path, { expectedVersion: 1, state: 'done', owner: '林岚', due: '2026-12-30' });
  expect(done.json()).toMatchObject({ state: 'done', owner: '林岚', due: '2026-12-30', version: 2 });
  expect((await post(path, { expectedVersion: 1, state: 'open' })).statusCode).toBe(409);
  expect((await notes())[0]!.actions![1]).toMatchObject({ state: 'done', version: 2 });
  expect((await post('/api/meetings/actions/missing', { expectedVersion: 1, state: 'done' })).statusCode).toBe(404);
});

it('links a started task to its action, follows the task state and allows only one live task', async () => {
  const { server, post, notes, meet, draft, start } = await open();
  const { store } = server.cp;
  await server.cp.createEmployee({ name: '阿程', responsibility: '编码', skills: ['code'], projectIds: ['prj_demo'], requestId: 'hire' }, 'hire');
  const note = await meet('需要新增导出接口的单元测试');
  const action = note.actions![0]!;
  const first = await draft(action.id, action.text), second = await draft(action.id, action.text);
  expect(first.statusCode, first.body).toBe(202);
  const card = first.json() as TaskCard;
  expect(card.meetingAction).toEqual({ id: action.id, noteId: note.id, noteTitle: '导出评审' });
  // 生成任务卡还不算开工。
  expect((await notes())[0]!.actions![0]!.state).toBe('open');
  const started = await start(card);
  expect(started.statusCode, started.body).toBeLessThan(300);
  const taskId = started.json().taskId as string;
  const current = async () => (await notes())[0]!.actions![0]!;
  expect(await current()).toMatchObject({ task: { id: taskId } });
  expect((await start(second.json() as TaskCard)).statusCode).toBe(409);
  expect((await draft(action.id, action.text)).statusCode).toBe(409);
  expect((await post('/api/meetings/actions/' + action.id, { expectedVersion: 1, state: 'done' })).statusCode).toBe(409);
  await server.scheduler.stop();
  const state = (value: string) => store.database.run('UPDATE tasks SET state=? WHERE id=?', value, taskId);
  state('review'); expect((await current()).state).toBe('doing');
  state('done'); expect((await current()).state).toBe('done');
  // 只有方案完成时仍在进行中，等开发任务完成才闭环。
  store.database.run("UPDATE tasks SET source_ref_json=json_set(source_ref_json,'$.stage','design') WHERE id=?", taskId);
  expect((await current()).state).toBe('doing');
  // 任务取消后行动项重新可派。
  state('cancelled'); expect(await current()).toMatchObject({ state: 'open', task: null });
  expect((await draft(action.id, action.text)).statusCode).toBe(202);
});

it('backfills action items for notes saved before this version', async () => {
  const { server, meet } = await open();
  await meet('需要补充发布说明');
  server.cp.store.database.run('DELETE FROM meeting_actions');
  await server.release();
  const next = openServer(server.dir);
  cleanup.push(() => next.release());
  await next.ready;
  const { notes } = (await next.app.inject({ url: '/api/meetings?projectId=prj_demo', headers })).json();
  expect(notes[0].actions).toMatchObject([{ text: '需要补充发布说明', state: 'open' }]);
});

it('lets project members read items but requires dispatch permission to change them', async () => {
  const { dir, server, signIn } = openPair();
  cleanup.push(async () => { await server.release(); removeTestDir(dir); });
  await server.ready;
  const alice = await signIn('alice'), bob = await signIn('bob'), mallory = await signIn('mallory');
  const created = await alice.write('POST', '/projects', { name: '项目', requestId: 'p', codeHostKind: 'fake',
    repoPath: server.cp.store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'p');
  const projectId = created.json().project.id as string;
  const members = '/projects/' + projectId + '/members';
  await alice.write('PUT', members + '/' + bob.userId, { role: 'viewer', expectedVersion: (await alice.read(members)).json().version }, 'viewer');
  const note = (await alice.write('POST', '/meetings', { title: '例会', text: '需要修复缺陷', requestId: 'm', projectId }, 'm')).json() as MeetingNote;
  const path = '/meetings/actions/' + note.actions![0]!.id, patch = { expectedVersion: 1, state: 'done' };
  expect((await bob.read('/meetings?projectId=' + projectId)).json()).toMatchObject({ canEdit: false, notes: [{ actions: [{ state: 'open' }] }] });
  expect((await bob.write('POST', path, patch, 'bob')).statusCode).toBe(403);
  expect((await mallory.write('POST', path, patch, 'mallory')).statusCode).toBe(404);
  expect((await alice.write('POST', path, patch, 'alice')).json()).toMatchObject({ state: 'done' });
});
