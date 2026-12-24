import { ExecutionCommand, RdError, ErrorCodes, requestHash, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { intakeTaskAllowed } from '../intake/claims';
import { p1ChildBinding } from './child-execution';
import { reworkBinding, requireReworkAuthority } from './delivery-decisions';
import { SqliteProjectAccess } from './project-access';
import { p1RetryBinding } from './task-action-binding';

type Binding =
  | { kind: 'start'; epoch: number; actor: CallerContext }
  | { kind: 'rework'; epoch: number; woken: boolean; command: Extract<ExecutionCommand, { kind: 'rework' }> }
  | { kind: 'retry'; epoch: number; actor: CallerContext; sourceRunId: string }
  | { kind: 'child'; epoch: number; parentTaskId: string; parentRunId: string };

function readCommand(encoded: string): ExecutionCommand | undefined {
  try { return ExecutionCommand.safeParse(JSON.parse(encoded)).data; }
  catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function bindingFor(db: Db, taskId: string, runId: string, trigger: string, child: boolean): Binding | undefined {
  if (trigger === 'retry') {
    const binding = p1RetryBinding(db, taskId, runId);
    return binding && { kind: 'retry', ...binding };
  }
  if (child) {
    const binding = p1ChildBinding(db, taskId, runId);
    return binding && { kind: 'child', ...binding };
  }
  if (trigger === 'rework') {
    const row = db.get<{ command_json: string; woken: number }>(`SELECT c.command_json,
      EXISTS(SELECT 1 FROM run_events w WHERE w.task_id=e.task_id AND w.run_id=e.run_id AND w.type='p1.rework.woken'
        AND json_extract(w.payload_json,'$.operationId')=c.operation_id) AS woken FROM run_events e
      JOIN p1_rework_commands c ON c.operation_id=json_extract(e.payload_json,'$.operationId')
      WHERE e.task_id=? AND e.run_id=? AND e.type='run.opened'`, taskId, runId);
    const command = row && readCommand(row.command_json);
    if (command?.kind !== 'rework' || command.taskId !== taskId) return;
    const binding = reworkBinding(db, command);
    if (binding?.runId === runId && row) return { kind: 'rework', epoch: binding.epoch, command, woken: Boolean(row.woken) };
  }
  if (trigger !== 'start') return;
  const row = db.get<{ epoch: number; command_json: string; command_digest: string; actor_issuer: string; actor_id: string }>(`
    SELECT json_extract(e.payload_json,'$.epoch') AS epoch, o.command_json, o.command_digest, o.actor_issuer, o.actor_id
    FROM p1_start_operations o JOIN tasks t ON t.id=o.task_id AND t.project_id=o.project_id
    JOIN run_events e ON e.task_id=t.id AND e.run_id=? AND e.type='p1.start.spec'
    WHERE t.id=? AND json_valid(o.command_json) AND json_extract(o.command_json,'$.payload.executionSpecId')=e.run_id
      AND json_extract(o.command_json,'$.operationId')=o.operation_id
      AND json_extract(o.command_json,'$.projectId')=o.project_id`, runId, taskId);
  if (!row) return;
  const command = readCommand(row.command_json);
  if (command?.kind !== 'start' || command.taskId !== taskId || command.actor.kind !== 'user' ||
      command.actor.subjectId !== row.actor_id || requestHash(command) !== row.command_digest) return;
  return { kind: 'start', epoch: row.epoch, actor: { ...command.actor, issuer: row.actor_issuer, traceId: command.traceId } };
}

/** Resolve every operation back to the recorded root command. Historical retry sources may have an older epoch. */
function inspectLineage(db: Db, taskId: string, runId: string, access?: SqliteProjectAccess, replacingFailedRun = false): boolean {
  const visited = new Set<string>();
  let current = true;
  while (!visited.has(runId)) {
    visited.add(runId);
    const run = db.get<{ trigger: string; project_id: string; parent_task_id: string | null; lease_epoch: number; latest: number }>(`
      SELECT r.trigger,t.project_id,t.parent_task_id,t.lease_epoch,
        NOT EXISTS(SELECT 1 FROM runs next WHERE next.task_id=r.task_id AND next.seq>r.seq) AS latest
      FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=? AND t.id=?`, runId, taskId);
    if (!run) return false;
    const binding = bindingFor(db, taskId, runId, run.trigger, Boolean(run.parent_task_id));
    if (!binding) return false;
    if (access) {
      if (!db.get(`SELECT 1 FROM tasks t JOIN employee_projects ep ON ep.project_id=t.project_id
        AND ep.employee_id=t.employee_id AND ep.status='ready' WHERE t.id=?`, taskId)) return false;
      if (current && (!run.latest || run.lease_epoch !== binding.epoch)) return false;
      if (!intakeTaskAllowed(db, taskId)) return false;
      access.assertTaskRelationships(taskId, run.project_id);
      // The replacement is authorized by its present operator. Earlier retries supply provenance.
      if (binding.kind === 'retry' && current && !replacingFailedRun) access.requireTaskOperator(binding.actor, taskId);
      if (binding.kind === 'rework') {
        if (!binding.woken) return false;
        requireReworkAuthority(db, access, binding.command);
      }
      if (binding.kind === 'start') access.require(binding.actor, 'dispatch', { projectId: run.project_id, kind: 'task', taskId });
    }
    if (binding.kind === 'retry') {
      runId = binding.sourceRunId;
      current = false;
    } else if (binding.kind === 'child') {
      taskId = binding.parentTaskId;
      runId = binding.parentRunId;
      current = true;
      replacingFailedRun = false;
    } else {
      return true;
    }
  }
  return false;
}

export function isP1BoundRun(db: Db, taskId: string, runId: string): boolean {
  return inspectLineage(db, taskId, runId);
}

export function p1RunAuthority(db: Db, taskId: string, runId: string): void {
  if (!inspectLineage(db, taskId, runId, new SqliteProjectAccess(db))) {
    throw new RdError(ErrorCodes.fenced, '当前执行缺少有效的项目授权或已被新执行取代');
  }
}

/** The caller creating this retry must independently hold operate_task on the current work item. */
export function p1RetrySourceAuthority(db: Db, taskId: string, runId: string): void {
  if (!db.get("SELECT 1 FROM runs WHERE task_id=? AND id=? AND status='failed' AND ended_at IS NOT NULL", taskId, runId) ||
      !inspectLineage(db, taskId, runId, new SqliteProjectAccess(db), true)) {
    throw new RdError(ErrorCodes.fenced, '待重试的执行尚未结束或授权来源无法确认');
  }
}
