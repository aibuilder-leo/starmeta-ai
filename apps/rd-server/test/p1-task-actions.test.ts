import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DEFAULT_PERSONAL_LIMITS } from '@starmeta-ai/contracts/rd';
import { updatePersonalBudget } from '../src/work-budget';
import { AUTH_SESSION_COOKIE, createAuthService, SqliteAuthRepository } from '../src/auth';
import { openServer } from '../src/boot';
import { buildDshTaskPrompt } from '../src/dsh-coding';
import { createWritableP1 } from '../src/p1/writable';
import type { RetrospectiveRuntime } from '../src/p1/retrospective';
import type { P1HttpOptions } from '../src/p1/http';
import { p1RunAuthority } from '../src/p1/run-authority';
import { p1ActionReadyToResume, p1RetryBinding } from '../src/p1/task-action-binding';
import { FakePublisher } from '../src/publisher';
import { FakeSandboxProvider } from '../src/providers/fake-sandbox';
import { FakeRuntime, RuntimeFailure, type AttemptContext, type RuntimeResult } from '../src/runtime';
import { acknowledgeCloud, hire, removeTestDir } from './helpers';

async function fixture(runtime = new FakeRuntime(), retrospectiveRuntime?: RetrospectiveRuntime) {
  const dir = mkdtempSync(join(tmpdir(), 'rd-p1-task-actions-'));
  const issuer = 'https://id.example.test';
  const origin = 'https://rd.example.test';
  const publisher = new FakePublisher();
  const sandboxProvider = new FakeSandboxProvider({ dataDir: dir });
  const writable = createWritableP1(dir, {
    retrospectiveRuntime,
    redirectUri: new URL('/rd-api/api/auth/callback', origin),
    existingProjectOwners: [{ projectId: 'prj_demo', issuer, sub: 'owner' }],
    auth: repository => createAuthService({ repository, publicOrigin: origin,
      challengeKeys: { activeId: 'c', keys: { c: Buffer.alloc(32, 8) } }, csrfKeys: { activeId: 's', keys: { s: Buffer.alloc(32, 9) } },
      oidc: { async authorize() { throw Error('unexpected login'); }, async exchange() { throw Error('unexpected callback'); } } }),
  });
  let options!: P1HttpOptions;
  const open = () => openServer(dir, { publisher, runtime, sandboxProvider, p1: { ...writable, http(db, cp) {
    options = writable.http(db, cp);
    return options;
  } } });
  let server = open();
  await server.ready;
  const db = server.cp.store.database;
  const id = db.get<{ id: string }>('SELECT id FROM auth_users WHERE sub=?', 'owner')!.id;
  const caller = { kind: 'user' as const, subjectId: id, issuer, traceId: 'test-trace' };
  acknowledgeCloud(server);
  const employee = await hire(server.cp);
  return {
    caller, publisher, sandboxProvider, employee, get server() { return server; }, get actions() { return options.taskActions!; }, get retrospectives() { return options.retrospectives!; },
    start: async (goal: string) => (await options.start!.start(caller,
      { requestId: goal, projectId: 'prj_demo', employeeId: employee.id, goal, workKind: 'code', runnerPref: 'auto' }, goal)).task.id,
    drive: () => options.start!.drain(),
    assign: (id: string, userId: string) => options.memberships.assign(caller, id,
      { userId, expectedVersion: server.cp.store.mustTask(id).version }, 'assign-' + userId),
    reject: (id: string, expectedVersion: number) => server.cp.decide(id, 1,
      { expectedVersion, decision: 'reject', comment: '保留现有行为并补充边界用例' }, 'reject-v1', { caller, decisions: options.decisions }),
    async restart() { await server.release(); server = open(); await server.ready; },
    async close() { await server.release(); removeTestDir(dir); },
  };
}

class TransientFailure extends FakeRuntime {
  private failed = false;
  override async run(ctx: AttemptContext): Promise<RuntimeResult> {
    if (ctx.nodeType === 'execute' && !this.failed) {
      this.failed = true;
      throw new RuntimeFailure('runtime_model_upstream');
    }
    return super.run(ctx);
  }
}

