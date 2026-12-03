import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AUTH_LOGIN_COOKIE, AUTH_SESSION_COOKIE, createAuthService } from '../src/auth';
import { openServer } from '../src/boot';
import { createWritableP1 } from '../src/p1/writable';
import { FakePublisher } from '../src/publisher';
import { removeTestDir } from './helpers';

it('dispatches as the owner and lets another approver return and accept two verified versions on one PR', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-pair-'));
  const origin = 'https://rd.example.test';
  const issuer = 'https://id.example.test';
  const publisher = new FakePublisher();
  const server = openServer(dir, { publisher, backgroundTasks: true, p1: createWritableP1(dir, {
    redirectUri: new URL('/rd-api/api/auth/callback', origin),
    platformAdmins: [{ issuer, sub: 'alice' }],
    auth: (repository) => createAuthService({ repository, publicOrigin: origin,
      challengeKeys: { activeId: 'test', keys: { test: randomBytes(32) } },
      csrfKeys: { activeId: 'test', keys: { test: randomBytes(32) } },
      oidc: {
        async authorize({ state }) { return issuer + '/authorize?' + new URLSearchParams({ state }); },
        async exchange({ url }) {
          const sub = url.searchParams.get('code');
          if (sub !== 'alice' && sub !== 'bob') throw new Error('unknown test account');
          return { issuer, sub, displayName: sub, expiresAt: Date.now() + 3600_000 };
        },
      },
    }),
  }) });
  try {
    await server.ready;
    const prefix = '/rd-api/api';
    async function signIn(sub: string) {
      const login = await server.app.inject({ url: prefix + '/auth/login?' + new URLSearchParams({ returnTo: '/#/v3' }) });
      expect(login.statusCode).toBe(303);
      const state = new URL(login.headers.location!).searchParams.get('state')!;
      const transaction = login.cookies.find(c => c.name === AUTH_LOGIN_COOKIE)!;
      const callback = await server.app.inject({ url: prefix + '/auth/callback?' + new URLSearchParams({ code: sub, state }),
        headers: { cookie: AUTH_LOGIN_COOKIE + '=' + transaction.value } });
      expect(callback.statusCode).toBe(303);
      expect(callback.headers.location).toBe('/#/v3');
      const cookie = AUTH_SESSION_COOKIE + '=' + callback.cookies.find(c => c.name === AUTH_SESSION_COOKIE)!.value;
      const me = await server.app.inject({ url: prefix + '/auth/me', headers: { cookie } });
      expect(me.statusCode).toBe(200);
      const { userId, csrfToken } = me.json<{ userId: string; csrfToken: string }>();
      const read = (path: string) => server.app.inject({ url: prefix + path, headers: { cookie } });
      const write = (method: 'PUT' | 'POST', path: string, payload: object, key: string) =>
        server.app.inject({ method, url: prefix + path, payload,
          headers: { cookie, origin, 'x-csrf-token': csrfToken, 'idempotency-key': key } });
      return { userId, read, write };
    }
    const alice = await signIn('alice');
    const bob = await signIn('bob');
    const registered = await alice.write('POST', '/projects', { requestId: 'pair-repo', name: '测试项目',
      repoPath: server.cp.store.mustProject('prj_demo').repo_path, codeHostKind: 'fake', firstOwner: { issuer, sub: 'alice' } }, 'register');
    expect(registered.statusCode, registered.body).toBe(201);
    const projectId = registered.json().project.id as string;
    const project = '/projects/' + projectId;
    const employee = { name: '开发同事', requestId: 'pair-employee', responsibility: '完成缺陷修复',
      skills: ['code'], projectIds: [projectId], templateId: 'fullstack-engineer' };
    const hired = await alice.write('POST', '/employees', employee, 'hire');
    expect(hired.statusCode, hired.body).toBe(201);
    const team = (await alice.read(project + '/members')).json();
    expect((await alice.write('PUT', project + '/members/' + bob.userId, { role: 'approver', expectedVersion: team.version }, 'add-reviewer')).statusCode).toBe(200);
    const config = { expectedVersion: (await alice.read('/projects')).json().projects[0].version,
      commands: [{ id: 'test-1', kind: 'test', command: 'node test/check.mjs', cwd: '.', required: true, resultFormat: 'starmate' }] };
    expect((await bob.write('POST', project + '/config', config, 'test-config')).statusCode).toBe(403);
    const configured = await alice.write('POST', project + '/config', config, 'test-config');
    expect(configured.statusCode, configured.body).toBe(200);
    expect(configured.json().projects.map((item: { id: string }) => item.id)).toEqual([projectId]);
    const consent = { expectedVersion: (await alice.read('/projects')).json().projects[0].version, allowed: true, acknowledgeUpload: true };
    expect((await bob.write('POST', project + '/cloud', consent, 'cloud')).statusCode).toBe(403);
    expect((await alice.write('POST', project + '/cloud', consent, 'cloud')).statusCode).toBe(200);
    expect((await alice.read('/overview')).json().dispatchableProjectIds).toEqual([projectId]);

    const task = { requestId: 'pair-fix', goal: '修复健康检查并补测试【需要澄清】【依赖】', projectId, workKind: 'code', runnerPref: 'auto' };
    const created = await alice.write('POST', '/sessions', task, 'new-task');
    expect(created.statusCode, created.body).toBe(202);
    const id = created.json().task.id as string;
    const path = '/sessions/' + id;
    expect((await alice.write('POST', '/sessions', task, 'new-task')).json().task.id).toBe(id);
    const view = async () => (await bob.read(path)).json();
    const waitFor = async (condition: (state: Awaited<ReturnType<typeof view>>) => boolean) => {
      await expect.poll(async () => condition(await view()), { timeout: 45_000, interval: 150 }).toBe(true);
      return view();
    };
    const hasGate = (state: Awaited<ReturnType<typeof view>>) =>
      state.task.state === 'waiting' && state.session.gates.some((gate: { state: string }) => gate.state === 'pending');
    async function approve(state: Awaited<ReturnType<typeof view>>) {
      const gate = state.session.gates.find((item: { state: string }) => item.state === 'pending');
      expect(state.p1Features.approvableGateIds).toContain(gate.id);
      expect((await alice.read(path)).json().p1Features.approvableGateIds).toEqual([]);
      const url = path + '/gates/' + gate.id + '/decision';
      const decision = { expectedVersion: state.task.version, decision: 'approve' };
      expect((await alice.write('POST', url, decision, gate.id)).statusCode).toBe(403);
      const approved = await bob.write('POST', url, decision, gate.id);
      expect(approved.statusCode, approved.body).toBe(200);
      expect(approved.json().decidedBy).toBe(bob.userId);
    }
    const clarification = await waitFor(state => state.task.waitReason === 'question');
    expect(clarification.p1Features.canAnswer).toBe(false);
    expect((await alice.read(path)).json().p1Features.canAnswer).toBe(true);
    const answer = { expectedVersion: clarification.task.version, answers: clarification.questions.map(
      (question: { id: string; options: Array<{ id: string }> }) => ({ questionId: question.id, optionId: question.options[0]!.id })) };
    expect((await bob.write('POST', path + '/answers', answer, 'clarification')).statusCode).toBe(403);
    const answered = await alice.write('POST', path + '/answers', answer, 'clarification');
    expect(answered.statusCode, answered.body).toBe(200);
    expect((await alice.write('POST', path + '/answers', answer, 'clarification')).json()).toEqual(answered.json());
    await approve(await waitFor(hasGate));
    const v1 = await waitFor(state => state.task.state === 'review');
    expect(v1.p1Features.canDecideDelivery).toBe(true);
    expect(v1.mr).toMatchObject({ sha: v1.evidence.commitSha });
    const feedback = '增加对空结果的验证，并保留原有证据。';
    const returned = await bob.write('POST', path + '/deliveries/1/decision',
      { decision: 'reject', comment: feedback, expectedVersion: v1.task.version }, 'return-v1');
    expect(returned.statusCode, returned.body).toBe(200);
    const ready = (state: Awaited<ReturnType<typeof view>>) => state.task.state === 'review' && state.deliveries[0]?.version === 2;
    const next = await waitFor(state => ready(state) || hasGate(state));
    if (hasGate(next)) await approve(next);
    const v2 = await waitFor(ready);
    expect(v2.evidence.commitSha).not.toBe(v1.evidence.commitSha);
    expect(v2.mr).toMatchObject({ iid: v1.mr.iid, url: v1.mr.url, sha: v2.evidence.commitSha });
    expect(v2.deliveries).toMatchObject([{ version: 2, reportHash: v2.evidence.commitSha }, { version: 1, reportHash: v1.evidence.commitSha }]);
    const accepted = await bob.write('POST', path + '/deliveries/2/decision',
      { decision: 'accept', expectedVersion: v2.task.version }, 'accept-v2');
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect((await view()).task.state).toBe('done');
    expect(publisher.size).toBe(1);
    for (const purpose of ['work', 'verify']) {
      const instances = server.cp.store.v3.sandboxesForTask(id).filter(box => box.purpose === purpose);
      expect(instances.length).toBeGreaterThanOrEqual(2);
      await expect.poll(() => server.cp.store.v3.sandboxesForTask(id)
        .filter(box => box.purpose === purpose).map(box => box.state),
      { timeout: 15_000 }).toEqual(instances.map(() => 'released'));
    }
  } finally {
    await server.release();
    removeTestDir(dir);
  }
}, 150_000);
