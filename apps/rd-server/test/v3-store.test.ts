import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RdError, SANDBOX_OUTPUT_LIMIT_BYTES } from '@starmeta-ai/contracts/rd';
import { openDatabase } from '../src/db';
import { Store } from '../src/store';
import { removeTestDir } from './helpers';

const NOW = '2026-11-10T12:00:00.000Z';

interface OpenedStore {
  store: Store;
  dir: string;
}

const opened: OpenedStore[] = [];

function openStore(): OpenedStore {
  const dir = mkdtempSync(join(tmpdir(), 'starmate-v3-store-'));
  const store = new Store(openDatabase(join(dir, 'rd.sqlite')), () => NOW);
  const entry = { store, dir };
  opened.push(entry);
  return entry;
}

afterEach(() => {
  for (const entry of opened.splice(0)) {
    entry.store.close();
    removeTestDir(entry.dir);
  }
});

function expectRdError(fn: () => unknown, code: RdError['code']): RdError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(RdError);
    const rd = error as RdError;
    expect(rd.code).toBe(code);
    return rd;
  }
  throw new Error(`预期抛出 RdError(${code})`);
}

describe('工位', () => {
  it('按 employee_id 幂等 upsert，updateWorkstation 做 version CAS', () => {
    const { store } = openStore();
    const first = store.v3.upsertWorkstation({
      employeeId: 'emp_1', provider: 'fake', remoteRef: 'ws-1', state: 'provisioning', spec: { cpu: 2 },
    });
    expect(first).toMatchObject({
      employee_id: 'emp_1', provider: 'fake', remote_ref: 'ws-1', state: 'provisioning', version: 1, spec_json: '{"cpu":2}',
    });
    const second = store.v3.upsertWorkstation({
      employeeId: 'emp_1', provider: 'fake', remoteRef: 'ws-2', state: 'online', lastSeenAt: NOW,
    });
    expect(store.v3.listWorkstations()).toHaveLength(1);
    expect(second).toMatchObject({ remote_ref: 'ws-2', state: 'online', version: 2, last_seen_at: NOW });

    const updated = store.v3.updateWorkstation('emp_1', 2, { state: 'offline', failureCode: 'heartbeat_timeout' });
    expect(updated).toMatchObject({ state: 'offline', failure_code: 'heartbeat_timeout', version: 3 });

    const conflict = expectRdError(() => store.v3.updateWorkstation('emp_1', 2, { state: 'online' }), 'version_conflict');
    expect(conflict.details).toEqual({ currentVersion: 3 });
    expectRdError(() => store.v3.updateWorkstation('emp_missing', 1, { state: 'online' }), 'not_found');
    expect(store.v3.mustWorkstation('emp_1').state).toBe('offline');
    expect(store.v3.getWorkstation('emp_missing')).toBeUndefined();
  });
});

describe('沙箱', () => {
  it('创建、读取、按任务查询、按状态对账并更新回收字段', () => {
    const { store } = openStore();
    const sandbox = store.v3.insertSandbox({
      taskId: 'task_1', employeeId: 'emp_1', purpose: 'work', provider: 'fake', state: 'acquiring', baseSha: 'a'.repeat(40),
    });
    expect(sandbox).toMatchObject({ purpose: 'work', state: 'acquiring', output_bytes: 0, output_truncated: 0, released_at: null });
    expect(store.v3.getSandbox(sandbox.id)).toEqual(sandbox);
    expect(store.v3.mustSandbox(sandbox.id).id).toBe(sandbox.id);

    store.v3.insertSandbox({ taskId: 'task_1', employeeId: 'emp_1', purpose: 'verify', provider: 'fake', state: 'ready' });
    store.v3.insertSandbox({ taskId: 'task_2', employeeId: 'emp_2', purpose: 'work', provider: 'fake', state: 'released' });
    expect(store.v3.sandboxesForTask('task_1')).toHaveLength(2);
    expect(store.v3.sandboxesForTask('task_missing')).toEqual([]);
    expect(store.v3.sandboxesInStates(['ready'])).toHaveLength(1);
    expect(store.v3.sandboxesInStates(['acquiring', 'released'])).toHaveLength(2);
    expect(store.v3.sandboxesInStates([])).toEqual([]);

    const released = store.v3.updateSandbox(sandbox.id, {
      state: 'released', releasedAt: NOW, outputBytes: 12, outputTruncated: true, remoteRef: 'sbx-remote',
    });
    expect(released).toMatchObject({ state: 'released', released_at: NOW, output_bytes: 12, output_truncated: 1, remote_ref: 'sbx-remote' });
    expectRdError(() => store.v3.mustSandbox('sbx_missing'), 'not_found');
    expectRdError(() => store.v3.updateSandbox('sbx_missing', { state: 'failed' }), 'not_found');
  });
});