it('recovers a transient failure once through the bound P1 retry and attributes it to the scheduler', async () => {
  const f = await fixture(new TransientFailure());
  try {
    const { cp, scheduler } = f.server;
    const { store } = cp, { database: db } = store;
    const id = await f.start('自动恢复模型暂时不可用');
    await f.drive();
    const failed = store.mustTask(id);
    expect(failed.state).toBe('failed');
    expect(JSON.parse(failed.failure_json!)).toMatchObject({ code: 'runtime_model_upstream' });
    const previous = store.listRuns(id).at(-1)!;
    const now = new Date(Date.parse(failed.updated_at) + 60_000);
    expect(await cp.autoRetryFailedP1(now)).toBe(0);
    await scheduler.tick(new Date(Date.parse(failed.updated_at) + 1_000));
    expect(store.listRuns(id)).toHaveLength(1);
    await scheduler.tick(now);
    await scheduler.tick(now);
    expect(store.listRuns(id)).toHaveLength(2);
    const run = store.listRuns(id).at(-1)!;
    expect(p1RetryBinding(db, id, run.id)).toMatchObject({ sourceRunId: previous.id, actor: { subjectId: f.caller.subjectId } });
    p1RunAuthority(db, id, run.id);
    expect(JSON.parse(store.mustTask(id).budget_json).humanRetries).toBe(1);
    expect(db.all("SELECT actor_kind,actor_subject_id FROM audit_log WHERE task_id=? AND action='task.retry'", id))
      .toEqual([{ actor_kind: 'service', actor_subject_id: 'scheduler' }]);
    await f.actions.drain();
    expect(store.mustTask(id).state).toBe('review');
  } finally { await f.close(); }
}, 90_000);

it('leaves invalid deliveries, fences and unauthorized runs for a human even with a retryable flag', async () => {
  const f = await fixture(new TransientFailure());
  try {
    const { cp, scheduler } = f.server;
    const { store } = cp, { database: db } = store;
    const id = await f.start('交付失败需要人工核对');
    await f.drive();
    expect(store.mustTask(id).state).toBe('failed');
    for (const code of ['validation', 'fenced']) {
      db.run("UPDATE tasks SET failure_json=json_set(failure_json,'$.code',?) WHERE id=?", code, id);
      await scheduler.tick(new Date(Date.now() + 60_000));
      expect(store.listRuns(id)).toHaveLength(1);
    }
    db.run("UPDATE tasks SET failure_json=json_set(failure_json,'$.code','runtime_model_upstream'), lease_epoch=lease_epoch+1 WHERE id=?", id);
    await scheduler.tick(new Date(Date.now() + 60_000));
    expect(store.listRuns(id)).toHaveLength(1);
    expect(JSON.parse(store.mustTask(id).budget_json).humanRetries).toBe(0);
    expect(db.all('SELECT run_id FROM p1_task_actions WHERE task_id=?', id)).toEqual([]);
  } finally { await f.close(); }
}, 90_000);

it('learns once after real terminal verification failure, not per auto retry, and preserves the failed review after manual recovery', async () => {
  const prompts: string[] = [];
  const f = await fixture(new FakeRuntime(), { async run({ prompt }) {
    prompts.push(prompt);
    const data = JSON.parse(prompt.split('\n')[1]!) as { facts: Array<{ref:string; failed:boolean}> };
    const ref = data.facts.find(item=>item.failed)!.ref;
    return JSON.stringify({ analysis: { category:'verification', symptom:'必需测试未通过',possibleCause:'应核对断言与实现',confidence:0.85,evidence:[ref],hypothesis:null },
      lessons:[{ text:'必需测试失败时先检查实际断言与预期',scope:'project',category:'execution',confidence:0.85,basis:'supported_prevention',evidence:[ref],futureValue:{score:0.9,why:'通用回归策略'},conflictsWith:null }] });
  } });
  try {
    const db = f.server.cp.store.database;
    db.run("UPDATE projects SET settings_json=json_set(settings_json,'$.retrospective',json(?)) WHERE id='prj_demo'", JSON.stringify({enabled:true,enabledAt:'2020-01-01T00:00:00.000Z'}));
    const id = await f.start('失败复盘集成测试');
    db.run("UPDATE tasks SET budget_json=json_set(budget_json,'$.maxVerifyFails',2) WHERE id=?", id);
    f.sandboxProvider.setReplay({ 'node test/check.mjs': { exitCode: 1, stdout: ['STARMATE_RESULT passed=0 failed=1'] } });
    await f.drive();
    const failed = f.server.cp.store.mustTask(id);
    expect(failed.state).toBe('failed');
    expect(db.get<{n:number}>("SELECT COUNT(*) AS n FROM run_events WHERE task_id=? AND type='verify.finished'",id)?.n).toBeGreaterThanOrEqual(2);
    expect(db.all("SELECT event_id FROM p1_domain_events WHERE task_id=? AND kind='task.failed'",id)).toHaveLength(1);
    expect(db.get('SELECT COUNT(*) AS n FROM reviews WHERE task_id=?',id)).toEqual({n:0});
    await expect.poll(async()=>{
      f.retrospectives.enqueue(); await f.retrospectives.drain();
      return f.server.cp.getSession(id).session.failureRetrospectives[0]?.state;
    },{timeout:10_000}).toBe('succeeded');
    expect(prompts).toHaveLength(1);
    expect(f.server.cp.getSession(id).session.failureRetrospectives[0]).toMatchObject({proposedCount:1});
    expect(db.get('SELECT state FROM memories WHERE source_session_id=?',id)).toEqual({state:'proposed'});
    f.sandboxProvider.setReplay({});
    const retry = f.actions.retry(f.caller,id,{expectedVersion:failed.version},'failure-retry');
    await f.actions.drain(retry.operationId);
    expect(f.server.cp.getSession(id).task.state).toBe('review');
    expect(f.server.cp.getSession(id).session.failureRetrospectives).toHaveLength(1);
  } finally { await f.close(); }
},120_000);

