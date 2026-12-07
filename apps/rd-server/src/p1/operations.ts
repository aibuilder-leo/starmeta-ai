import { requestHash, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { canRegisterProject, type PlatformAdmin } from './project-admin';
import { ProjectAccessError, recordP1Audit, type SqliteProjectAccess } from './project-access';

export interface P1OperationsPort {
  setKillSwitch(enabled: boolean, key: string): Promise<{ status: number; body: unknown }>;
  setEmployeeState(id: string, body: { expectedVersion: number; state: 'paused' | 'disabled' | 'ready' }, key: string): Promise<{ status: number; body: unknown }>;
}

/** 企业模式的止损操作：紧急停用只给平台管理员，暂停员工给员工所属全部项目的负责人或平台管理员。 */
export class P1Operations {
  constructor(private readonly db: Db, private readonly access: SqliteProjectAccess, private readonly admins: readonly PlatformAdmin[]) {}

  isPlatformAdmin(caller: CallerContext): boolean {
    return canRegisterProject(this.db, caller, this.admins);
  }

  private scopedKey(caller: CallerContext, op: string, key: string): string {
    return `p1.${op}.` + requestHash([caller.issuer, caller.subjectId, key]);
  }

  private projectIds(): string[] {
    return this.db.all<{ id: string }>('SELECT id FROM projects ORDER BY id').map(({ id }) => id);
  }

  private employeeProjects(employeeId: string): string[] {
    return this.db.all<{ project_id: string }>('SELECT project_id FROM employee_projects WHERE employee_id=? ORDER BY project_id', employeeId)
      .map(({ project_id }) => project_id);
  }

  canManageEmployee(caller: CallerContext, employeeId: string): boolean {
    if (this.isPlatformAdmin(caller)) return true;
    const projects = this.employeeProjects(employeeId);
    return projects.length > 0 && projects.every((projectId) => this.access.allows(caller, 'manage_project', { projectId, kind: 'project' }));
  }

  async killSwitch(caller: CallerContext, port: P1OperationsPort, enabled: boolean, key: string) {
    if (!this.isPlatformAdmin(caller)) throw new ProjectAccessError('forbidden');
    const result = await port.setKillSwitch(enabled, this.scopedKey(caller, 'kill-switch', key));
    if (result.status < 300) {
      const at = new Date().toISOString();
      for (const projectId of this.projectIds()) recordP1Audit(this.db, caller, {
        projectId, action: 'p1.kill_switch', targetType: 'platform', targetId: 'kill_switch',
        summary: enabled ? '平台管理员开启紧急停用' : '平台管理员解除紧急停用',
      }, at);
    }
    return result;
  }

  async employeeState(caller: CallerContext, port: P1OperationsPort, employeeId: string,
    body: { expectedVersion: number; state: 'paused' | 'disabled' | 'ready' }, key: string) {
    if (!this.db.get('SELECT id FROM employees WHERE id=?', employeeId)) throw new ProjectAccessError('not_found');
    if (!this.canManageEmployee(caller, employeeId)) throw new ProjectAccessError('forbidden');
    const result = await port.setEmployeeState(employeeId, body, this.scopedKey(caller, 'employee-state', key));
    if (result.status < 300) {
      const at = new Date().toISOString();
      const label = body.state === 'paused' ? '暂停接活' : body.state === 'disabled' ? '停用' : '恢复接活';
      for (const projectId of this.employeeProjects(employeeId)) recordP1Audit(this.db, caller, {
        projectId, employeeId, action: 'p1.employee_state', targetType: 'employee', targetId: employeeId, summary: `员工${label}`,
      }, at);
    }
    return result;
  }
}
