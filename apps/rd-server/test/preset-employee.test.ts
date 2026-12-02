import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openServer, type OpenedServer } from '../src/boot';
import { gitOk } from '../src/git';
import { tempServer, hire, removeTestDir } from './helpers';

/** 把普通目录变成只读试跑能通过的合成仓库（根目录 README + 一次提交）。 */
function makeRepo(dir: string, home: string): void {
  mkdirSync(home, { recursive: true });
  gitOk(dir, ['init', '-b', 'main'], home);
  writeFileSync(join(dir, 'README.md'), '# 合成仓库\n\n只读试跑应能读到本文件。\n');
  gitOk(dir, ['add', '--', 'README.md'], home);
  gitOk(dir, ['commit', '-m', 'init synthetic repo'], home);
}

/** X3 自愈审计（一次启动最多一条）。 */
function presetRetryAudits(cp: OpenedServer['cp']) {
  return cp.store.listAudit().filter((row) => row.action.startsWith('employee.preset_retry'));
}

describe('预置全栈研发员工', () => {
  it('空数据目录启动后有且只有一名“全栈研发”，状态 ready 且绑定全部项目', async () => {
    const opened = tempServer({ presetEmployee: true });
    try {
      await opened.ready;
      const employees = opened.cp.store.listEmployees();
      expect(employees).toHaveLength(1);
      const preset = employees[0]!;
      expect(preset).toMatchObject({ name: '全栈研发', template_id: 'fullstack-engineer', state: 'ready', environment_id: 'env_local' });
      expect(opened.cp.store.employeeProjects(preset.id)).toEqual(['prj_demo']);
      const detail = await opened.cp.getEmployee(preset.id);
      expect(detail.employee.readiness.find((check) => check.code === 'configuration')).toMatchObject({ status: 'ready' });
      expect(detail.employee.configuration?.manifest).toMatchObject({ templateId: 'fullstack-engineer', templateVersion: '2.1.0' });
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('重复启动不新增员工，固定 requestId 保持幂等', async () => {
    const first = tempServer({ presetEmployee: true });
    await first.ready;
    const presetId = first.cp.store.listEmployees()[0]!.id;
    const dir = first.dir;
    await first.release();
    const second = { ...openServer(dir, { presetEmployee: true }), dir };
    try {
      await second.ready;
      const employees = second.cp.store.listEmployees();
      expect(employees).toHaveLength(1);
      expect(employees[0]!.id).toBe(presetId);
      expect(employees[0]!.state).toBe('ready');
    } finally {
      await second.release();
      removeTestDir(dir);
    }
  });

  it('已有员工时不创建预置员工，也不改动已有员工', async () => {
    const first = tempServer();
    const existing = await hire(first.cp);
    const dir = first.dir;
    await first.release();
    const second = { ...openServer(dir, { presetEmployee: true }), dir };
    try {
      await second.ready;
      const employees = second.cp.store.listEmployees();
      expect(employees).toHaveLength(1);
      expect(employees[0]).toMatchObject({ id: existing.id, name: '阿程', template_id: 'backend-engineer', state: 'ready' });
    } finally {
      await second.release();
      removeTestDir(dir);
    }
  });

  it('紧急停用开启时不创建预置员工', async () => {
    const first = tempServer();
    await first.cp.setKillSwitch(true, 'kill_preset');
    expect(first.cp.store.listEmployees()).toHaveLength(0);
    const dir = first.dir;
    await first.release();
    const second = { ...openServer(dir, { presetEmployee: true }), dir };
    try {
      await second.ready;
      expect(second.cp.store.listEmployees()).toHaveLength(0);
      expect(second.cp.connections().killSwitch).toBe(true);
    } finally {
      await second.release();
      removeTestDir(dir);
    }
  });

  it('预置员工存在时无需 employeeId 即可派活并自动分配给它', async () => {
    const opened = tempServer({ presetEmployee: true });
    try {
      await opened.ready;
      const preset = opened.cp.store.listEmployees()[0]!;
      const session = await opened.cp.createSession({
        requestId: 'preset_assign', goal: '只读评审 README 入口', taskKind: 'review', runnerPref: 'auto',
      }, 'preset_assign');
      expect(session.status).toBe(201);
      expect(session.body.assignment).toMatchObject({ employeeId: preset.id, via: 'auto' });
      expect(session.body.task).toMatchObject({ employeeId: preset.id, employeeName: '全栈研发', kind: 'review' });
      expect(session.body.task.state).toBe('review');
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });

  it('X3：就绪检查失败后修好环境重启即可自愈，员工 id 与冻结配置不变，一次启动只重试一次', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starmate-preset-heal-'));
    const repo = join(root, 'repo');
    const gitHome = join(root, 'git-home');
    // 目录存在但不是 Git 仓库：仓库只读试跑失败 → 预置员工停在 needs_setup。
    mkdirSync(repo, { recursive: true });
    mkdirSync(gitHome, { recursive: true });
    try {
      const first = tempServer({ presetEmployee: true, projectRepo: repo });
      const dataDir = first.dir;
      let presetId = '';
      let revisionId: string | null = null;
      try {
        await first.ready;
        const employees = first.cp.store.listEmployees();
        expect(employees).toHaveLength(1);
        const preset = employees[0]!;
        presetId = preset.id;
        revisionId = preset.active_revision_id;
        expect(preset).toMatchObject({ name: '全栈研发', template_id: 'fullstack-engineer', state: 'needs_setup' });
        // 失败原因以服务端生成、不含内部细节的文案保留在员工的 setup 视图上（首页据此显示原因）。
        const setup = JSON.parse(preset.setup_json ?? '{}') as { failedStep?: string | null; message?: string };
        expect(setup.failedStep).toBe('configuration');
        expect(setup.message ?? '').toContain('仓库');
        expect(presetRetryAudits(first.cp)).toHaveLength(0);
      } finally {
        await first.release();
      }
      // 环境仍未修好：启动不阻塞，只重试一次并保持 needs_setup，不循环。
      const second = { ...openServer(dataDir, { presetEmployee: true }), dir: dataDir };
      try {
        await second.ready;
        const employees = second.cp.store.listEmployees();
        expect(employees).toHaveLength(1);
        expect(employees[0]).toMatchObject({ id: presetId, state: 'needs_setup' });
        expect(presetRetryAudits(second.cp).map((row) => row.action)).toEqual(['employee.preset_retry_failed']);
      } finally {
        await second.release();
      }
      // 修好仓库后重启：自动恢复 ready，员工 id 与冻结的配置修订不变。
      makeRepo(repo, gitHome);
      const third = { ...openServer(dataDir, { presetEmployee: true }), dir: dataDir };
      try {
        await third.ready;
        const employees = third.cp.store.listEmployees();
        expect(employees).toHaveLength(1);
        const preset = employees[0]!;
        expect(preset).toMatchObject({ id: presetId, state: 'ready' });
        expect(preset.active_revision_id).toBe(revisionId);
        const actions = presetRetryAudits(third.cp).map((row) => row.action);
        expect(actions.filter((action) => action === 'employee.preset_retry_failed')).toHaveLength(1);
        expect(actions.filter((action) => action === 'employee.preset_retry_ready')).toHaveLength(1);
        const detail = await third.cp.getEmployee(presetId);
        expect(detail.employee.readiness.find((check) => check.code === 'configuration')).toMatchObject({ status: 'ready' });
      } finally {
        await third.release();
      }
    } finally {
      removeTestDir(root);
    }
  });

  it('X3：非预置的 needs_setup 员工重启后不被自动重试，也不因此创建预置员工', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starmate-preset-other-'));
    const repo = join(root, 'repo');
    const gitHome = join(root, 'git-home');
    mkdirSync(repo, { recursive: true });
    mkdirSync(gitHome, { recursive: true });
    try {
      const first = tempServer({ projectRepo: repo });
      const dataDir = first.dir;
      let employeeId = '';
      try {
        const employee = await hire(first.cp);
        employeeId = employee.id;
        expect(employee.state).toBe('needs_setup');
      } finally {
        await first.release();
      }
      // 仓库已经能通过只读试跑：若被自动重试就会变成 ready，因此 needs_setup 证明没有被重试。
      makeRepo(repo, gitHome);
      const second = { ...openServer(dataDir, { presetEmployee: true }), dir: dataDir };
      try {
        await second.ready;
        const employees = second.cp.store.listEmployees();
        expect(employees).toHaveLength(1);
        expect(employees[0]).toMatchObject({ id: employeeId, name: '阿程', state: 'needs_setup' });
        expect(second.cp.store.employeeByRequest('preset:fullstack-engineer')).toBeUndefined();
        expect(presetRetryAudits(second.cp)).toHaveLength(0);
      } finally {
        await second.release();
      }
    } finally {
      removeTestDir(root);
    }
  });

  it('X3：紧急停用开启时不重试预置员工，解除后重启恢复', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starmate-preset-kill-'));
    const repo = join(root, 'repo');
    const gitHome = join(root, 'git-home');
    mkdirSync(repo, { recursive: true });
    mkdirSync(gitHome, { recursive: true });
    try {
      const first = tempServer({ presetEmployee: true, projectRepo: repo });
      const dataDir = first.dir;
      let presetId = '';
      try {
        await first.ready;
        presetId = first.cp.store.listEmployees()[0]!.id;
        expect(first.cp.store.listEmployees()[0]!.state).toBe('needs_setup');
        await first.cp.setKillSwitch(true, 'kill_preset_retry');
      } finally {
        await first.release();
      }
      makeRepo(repo, gitHome);
      // 紧急停用开启：环境已修好也不重试。
      const second = { ...openServer(dataDir, { presetEmployee: true }), dir: dataDir };
      try {
        await second.ready;
        expect(second.cp.store.listEmployees()[0]).toMatchObject({ id: presetId, state: 'needs_setup' });
        expect(presetRetryAudits(second.cp)).toHaveLength(0);
        await second.cp.setKillSwitch(false, 'unkill_preset_retry');
      } finally {
        await second.release();
      }
      // 解除紧急停用后重启：自动恢复。
      const third = { ...openServer(dataDir, { presetEmployee: true }), dir: dataDir };
      try {
        await third.ready;
        expect(third.cp.store.listEmployees()[0]).toMatchObject({ id: presetId, state: 'ready' });
      } finally {
        await third.release();
      }
    } finally {
      removeTestDir(root);
    }
  });
});
