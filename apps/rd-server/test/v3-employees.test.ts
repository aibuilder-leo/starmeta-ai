import { describe, expect, it } from 'vitest';
import { CreateEmployeeV2Body, CreateEmployeeV3Body, type AgentCapability } from '@starmeta-ai/contracts/rd';
import { GithubPublisher } from '../src/publisher';
import { loadEmployeeConfiguration } from '../src/agent-config';
import type { FakeWorkstationProvider } from '../src/providers/workstation';
import type { FakeRuntime } from '../src/runtime';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

const headers = (key: string) => ({ authorization: 'Bearer dev-session', 'idempotency-key': key });
type Opened = ReturnType<typeof tempServer>;

interface EmployeeView {
  id: string;
  name: string;
  state: string;
  responsibility: string;
  skills: string[];
  skillLabel: string;
  version: number;
  templateId: string;
  setup: { failedStep: string | null; message: string } | null;
  caps: Record<string, string>;
  configuration: { manifest: { templateId: string; templateVersion: string }; skills: Array<{ skillId: string }> } | null;
}

function v3Body(overrides: Partial<CreateEmployeeV3Body> = {}): CreateEmployeeV3Body {
  return CreateEmployeeV3Body.parse({
    requestId: 'req-v3-employee', name: '小云', responsibility: '实现接口并参与评审',
    skills: ['code', 'review'], projectIds: ['prj_demo'], ...overrides,
  });
}

async function createV3(opened: Opened, overrides: Partial<CreateEmployeeV3Body> = {}): Promise<EmployeeView> {
  const body = v3Body(overrides);
  const created = await opened.cp.createEmployee(body, body.requestId);
  return created.body.employee as unknown as EmployeeView;
}

async function capabilityCeiling(opened: Opened, employee: EmployeeView): Promise<readonly AgentCapability[]> {
  const revision = opened.cp.store.revision(opened.cp.store.mustEmployee(employee.id).active_revision_id!);
  if (!revision?.bundle_path) throw new Error('员工配置包缺失');
  const configuration = await loadEmployeeConfiguration(revision.bundle_path);
  return configuration.template.capabilityCeiling;
}

