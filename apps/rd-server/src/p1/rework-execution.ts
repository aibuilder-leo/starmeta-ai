import { ExecutionCommand, ExecutionReceipt, ExecutionResults, requestHash } from '@starmeta-ai/contracts/rd';
import type { ControlPlane } from '../control-plane';
import type { Db } from '../db';
import { reworkBinding } from './delivery-decisions';
import { type ExecutionPort, UnregisteredExecutionOperation } from './ports';

type Rework = Extract<ExecutionCommand, { kind: 'rework' }>;

/** The run's receipt of the command and the transition to runnable are committed by wakeP1Rework. */
export function createReworkExecution(db: Db, cp: ControlPlane): ExecutionPort & {
  applyResult(command: ExecutionCommand, receipt: ExecutionReceipt): void;
} {
  function commandFor(id: string): Rework {
    const row = db.get<{ command_json: string; request_hash: string }>(
      'SELECT command_json, request_hash FROM p1_rework_commands WHERE operation_id=?', id);
    if (!row) throw new Error('rework_command_missing');
    const command = ExecutionCommand.parse(JSON.parse(row.command_json));
    if (command.operationId !== id || command.kind !== 'rework' || requestHash(command) !== row.request_hash) {
      throw new Error('rework_command_mismatch');
    }
    return command;
  }

  function inspect(command: Rework): ExecutionReceipt {
    const header = { operationId: command.operationId, traceId: command.traceId, updatedAt: new Date().toISOString() };
    const binding = reworkBinding(db, command);
    if (!binding) return { ...header, state: 'unknown', reasonCode: 'execution_binding_unconfirmed' };
    const result = { runId: binding.runId, decisionId: command.payload.decisionId };
    const proof = db.get<{ commit_sha: string }>(`
      SELECT e.commit_sha FROM run_events v JOIN evidence e ON e.id=json_extract(v.payload_json,'$.evidenceId')
      JOIN artifacts a ON a.evidence_id=e.id AND a.task_id=e.task_id AND a.delivery_version=e.delivery_version
      JOIN tasks t ON t.id=e.task_id AND t.project_id=?
      WHERE v.task_id=t.id AND v.run_id=? AND e.task_id=? AND e.delivery_version=? AND e.passed=1
      AND (v.type='session.handed_to_parent' OR (v.type='request.opened' AND json_extract(v.payload_json,'$.type')='review'))
      AND ((a.kind='coding_delivery' AND a.sha256=e.commit_sha) OR (a.kind='report' AND a.base_sha=e.commit_sha))`,
    command.projectId, binding.runId, command.taskId, command.deliveryVersion + 1);
    if (proof) return ExecutionReceipt.parse({ ...header, state: 'succeeded', result: {
      ...result, deliveryVersion: command.deliveryVersion + 1, commitSha: proof.commit_sha,
    } });

    const run = db.get<{ status: string; state: string; lease_epoch: number; wait_reason: string | null; stopping: number; attempted: number }>(`
      SELECT r.status,t.state,t.lease_epoch,t.wait_reason,t.stopping,
        EXISTS(SELECT 1 FROM attempts a WHERE a.task_id=r.task_id AND a.run_id=r.id) AS attempted
      FROM runs r JOIN tasks t ON t.id=r.task_id
      WHERE r.id=? AND t.id=? AND t.project_id=?`, binding.runId, command.taskId, command.projectId);
    if (run?.status === 'failed' || run?.status === 'cancelled') return { ...header, state: 'failed', reasonCode: 'rework_ended_before_delivery' };
    if (!run || run.lease_epoch !== binding.epoch || run.status === 'succeeded' || run.wait_reason === 'publish') {
      return { ...header, state: 'unknown', reasonCode: 'delivery_unconfirmed', result };
    }
    if (!claimedRun(command, binding.runId)) throw new UnregisteredExecutionOperation(command.operationId);
    if (run.stopping && run.state === 'waiting' && run.wait_reason === 'resource') {
      return { ...header, state: 'unknown', reasonCode: 'attempt_outcome_unconfirmed', result };
    }
    if (run.attempted && (run.state === 'running' || run.state === 'verifying') && !cp.isDrivingTask(command.taskId)) {
      // A local waiter disappeared after dispatch was attempted. The remote may still be working.
      return { ...header, state: 'unknown', reasonCode: 'attempt_outcome_unconfirmed', result };
    }
    return { ...header, state: 'running', result };
  }

  function claimedRun(command: Rework, runId: string): boolean {
    return Boolean(db.get(`SELECT 1 FROM run_events WHERE task_id=? AND run_id=? AND type='p1.rework.woken'
      AND json_extract(payload_json,'$.operationId')=?`, command.taskId, runId, command.operationId));
  }

  return {
    prepareQueuedRework: command => cp.bindLegacyQueuedRework(command),
    async dispatch(input) {
      const command = commandFor(input.operationId);
      if (requestHash(input) !== requestHash(command)) throw new Error('rework_command_mismatch');
      await cp.wakeP1Rework(command);
      return inspect(command);
    },
    async reconcile(id) {
      const command = commandFor(id);
      const observed = inspect(command);
      if (observed.state !== 'running') return observed;
      // The control plane can resume a claimed run only before its first durable attempt.
      await cp.wakeP1Rework(command);
      return inspect(command);
    },
    applyResult(command, receipt) {
      if (command.kind !== 'rework' || receipt.state !== 'succeeded') throw new Error('rework_result_invalid');
      const proof = inspect(command);
      if (proof.state !== 'succeeded' || requestHash(proof.result) !== requestHash(ExecutionResults.rework.parse(receipt.result))) {
        throw new Error('rework_delivery_unconfirmed');
      }
    },
  };
}
