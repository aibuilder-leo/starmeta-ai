import { expect, it } from 'vitest';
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
