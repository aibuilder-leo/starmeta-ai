import { randomUUID } from 'node:crypto';
import { ErrorCodes, RdError, requestHash, type CallerContext, type EmployeeAccess } from '@starmeta-ai/contracts/rd';
import type { CompiledEmployeeConfiguration } from '../agent-config';
import { dropEmployeeProjectAccess } from '../employee-access';
import { sandboxAvailable } from '../runtime-sandbox';
import type { EmployeeRow, Store } from '../store';
import { readOnlyProbe } from '../workspace';
import type { ControlPlaneDeps } from './deps';
import { prepareCleanEmployeeRevision } from './private-skills';
import { recordP1Audit } from '../p1/project-access';
import * as shared from './shared';
import { ensureEmployeeProjectPermissions, removeEmployeeProjectPermission } from '../p1/employee-project-permissions';

type Inspection = EmployeeAccess['projectReadiness'][number];
export type ProjectChange = { id: string; projectId: string; actor: string; add: boolean; expectedVersion: number };

// Membership changes have already committed and fenced all new work. Interrupt outstanding turns too.
export async function stopSuspendedAssignments(deps: ControlPlaneDeps, projectId: string, userId: string) {
  const roots = deps.store.database.all<{ id: string }>(`
    SELECT DISTINCT COALESCE(t.root_task_id,t.id) AS id FROM tasks t
    JOIN employee_projects ep ON ep.project_id=t.project_id AND ep.status='suspended'
    JOIN employees e ON e.id=ep.employee_id AND e.owner_user_id=?
    WHERE t.project_id=? AND t.state IN ('queued','understanding','running','verifying','waiting')
      AND (t.employee_id=e.id OR EXISTS (
        SELECT 1 FROM team_members m WHERE m.root_task_id=t.id AND m.employee_id=e.id AND m.state!='left'
      ))`, userId, projectId);
  await Promise.all(roots.map(async ({ id }) => {
    const task = deps.store.mustTask(id);
    try {
      await deps.lifecycle.stop(id, { expectedVersion: task.version, intent: 'pause' }, 'suspended-' + randomUUID());
    } catch {
      deps.controllers.get(id)?.abort();
      deps.store.audit('employee.suspension_pending', '员工授权变更，检查工作项的停止状态', { taskId: id });
    }
  }));
}

export async function inspectAssignment(deps: ControlPlaneDeps, employee: EmployeeRow, projectId: string,
  projectIds: string[], configuration: CompiledEmployeeConfiguration): Promise<Inspection> {
  const failed = (message: string): Inspection => ({ projectId, status: 'needs_setup', message });
  const project = deps.store.mustProject(projectId);
  if (employee.environment_id !== 'env_local' || (deps.runtime.id !== 'fake' && !sandboxAvailable()))
    return failed('执行环境不可用');
  const spec = { name: employee.name, templateId: employee.template_id, projectIds };
  try {
    const provider = deps.workstationProvider();
    const ensured = await provider.ensure(employee.id, spec);
    deps.store.v3.upsertWorkstation({ employeeId: employee.id, provider: provider.id, remoteRef: ensured.remoteRef,
      state: ensured.state, spec, lastSeenAt: new Date().toISOString() });
    if (ensured.state !== 'online') return failed('工位未上线');
  } catch {
    return failed('工位拉起失败，请重试');
  }
  try {
    if (shared.killSwitch(deps)) return failed('平台已紧急停用');
    const probe = readOnlyProbe(project.repo_path, project.base_branch);
    if (!probe.ok) return failed(probe.message);
    if (deps.runtime.id === 'dsh') {
      if (!shared.modelRouteConfigured(deps) || !deps.runtime.probe) return failed('模型或运行环境未就绪');
      const baseSha = deps.workspace.resolveBaseline(project.repo_path, project.base_branch);
      const revisionId = configuration.manifest.revisionId;
      const place = deps.workspace.readView({ repoPath: project.repo_path,
        publicNumber: 'setup-' + requestHash([employee.id, revisionId, projectId, baseSha]).slice(-32), baseSha });
      await deps.runtime.probe({ employeeId: employee.id, revisionId, bundlePath: configuration.bundlePath,
        bundleHash: configuration.manifest.bundleHash }, place.cwd);
    }
    return { projectId, status: 'ready', message: '工位和仓库检查通过' };
  } catch {
    return failed('仓库或运行环境检查失败，请重试');
  }
}

export function saveInspection(store: Store, id: string, result: Inspection) {
  store.database.run("UPDATE employee_projects SET status=?, message=? WHERE employee_id=? AND project_id=? AND status!='suspended'",
    result.status, result.message, id, result.projectId);
}

