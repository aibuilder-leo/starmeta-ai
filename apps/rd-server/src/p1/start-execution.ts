import { ExecutionCommand, ExecutionResults, RdError, requestHash, type CallerContext, type ExecutionReceipt } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { Db } from '../db';
import { VERIFIED_SANDBOX_PAIR } from '../verified-inputs';
import type { P1Growth } from './growth';
import { ProjectAccessError, type SqliteProjectAccess } from './project-access';
import { P1StartRequests } from './start-requests';

type StartCommand = Extract<ExecutionCommand, { kind: 'start' }>;

/** Both dispatch and recovery inspect the same transaction-bound first run before waking it. */
export function createWritableStartRequests(db: Db, access: SqliteProjectAccess, cp: ControlPlane, growth?: P1Growth): P1StartRequests {
  function readCommand(operationId: string) {
    const row = db.get<{ command_json: string; command_digest: string; actor_issuer: string }>(
      'SELECT command_json,command_digest,actor_issuer FROM p1_start_operations WHERE operation_id=?', operationId);
    const command = row && ExecutionCommand.parse(JSON.parse(row.command_json));
    if (!command || command.kind !== 'start' || command.operationId !== operationId || requestHash(command) !== row!.command_digest) {
      throw new Error('start_command_unconfirmed');
    }
    return { command, issuer: row!.actor_issuer };
  }

  function verifiedDelivery(command: StartCommand) {
    // Pair verify.finished with its *own* preceding sandbox.verified, then require its published
    // artifact, released verifier, and distinct work sandbox on the first run and frozen baseline.
    return db.get<{ workSandboxRef: string; verificationReceiptRef: string; deliveryVersion: number; commitSha: string }>(`
      SELECT w.id AS workSandboxRef, e.id AS verificationReceiptRef, e.delivery_version AS deliveryVersion, e.commit_sha AS commitSha
      FROM run_events v JOIN evidence e ON e.id=json_extract(v.payload_json,'$.evidenceId') AND e.task_id=v.task_id
        AND e.commit_sha=json_extract(v.payload_json,'$.sha') AND e.passed=1 AND json_extract(v.payload_json,'$.passed')=1
      JOIN run_events proof ON proof.id=(SELECT MAX(id) FROM run_events WHERE task_id=v.task_id AND run_id=v.run_id
        AND id<v.id AND type IN ('verify.finished','sandbox.verified'))
      JOIN sandboxes s ON s.id=json_extract(proof.payload_json,'$.sandboxId') AND proof.type='sandbox.verified'
        AND json_extract(proof.payload_json,'$.passed')=1 AND s.task_id=e.task_id AND s.purpose='verify'
        AND s.state='released' AND s.released_at IS NOT NULL AND s.base_sha=e.base_sha
      JOIN tasks t ON t.id=e.task_id AND t.base_sha=e.base_sha AND t.project_id=?
      JOIN sandboxes w ON w.id=(SELECT work.id FROM sandboxes work WHERE work.task_id=t.id AND work.employee_id=t.employee_id
        AND work.purpose='work' AND work.base_sha=e.base_sha AND work.created_at<=s.created_at ORDER BY work.created_at DESC LIMIT 1)
        AND ${VERIFIED_SANDBOX_PAIR}
      JOIN artifacts a ON a.task_id=t.id AND a.kind='coding_delivery' AND a.evidence_id=e.id AND a.delivery_version=e.delivery_version
        AND a.sha256=e.commit_sha AND a.base_sha=e.base_sha
      WHERE v.task_id=? AND v.run_id=? AND v.type='verify.finished' AND e.delivery_version=1 ORDER BY v.id DESC LIMIT 1`,
    command.projectId, command.taskId, command.payload.executionSpecId);
  }

  function confirmedResult(command: StartCommand) {
    const executionId = command.payload.executionSpecId;
    const coding = verifiedDelivery(command);
    if (coding) {
      const { workSandboxRef, ...candidate } = coding;
      return { executionId, workSandboxRef, candidate };
    }
    const found = db.get<{ workSandboxRef: string; verificationReceiptRef: string; deliveryVersion: number; reportDigest: string }>(`
      SELECT w.id AS workSandboxRef,e.id AS verificationReceiptRef,e.delivery_version AS deliveryVersion,a.sha256 AS reportDigest
      FROM tasks t JOIN runs r ON r.task_id=t.id AND r.trigger='start' AND r.id=?
      JOIN run_events v ON v.task_id=t.id AND v.run_id=r.id AND v.type='request.opened' AND json_extract(v.payload_json,'$.type')='review'
      JOIN evidence e ON e.id=json_extract(v.payload_json,'$.evidenceId') AND e.task_id=t.id AND e.passed=1
        AND e.delivery_version=1 AND e.base_sha=t.base_sha AND e.commit_sha=e.base_sha
      JOIN plan_versions p ON p.id=e.plan_version_id AND p.task_id=t.id AND p.delivery=CASE WHEN t.work_kind='review' THEN 'report' ELSE 'analysis_report' END
      JOIN artifacts a ON a.task_id=t.id AND a.kind='report' AND a.evidence_id=e.id AND a.base_sha=e.base_sha AND a.delivery_version=e.delivery_version
      JOIN sandboxes w ON w.task_id=t.id AND w.purpose='work' AND w.base_sha=e.base_sha AND w.employee_id=t.employee_id
      WHERE ((t.work_kind='review' AND json_extract(t.target_json,'$.type')='merge_request'
        AND json_extract(t.target_json,'$.headSha')=t.base_sha)
      OR (t.work_kind='analysis' AND t.source_kind='task_card' AND (EXISTS (SELECT 1 FROM card_stage_tasks c WHERE c.task_id=t.id AND c.stage='design' AND c.project_id=t.project_id)
        OR EXISTS (SELECT 1 FROM card_analysis_tasks c WHERE c.task_id=t.id AND c.project_id=t.project_id))))
      AND t.id=? AND t.project_id=? AND t.task_kind='review'
      ORDER BY v.id DESC,w.created_at DESC LIMIT 1`, executionId, command.taskId, command.projectId);
    if (found) {
      const { workSandboxRef, ...report } = found;
      return { executionId, workSandboxRef, report };
    }
  }

  async function run(operationId: string, input?: ExecutionCommand): Promise<ExecutionReceipt> {
    const { command, issuer } = readCommand(operationId);
    if (input && requestHash(command) !== requestHash(input)) throw new Error('start_command_mismatch');
    const header = { operationId, traceId: command.traceId, updatedAt: new Date().toISOString() };
    const runId = command.payload.executionSpecId;
    const binding = db.get<{ epoch: number; attempted: number }>(`SELECT json_extract(e.payload_json,'$.epoch') AS epoch,
      EXISTS(SELECT 1 FROM attempts WHERE run_id=r.id) AS attempted FROM runs r JOIN tasks t ON t.id=r.task_id
      JOIN run_events e ON e.run_id=r.id AND e.task_id=t.id AND e.type='p1.start.spec'
      WHERE r.trigger='start' AND r.id=? AND t.id=? AND t.project_id=?`, runId, command.taskId, command.projectId);
    if (!binding) return { ...header, state: 'unknown', reasonCode: 'execution_binding_unconfirmed' };
    const task = cp.store.mustTask(command.taskId);
    if (task.lease_epoch === binding.epoch && !binding.attempted && (task.state === 'queued' || task.state === 'understanding')) {
      const caller: CallerContext = { ...command.actor, kind: 'user', issuer, traceId: command.traceId };
      try {
        access.require(caller, 'dispatch', { kind: 'task', taskId: task.id, projectId: task.project_id });
        access.assertTaskRelationships(task.id, task.project_id);
        await cp.wakeP1Start(command);
      } catch (error) {
        if (error instanceof ProjectAccessError) return { ...header, state: 'failed', reasonCode: 'authorization_revoked' };
        if (error instanceof RdError) return { ...header, state: 'failed', reasonCode: error.code };
        throw error;
      }
    }
    const result = confirmedResult(command);
    if (result) return { ...header, state: 'succeeded', result };
    const current = cp.store.mustTask(task.id);
    const currentRun = cp.store.mustRun(runId);
    if (current.stopping && current.state === 'waiting' && current.wait_reason === 'resource') {
      return { ...header, state: 'unknown', reasonCode: 'attempt_outcome_unconfirmed', result: { runId } };
    }
    if (['failed','cancelled','paused'].includes(currentRun.status) || ['failed','cancelled','stopped'].includes(current.state)) {
      return { ...header, state: 'failed', reasonCode: 'run_ended_before_delivery' };
    }
    if (current.lease_epoch !== binding.epoch || current.state === 'review' || current.state === 'done' ||
        (binding.attempted && !cp.isDrivingTask(task.id) && ['understanding','running','verifying'].includes(current.state))) {
      return { ...header, state: 'unknown', reasonCode: 'delivery_unconfirmed', result: { runId } };
    }
    return { ...header, state: 'running', result: { runId } };
  }

  return new P1StartRequests(db, access, {
    prepareTask: (body, caller) => cp.prepareP1Start(body, caller, Boolean(growth)),
    ...(growth ? { growth } : {}),
    port: { dispatch: cmd => run(cmd.operationId, cmd), reconcile: id => run(id) },
    applyResult(tx, command, receipt) {
      if (receipt.state === 'succeeded') {
        const result = ExecutionResults.start.parse(receipt.result);
        const proof = confirmedResult(command);
        if (!proof || requestHash(proof) !== requestHash(result)) {
          throw new ProjectAccessError('validation');
        }
      }
      if (receipt.state !== 'failed') return;
      // No attempt was allowed to start. Leave any already-running or superseded work unchanged.
      const runId = command.payload.executionSpecId;
      const stopped = tx.run(`UPDATE tasks SET state='failed', wait_reason=NULL, version=version+1, updated_at=?,
        failure_json=? WHERE id=? AND project_id=? AND state IN ('queued','understanding') AND EXISTS
        (SELECT 1 FROM runs WHERE id=? AND task_id=tasks.id AND trigger='start' AND ended_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM attempts WHERE run_id=?)`, receipt.updatedAt,
      JSON.stringify({ code: receipt.reasonCode, message: '任务未能开始执行', retryable: false }),
      command.taskId, command.projectId, runId, runId);
      if (stopped.changes) {
        cp.store.patchRun(runId, { status: 'failed', ended_at: receipt.updatedAt, end_reason: receipt.reasonCode });
        cp.store.releaseSlot(command.taskId);
        cp.store.event({ taskId: command.taskId, runId, type: 'task.failed', payload: { reason: receipt.reasonCode, summary: '派活未能开始' } });
      }
    },
  });
}