describe('沙箱输出', () => {
  it('按 seq 追加、分页读取并统计字节数', () => {
    const { store } = openStore();
    const sandbox = store.v3.insertSandbox({ taskId: 'task_1', employeeId: 'emp_1', purpose: 'work', provider: 'fake', state: 'ready' });
    expect(store.v3.appendSandboxOutput({ sandboxId: sandbox.id, stream: 'cmd', text: 'ls' }))
      .toEqual({ seq: 1, truncated: false, droppedBytes: 0 });
    expect(store.v3.appendSandboxOutput({ sandboxId: sandbox.id, stream: 'stdout', text: '你好' }))
      .toEqual({ seq: 2, truncated: false, droppedBytes: 0 });

    // UTF-8 字节数：'ls' = 2，'你好' = 6。
    expect(store.v3.sandboxOutputStats(sandbox.id)).toEqual({ bytes: 8, chunks: 2, lastSeq: 2, truncated: false });
    expect(store.v3.mustSandbox(sandbox.id).output_bytes).toBe(8);
    expect(store.v3.mustSandbox(sandbox.id).output_truncated).toBe(0);

    expect(store.v3.sandboxOutput(sandbox.id)).toHaveLength(2);
    expect(store.v3.sandboxOutput(sandbox.id, 1)).toEqual([expect.objectContaining({ seq: 2, text: '你好' })]);
    expect(store.v3.sandboxOutput(sandbox.id, 0, 1)).toHaveLength(1);
    expect(store.v3.sandboxOutput(sandbox.id, 2)).toEqual([]);
    expectRdError(() => store.v3.appendSandboxOutput({ sandboxId: 'sbx_missing', stream: 'cmd', text: 'x' }), 'not_found');
    expectRdError(() => store.v3.sandboxOutputStats('sbx_missing'), 'not_found');
  });

  it('写入 5 MiB 后只保留头部 256 KiB 与最新内容，并记录截断', () => {
    const { store } = openStore();
    const sandbox = store.v3.insertSandbox({ taskId: 'task_out', employeeId: 'emp_1', purpose: 'work', provider: 'fake', state: 'ready' });
    const chunkSize = 8192;
    const totalChunks = (5 * 1024 * 1024) / chunkSize; // 640
    const text = (index: number): string => index === 0 ? `HEAD${'a'.repeat(chunkSize - 4)}`
      : index === totalChunks - 1 ? `${'z'.repeat(chunkSize - 4)}TAIL` : 'x'.repeat(chunkSize);
    let last = { seq: 0, truncated: false, droppedBytes: 0 };
    for (let index = 0; index < totalChunks; index += 1) {
      last = store.v3.appendSandboxOutput({ sandboxId: sandbox.id, stream: 'stdout', text: text(index) });
    }
    expect(last.seq).toBe(totalChunks);
    expect(last.truncated).toBe(true);
    expect(last.droppedBytes).toBeGreaterThan(0);

    const stored = store.v3.mustSandbox(sandbox.id);
    expect(stored.output_truncated).toBe(1);
    expect(stored.output_bytes).toBeLessThanOrEqual(SANDBOX_OUTPUT_LIMIT_BYTES);
    expect(stored.output_bytes).toBeGreaterThan(SANDBOX_OUTPUT_LIMIT_BYTES - chunkSize);

    const stats = store.v3.sandboxOutputStats(sandbox.id);
    expect(stats).toEqual({
      bytes: stored.output_bytes,
      chunks: SANDBOX_OUTPUT_LIMIT_BYTES / chunkSize, // 32 个头部 + 224 个尾部
      lastSeq: totalChunks,
      truncated: true,
    });
    const head = store.v3.sandboxOutput(sandbox.id, 0, 1);
    expect(head[0]?.seq).toBe(1);
    expect(head[0]?.text.startsWith('HEAD')).toBe(true);
    expect(store.v3.sandboxOutput(sandbox.id, 32, 1)[0]?.seq).toBe(417);
    const tail = store.v3.sandboxOutput(sandbox.id, stats.lastSeq - 1, 1);
    expect(tail[0]?.seq).toBe(totalChunks);
    expect(tail[0]?.text.endsWith('TAIL')).toBe(true);
  });
});

