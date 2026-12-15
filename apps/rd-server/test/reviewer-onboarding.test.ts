import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ONBOARDING_GOAL } from '@starmeta-ai/contracts/rd';
import { loadEmployeeConfiguration } from '../src/agent-config';
import { onboardingSession } from '../src/chat/task-start';
import { buildDshTaskPrompt } from '../src/dsh-coding';
import { markIndependentWorkspace } from '../src/repositories/independent-workspace';
import { FakeRuntime, type AttemptContext } from '../src/runtime';
import { runtimeTools } from '../src/runtime-proxy';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';
import { issuer, openPair } from './p1-pair';

it('runs the review-only wizard hire on its own independent workspace without enabling ordinary analysis or design', async () => {
  const runtime = new FakeRuntime();
  const run = runtime.run.bind(runtime);
  const attempts: AttemptContext[] = [];
  runtime.run = async ctx => {
    attempts.push(ctx);
    return run(ctx);
  };
  const server = tempServer({ runtime, authToken: 'test-only' });
  try {
    await server.ready;
    acknowledgeCloud(server);
    const { app, cp } = server;
    const projectId = 'prj_demo';
    markIndependentWorkspace(cp.store, cp.store.mustProject(projectId));
    const headers = { authorization: 'Bearer test-only' };
    const post = (url: string, payload: object) => app.inject({ method: 'POST', url: '/api' + url, payload,
      headers: { ...headers, 'idempotency-key': randomUUID() } });
    const roles = (await app.inject({ url: '/api/employee-templates', headers })).json().templates;
    const role = roles.find((entry: { id: string }) => entry.id === 'review-engineer');
    expect(role).toMatchObject({ position: 'review', skills: ['review'] });
    const created = await post('/employees', { requestId: randomUUID(), name: '小审', responsibility: '交叉检查',
      skills: role.skills, templateId: role.id, templateVersion: role.revision, projectIds: [projectId] });
    expect(created.statusCode, created.body).toBe(201);
    const employeeId = created.json().employee.id;
    const path = '/employees/' + employeeId + '/onboarding';
    const body = { projectId, requestId: randomUUID() };
    const started = await post(path, body);
    expect(started.statusCode, started.body).toBe(201);
    const task = cp.store.mustTask(started.json().task.id);
    expect(task, task.failure_json ?? '').toMatchObject({ employee_id: employeeId, task_kind: 'review', work_kind: 'analysis',
      goal: ONBOARDING_GOAL, analysis_mode: 'code_only', state: 'review' });
    expect((await post(path, body)).json().task.id).toBe(task.id);
    expect(attempts.map(a => a.nodeType)).toEqual(['understand', 'execute']);
    for (const ctx of attempts) {
      const config = await loadEmployeeConfiguration(ctx.snapshot.configBinding!.bundlePath);
      const tools = runtimeTools(ctx, config);
      expect(tools.map(tool => tool.name)).toEqual([
        'starmate_read_file', 'starmate_list_dir', 'starmate_search_text', 'starmate_finish',
      ]);
      const prompt = buildDshTaskPrompt(ctx);
      expect(prompt).toContain('上岗体检只阅读固定基线的项目文件');
      expect(prompt).not.toContain('delivery must be report');
      const finish = tools.find(tool => tool.name === 'starmate_finish')!;
      expect(prompt).toContain(finish.description);
      expect(finish.inputSchema).toMatchObject({ properties: { type: { const: ctx.nodeType === 'understand' ? 'plan' : 'analysis_report' } } });
      expect(ctx.observe).toBeUndefined();
      expect(ctx.snapshot).toMatchObject({ analysisMode: 'code_only', systems: [], commands: [], publisherCapabilities: [] });
      expect(ctx.snapshot.environmentCapabilities?.slice().sort()).toEqual(['read_code', 'submit_report']);
    }
    await cp.decide(task.id, task.delivery_version, { expectedVersion: task.version, decision: 'accept' }, 'accept-check');
    const stats = (await app.inject({ url: '/api/employees/' + employeeId + '/stats', headers })).json();
    expect(stats.onboarding).toMatchObject({ taskId: task.id, state: 'done', conclusion: expect.any(String) });
    expect(stats.trial.finished).toBe(0);
    expect(cp.store.database.all('SELECT * FROM external_ops WHERE task_id=?', task.id)).toEqual([]);

    // Identical goal text in a regular card is not a grant to take on analysis work.
    const ordinary = onboardingSession(projectId, employeeId, randomUUID(), { kind: 'local' });
    await expect(cp.createSession(ordinary.body, randomUUID(), { ...ordinary.source, cardId: 'ordinary' }))
      .rejects.toMatchObject({ code: 'assignment_invalid' });
    const chat = (await post('/chats', { projectId })).json();
    const card = (await post('/chats/' + chat.id + '/task-card', { requestId: randomUUID(), text: '数据库迁移与接口变更' })).json();
    expect(card.needsDesign).toBe(true);
    expect(card.eligibleEmployeeIds.design).not.toContain(employeeId);
    expect(cp.store.database.all('SELECT id FROM tasks')).toEqual([{ id: task.id }]);
  } finally {
    await server.release();
    removeTestDir(server.dir);
  }
});

it('keeps enterprise onboarding code-only even if project monitoring is registered', async () => {
  const { server, dir, signIn } = openPair();
  try {
    await server.ready;
    const owner = await signIn('alice');
    const post = (path: string, payload: object) => owner.write('POST', path, payload, randomUUID());
    const registered = await post('/projects', { requestId: randomUUID(), name: '体检测试', codeHostKind: 'fake',
      repoPath: server.cp.store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } });
    expect(registered.statusCode, registered.body).toBe(201);
    const projectId = registered.json().project.id;
    const { cp } = server;
    await cp.createProjectSystem(projectId, { kind: 'monitor', name: '合成监控', url: 'https://monitor.example.test/overview',
      environment: 'staging', accountLabel: 'fixture', howTo: '只读观察', readOnlyConfirmed: true }, 'monitor');
    const consent = await post('/projects/' + projectId + '/cloud', {
      expectedVersion: cp.store.mustProject(projectId).version, allowed: true, acknowledgeUpload: true });
    expect(consent.statusCode, consent.body).toBe(200);
    const hired = await post('/employees', { requestId: randomUUID(), name: '小审', responsibility: '评审',
      skills: ['review'], templateId: 'review-engineer', templateVersion: '1.1.0', projectIds: [projectId] });
    expect(hired.statusCode, hired.body).toBe(201);
    const employeeId = hired.json().employee.id;
    const path = '/employees/' + employeeId + '/onboarding';
    const request = { projectId, requestId: randomUUID() };
    const response = await post(path, request);
    expect(response.statusCode, response.body).toBe(202);
    const id = response.json().task.id;
    expect((await post(path, request)).json().task.id).toBe(id);
    await expect.poll(() => cp.store.mustTask(id).state, { timeout: 45_000, interval: 150 }).toBe('review');
    expect(cp.store.mustTask(id)).toMatchObject({ employee_id: employeeId, work_kind: 'analysis', analysis_mode: 'code_only' });
    expect(cp.getSession(id).report).toMatchObject({ unreadSystems: ['monitor', 'log'] });
    expect(cp.store.database.all('SELECT * FROM external_ops WHERE task_id=?', id)).toEqual([]);
  } finally {
    await server.release();
    removeTestDir(dir);
  }
});