class ClarifyingRuntime extends FakeRuntime {
  continuationPrompt: string | undefined;

  override async run(ctx: AttemptContext): Promise<RuntimeResult> {
    if (ctx.nodeType === 'understand' && !ctx.snapshot.answers.length) return { type: 'ask',
      questions: ['format', 'country', 'scope'].map(id => ({ id, prompt: id, noAssume: true,
        options: [{ id: 'yes', label: '确认' }, { id: 'no', label: '更改' }] })) };
    if (ctx.nodeType === 'understand' && ctx.snapshot.answers.length) this.continuationPrompt = buildDshTaskPrompt(ctx);
    return super.run(ctx);
  }
}

it('answers all current questions once, keeps the run and recovers the committed continuation after restart', async () => {
  const runtime = new ClarifyingRuntime();
  const f = await fixture(runtime);
  try {
    const id = await f.start('确认三个需求');
    await f.drive();
    const task = f.server.cp.store.mustTask(id);
    const runId = f.server.cp.store.openRun(id).id;
    expect(task.wait_reason).toBe('question');
    f.actions.timeoutQuestions(new Date(Date.now() + 60_000), 1);
    expect(f.server.cp.store.mustTask(id).wait_reason).toBe('question');
    const answers = [
      { questionId: 'format', optionId: 'yes' },
      { questionId: 'country', optionId: 'yes' },
      { questionId: 'scope', text: '只覆盖当前项目' },
    ];
    const payload = { expectedVersion: task.version, answers };
    expect(() => f.actions.answer(f.caller, id, { ...payload, answers: [...answers.slice(0, 2),
      { questionId: 'scope', text: '字'.repeat(501) }] }, 'oversized')).toThrow('回答格式无效');
    expect(() => f.actions.answer(f.caller, id, { ...payload, answers: answers.slice(1) }, 'incomplete')).toThrow();
    expect(() => f.actions.answer(f.caller, id, { ...payload, answers: [answers[0]!, answers[0]!, answers[2]!] }, 'duplicate')).toThrow();
    const receipt = f.actions.answer(f.caller, id, payload, 'answer');
    expect(receipt.runId).toBe(runId);
    expect(f.actions.answer(f.caller, id, payload, 'answer')).toEqual(receipt);
    expect(() => f.actions.answer(f.caller, id, { ...payload, answers: [{ questionId: 'format', optionId: 'no' }, ...answers.slice(1)] }, 'answer')).toThrow();
    const db = f.server.cp.store.database;
    db.run("UPDATE p1_project_members SET role='viewer' WHERE project_id='prj_demo' AND user_id=?", f.caller.subjectId);
    expect(() => f.actions.answer(f.caller, id, payload, 'answer')).toThrow();
    expect(f.publisher.size).toBe(0);
    db.run("UPDATE p1_project_members SET role='owner' WHERE project_id='prj_demo' AND user_id=?", f.caller.subjectId);
    expect(p1ActionReadyToResume(f.server.cp.store.database, id, runId)).toBe(true);
    expect(runtime.continuationPrompt).toBeUndefined();
    await f.restart();
    await f.actions.drain(receipt.operationId);
    expect(runtime.continuationPrompt).toMatch(/"questionId": "scope",\s*"text": "只覆盖当前项目",\s*"source": "untrusted_question_answer"/);
    const audit = f.server.cp.store.listAudit(id);
    expect(audit.filter(row => row.action === 'task.answer').map(row => row.summary)).toEqual(['已用文字回答']);
    expect(JSON.stringify([audit, f.server.cp.store.eventsAfter(id, 0)])).not.toContain('只覆盖当前项目');
    expect(f.server.cp.getSession(id).task.state).toBe('review');
    expect(f.server.cp.store.listRuns(id)).toHaveLength(1);
    expect(f.publisher.size).toBe(1);
  } finally { await f.close(); }
}, 120_000);
it('keeps a legacy failed v2 task retryable through the P1 workbench', async () => {
  const f = await fixture();
  try {
    const created = await f.server.cp.createSession({ requestId: 'legacy-retry', goal: '历史任务重试', projectId: 'prj_demo',
      employeeId: f.employee.id, workKind: 'code', runnerPref: 'local' }, 'legacy-retry');
    const id = created.body.task.id;
    const db = f.server.cp.store.database;
    const run = f.server.cp.store.listRuns(id).at(-1)!;
    const endedAt = new Date().toISOString();
    db.run('UPDATE runs SET status=\'failed\', ended_at=?, end_reason=? WHERE id=?', endedAt, 'runtime_model_upstream', run.id);
    f.server.cp.store.systemPatch(id, { state: 'failed', wait_reason: null, stopping: 0,
      failure_json: JSON.stringify({ code: 'runtime_model_upstream', message: '模型服务调用失败；请检查模型连接与授权配置', retryable: true, recoveryAction: 'retry', checkpoint: 'understand' }) });
    const token = randomBytes(32).toString('base64url');
    new SqliteAuthRepository(db).issueSession({ issuer: f.caller.issuer, sub: 'owner', displayName: 'Owner' }, f.caller.subjectId, {
      tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 's', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }, undefined, new Date().toISOString());
    const cookie = AUTH_SESSION_COOKIE + '=' + token;
    const url = '/rd-api/api/sessions/' + id;
    const before = await f.server.app.inject({ url, headers: { cookie } });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ allowedActions: expect.arrayContaining(['retry']), p1Features: { canRetry: true } });
    const me = await f.server.app.inject({ url: '/rd-api/api/auth/me', headers: { cookie } });
    const retried = await f.server.app.inject({ method: 'POST', url: url + '/retry', headers: {
      cookie, origin: 'https://rd.example.test', 'x-csrf-token': me.json().csrfToken, 'idempotency-key': 'legacy-retry-action',
    }, payload: { expectedVersion: before.json().task.version } });
    expect(retried.statusCode, retried.body).toBe(200);
    expect(retried.json().timeline.some((event: { type: string }) => event.type === 'session.recovered')).toBe(true);
    expect(f.server.cp.store.listRuns(id)).toHaveLength(2);
  } finally { await f.close(); }
}, 120_000);

