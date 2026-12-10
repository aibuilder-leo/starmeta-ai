import { expect, it } from 'vitest';
import { openGate, openPair } from './p1-pair';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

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
    type View = { task: { state: string; version: number }; session: { gates: Array<{ id: string; state: string }> } };
    const view = async (): Promise<View> => call('GET', '/sessions/' + id);
    await expect.poll(async () => (await view()).session.gates.some((gate) => gate.state === 'pending'), { timeout: 45_000, interval: 150 }).toBe(true);
    let current = await view();
    await call('POST', `/sessions/${id}/gates/${current.session.gates.find((gate) => gate.state === 'pending')!.id}/decision`, { expectedVersion: current.task.version, decision: 'approve' });
    await expect.poll(async () => (await view()).task.state, { timeout: 45_000, interval: 150 }).toBe('review');
    current = await view();
    await call('POST', `/sessions/${id}/deliveries/1/decision`, { expectedVersion: current.task.version, decision: 'accept' });
    await expect.poll(async () => (await view()).task.state, { timeout: 45_000, interval: 150 }).toBe('done');

    const timeline = await call('GET', `/sessions/${id}/team-timeline`);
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

    const employeeId = (await call('GET', '/employees')).employees[0].id as string;
    const stats = await call('GET', `/employees/${employeeId}/stats?days=30`);
    expect(stats).toMatchObject({ windowDays: 30, total: 1, completed: 1, completionRate: 1 });
    expect(stats.leadTimeMedianMs).toBeGreaterThanOrEqual(0);
    expect(stats.recent[0]).toMatchObject({ taskId: id, outcome: 'accepted' });
    expect(stats.daily).toHaveLength(7);
    expect(stats.daily[6]).toBe(1);
    expect(stats.queue).toEqual([]);
    expect(Array.isArray(stats.evolution)).toBe(true);
    expect((await server.app.inject({ url: '/api/employees/emp_missing/stats', headers: { authorization: 'Bearer token' } })).statusCode).toBe(404);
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
    const employeeId = (await alice.read('/employees')).json().employees.find((item: { name: string }) => item.name === '开发同事').id as string;
    const stats = await alice.read(`/employees/${employeeId}/stats`);
    expect(stats.statusCode, stats.body).toBe(200);
    expect(stats.json()).toMatchObject({ total: 0 });
    expect((await outsider.read(`/employees/${employeeId}/stats`)).statusCode).toBe(404);
  } finally {
    await server.release();
    removeTestDir(dir);
  }
});
