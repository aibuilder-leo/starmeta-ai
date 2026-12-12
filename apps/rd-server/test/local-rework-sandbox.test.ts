import { expect, it, vi } from 'vitest';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

it('continues a local-mode rework in the sandbox from the rejected version, through a second dependency gate', async () => {
  const server = tempServer({ backgroundTasks: true, presetEmployee: true, authToken: 'token' });
  try {
    await server.ready;
    acknowledgeCloud(server);
    let n = 0;
    const call = async (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => (await server.app.inject({
      method, url: '/api' + url, ...(payload ? { payload } : {}), headers: { authorization: 'Bearer token', 'idempotency-key': 'k' + (++n) },
    })).json();
    const created = await call('POST', '/sessions', { requestId: 'rework-1', goal: '修复导出乱码【依赖】', projectId: 'prj_demo', workKind: 'code' });
    const id = created.task.id as string;
    type View = { task: { state: string; version: number; deliveryVersion: number }; session: { gates: Array<{ id: string; state: string }> } };
    const view = async (): Promise<View> => call('GET', '/sessions/' + id);
    const until = async (predicate: (value: View) => boolean) => {
      await expect.poll(async () => { const value = await view(); expect(value.task.state).not.toBe('failed'); return predicate(value); },
        { timeout: 45_000, interval: 150 }).toBe(true);
      return view();
    };
    const pending = (value: View) => value.session.gates.find((gate) => gate.state === 'pending');
    let current = await until((value) => Boolean(pending(value)));
    await call('POST', `/sessions/${id}/gates/${pending(current)!.id}/decision`, { expectedVersion: current.task.version, decision: 'approve' });
    current = await until((value) => value.task.state === 'review');
    await call('POST', `/sessions/${id}/deliveries/1/decision`, { expectedVersion: current.task.version, decision: 'reject', comment: 'Excel 仍乱码' });
    current = await until((value) => Boolean(pending(value)) || (value.task.state === 'review' && value.task.deliveryVersion === 2));
    if (pending(current)) {
      await call('POST', `/sessions/${id}/gates/${pending(current)!.id}/decision`, { expectedVersion: current.task.version, decision: 'approve' });
      current = await until((value) => value.task.state === 'review' && value.task.deliveryVersion === 2);
    }
    expect(current.task.deliveryVersion).toBe(2);
  } finally {
    await server.release();
    removeTestDir(server.dir);
  }
});

it('reruns execution after a failed rework acquisition instead of verifying the rejected candidate', async () => {
  const server = tempServer({ presetEmployee: true, authToken: 'token' });
  try {
    await server.ready;
    acknowledgeCloud(server);
    let n = 0;
    const post = async (url: string, payload: Record<string, unknown>) => {
      const response = await server.app.inject({ method:'POST', url:'/api'+url, payload,
        headers: { authorization: 'Bearer token', 'idempotency-key': 'retry-' + (++n) } });
      expect(response.statusCode, response.body.slice(0,140)).toBeLessThan(300);
      return response.json();
    };
    const created = await post('/sessions', { requestId:'retry', goal:'修复导出乱码', projectId:'prj_demo', workKind:'code', runnerPref:'auto' });
    const id = created.task.id;
    const task = () => server.cp.store.mustTask(id);
    expect(task().state).toBe('review');
    const acquire = vi.spyOn(server.sandboxProvider!, 'acquire').mockRejectedValueOnce(new Error('unavailable'));
    await post('/sessions/' + id + '/deliveries/1/decision', { expectedVersion: task().version, decision:'reject', comment:'补充边界测试' });
    expect(task().state).toBe('failed');
    expect(task().checkpoint).toBe('execute');
    acquire.mockClear();
    await post('/sessions/' + id + '/retry', { expectedVersion:task().version });
    expect(acquire.mock.calls.map(([r]) => r.purpose)).toContain('work');
    const latest = server.cp.store.listRuns(id).at(-1)!;
    expect(server.cp.store.database.get("SELECT id FROM attempts WHERE run_id=? AND kind='agent'", latest.id)).toBeTruthy();
  } finally {
    vi.restoreAllMocks();
    await server.release();
    removeTestDir(server.dir);
  }
}, 60_000);
