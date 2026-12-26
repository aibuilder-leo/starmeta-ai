import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { openDatabase } from '../src/db';
import { openServer } from '../src/boot';
import { ChatService, FakeChatRuntime, openChatDatabase } from '../src/chat/service';
import { createWritableP1 } from '../src/p1/writable';
import { removeTestDir } from './helpers';

it('upgrades a v15 account store without discarding either database and prevents binary-only downgrade', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-upgrade-'));
  try {
    const file = join(dir, 'starmate.sqlite');
    const chatFile = join(dir, 'starmate-chats.sqlite');
    const plan = createWritableP1(dir, { redirectUri: new URL('https://example.test'), auth() { throw Error('unexpected'); } }).migrationPlan;
    const old = { ...plan, batches: plan.batches.filter(b => b.version < 16) };
    const before = openDatabase(file, { p1: old });
    before.exec('CREATE TABLE preserved (item TEXT); INSERT INTO preserved VALUES (1)');
    before.raw.close();
    const chats = openChatDatabase(chatFile);
    const existing = new ChatService(chats, new FakeChatRuntime(), () => false).create('tester');
    chats.raw.close();
    const upgraded = openDatabase(file, { p1: plan });
    expect(upgraded.get('SELECT MAX(version) AS n FROM schema_migrations')).toEqual({ n: 20 });
    expect(upgraded.get('SELECT item FROM preserved')).toEqual({ item: '1' });
    expect(upgraded.all('SELECT * FROM p1_task_learnings')).toEqual([]);
    upgraded.raw.close();
    const migrated = openChatDatabase(chatFile);
    expect(migrated.get('SELECT id FROM chats')).toEqual({ id: existing.id });
    migrated.raw.close();
    expect(readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v16-'))).toHaveLength(3);
    expect(readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v17-'))).toHaveLength(3);
    expect(readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v18-'))).toHaveLength(3);
    expect(readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v19-'))).toHaveLength(3);
    expect(readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v20-'))).toHaveLength(3);
    expect(() => openDatabase(file, { p1: old })).toThrow('newer');
    const preview = new DatabaseSync(join(dir, 'preview.sqlite'));
    preview.exec('CREATE TABLE p1_preview_snapshot(singleton INTEGER)');
    preview.close();
    expect(() => openDatabase(join(dir, 'preview.sqlite'), { p1: plan })).toThrow('read-only');
  } finally { removeTestDir(dir); }
});

it('fails closed on a broken chat store and releases the lock for recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-upgrade-'));
  try {
    const file = join(dir, 'starmate-chats.sqlite');
    writeFileSync(file, 'damaged');
    expect(() => openServer(dir)).toThrow('对话库迁移');
    rmSync(file);
    const fresh = openServer(dir, { chatRuntime: { available: () => false, async run() {} } });
    try {
      await fresh.ready;
      const response = await fresh.app.inject({ url: '/readyz' });
      expect(response.statusCode).toBe(503);
      expect(response.json().checks.chat).toEqual({ ok: false });
    } finally { await fresh.release(); }
  } finally { removeTestDir(dir); }
});
