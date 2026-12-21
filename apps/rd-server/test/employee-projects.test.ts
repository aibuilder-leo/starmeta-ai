import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { FakeRuntime } from '../src/runtime';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';
import { issuer, openGate, openPair } from './p1-pair';

const hire = { name: '小云', requestId: 'employee', skills: ['code', 'review'] };

it('allows a zero-project user to hire, assign, share and withdraw an employee without losing personal access', async () => {
  const { server, signIn, dir } = openPair();
  try {
    await server.ready;
    const alice = await signIn('alice');
    const bob = await signIn('bob');
    const other = await signIn('mallory');
    expect((await bob.read('/projects')).json().projects).toEqual([]);
    expect((await bob.read('/employee-templates')).json().templates.length).toBeGreaterThan(0);
    const response = await bob.write('POST', '/employees', hire, 'create');
    expect(response.statusCode, response.body).toBe(201);
    const { employee } = response.json();
    const path = '/employees/' + employee.id;
    expect(employee).toMatchObject({ ownership: 'mine', canManage: true, canChat: true, state: 'ready',
      projectIds: [], projectId: null, projectReadiness: [], caps: { readCode: 'missing', editCode: 'missing' } });
    expect(server.cp.store.v3.getWorkstation(employee.id)).toBeUndefined();
    expect((await bob.read('/overview')).json().employees).toMatchObject([{ id: employee.id }]);
    expect((await bob.read(path + '/stats')).statusCode).toBe(200);
    expect((await bob.read(path + '/connections')).statusCode).toBe(200);
    for (const user of [alice, other]) {
      expect((await user.read('/employees')).json().employees).toEqual([]);
      for (const sub of ['', '/stats', '/connections', '/model']) expect((await user.read(path + sub)).statusCode).toBe(404);
    }
    const registered = await alice.write('POST', '/projects', { requestId: 'bob-repo', name: '测试项目',
      repoPath: server.cp.store.mustProject('prj_demo').repo_path, codeHostKind: 'fake', firstOwner: { issuer, sub: 'bob' } }, 'register');
    expect(registered.statusCode, registered.body).toBe(201);
    const projectId = registered.json().project.id;
    const project = '/projects/' + projectId;
    const route = path + project;
    const members = (await bob.read(project + '/members')).json();
    expect((await bob.write('PUT', project + '/members/' + other.userId, { role: 'member', expectedVersion: members.version }, 'add')).statusCode).toBe(200);
    const input = { expectedVersion: employee.version };
    const bound = await bob.write('PUT', route, input, 'bind');
    expect(bound.statusCode, bound.body).toBe(200);
    expect((await bob.write('PUT', route, input, 'bind')).statusCode).toBe(200);
    expect((await bob.write('PUT', route, input, 'stale')).statusCode).toBe(409);
    const shared = (await other.read(path)).json().employee;
    expect(shared).toMatchObject({ ownership: 'shared', canManage: false, canChat: true, projectIds: [projectId],
      projectReadiness: [{ projectId, status: 'ready' }] });
    const current = { expectedVersion: shared.version };
    expect((await other.write('DELETE', route, current, 'remove')).statusCode).toBe(403);
    expect((await other.write('POST', path + '/state', { ...current, state: 'paused' }, 'pause')).statusCode).toBe(403);
    const nextMembership = (await bob.read(project + '/members')).json();
    expect((await bob.write('PUT', project + '/members/' + other.userId, {
      role: 'owner', expectedVersion: nextMembership.version,
    }, 'co-owner')).statusCode).toBe(200);
    expect((await other.read(path + '/skill-proposals')).statusCode).toBe(403);
    expect((await other.write('POST', path + '/skills', { ...current, skills: ['code'] }, 'other-skills')).statusCode).toBe(403);
    expect((await bob.read(path + '/skill-proposals')).statusCode).toBe(200);
    const unbound = await bob.write('DELETE', route, current, 'remove');
    expect(unbound.statusCode, unbound.body).toBe(200);
    expect((await bob.write('DELETE', route, current, 'remove')).statusCode).toBe(200);
    expect((await other.read(path)).statusCode).toBe(404);
    expect((await bob.read(path)).json().employee).toMatchObject({ projectId: null, projectIds: [], canChat: true });
    expect(server.cp.store.readyEmployeeProjects(employee.id)).toEqual([]);
    const patched = await bob.write('POST', path + '/skills', {
      expectedVersion: (await bob.read(path)).json().employee.version, skills: ['code'],
    }, 'skills');
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().employee).toMatchObject({ skills: ['code'], projectIds: [], ownership: 'mine' });
    const audit = server.cp.store.database.all(`SELECT action FROM audit_log WHERE project_id=? AND employee_id=?
      AND actor_subject_id=? ORDER BY rowid`, projectId, employee.id, bob.userId);
    expect(audit).toEqual([{ action: 'employee.assigned' }, { action: 'employee.unassigned' }]);
  } finally { await server.release(); removeTestDir(dir); }
});