function ensureIdle(deps: ControlPlaneDeps, id: string, projectId: string) {
  const db = deps.store.database;
  // Include planned assignees before a design is handed off, not just the current task lead.
  const blockers = db.raw.prepare(`
    WITH related(id) AS (
      SELECT id FROM tasks WHERE employee_id=$employee
      UNION SELECT root_task_id FROM team_members WHERE employee_id=$employee AND state!='left'
      UNION SELECT root_id FROM session_team_selection WHERE employee_id=$employee
      UNION SELECT root_task_id FROM team_tasks WHERE owner_employee_id=$employee
      UNION SELECT root_id FROM parallel_lanes WHERE owner_id=$employee
      UNION SELECT id FROM tasks WHERE source_kind='task_card' AND json_valid(source_ref_json)
        AND $employee IN (json_extract(source_ref_json,'$.buildEmployeeId'),json_extract(source_ref_json,'$.reviewEmployeeId'))
    )
    SELECT t.public_number FROM tasks t JOIN related r ON t.id=r.id WHERE t.project_id=$project AND (
      t.state NOT IN ('done','partial','cancelled','failed','stopped') OR t.stopping=1 OR
      EXISTS (SELECT 1 FROM design_handoffs WHERE design_task_id=t.id AND state!='done') OR
      EXISTS (SELECT 1 FROM execution_handles WHERE session_id=t.id AND state NOT IN ('succeeded','failed','stopped_confirmed')) OR
      EXISTS (SELECT 1 FROM sandboxes WHERE task_id=t.id AND state IN ('ready','acquiring','releasing','release_unconfirmed')) OR
      EXISTS (SELECT 1 FROM tasks child WHERE child.parent_task_id=t.id
        AND child.state NOT IN ('done','partial','cancelled','failed','stopped'))
    ) LIMIT 10`).all({ $employee: id, $project: projectId });
  if (blockers.length) throw new RdError(ErrorCodes.conflict,
    '请先处理以下工作项并确认执行资源已释放：' + blockers.map(row => row.public_number).join('、'));
  if (db.get(`SELECT 1 FROM sandboxes s WHERE employee_id=? AND state IN ('ready','acquiring','releasing','release_unconfirmed')
    AND NOT EXISTS (SELECT 1 FROM tasks WHERE id=s.task_id)`, id))
    throw new RdError(ErrorCodes.conflict, '员工有尚未确认释放的沙箱，请稍后重试');
}

export async function changeEmployeeProject(deps: ControlPlaneDeps, input: ProjectChange, key: string | undefined,
  guard: () => CallerContext | undefined) {
  const { id, projectId, actor, add, expectedVersion } = input;
  const { store } = deps;
  const db = store.database;
  ensureEmployeeProjectPermissions(db);
  const validate = () => {
    guard();
    const employee = store.mustEmployee(id);
    store.mustProject(projectId);
    if (employee.version !== expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工已更新，请刷新后重试');
    if (employee.state === 'creating') throw new RdError(ErrorCodes.conflict, '员工正在初始化，请稍后重试');
    const projects = store.employeeProjects(id);
    if (add) {
      if (shared.killSwitch(deps) || employee.state === 'disabled') throw new RdError(ErrorCodes.forbidden, '已停用，不能分配员工');
      if (!projects.includes(projectId) && projects.length >= 100) throw new RdError(ErrorCodes.conflict, '最多可以分配 100 个项目');
    } else {
      if (!projects.includes(projectId)) throw new RdError(ErrorCodes.not_found, '未分配此项目');
      if (!employee.owner_user_id && projects.length === 1) throw new RdError(ErrorCodes.conflict, '原有共管员工必须保留至少一个项目');
      ensureIdle(deps, id, projectId);
    }
    return employee;
  };
  const caller = guard();
  return shared.idempotent(deps, key && 'employee.project.' + requestHash([actor, key]), input, async () => {
    const employee = validate();
    const active = store.activeEmployeeProjects(id);
    const next = active.filter(p => p !== projectId);
    if (add) next.push(projectId);
    const clean = (!add || !active.includes(projectId)) ? await prepareCleanEmployeeRevision(deps, id) : undefined;
    let inspection: Inspection | undefined;
    if (add) {
      const config = clean?.configuration ?? await shared.configuration(deps, employee);
      if (!config) throw new RdError(ErrorCodes.not_ready, '请先完成员工配置');
      validate();
      inspection = await inspectAssignment(deps, employee, projectId, next, config);
    }
    store.atomic(() => {
      validate();
      if (inspection) {
        store.bindEmployeeProject(id, projectId);
        ensureEmployeeProjectPermissions(db);
        db.run('UPDATE employee_projects SET status=?,message=? WHERE employee_id=? AND project_id=?',
          inspection.status, inspection.message, id, projectId);
      } else {
        dropEmployeeProjectAccess(db, id, projectId);
        removeEmployeeProjectPermission(db, id, projectId);
        db.run('DELETE FROM employee_projects WHERE employee_id=? AND project_id=?', id, projectId);
      }
      const ready = store.readyEmployeeProjects(id);
      const bound = store.employeeProjects(id);
      const updated = store.patchEmployee(id, expectedVersion, {
        project_id: ready[0] ?? next[0] ?? bound[0] ?? null,
        active_revision_id: clean?.revisionId ?? employee.active_revision_id,
        caps_json: JSON.stringify(shared.caps(ready.length > 0, bound.length > 0)),
        setup_json: JSON.stringify({ projectBound: bound.length > 0, readOnlyProbe: ready.length > 0, message: '项目分配已更新' }),
      });
      const action = add ? 'employee.assigned' : 'employee.unassigned';
      if (caller) recordP1Audit(db, caller, { projectId, employeeId: id, action, targetType: 'employee', targetId: id,
        version: updated.version, summary: add ? '已更新项目员工分配' : '员工已移出项目' }, new Date().toISOString());
      else store.audit(action, JSON.stringify({ projectId, actor }), { employeeId: id });
    });
    clean?.activate();
    return { status: 200, body: { ok: true } };
  });
}
