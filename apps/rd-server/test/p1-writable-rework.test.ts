import { createHash } from 'node:crypto';
import { CreateEmployeeV3Body } from '@starmeta-ai/contracts/rd';
import { expect, it } from 'vitest';
import { AUTH_SESSION_COOKIE, createAuthService, SqliteAuthRepository } from '../src/auth';
import { openServer, type OpenedServer } from '../src/boot';
import { git } from '../src/git';
import { existingProjectOwnersFromEnv } from '../src/p1/project-admin';
import { createWritableP1 } from '../src/p1/writable';
import { FakePublisher } from '../src/publisher';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

it('reworks a migrated MR through P1 HTTP, preserves its lineage and replays each decision once', async () => {
  // The hosted repository outlives each control-plane process.
  const publisher = new FakePublisher();
  const legacy = tempServer({ publisher });
  let active: OpenedServer | undefined = legacy;
  const origin = 'https://rd.example.test';
  const issuer = 'https://id.example.test';
  const at = '2027-01-01T00:00:00.000Z';
  const reason = '保留第一版，并补充健康检查的边界条件。';
  const token = Buffer.alloc(32, 12).toString('base64url');
  const cookie = AUTH_SESSION_COOKIE + '=' + token;

  function reopen() {
    return openServer(legacy.dir, { publisher, p1: createWritableP1(legacy.dir, {
      redirectUri: new URL('/rd-api/api/auth/callback', origin), platformAdmins: [],
      existingProjectOwners: existingProjectOwnersFromEnv({ STARMATE_P1_OIDC_ISSUER: issuer,
        STARMATE_P1_PROJECT_OWNERS: JSON.stringify([{ projectId: 'prj_demo', issuer, sub: 'owner' }]) }),
      auth: (repository) => createAuthService({ repository, publicOrigin: origin, now: () => Date.parse(at),
        challengeKeys: { activeId: 'ch', keys: { ch: Buffer.alloc(32, 5) } },
        csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 6) } },
        oidc: { async authorize() { throw new Error('unexpected login'); }, async exchange() { throw new Error('unexpected callback'); } },
      }),
    }) });
  }

  try {
    acknowledgeCloud(legacy);
    await legacy.cp.createEmployee(CreateEmployeeV3Body.parse({ requestId: 'rework-emp', name: '研发员工',
      responsibility: '研发', skills: ['code'], projectIds: ['prj_demo'] }), 'rework-emp');
    const initial = await legacy.cp.createSession({ requestId: 'rework-v1', goal: '实现健康检查接口',
      projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, 'rework-v1');
    const id = initial.body.task.id;
    const v1 = legacy.cp.getSession(id);
    expect(v1.task.state).toBe('review');
    expect(v1.session.workOutput).toEqual({ runId: v1.task.runId, afterSeq: 0,
      sandboxId: v1.session.sandboxes.find(s => s.purpose === 'work')!.id });
    expect(v1.mr).toMatchObject({ iid: expect.any(Number), url: expect.any(String), sha: v1.evidence!.commitSha });
    expect(publisher.get(v1.task.branch)).toMatchObject({ iid: v1.mr!.iid, sha: v1.evidence!.commitSha });
    await active.release();
    active = undefined;

    const writable = active = reopen();
    const db = writable.cp.store.database;
    new SqliteAuthRepository(db).issueSession({ issuer, sub: 'owner', displayName: 'Owner' }, 'user-owner', {
      tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 'csrf', expiresAt: '2027-01-02T00:00:00Z',
    }, undefined, at);
    const read = (server: OpenedServer) => server.app.inject({ url: '/rd-api/api/sessions/' + id, headers: { cookie } });
    const me = await writable.app.inject({ url: '/rd-api/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const headers = { cookie, origin, 'x-csrf-token': me.json().csrfToken as string, 'idempotency-key': 'rework-once' };
    const firstRead = await read(writable);
    expect(firstRead.statusCode).toBe(200);
    const assign = await writable.app.inject({ method: 'PUT', url: '/rd-api/api/sessions/' + id + '/responsible-user',
      headers: { ...headers, 'idempotency-key': 'assign-one' }, payload: { userId: me.json().userId, expectedVersion: firstRead.json().task.version } });
    expect(assign.statusCode, assign.body).toBe(200);

    const decision = { method: 'POST' as const, url: '/rd-api/api/sessions/' + id + '/deliveries/1/decision',
      headers, payload: { decision: 'reject', comment: reason, expectedVersion: (await read(writable)).json().task.version } };
    const result = await writable.app.inject(decision);
    expect(result.statusCode, result.body).toBe(200);
    const after = (await read(writable)).json();
    expect(after.task.state, JSON.stringify({ failure: writable.cp.store.mustTask(id).failure_json,
      lastEvents: writable.cp.store.eventsAfter(id, 0).slice(-5).map(({ type, payload_json }) => [type, JSON.parse(payload_json)]),
    })).toBe('review');
    expect(after.deliveryDecisions).toEqual([expect.objectContaining({
      deliveryVersion: 1, comment: reason, reworkState: 'succeeded', operationId: expect.any(String),
    })]);
    const v2Sha = after.evidence.commitSha;
    const current = writable.cp.store.v3.sandboxesForTask(id).filter(s => s.purpose === 'work').at(-1)!;
    expect(current.id).not.toBe(v1.session.workOutput!.sandboxId);
    expect(after.session.workOutput).toEqual({ runId: after.task.runId, sandboxId: current.id, afterSeq: 0 });
    expect(after.task.runId).not.toBe(v1.task.runId);
    expect(v2Sha).toMatch(/^[a-f0-9]{40}$/);
    expect(v2Sha).not.toBe(v1.evidence!.commitSha);
    const task = writable.cp.store.mustTask(id);
    expect(git(task.workspace_path!, ['merge-base', '--is-ancestor', v1.evidence!.commitSha, v2Sha], task.home_path!).status).toBe(0);
    expect(after.mr).toMatchObject({ iid: v1.mr!.iid, url: v1.mr!.url, sha: v2Sha });
    expect(publisher.get(v1.task.branch)).toMatchObject({ iid: v1.mr!.iid, url: v1.mr!.url, sha: v2Sha });
    expect(publisher.size).toBe(1);
    expect(after.deliveries).toEqual([
      expect.objectContaining({ version: 2, status: 'submitted', reportHash: v2Sha }),
      expect.objectContaining({ version: 1, status: 'rejected', reworkComment: reason, reportHash: v1.evidence!.commitSha }),
    ]);
    const writes = publisher.writeCalls;
    expect((await writable.app.inject(decision)).statusCode).toBe(200);
    await writable.release();
    active = undefined;

    const next = active = reopen();
    expect(next.cp.store.database.get("SELECT COUNT(*) AS n FROM audit_log WHERE project_id='prj_demo' AND action='member.claim'")).toEqual({ n: 1 });
    expect((await next.app.inject(decision)).statusCode).toBe(200);
    const refresh = await read(next);
    expect(refresh.statusCode).toBe(200);
    expect(refresh.json().session.workOutput).toEqual(after.session.workOutput);
    expect(refresh.json()).toMatchObject({ mr: after.mr, deliveries: after.deliveries, deliveryDecisions: after.deliveryDecisions });
    const sandboxes = next.cp.store.v3.sandboxesForTask(id);
    for (const purpose of ['work', 'verify']) {
      const owned = sandboxes.filter((sandbox) => sandbox.purpose === purpose);
      expect(owned.length).toBeGreaterThanOrEqual(2);
      expect(owned.every((sandbox) => sandbox.state === 'released'), purpose).toBe(true);
    }
    expect(next.cp.store.database.get("SELECT COUNT(*) AS n FROM runs WHERE task_id=? AND trigger='rework'", id)).toEqual({ n: 1 });
    expect(publisher.writeCalls).toBe(writes);

    const v2Decision = { ...decision, url: '/rd-api/api/sessions/' + id + '/deliveries/2/decision',
      headers: { ...headers, 'idempotency-key': 'rework-twice' }, payload: {
        decision: 'reject', comment: '基于第二版补充说明。', expectedVersion: refresh.json().task.version,
      } };
    const secondReview = await next.app.inject(v2Decision);
    expect(secondReview.statusCode, secondReview.body).toBe(200);
    const third = (await read(next)).json();
    expect(third.session.workOutput.sandboxId).not.toBe(after.session.workOutput.sandboxId);
    expect(third.deliveryDecisions).toHaveLength(2);
    expect(third.deliveryDecisions).toContainEqual(expect.objectContaining({ deliveryVersion: 2, reworkState: 'succeeded' }));
    const v3Sha = third.evidence.commitSha;
    expect(v3Sha).not.toBe(v2Sha);
    expect(git(task.workspace_path!, ['merge-base', '--is-ancestor', v2Sha, v3Sha], task.home_path!).status).toBe(0);
    expect(third.mr).toMatchObject({ iid: v1.mr!.iid, url: v1.mr!.url, sha: v3Sha });
    expect(publisher.get(v1.task.branch)).toMatchObject({ iid: v1.mr!.iid, url: v1.mr!.url, sha: v3Sha });
    expect(third.deliveries).toMatchObject([
      { version: 3, status: 'submitted', reportHash: v3Sha },
      { version: 2, status: 'rejected', reworkComment: v2Decision.payload.comment, reportHash: v2Sha },
      { version: 1, status: 'rejected', reworkComment: reason, reportHash: v1.evidence!.commitSha },
    ]);
    const writesAfterSecondReview = publisher.writeCalls;
    expect((await next.app.inject(v2Decision)).statusCode).toBe(200);
    expect(publisher.writeCalls).toBe(writesAfterSecondReview);
  } finally {
    await active?.release();
    removeTestDir(legacy.dir);
  }
}, 120_000);
