import { describe, expect, it } from 'vitest';
import { CreateEmployeeV3Body, teamTaskIssues } from '@starmeta-ai/contracts/rd';
import type { FakeSandboxProvider } from '../src/providers/fake-sandbox';
import { readEmployeeTemplate, TEMPLATE_ROOTS, type CompiledEmployeeConfiguration } from '../src/agent-config';
import { runtimeTools } from '../src/runtime-proxy';
import type { AttemptContext } from '../src/runtime';
import { removeTestDir, tempServer } from './helpers';

const headers = (key: string) => ({ authorization: 'Bearer dev-session', 'idempotency-key': key });
type Opened = ReturnType<typeof tempServer>;

async function employee(opened: Opened, key: string, name: string, skills: Array<'code' | 'review' | 'release' | 'observe'>) {
  const created = await opened.cp.createEmployee(CreateEmployeeV3Body.parse({
    requestId: `req-${key}`, name, responsibility: `${name}的职责`, skills, projectIds: ['prj_demo'],
  }), key);
  return created.body.employee;
}

async function confirmCloud(opened: Opened): Promise<void> {
  const project = opened.cp.store.mustProject('prj_demo');
  await opened.cp.updateProjectCloud('prj_demo', { expectedVersion: project.version, allowed: true, acknowledgeUpload: true }, `cloud-${project.version}`);
}

async function v3Session(opened: Opened, key: string, employeeId: string) {
  const created = await opened.cp.createSession({ requestId: key, goal: '实现一个健康检查接口', projectId: 'prj_demo',
    employeeId, workKind: 'code', runnerPref: 'auto' }, key);
  return opened.cp.store.mustTask(created.body.task.id);
}

function providerOf(opened: Opened): FakeSandboxProvider {
  return opened.sandboxProvider as FakeSandboxProvider;
}

