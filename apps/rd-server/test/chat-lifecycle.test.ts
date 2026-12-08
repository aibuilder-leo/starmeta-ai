import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { ChatService, openChatDatabase } from '../src/chat/service';
import { removeTestDir } from './helpers';

it('migrates existing chats and keeps a failed history deletion retryable after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'starmate-chat-lifecycle-'));
  const path = join(dir, 'starmate-chats.sqlite');
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE chats (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const id = randomUUID();
  const now = new Date().toISOString();
  old.prepare('INSERT INTO chats VALUES (?, ?, ?, ?, ?)').run(id, 'owner', '已有对话', now, now);
  old.close();

  const runtime = {
    run: vi.fn(async () => {}),
    removeHistory: vi.fn<(_id: string) => Promise<void>>().mockRejectedValueOnce(new Error('fixture disk error')).mockResolvedValue(undefined),
  };
  const db = openChatDatabase(path);
  try {
    const service = new ChatService(db, runtime, () => false);
    expect(service.list('owner')).toMatchObject([{ id, title: '已有对话' }]);
    db.run(`INSERT INTO chat_turns (id, chat_id, request_id, text, reply, state, created_at) VALUES (?, ?, ?, ?, ?, 'completed', ?)`,
      randomUUID(), id, randomUUID(), '旧消息', '旧回复', now);
    await expect(service.remove('owner', id)).rejects.toThrow('fixture disk error');
    expect(service.get('owner', id).turns).toMatchObject([{ text: '旧消息' }]);
  } finally { db.raw.close(); }

  const reopened = openChatDatabase(path);
  try {
    const service = new ChatService(reopened, runtime, () => false);
    expect(() => service.send('owner', id, { requestId: randomUUID(), text: '新消息' }, () => true)).toThrow('请重试删除操作');
    expect(runtime.run).not.toHaveBeenCalled();
    await service.remove('owner', id);
    expect(service.list('owner')).toEqual([]);
    expect(reopened.all('SELECT id FROM chat_turns WHERE chat_id = ?', id)).toEqual([]);
  } finally {
    reopened.raw.close();
    removeTestDir(dir);
  }
});
