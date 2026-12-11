import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CreateEmployeeV3Body } from '@starmeta-ai/contracts/rd';
import { expect, it } from 'vitest';
import { AUTH_SESSION_COOKIE, createAuthService, SqliteAuthRepository } from '../src/auth';
import { openServer, type OpenedServer } from '../src/boot';
import { createWritableP1 } from '../src/p1/writable';
import type { P1StartRequests } from '../src/p1/start-requests';
import { FakePublisher, GithubPublisher, GitlabPublisher } from '../src/publisher';
import { acknowledgeCloud, removeTestDir } from './helpers';

it('starts through company HTTP and recovers the committed command as one verified first delivery', async () => {
  const origin = 'https://rd.example.test';
  const issuer = 'https://id.example.test';
  const at = '2027-01-01T12:00:00Z';
  const dir = mkdtempSync(join(tmpdir(), 'rd-start-'));
  const token = Buffer.alloc(32, 31).toString('base64url');
  const cookie = AUTH_SESSION_COOKIE + '=' + token;
  const publisher = new FakePublisher();
  let starts!: P1StartRequests;
  let active: OpenedServer | undefined;
  const writable = createWritableP1(dir, {
    redirectUri: new URL('/rd-api/api/auth/callback', origin),
    existingProjectOwners: [{ projectId: 'prj_demo', issuer, sub: 'owner' }],
    auth: repository => createAuthService({ repository, publicOrigin: origin, now: () => Date.parse(at),
      challengeKeys: { activeId: 'challenge', keys: { challenge: Buffer.alloc(32, 9) } },
      csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 10) } },
      oidc: { async authorize() { throw new Error('unexpected login'); }, async exchange() { throw new Error('unexpected callback'); } },
    }),
  });
  const reopen = () => openServer(dir, { publisher, p1: { ...writable, http(db, cp) {
    const options = writable.http(db, cp);
    starts = options.start!;
    return options;
  } } });
  try {
    const first = active = reopen();
    const db = first.cp.store.database;
    new SqliteAuthRepository(db).issueSession({ issuer, sub: 'owner', displayName: 'Owner' }, 'owner-fallback', {
      tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 'csrf', expiresAt: '2027-01-02T00:00:00Z',
    }, undefined, at);
    const { csrfToken, userId } = (await first.app.inject({ url: '/rd-api/api/auth/me', headers: { cookie } })).json();
    const employee = await first.cp.createEmployee(CreateEmployeeV3Body.parse({ requestId: 'start-hire', name: '全栈员工',
      responsibility: '研发', skills: ['code'], projectIds: ['prj_demo'] }), 'start-hire');
    expect(employee.body.employee.state, first.cp.store.mustEmployee(employee.body.employee.id).setup_json ?? undefined).toBe('ready');
    const request = { method: 'POST' as const, url: '/rd-api/api/sessions',
      headers: { cookie, origin, 'idempotency-key': 'company-first', 'x-csrf-token': csrfToken },
      payload: { requestId: 'company-first', projectId: 'prj_demo', goal: '实现健康检查接口', workKind: 'code' } };
    const review = await first.app.inject({ ...request, headers: { ...request.headers, 'idempotency-key': 'company-review' },
      payload: { requestId: 'company-review', projectId: 'prj_demo', goal: '评审', reviewTarget: { provider: 'github', repository: 'Acme/Service', iid: 7 } } });
    expect(review.statusCode).toBe(400);
    expect(review.json().error.code).toBe('validation');
    const unconfirmed = await first.app.inject(request);
    expect(unconfirmed.statusCode, unconfirmed.body).toBe(409);
    acknowledgeCloud(first);
    const initialSettings = first.cp.store.mustProject('prj_demo').settings_json;
    db.run("UPDATE projects SET settings_json=json_set(settings_json,'$.codeHostKind','github','$.remoteProjectRef','team/project') WHERE id='prj_demo'");
    const missingPublisher = await first.app.inject(request);
    expect(missingPublisher.json().error.code).toBe('not_ready');
    expect(db.all('SELECT task_id FROM p1_start_operations')).toHaveLength(0);
    db.run("UPDATE projects SET settings_json=? WHERE id='prj_demo'", initialSettings);
    const [a, b] = await Promise.all([first.app.inject(request), first.app.inject(request)]);
    expect(a.statusCode, a.body).toBe(202);
    expect(b.json()).toEqual(a.json());
    const { task: { id }, operationId } = a.json();
    expect(db.get('SELECT project_id AS projectId,root_task_id AS rootTaskId FROM p1_growth_freezes WHERE task_id=?', id))
      .toEqual({ projectId: 'prj_demo', rootTaskId: id });
    expect(db.get('SELECT employee_id,created_by_user_id,initiator_user_id FROM tasks WHERE id=?', id))
      .toEqual({ employee_id: employee.body.employee.id, created_by_user_id: userId, initiator_user_id: userId });
    await first.cp.dispatchQueued();
    expect(first.cp.store.v3.sandboxesForTask(id)).toHaveLength(0);
    // Simulate a crash after claiming the outbox row but before the local execution journal has started the run.
    db.run("UPDATE p1_start_operations SET state='unknown' WHERE operation_id=?", operationId);
    await first.release();
    active = undefined;
    const next = active = reopen();
    await starts.drain();
    const view = next.cp.getSession(id);
    expect(view.task.state, JSON.stringify(next.cp.store.mustTask(id).failure_json)).toBe('review');
    const result = next.cp.store.database.get<{ state: string; receipt_json: string }>(
      'SELECT state,receipt_json FROM p1_start_operations WHERE operation_id=?', operationId)!;
    const sandboxes = next.cp.store.v3.sandboxesForTask(id);
    const work = sandboxes.filter(s => s.purpose === 'work');
    expect(work).toHaveLength(1);
    expect(sandboxes.filter(s => s.purpose === 'verify')).toMatchObject([{ state: 'released' }]);
    expect(result.state).toBe('succeeded');
    expect(JSON.parse(result.receipt_json).result).toMatchObject({
      executionId: next.cp.store.openRun(id).id, workSandboxRef: work[0]!.id,
      candidate: { deliveryVersion: 1, commitSha: view.evidence!.commitSha, verificationReceiptRef: view.evidence!.id },
    });
    expect((await next.app.inject(request)).json()).toEqual(a.json());
    await starts.drain();
    expect(publisher.size).toBe(1);
    expect(next.cp.store.listRuns(id)).toHaveLength(1);
    expect(next.cp.store.database.get("SELECT COUNT(*) AS count FROM audit_log WHERE action='task.create' AND task_id=?", id)).toEqual({ count: 1 });

    const hire = await next.cp.createEmployee(CreateEmployeeV3Body.parse({ requestId: 'company-architect', name: '架构师',
      templateId: 'architect', responsibility: '设计', skills: ['observe'], projectIds: ['prj_demo'] }), 'company-architect');
    expect(hire.body.employee.state).toBe('ready');
    const post = (url: string, payload: Record<string, unknown>, key: string) => next.app.inject({
      method: 'POST', url: '/rd-api/api/' + url, payload, headers: { cookie, origin, 'x-csrf-token': csrfToken, 'idempotency-key': key },
    });
    const conversation = await post('chats', { projectId: 'prj_demo' }, 'company-chat');
    expect(conversation.statusCode, conversation.body).toBe(201);
    const path = 'chats/' + conversation.json().id + '/task-card';
    const created = await post(path, { requestId: 'company-card', text: '数据库迁移和接口变更' }, 'company-card');
    expect(created.statusCode, created.body).toBe(202);
    const card = created.json();
    const started = await post(path + '/' + card.id + '/start', { requestId: 'company-design', expectedVersion: card.version }, 'company-design');
    expect(started.statusCode, started.body).toBe(200);
    const designId = started.json().taskId;
    await starts.drain();
    const design = next.cp.store.mustTask(designId);
    expect(design).toMatchObject({ state: 'review', work_kind: 'analysis', analysis_mode: 'code_only', created_by_user_id: userId });
    const op = next.cp.store.database.get<{ state: string; receipt_json: string }>('SELECT state,receipt_json FROM p1_start_operations WHERE task_id=?', designId)!;
    expect(op.state, op.receipt_json).toBe('succeeded');
    expect(JSON.parse(op.receipt_json).result.report).toMatchObject({
      deliveryVersion: 1, verificationReceiptRef: next.cp.store.latestEvidence(designId)!.id,
      reportDigest: next.cp.store.artifacts(designId).find(a => a.kind === 'report')!.sha256,
    });
    expect(next.cp.store.database.all('SELECT id FROM tasks WHERE derived_from=?', designId)).toHaveLength(0);
  } finally {
    await active?.release();
    removeTestDir(dir);
  }
});

it('matches only the registered external project and configured push remote', () => {
  const github = new GithubPublisher({ repo: 'team/project', httpRemote: 'https://github.com/team/project.git', token: 'fixture' });
  expect(github.matchesRepository('team/project', 'https://github.com/team/project')).toBe(true);
  expect(github.matchesRepository('other/project', 'https://github.com/team/project')).toBe(false);
  expect(github.matchesRepository('team/project', 'https://git.example.test/team/project')).toBe(false);
  expect(github.matchesRepository('team/project', 'https://github.com/team/sibling')).toBe(false);
  const gitlab = new GitlabPublisher({ baseUrl: 'https://git.example.test', projectId: '42',
    httpRemote: 'https://git.example.test/group/project.git', token: 'fixture' });
  expect(gitlab.matchesRepository('42', 'https://git.example.test/group/project.git')).toBe(true);
  expect(gitlab.matchesRepository('43', 'https://git.example.test/group/project.git')).toBe(false);
  expect(gitlab.matchesRepository('42', 'https://git.example.test/group/sibling.git')).toBe(false);
});
