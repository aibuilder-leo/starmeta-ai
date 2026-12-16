import type { EmployeeAccess, EmployeeState } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';
import type { Store } from './store';

type Assignment = EmployeeAccess['projectReadiness'][number] & { role: string | null };

/** A personal employee stays visible to its creator. Project access never follows ownership. */
export function readEmployeeAccess(store: Pick<Store, 'database'>, id: string, userId: string,
  visibleProjectIds: readonly string[], isAdmin: boolean): EmployeeAccess | undefined {
  const db = store.database;
  const employee = db.get<{ owner_user_id: string | null; state: EmployeeState }>(
    'SELECT owner_user_id,state FROM employees WHERE id=?', id);
  if (!employee) return undefined;
  const local = userId === 'local' && !db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_users'");
  const mine = employee.owner_user_id === userId;
  const legacy = employee.owner_user_id === null;
  const assignments = local
    ? db.all<Assignment>("SELECT project_id AS projectId,status,message,'owner' AS role FROM employee_projects WHERE employee_id=? ORDER BY rowid", id)
    : db.all<Assignment>(`SELECT ep.project_id AS projectId,ep.status,ep.message,m.role FROM employee_projects ep
        LEFT JOIN p1_project_members m ON m.project_id=ep.project_id AND m.user_id=?
        WHERE ep.employee_id=? ORDER BY ep.rowid`, userId, id);
  const visible = assignments.filter(row => local ||
    (row.role && visibleProjectIds.includes(row.projectId) && (row.status !== 'suspended' || mine || row.role === 'owner')));
  if (!mine && !local && !visible.length) return undefined;
  const legacyManager = legacy && assignments.length > 0 && visible.length === assignments.length && visible.every(row => row.role === 'owner');
  return {
    ownership: mine ? 'mine' : legacy ? 'legacy' : 'shared',
    canManage: mine || local || isAdmin || legacyManager,
    canChat: employee.state === 'ready' && (mine || local || visible.some(row => row.status !== 'suspended')),
    projectReadiness: visible.map(({ projectId, status, message }) => ({ projectId, status, message })),
  };
}

/** Run in the same transaction as an unassignment or a suspension. Restoring the
 * project relationship must not restore former group invitations or automation. */
export function dropEmployeeProjectAccess(db: Db, employeeId: string, projectId: string): void {
  const at = new Date().toISOString();
  db.run(`UPDATE chat_groups SET version=version+1,updated_at=? WHERE project_id=? AND id IN
    (SELECT group_id FROM chat_group_members WHERE member_kind='employee' AND member_id=?)`, at, projectId, employeeId);
  db.run('DELETE FROM group_teams WHERE lead_id=? AND group_id IN (SELECT id FROM chat_groups WHERE project_id=?)', employeeId, projectId);
  db.run(`DELETE FROM chat_group_members WHERE member_kind='employee' AND member_id=? AND group_id IN
    (SELECT id FROM chat_groups WHERE project_id=?)`, employeeId, projectId);
  db.run(`INSERT INTO trigger_events(trigger_id,type,payload_json,at)
    SELECT id,'trigger.state_changed',?,? FROM triggers WHERE project_id=? AND employee_id=? AND state!='disabled'`,
  JSON.stringify({ state: 'disabled', event: 'employee_unassigned' }), at, projectId, employeeId);
  db.run(`UPDATE triggers SET state='disabled',state_reason='employee_unassigned',next_run_at=NULL,
    approved_version=NULL,api_token_hash=NULL,version=version+1,updated_at=?
    WHERE project_id=? AND employee_id=? AND state!='disabled'`, at, projectId, employeeId);
  db.run(`DELETE FROM system_logins WHERE employee_id=? AND system_id IN
    (SELECT id FROM project_systems WHERE project_id=?)`, employeeId, projectId);
}