describe('系统登记', () => {
  it('CRUD 与 version CAS（更新、删除）', () => {
    const { store } = openStore();
    const system = store.v3.insertSystem({
      projectId: 'prj_demo', kind: 'monitor', name: '监控', url: 'https://monitor.example.com',
      environment: 'staging', accountLabel: 'ops-readonly', howTo: '打开面板', readOnlyConfirmed: true,
    });
    expect(system).toMatchObject({ read_only_confirmed: 1, version: 1, project_id: 'prj_demo', kind: 'monitor' });
    expect(store.v3.getSystem(system.id)).toEqual(system);
    expect(store.v3.mustSystem(system.id).name).toBe('监控');
    expect(store.v3.systemsForProject('prj_demo')).toHaveLength(1);
    expect(store.v3.systemsForProject('prj_other')).toEqual([]);

    const updated = store.v3.updateSystem(system.id, 1, { name: '监控面板', readOnlyConfirmed: false });
    expect(updated).toMatchObject({ name: '监控面板', read_only_confirmed: 0, version: 2 });
    const conflict = expectRdError(() => store.v3.updateSystem(system.id, 1, { name: '旧版本' }), 'version_conflict');
    expect(conflict.details).toEqual({ currentVersion: 2 });

    expectRdError(() => store.v3.deleteSystem(system.id, 1), 'version_conflict');
    store.v3.deleteSystem(system.id, 2);
    expect(store.v3.getSystem(system.id)).toBeUndefined();
    expect(store.v3.systemsForProject('prj_demo')).toEqual([]);
    expectRdError(() => store.v3.deleteSystem(system.id, 2), 'not_found');
  });
});

describe('登录状态', () => {
  it('按 (system, employee) upsert，支持按员工与全量列表', () => {
    const { store } = openStore();
    expect(store.v3.systemLogin('sys_1', 'emp_1')).toBeUndefined();
    const first = store.v3.setSystemLogin({ systemId: 'sys_1', employeeId: 'emp_1', state: 'never' });
    expect(first).toMatchObject({ system_id: 'sys_1', employee_id: 'emp_1', state: 'never', checked_at: NOW });
    const second = store.v3.setSystemLogin({
      systemId: 'sys_1', employeeId: 'emp_1', state: 'expired', checkedAt: '2026-11-10T13:00:00.000Z',
    });
    expect(second).toMatchObject({ state: 'expired', checked_at: '2026-11-10T13:00:00.000Z' });
    expect(store.v3.listSystemLogins()).toHaveLength(1);
    store.v3.setSystemLogin({ systemId: 'sys_2', employeeId: 'emp_2', state: 'ok' });
    expect(store.v3.listSystemLogins()).toHaveLength(2);
    expect(store.v3.listSystemLogins('emp_1')).toHaveLength(1);
    expect(store.v3.listSystemLogins('emp_2')).toHaveLength(1);
    expect(store.v3.listSystemLogins('emp_3')).toEqual([]);
  });
});

describe('发布目标', () => {
  it('整体替换（删旧建新）并返回最新列表', () => {
    const { store } = openStore();
    const first = store.v3.replaceDeployTargets('prj_demo', [
      { id: 'dt_staging', name: 'staging', class: 'nonprod', trigger: { ref: 'staging', variables: {} }, watch: { systemIds: ['sys_1'], minutes: 15 } },
      { id: 'dt_prod', name: 'prod', class: 'prod', trigger: { ref: 'main', variables: {} }, watch: { systemIds: [], minutes: 15 } },
    ]);
    expect(first.map((row) => row.name)).toEqual(['prod', 'staging']);
    expect(store.v3.getDeployTarget('dt_staging')).toMatchObject({ class: 'nonprod', auto_approve: 0, version: 1 });

    const second = store.v3.replaceDeployTargets('prj_demo', [
      { id: 'dt_dev', name: 'dev', class: 'nonprod', trigger: { ref: 'dev', variables: {} }, watch: { systemIds: [], minutes: 5 }, autoApprove: true },
    ]);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ id: 'dt_dev', name: 'dev', auto_approve: 1, version: 1 });
    expect(store.v3.getDeployTarget('dt_staging')).toBeUndefined();
    expect(store.v3.deployTargets('prj_demo')).toHaveLength(1);
    expect(store.v3.deployTargets('prj_other')).toEqual([]);
  });
});

