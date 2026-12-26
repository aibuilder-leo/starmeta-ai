import type { Db } from '../db';

export type EmployeeProjectPermission = {
  read: boolean;
  write: boolean;
  test: boolean;
  publish: boolean;
};

const defaults: EmployeeProjectPermission = { read: true, write: true, test: true, publish: true };

export { canReadEmployeeProject } from '../knowledge-access';

export function ensureEmployeeProjectPermissions(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS employee_project_permissions (
      employee_id TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      can_read INTEGER NOT NULL DEFAULT 1 CHECK(can_read IN (0,1)),
      can_write INTEGER NOT NULL DEFAULT 1 CHECK(can_write IN (0,1)),
      can_test INTEGER NOT NULL DEFAULT 1 CHECK(can_test IN (0,1)),
      can_publish INTEGER NOT NULL DEFAULT 1 CHECK(can_publish IN (0,1)),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(employee_id, project_id)
    );
    INSERT OR IGNORE INTO employee_project_permissions(employee_id,project_id,updated_at)
      SELECT employee_id,project_id,created_at FROM employee_projects;
  `);
}

export function employeeProjectPermission(db: Db, employeeId: string, projectId: string): EmployeeProjectPermission {
  const row = db.get<{ can_read: number; can_write: number; can_test: number; can_publish: number }>(
    'SELECT can_read,can_write,can_test,can_publish FROM employee_project_permissions WHERE employee_id=? AND project_id=?', employeeId, projectId,
  );
  if (!row) return { ...defaults };
  return { read: row.can_read === 1, write: row.can_write === 1, test: row.can_test === 1, publish: row.can_publish === 1 };
}

export function listEmployeeProjectPermissions(db: Db, employeeId: string) {
  return db.all<{ projectId: string; projectName: string; read: number; write: number; test: number; publish: number; updatedAt: string }>(
    `SELECT p.id AS projectId,p.name AS projectName,ep.can_read AS read,ep.can_write AS write,
      ep.can_test AS test,ep.can_publish AS publish,ep.updated_at AS updatedAt
     FROM employee_projects a JOIN projects p ON p.id=a.project_id
     LEFT JOIN employee_project_permissions ep ON ep.employee_id=a.employee_id AND ep.project_id=a.project_id
     WHERE a.employee_id=? ORDER BY p.name,p.id`, employeeId,
  ).map(row => ({ projectId: row.projectId, projectName: row.projectName,
    read: row.read !== 0, write: row.write !== 0, test: row.test !== 0, publish: row.publish !== 0, updatedAt: row.updatedAt }));
}

export function updateEmployeeProjectPermission(db: Db, employeeId: string, projectId: string,
  input: EmployeeProjectPermission & { expectedVersion: number }, now = new Date().toISOString()) {
  if (!db.get('SELECT 1 FROM employee_projects WHERE employee_id=? AND project_id=?', employeeId, projectId)) {
    throw new Error('employee_project_not_assigned');
  }
  const employee = db.get<{ version: number }>('SELECT version FROM employees WHERE id=?', employeeId);
  if (!employee || employee.version !== input.expectedVersion) throw new Error('employee_version_conflict');
  db.run(`INSERT INTO employee_project_permissions(employee_id,project_id,can_read,can_write,can_test,can_publish,updated_at)
    VALUES (?,?,?,?,?,?,?) ON CONFLICT(employee_id,project_id) DO UPDATE SET can_read=excluded.can_read,
    can_write=excluded.can_write,can_test=excluded.can_test,can_publish=excluded.can_publish,updated_at=excluded.updated_at`,
    employeeId, projectId, input.read ? 1 : 0, input.write ? 1 : 0, input.test ? 1 : 0, input.publish ? 1 : 0, now);
  const updated = db.get<{ version: number }>('UPDATE employees SET version=version+1,updated_at=? WHERE id=? AND version=? RETURNING version', now, employeeId, input.expectedVersion);
  if (!updated) throw new Error('employee_version_conflict');
  return { employeeId, projectId, permissions: { read: input.read, write: input.write, test: input.test, publish: input.publish }, version: updated.version };
}

export function removeEmployeeProjectPermission(db: Db, employeeId: string, projectId: string): void {
  db.run('DELETE FROM employee_project_permissions WHERE employee_id=? AND project_id=?', employeeId, projectId);
}
