import { fixtureConfirmation } from '../scripts/fixture-confirmation';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CallerContext, CreateEmployeeV3Body, DeliveryEventV1, ExecutionReceipt, ExecutionResults, requestHash, type ExecutionCommand } from '@starmeta-ai/contracts/rd';
import { migrateAuth } from '../src/auth/repository';
import { openServer } from '../src/boot';
import type { Db } from '../src/db';
import { migrateProjectAccess, recordP1Audit, SqliteProjectAccess } from '../src/p1/project-access';
import { migrateP1DeliveryDecisions, P1DeliveryDecisions, reworkBinding } from '../src/p1/delivery-decisions';
import { type ExecutionPort, UnregisteredExecutionOperation } from '../src/p1/ports';
import { createReworkExecution } from '../src/p1/rework-execution';
import { createWritableP1 } from '../src/p1/writable';
import { p1AuthConfigFromEnv } from '../src/p1/preview-auth-config';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

const shared = JSON.parse(readFileSync(new URL('../../../packages/contracts/test/fixtures/rd-p1-contract-fixtures.json', import.meta.url), 'utf8')) as {
  callers: Record<'owner' | 'approver' | 'member' | 'viewer' | 'outside', unknown>;
};
const callers = {
  owner: CallerContext.parse(shared.callers.owner), approver: CallerContext.parse(shared.callers.approver),
  member: CallerContext.parse(shared.callers.member), viewer: CallerContext.parse(shared.callers.viewer),
  outside: CallerContext.parse(shared.callers.outside),
};
const at = '2026-12-01T10:00:00.000Z';
const reason = ' 请补充边界测试。保留操作者原话。 ';
const options = { audit: recordP1Audit, now: () => at };

async function setup<T>(run: (opened: ReturnType<typeof tempServer>, task: { id: string; version: number }, close: () => Promise<void>) => Promise<T>): Promise<T> {
  const opened = tempServer();
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await opened.release();
  }
  acknowledgeCloud(opened);
  try {
    await opened.cp.createEmployee(CreateEmployeeV3Body.parse({
      requestId: 'p1-decision-employee', name: '评审夹具', responsibility: '实现接口',
      skills: ['code'], projectIds: ['prj_demo'],
    }), 'p1-decision-employee');
    const created = await opened.cp.createSession({
      requestId: 'p1-decision-task', goal: '实现一个健康检查接口', projectId: 'prj_demo', workKind: 'code',
      runnerPref: 'auto',
    }, 'p1-decision-task');
    expect(created.body.task.state).toBe('review');
    const db = opened.cp.store.database;
    const task = opened.cp.store.mustTask(created.body.task.id);
    db.tx(() => {
      migrateAuth(db);
      migrateProjectAccess(db);
      migrateP1DeliveryDecisions(db);
      for (const caller of Object.values(callers)) {
        db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', caller.subjectId, caller.issuer, caller.subjectId, caller.subjectId);
      }
      for (const role of ['owner', 'approver', 'member', 'viewer'] as const) {
        db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_demo',?,?)", callers[role].subjectId, role);
      }
      db.run('UPDATE tasks SET responsible_user_id=?,initiator_user_id=? WHERE id=?', callers.member.subjectId, callers.owner.subjectId, task.id);
    });
    return await run(opened, { id: task.id, version: task.version }, close);
  } finally {
    await close();
    removeTestDir(opened.dir);
  }
}

function counts(db: Db) {
  return db.get(`SELECT (SELECT count(*) FROM reviews) reviews,
    (SELECT count(*) FROM p1_delivery_decision_requests) requests,
    (SELECT count(*) FROM p1_domain_events) events,
    (SELECT count(*) FROM p1_rework_commands) commands,
    (SELECT count(*) FROM audit_log WHERE actor_kind='user' AND target_type='delivery') audits`);
}

