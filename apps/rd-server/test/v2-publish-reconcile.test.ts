import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ErrorCodes, RdError, defaultGatePolicy, type PublishObservation } from '@starmeta-ai/contracts/rd';
import { openServer } from '../src/boot';
import { FakePublisher, type PublishRequest } from '../src/publisher';
import { publishDescription } from '../src/publish-description';
import { hire, removeTestDir, tempServer, toPlan } from './helpers';

const headers = (key: string) => ({ authorization: 'Bearer dev-session', 'idempotency-key': key });
const create = (opened: ReturnType<typeof tempServer>, goal: string, key: string) =>
  opened.app.inject({ method: 'POST', url: '/api/sessions', headers: headers(key), payload: { requestId: key, goal } });

/** Read-only inspection counter around the fake remote. */
class CountingPublisher extends FakePublisher {
  inspectCalls = 0;
  override async inspect(req: PublishRequest): Promise<PublishObservation> {
    this.inspectCalls += 1;
    return super.inspect(req);
  }
}

/** Synthetic read failure: every inspect throws an unknown outcome so backoff/exhaustion can be driven. */
class FailingInspectPublisher extends FakePublisher {
  inspectCalls = 0;
  override async inspect(_req: PublishRequest): Promise<PublishObservation> {
    this.inspectCalls += 1;
    throw new RdError(ErrorCodes.conflict, '只读核对失败', { outcome: 'unknown', operation: 'inspect' });
  }
}

/** Frozen environment authorizes only branch pushes (no MR creation), so v2 plans deliver `push`. */
async function usePushDelivery(opened: ReturnType<typeof tempServer>): Promise<void> {
  const environment = opened.cp.listEnvironments().environments[0]!;
  await opened.cp.updateEnvironment('env_local', {
    expectedVersion: environment.version,
    capabilities: ['read_code', 'edit_code', 'run_tests', 'submit_report', 'publish_branch'],
  }, `env-push-${environment.version}`);
}

function assertPublishWait(opened: ReturnType<typeof tempServer>, id: string) {
  const session = opened.cp.getSession(id);
  expect(session.task.state).toBe('waiting');
  expect(session.task.waitReason).toBe('publish');
  expect(session.task.runStatus).toBe('waiting');
  expect(opened.cp.store.mustProject(session.task.projectId).write_lock_holder_task_id).toBeNull();
  expect(session.allowedActions).toEqual(['cancel', 'reconcile_publish']);
  expect(session.publishReconcile).toMatchObject({ operation: expect.any(String), attempts: 0 });
  expect(session.publishReconcile?.nextAt).toEqual(expect.any(String));
  expect(session.pending?.type).toBe('publish');
  expect(session.task.currentNode).toMatchObject({ type: 'publish', status: 'waiting' });
  return session;
}

const dueNow = () => new Date(Date.now() + 16_000);

async function reconcileLater(opened: ReturnType<typeof tempServer>, id: string): Promise<void> {
  await opened.cp.reconcilePublishes(dueNow());
  expect(opened.cp.store.mustTask(id).state).not.toBe('waiting');
}