it('returns 403 for an ordinary member and allows the same member to answer after assignment', async () => {
  const f = await fixture(new ClarifyingRuntime());
  try {
    const id = await f.start('明确交付范围');
    await f.drive();
    const db = f.server.cp.store.database;
    const memberId = 'ordinary-member';
    const token = randomBytes(32).toString('base64url');
    new SqliteAuthRepository(db).issueSession({ issuer: f.caller.issuer, sub: memberId, displayName: '项目成员' }, memberId, {
      tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 's', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }, undefined, new Date().toISOString());
    db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_demo',?,'member')", memberId);
    const cookie = AUTH_SESSION_COOKIE + '=' + token;
    const me = await f.server.app.inject({ url: '/rd-api/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const headers = { cookie, origin: 'https://rd.example.test', 'x-csrf-token': me.json().csrfToken, 'idempotency-key': 'member-answer' };
    const taskUrl = '/rd-api/api/sessions/' + id;
    const answers = [{ questionId: 'format', optionId: 'yes' }, { questionId: 'country', optionId: 'no' },
      { questionId: 'scope', text: '仅处理当前项目' }];
    const task = f.server.cp.store.mustTask(id);
    const before = await f.server.app.inject({ url: taskUrl, headers: { cookie } });
    expect(before.statusCode).toBe(200);
    expect(before.json().p1Features.canAnswer).toBe(false);
    const post = (expectedVersion: number) => f.server.app.inject({ method: 'POST', url: taskUrl + '/answers', headers,
      payload: { expectedVersion, answers } });
    const denied = await post(task.version);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('forbidden');
    expect(f.server.cp.store.mustTask(id)).toMatchObject({ version: task.version, wait_reason: 'question' });
    expect(f.server.cp.store.answers(id)).toEqual([]);
    const assigned = f.assign(id, memberId);
    const after = await f.server.app.inject({ url: taskUrl, headers: { cookie } });
    expect(after.json().p1Features.canAnswer).toBe(true);
    const accepted = await post(assigned.version);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(f.server.cp.store.answers(id)).toEqual(answers);
  } finally { await f.close(); }
}, 120_000);

it('repairs the failed candidate in a newly authorized run on the original work item and publishes one verified result', async () => {
  const f = await fixture();
  try {
    const id = await f.start('修复接口验证');
    const db = f.server.cp.store.database;
    db.run("UPDATE tasks SET budget_json=json_set(budget_json,'$.maxVerifyFails',2) WHERE id=?", id);
    f.sandboxProvider.setReplay({ 'node test/check.mjs': { exitCode: 1, stdout: ['STARMATE_RESULT passed=0 failed=1'] } });
    await f.drive();
    const failed = f.server.cp.store.mustTask(id);
    expect(JSON.parse(failed.failure_json!)).toMatchObject({ code: 'verification_failed', retryable: true });
    const previous = f.server.cp.store.listRuns(id).at(-1)!;
    const failedSha = f.server.cp.store.latestEvidence(id)!.commit_sha;
    db.run("INSERT INTO auth_users(id,issuer,sub,display_name) VALUES ('delegate',?,'delegate','Delegate')", f.caller.issuer);
    db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_demo','delegate','member')");
    const assigned = f.assign(id, 'delegate');
    const delegate = { ...f.caller, subjectId: 'delegate' };
    const original = f.actions.retry(delegate, id, { expectedVersion: assigned.version }, 'delegate-retry');
    expect(p1RetryBinding(db, id, original.runId)).toMatchObject({ sourceRunId: previous.id, actor: { subjectId: 'delegate' } });
    f.assign(id, f.caller.subjectId);
    await f.actions.drain(original.operationId);
    const withdrawn = f.server.cp.store.mustTask(id);
    expect(JSON.parse(withdrawn.failure_json!)).toMatchObject({ code: 'authorization_revoked', retryable: true });
    expect(f.server.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
    const request = { expectedVersion: withdrawn.version };
    const retry = f.actions.retry(f.caller, id, request, 'retry');
    expect(f.actions.retry(f.caller, id, request, 'retry')).toEqual(retry);
    expect(() => f.actions.retry(f.caller, id, request, 'second')).toThrow();
    expect(p1RetryBinding(db, id, retry.runId)).toMatchObject({ sourceRunId: original.runId, actor: { subjectId: f.caller.subjectId } });
    expect(() => p1RunAuthority(db, id, retry.runId)).not.toThrow();
    f.sandboxProvider.setReplay({});
    await f.restart();
    await f.actions.drain(retry.operationId);
    const view = f.server.cp.getSession(id);
    expect(view.task.state, f.server.cp.store.mustTask(id).failure_json ?? undefined).toBe('review');
    expect(view.evidence!.commitSha).not.toBe(failedSha);
    expect(view.mr!.sha).toBe(view.evidence!.commitSha);
    expect(f.server.cp.store.v3.sandboxesForTask(id).filter(s => s.purpose === 'verify' && s.state === 'released')).toHaveLength(3);
    expect(f.server.cp.store.listRuns(id)).toHaveLength(3);
    expect(f.publisher.size).toBe(1);
  } finally { await f.close(); }
}, 120_000);

it('continues an assumable question read-only and requires the platform confirmation before editing', async () => {
  const f = await fixture();
  try {
    const id = await f.start('【需要澄清】修正导出范围');
    await f.drive();
    f.actions.timeoutQuestions(new Date(Date.now() + 60_000), 1);
    expect(f.server.cp.store.mustTask(id).read_only_reason).toBe('question_timeout');
    await f.actions.drain();
    const current = f.server.cp.store.mustTask(id);
    const question = f.server.cp.getSession(id).questions[0]!;
    expect(question.id).toBe('q_confirm_assumptions');
    expect(f.publisher.size).toBe(0);
    f.actions.timeoutQuestions(new Date(Date.now() + 3_600_000), 1);
    expect(f.server.cp.store.mustTask(id).wait_reason).toBe('question');
    const receipt = f.actions.answer(f.caller, id, { expectedVersion: current.version,
      answers: [{ questionId: question.id, optionId: 'confirm' }] }, 'confirm');
    await f.actions.drain(receipt.operationId);
    expect(f.server.cp.store.mustTask(id).read_only_reason).toBeNull();
    expect(f.server.cp.getSession(id).task.state).toBe('review');
  } finally { await f.close(); }
}, 120_000);

it('retains the rejected delivery, PR and current rework version across a failed verification and a manual retry', async () => {
  const f = await fixture();
  try {
    const id = await f.start('根据测试修订交付');
    await f.drive();
    const v1 = f.server.cp.getSession(id);
    const db = f.server.cp.store.database;
    db.run("UPDATE tasks SET budget_json=json_set(budget_json,'$.maxVerifyFails',1) WHERE id=?", id);
    f.sandboxProvider.setReplay({ 'node test/check.mjs': { exitCode: 1, stdout: ['STARMATE_RESULT passed=0 failed=1'] } });
    await f.reject(id, v1.task.version);
    const failed = f.server.cp.store.mustTask(id);
    expect(failed.state, failed.failure_json ?? undefined).toBe('failed');
    const failedSha = f.server.cp.store.latestEvidence(id)!.commit_sha;
    f.sandboxProvider.setReplay({});
    const retry = f.actions.retry(f.caller, id, { expectedVersion: failed.version }, 'retry-rework');
    await f.actions.drain(retry.operationId);
    const v2 = f.server.cp.getSession(id);
    expect(v2.task.state, f.server.cp.store.mustTask(id).failure_json ?? undefined).toBe('review');
    expect(v2.evidence!.commitSha).not.toBe(failedSha);
    expect(v2.mr).toMatchObject({ iid: v1.mr!.iid, sha: v2.evidence!.commitSha });
    expect(v2.deliveries.map(d => d.version)).toEqual([2, 1]);
    expect(f.publisher.size).toBe(1);
    expect(() => p1RunAuthority(db, id, retry.runId)).not.toThrow();
  } finally { await f.close(); }
}, 120_000);

it('checks the current weekly allowance before dispatch or retry without consuming a retry on refusal', async () => {
  const f = await fixture(new TransientFailure());
  try {
    const { cp, scheduler } = f.server;
    const id = await f.start('核对近七天工时');
    await f.drive();
    const prior = JSON.parse(cp.store.mustTask(id).budget_json);
    const hour = 3_600_000;
    const failed = cp.store.systemPatch(id, { budget_json: JSON.stringify({ ...prior, spentMs: hour }) });
    const change = (expectedVersion: number, weeklyWallMs: number) => updatePersonalBudget(cp.store, f.caller.subjectId,
      { expectedVersion, confirmed: true, limits: { ...DEFAULT_PERSONAL_LIMITS, weeklyWallMs } }, null);
    change(0, hour);
    const now = new Date(Date.parse(failed.updated_at) + 60_000);
    await scheduler.tick(now);
    expect(() => f.actions.retry(f.caller, id, { expectedVersion: failed.version }, 'denied')).toThrow('近 7 天');
    await expect(f.start('已到周上限')).rejects.toThrow('近 7 天');
    expect(cp.store.listRuns(id)).toHaveLength(1);
    expect(JSON.parse(cp.store.mustTask(id).budget_json).humanRetries).toBe(0);
    change(1, 2 * hour);
    await scheduler.tick(new Date(+now + 60_000));
    await f.actions.drain();
    expect(cp.store.listRuns(id)).toHaveLength(2);
    expect(cp.store.mustTask(id).state).toBe('review');
  } finally { await f.close(); }
}, 90_000);

it('uses the responsible account budget on dispatch and only changes an existing task through its own edit', async () => {
  const timeouts: Array<number | undefined> = [];
  class Recorded extends TransientFailure {
    override run(ctx: AttemptContext) { timeouts.push(ctx.attemptTimeoutMs); return super.run(ctx); }
  }
  const f = await fixture(new Recorded());
  try {
    const sign = async (sub: string) => {
      const token = randomBytes(32).toString('base64url');
      new SqliteAuthRepository(f.server.cp.store.database).issueSession({ issuer: f.caller.issuer, sub, displayName: sub }, sub, {
        tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 's', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }, undefined, new Date().toISOString());
      const cookie = AUTH_SESSION_COOKIE + '=' + token;
      const read = (path: string) => f.server.app.inject({ url: '/rd-api/api' + path, headers: { cookie } });
      const me = await read('/auth/me');
      const write = (path: string, payload: object) => f.server.app.inject({ method: 'PUT', url: '/rd-api/api' + path, payload,
        headers: { cookie, origin: 'https://rd.example.test', 'x-csrf-token': me.json().csrfToken, 'idempotency-key': randomBytes(16).toString('hex') } });
      return { read, write };
    };
    const owner = await sign('owner'), peer = await sign('peer');
    const account = '/me/budget';
    const defaults = (await owner.read(account)).json();
    expect(defaults).toMatchObject({ version: 0, limits: { maxWallMs: 7_200_000, attemptTimeoutMs: null } });
    const limits = { maxWallMs: 9_000_000, attemptTimeoutMs: 24 * 60_000, weeklyWallMs: 36_000_000, maxConcurrentWorkItems: 1 };
    const request = { expectedVersion: 0, limits, confirmed: true };
    expect((await owner.write(account, { ...request, owner: 'peer' })).statusCode).toBe(400);
    expect((await owner.write(account, request)).json()).toMatchObject({ version: 1, limits });
    expect((await owner.write(account, request)).statusCode).toBe(409);
    expect((await peer.read(account)).json()).toEqual(defaults);
    await f.restart();
    expect((await owner.read(account)).json().limits).toEqual(limits);
    const id = await f.start('独立调整任务执行时长');
    await expect(f.start('不可超出本人并发上限')).rejects.toThrow('并发上限');
    await f.drive();
    const url = '/sessions/' + id + '/budget';
    const before = (await owner.read(url)).json();
    expect(before).toMatchObject({ id, reason: null, maxWallMs: limits.maxWallMs, attemptTimeoutMs: limits.attemptTimeoutMs });
    expect(timeouts).toEqual([limits.attemptTimeoutMs, limits.attemptTimeoutMs]);
    const { store } = f.server.cp;
    const previous = JSON.parse(store.mustTask(id).budget_json);
    expect(previous.spentMs).toBeGreaterThan(0);
    expect((await owner.read(account)).json().usage).toEqual([{ employeeId: f.employee.id, active: 0, spentMs: previous.spentMs }]);
    expect((await owner.write(account, { ...request, expectedVersion: 1, limits: defaults.limits })).statusCode).toBe(200);
    expect((await owner.read(url)).json()).toEqual(before);
    const change = { expectedVersion: before.version, confirmed: true, limits: { maxWallMs: 10_800_000, attemptTimeoutMs: 30 * 60_000 } };
    store.database.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_demo','peer','owner')");
    expect((await peer.read(url)).statusCode).toBe(403);
    expect((await peer.write(url, change)).statusCode).toBe(403);
    expect((await peer.read(account)).json().usage).toEqual([]);
    expect((await owner.write(url, { ...change, limits: { ...change.limits, spentMs: 0 } })).statusCode).toBe(400);
    const after = await owner.write(url, change);
    expect(after.json(), after.body).toMatchObject(change.limits);
    expect((await owner.write(url, change)).statusCode).toBe(409);
    expect(JSON.parse(store.mustTask(id).budget_json)).toEqual({ ...previous, ...change.limits });
    expect(store.database.all("SELECT actor_subject_id,target_version FROM audit_log WHERE task_id=? AND action='task.budget_changed'", id))
      .toEqual([{ actor_subject_id: f.caller.subjectId, target_version: after.json().version }]);
    expect(store.listRuns(id)).toHaveLength(1);
    expect((await owner.read(account)).json().limits).toEqual(defaults.limits);
    const retry = f.actions.retry(f.caller, id, { expectedVersion: after.json().version }, 'budget-retry');
    await f.actions.drain(retry.operationId);
    expect(timeouts.slice(2)).toEqual([change.limits.attemptTimeoutMs]);
    expect(store.mustTask(id).state).toBe('review');
    expect((await owner.read(url)).json().reason).toBeTruthy();
  } finally { await f.close(); }
}, 60_000);