describe('观察', () => {
  it('写入、读取、按任务查询与清除', () => {
    const { store } = openStore();
    const observation = store.v3.insertObservation({
      taskId: 'task_1', systemId: 'sys_1', url: 'https://monitor.example.com/dashboard',
      screenshotArtifactId: 'art_1', textDigest: 'b'.repeat(64), textBytes: 321, textPath: 'artifacts/observations/obs_1.txt',
    });
    expect(observation).toMatchObject({
      task_id: 'task_1', system_id: 'sys_1', captured_at: NOW, screenshot_artifact_id: 'art_1', text_bytes: 321,
    });
    expect(store.v3.getObservation(observation.id)).toEqual(observation);
    expect(store.v3.mustObservation(observation.id).text_digest).toBe('b'.repeat(64));
    store.v3.insertObservation({
      taskId: 'task_1', systemId: 'sys_2', url: 'https://logs.example.com/search',
      textDigest: 'c'.repeat(64), textBytes: 10, textPath: 'artifacts/observations/obs_2.txt',
    });
    expect(store.v3.observationsForTask('task_1')).toHaveLength(2);
    expect(store.v3.observationsForTask('task_2')).toEqual([]);
    expect(store.v3.deleteObservationsForTask('task_1')).toBe(2);
    expect(store.v3.observationsForTask('task_1')).toEqual([]);
    expect(store.v3.deleteObservationsForTask('task_1')).toBe(0);
    expectRdError(() => store.v3.mustObservation(observation.id), 'not_found');
  });
});

describe('发布记录', () => {
  it('op_key 唯一、更新与按任务查询', () => {
    const { store } = openStore();
    const release = store.v3.insertRelease({
      taskId: 'task_1', targetId: 'dt_staging', sha: 'a'.repeat(40), opKey: 'op_1', state: 'triggering',
    });
    expect(release).toMatchObject({ op_key: 'op_1', state: 'triggering', pipeline_id: null, observed_json: '{}' });
    expect(store.v3.releaseByOpKey('op_1')?.id).toBe(release.id);
    expect(store.v3.getRelease(release.id)).toEqual(release);
    expect(store.v3.releaseByOpKey('op_missing')).toBeUndefined();

    const updated = store.v3.updateRelease(release.id, { state: 'triggered', pipelineId: 'pl_1', observed: { state: 'running' } });
    expect(updated).toMatchObject({ state: 'triggered', pipeline_id: 'pl_1', observed_json: '{"state":"running"}' });
    expect(store.v3.releasesForTask('task_1')).toHaveLength(1);
    expectRdError(() => store.v3.insertRelease({
      taskId: 'task_1', targetId: 'dt_staging', sha: 'a'.repeat(40), opKey: 'op_1', state: 'triggering',
    }), 'conflict');
    expect(store.v3.releasesForTask('task_1')).toHaveLength(1);
    expectRdError(() => store.v3.updateRelease('rel_missing', { state: 'triggered' }), 'not_found');
  });
});

