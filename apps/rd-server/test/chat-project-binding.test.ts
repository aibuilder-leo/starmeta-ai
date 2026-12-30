import { replyStyle } from '../src/plain-language';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ChatService, FakeChatRuntime, openChatDatabase } from '../src/chat/service';
import { buildHttp } from '../src/http';
import { removeTestDir, tempServer } from './helpers';
import { openPair } from './p1-pair';

it('lets the creator chat before any project assignment while keeping the employee and transcript private', async () => {
  const { server, dir, signIn } = openPair();
  try {
    await server.ready;
    const creator = await signIn('bob'), other = await signIn('mallory');
    const hire = await creator.write('POST', '/employees', { requestId: 'new', name: '小林', skills: ['code'] }, 'new');
    expect(hire.statusCode, hire.body).toBe(201);
    const employeeId = hire.json().employee.id;
    expect((await other.write('POST', '/chats', { employeeId }, 'hidden')).statusCode).toBe(404);
    const chat = await creator.write('POST', '/chats', { employeeId }, 'my-chat');
    expect(chat.statusCode, chat.body).toBe(201);
    expect(chat.json()).toMatchObject({ employeeId, projectId: null });
    const path = '/chats/' + chat.json().id;
    const message = { requestId: randomUUID(), text: '讨论方案' };
    expect((await creator.write('POST', path + '/messages', message, 'send')).statusCode).toBe(202);
    await expect.poll(async () => (await creator.read(path)).json().turns[0].state).toBe('completed');
    expect((await other.read(path)).statusCode).toBe(404);
    expect((await other.read('/chats')).json().chats).toEqual([]);
    expect((await creator.write('POST', path + '/task-card', { requestId: 'task', text: '修复文案' }, 'task')).statusCode).toBe(403);
    expect(server.cp.store.database.all('SELECT id FROM tasks')).toEqual([]);
  } finally { await server.release(); removeTestDir(dir); }
});

it('does not inject project experience into private chat and stops an in-flight reply when disabled', async () => {
  const calls: string[] = [];
  const opened = tempServer({ chatRuntime: { async run(input) {
    calls.push(input.system ?? '');
    await new Promise<void>(done => input.signal.addEventListener('abort', () => done(), { once: true }));
    input.emit('撤权后的回复');
  } } });
  try {
    await opened.ready;
    const { cp, app } = opened;
    const employee = (await cp.createEmployee({ name: '小江', requestId: 'staff', skills: ['code'],
      responsibility: '讨论实现', projectIds: ['prj_demo'] }, 'staff')).body.employee;
    cp.store.knowledge.createMemory({ scope: 'employee', scopeRef: employee.id, state: 'active', text: '来源不明的旧项目经验', sourceKind: 'manual' });
    const headers = { authorization: 'Bearer dev-session' };
    const post = (url: string, payload: object) => app.inject({ url, headers, method: 'POST', payload });
    const mixed = await post('/api/chats', { employeeId: employee.id, projectId: 'prj_demo' });
    expect(mixed.statusCode).toBe(400);
    expect(mixed.json()).toMatchObject({ error: { code: 'validation' } });
    const created = await post('/api/chats', { employeeId: employee.id });
    expect(created.statusCode, created.body).toBe(201);
    const path = '/api/chats/' + created.json().id;
    const send = () => post(path + '/messages', { requestId: randomUUID(), text: '讨论方案' });
    expect((await send()).statusCode).toBe(202);
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toContain('讨论实现');
    expect(calls[0]).not.toContain('旧项目经验');
    cp.store.patchEmployee(employee.id, employee.version, { state: 'disabled' });
    await expect.poll(async () => (await app.inject({ url: path, headers })).json().turns[0], { timeout: 5000 })
      .toMatchObject({ state: 'cancelled', reply: '' });
    expect((await send()).json()).toMatchObject({ error: { code: 'forbidden' } });
    expect((await app.inject({ url: path + '/stream', headers })).json()).toMatchObject({ error: { code: 'forbidden' } });
    expect((await app.inject({ method: 'DELETE', url: path, headers })).statusCode).toBe(204);
  } finally { await opened.release(); removeTestDir(opened.dir); }
});

it('binds a chat to a project the caller can use and rejects unknown projects', async () => {
  const opened = tempServer({ authToken: 'token' });
  const chatDb = openChatDatabase(':memory:');
  const chat = new ChatService(chatDb, new FakeChatRuntime(), () => false);
  const app = buildHttp(opened.cp, 'token', { chat });
  try {
    await opened.ready;
    const headers = { authorization: 'Bearer token' };
    const bound = await app.inject({ method: 'POST', url: '/api/chats', headers, payload: { projectId: 'prj_demo' } });
    expect(bound.statusCode, bound.body).toBe(201);
    expect(bound.json()).toMatchObject({ projectId: 'prj_demo' });
    const plain = await app.inject({ method: 'POST', url: '/api/chats', headers });
    expect(plain.statusCode).toBe(201);
    expect(plain.json().projectId).toBeNull();
    expect((await app.inject({ method: 'POST', url: '/api/chats', headers, payload: { projectId: 'prj_missing' } })).statusCode).toBe(404);
    const list = (await app.inject({ url: '/api/chats', headers })).json().chats as Array<{ id: string; projectId: string | null }>;
    expect(list.find((item) => item.id === bound.json().id)?.projectId).toBe('prj_demo');
    expect((await app.inject({ url: '/api/chats/' + bound.json().id, headers })).json().chat.projectId).toBe('prj_demo');
  } finally {
    await chat.close(); await app.close(); chatDb.raw.close();
    await opened.release(); removeTestDir(opened.dir);
  }
});

it('creates a private chat with a visible employee and runs it with that employee persona', async () => {
  const opened = tempServer({ authToken: 'token' });
  const chatDb = openChatDatabase(':memory:');
  const runs: Array<{ system?: string }> = [];
  const runtime = { async run(input: { system?: string; emit: (delta: string) => void }) { runs.push({ ...(input.system ? { system: input.system } : {}) }); input.emit('好的'); } };
  const chat = new ChatService(chatDb, runtime, () => false, (employeeId) => employeeId === 'emp_x' ? '你是研发数字员工「阿程」' : undefined);
  const app = buildHttp(opened.cp, 'token', { chat });
  try {
    await opened.ready;
    const headers = { authorization: 'Bearer token' };
    expect((await app.inject({ method: 'POST', url: '/api/chats', headers, payload: { employeeId: 'emp_missing' } })).statusCode).toBe(404);
    const employeeId = opened.cp.store.listEmployees()[0]?.id;
    if (employeeId) {
      const dm = await app.inject({ method: 'POST', url: '/api/chats', headers, payload: { employeeId } });
      expect(dm.statusCode, dm.body).toBe(201);
      expect(dm.json().employeeId).toBe(employeeId);
    }
    const direct = chat.create('local', null, 'emp_x');
    chat.send('local', direct.id, { requestId: '00000000-0000-4000-8000-000000000009', text: '你记得提交规范吗' }, () => true);
    await expect.poll(() => runs.length).toBe(1);
    expect(runs[0]!.system).toContain('阿程');
    expect(runs[0]!.system).toContain(replyStyle);
    const plain = chat.create('local');
    chat.send('local', plain.id, { requestId: '00000000-0000-4000-8000-000000000010', text: '你好' }, () => true);
    await expect.poll(() => runs.length).toBe(2);
    expect(runs[1]!.system).toBeUndefined();
  } finally {
    await chat.close(); await app.close(); chatDb.raw.close();
    await opened.release(); removeTestDir(opened.dir);
  }
});
