import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import type { EvaluationBody } from '@starmeta-ai/contracts/rd';
import type { ControlPlaneDeps } from './deps';

export { EvaluationBody } from '@starmeta-ai/contracts/rd';

export function recordEvaluation(deps: ControlPlaneDeps, employeeId: string, body: EvaluationBody, createdBy: string) {
  if (!deps.store.getEmployee(employeeId) || !deps.store.readyEmployeeProjects(employeeId).includes(body.projectId)) throw new RdError(ErrorCodes.not_found, '员工不存在');
  if (body.taskId) {
    const task = deps.store.getTask(body.taskId);
    if (!task || task.employee_id !== employeeId || task.project_id !== body.projectId) throw new RdError(ErrorCodes.validation, '评测关联的工作项不属于该员工与项目');
  }
  const db = deps.store.database;
  const existing = db.get<{ id: string; employee_id: string; project_id: string; score: number; source: string; task_id: string | null; dimensions_json: string; note: string; created_by: string }>('SELECT * FROM employee_evaluations WHERE request_id = ?', body.requestId);
  if (existing) {
    if (existing.employee_id !== employeeId || existing.score !== body.score || existing.project_id !== body.projectId
      || existing.created_by !== createdBy || existing.source !== body.source || existing.note !== body.note || existing.task_id !== (body.taskId ?? null)
      || !isDeepStrictEqual(JSON.parse(existing.dimensions_json), body.dimensions)) throw new RdError(ErrorCodes.idempotency_conflict, '请求编号已用于其他评测');
    return { status: 200, body: { evaluation: { id: existing.id } } };
  }
  const id = 'eval_' + randomUUID();
  db.run(`INSERT INTO employee_evaluations(id, employee_id, project_id, source, task_id, score, dimensions_json, note, created_by, request_id, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, employeeId, body.projectId, body.source, body.taskId ?? null, body.score, JSON.stringify(body.dimensions), body.note, createdBy, body.requestId, new Date().toISOString());
  deps.store.audit('employee.evaluation_recorded', `记录外部评测 ${id}，项目 ${body.projectId}，得分 ${body.score}`, { employeeId, taskId: body.taskId ?? null });
  return { status: 201, body: { evaluation: { id } } };
}
