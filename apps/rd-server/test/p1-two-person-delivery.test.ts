import { reviewRework } from '../src/control-plane/review-rework';
import { fixtureConfirmation } from '../scripts/fixture-confirmation';
import { WpsIntegrationPort } from '../src/p1/wps-integration-port';
import { CreateTriggerBody } from '@starmeta-ai/contracts/rd';
import { expect, it, vi } from 'vitest';
import type { P1IntegrationBindingRecord, P1IntegrationTarget, ProjectIntegrationPort } from '../src/p1/ports';
import type { FakeWpsClient } from '../src/wps-outbox';
import { removeTestDir } from './helpers';

import { issuer, openGate, openPair } from './p1-pair';
it('dispatches as the owner and lets another approver return and accept two verified versions on one PR', async () => {
  const { dir, publisher, server, signIn } = openPair();
  try {
    await server.ready;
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

    const employeeId = hired.json().employee.id as string;
    const suggestion = await alice.write('POST', '/employees/' + employeeId + '/growth/suggestions',
      { projectId, text: '修复健康检查时补充空结果测试' }, 'suggest');
    expect(suggestion.statusCode, suggestion.body).toBe(200);
    const memoryId = suggestion.json().id as string;
    const confirmed = await alice.write('POST', '/memories/' + memoryId + '/growth/decision',
      { projectId, expectedVersion: suggestion.json().version, action: 'confirm' }, 'confirm');
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    const revision = confirmed.json().revision as number;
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
    expect(v1.p1Features.canMessage).toBe(false);
    expect((await alice.read(path)).json().p1Features.canMessage).toBe(true);
    const note = {expectedVersion:v1.task.version,text:'补充背景，昨天也出现过。'};
    const messages = path + '/messages';
    expect((await bob.write('POST',messages,note,'no-role')).statusCode).toBe(403);
    expect((await alice.write('POST',messages,{...note,upgrade:true},'no-upgrade')).statusCode).toBe(400);
    expect((await alice.write('POST',messages,{...note,expectedVersion:1},'stale-note')).statusCode).toBe(409);
    expect((await alice.write('POST',messages,note,'note')).json()).toEqual({recorded:'note'});
    expect((await alice.write('POST',messages,note,'note')).json()).toEqual({recorded:'note'});
    const change={...note,text:'补充要求：请把整数 0 也作为周日处理。'};
    const pendingChange=await alice.write('POST',messages,change,'change');
    expect(pendingChange.json()).toEqual({requires:'plan_upgrade',recorded:'pending_scope'});
    expect((await alice.write('POST',messages,change,'note')).statusCode).toBe(409);
    const messagesView=(await alice.read(path+'/team-timeline')).json().items;
    expect(messagesView.filter((item:{supplement?:string})=>item.supplement)).toMatchObject([
      {text:note.text,supplement:'note'},{text:change.text,supplement:'pending_scope'}]);
    expect((await view()).task).toMatchObject({version:v1.task.version,state:'review',deliveryVersion:1});
    expect(v1.mr).toMatchObject({ sha: v1.evidence.commitSha });
    const feedback = '增加对空结果的验证，并保留原有证据。';
    expect(v1.session.memories).toContainEqual(expect.objectContaining({ id: memoryId, revision }));
    const decisionPath = path + '/deliveries/1/decision';
    const reject = { decision: 'reject', comment: feedback, expectedVersion: v1.task.version };
    const invalid = await bob.write('POST', decisionPath, { ...reject,
      memoryFeedback: [{ memoryId, revision: revision + 1, outcome: 'unrelated' }] }, 'invalid-feedback');
    expect(invalid.statusCode, invalid.body).toBe(400);
    expect(server.cp.store.database.get('SELECT 1 FROM reviews WHERE task_id=?', id)).toBeUndefined();
    const reason = { ...reject, memoryFeedback: [{ memoryId, revision, outcome: 'unrelated' }] };
    const returned = await bob.write('POST', decisionPath, reason, 'return-v1');
    expect(returned.statusCode, returned.body).toBe(200);
    const replay = await bob.write('POST', decisionPath, reason, 'return-v1');
    expect(replay.statusCode, replay.body).toBe(200);
    expect((await bob.write('POST', decisionPath, { ...reject,
      memoryFeedback: [{ memoryId, revision, outcome: 'same_cause' }] }, 'return-v1')).statusCode).toBe(409);
    expect((await bob.read('/employees/' + employeeId + '/stats?days=30')).json().growthEvidence)
      .toMatchObject({ total: 1, selected: 1, reviewed: 1, unrelated: 1, sameCause: 0, unknown: 0, verified: 0 });
    const ready = (state: Awaited<ReturnType<typeof view>>) => state.task.state === 'review' && state.deliveries[0]?.version === 2;
    const next = await waitFor(state => ready(state) || hasGate(state));
    if (hasGate(next)) await approve(next);
    const v2 = await waitFor(ready);
    const decisions=(await alice.read(path+'/team-timeline')).json().items;
    expect(decisions).toContainEqual(expect.objectContaining({text:feedback,supplement:'rework'}));
    expect(v2.evidence.commitSha).not.toBe(v1.evidence.commitSha);
    expect(reviewRework(server.cp.store,server.cp.store.latestEvidence(id)!,true)).toEqual([{fromVersion:1,request:feedback}]);
    expect(v2.mr).toMatchObject({ iid: v1.mr.iid, url: v1.mr.url, sha: v2.evidence.commitSha });
    expect(v2.deliveries).toMatchObject([{ version: 2, reportHash: v2.evidence.commitSha }, { version: 1, reportHash: v1.evidence.commitSha }]);
    const pending = await bob.write('POST', path + '/deliveries/2/decision',
      { decision: 'accept', expectedVersion: v2.task.version }, 'incomplete-v2');
    expect(pending.statusCode, pending.body).toBe(400);
    expect(pending.json().error.message).toContain('逐项核对');
    const accepted = await bob.write('POST', path + '/deliveries/2/decision',
      { decision: 'accept', expectedVersion: v2.task.version, ...fixtureConfirmation(v2.deliveries[0].evidence) }, 'accept-v2');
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

it('scopes project reads and duties without allowing legacy automation writes', async () => {
  const catalog = vi.fn<ProjectIntegrationPort['catalog']>(async (projectId) => [
    { projectId, connectionRef: 'team-code', type: 'github', label: projectId },
  ]);
  const verify = vi.fn<ProjectIntegrationPort['verify']>();
  const writeBinding = vi.fn<ProjectIntegrationPort['writeBinding']>();
  const { dir, server, signIn } = openPair({ catalog, readBinding: () => null, verify, writeBinding });
  try {
    await server.ready;
    const alice = await signIn('alice');
    const bob = await signIn('bob');
    const register = async (owner: string) => {
      const key = 'register-' + owner;
      const response = await alice.write('POST', '/projects', { requestId: key, name: owner,
        repoPath: server.cp.store.mustProject('prj_demo').repo_path, codeHostKind: 'fake', firstOwner: { issuer, sub: owner } }, key);
      expect(response.statusCode, response.body).toBe(201);
      return response.json<{ project: { id: string } }>().project.id;
    };
    const aliceId = await register('alice');
    const bobId = await register('bob');
    const project = '/projects/' + aliceId;
    const ownProject = '/projects/' + bobId;
    const addDuty = async (client: typeof alice, projectId: string, name: string) => {
      const employee = await client.write('POST', '/employees', { requestId: name, name, responsibility: '',
        skills: ['code'], projectIds: [projectId], templateId: 'fullstack-engineer' }, name);
      expect(employee.statusCode, employee.body).toBe(201);
      const employeeId = employee.json<{ employee: { id: string } }>().employee.id;
      await server.cp.createTrigger(CreateTriggerBody.parse({ requestId: name, name, projectId, employeeId,
        goalTemplate: '检查样例项目', taskKind: 'review', mode: 'propose', duty: true,
        spec: { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
        budget: { maxWallMs: 60_000, maxModelCostMilli: 0, maxRetries: 1 },
      }), name);
      return employeeId;
    };
    const aliceEmployeeId = await addDuty(alice, aliceId, 'alice-duty');
    await addDuty(bob, bobId, 'bob-duty');
    const dutyProjects = async (client: typeof alice) => {
      const response = await client.read('/duties');
      expect(response.statusCode).toBe(200);
      return response.json<{ duties: Array<{ projectId: string }> }>().duties.map(({ projectId }) => projectId).sort();
    };
    expect(await dutyProjects(alice)).toEqual([aliceId]);
    expect(await dutyProjects(bob)).toEqual([bobId]);
    const scopedReads = [project + '/systems', project + '/deploy-targets', '/employees/' + aliceEmployeeId + '/connections'];
    for (const view of scopedReads) {
      expect((await alice.read(view)).statusCode).toBe(200);
      expect((await bob.read(view)).statusCode).toBe(404);
    }

    expect((await bob.read('/auth/me')).json().features).toMatchObject({ projectMembers: true, projectIntegrations: true });
    expect((await bob.read(ownProject + '/members')).json().members).toMatchObject([{ userId: bob.userId, role: 'owner' }]);
    expect((await bob.read(ownProject + '/integrations/catalog')).json().connections).toEqual([
      { connectionRef: 'team-code', type: 'github', label: bobId },
    ]);

    const managementViews = [project + '/members', project + '/integrations/catalog'];
    for (const view of managementViews) expect((await bob.read(view)).statusCode).toBe(404);
    const initial = (await alice.read(project + '/members')).json();
    const grant = await alice.write('PUT', project + '/members/' + bob.userId, { role: 'member', expectedVersion: initial.version }, 'grant-member');
    expect(grant.statusCode, grant.body).toBe(200);
    expect((await bob.read('/projects')).json().projects.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining([aliceId, bobId]));
    expect(await dutyProjects(bob)).toEqual([aliceId, bobId].sort());
    for (const view of scopedReads) expect((await bob.read(view)).statusCode).toBe(200);
    for (const view of managementViews) expect((await bob.read(view)).statusCode).toBe(403);
    const team = (await alice.read(project + '/members')).json();
    const promote = await bob.write('PUT', project + '/members/' + bob.userId, { role: 'owner', expectedVersion: team.version }, 'self-promote');
    expect(promote.statusCode).toBe(403);
    expect((await alice.read(project + '/members')).json()).toEqual(team);
    const bind = await bob.write('PUT', project + '/integrations/wps', { expectedVersion: 0, connectionRef: 'team-wps' }, 'bind-as-member');
    expect(bind.statusCode).toBe(403);
    expect(catalog.mock.calls.map(([projectId]) => projectId)).toEqual([bobId]);
    expect(verify).not.toHaveBeenCalled();
    expect(writeBinding).not.toHaveBeenCalled();

    const decide = vi.spyOn(server.cp, 'decideProposal');
    for (const client of [alice, bob]) {
      expect((await client.write('POST', '/triggers', {}, 'legacy-trigger')).statusCode).toBe(404);
      expect((await client.read('/proposals')).statusCode).toBe(404);
      const decision = await client.write('POST', '/sessions/proposal-id/proposal/decision', { expectedVersion: 1, decision: 'reject' }, 'decline');
      expect(decision.statusCode).toBe(404);
    }
    expect(decide).not.toHaveBeenCalled();
  } finally {
    await server.release();
    removeTestDir(dir);
  }
});

it('tells each member who can handle a pending gate, why they cannot, and since when (T13)', async () => {
  const pair = openPair();
  const { dir, server } = pair;
  try {
    const { alice, bob, path, project } = await openGate(pair, 'attention');
    const mine = (await alice.read(path)).json();
    const gate = mine.session.gates.find((item: { state: string }) => item.state === 'pending');
    expect(mine.handling).toMatchObject({ kind: 'gate', actionableByMe: false, reason: 'initiator_cannot_approve',
      handlers: [{ userId: bob.userId, role: 'approver' }] });
    expect(Date.parse(mine.handling.since)).toBe(Date.parse(server.cp.store.database.get<{ created_at: string }>('SELECT created_at FROM gates WHERE id=?', gate.id)!.created_at));
    expect((await bob.read(path)).json().handling).toMatchObject({ kind: 'gate', actionableByMe: true });
    expect((await bob.read(path)).json().handling.reason).toBeUndefined();
    expect(mine.p1Features.canRemind).toBe(false);
    const inbox = (await alice.read('/overview')).json().sessions.inbox;
    expect(inbox.find((item: { id: string }) => item.id === mine.task.id).handling).toEqual(mine.handling);

    const next = (await alice.read(project + '/members')).json();
    expect((await alice.write('PUT', project + '/members/' + bob.userId, { role: 'viewer', expectedVersion: next.version }, 'viewer')).statusCode).toBe(200);
    expect((await alice.read(path)).json().handling.handlers).toEqual([]);
    expect((await bob.read(path)).json().handling).toMatchObject({ actionableByMe: false, reason: 'role_required' });
    expect((await alice.write('POST', path + '/attention/remind', {}, 'no-wps')).statusCode).toBe(404);
  } finally {
    await server.release();
    removeTestDir(dir);
  }
});

it('reminds handlers with a verified WPS identity once per wait and sends only platform text (T14)', async () => {
  const bindings = new Map<string, P1IntegrationBindingRecord>();
  const key = (target: P1IntegrationTarget) => target.projectId + ':' + target.kind + ':' + (target.kind === 'wps_member' ? target.userId : '');
  const port: ProjectIntegrationPort = {
    async catalog() { return []; }, async verify() { return null; },
    readBinding: (_db, target) => bindings.get(key(target)) ?? null,
    writeBinding: () => 'applied',
  };
  const pair = openPair(port);
  const { dir, server } = pair;
  try {
    const { alice, bob, path, projectId } = await openGate(pair, 'remind');
    const checkedAt = '2027-01-01T00:00:00.000Z';
    bindings.set(key({ projectId, kind: 'wps' }), { target: { projectId, kind: 'wps' },
      view: { state: 'ready', version: 1, checkedAt, connectionRef: 'wps-conn', tenantId: 'tenant-1' } });
    bindings.set(key({ projectId, kind: 'wps_member', userId: bob.userId }), { target: { projectId, kind: 'wps_member', userId: bob.userId },
      view: { state: 'verified', version: 1, checkedAt, userId: bob.userId, tenantId: 'tenant-1', wpsUserId: 'wps-bob' }, wpsBindingVersion: 1 });
    expect((await alice.read(path)).json().p1Features.canRemind).toBe(true);
    expect((await bob.read(path)).json().p1Features.canRemind).toBe(false);

    const first = await alice.write('POST', path + '/attention/remind', {}, 'remind-1');
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ recipients: 1, deduplicated: false });
    const again = await alice.write('POST', path + '/attention/remind', {}, 'remind-2');
    expect(again.json()).toMatchObject({ recipients: 1, deduplicated: true });
    expect((await bob.write('POST', path + '/attention/remind', {}, 'remind-bob')).statusCode).toBe(422);
    const rows = server.cp.store.database.all<{ payload_json: string; target_json: string }>("SELECT payload_json, target_json FROM outbox WHERE kind='attention.remind'");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.target_json)).toEqual({ tenantId: 'tenant-1', wpsUserId: 'wps-bob' });
    expect(rows[0]!.payload_json).not.toContain('修复健康检查');
    await server.scheduler.tick(new Date());
    const wps = server.wpsClient as FakeWpsClient;
    expect(wps.userCards.map((item) => item.wpsUserId)).toEqual(['wps-bob']);
    expect(server.cp.store.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action='p1.attention_remind'")).toEqual({ n: 1 });
  } finally {
    await server.release();
    removeTestDir(dir);
  }
});

it('binds WPS for a project and its members over HTTP with the built-in port, then reminds through it', async () => {
  const client = { tenant: async () => 'tenant-1', activeUserEmail: async (id: string) => ({ 'wps-bob': 'bob@example.test', 'wps-other': 'other@example.test' } as Record<string, string>)[id] };
  let port: WpsIntegrationPort | undefined;
  const pair = openPair({
    catalog: (projectId) => port!.catalog(projectId), verify: (probe, signal) => port!.verify(probe, signal),
    readBinding: (db, target) => (port ??= new WpsIntegrationPort(db, client)).readBinding(db, target),
    writeBinding: (db, binding, version) => (port ??= new WpsIntegrationPort(db, client)).writeBinding(db, binding, version),
  });
  const { dir, server } = pair;
  try {
    port = new WpsIntegrationPort(server.cp.store.database, client);
    const { alice, bob, path, projectId } = await openGate(pair, 'wps-port');
    const base = `/projects/${projectId}/integrations/wps`;
    server.cp.store.database.run('INSERT INTO auth_directory_emails(user_id,email) VALUES (?,?)', bob.userId, 'bob@example.test');
    const project = await alice.write('PUT', base, { connectionRef: 'wps-official', expectedVersion: 0 }, 'wps-bind');
    expect(project.statusCode, project.body).toBe(200);
    expect((await alice.write('PUT', `${base}/members/${bob.userId}`, { wpsUserId: 'wps-nobody', expectedVersion: 0 }, 'wps-bad')).statusCode).not.toBe(200);
    // 在职但属于别人的 WPS 账号不能绑定给 bob。
    expect((await alice.write('PUT', `${base}/members/${bob.userId}`, { wpsUserId: 'wps-other', expectedVersion: 0 }, 'wps-other')).statusCode).not.toBe(200);
    const member = await alice.write('PUT', `${base}/members/${bob.userId}`, { wpsUserId: 'wps-bob', expectedVersion: 0 }, 'wps-member');
    expect(member.statusCode, member.body).toBe(200);
    expect((await alice.read(path)).json().p1Features.canRemind).toBe(true);
    expect((await alice.write('POST', path + '/attention/remind', {}, 'remind')).json()).toMatchObject({ recipients: 1 });
  } finally {
    await server.release();
    removeTestDir(dir);
  }
});
