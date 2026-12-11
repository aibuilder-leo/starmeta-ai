import { randomUUID } from 'node:crypto';
import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { ControlPlaneDeps } from './deps';

/** 外部评测结果（T6 评测接入点）：只存储与展示，与平台自动计算的质量分并列，不影响权限。 */
export const EvaluationBody = z.strictObject({
  requestId: z.string().min(1).max(120),
  projectId: z.string().min(1).max(200),
  source: z.string().trim().min(1).max(80),
  taskId: z.string().min(1).max(200).optional(),
  score: z.number().min(0).max(1),
  dimensions: z.record(z.string().trim().min(1).max(40), z.number().min(0).max(1)).refine((value) => Object.keys(value).length <= 20, '评测维度最多 20 个').default({}),
  note: z.string().max(500).default(''),
});
export type EvaluationBody = z.infer<typeof EvaluationBody>;

export function recordEvaluation(deps: ControlPlaneDeps, employeeId: string, body: EvaluationBody, createdBy: string) {
  if (!deps.store.getEmployee(employeeId) || !deps.store.employeeProjects(employeeId).includes(body.projectId)) throw new RdError(ErrorCodes.not_found, '员工不存在');
  if (body.taskId) {
    const task = deps.store.getTask(body.taskId);
    if (!task || task.employee_id !== employeeId || task.project_id !== body.projectId) throw new RdError(ErrorCodes.validation, '评测关联的工作项不属于该员工与项目');
  }
  const db = deps.store.database;
  const existing = db.get<{ id: string; employee_id: string; score: number }>('SELECT id, employee_id, score FROM employee_evaluations WHERE request_id = ?', body.requestId);
  if (existing) {
    if (existing.employee_id !== employeeId || existing.score !== body.score) throw new RdError(ErrorCodes.idempotency_conflict, '请求编号已用于其他评测');
    return { status: 200, body: { evaluation: { id: existing.id } } };
  }
  const id = 'eval_' + randomUUID();
  db.run(`INSERT INTO employee_evaluations(id, employee_id, project_id, source, task_id, score, dimensions_json, note, created_by, request_id, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, employeeId, body.projectId, body.source, body.taskId ?? null, body.score, JSON.stringify(body.dimensions), body.note, createdBy, body.requestId, new Date().toISOString());
  deps.store.audit('employee.evaluation_recorded', `记录外部评测 ${id}：${body.source}，项目 ${body.projectId}，得分 ${body.score}`, { employeeId, taskId: body.taskId ?? null });
  return { status: 201, body: { evaluation: { id } } };
}