describe('v2 publish reconciliation', () => {
  it('waits for publish on an unknown after-push result and auto-confirms without republishing', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      await usePushDelivery(opened);
      const publisher = opened.publisher as FakePublisher;
      publisher.failNext('unknown_after_push');
      const created = await create(opened, '实现推送一版', 'publish-unknown-after-push');
      expect(created.statusCode).toBe(201);
      const id = created.json().task.id as string;
      const waiting = assertPublishWait(opened, id);
      expect(waiting.plan?.delivery).toBe('push');
      expect(opened.cp.store.listEvidence(id)).toHaveLength(1);
      expect(publisher.writeCalls).toBe(1);
      // publish.unknown 事件只含 operation/分支/短 SHA，不含远端错误文本。
      const unknown = opened.cp.store.eventsAfter(id, 0).find((event) => event.type === 'publish.unknown')!;
      const payload = JSON.parse(unknown.payload_json) as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(['branch', 'operation', 'sha']);
      expect(payload.branch).toBe(waiting.task.branch);
      expect(payload.sha).toHaveLength(7);
      expect(unknown.payload_json).not.toContain('发布结果尚未确认');
      const pushKey = `push:${waiting.task.branch}:${waiting.evidence!.commitSha}`;
      const pendingOp = opened.cp.store.getOp(pushKey);
      expect(pendingOp?.state).toBe('unknown');
      expect(JSON.parse(pendingOp!.result_json!)).toMatchObject({ operation: 'push', reconcile: { attempts: 0, autoExhausted: false } });
      // 调度器只在 nextAt 之后核对（未到期时保持等待）。
      await opened.scheduler.tick(new Date());
      expect(opened.cp.getSession(id).task.waitReason).toBe('publish');
      await opened.scheduler.tick(dueNow());
      const confirmed = opened.cp.getSession(id);
      expect(confirmed.task.state).toBe('review');
      expect(confirmed.task.waitReason).toBe('review');
      expect(confirmed.publishReconcile).toBeNull();
      expect(confirmed.timeline.some((event) => event.type === 'publish.confirmed')).toBe(true);
      expect(opened.cp.store.listEvidence(id)).toHaveLength(1);
      expect(publisher.writeCalls).toBe(1);
      expect(opened.cp.store.getOp(pushKey)?.state).toBe('done');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('republishes an absent publish through the approved push gate without a new epoch', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      await usePushDelivery(opened);
      const policy = defaultGatePolicy();
      policy.rules.find((rule) => rule.id === 'push_branch')!.level = 'confirm';
      await opened.cp.updateGatePolicy(policy, 'tighten-publish-push');
      const publisher = opened.publisher as FakePublisher;
      publisher.failNext('unknown_before_push');
      const created = await create(opened, '实现推送功能', 'publish-unknown-before-push');
      const id = created.json().task.id as string;
      const gated = opened.cp.getSession(id);
      expect(gated.task.waitReason).toBe('gate');
      const gate = gated.session.gates[0]!;
      expect(gate.ruleId).toBe('push_branch');
      const epoch = opened.cp.store.mustTask(id).lease_epoch;
      const approved = await opened.cp.decideGate(id, gate.id, { expectedVersion: gated.task.version, decision: 'approve' }, 'approve-publish-push');
      expect(approved.body.allowedActions).toEqual(['cancel', 'reconcile_publish']);
      const waiting = assertPublishWait(opened, id);
      expect(waiting.session.gates).toHaveLength(1);
      expect(publisher.writeCalls).toBe(0);
      await reconcileLater(opened, id);
      const reviewed = opened.cp.getSession(id);
      expect(reviewed.task.state).toBe('review');
      expect(publisher.writeCalls).toBe(1);
      expect(opened.cp.store.mustTask(id).lease_epoch).toBe(epoch);
      // 推送闸门未被重新请求：仍只有原闸门，且保持已批准。
      expect(reviewed.session.gates).toHaveLength(1);
      expect(reviewed.session.gates[0]?.state).toBe('approved');
      expect(reviewed.timeline.filter((event) => event.type === 'gate.opened')).toHaveLength(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('updates only the MR for a partial publish (no branch re-push)', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const publisher = opened.publisher as FakePublisher;
      publisher.failNext('unknown_after_mr');
      const created = await create(opened, '实现 MR 交付', 'publish-unknown-after-mr');
      const id = created.json().task.id as string;
      const waiting = assertPublishWait(opened, id);
      expect(waiting.plan?.delivery).toBe('merge_request');
      expect(waiting.publishReconcile?.operation).toBe('create_mr');
      const writesAfterUnknown = publisher.writeCalls;
      expect(writesAfterUnknown).toBe(2);
      await reconcileLater(opened, id);
      const reviewed = opened.cp.getSession(id);
      expect(reviewed.task.state).toBe('review');
      // 只补更新 MR 描述：真正改变远端的分支推送没有重跑。
      expect(publisher.writeCalls).toBe(writesAfterUnknown + 1);
      expect(reviewed.mr?.iid).not.toBeNull();
      expect(reviewed.mr?.url).toEqual(expect.any(String));
      expect(reviewed.evidence?.commitSha).toBe(waiting.evidence?.commitSha);
      const mrOp = opened.cp.store.getOp(`create_mr:${waiting.task.branch}`);
      expect(mrOp?.state).toBe('done');
      expect((JSON.parse(mrOp!.result_json!) as { sha: string }).sha).toBe(waiting.evidence?.commitSha);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('fails as non-retryable publish_conflict when the remote branch was changed by someone else', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      await usePushDelivery(opened);
      const publisher = opened.publisher as FakePublisher;
      publisher.failNext('unknown_after_push');
      const created = await create(opened, '实现推送冲突', 'publish-conflict');
      const id = created.json().task.id as string;
      const waiting = assertPublishWait(opened, id);
      expect(publisher.writeCalls).toBe(1);
      publisher.setRemoteBranch(waiting.task.branch, 'f'.repeat(40));
      await reconcileLater(opened, id);
      const failed = opened.cp.getSession(id);
      expect(failed.task.state).toBe('failed');
      expect(failed.failure).toMatchObject({ code: 'publish_conflict', retryable: false, recoveryAction: 'manual' });
      expect(failed.allowedActions).not.toContain('retry');
      expect(failed.publishReconcile).toBeNull();
      expect(failed.timeline.some((event) => event.type === 'publish.conflict')).toBe(true);
      expect(publisher.writeCalls).toBe(1);
      const pushOp = opened.cp.store.getOp(`push:${waiting.task.branch}:${waiting.evidence!.commitSha}`);
      expect(pushOp?.state).toBe('failed');
      expect((JSON.parse(pushOp!.result_json!) as { reason: string }).reason).toBe('remote_diverged');
      await expect(opened.cp.retry(id, { expectedVersion: failed.task.version }, 'publish-conflict-retry'))
        .rejects.toThrow('人工处理');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('treats a remote at this session previous SHA as absent and republishes the new version', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      await usePushDelivery(opened);
      const publisher = opened.publisher as FakePublisher;
      const created = await create(opened, '实现推送返工', 'publish-rework');
      const id = created.json().task.id as string;
      const first = opened.cp.getSession(id);
      expect(first.task.state).toBe('review');
      expect(publisher.writeCalls).toBe(1);
      const firstSha = first.evidence!.commitSha;
      expect(opened.cp.store.getOp(`push:${first.task.branch}:${firstSha}`)?.state).toBe('done');
      publisher.failNext('unknown_before_push');
      await opened.cp.decide(id, first.task.deliveryVersion, { expectedVersion: first.task.version, decision: 'reject', comment: '请补充测试' }, 'publish-rework-reject');
      const waiting = opened.cp.getSession(id);
      expect(waiting.task.state).toBe('waiting');
      expect(waiting.task.waitReason).toBe('publish');
      expect(waiting.evidence!.commitSha).not.toBe(firstSha);
      expect(publisher.writeCalls).toBe(1);
      await reconcileLater(opened, id);
      const reviewed = opened.cp.getSession(id);
      expect(reviewed.task.state).toBe('review');
      expect(publisher.writeCalls).toBe(2);
      expect(reviewed.evidence!.commitSha).toBe(waiting.evidence!.commitSha);
      expect(opened.cp.store.listEvidence(id)).toHaveLength(2);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('performs a read-only manual reconcile under the kill switch but never republishes', async () => {
    const publisher = new CountingPublisher();
    const opened = tempServer({ publisher });
    try {
      await hire(opened.cp);
      publisher.failNext('unknown_before_push');
      const created = await create(opened, '实现待核对', 'publish-kill-switch');
      const id = created.json().task.id as string;
      assertPublishWait(opened, id);
      expect(publisher.writeCalls).toBe(0);
      await opened.cp.setKillSwitch(true, 'kill-publish-manual');
      const waiting = opened.cp.getSession(id);
      const result = await opened.cp.reconcilePublishSession(id, { expectedVersion: waiting.task.version }, 'manual-reconcile-kill');
      expect(result.body.outcome).toBe('still_unknown');
      expect(result.body.task.state).toBe('waiting');
      expect(result.body.task.waitReason).toBe('publish');
      expect(result.body.publishReconcile).toMatchObject({ attempts: 1, operation: 'push' });
      expect(result.body.publishReconcile?.lastCheckedAt).toEqual(expect.any(String));
      expect(publisher.inspectCalls).toBe(1);
      expect(publisher.writeCalls).toBe(0);
      expect(opened.cp.store.listEvidence(id)).toHaveLength(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('backs off auto reconcile five times, then writes the exhausted event once and stops', async () => {
    const publisher = new FailingInspectPublisher();
    const opened = tempServer({ publisher });
    try {
      await hire(opened.cp);
      publisher.failNext('unknown_before_push');
      const created = await create(opened, '实现自动核对退避', 'publish-backoff');
      const id = created.json().task.id as string;
      const waiting = assertPublishWait(opened, id);
      expect(waiting.publishReconcile?.attempts).toBe(0);
      let cursor = Date.parse(waiting.publishReconcile!.nextAt!);
      const expectedDelays = [15_000, 60_000, 300_000, 900_000];
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        cursor += 1;
        await opened.cp.reconcilePublishes(new Date(cursor));
        const view = opened.cp.getSession(id).publishReconcile!;
        expect(view.attempts).toBe(attempt);
        expect(Date.parse(view.nextAt!)).toBe(cursor + expectedDelays[attempt - 1]!);
        cursor = Date.parse(view.nextAt!);
      }
      cursor += 1;
      await opened.cp.reconcilePublishes(new Date(cursor));
      const exhausted = opened.cp.getSession(id).publishReconcile!;
      expect(exhausted.attempts).toBe(5);
      expect(exhausted.nextAt).toBeNull();
      expect(exhausted.autoExhausted).toBe(true);
      expect(publisher.inspectCalls).toBe(5);
      const exhaustedEvents = () => opened.cp.getSession(id).timeline.filter((event) => event.type === 'publish.auto_reconcile_exhausted');
      expect(exhaustedEvents()).toHaveLength(1);
      // 第 6 次不再自动执行。
      await opened.cp.reconcilePublishes(new Date(cursor + 10 * 60 * 60_000));
      expect(publisher.inspectCalls).toBe(5);
      expect(exhaustedEvents()).toHaveLength(1);
      // 手动入口仍然可用。
      const manual = await opened.cp.reconcilePublishSession(id, { expectedVersion: opened.cp.store.mustTask(id).version }, 'manual-after-exhausted');
      expect(manual.body.outcome).toBe('still_unknown');
      expect(publisher.inspectCalls).toBe(6);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('rejects a stale manual reconcile version and replays one idempotent result', async () => {
    const publisher = new CountingPublisher();
    const opened = tempServer({ publisher });
    try {
      await hire(opened.cp);
      await usePushDelivery(opened);
      publisher.failNext('unknown_after_push');
      const created = await create(opened, '实现待核对接口', 'publish-manual-endpoint');
      const id = created.json().task.id as string;
      const waiting = assertPublishWait(opened, id);
      const url = `/api/sessions/${id}/publish/reconcile`;
      const stale = await opened.app.inject({ method: 'POST', url, headers: headers('manual-stale'), payload: { expectedVersion: waiting.task.version - 1 } });
      expect(stale.statusCode).toBe(409);
      expect(publisher.inspectCalls).toBe(0);
      const payload = { expectedVersion: waiting.task.version };
      const first = await opened.app.inject({ method: 'POST', url, headers: headers('manual-replay'), payload });
      expect(first.statusCode).toBe(200);
      const parsed = first.json() as { outcome: string; task: { state: string } };
      expect(parsed.outcome).toBe('published');
      expect(parsed.task.state).toBe('review');
      expect(publisher.inspectCalls).toBe(1);
      const replay = await opened.app.inject({ method: 'POST', url, headers: headers('manual-replay'), payload });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(parsed);
      expect(publisher.inspectCalls).toBe(1);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('turns a restart with a pending push record into waiting/publish instead of waiting/resource', async () => {
    const publisher = new FakePublisher();
    const opened = tempServer({ publisher });
    let reopened: ReturnType<typeof openServer> | undefined;
    let released = false;
    try {
      await hire(opened.cp);
      await usePushDelivery(opened);
      publisher.failNext('unknown_after_push');
      const created = await create(opened, '实现中断发布', 'publish-restart');
      const id = created.json().task.id as string;
      const waiting = assertPublishWait(opened, id);
      // 模拟进程在发布结果落库前崩溃：外部操作停在 pending，会话停在 verifying。
      opened.cp.store.updateOp(`push:${waiting.task.branch}:${waiting.evidence!.commitSha}`, 'pending', { operation: 'push' });
      opened.cp.store.systemPatch(id, { state: 'verifying', wait_reason: null });
      await opened.release();
      released = true;
      reopened = openServer(opened.dir);
      const booted = reopened.cp.getSession(id);
      expect(booted.task.state).toBe('waiting');
      expect(booted.task.waitReason).toBe('publish');
      expect(booted.publishReconcile).toMatchObject({ operation: 'interrupted', attempts: 0 });
      expect(booted.pending?.type).toBe('publish');
      expect(booted.task.currentNode).toMatchObject({ type: 'publish', status: 'waiting' });
      expect(reopened.cp.store.listEvidence(id)).toHaveLength(1);
    } finally {
      if (!released) await opened.release();
      if (reopened) await reopened.release();
      removeTestDir(opened.dir);
    }
  });

  it('keeps rejecting /internal/publish for v2 sessions', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const created = await create(opened, '实现内部发布拒绝', 'internal-publish-v2');
      const id = created.json().task.id as string;
      const before = opened.cp.store.mustTask(id).state;
      const response = await opened.app.inject({ method: 'POST', url: '/internal/publish', headers: headers('internal-v2'), payload: { taskId: id } });
      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: { message: string } }).error.message).toContain('v2 发布对账暂不可用');
      expect(opened.cp.store.mustTask(id).state).toBe(before);
      await expect(opened.cp.replayPublish(id, 'internal-v2-direct')).rejects.toThrow('v2 发布对账暂不可用');
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('keeps v1 publish-unknown failures unchanged', async () => {
    const opened = tempServer();
    try {
      const employee = await hire(opened.cp);
      const planned = await toPlan(opened.cp, employee.id, 'v1 未知发布');
      const saved = await opened.cp.savePlan(planned.taskId, {
        expectedVersion: planned.answered.body.task.version,
        acceptance: ['改动不超出允许路径'],
      }, 'v1-publish-plan');
      (opened.publisher as FakePublisher).failNext('unknown_after_push');
      const started = await opened.cp.start(planned.taskId, {
        expectedVersion: saved.body.task.version,
        planVersionId: saved.body.plan!.id,
      }, 'v1-publish-start');
      expect(started.body.task.state).toBe('failed');
      expect(started.body.failure?.code).toBe('conflict');
      expect(started.body.timeline.some((event) => event.type === 'publish.unknown')).toBe(false);
      const body = started.body as unknown as { publishReconcile?: unknown; allowedActions?: unknown };
      expect(body.publishReconcile).toBeUndefined();
      expect(body.allowedActions).toBeUndefined();
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('enqueues a fixed WPS publish.unknown card that only links to the Web session', async () => {
    const previous = process.env.STARMATE_WPS_SIGNING_SECRET;
    const secret = 'synthetic-publish-signing';
    process.env.STARMATE_WPS_SIGNING_SECRET = secret;
    const opened = tempServer();
    try {
      await hire(opened.cp);
      opened.cp.updateWpsSettings({ enabled: true, ownerUserIds: ['owner-1'], botName: '星伴', chatProjects: { 'chat-1': 'prj_demo' } });
      (opened.publisher as FakePublisher).failNext('unknown_after_push');
      const raw = JSON.stringify({
        messageId: 'publish-card', chatId: 'chat-1', chatType: 'group', sender: { userId: 'owner-1', name: '本地所有者' },
        text: '@星伴 实现发布卡片', mentions: [{ name: '星伴' }], context: [], sentAt: new Date().toISOString(),
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const response = await opened.app.inject({ method: 'POST', url: '/hooks/wps', payload: raw,
        headers: { 'content-type': 'application/json', 'x-wps-timestamp': timestamp,
          'x-wps-signature': createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest('hex') } });
      expect(response.statusCode).toBe(200);
      const id = (response.json() as { sessionId: string }).sessionId;
      const session = opened.cp.getSession(id);
      expect(session.task.waitReason).toBe('publish');
      const cards = opened.cp.store.automation.outboxForSession(id).filter((row) => row.kind === 'publish.unknown');
      expect(cards).toHaveLength(1);
      const card = JSON.parse(cards[0]!.payload_json) as { kind: string; summary: string; actions: Array<{ label: string; url?: string }> };
      expect(card.kind).toBe('publish.unknown');
      expect(card.summary).toBe('发布结果待核对');
      expect(card.actions).toEqual([{ label: '到 Web 处理', url: `/#/s/${session.task.publicNumber}` }]);
      expect(cards[0]!.payload_json).not.toContain('"decision"');
      expect(cards[0]!.payload_json).not.toContain('gate_decision');
      expect(cards[0]!.payload_json).not.toContain('starmate/');
      expect(cards[0]!.payload_json).not.toContain('远端');
    } finally {
      if (previous === undefined) delete process.env.STARMATE_WPS_SIGNING_SECRET; else process.env.STARMATE_WPS_SIGNING_SECRET = previous;
      await opened.release(); removeTestDir(opened.dir);
    }
  });
});

describe('v2 publish description', () => {
  it('writes the deterministic platform verification record into the MR description', async () => {
    const opened = tempServer();
    try {
      await hire(opened.cp);
      const created = await create(opened, '给导出补充回归测试', 'publish-description');
      expect(created.statusCode).toBe(201);
      const id = created.json().task.id as string;
      const session = opened.cp.getSession(id);
      expect(session.task.state).toBe('review');
      expect(session.plan?.delivery).toBe('merge_request');
      const row = opened.cp.store.latestEvidence(id)!;
      const expected = publishDescription({
        publicNumber: session.task.publicNumber,
        planHash: session.plan!.planHash,
        baseSha: row.base_sha,
        commitSha: row.commit_sha,
        rangeCheck: row.range_check,
        passed: row.passed === 1,
        testsJson: row.tests_json,
        checksJson: row.checks_json,
        evidenceId: row.id,
      });
      const publisher = opened.publisher as FakePublisher;
      const observed = await publisher.inspect({
        taskId: id, publicNumber: session.task.publicNumber, branch: session.task.branch, sha: row.commit_sha,
        title: '', description: '', delivery: 'merge_request', targetBranch: 'main', repoPath: '', cwd: '',
      });
      expect(observed.mr?.description).toBe(expected);
      const description = observed.mr?.description ?? '';
      expect(description).toContain(`会话：${session.task.publicNumber}`);
      expect(description).toContain(`计划：${session.plan!.planHash}`);
      expect(description).toContain(`基线：${row.base_sha}`);
      expect(description).toContain(`候选：${row.commit_sha}`);
      expect(description).toContain('验证：通过');
      expect(description).toContain('检查 1：');
      expect(description).toMatch(/（exit \d+）/);
      expect(description).toContain(`证据：${row.id}`);
      // 用户目标/模型文本不进入 MR 描述。
      expect(description).not.toContain(session.task.goal);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});