describe('团队', () => {
  it('成员整体替换与成员更新', () => {
    const { store } = openStore();
    const first = store.v3.setTeamMembers('task_root', [
      { employeeId: 'emp_1', role: 'lead', state: 'working' },
      { employeeId: 'emp_2', role: 'member', state: 'invited' },
    ]);
    expect(first.map((member) => member.employee_id)).toEqual(['emp_1', 'emp_2']);
    expect(first[0]).toMatchObject({ role: 'lead', state: 'working', joined_at: NOW, member_task_id: null });

    const second = store.v3.setTeamMembers('task_root', [{ employeeId: 'emp_2', role: 'lead', state: 'idle' }]);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ employee_id: 'emp_2', role: 'lead', state: 'idle' });
    expect(store.v3.teamMembers('task_root')).toHaveLength(1);
    expect(store.v3.teamMembers('task_other')).toEqual([]);

    const updated = store.v3.updateTeamMember('task_root', 'emp_2', { state: 'left', leftAt: NOW });
    expect(updated).toMatchObject({ state: 'left', left_at: NOW });
    expectRdError(() => store.v3.updateTeamMember('task_root', 'emp_missing', { state: 'left' }), 'not_found');
  });

  it('团队任务 revision CAS 与交接记录', () => {
    const { store } = openStore();
    const task = store.v3.insertTeamTask({
      rootTaskId: 'task_root', key: 'T1', subject: '实现', description: '实现存储层',
      state: 'todo', kind: 'build', writeScopes: ['apps/rd-server/src'],
    });
    expect(task).toMatchObject({ key: 'T1', revision: 1, blocked_by_json: '[]', write_scopes_json: '["apps/rd-server/src"]' });
    expect(store.v3.getTeamTask(task.id)).toEqual(task);
    expect(store.v3.teamTasks('task_root')).toHaveLength(1);

    const updated = store.v3.updateTeamTask(task.id, 1, {
      state: 'doing', ownerEmployeeId: 'emp_1', blockedBy: ['tt_other'], writeScopes: ['apps/rd-server/src/v3-store.ts'],
    });
    expect(updated).toMatchObject({
      state: 'doing', owner_employee_id: 'emp_1', blocked_by_json: '["tt_other"]',
      write_scopes_json: '["apps/rd-server/src/v3-store.ts"]', revision: 2,
    });
    const conflict = expectRdError(() => store.v3.updateTeamTask(task.id, 1, { state: 'done' }), 'version_conflict');
    expect(conflict.details).toEqual({ currentRevision: 2 });
    expectRdError(() => store.v3.updateTeamTask('tt_missing', 1, { state: 'done' }), 'not_found');

    const handoff = store.v3.insertTeamHandoff({
      rootTaskId: 'task_root', fromEmployeeId: 'emp_1', toEmployeeId: 'emp_2', text: '请复核', ref: 'mr!1',
    });
    expect(handoff).toMatchObject({ root_task_id: 'task_root', from_employee_id: 'emp_1', ref: 'mr!1', at: NOW });
    expect(store.v3.teamHandoffs('task_root')).toEqual([handoff]);
    expect(store.v3.teamHandoffs('task_other')).toEqual([]);
  });
});

describe('评审评论', () => {
  it('同一 (task, deliveryVersion, findingKey) 幂等，不重复插入', () => {
    const { store } = openStore();
    const first = store.v3.insertMrComment({ taskId: 'task_1', deliveryVersion: 2, findingKey: 'f-1', remoteNoteId: 'note_1' });
    const again = store.v3.insertMrComment({ taskId: 'task_1', deliveryVersion: 2, findingKey: 'f-1', remoteNoteId: 'note_1' });
    expect(again).toEqual(first);
    const other = store.v3.insertMrComment({ taskId: 'task_1', deliveryVersion: 2, findingKey: 'f-2', remoteNoteId: 'note_2' });
    expect(other.id).not.toBe(first.id);
    expect(store.v3.mrComments('task_1', 2)).toHaveLength(2);
    expect(store.v3.mrComments('task_1', 1)).toEqual([]);
    expect(store.v3.mrComments('task_2', 2)).toEqual([]);
  });
});

describe('任务行 v3 字段', () => {
  it('insertTask 使用列默认值，patchTask 可写 work_kind / target_json / derived_from', () => {
    const { store } = openStore();
    const task = store.insertTask({
      id: 'task_v3', public_number: 'T-1001', title: '标题', goal: '目标', employee_id: 'emp_1',
      project_id: 'prj_demo', revision_id: null, state: 'running', wait_reason: null, plan_version_id: null,
      delivery_version: 1, base_sha: null, branch: 'feat/v3', trace_id: 'trace_1', budget_json: '{}',
      workspace_path: null, home_path: null,
    });
    expect(task).toMatchObject({ work_kind: 'code', target_json: null, derived_from: null });
    const patched = store.patchTask(task.id, task.version, {
      work_kind: 'review', target_json: '{"type":"none"}', derived_from: 'task_0',
    });
    expect(patched).toMatchObject({ work_kind: 'review', target_json: '{"type":"none"}', derived_from: 'task_0' });
    expect(patched.version).toBe(task.version + 1);
  });
});
