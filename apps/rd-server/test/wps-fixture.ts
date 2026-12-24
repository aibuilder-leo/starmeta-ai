import { randomUUID } from 'node:crypto';
import { afterEach, expect, vi } from 'vitest';
import type { CallerContext, WpsReply, WpsTurn } from '@starmeta-ai/contracts/rd';
import { ChatService, openChatDatabase, type ChatRuntime } from '../src/chat/service';
import { TaskCards } from '../src/chat/task-cards';
import { SqliteProjectAccess } from '../src/p1/project-access';
import { createWritableStartRequests } from '../src/p1/start-execution';
import { WpsConversation } from '../src/p1/wps-conversation';
import { removeTestDir } from './helpers';
import { issuer, openPair } from './p1-pair';

export const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

export async function openWpsPair(skills: ('code' | 'observe')[] = ['code']) {
  const { dir, server, signIn } = openPair();
  cleanup.push(async () => {
    if (server.cp.store.database.raw.isOpen) await server.release();
    removeTestDir(dir);
  });
  await server.ready;
  const alice = await signIn('alice'), bob = await signIn('bob');
  const { cp } = server, { store } = cp;
  const registration = await alice.write('POST', '/projects', { name: '试点项目', requestId: 'pilot', codeHostKind: 'fake',
    repoPath: store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'pilot');
  expect(registration.statusCode, registration.body).toBe(201);
  const projectId = registration.json().project.id as string;
  const path = '/projects/' + projectId;
  const setRole = async (role: 'member' | 'viewer') => {
    const { version } = (await alice.read(path + '/members')).json();
    expect((await alice.write('PUT', path + '/members/' + bob.userId, { role, expectedVersion: version }, role + '-' + version)).statusCode).toBe(200);
  };
  await setRole('member');
  const hired = await alice.write('POST', '/employees', { requestId: 'dev', name: '开发同事', responsibility: '开发',
    skills, templateId: 'fullstack-engineer', projectIds: [projectId] }, 'hire');
  expect(hired.statusCode, hired.body).toBe(201);
  const chatDb = openChatDatabase(':memory:');
  const run = vi.fn<ChatRuntime['run']>(async ({ text, emit }) => emit('回复 ' + text));
  const chat = new ChatService(chatDb, { run }, () => false);
  const cards = new TaskCards(chatDb, chat, { run }, store, true);
  cleanup.push(async () => { await cards.close(); await chat.close(); chatDb.raw.close(); });
  const access = new SqliteProjectAccess(store.database);
  const start = createWritableStartRequests(store.database, access, cp);
  const options = { chatDb, chat, cards, store, access, start, publicOrigin: 'https://rd.example.test/' };
  const conversation = new WpsConversation(options);
  const actor = (userId: string): CallerContext => ({ issuer, kind: 'user', subjectId: userId, traceId: randomUUID() });
  const input = (text: string, overrides: Partial<WpsTurn> = {}) => ({
    projectId, text, chatType: 'p2p' as const, chatId: 'direct', bindingKey: 'v1', requestId: randomUUID(),
    caller: actor(bob.userId), active: () => true, ...overrides,
  });
  const tasks = () => store.database.all<{ id: string }>('SELECT id FROM tasks WHERE project_id=?', projectId);
  const configure = async () => {
    const version = () => store.mustProject(projectId).version;
    expect((await alice.write('POST', path + '/config', { expectedVersion: version(),
      commands: [{ id: 'test', kind: 'test', command: 'node test/check.mjs', cwd: '.', required: true, resultFormat: 'starmate' }] }, 'test')).statusCode).toBe(200);
    expect((await alice.write('POST', path + '/cloud', { expectedVersion: version(), allowed: true, acknowledgeUpload: true }, 'cloud')).statusCode).toBe(200);
  };
  return { alice, bob, actor, input, setRole, tasks, options, conversation, run, path, cp, projectId, configure, server };
}

export const confirmationCode = (replies: WpsReply[]) => {
  const match = /「确认 ([A-F0-9]{8})」/u.exec(replies.find(reply => reply.target === 'user')!.text);
  expect(match).not.toBeNull();
  return match![1]!;
};
