import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorCodes, RdError, requestHash } from '@starmeta-ai/contracts/rd';
import { expect, it, vi } from 'vitest';
import { createAuthService } from '../src/auth';
import { openServer } from '../src/boot';
import { createWritableP1 } from '../src/p1/writable';
import type { P1StartRequests } from '../src/p1/start-requests';
import type { P1DeliveryDecisions } from '../src/p1/delivery-decisions';
import { FakeSandboxProvider } from '../src/providers/fake-sandbox';
import { FakePublisher, type PublishRequest } from '../src/publisher';
import { FakeRemoteClient } from '../src/runners/fake-remote';
import { acknowledgeCloud, hire, removeTestDir } from './helpers';

class LostPrReceipt extends FakePublisher {
  lost = false;
  override async publish(request: PublishRequest) {
    const result = await super.publish(request);
    if (this.lost) {
      this.lost = false;
      throw new RdError(ErrorCodes.conflict, '回执超时', { outcome: 'unknown', operation: 'create_mr' });
    }
    return result;
  }
}

class RestartSandbox extends FakeSandboxProvider {
  confirmed = true;
  override async release(id: string) {
    return this.confirmed ? super.release(id) : { confirmed: false };
  }
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-p1-restart-'));
  const origin = 'https://rd.example.test';
  const issuer = 'https://id.example.test';
  const publisher = new LostPrReceipt();
  const remoteClient = new FakeRemoteClient(dir);
  let sandboxProvider = new RestartSandbox({ dataDir: dir });
  const writable = createWritableP1(dir, {
    redirectUri: new URL('/rd-api/api/auth/callback', origin), existingProjectOwners: [{ projectId: 'prj_demo', issuer, sub: 'owner' }],
    auth: repository => createAuthService({ repository, publicOrigin: origin,
      challengeKeys: { activeId: 'ch', keys: { ch: Buffer.alloc(32, 3) } }, csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 4) } },
      oidc: { async authorize() { throw new Error('unused'); }, async exchange() { throw new Error('unused'); } } }),
  });
  let starts!: P1StartRequests;
  let decisions!: P1DeliveryDecisions;
  function open() {
    return openServer(dir, { publisher, sandboxProvider, remoteClient, p1: { ...writable, http(db, cp) {
      const options = writable.http(db, cp);
      starts = options.start!;
      decisions = options.decisions;
      return options;
    } } });
  }
  let server = open();
  acknowledgeCloud(server);
  const employee = await hire(server.cp);
  const actorId = server.cp.store.database.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', issuer, 'owner')!.id;
  return {
    publisher, remoteClient, get sandboxProvider() { return sandboxProvider; }, get cp() { return server.cp; }, get scheduler() { return server.scheduler; },
    async enqueue(key: string) {
      const result = await starts.start({ kind: 'user', subjectId: actorId, issuer, traceId: key },
        { requestId: key, goal: '修复健康检查', workKind: 'code', projectId: 'prj_demo', employeeId: employee.id, runnerPref: 'local' }, key);
      return result.task.id;
    },
    drain: () => starts.drain(),
    reject: (id: string) => server.cp.decide(id, 1, { decision: 'reject', comment: '补充空结果的验证。',
      expectedVersion: server.cp.store.mustTask(id).version }, 'reject-v1',
    { caller: { kind: 'user', subjectId: actorId, issuer, traceId: 'reject-v1' }, decisions }),
    async reopen() {
      const confirmed = sandboxProvider.confirmed;
      await server.release();
      sandboxProvider = new RestartSandbox({ dataDir: dir });
      sandboxProvider.confirmed = confirmed;
      server = open();
    },
    async close() { await server.release(); removeTestDir(dir); },
  };
}

it.each(['lost reply', 'push done, PR pending', 'both writes done'])('recovers the remote PR across restart at %s and reworks the same PR', async (stage) => {
  const f = await fixture();
  try {
    const id = await f.enqueue('unknown-pr');
    f.publisher.lost = true;
    await f.drain();
    expect(f.cp.store.mustTask(id).wait_reason).toBe('publish');
    const remote = f.publisher.get(f.cp.store.mustTask(id).branch)!;
    const writes = f.publisher.writeCalls;
    const store = f.cp.store;
    const task = store.mustTask(id);
    const run = store.openRun(id);
    const evidenceId = store.latestEvidence(id)!.id;
    const request = { expectedVersion: task.version };
    const key = 'manual-key';
    // Persist the manual intent as though the process stopped before its HTTP acknowledgement.
    store.upsertOp({ taskId: id, key: 'manual:' + id + ':' + key, kind: 'p1_publish_reconcile', state: 'pending',
      requestHash: requestHash({ taskId: id, ...request }), result: { runId: run.id, epoch: task.lease_epoch, evidenceId } });
    if (stage !== 'lost reply') {
      store.systemPatch(id, { state: 'verifying', wait_reason: null });
      store.updateOp('push:' + task.branch + ':' + remote.sha, 'done', { pushed: true, sha: remote.sha });
      store.updateOp('create_mr:' + task.branch, stage === 'both writes done' ? 'done' : 'pending',
        stage === 'both writes done' ? remote : null);
    }
    await f.reopen();
    await f.scheduler.tick(new Date(Date.now() + 60_000));
    await f.drain();
    const result = f.cp.getSession(id);
    expect(result.task.state).toBe('review');
    expect(result.mr).toMatchObject({ iid: remote.iid, url: remote.url, sha: remote.sha });
    expect(f.cp.store.listEvidence(id)).toHaveLength(1);
    await f.reopen();
    expect(f.cp.getSession(id).mr).toEqual(result.mr);
    expect(f.publisher.writeCalls).toBe(writes);
    expect((await f.cp.reconcileP1PublishSession(id, request, key, () => {})).body).toEqual({ outcome: 'published' });
    await expect(f.cp.reconcileP1PublishSession(id, { expectedVersion: request.expectedVersion + 1 }, key, () => {}))
      .rejects.toMatchObject({ code: ErrorCodes.idempotency_conflict });
    if (stage === 'lost reply') {
      await f.reject(id);
      const v2 = f.cp.getSession(id);
      expect(v2.deliveries).toHaveLength(2);
      expect(v2.mr).toMatchObject({ iid: remote.iid, url: remote.url, sha: v2.evidence!.commitSha });
      expect(v2.mr!.sha).not.toBe(remote.sha);
      expect(f.publisher.size).toBe(1);
    }
  } finally { await f.close(); }
}, 120_000);

