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