describe('P1 delivery decisions', () => {
  it('authorizes before replay and persists one decision and one immutable operation (K05–K07)', async () => setup(async (opened, task) => {
    const db = opened.cp.store.database;
    const commentIds = ['comment-v1'];
    const access = new SqliteProjectAccess(db);
    const linkComments = vi.fn((_target: unknown, decisionId: string, ids: string[]) => {
      expect(db.get('SELECT id FROM reviews WHERE id=?', decisionId)).toEqual({ id: decisionId });
      expect(ids).toEqual(commentIds);
    });
    const dispatch = vi.fn(async (command: ExecutionCommand) => {
      // Starting a second transaction succeeds only after the decision committed.
      expect(db.tx(() => counts(db))).toEqual({ reviews: 1, requests: 1, events: 1, commands: 1, audits: 1 });
      expect(command).toMatchObject({ kind: 'rework', taskId: task.id, projectId: 'prj_demo', deliveryVersion: 1,
        actor: { kind: 'user', subjectId: callers.member.subjectId }, payload: { reason, commentIds } });
      return ExecutionReceipt.parse({ operationId: command.operationId, traceId: command.traceId, updatedAt: at, state: 'accepted' });
    });
    const decisions = new P1DeliveryDecisions(db, access, {
      ...options, linkComments, executionPort: { dispatch, reconcile: vi.fn() },
    });
    const decide = (caller: CallerContext, comment = reason) =>
      opened.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment, commentIds }, 'same-key', { caller, decisions });
    await expect(decide(callers.outside)).rejects.toMatchObject({ code: 'not_found' });
    await expect(decide(callers.viewer)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(decide(callers.member, '   ')).rejects.toMatchObject({ code: 'validation' });
    await expect(decide(callers.member, '＠评审夹具 @评审夹具　\u200b')).rejects.toMatchObject({ code: 'validation' });
    await expect(opened.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment: '@评审夹具 ' },
      'legacy-empty-rework')).rejects.toMatchObject({ code: 'validation' });
    await expect(opened.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment: reason, commentIds: ['v12-only'] },
      'batch-one-no-comments', { caller: callers.member, decisions: new P1DeliveryDecisions(db, access, options) })).rejects.toMatchObject({ code: 'validation' });
    expect(counts(db)).toEqual({ reviews: 0, requests: 0, events: 0, commands: 0, audits: 0 });
    const submitted = decide(callers.member);
    const rival = decide(callers.owner);
    await expect(rival).rejects.toMatchObject({ code: 'version_conflict' });
    const first = await submitted;
    expect(first.body.task.state).toBe('waiting');
    expect(first.body.deliveries[0]).toMatchObject({ version: 1, status: 'rejected', reworkComment: reason });
    expect(dispatch).toHaveBeenCalledTimes(1);
    const review = decisions.forTask(task.id)[0]!;
    const command = dispatch.mock.calls[0]![0];
    const binding = reworkBinding(db, command)!;
    const reworkRuns = opened.cp.store.listRuns(task.id).filter(run => run.trigger === 'rework');
    expect(reworkRuns.map(run => run.id)).toEqual([binding.runId]);
    expect(opened.cp.store.mustTask(task.id).lease_epoch).toBe(binding.epoch);
    expect(review).toMatchObject({ deliveryVersion: 1, decision: 'reject', comment: reason,
      decidedBy: callers.member.subjectId, decidedAt: at, reworkState: 'accepted' });
    expect(dispatch.mock.calls[0]?.[0].operationId).toBe(review.operationId);
    expect(linkComments).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: task.id, deliveryVersion: 1 }), review.id, commentIds);
    const event = DeliveryEventV1.parse(JSON.parse(db.get<{ envelope_json: string }>('SELECT envelope_json FROM p1_domain_events')!.envelope_json));
    expect(event).toMatchObject({ kind: 'delivery.rejected', deliveryVersion: 1,
      actor: { kind: 'user', subjectId: callers.member.subjectId }, payload: { decisionId: review.id } });
    expect(JSON.stringify(event)).not.toContain(reason.trim());
    const replay = await decide({ ...callers.member, traceId: 'trace-retry' });
    expect(replay).toEqual(first);
    await expect(decide(callers.member, '不同意见')).rejects.toMatchObject({ code: 'idempotency_conflict' });
    db.run("DELETE FROM p1_project_members WHERE project_id='prj_demo' AND user_id=?", callers.member.subjectId);
    await expect(decide(callers.member)).rejects.toMatchObject({ code: 'not_found' });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(counts(db)).toEqual({ reviews: 1, requests: 1, events: 1, commands: 1, audits: 1 });
  }));

  it('rolls back review, input, state, audit, events and operation when the transaction fails', async () => setup(async (opened, task) => {
    const db = opened.cp.store.database;
    const decisions = new P1DeliveryDecisions(db, new SqliteProjectAccess(db), {
      ...options, audit: (...args) => { recordP1Audit(...args); throw new Error('audit unavailable'); },
    });
    const beforeInputs = opened.cp.store.inputs(task.id);
    const beforeRuns = opened.cp.store.listRuns(task.id);
    const beforeEpoch = opened.cp.store.mustTask(task.id).lease_epoch;
    await expect(opened.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment: reason }, 'rollback',
      { caller: callers.member, decisions })).rejects.toThrow('audit unavailable');
    expect(opened.cp.store.mustTask(task.id)).toMatchObject({ version: task.version, state: 'review', delivery_version: 1 });
    expect(opened.cp.store.inputs(task.id)).toEqual(beforeInputs);
    expect(opened.cp.store.listRuns(task.id)).toEqual(beforeRuns);
    expect(opened.cp.store.mustTask(task.id).lease_epoch).toBe(beforeEpoch);
    expect(counts(db)).toEqual({ reviews: 0, requests: 0, events: 0, commands: 0, audits: 0 });
    expect(opened.cp.store.database.get('SELECT MAX(version) AS version FROM schema_migrations')).toEqual({ version: 10 });
  }));

  it('requires every unchecked condition on the delivered evidence and preserves the decision on replay', async () => setup(async (opened, task) => {
    const db = opened.cp.store.database;
    const decisions = new P1DeliveryDecisions(db, new SqliteProjectAccess(db), options);
    const evidenceId = opened.cp.store.latestEvidence(task.id)!.id;
    const checks = [{ text: '范围', result: 'unverified' }, { text: '单测', result: 'pass' }, { text: '交付', result: 'unverified' }];
    db.run('UPDATE evidence SET checks_json = ? WHERE id = ?', JSON.stringify(checks), evidenceId);
    const decision = { expectedVersion: task.version, decision: 'accept' as const };
    const accept = (manualConfirmation?: { evidenceId: string; checkIndexes: number[] }) =>
      opened.cp.decide(task.id, 1, { ...decision, ...(manualConfirmation ? {manualConfirmation} : {}) },
        'check', { caller: callers.approver, decisions });
    await expect(accept()).rejects.toThrow('逐项核对');
    await expect(accept({ evidenceId: 'older', checkIndexes: [0,2] })).rejects.toThrow('逐项核对');
    await expect(accept({ evidenceId, checkIndexes: [0] })).rejects.toThrow('逐项核对');
    await expect(accept({ evidenceId, checkIndexes: [0,1] })).rejects.toThrow('逐项核对');
    expect(decisions.forTask(task.id)).toHaveLength(0);
    const checked = { evidenceId, checkIndexes: [0,2] };
    const response = await accept(checked);
    expect(response.body.deliveries[0]).toMatchObject({ status: 'accepted', manualConfirmation: checked });
    expect((await accept(checked)).body.task.state).toBe('done');
    await expect(accept({ evidenceId, checkIndexes: [0] })).rejects.toThrow('Idempotency-Key');
    expect(opened.cp.store.eventsAfter(task.id,0).filter(e=>e.type==='delivery.manual_checked')).toHaveLength(1);
  }));

  it('records an acceptance without creating a rework operation', async () => setup(async (opened, task) => {
    const db = opened.cp.store.database;
    const decisions = new P1DeliveryDecisions(db, new SqliteProjectAccess(db), options);
    const body = { expectedVersion: task.version, decision: 'accept' as const };
    const legacyReceipt = { recordedBeforeP1: true };
    opened.cp.store.insertIdem('legacy-accept', requestHash({ op: 'decide', ref: task.id, ...body, deliveryVersion: 1 }));
    opened.cp.store.completeIdem('legacy-accept', 200, legacyReceipt);
    await expect(opened.cp.decide(task.id, 1, { ...body, commentIds: [] }, 'legacy-accept'))
      .resolves.toEqual({ status: 200, body: legacyReceipt });
    const result = await opened.cp.decide(task.id, 1, { ...body, ...fixtureConfirmation(opened.cp.getSession(task.id).evidence) }, 'accept',
      { caller: callers.approver, decisions });
    expect(result.body.task.state).toBe('done');
    expect(decisions.forTask(task.id)[0]).toMatchObject({ decision: 'accept', operationId: null, decidedBy: callers.approver.subjectId });
    expect(db.get('SELECT kind FROM p1_domain_events')).toEqual({ kind: 'delivery.accepted' });
    expect(counts(db)).toEqual({ reviews: 1, requests: 1, events: 1, commands: 0, audits: 1 });
  }));

  it('persists the operation across restarts and reconciles without dispatching twice (K08)', async () => setup(async (opened, task, close) => {
    const db = opened.cp.store.database;
    const decisions = new P1DeliveryDecisions(db, new SqliteProjectAccess(db), options);
    const first = await opened.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment: reason }, 'restart',
      { caller: callers.member, decisions });
    const operationId = decisions.forTask(task.id)[0]!.operationId!;
    await close();
    const restarted = openServer(opened.dir);
    let active: ReturnType<typeof openServer> | undefined = restarted;
    try {
      const db2 = restarted.cp.store.database;
      const delivery = restarted.cp.store.artifacts(task.id).find((artifact) => artifact.kind === 'coding_delivery')!;
      const dispatch = vi.fn(async (_command: ExecutionCommand) => { throw new Error('simulated lost response'); });
      const runId = restarted.cp.store.listRuns(task.id).at(-1)!.id;
      const reconcile = vi.fn(async (id: string) => ExecutionReceipt.parse({
        operationId: id, state: 'succeeded', updatedAt: at, traceId: callers.member.traceId,
        result: { runId, decisionId: decisionsId, deliveryVersion: 2, commitSha: 'c'.repeat(40) },
      }));
      const decisionsId = db2.get<{ decision_id: string }>('SELECT decision_id FROM p1_rework_commands WHERE operation_id=?', operationId)!.decision_id;
      const port: ExecutionPort = { dispatch, reconcile };
      const retry = new P1DeliveryDecisions(db2, new SqliteProjectAccess(db2), { ...options, executionPort: port });
      expect(retry.forTask(task.id)[0]).toMatchObject({ reworkState: 'queued', operationId, comment: reason });
      await retry.drain();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.mock.calls[0]?.[0].operationId).toBe(operationId);
      expect(retry.forTask(task.id)[0]?.reworkState).toBe('unknown');
      await restarted.release();
      active = undefined;

      const second = openServer(opened.dir);
      active = second;
      const db3 = second.cp.store.database;
      const store = second.cp.store;
      const finish = vi.fn((_command: ExecutionCommand, receipt: ExecutionReceipt) => {
        if (receipt.state !== 'succeeded') throw new Error('expected a successful fixture receipt');
        const outcome = ExecutionResults.rework.parse(receipt.result);
        store.putArtifact({ taskId: task.id, deliveryVersion: outcome.deliveryVersion!, kind: 'coding_delivery',
          path: '', sha256: outcome.commitSha!, baseSha: delivery.base_sha, data: JSON.parse(delivery.data_json) });
        store.systemPatch(task.id, { state: 'review', wait_reason: 'review', delivery_version: 2 });
      });
      const recovered = new P1DeliveryDecisions(db3, new SqliteProjectAccess(db3), { ...options, executionPort: port, applyResult: finish });
      await recovered.drain();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith(operationId);
      expect(finish).toHaveBeenCalledTimes(1);
      const succeeded = await reconcile.mock.results[0]!.value;
      recovered.applyExecutionResult(operationId, { ...succeeded, updatedAt: '2026-12-01T10:10:00.000Z' });
      recovered.applyExecutionResult(operationId, { operationId, state: 'running', updatedAt: at, traceId: callers.member.traceId });
      expect(finish).toHaveBeenCalledTimes(1);
      expect(recovered.applyExecutionResult(operationId, {
        operationId, state: 'failed', reasonCode: 'fixture_conflict', updatedAt: at, traceId: callers.member.traceId,
      }).state).toBe('succeeded');
      expect(recovered.forTask(task.id)[0]?.needsReconciliation).toBe(1);
      await recovered.drain();
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(finish).toHaveBeenCalledTimes(1);
      expect(recovered.forTask(task.id)[0]).toMatchObject({
        operationId, reworkState: 'succeeded', comment: reason, needsReconciliation: 0,
      });
      expect(second.cp.getSession(task.id).deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({ version: 1, status: 'rejected', reworkComment: reason }),
        expect.objectContaining({ version: 2, status: 'submitted' }),
      ]));
      const replay = await second.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment: reason }, 'restart',
        { caller: callers.member, decisions: recovered });
      expect(replay).toEqual(first);
      expect(counts(db3)).toEqual({ reviews: 1, requests: 1, events: 1, commands: 1, audits: 1 });
    } finally {
      await active?.release();
    }
  }));

  it.each([true, false])('recovers an operation confirmed absent from the journal with fresh authorization (allowed=%s)', async (allowed) =>
    setup(async (opened, task, close) => {
      const db = opened.cp.store.database;
      const decisions = new P1DeliveryDecisions(db, new SqliteProjectAccess(db), options);
      await opened.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment: reason }, 'pre-registration',
        { caller: callers.member, decisions });
      const operationId = decisions.forTask(task.id)[0]!.operationId!;
      // Crash after committing A's dispatch fence, before the executor's first journal write.
      db.run("UPDATE p1_rework_commands SET state='unknown' WHERE operation_id=?", operationId);
      await close();
      const resumed = openServer(opened.dir);
      try {
        const current = resumed.cp.store.database;
        if (!allowed) current.run("DELETE FROM p1_project_members WHERE project_id='prj_demo' AND user_id=?", callers.member.subjectId);
        const dispatch = vi.fn(async (command: ExecutionCommand) => ExecutionReceipt.parse({
          operationId: command.operationId, traceId: command.traceId, updatedAt: at, state: 'accepted',
        }));
        const reconcile = vi.fn<ExecutionPort['reconcile']>()
          .mockRejectedValueOnce(new Error('unavailable'))
          .mockRejectedValueOnce(new UnregisteredExecutionOperation('wrong-id'))
          .mockRejectedValue(new UnregisteredExecutionOperation(operationId));
        const recovered = new P1DeliveryDecisions(current, new SqliteProjectAccess(current), { ...options, executionPort: { dispatch, reconcile } });
        await recovered.drain();
        await recovered.drain();
        expect(dispatch).not.toHaveBeenCalled();
        await recovered.drain();
        await recovered.drain(); // An acknowledged command is never re-submitted even if a later lookup reports absence.
        expect(dispatch).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(recovered.forTask(task.id)[0]).toMatchObject({ operationId, reworkState: allowed ? 'accepted' : 'failed' });
        if (allowed) expect(dispatch.mock.calls[0]![0].operationId).toBe(operationId);
        expect(resumed.cp.store.listRuns(task.id).filter(run => run.trigger === 'rework')).toHaveLength(1);
      } finally { await resumed.release(); }
    }));

  it('persists uncertain progress and rejects foreign run or decision evidence', async () => setup(async (opened, task) => {
    const db = opened.cp.store.database;
    const decisions = new P1DeliveryDecisions(db, new SqliteProjectAccess(db), options);
    await opened.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment: reason }, 'progress',
      { caller: callers.member, decisions });
    const { operationId, id: decisionId } = decisions.forTask(task.id)[0]!;
    const runId = opened.cp.store.listRuns(task.id).at(-1)!.id;
    const header = { operationId: operationId!, traceId: callers.member.traceId, updatedAt: at };
    expect(() => decisions.applyExecutionResult(operationId!, { ...header, state: 'running', result: { runId: 'foreign' } })).toThrow();
    expect(() => decisions.applyExecutionResult(operationId!, { ...header, state: 'running', result: { runId, decisionId: 'foreign' } })).toThrow();
    decisions.applyExecutionResult(operationId!, { ...header, state: 'running', result: { runId, decisionId } });
    decisions.applyExecutionResult(operationId!, { ...header, state: 'unknown', reasonCode: 'external_result_unknown' });
    const saved = db.get<{ receipt_json: string }>('SELECT receipt_json FROM p1_rework_commands WHERE operation_id=?', operationId)!;
    expect(JSON.parse(saved.receipt_json)).toMatchObject({ state: 'unknown', reasonCode: 'external_result_unknown' });
  }));

  it('binds a pre-upgrade queued intent once while preserving its original decision and operation ID', async () => setup(async (opened, task) => {
    const { store } = opened.cp;
    const db = store.database;
    const access = new SqliteProjectAccess(db);
    const decisions = new P1DeliveryDecisions(db, access, options);
    // The previous release parked the rejected task and ended its run without creating a successor.
    const previous = store.openRun(task.id);
    const saved = decisions.commit(db, callers.member, 'old-queued', { decision: 'reject', expectedVersion: task.version, comment: reason },
      () => ({ projectId: 'prj_demo', taskId: task.id, deliveryVersion: 1, responsibleUserId: callers.member.subjectId, evidenceId: null }),
      () => {
        const decisionId = store.insertReview({ taskId: task.id, deliveryVersion: 1, evidenceId: null, decision: 'reject', comment: reason, scopeChange: 'none' });
        store.patchRun(previous.id, { status: 'failed', ended_at: at, end_reason: 'rework' });
        store.patchTask(task.id, task.version, { state: 'waiting', wait_reason: 'resource' });
        return { decisionId, response: { decisionId } };
      });
    const dispatch = vi.fn(async (command: ExecutionCommand) => {
      expect(command.operationId).toBe(saved.operationId);
      expect(reworkBinding(db, command)).toMatchObject({ runId: store.openRun(task.id).id, epoch: store.mustTask(task.id).lease_epoch });
      return ExecutionReceipt.parse({ operationId: command.operationId, traceId: command.traceId, state: 'accepted', updatedAt: at });
    });
    const port = { dispatch, reconcile: vi.fn(), prepareQueuedRework: opened.cp.bindLegacyQueuedRework.bind(opened.cp) };
    const recovered = new P1DeliveryDecisions(db, access, { ...options, executionPort: port });
    await recovered.drain();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(store.openRun(task.id)).toMatchObject({ parent_run_id: previous.id, trigger: 'rework' });
    expect(recovered.forTask(task.id)[0]).toMatchObject({ operationId: saved.operationId, reworkState: 'accepted' });
  }));

  it.each([false, true])('recovers a cold claimed rework run according to its durable attempt (started=%s)', async (started) =>
    setup(async (opened, task, close) => {
      const store = opened.cp.store;
      const decisions = new P1DeliveryDecisions(store.database, new SqliteProjectAccess(store.database), options);
      await opened.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment: reason }, 'lost-worker',
        { caller: callers.member, decisions });
      const { operationId, id: decisionId } = decisions.forTask(task.id)[0]!;
      const run = store.openRun(task.id);
      const epoch = store.mustTask(task.id).lease_epoch;
      store.event({ taskId: task.id, runId: run.id, type: 'p1.rework.woken', payload: { operationId, decisionId, epoch } });
      store.systemPatch(task.id, { state: 'running', wait_reason: null });
      store.database.run("UPDATE p1_rework_commands SET state='unknown' WHERE operation_id=?", operationId);
      const attempt = started ? store.insertAttempt({ taskId: task.id, runId: run.id, epoch, nodeId: store.nodeByType(task.id, 'execute').id, kind: 'agent' }) : undefined;
      await close();
      const p1 = createWritableP1(opened.dir, p1AuthConfigFromEnv({
        STARMATE_P1_PUBLIC_ORIGIN: 'https://app.example.test', STARMATE_P1_OIDC_ISSUER: 'https://id.example.test',
        STARMATE_P1_OIDC_CLIENT_ID: 'recovery-test', STARMATE_P1_OIDC_CLIENT_SECRET: 'test',
        STARMATE_P1_CHALLENGE_KEY: Buffer.alloc(32, 1).toString('base64url'), STARMATE_P1_CSRF_KEY: Buffer.alloc(32, 2).toString('base64url'),
      }, 'writable'));
      // setup() already installed the P1 tables needed by this test, independently of a batch migration.
      const resumed = openServer(opened.dir, { publisher: opened.publisher, p1: { ...p1, migrationPlan: { batches: [], beforeBatch() {} } } });
      try {
        const db = resumed.cp.store.database;
        const port = createReworkExecution(db, resumed.cp);
        const wake = vi.spyOn(resumed.cp, 'wakeP1Rework');
        const receipt = await port.reconcile(operationId!);
        if (!attempt) {
          expect(receipt).toMatchObject({ state: 'succeeded', result: { runId: run.id, decisionId, deliveryVersion: 2 } });
          expect(await port.reconcile(operationId!)).toMatchObject({ state: 'succeeded' });
          expect(wake).toHaveBeenCalledTimes(1);
          expect(db.all('SELECT id FROM runs WHERE task_id=? AND trigger=?', task.id, 'rework')).toEqual([{ id: run.id }]);
          return;
        }
        expect(receipt).toMatchObject({ state: 'unknown', reasonCode: 'attempt_outcome_unconfirmed', result: { runId: run.id } });
        expect(wake).not.toHaveBeenCalled();
        expect(db.all('SELECT id FROM attempts WHERE run_id=?', run.id)).toEqual([{ id: attempt.id }]);
        const driver = vi.spyOn(resumed.cp, 'isDrivingTask').mockReturnValue(true);
        expect(await port.reconcile(operationId!)).toMatchObject({ state: 'unknown', reasonCode: 'attempt_outcome_unconfirmed' });
        expect(wake).not.toHaveBeenCalled();
        driver.mockRestore();
        resumed.cp.store.systemPatch(task.id, { state: 'waiting', wait_reason: 'gate', stopping: 0 });
        expect(await port.reconcile(operationId!)).toMatchObject({ state: 'running', result: { runId: run.id } });
        expect(resumed.cp.store.mustTask(task.id).wait_reason).toBe('gate');
        expect(db.all('SELECT id FROM attempts WHERE run_id=?', run.id)).toEqual([{ id: attempt.id }]);
      } finally { await resumed.release(); }
    }));
});
