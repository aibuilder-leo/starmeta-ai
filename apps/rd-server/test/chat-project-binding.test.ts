import { expect, it } from 'vitest';
import { ChatService, FakeChatRuntime, openChatDatabase } from '../src/chat/service';
import { buildHttp } from '../src/http';
import { removeTestDir, tempServer } from './helpers';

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
    const plain = chat.create('local');
    chat.send('local', plain.id, { requestId: '00000000-0000-4000-8000-000000000010', text: '你好' }, () => true);
    await expect.poll(() => runs.length).toBe(2);
    expect(runs[1]!.system).toBeUndefined();
  } finally {
    await chat.close(); await app.close(); chatDb.raw.close();
    await opened.release(); removeTestDir(opened.dir);
  }
});
