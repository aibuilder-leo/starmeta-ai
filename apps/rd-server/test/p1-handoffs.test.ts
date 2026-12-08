import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AUTH_SESSION_COOKIE, createAuthService, SqliteAuthRepository } from '../src/auth';
import { openServer } from '../src/boot';
import { createWritableP1 } from '../src/p1/writable';
import { acknowledgeCloud, removeTestDir } from './helpers';

it('publishes a scoped chat draft and transfers the original work item once, on recipient acceptance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-handoff-'));
  const origin = 'https://handoff.example.test';
  const issuer = 'https://identity.example.test';
  const now = '2027-01-01T12:00:00.000Z';
  const opened = openServer(dir, {
    presetEmployee: true,
    p1: createWritableP1(dir, {
      redirectUri: new URL('/rd-api/api/auth/callback', origin),
      existingProjectOwners: [{ projectId: 'prj_demo', issuer, sub: 'sender' }],
      auth: repository => createAuthService({
        repository, publicOrigin: origin, now: () => Date.parse(now),
        challengeKeys: { activeId: 'challenge', keys: { challenge: Buffer.alloc(32, 7) } },
        csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 8) } },
        oidc: { async authorize() { throw new Error('unexpected login'); }, async exchange() { throw new Error('unexpected callback'); } },
      }),
    }),
  });
  try {
    await opened.ready;
    const db = opened.cp.store.database;
    const repository = new SqliteAuthRepository(db);

    async function account(name: string, secret: number) {
      const token = Buffer.alloc(32, secret).toString('base64url');
      repository.issueSession({ issuer, sub: name, displayName: name }, name, {
        tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 'csrf', expiresAt: '2027-01-02T00:00:00.000Z',
      }, undefined, now);
      const headers = { cookie: AUTH_SESSION_COOKIE + '=' + token, origin };
      const get = (path: string) => opened.app.inject({ url: '/rd-api' + path, headers });
      const { userId, csrfToken } = (await get('/api/auth/me')).json();
      const post = (path: string, payload: object) => opened.app.inject({
        method: 'POST', url: '/rd-api' + path, payload,
        headers: { ...headers, 'x-csrf-token': csrfToken, 'idempotency-key': randomUUID() },
      });
      return { userId, get, post };
    }

    const sender = await account('sender', 31);
    const recipient = await account('recipient', 32);
    const outsider = await account('outsider', 33);
    db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_demo',?,'member')", recipient.userId);
    acknowledgeCloud(opened);
    const started = await sender.post('/api/sessions', {
      requestId: 'handoff-sample', projectId: 'prj_demo', employeeId: 'emp_1', workKind: 'code', goal: '排查接口超时',
    });
    expect(started.statusCode, started.body).toBe(202);
    const { id, publicNumber } = started.json().task;
    const path = '/api/sessions/' + publicNumber;
    const chats = path + '/handoff/chats';
    const offers = path + '/handoffs';
    expect((await outsider.get(path)).statusCode).toBe(404);
    expect((await recipient.post(chats, {})).statusCode).toBe(403);
    expect((await recipient.get(path)).json().workHandoffs.responsible.userId).toBe(sender.userId);

    const created = await sender.post(chats, {});
    expect(created.statusCode, created.body).toBe(201);
    const chatId = created.json().id;
    const privateChat = chats + '/' + chatId;
    expect((await sender.get('/api/chats')).json()).toEqual({ chats: [] });
    expect((await sender.get('/api/chats/' + chatId)).statusCode).toBe(404);
    expect((await recipient.get(privateChat)).statusCode).toBe(403);
    const sent = await sender.post(privateChat + '/messages', {
      requestId: randomUUID(), text: '已排除 DNS，接下来对比连接池使用率。',
    });
    expect(sent.statusCode, sent.body).toBe(202);
    const turnId = sent.json().id;
    await expect.poll(async () => (await sender.get(privateChat)).json().turns?.[0]?.state).toBe('completed');
    expect((await recipient.get(path)).json().workHandoffs.handoffs).toEqual([]);

    const body = {
      requestId: randomUUID(), recipientId: recipient.userId, expectedResponsibleId: sender.userId, chatId, turnId,
    };
    expect((await sender.post(offers, { ...body, turnId: randomUUID() })).statusCode).toBe(422);
    const offered = await sender.post(offers, body);
    expect(offered.statusCode, offered.body).toBe(204);
    expect((await sender.post(offers, body)).statusCode).toBe(204);
    expect((await sender.post(offers, { ...body, requestId: randomUUID() })).statusCode).toBe(409);
    const current = (await recipient.get(path)).json().workHandoffs;
    expect(current.responsible.userId).toBe(sender.userId);
    expect(current.handoffs).toHaveLength(1);
    expect(current.handoffs[0]).toMatchObject({ id: body.requestId, state: 'pending', canAccept: true });
    expect(current.handoffs[0].markdown).toContain('已排除 DNS');
    expect((await recipient.get('/api/overview')).json().handoffInbox).toMatchObject([{ taskId: id, publicNumber }]);
    expect((await sender.get('/api/overview')).json().handoffInbox).toEqual([]);

    const decision = offers + '/' + body.requestId + '/decision';
    expect((await sender.post(decision, { decision: 'accept' })).statusCode).toBe(403);
    db.run("UPDATE p1_project_members SET role='viewer' WHERE project_id='prj_demo' AND user_id=?", recipient.userId);
    expect((await recipient.post(decision, { decision: 'accept' })).statusCode).toBe(403);
    db.run("UPDATE p1_project_members SET role='member' WHERE project_id='prj_demo' AND user_id=?", recipient.userId);
    const decisions = await Promise.all([
      recipient.post(decision, { decision: 'accept' }), recipient.post(decision, { decision: 'accept' }),
    ]);
    for (const result of decisions) expect(result.statusCode, result.body).toBe(204);
    const finished = (await sender.get(path)).json();
    expect(finished.task.id).toBe(id);
    expect(finished.workHandoffs.responsible.userId).toBe(recipient.userId);
    expect(finished.workHandoffs.handoffs[0].state).toBe('accepted');
    expect(finished.timeline.map((item: { type: string }) => item.type)).toContain('handoff.accepted');
    expect(db.get("SELECT COUNT(*) AS count FROM audit_log WHERE task_id=? AND action='task.assign'", id)).toEqual({ count: 1 });
    expect((await recipient.get('/api/overview')).json().handoffInbox).toEqual([]);
  } finally {
    await opened.release();
    removeTestDir(dir);
  }
});