it('creates only the missing PR after recovering a pushed, verified branch', async () => {
  const f = await fixture();
  try {
    const id = await f.enqueue('only-branch-published');
    f.publisher.failNext('unknown_after_push');
    await f.drain();
    const evidence = f.cp.store.latestEvidence(id)!;
    expect(f.cp.store.mustTask(id).wait_reason).toBe('publish');
    expect(f.publisher.writeCalls).toBe(1);
    await f.reopen();
    await f.scheduler.tick(new Date(Date.now() + 60_000));
    const session = f.cp.getSession(id);
    expect(session.task.state).toBe('review');
    expect(session.mr).toMatchObject({ sha: evidence.commit_sha, url: expect.any(String) });
    expect(f.cp.store.listEvidence(id).map(row => row.id)).toEqual([evidence.id]);
    expect(f.publisher.writeCalls).toBe(2);
    await f.scheduler.tick(new Date(Date.now() + 120_000));
    expect(f.publisher.writeCalls).toBe(2);
  } finally { await f.close(); }
}, 120_000);

it('keeps a stalled P1 project write lock until the old run and its sandbox are stopped', async () => {
  const f = await fixture();
  try {
    const id = await f.enqueue('interrupted-task');
    const second = await f.enqueue('next-task');
    const store = f.cp.store;
    const task = store.mustTask(id);
    const run = store.openRun(id);
    const attempt = store.insertAttempt({ taskId: id, runId: run.id, nodeId: store.nodeByType(id, 'execute').id, kind: 'agent',
      epoch: task.lease_epoch, location: 'cloud', runnerId: 'fake-cloud' });
    const handle = store.executions.insert({ sessionId: id, runId: run.id, attemptId: attempt.id, runnerId: 'fake-cloud', runnerKind: 'cloud',
      epoch: task.lease_epoch, submissionId: 'pending-submit' });
    const lookup = vi.spyOn(f.remoteClient, 'lookupSubmission').mockResolvedValue({ executionId: 'interrupted-execution' });
    const cancel = vi.spyOn(f.remoteClient, 'cancel').mockRejectedValue(new Error('stop response lost'));
    const inspect = vi.spyOn(f.remoteClient, 'reconcile').mockResolvedValue({ state: 'stop_unconfirmed' });
    store.systemPatch(id, { state: 'running', checkpoint: 'execute' });
    expect(store.acquireWriteLock(id, attempt.id)).toBe(true);
    const box = await f.sandboxProvider.acquire({ purpose: 'work', taskId: id, employeeId: task.employee_id, epoch: task.lease_epoch,
      egress: [], limits: { cpus: 1, memoryMb: 512, wallMs: 60_000 } });
    store.v3.insertSandbox({ id: box.sandboxId, taskId: id, employeeId: task.employee_id, purpose: 'work',
      provider: 'fake', remoteRef: box.remoteRef, state: 'ready', baseSha: task.base_sha! });
    f.sandboxProvider.confirmed = false;
    await f.reopen();
    await f.cp.recoverP1InterruptedWork();
    expect(f.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(id);
    expect(lookup).toHaveBeenCalledWith('pending-submit');
    expect(cancel).toHaveBeenCalledWith('interrupted-execution', task.lease_epoch + 1);
    expect(f.cp.store.executions.must(handle.id)).toMatchObject({ state: 'stop_unconfirmed', remote_ref: 'interrupted-execution' });
    expect(f.cp.store.mustAttempt(attempt.id).status).toBe('stopping');
    await f.drain();
    expect(f.cp.store.mustTask(second).state).toBe('queued');
    f.sandboxProvider.confirmed = true;
    await f.cp.recoverP1InterruptedWork();
    expect(f.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBe(id);
    inspect.mockResolvedValue({ state: 'stopped_confirmed' });
    await f.cp.recoverP1InterruptedWork();
    expect(f.cp.store.executions.must(handle.id).state).toBe('stopped_confirmed');
    expect(f.cp.store.mustAttempt(attempt.id).status).toBe('stopped');
    expect(f.cp.store.mustTask(id)).toMatchObject({ state: 'failed', stopping: 0, lease_epoch: task.lease_epoch });
    expect(f.cp.store.mustProject('prj_demo').write_lock_holder_task_id).toBeNull();
    await f.drain();
    expect(f.cp.store.mustTask(second).state).toBe('review');
    expect(f.cp.store.listEvidence(id)).toHaveLength(0);
  } finally { await f.close(); }
}, 120_000);