describe('V10 组队（S5）：平台担任团队权威', () => {
  it('设置团队成员并暴露团队视图（含组长与成员沙箱）', async () => {
    const opened = tempServer();
    try {
      await confirmCloud(opened);
      const lead = await employee(opened, 'lead', '阿程', ['code']);
      const reviewer = await employee(opened, 'reviewer', '阿审', ['review']);
      const root = await v3Session(opened, 'team-root', lead.id);
      const team = await opened.cp.setTeam(root.id, { expectedVersion: opened.cp.store.mustTask(root.id).version,
        memberEmployeeIds: [reviewer.id] }, 'team-set');
      expect(team.body.members.map((member) => [member.employeeId, member.role].join(':'))).toEqual([
        `${lead.id}:lead`, `${reviewer.id}:member`,
      ]);
      expect(opened.cp.getSession(root.id).session.team).toMatchObject({ rootTaskId: root.id, workKind: 'code' });
      const http = await opened.app.inject({ method: 'GET', url: `/api/sessions/${root.id}/team`, headers: headers('team-get') });
      expect(http.statusCode).toBe(200);
      expect(http.json().members).toHaveLength(2);
      // 组长已隐含在名单里，重复提交不会产生重复成员；非成员不能加入。
      const again = await opened.cp.setTeam(root.id, { expectedVersion: opened.cp.store.mustTask(root.id).version,
        memberEmployeeIds: [reviewer.id, lead.id] }, 'team-set-again');
      expect(again.body.members).toHaveLength(2);
      expect(teamTaskIssues([])).toEqual([]);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('AC-V3-21：成员能力必须覆盖任务类型，写入范围不能重叠或越界', async () => {
    const opened = tempServer();
    try {
      await confirmCloud(opened);
      const lead = await employee(opened, 'lead2', '阿程', ['code']);
      const reviewer = await employee(opened, 'reviewer2', '阿审', ['review']);
      const root = await v3Session(opened, 'team-cap', lead.id);
      await opened.cp.setTeam(root.id, { expectedVersion: opened.cp.store.mustTask(root.id).version,
        memberEmployeeIds: [reviewer.id] }, 'team-cap-set');

      // 负例：只具备评审能力的成员不能被分配写代码（build）任务。
      await expect(opened.cp.createTeamTask(root.id, { subject: '实现接口', description: '写代码', kind: 'build',
        ownerEmployeeId: reviewer.id, writeScopes: ['src/export/**'] }, 'task-no-code'))
        .rejects.toMatchObject({ code: 'unauthorized_action', details: { employeeId: reviewer.id, required: 'edit_code' } });

      // 写入范围必须在根工作项计划范围内（计划允许 src/**、test/**）。
      await expect(opened.cp.createTeamTask(root.id, { subject: '改文档', description: '文档', kind: 'build',
        ownerEmployeeId: lead.id, writeScopes: ['docs/**'] }, 'task-out-of-scope'))
        .rejects.toMatchObject({ code: 'unauthorized_action' });

      const first = await opened.cp.createTeamTask(root.id, { subject: '实现导出', description: '写导出代码', kind: 'build',
        ownerEmployeeId: lead.id, writeScopes: ['src/export/**'] }, 'task-one');
      expect(first.status).toBe(201);
      expect(first.body.task).toMatchObject({ key: 'T1', state: 'todo', ownerEmployeeId: lead.id });

      // 重叠写入范围被拒（src/export/csv.ts 落在 src/export/** 内）。
      await expect(opened.cp.createTeamTask(root.id, { subject: '改 CSV', description: '改文件', kind: 'build',
        ownerEmployeeId: lead.id, writeScopes: ['src/export/csv.ts'] }, 'task-overlap'))
        .rejects.toMatchObject({ code: 'validation', details: { issues: expect.arrayContaining(['write_scope_overlap']) } });

      // 依赖未知任务被拒；合法依赖通过。
      await expect(opened.cp.createTeamTask(root.id, { subject: '补用例', description: '补回归用例', kind: 'build',
        ownerEmployeeId: lead.id, writeScopes: ['test/review/**'], blockedBy: ['missing'] }, 'task-unknown-dep'))
        .rejects.toMatchObject({ code: 'validation', details: { issues: expect.arrayContaining(['unknown_blocked_by']) } });
      const second = await opened.cp.createTeamTask(root.id, { subject: '补用例', description: '补回归用例', kind: 'build',
        ownerEmployeeId: lead.id, writeScopes: ['test/review/**'], blockedBy: [first.body.task.id] }, 'task-two');
      expect(second.body.task.blockedBy).toEqual([first.body.task.id]);
      const toolkit = opened.cp.teamToolkitFor(opened.cp.store.mustTask(root.id))!;
      expect(toolkit.listTasks()).toMatchObject([{ ready: true }, { ready: false }]);
      const claim = { taskId: second.body.task.id, expectedRevision: 1, action: 'claim' };
      await expect(toolkit.updateTask({ ...claim, blockedBy: [] })).rejects.toMatchObject({ code: 'conflict' });
      await expect(opened.cp.updateTeamTask(root.id, claim.taskId, { expectedRevision: 1, state: 'doing' }, 'blocked-start'))
        .rejects.toMatchObject({ code: 'conflict' });

      // revision 乐观并发。
      const updated = await opened.cp.updateTeamTask(root.id, first.body.task.id,
        { expectedRevision: 1, state: 'doing' }, 'task-claim');
      expect(updated.body.task).toMatchObject({ state: 'doing', revision: 2 });
      await expect(opened.cp.updateTeamTask(root.id, first.body.task.id, { expectedRevision: 1, state: 'done' }, 'task-stale'))
        .rejects.toMatchObject({ code: 'version_conflict' });
      await toolkit.updateTask({ taskId: first.body.task.id, expectedRevision: 2, action: 'complete' });
      expect(toolkit.getTask(claim.taskId)).toMatchObject({ ready: true, revision: 1 });
      await toolkit.updateTask(claim);
      expect(opened.cp.getSession(root.id).session.team.tasks).toMatchObject([
        { ready: false, state: 'done' }, { ready: false, state: 'doing', ownerEmployeeId: lead.id, revision: 2 },
      ]);
      await expect(toolkit.updateTask({ ...claim, expectedRevision: 2 })).rejects.toMatchObject({ code: 'conflict' });
      await toolkit.updateTask({ ...claim, expectedRevision: 2, action: 'release' });
      expect(toolkit.getTask(claim.taskId)).toMatchObject({ ready: true, ownerEmployeeId: null });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('支持浅导入的提供方能为新建主、子会话分别导入基线，停止后回收全部沙箱', async () => {
    const opened = tempServer();
    Object.assign(opened.sandboxProvider, { supportsShallowImport: true });
    try {
      await confirmCloud(opened);
      const lead = await employee(opened, 'lead3', '阿程', ['code']);
      const member = await employee(opened, 'member3', '阿维', ['code']);
      const root = await v3Session(opened, 'team-stop', lead.id);
      await opened.cp.setTeam(root.id, { expectedVersion: opened.cp.store.mustTask(root.id).version,
        memberEmployeeIds: [member.id] }, 'team-stop-set');
      const spawned = await opened.cp.spawnTeammate(root.id, { employeeId: member.id }, 'team-spawn');
      const childId = spawned.body.task.id as string;
      const child = opened.cp.store.mustTask(childId);
      expect(child.employee_id).toBe(member.id);
      expect(child.parent_task_id).toBe(root.id);
      const childSandboxes = opened.cp.store.v3.sandboxesForTask(childId).filter((sandbox) => sandbox.purpose === 'work');
      expect(childSandboxes).toHaveLength(1);
      // 成员子会话可能已跑完（模拟运行时很快）：沙箱在终态时已回收，否则仍 ready。
      expect(['ready', 'released']).toContain(childSandboxes[0]!.state);
      expect(opened.cp.getSession(root.id).session.team.members.find((item) => item.employeeId === member.id)?.memberSessionId).toBe(childId);

      // 停止根工作项：先围栏成员子会话，再回收各自沙箱；默认提供方确认回收。
      await opened.cp.stop(root.id, { expectedVersion: opened.cp.store.mustTask(root.id).version, intent: 'cancel' }, 'team-stop-cancel');
      for (const taskId of [root.id, childId]) {
        const states = opened.cp.store.v3.sandboxesForTask(taskId).map((sandbox) => `${sandbox.purpose}:${sandbox.state}`);
        expect(states.every((state) => state.endsWith(':released'))).toBe(true);
      }
      // 已完成的成员子会话保持 done（不会被再次停止），但沙箱必须已回收确认。
      expect(['cancelled', 'done']).toContain(opened.cp.store.mustTask(childId).state);
      expect(providerOf(opened).execLog().length).toBeGreaterThan(0);
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('成员消息（send_message）落到交接记录并校验成员身份', async () => {
    const opened = tempServer();
    try {
      await confirmCloud(opened);
      const lead = await employee(opened, 'lead4', '阿程', ['code']);
      const member = await employee(opened, 'member4', '阿审', ['review']);
      const root = await v3Session(opened, 'team-msg', lead.id);
      await opened.cp.setTeam(root.id, { expectedVersion: opened.cp.store.mustTask(root.id).version,
        memberEmployeeIds: [member.id] }, 'team-msg-set');
      const handoff = await opened.cp.teamHandoff(root.id, { fromEmployeeId: lead.id, toEmployeeId: member.id,
        text: `请评审 T1，token=${'glpat-' + 'x'.repeat(20)}` }, 'team-msg-handoff');
      expect(handoff.status).toBe(201);
      const view = opened.cp.teamView(root.id);
      expect(view.handoffs).toHaveLength(1);
      expect(view.handoffs[0]!.text).not.toContain('glpat-');
      expect(view.handoffs[0]!.text).toContain('[REDACTED]');
      const work = opened.cp.teamTimeline(root.id, undefined, undefined, 'work');
      expect(work.items.find(item => item.id === 'handoff:' + view.handoffs[0]!.id)).toMatchObject({
        actor: { kind: 'employee', id: lead.id }, recipientEmployeeId: member.id, text: view.handoffs[0]!.text,
      });
      await expect(opened.cp.teamHandoff(root.id, { fromEmployeeId: lead.id, toEmployeeId: 'emp_missing', text: 'x' }, 'team-msg-bad'))
        .rejects.toMatchObject({ code: 'validation' });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('团队工具只在团队工作项注册', async () => {
    const opened = tempServer();
    try {
      await confirmCloud(opened);
      const lead = await employee(opened, 'lead5', '阿程', ['code']);
      const member = await employee(opened, 'member5', '阿审', ['review']);
      const root = await v3Session(opened, 'team-tools', lead.id);
      const template = (await readEmployeeTemplate(TEMPLATE_ROOTS['fullstack-engineer'])).template;
      const base: AttemptContext = { taskId: root.id, attemptId: 'a', runId: 'r', epoch: 1, nodeType: 'understand',
        cwd: null, home: null, fence: () => {},
        snapshot: { goal: root.goal, planHash: null, planConfirmed: false, allowedPaths: [], answers: [], delivery: null,
          publicNumber: root.public_number, taskKind: 'coding', workKind: 'code', autonomyPolicy: 'v2_publish' } };
      const configuration = { template } as CompiledEmployeeConfiguration;
      expect(runtimeTools(base, configuration).map((tool) => tool.name)).not.toContain('spawn_teammate');
      await opened.cp.setTeam(root.id, { expectedVersion: opened.cp.store.mustTask(root.id).version,
        memberEmployeeIds: [member.id] }, 'team-tools-set');
      const toolkit = opened.cp.teamToolkitFor(opened.cp.store.mustTask(root.id));
      expect(toolkit).toBeDefined();
      const withTeam = { ...base, team: toolkit } as AttemptContext;
      const names = runtimeTools(withTeam, configuration).map((tool) => tool.name);
      for (const name of ['spawn_teammate', 'list_agents', 'send_message', 'wait_agent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']) {
        expect(names).toContain(name);
      }
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });
});