it('isolates project setup failures, permits retry and never promotes the failed first project', async () => {
  const server = tempServer();
  try {
    await server.ready;
    const { cp } = server;
    const demo = cp.store.mustProject('prj_demo');
    cp.store.database.run(`INSERT INTO projects(id,name,repo_path,base_branch,display_http_url,test_commands_json,protected_paths_json)
      SELECT 'broken','未就绪项目',repo_path||'/absent',base_branch,display_http_url,test_commands_json,protected_paths_json
      FROM projects WHERE id='prj_demo'`);
    const response = await server.app.inject({ method: 'POST', url: '/api/employees',
      headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'create' },
      payload: { ...hire, projectIds: ['broken', demo.id] } });
    expect(response.statusCode, response.body).toBe(201);
    const { employee } = response.json();
    expect(employee).toMatchObject({ canChat: true, state: 'ready', projectId: demo.id, projectReadiness: [
      { projectId: 'broken', status: 'needs_setup' }, { projectId: demo.id, status: 'ready' }] });
    expect(cp.store.readyEmployeeProjects(employee.id)).toEqual([demo.id]);
    cp.store.database.run("UPDATE projects SET repo_path=? WHERE id='broken'", demo.repo_path);
    const retry = await server.app.inject({ method: 'PUT', url: '/api/employees/' + employee.id + '/projects/broken',
      headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'retry' }, payload: { expectedVersion: employee.version } });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(cp.store.readyEmployeeProjects(employee.id)).toEqual(['broken', demo.id]);
  } finally { await server.release(); removeTestDir(server.dir); }
});

it('checks the named review employee on assignment and preserves an in-flight read-only trial when saving unchanged skills', async () => {
  const runtime = new FakeRuntime();
  const server = tempServer({ runtime });
  try {
    await server.ready;
    acknowledgeCloud(server);
    const { app, cp } = server;
    const projectId = 'prj_demo';
    const send = (url: string, key: string, payload: object, method: 'POST' | 'PUT' = 'POST') => app.inject({
      method, url: '/api/employees' + url, payload,
      headers: { authorization: 'Bearer dev-session', 'idempotency-key': key },
    });
    const created = await send('', 'hire-reviewer', { ...hire, skills: ['review'], templateId: 'review-engineer',
      templateVersion: '1.1.0', projectIds: [] });
    expect(created.statusCode, created.body).toBe(201);
    const { employee } = created.json();
    const path = '/' + employee.id;
    const trial = (key: string) => send(path + '/onboarding', key, { requestId: randomUUID(), projectId });
    const denied = await trial('unassigned');
    expect(denied.statusCode, denied.body).toBe(409);
    expect(cp.store.database.all('SELECT id FROM tasks')).toEqual([]);
    const bound = await send(path + '/projects/' + projectId, 'assign', { expectedVersion: employee.version }, 'PUT');
    expect(bound.statusCode, bound.body).toBe(200);
    runtime.deferExecute = true;
    const result = await trial('assigned');
    expect(result.statusCode, result.body).toBe(201);
    const taskId = result.json().task.id;
    expect(cp.store.mustTask(taskId)).toMatchObject({ employee_id: employee.id, analysis_mode: 'code_only', state: 'running' });
    runtime.deferExecute = false;
    const saved = await send(path + '/skills', 'save', { skills: ['review'], expectedVersion: cp.store.mustEmployee(employee.id).version });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(cp.store.mustTask(taskId).state).toBe('running');
  } finally { await server.release(); removeTestDir(server.dir); }
});

it('blocks withdrawal while delivery awaits approval and leaves authorization intact', async () => {
  const pair = openPair();
  try {
    const { alice, projectId } = await openGate(pair, 'withdraw');
    const employee = (await alice.read('/employees')).json().employees[0];
    const result = await alice.write('DELETE', '/employees/' + employee.id + '/projects/' + projectId,
      { expectedVersion: employee.version }, 'busy');
    expect(result.statusCode, result.body).toBe(409);
    expect(result.json().error.message).toContain('工作项');
    expect(pair.server.cp.store.readyEmployeeProjects(employee.id)).toContain(projectId);
  } finally { await pair.server.release(); removeTestDir(pair.dir); }
}, 60_000);

it('exposes project permission matrix and a real member directory for project management', async () => {
  const { server, signIn, dir } = openPair();
  try {
    await server.ready;
    const alice = await signIn('alice');
    const bob = await signIn('bob');
    const registered = await alice.write('POST', '/projects', { requestId: 'p0-matrix-repo', name: '矩阵项目',
      repoPath: server.cp.store.mustProject('prj_demo').repo_path, codeHostKind: 'fake', firstOwner: { issuer, sub: 'alice' } }, 'p0-matrix-register');
    expect(registered.statusCode, registered.body).toBe(201);
    const projectId = registered.json().project.id as string;
    const candidates = await alice.read('/projects/' + projectId + '/member-candidates');
    expect(candidates.statusCode, candidates.body).toBe(200);
    expect(candidates.json().candidates.map((item: { displayName: string }) => item.displayName)).toContain('alice');
    const hired = await alice.write('POST', '/employees', { name: '矩阵员工', requestId: 'p0-matrix-employee',
      responsibility: '矩阵验证', skills: ['code'], projectIds: [projectId], templateId: 'fullstack-engineer' }, 'p0-matrix-hire');
    expect(hired.statusCode, hired.body).toBe(201);
    const employeeId = hired.json().employee.id as string;
    const before = await alice.read('/employees/' + employeeId + '/project-permissions');
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json().permissions).toMatchObject([{ projectId, read: true, write: true, test: true, publish: true }]);
    const updated = await alice.write('PUT', '/employees/' + employeeId + '/project-permissions/' + projectId, {
      expectedVersion: before.json().version, read: true, write: false, test: false, publish: false,
    }, 'p0-matrix-permission');
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().permissions).toEqual({ read: true, write: false, test: false, publish: false });
    expect(server.cp.store.database.get('SELECT can_write FROM employee_project_permissions WHERE employee_id=? AND project_id=?', employeeId, projectId)).toEqual({ can_write: 0 });
    expect(bob.userId).toBeTruthy();
  } finally { await server.release(); removeTestDir(dir); }
});
