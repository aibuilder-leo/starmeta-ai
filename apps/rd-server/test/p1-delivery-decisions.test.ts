import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CallerContext, CreateEmployeeV3Body, DeliveryEventV1, ExecutionReceipt, ExecutionResults, requestHash, type ExecutionCommand } from '@starmeta-ai/contracts/rd';
import { migrateAuth } from '../src/auth/repository';
import { openServer } from '../src/boot';
import type { Db } from '../src/db';
import { migrateProjectAccess, recordP1Audit, SqliteProjectAccess } from '../src/p1/project-access';
import { migrateP1DeliveryDecisions, P1DeliveryDecisions } from '../src/p1/delivery-decisions';
import type { ExecutionPort } from '../src/p1/ports';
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
    await expect(opened.cp.decide(task.id, 1, { expectedVersion: task.version, decision: 'reject', comment: reason }, 'rollback',
      { caller: callers.member, decisions })).rejects.toThrow('audit unavailable');
    expect(opened.cp.store.mustTask(task.id)).toMatchObject({ version: task.version, state: 'review', delivery_version: 1 });
    expect(opened.cp.store.inputs(task.id)).toEqual(beforeInputs);
    expect(counts(db)).toEqual({ reviews: 0, requests: 0, events: 0, commands: 0, audits: 0 });
    expect(opened.cp.store.database.get('SELECT MAX(version) AS version FROM schema_migrations')).toEqual({ version: 10 });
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
    const result = await opened.cp.decide(task.id, 1, body, 'accept',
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
      const reconcile = vi.fn(async (id: string) => ExecutionReceipt.parse({
        operationId: id, state: 'succeeded', updatedAt: at, traceId: callers.member.traceId,
        result: { runId: 'synthetic-run-2', decisionId: decisionsId, deliveryVersion: 2, commitSha: 'c'.repeat(40) },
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
});
