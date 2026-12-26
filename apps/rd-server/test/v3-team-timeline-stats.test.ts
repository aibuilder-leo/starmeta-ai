import { fixtureConfirmation } from '../scripts/fixture-confirmation';
import { randomUUID } from 'node:crypto';
import { ONBOARDING_GOAL } from '@starmeta-ai/contracts/rd';
import { expect, it } from 'vitest';
import { FakeRuntime } from '../src/runtime';
import { openGate, openPair } from './p1-pair';
import { acknowledgeCloud, hire, removeTestDir, tempServer } from './helpers';

it('distinguishes stopped work from active, resumed and cancelled work in employee records', async () => {
  const runtime = new FakeRuntime();
  runtime.deferExecute = true;
  const server = tempServer({ runtime, authToken: 'token' });
  try {
    const employee = await hire(server.cp);
    const stats = async () => (await server.app.inject({
      url: '/api/employees/' + employee.id + '/stats', headers: { authorization: 'Bearer token' },
    })).json();
    const { body: { task } } = await server.cp.createSession({
      requestId: 'stats-work', goal: '同步订单价格', employeeId: employee.id, runnerPref: 'auto',
    }, 'stats-work');
    expect((await stats()).recent).toMatchObject([{ taskId: task.id, outcome: 'running' }]);
    const paused = await server.cp.stop(task.id, { expectedVersion: task.version, intent: 'pause' }, 'stats-pause');
    expect(await stats()).toMatchObject({
      total: 0, completed: 0, completionRate: null, trial: { finished: 0 },
      recent: [{ taskId: task.id, outcome: 'stopped' }],
    });
    const resumed = await server.cp.resume(task.id, { expectedVersion: paused.body.task.version }, 'stats-resume');
    expect((await stats()).recent).toMatchObject([{ taskId: task.id, outcome: 'running' }]);
    await server.cp.stop(task.id, { expectedVersion: resumed.body.task.version, intent: 'cancel' }, 'stats-cancel');
    expect(await stats()).toMatchObject({ total: 1, completed: 0, recent: [{ taskId: task.id, outcome: 'cancelled' }] });
  } finally {
    await server.release();
    removeTestDir(server.dir);
  }
});

