import { expect, it, vi } from 'vitest';
import { GroupWork } from '@starmeta-ai/contracts/rd';
import { p1ChildBinding } from '../src/p1/child-execution';
import { FakeRuntime, type PlanDraft } from '../src/runtime';
import { taskFinishFor } from '../src/runtime-proxy';
import { removeTestDir } from './helpers';
import { issuer, openPair } from './p1-pair';

it.each(['fullstack-engineer', 'test-engineer'])('dispatches confirmed group work to the selected %s and verifies the integrated result', async templateId => {
  const { server, dir, publisher, signIn } = openPair();
  const calls = vi.spyOn(FakeRuntime.prototype, 'run');
  try {
    await server.ready;
    const owner = await signIn('alice');
    const { store } = server.cp;
    const post = async (path: string, payload: object, key: string) => {
      const result = await owner.write('POST', path, payload, key);
      expect(result.statusCode, result.body).toBeLessThan(300);
      return result.json();
    };
    const registration = await post('/projects', { requestId: 'repo', name: '群组交付', codeHostKind: 'fake',
      repoPath: store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'repo');
    const projectId = registration.project.id as string;
    const hire = async (name: string, templateId: string) => {
      await post('/employees', { requestId: name, name, templateId, responsibility: '参与协作', projectIds: [projectId], skills: ['code'] }, name);
      return store.listEmployees([projectId]).find(e => e.name === name)!.id;
    };
    const lead = await hire('Lead', 'fullstack-engineer');
    const member = await hire('Member', templateId);
    const project = '/projects/' + projectId;
    await post(project + '/config', { expectedVersion: store.mustProject(projectId).version,
      commands: [{ id: 'test-1', kind: 'test', command: 'node test/check.mjs', cwd: '.', required: true, resultFormat: 'starmate' }] }, 'tests');
    await post(project + '/cloud', { expectedVersion: store.mustProject(projectId).version, allowed: true, acknowledgeUpload: true }, 'consent');
    const group = await post('/groups', { requestId: 'group', name: '发布协作', projectId, employeeIds: [lead, member],
      team: { mode: 'manual', leadEmployeeId: lead } }, 'group');
    const works = '/groups/' + group.id + '/works';
    const text = templateId === 'fullstack-engineer'
      ? '实现状态显示并补充测试，输出格式为 "状态"。\n'.padEnd(3996, '甲') + '保留末尾'
      : '实现状态显示并补充测试';
    const work = GroupWork.parse(await post(works, { expectedVersion: 1, requestId: 'submit', text, diffOnly: true }, 'submit'));
    expect(work.plan.delegates).toMatchObject([{ employeeId: member }]);
    const start = works + '/' + work.id + '/start';
    vi.stubEnv('STARMATE_MAX_PROJECT_SANDBOXES', '2');
    try {
      const blocked = await owner.write('POST', start, { expectedVersion: 1 }, 'capacity');
      expect(blocked.statusCode).toBeGreaterThanOrEqual(400);
      expect(blocked.json().error.message).toContain('沙箱上限调至至少 3');
      expect(store.database.all('SELECT id FROM tasks WHERE project_id=?', projectId)).toHaveLength(0);
      expect((await owner.read(works)).json().works[0]).toMatchObject({ taskId: null, canStart: true });
    } finally { vi.unstubAllEnvs(); }
    const id = GroupWork.parse(await post(start, { expectedVersion: 1 }, 'start')).taskId!;
    expect((await post(start, { expectedVersion: 1 }, 'repeat')).taskId).toBe(id);
    const terminal = (state: string) => ['review', 'failed', 'waiting', 'stopped', 'cancelled'].includes(state);
    await expect.poll(() => terminal(store.mustTask(id).state) || store.children(id).some(c => terminal(c.state)),
      { timeout: 105_000, interval: 150 }).toBe(true);
    const root = store.mustTask(id), children = store.children(id);
    expect([root, ...children].map(t => [t.state, t.failure_json])).toEqual([
      ['review', null], ['done', null], ...(templateId === 'test-engineer' ? [['done', null]] : []),
    ]);
    expect(root.employee_id).toBe(lead);
    expect(root.goal).toBe(text);
    const assigned = store.eventsAfter(id, 0).find(event => event.type === 'parallel.started')!;
    expect(JSON.parse(assigned.payload_json).summary).toContain(templateId === 'test-engineer' ? '按依赖调度' : '已委派给');
    const planning = calls.mock.calls.map(([ctx]) => ctx).filter(ctx => ctx.resolveDelegation);
    expect(planning.map(ctx => ctx.taskId)).toEqual([id]);
    expect(planning[0]!.snapshot.goal).toBe(text);
    expect(planning[0]!.snapshot.notes).toContainEqual({ kind: 'group_requirement', acceptance: work.plan.acceptance });
    expect(taskFinishFor(planning[0]!)?.description).toContain('plan.children');
    const resolve = planning[0]!.resolveDelegation!;
    const child = { goal: '工作', childKey: 'work1', allowedPaths: ['test/check.mjs'], runnerPref: 'local' as const, dependsOn: [] };
    const draft: PlanDraft = { goal: '工作', acceptance: ['测试通过'], stages: [], context: {}, delivery: 'diff', forbidden: [],
      allowedPaths: ['test/**'], children: [child] };
    expect(resolve(draft).lanes).toEqual([expect.objectContaining({ ownerEmployeeId: member, subject: work.plan.delegates[0]!.subject })]);
    expect(() => resolve({ ...draft, children: [child, { ...child, childKey: 'unknown' }] })).toThrow('员工名单');
    expect(() => resolve({ ...draft, allowedPaths: ['src/**'] })).toThrow('超出');
    expect(planning[0]!.snapshot.delegation?.canAddLead).toBe(templateId === 'test-engineer');
    if (templateId === 'test-engineer') {
      expect(() => resolve({ ...draft, children: [child, { ...child, childKey: 'lead' }] })).toThrow('write_scope_overlap');
    } else {
      const extra = { ...child, childKey: 'lead', goal: '只读检查', allowedPaths: ['review/**'] };
      expect(() => resolve({ ...draft, allowedPaths: ['test/**', 'review/**'], children: [child, extra] })).toThrow('不要添加 lead 子任务');
    }
    expect(store.latestEvidence(id)).toMatchObject({ passed: 1, base_sha: root.base_sha });
    expect(store.v3.teamTasks(id).every(task => task.state === 'done')).toBe(true);
    expect(server.cp.getSession(id).session.parallel?.lanes).toHaveLength(children.length);
    const timeline = await owner.read('/sessions/' + id + '/team-timeline');
    expect(timeline.statusCode).toBe(200);
    expect(timeline.body).not.toContain('untrusted_parent_goal');
    expect(children.find(c => c.child_key === 'work1')?.employee_id).toBe(member);
    if (templateId === 'test-engineer') {
      expect(() => resolve({ ...draft, allowedPaths: ['src/**'], children: [{ ...child, allowedPaths: ['src/data.ts'] }] })).toThrow('测试路径');
      const implementation = children.find(c => c.child_key === 'lead')!;
      expect(implementation.employee_id).toBe(lead);
      expect(children.find(c => c.employee_id === member)!.base_sha).toBe(store.latestEvidence(implementation.id)?.commit_sha);
    }
    for (const child of children) {
      const context = store.inputs(child.id).find(item => item.kind === 'parallel_context')!;
      expect(JSON.parse(context.text)).toMatchObject({ goal: text, acceptance: work.plan.acceptance, truncated: false });
      expect(calls.mock.calls.find(([ctx]) => ctx.taskId === child.id)![0].snapshot.notes).toContainEqual(context);
      expect(p1ChildBinding(store.database, child.id, store.listRuns(child.id)[0]!.id)?.parentTaskId).toBe(id);
      expect(store.mustPlan(child.plan_version_id!).delivery).toBe('diff');
      expect(store.v3.sandboxesForTask(child.id)).toContainEqual(expect.objectContaining({ purpose: 'verify', state: 'released' }));
    }
    expect(publisher.size).toBe(0);
    expect((await owner.read(works)).json().works[0]).toMatchObject({ taskId: id, state: 'review', deliveryVersion: 1 });
    await expect(server.cp.setTeam(id, { expectedVersion: root.version, memberEmployeeIds: [] }, 'change')).rejects.toThrow('群任务分工');
    await expect(server.cp.spawnTeammate(id, { employeeId: member }, 'spawn')).rejects.toThrow('群任务分工');
  } finally { calls.mockRestore(); await server.release(); removeTestDir(dir); }
}, 180_000);