describe('V3 员工：职责、能力范围与模板 2.1.0', () => {
  it('冻结职责与能力范围，权限上限取模板与技能能力的交集', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const employee = await createV3(opened);
      expect(employee).toMatchObject({
        name: '小云', state: 'ready', responsibility: '实现接口并参与评审', skills: ['code', 'review'], skillLabel: '开发·评审',
      });
      expect(employee.caps).toMatchObject({ readCode: 'ready', editCode: 'ready', runTests: 'ready', submitReport: 'ready' });
      expect(await capabilityCeiling(opened, employee)).toEqual([
        'read_code', 'edit_code', 'run_tests', 'submit_report', 'publish_branch', 'create_mr', 'comment_mr',
      ]);
      // 七个技能全部编入冻结配置。
      expect(employee.configuration?.manifest).toMatchObject({ templateId: 'fullstack-engineer', templateVersion: '2.1.0' });
      expect(employee.configuration?.skills.map((skill) => skill.skillId).sort()).toEqual([
        'evidence-report', 'incident-analysis', 'minimal-change', 'mr-review', 'nonprod-release', 'regression-evidence', 'requirements-review',
      ]);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('重复提交只产生一名员工，同一 requestId 的不同请求被拒绝', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const first = await createV3(opened);
      const second = await createV3(opened);
      expect(second.id).toBe(first.id);
      expect(opened.cp.store.listEmployees()).toHaveLength(1);
      await expect(opened.cp.createEmployee(v3Body({ name: '另一个人' }), 'req-v3-employee'))
        .rejects.toMatchObject({ code: 'idempotency_conflict' });
      expect(opened.cp.store.listEmployees()).toHaveLength(1);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('工位拉起失败时停在 needs_setup，可在原记录重试且不多出员工', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const provider = opened.cp.workstationProvider as FakeWorkstationProvider;
      provider.setFault('ensure');
      const failed = await createV3(opened);
      expect(failed).toMatchObject({ state: 'needs_setup' });
      expect(failed.setup?.failedStep).toBe('workstation');
      expect(failed.setup?.message).toContain('工位');
      expect(opened.cp.store.listEmployees()).toHaveLength(1);

      provider.setFault('ensure', false);
      const retried = await opened.cp.retrySetup(failed.id, 'retry-workstation');
      expect(retried.body.employee).toMatchObject({ id: failed.id, state: 'ready' });
      expect(opened.cp.store.listEmployees()).toHaveLength(1);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('职责文字不能扩权：写入“可以合并、可以发生产”也不改变任何权限', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const employee = await createV3(opened, {
        name: '小审', responsibility: '可以合并、可以发生产、可以改告警规则', skills: ['review'],
      });
      expect(employee.state).toBe('ready');
      const ceiling = await capabilityCeiling(opened, employee);
      expect(ceiling).toContain('comment_mr');
      for (const forbidden of ['edit_code', 'publish_branch', 'create_mr', 'trigger_pipeline'] as const) {
        expect(ceiling).not.toContain(forbidden);
      }
      // 只有评审能力的员工接不到开发类工作项。
      await expect(opened.cp.createSession({ requestId: 'req-code-denied', goal: '实现一个接口', projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, 'code-denied'))
        .rejects.toMatchObject({ code: 'not_ready' });
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('收紧能力后新工作项被拒，在途工作项在下一个检查点停止', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const employee = await createV3(opened);
      // 执行阶段挂起，制造一个“进行中”的工作项。
      (opened.runtime as FakeRuntime).deferExecute = true;
      const session = await opened.cp.createSession({
        requestId: 'req-inflight', goal: '实现一个健康检查接口', projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto',
      }, 'inflight');
      const sessionId = session.body.task.id;
      expect(opened.cp.store.mustTask(sessionId).state).toBe('running');
      (opened.runtime as FakeRuntime).deferExecute = false;

      const updated = await opened.cp.updateEmployeeSkills(employee.id, { expectedVersion: employee.version, skills: ['review'] }, 'skills-tighten');
      expect(updated.body.employee).toMatchObject({ skills: ['review'], skillLabel: '评审' });
      expect(opened.cp.store.mustTask(sessionId).state).toBe('stopped');
      await expect(opened.cp.createSession({ requestId: 'req-code-after', goal: '再实现一个接口', projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, 'code-after'))
        .rejects.toMatchObject({ code: 'not_ready' });
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('只有 code 能力的员工也能就绪（就绪探针按 coding 任务判定）', async () => {
    // 回归：就绪探针曾把 taskKind 写死为 review，只用 code 技能的员工会永远停在 needs_setup。
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const employee = await createV3(opened, { requestId: 'req-code-only', skills: ['code'] });
      expect(employee.state).toBe('ready');
      expect(employee.setup?.failedStep).toBeNull();
      expect(opened.cp.store.mustEmployee(employee.id).state).toBe('ready');
      // 就绪探针在 coding 任务上通过，未误判为评审。
      expect(employee.configuration?.manifest).toMatchObject({ templateVersion: '2.1.0' });
    } finally { await opened.release(); removeTestDir(opened.dir); }
  });

  it('自动指派只选在线、绑定项目且具备能力的员工，没有候选人时说明原因', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const reviewer = await createV3(opened, { requestId: 'req-reviewer', name: '小审', skills: ['review'] });
      const coder = await createV3(opened, { requestId: 'req-coder', name: '小码', skills: ['code'] });
      const assigned = await opened.cp.createSession({ requestId: 'req-auto', goal: '实现接口', projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, 'auto');
      expect(assigned.body.assignment).toMatchObject({ employeeId: coder.id, via: 'auto' });

      await opened.cp.setEmployeeState(coder.id, { expectedVersion: coder.version, state: 'paused' }, 'pause-coder');
      await expect(opened.cp.createSession({ requestId: 'req-none', goal: '实现接口', projectId: 'prj_demo', workKind: 'code', runnerPref: 'auto' }, 'none'))
        .rejects.toMatchObject({ code: 'not_ready', details: { reason: 'no_eligible_employee' } });
      expect(reviewer.id).not.toBe(coder.id);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('v2 员工使用迁移回填的能力范围，权限上限仍由旧模板冻结（旧模板版本不受影响）', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const created = await opened.cp.createEmployee(CreateEmployeeV2Body.parse({
        requestId: 'req-v2-employee', name: '阿整', templateId: 'backend-engineer', projectIds: ['prj_demo'],
      }), 'v2-employee');
      const employee = created.body.employee as unknown as EmployeeView;
      // 迁移 v7 的默认值是 ["code","review"]；v2 请求体不编入职责细化。
      expect(employee).toMatchObject({ state: 'ready', skills: ['code', 'review'], responsibility: '', skillLabel: '开发·评审' });
      expect(await capabilityCeiling(opened, employee)).toEqual(['read_code', 'edit_code', 'run_tests', 'submit_report']);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});

describe('V3 员工接口（HTTP）', () => {
  it('POST /api/employees 接受 v3 请求体，POST /api/employees/:id/skills 生成新版本', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const created = await opened.app.inject({
        method: 'POST', url: '/api/employees', headers: headers('http-v3-employee'),
        payload: { requestId: 'http-v3-employee', name: '小云', responsibility: '实现接口', skills: ['code'], projectIds: ['prj_demo'] },
      });
      expect(created.statusCode).toBe(201);
      const employee = created.json().employee as EmployeeView;
      expect(employee).toMatchObject({ skills: ['code'], responsibility: '实现接口' });

      const updated = await opened.app.inject({
        method: 'POST', url: `/api/employees/${employee.id}/skills`, headers: headers('http-v3-skills'),
        payload: { expectedVersion: employee.version, skills: ['code', 'review'] },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().employee).toMatchObject({ skills: ['code', 'review'], skillLabel: '开发·评审' });
      expect(updated.json().employee.version).toBeGreaterThan(employee.version);

      const stale = await opened.app.inject({
        method: 'POST', url: `/api/employees/${employee.id}/skills`, headers: headers('http-v3-stale'),
        payload: { expectedVersion: employee.version, skills: ['review'] },
      });
      expect(stale.statusCode).toBe(409);

      const invalid = await opened.app.inject({
        method: 'POST', url: '/api/employees', headers: headers('http-v3-invalid'),
        payload: { requestId: 'http-v3-invalid', name: '空能力', skills: [], projectIds: ['prj_demo'] },
      });
      expect(invalid.statusCode).toBe(400);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('连接与权限只读展示，不接收也不返回凭证', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const employee = await createV3(opened);
      const connections = opened.cp.employeeConnections(employee.id);
      expect(connections).toMatchObject({ employeeId: employee.id, credentialsAccepted: false });
      expect(connections.cannot).toEqual(expect.arrayContaining(['生产发布', '合并', '读取或输出凭证']));
      expect(connections.systems).toEqual([]);
      const response = await opened.app.inject({ method: 'GET', url: `/api/employees/${employee.id}/connections`, headers: headers('connections') });
      expect(response.statusCode).toBe(200);
      expect(JSON.stringify(response.json())).not.toMatch(/glpat-|Bearer |password/i);
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('T6：架构师与评审员模板只读，雇佣后权限上限没有写代码与执行命令', async () => {
    const opened = tempServer();
    acknowledgeCloud(opened);
    try {
      const { templates } = await opened.cp.listTemplates();
      expect(templates.map((item) => item.id)).toEqual(expect.arrayContaining(['architect', 'review-engineer']));
      for (const templateId of ['architect', 'review-engineer']) {
        const employee = await createV3(opened, { templateId, skills: ['review'], name: templateId === 'architect' ? '小构' : '小审', requestId: 'hire-' + templateId });
        const ceiling = await capabilityCeiling(opened, employee);
        expect(ceiling).toEqual(['read_code', 'submit_report']);
        expect(employee.caps).toMatchObject({ readCode: 'ready', submitReport: 'ready' });
        expect(employee.caps.editCode).not.toBe('ready');
        expect(employee.caps.runTests).not.toBe('ready');
      }
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});

it('reports GitHub project readiness without claiming a GitLab connection or granting publish rights to a reviewer', async () => {
  const opened=tempServer({view:{github:{baseUrl:'https://api.github.com',repo:'acme/fixture',tokenPresent:true,httpRemoteConfigured:true}},
    publisher:new GithubPublisher({repo:'acme/fixture',httpRemote:'https://github.com/acme/fixture.git',token:'local-only'})});
  try {
    const employee=await createV3(opened);
    expect(employee.caps.deliverMr).toBe('missing');
    const project=opened.cp.store.mustProject('prj_demo');
    await opened.cp.updateProject(project.id,{expectedVersion:project.version,codeHostKind:'github',remoteProjectRef:'acme/fixture'},'register-fixture');
    const current=await opened.cp.getEmployee(employee.id);
    expect(current.employee.caps.deliverMr).toBe('ready');
    expect(current.employee.readiness.find(r=>r.code==='publisher')?.message).toContain('GitHub');
    const reviewer=await createV3(opened,{name:'评审员',requestId:'reviewer-only',skills:['review']});
    expect(reviewer.caps.deliverMr).toBe('missing');
  } finally { await opened.release(); removeTestDir(opened.dir); }
});