it('merges the request, plan, gate and delivery into one team timeline and counts them in employee stats', async () => {
  const server = tempServer({ backgroundTasks: true, presetEmployee: true, authToken: 'token' });
  try {
    await server.ready;
    acknowledgeCloud(server);
    let n = 0;
    const call = async (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => (await server.app.inject({
      method, url: '/api' + url, ...(payload ? { payload } : {}), headers: { authorization: 'Bearer token', 'idempotency-key': 'k' + (++n) },
    })).json();
    const created = await call('POST', '/sessions', { requestId: 'tl-1', goal: '修复导出乱码【依赖】', projectId: 'prj_demo', workKind: 'code' });
    const id = created.task.id as string;
    type View = { evidence: {id:string; checks:unknown}; task: { state: string; version: number }; session: { gates: Array<{ id: string; state: string }> } };
    const view = async (): Promise<View> => call('GET', '/sessions/' + id);
    await expect.poll(async () => (await view()).session.gates.some((gate) => gate.state === 'pending'), { timeout: 45_000, interval: 150 }).toBe(true);
    let current = await view();
    await call('POST', `/sessions/${id}/gates/${current.session.gates.find((gate) => gate.state === 'pending')!.id}/decision`, { expectedVersion: current.task.version, decision: 'approve' });
    await expect.poll(async () => (await view()).task.state, { timeout: 45_000, interval: 150 }).toBe('review');
    current = await view();
    await call('POST', `/sessions/${id}/deliveries/1/decision`, { expectedVersion: current.task.version, decision: 'accept', ...fixtureConfirmation(current.evidence) });
    await expect.poll(async () => (await view()).task.state, { timeout: 45_000, interval: 150 }).toBe('done');

    // A real note can contain the same word as a decision code.
    server.cp.store.addInput(id, 'note', 'accept');
    const timeline = await call('GET', `/sessions/${id}/team-timeline`);
    expect(timeline.items).toContainEqual(expect.objectContaining({
      actor: { kind: 'user' }, kind: 'decision', text: '第 1 版已验收',
    }));
    expect(timeline.items.filter((item: { text: string }) => item.text === 'accept')).toEqual([
      expect.objectContaining({ kind: 'message' }),
    ]);
    expect(server.cp.store.inputs(id).find(input => input.kind === 'review')?.text).toBe('accept');
    expect(timeline.rootTaskId).toBe(id);
    const kinds = timeline.items.map((item: { kind: string }) => item.kind);
    expect(kinds[0]).toBe('request');
    expect(timeline.items[0]).toMatchObject({ actor: { kind: 'user' }, text: '修复导出乱码【依赖】' });
    expect(kinds).toEqual(expect.arrayContaining(['plan', 'gate', 'decision', 'delivery']));
    expect(timeline.items.some((item: { kind: string; actor: { kind: string } }) => item.kind === 'plan' && item.actor.kind === 'employee')).toBe(true);
    const ats = timeline.items.map((item: { at: string }) => item.at);
    expect([...ats].sort()).toEqual(ats);
    // 同一工作项 10 秒内不会出现连续两条平台状态，也不会在闸门消息后紧跟状态消息。
    type Item = { id: string; at: string; kind: string; taskId: string; actor: { kind: string } };
    const list = timeline.items as Item[];
    for (let i = 1; i < list.length; i += 1) {
      const [a, b] = [list[i - 1]!, list[i]!];
      const near = a.actor.kind === 'platform' && b.actor.kind === 'platform' && a.taskId === b.taskId && Date.parse(b.at) - Date.parse(a.at) <= 10_000;
      expect(near && b.kind === 'status', `${a.kind} → ${b.kind}`).toBe(false);
    }
    // 增量读取：只返回指定条目之后的内容；未知条目返回全部。
    const pivot = list[1]!.id;
    const tail = await call('GET', `/sessions/${id}/team-timeline?after=${encodeURIComponent(pivot)}`);
    expect(tail.items.map((item: Item) => item.id)).toEqual(list.slice(2).map((item) => item.id));
    expect((await call('GET', `/sessions/${id}/team-timeline?after=unknown`)).items).toHaveLength(list.length);
    server.cp.store.event({ taskId: id, type: 'agent.action', runId: null,
      payload: { tool: 'read', summary: '读取 src/report.ts', raw: 'not-for-browsers' } });
    const cursor = encodeURIComponent(list.at(-1)!.id);
    const url = `/sessions/${id}/team-timeline?after=${cursor}`;
    const activity = await call('GET', url + '&view=work');
    expect(activity.items).toMatchObject([{ kind: 'activity', actor: { kind: 'employee' }, text: '读取 src/report.ts' }]);
    expect(JSON.stringify(activity)).not.toContain('not-for-browsers');
    expect((await call('GET', url)).items).toEqual([]);

    const employeeId = (await call('GET', '/employees')).employees[0].id as string;
    const stats = await call('GET', `/employees/${employeeId}/stats?days=30`);
    expect(stats).toMatchObject({ windowDays: 30, total: 1, completed: 1, completionRate: 1 });
    expect(stats.growthEvidence).toMatchObject({ windowDays: 30, total: 1, completed: 1, reviewed: 1, firstPassed: 1,
      firstPassRate: null, verified: 0, rejected: 0 });
    expect(stats.leadTimeMedianMs).toBeGreaterThanOrEqual(0);
    expect(stats.recent[0]).toMatchObject({ taskId: id, outcome: 'accepted' });
    expect(stats.daily).toHaveLength(7);
    expect(stats.daily[6]).toBe(1);
    expect(stats.queue).toEqual([]);
    expect(Array.isArray(stats.evolution)).toBe(true);
    expect((await server.app.inject({ url: '/api/employees/emp_missing/stats', headers: { authorization: 'Bearer token' } })).statusCode).toBe(404);
    // 试用评估：只完成 1 个任务时为收集中；还没有上岗体检与外部评测。
    expect(stats.trial).toMatchObject({ required: 5, finished: 1, state: 'collecting' });
    expect(stats.onboarding).toBeNull();
    expect(stats.evaluations).toEqual({ average: null, items: [] });
    // 外部评测：写入、幂等、项目不符被拒绝，统计里显示平均分。
    const evaluation = { requestId: 'eval-1', projectId: 'prj_demo', source: '人工评测', taskId: id, score: 0.8, dimensions: { 正确性: 0.9, 可读性: 0.7 }, note: '边界处理到位' };
    const post = (payload: unknown) => server.app.inject({ method: 'POST', url: `/api/employees/${employeeId}/evaluations`, payload: payload as Record<string, unknown>, headers: { authorization: 'Bearer token', 'idempotency-key': 'eval-' + (++n) } });
    expect((await post(evaluation)).statusCode).toBe(201);
    expect((await post(evaluation)).statusCode).toBe(200);
    expect((await post({ ...evaluation, requestId: 'eval-2', projectId: 'prj_other' })).statusCode).toBe(404);
    expect((await post({ ...evaluation, requestId: 'eval-3', score: 1.5 })).statusCode).toBe(400);
    const after = await call('GET', `/employees/${employeeId}/stats`);
    expect(after.evaluations.average).toBeCloseTo(0.8);
    expect(after.evaluations.items[0]).toMatchObject({ source: '人工评测', dimensions: { 正确性: 0.9, 可读性: 0.7 }, taskId: id });

    // User-entered text alone cannot identify an onboarding check.
    const fake = await call('POST','/sessions',{ requestId:'look-alike', goal:'上岗体检：改动代码', projectId:'prj_demo',workKind:'code',employeeId });
    expect(fake.task.id).toBeTruthy();
    expect((await call('GET','/employees/'+employeeId+'/stats')).onboarding).toBeNull();
    const path = '/employees/'+employeeId+'/onboarding';
    const body = { requestId:randomUUID(),projectId:'prj_demo' };
    const check = await call('POST',path,body);
    expect(check.task, JSON.stringify(check)).toMatchObject({employeeId,workKind:'analysis'});
    expect(server.cp.store.mustTask(check.task.id).goal).toBe(ONBOARDING_GOAL);
    expect((await call('POST',path,body)).task.id).toBe(check.task.id);
    const withCheck = await call('GET', '/employees/'+employeeId+'/stats');
    expect(withCheck.onboarding).toMatchObject({taskId:check.task.id});
    expect(withCheck.trial.finished).toBe(1);
  } finally {
    await server.release();
    removeTestDir(server.dir);
  }
});

it('scopes the team timeline and employee stats to project members in enterprise mode', async () => {
  const pair = openPair();
  const { server, dir, signIn } = pair;
  try {
    const { alice, path } = await openGate(pair, 'scope');
    const outsider = await signIn('mallory');
    expect((await alice.read(path + '/team-timeline')).statusCode).toBe(200);
    expect((await outsider.read(path + '/team-timeline')).statusCode).toBe(404);
    expect((await outsider.read(path + '/team-timeline?view=work')).statusCode).toBe(404);
    const employeeId = (await alice.read('/employees')).json().employees.find((item: { name: string }) => item.name === '开发同事').id as string;
    const stats = await alice.read(`/employees/${employeeId}/stats`);
    expect(stats.statusCode, stats.body).toBe(200);
    expect(stats.json()).toMatchObject({ total: 0 });
    expect((await outsider.read(`/employees/${employeeId}/stats`)).statusCode).toBe(404);
    // 外部评测只允许项目负责人写入：审批人 bob 被拒绝，负责人 alice 成功。
    const { bob, projectId } = await (async () => ({ bob: await signIn('bob'), projectId: (await alice.read('/projects')).json().projects[0].id as string }))();
    const evaluation = { requestId: 'eval-scope', projectId, source: '人工评测', score: 0.6, dimensions: {}, note: '' };
    expect([403, 404]).toContain((await bob.write('POST', `/employees/${employeeId}/evaluations`, evaluation, 'eval-bob')).statusCode);
    expect((await alice.write('POST', `/employees/${employeeId}/evaluations`, evaluation, 'eval-alice')).statusCode).toBe(201);
  } finally {
    await server.release();
    removeTestDir(dir);
  }
});

it('does not reassign a read-only check when the newly hired employee cannot submit reports', async () => {
  const server = tempServer({ authToken:'token',presetEmployee:true,backgroundTasks:true });
  try {
    await server.ready;
    acknowledgeCloud(server);
    const post = (url:string,payload:Record<string,unknown>) => server.app.inject({method:'POST',url:'/api/'+url,payload,
      headers:{ authorization:'Bearer token','idempotency-key':randomUUID() }});
    const roles = (await server.app.inject({url:'/api/employee-templates',headers:{authorization:'Bearer token'}})).json().templates;
    const tester = roles.find((entry:{id:string})=>entry.id==='test-engineer');
    const hire = (templateId:string, templateVersion:string|undefined, skills:string[]) => post('employees',{
      requestId:randomUUID(),templateId,templateVersion,name:'小测',responsibility:'补回归测试',skills,projectIds:['prj_demo']});
    expect((await hire(tester.id,undefined,['code'])).statusCode).toBe(400);
    expect((await hire(tester.id,'0.0.0',['code'])).statusCode).toBe(400);
    expect((await hire(tester.id,tester.revision,['review'])).statusCode).toBe(400);
    expect((await hire('backend-engineer','1.0.0',['code'])).statusCode).toBe(400);
    const created = await hire(tester.id,tester.revision,['code']);
    expect(created.statusCode,created.body).toBe(201);
    const id = created.json().employee.id;
    const onboarding = await post('employees/'+id+'/onboarding',{projectId:'prj_demo',requestId:randomUUID()});
    expect(onboarding.json().error?.code,onboarding.body).toBe('assignment_invalid');
    expect(server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
  } finally {
    await server.release();
    removeTestDir(server.dir);
  }
});

it('counts root work by scenario in employee stats', async () => {
  const runtime = new FakeRuntime();
  runtime.deferExecute = true;
  const server = tempServer({ runtime, authToken: 'token' });
  try {
    const employee = await hire(server.cp);
    const create = async (key: string) => (await server.cp.createSession({ requestId: key, goal: '同步订单价格 ' + key, employeeId: employee.id, runnerPref: 'auto' }, key)).body.task;
    await create('scenario-request');
    const chat = await create('scenario-chat');
    const alert = await create('scenario-alert');
    server.cp.store.systemPatch(chat.id, { source_kind: 'im_wps' });
    server.cp.store.systemPatch(alert.id, { source_kind: 'api', target_json: JSON.stringify({ type: 'alert', externalId: 'A-1' }) });
    const child = await create('scenario-child');
    server.cp.store.database.run("UPDATE tasks SET state='done',parent_task_id=?,root_task_id=? WHERE id=?", chat.id, chat.id, child.id);
    const stats = (await server.app.inject({ url: '/api/employees/' + employee.id + '/stats', headers: { authorization: 'Bearer token' } })).json();
    expect(stats).toMatchObject({ total: 0, completed: 0, trial: { finished: 0 }, growthEvidence: { total: 3, completed: 0 } });
    expect(stats.scenarios).toEqual({
      incident: { total: 1, completed: 0 }, chat: { total: 1, completed: 0 },
      request: { total: 1, completed: 0 }, routine: { total: 0, completed: 0 },
    });
  } finally {
    await server.release();
    removeTestDir(server.dir);
  }
});
