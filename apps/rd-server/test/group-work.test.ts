import { expect, it } from 'vitest';
import type { ChatRun } from '../src/chat/service';
import { removeTestDir, tempServer } from './helpers';
import { issuer, openPair } from './p1-pair';

it('pins the selected lead through both model rounds and rolls back an invalid automatic plan', async () => {
  const calls: ChatRun[] = [];
  let changeLead = true;
  const server = tempServer({ chatRuntime: { async run(input) {
    calls.push(input);
    const { employees } = JSON.parse(input.text);
    if (!employees) return input.emit('{"summary":"错误分工","acceptance":[],"subject":"不应开工"}');
    const lead = employees.find((e: { canLead: boolean }) => e.canLead).employeeId;
    const ids = ['E1', 'E2'];
    input.emit(JSON.stringify({ name: '专用群', reason: '按能力选择', employeeIds: ids,
      leadEmployeeId: changeLead ? ids.find(id => id !== lead) : lead }));
  } } });
  try {
    await server.ready;
    const projectId = 'prj_demo';
    const hire = async (name: string) => (await server.cp.createEmployee({
      name, responsibility: '开发', skills: ['code'], projectIds: [projectId], requestId: name,
    }, name)).body.employee.id;
    await hire('开发');
    const leadEmployeeId = await hire('私聊主程');
    const post = () => server.app.inject({ method: 'POST', url: '/api/groups/auto', headers: { authorization: 'Bearer dev-session' },
      payload: { projectId, leadEmployeeId, requestId: 'auto', text: '新增导出功能' } });
    expect((await post()).statusCode).toBeGreaterThanOrEqual(400);
    expect(calls).toHaveLength(2);
    changeLead = false;
    expect((await post()).statusCode).toBeGreaterThanOrEqual(400);
    expect(calls).toHaveLength(5);
    expect(calls.every(input => input.employeeId === leadEmployeeId)).toBe(true);
    expect(server.cp.store.database.all('SELECT id FROM chat_groups')).toHaveLength(0);
    expect(server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
  } finally { await server.release(); removeTestDir(server.dir); }
});

it('dissolves a manual group without deleting its messages or audit entry', async () => {
  const server = tempServer();
  try {
    await server.ready;
    const employee = (await server.cp.createEmployee({ name: '群员工', responsibility: '讨论', skills: ['code'], projectIds: ['prj_demo'], requestId: 'dissolve-employee' }, 'dissolve-employee')).body.employee.id;
    const created = await server.app.inject({ method: 'POST', url: '/api/groups', headers: { authorization: 'Bearer dev-session' },
      payload: { projectId: 'prj_demo', requestId: 'dissolve-group', name: '待解散群', employeeIds: [employee], userIds: [] } });
    expect(created.statusCode).toBe(201);
    const group = created.json() as { id: string; version: number };
    const dissolved = await server.app.inject({ method: 'PATCH', url: `/api/groups/${group.id}`, headers: { authorization: 'Bearer dev-session' },
      payload: { expectedVersion: group.version, archived: true } });
    expect(dissolved.statusCode).toBe(200);
    expect(server.cp.store.listAudit().some((row) => row.action === 'group.dissolved' && row.task_id === null)).toBe(true);
    expect(server.cp.store.database.get('SELECT archived FROM chat_groups WHERE id=?', group.id)).toMatchObject({ archived: 1 });
  } finally { await server.release(); removeTestDir(server.dir); }
});

it('recommends project employees, plans as the lead, and refuses stale, forged and duplicate requests', async () => {
  const calls: ChatRun[] = [];
  let forge = false;
  const server = tempServer({ chatRuntime: { async run(input) {
    calls.push(input);
    if (!input.employeeId) {
      const lead = JSON.parse(input.text).employees[0].name;
      input.emit(JSON.stringify({ name: '导出组', reason: 'E1 ' + lead + '牵头、E2 协作', leadEmployeeId: 'E1', employeeIds: ['E1','E2'] }));
    } else {
      input.emit(JSON.stringify({ summary: '导出结果'.repeat(25), acceptance: ['一行一条'], subject: '实现导出',
        ...(forge && { delegates: [{ employeeId: 'E3', subject: '替换成员' }] }) }));
    }
  } } });
  const headers = { authorization: 'Bearer dev-session' };
  const post = (url: string, payload: object) => server.app.inject({ method: 'POST', url, headers, payload });
  try {
    await server.ready;
    const projectId = 'prj_demo';
    const hire = async (name: string) => (await server.cp.createEmployee({
      name, responsibility: '开发', skills: ['code'], projectIds: [projectId], requestId: name,
    }, name)).body.employee.id;
    await hire('阿青'); await hire('小方');
    const request = { projectId, text: '支持导出结果' };
    const recommended = await post('/api/groups/recommend', request);
    expect(recommended.statusCode, recommended.body).toBe(200);
    const { name, employeeIds, leadEmployeeId } = recommended.json();
    expect(recommended.json().reason).toMatch(/^(阿青牵头、小方 协作|小方牵头、阿青 协作)$/u);
    expect(employeeIds).toHaveLength(2);
    const team = { mode: 'smart', leadEmployeeId };
    const create = { projectId, requestId: 'create', name, employeeIds, team };
    const created = await post('/api/groups', create);
    expect(created.statusCode, created.body).toBe(201);
    const group = created.json();
    expect(group.team).toEqual(team);
    const path = '/api/groups/' + group.id;
    const url = path + '/works';
    const work = { requestId: 'work', text: request.text, expectedVersion: 1, diffOnly: true };
    const response = await post(url, work);
    expect(response.statusCode, response.body).toBe(201);
    const proposal = response.json();
    expect(proposal.plan.summary.length).toBeLessThanOrEqual(80);
    expect(proposal).toMatchObject({ state: 'proposed', taskId: null, canStart: true, diffOnly: true,
      leadEmployeeId, plan: { delegates: [{ employeeId: employeeIds[1], subject: '实现导出' }], reviewEmployeeId: null } });
    expect((await post(url, work)).json()).toEqual(proposal);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.employeeId).toBe(leadEmployeeId);
    expect((await post(url, { ...work, text: '别的事情' })).statusCode).toBe(409);
    forge = true;
    expect((await post(url, { ...work, requestId: 'forged' })).statusCode).toBe(409);
    expect((await server.app.inject({ url: path + '/messages', headers })).json().messages).toHaveLength(1);
    const start = url + '/' + proposal.id + '/start';
    expect((await post(start, { expectedVersion: 1, employeeId: 'other' })).statusCode).toBeGreaterThanOrEqual(400);
    const patch = (payload: object) => server.app.inject({ method: 'PATCH', url: path, headers, payload: { expectedVersion: 1, ...payload } });
    expect((await patch({ employeeIds: [employeeIds[1]] })).statusCode).toBe(409);
    expect((await patch({ employeeIds: [leadEmployeeId] })).statusCode).toBe(200);
    expect((await post(start, { expectedVersion: 2 })).statusCode).toBe(409);
    expect(server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
  } finally { await server.release(); removeTestDir(server.dir); }
});

it('limits a group proposal to current members, and confirmation to its author with current dispatch rights', async () => {
  const { server, dir, signIn } = openPair();
  try {
    await server.ready;
    const alice = await signIn('alice'), bob = await signIn('bob'), outside = await signIn('mallory');
    const projectId = (await alice.write('POST', '/projects', { requestId: 'p', name: '组队', codeHostKind: 'fake',
      repoPath: server.cp.store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'p')).json().project.id;
    const members = '/projects/' + projectId + '/members';
    const add = async (userId: string, role: string) => alice.write('PUT', members + '/' + userId,
      { expectedVersion: (await alice.read(members)).json().version, role }, userId + role);
    for (const user of [bob, outside]) expect((await add(user.userId, 'member')).statusCode).toBe(200);
    const lead = (await server.cp.createEmployee({ name: '小程', responsibility: '编码', skills: ['code'], projectIds: [projectId], requestId: 'lead' }, 'lead')).body.employee.id;
    const roster = await alice.read('/groups/candidates?projectId=' + projectId);
    expect(roster.statusCode, roster.body).toBe(200);
    expect(roster.json().employees).toContainEqual(expect.objectContaining({ employeeId: lead, canLead: true }));
    const create = await alice.write('POST', '/groups', { requestId: 'create', name: '开发组', projectId,
      employeeIds: [lead], userIds: [bob.userId], team: { mode: 'manual', leadEmployeeId: lead } }, 'create');
    expect(create.statusCode, create.body).toBe(201);
    const works = '/groups/' + create.json().id + '/works';
    const work = { requestId: 'work', expectedVersion: 1, text: '新增必填校验' };
    expect((await outside.read(works)).statusCode).toBe(404);
    expect((await outside.write('POST', works, work, 'work')).statusCode).toBe(404);
    const response = await bob.write('POST', works, work, 'work');
    expect(response.statusCode, response.body).toBe(201);
    const start = works + '/' + response.json().id + '/start';
    expect((await alice.read(works)).json().works[0].canStart).toBe(false);
    expect((await alice.write('POST', start, { expectedVersion: 1 }, 'other')).statusCode).toBeGreaterThanOrEqual(400);
    const removed = await alice.write('DELETE', members + '/' + bob.userId, { expectedVersion: (await alice.read(members)).json().version }, 'remove');
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await bob.read(works)).statusCode).toBe(404);
    expect((await bob.write('POST', start, { expectedVersion: 1 }, 'start')).statusCode).toBe(404);
    expect(server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
  } finally { await server.release(); removeTestDir(dir); }
});
