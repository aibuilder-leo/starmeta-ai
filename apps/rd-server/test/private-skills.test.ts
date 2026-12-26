import { expect, it } from 'vitest';
import { join } from 'node:path';
import { compileEmployeeConfiguration, loadEmployeeConfiguration } from '../src/agent-config';
import { KnowledgeStore } from '../src/knowledge-store';
import { hasPurgedPrivateSkill } from '../src/private-skill-lineage';
import { SCHEMA } from '../src/schema';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

it('keeps the latest capability limits and old evidence but strips project guidance before reassignment', async () => {
  const server = tempServer();
  try {
    await server.ready;
    const { cp } = server;
    const { store } = cp;
    const first = 'prj_demo';
    const second = (await cp.createProject({ name: '第二个项目', requestId: 'second', repoPath: store.mustProject(first).repo_path })).body.project.id;
    const { id } = (await cp.createEmployee({ name: '小叶', responsibility: '开发与评审', skills: ['code', 'review'],
      projectIds: [first], requestId: 'staff' }, 'staff', 'local')).body.employee;
    const current = () => store.mustEmployee(id);
    const task = (key: string, projectId: string) => store.insertTask({
      id: key, public_number: key, title: '核对交付', goal: '核对交付', employee_id: id, project_id: projectId,
      revision_id: current().active_revision_id, state: 'done', wait_reason: null, plan_version_id: null,
      delivery_version: 1, base_sha: null, branch: 'feat/' + key, trace_id: key, budget_json: '{}', workspace_path: null, home_path: null,
    });
    const source = task('T-1001', first);
    const memory = store.knowledge.createMemory({ scope: 'employee', scopeRef: id, state: 'active',
      text: '第一项目专用规范', sourceKind: 'review_comment', sessionId: source.id });
    await cp.privateSkills(id, () => 'local', { action: 'adopt', expectedVersion: current().version, proposalId: memory.id + ':1' });
    await cp.updateEmployeeSkills(id, { expectedVersion: current().version, skills: ['code'] }, 'narrow');
    const frozen = task('T-1002', first);
    const config = (rev: string) => loadEmployeeConfiguration(store.revision(rev)!.bundle_path!);
    const before = await config(frozen.revision_id!);
    expect(before.skills.at(-1)?.content).toContain(memory.text);
    await cp.changeEmployeeProject({ id, projectId: second, actor: 'local', expectedVersion: current().version, add: true }, 'assign', () => {});
    const clean = await config(current().active_revision_id!);
    expect(clean.employee.skills).toEqual(['code']);
    expect(clean.template.capabilityCeiling).toEqual(before.template.capabilityCeiling);
    expect(clean.skills.some(skill => skill.manifest.source === 'employee-private')).toBe(false);
    expect(clean.manifest.files.some(file => file.relativePath.includes('learned-'))).toBe(false);
    expect((await config(store.mustTask(frozen.id).revision_id!)).manifest).toEqual(before.manifest);
    expect(store.knowledge.employeeLessons(id, first)).toEqual([memory.text]);
    expect(store.knowledge.employeeLessons(id, second)).toEqual([]);
    const next = task('T-1003', second);
    store.knowledge.freeze(next.id, { projectId: second, employeeId: id, templateId: current().template_id });
    expect(store.mustTask(next.id).memory_set_json).not.toContain(memory.text);
    expect(store.knowledge.mustMemory(memory.id).state).toBe('active');
  } finally { await server.release(); removeTestDir(server.dir); }
});

it('binds private guidance to new tasks, never promotes requested capabilities and rolls back only the adopted revision', async () => {
  const server = tempServer();
  try {
    await server.ready;
    acknowledgeCloud(server);
    const { cp, app } = server;
    const employee = (await cp.createEmployee({ name: '代码员', responsibility: '编码', skills: ['code'], projectIds: ['prj_demo'], requestId: 'dev' }, 'dev')).body.employee;
    const start = async (requestId: string) => cp.store.mustTask((await cp.createSession({ requestId, employeeId: employee.id, projectId: 'prj_demo',
      workKind: 'code', goal: '修复文案 ' + requestId, runnerPref: 'auto' }, requestId)).body.task.id);
    const first = await start('first');
    const previous = cp.store.revision(first.revision_id!)!;
    const old = await loadEmployeeConfiguration(previous.bundle_path!);
    await expect(compileEmployeeConfiguration({ employeeId: employee.id, name: employee.name, baseBundlePath: previous.bundle_path!,
      revisionId: 'denied', outputRoot: join(server.dir,'bad'), approvedSkill: {
        skillId: 'learned-invalid', entrypoint: 'test', requiredCapabilities: ['trigger_pipeline'] } })).rejects.toThrow(/exceeds/);
    const memory = new KnowledgeStore(cp.store.database, () => new Date().toISOString());
    const source = memory.createMemory({ scope: 'employee', scopeRef: employee.id, state: 'active', text: '检查空输入', sourceKind: 'review_comment', sessionId: first.id });
    const headers = { authorization: 'Bearer dev-session' };
    const url = '/api/employees/' + employee.id + '/skill-proposals';
    const post = (payload: object) => app.inject({ url, headers, method: 'POST', payload });
    const before = (await app.inject({ url, headers })).json();
    expect(before.proposals).toHaveLength(1);
    expect(before.proposals[0].sourceMemory).toEqual({ memoryId: source.id, projectId: 'prj_demo', revision: 1 });
    const action = { action: 'adopt', expectedVersion: before.version, proposalId: before.proposals[0].id };
    const adopted = await post(action);
    expect(adopted.statusCode, adopted.body).toBe(200);
    expect(adopted.json()).toMatchObject({ revision: before.revision + 1, canRollback: true, proposals: [] });
    expect((await post(action)).statusCode).toBe(409);
    const second = await start('second');
    const fresh = await loadEmployeeConfiguration(cp.store.revision(second.revision_id!)!.bundle_path!);
    expect(fresh.skills.at(-1)?.content).toContain('检查空输入');
    expect(fresh.template.capabilityCeiling).toEqual(old.template.capabilityCeiling);
    expect(cp.store.mustTask(first.id).revision_id).toBe(first.revision_id);
    expect(first.revision_id).not.toBe(second.revision_id);
    const reverted = await post({ action: 'rollback', expectedVersion: adopted.json().version });
    expect(reverted.json()).toMatchObject({ revision: before.revision, canRollback: false });
    expect(cp.store.mustEmployee(employee.id).active_revision_id).toBe(first.revision_id);
    expect(cp.store.mustTask(second.id).revision_id).toBe(second.revision_id);
  } finally { await server.release(); removeTestDir(server.dir); }
});

it('retires corrected and forgotten guidance from actual employee bundles without changing frozen work or unrelated skills', async () => {
  const server = tempServer();
  try {
    await server.ready;
    acknowledgeCloud(server);
    // Stop at the first model input. This test exercises production compilation, freezing and dispatch.
    server.runtime.run = async () => ({ type: 'ask', questions: [{ id: 'q', prompt: '确认样例', options: [{ id: 'ok', label: '确认' }] }] });
    const { cp } = server;
    const { store } = cp;
    const projectId = 'prj_demo';
    const { id } = (await cp.createEmployee({ name: '陈工', responsibility: '开发', skills: ['code', 'review'],
      projectIds: [projectId], requestId: 'staff' }, 'staff')).body.employee;
    const current = () => store.mustEmployee(id);
    const start = async (requestId: string) => store.mustTask((await cp.createSession({ requestId, employeeId: id, projectId,
      workKind: 'code', goal: '核对交付 ' + requestId, runnerPref: 'auto' }, requestId)).body.task.id);
    const bundle = (task: { revision_id: string | null }) => loadEmployeeConfiguration(store.revision(task.revision_id!)!.bundle_path!);
    const pinned = (key: string) => store.insertTask({
      id: key, public_number: key, title: '历史工作项', goal: '核对交付', employee_id: id, project_id: projectId,
      revision_id: current().active_revision_id, state: 'done', wait_reason: null, plan_version_id: null,
      delivery_version: 1, base_sha: null, branch: 'feat/' + key, trace_id: key, budget_json: '{}', workspace_path: null, home_path: null,
    });
    const source = pinned('T-9001');
    const create = (text: string) => store.knowledge.createMemory({ scope: 'employee', scopeRef: id, state: 'active',
      text, sourceKind: 'review_comment', sessionId: source.id });
    const removed = create('旧版规范只检查主路径');
    const retained = create('每次核对发布审批记录');
    const owner = () => 'local';
    const adopt = (memoryId: string, revision = 1) => cp.privateSkills(id, owner,
      { action: 'adopt', expectedVersion: current().version, proposalId: memoryId + ':' + revision });
    await adopt(removed.id);
    await adopt(retained.id);
    await cp.updateEmployeeSkills(id, { expectedVersion: current().version, skills: ['code'] }, 'restrict');
    const frozen = pinned('T-9002');
    const old = await bundle(frozen);
    expect(JSON.stringify(old.skills)).toContain(removed.text);
    const corrected = '新版规范检查空值与错误处理';
    await cp.correctMemory(removed.id, { expectedVersion: removed.version, text: corrected }, 'correct');
    expect(await cp.privateSkills(id, owner)).toMatchObject({ inactiveCount: 1,
      proposals: [{ sourceMemory: { memoryId: removed.id, projectId, revision: 2 } }] });
    expect(JSON.stringify(await cp.getEmployee(id))).not.toContain(removed.text);
    const firstClean = await start('corrected');
    const clean = await bundle(firstClean);
    expect(firstClean.revision_id).not.toBe(frozen.revision_id);
    expect(JSON.parse(firstClean.runtime_binding_json!).bundleHash).toBe(clean.manifest.bundleHash);
    expect(clean.template.capabilityCeiling).toEqual(old.template.capabilityCeiling);
    expect(clean.employee.skills).toEqual(['code']);
    expect(JSON.stringify(clean.skills)).not.toContain(removed.text);
    expect(JSON.stringify(clean.skills)).not.toContain(corrected);
    expect(JSON.stringify(clean.skills)).toContain(retained.text);
    expect((await bundle(frozen)).manifest).toEqual(old.manifest);
    // Narrowing the employee's capabilities was a manual revision. Cleanup cannot reopen an older approval.
    expect(await cp.privateSkills(id, owner)).toMatchObject({ canRollback: false });
    await expect(cp.privateSkills(id, owner, { action: 'rollback', expectedVersion: current().version }))
      .rejects.toMatchObject({ code: 'conflict' });
    await adopt(removed.id, 2);
    await cp.changeMemory(retained.id, { expectedVersion: retained.version }, 'forget', 'forget');
    await cp.privateSkills(id, owner, { action: 'rollback', expectedVersion: current().version });
    const rolledBack = await bundle({ revision_id: current().active_revision_id });
    expect(rolledBack.skills.filter(skill => skill.manifest.source === 'employee-private')).toEqual([]);
    expect(rolledBack.manifest.files.some(file => file.relativePath.includes('learned-'))).toBe(false);
    expect(await cp.privateSkills(id, owner)).toMatchObject({ canRollback: false, inactiveCount: 0 });
    const pending = create('清除期间禁止再加载');
    const forgotten = create('遗忘后禁止再加载');
    await adopt(pending.id);
    await adopt(forgotten.id);
    const skillOnly = pinned('T-9003');
    expect(JSON.parse(skillOnly.memory_set_json)).toEqual([]);
    expect(store.knowledge.tasksUsing(pending.id).map(row => row.id)).toContain(skillOnly.id);
    expect(hasPurgedPrivateSkill(store.database, skillOnly.revision_id)).toBe(false);
    store.knowledge.changeMemory(pending, 'purge', true);
    await cp.changeMemory(forgotten.id, { expectedVersion: forgotten.version }, 'forget', 'forget-latest');
    expect(await cp.privateSkills(id, owner)).toMatchObject({ inactiveCount: 2 });
    expect(hasPurgedPrivateSkill(store.database, skillOnly.revision_id)).toBe(true);
    const next = await start('purge');
    const afterPurge = await bundle(next);
    expect(next.memory_set_json).not.toContain(forgotten.text);
    expect(JSON.stringify(afterPurge.skills)).not.toContain(forgotten.text);
    expect(JSON.stringify(afterPurge.skills)).not.toContain(pending.text);
    expect(afterPurge.template.capabilityCeiling).toEqual(old.template.capabilityCeiling);
    store.knowledge.finalizePurge(store.knowledge.mustMemory(pending.id));
    expect(hasPurgedPrivateSkill(store.database, skillOnly.revision_id)).toBe(true);
    expect(hasPurgedPrivateSkill(store.database, current().active_revision_id)).toBe(false);
    store.database.run('UPDATE employee_project_permissions SET can_read=0 WHERE employee_id=?', id);
    expect(() => cp.privateSkills(id, owner)).toThrow();
    await expect(start('forbidden')).rejects.toMatchObject({ code: 'unauthorized_action' });
  } finally { await server.release(); removeTestDir(server.dir); }
}, 180_000);

it('rolls back surviving approvals on cleaned revisions without restoring retired skills or crossing manual edits', async () => {
  const server = tempServer();
  try {
    await server.ready;
    acknowledgeCloud(server);
    server.runtime.run = async () => ({ type: 'ask', questions: [{ id: 'q', prompt: '确认样例', options: [{ id: 'ok', label: '确认' }] }] });
    const { cp } = server;
    const { store } = cp;
    const projectId = 'prj_demo';
    const { id } = (await cp.createEmployee({ name: '周工', responsibility: '核验交付', skills: ['code', 'review'],
      projectIds: [projectId], requestId: 'employee' }, 'employee')).body.employee;
    const current = () => store.mustEmployee(id);
    await cp.updateEmployeeSkills(id, { expectedVersion: current().version, skills: ['code'] }, 'narrow');
    const start = async (requestId: string) => store.mustTask((await cp.createSession({ requestId, employeeId: id, projectId,
      workKind: 'code', goal: '核验交付 ' + requestId, runnerPref: 'auto' }, requestId)).body.task.id);
    const source = await start('source');
    const create = (text: string) => store.knowledge.createMemory({ scope: 'employee', scopeRef: id, state: 'active',
      text, sourceKind: 'review_comment', sessionId: source.id });
    const review = () => cp.privateSkills(id, () => 'local');
    const checkLegacyReview = async (canRollback: boolean) => {
      const db = store.database;
      db.exec('SAVEPOINT legacy_review; ALTER TABLE employee_skill_derivations RENAME TO held_derivations; PRAGMA query_only=ON');
      try {
        expect(await review()).toMatchObject({ canRollback });
        db.exec('PRAGMA query_only=OFF');
        db.exec(SCHEMA);
        expect(await review()).toMatchObject({ canRollback });
      } finally {
        db.exec('PRAGMA query_only=OFF; ROLLBACK TO legacy_review; RELEASE legacy_review');
      }
    };
    const adopt = async (memoryId: string, revision = 1) => {
      await cp.privateSkills(id, () => 'local', { action: 'adopt', expectedVersion: current().version, proposalId: memoryId + ':' + revision });
      return current().active_revision_id!;
    };
    const rollback = (expectedVersion = current().version) => cp.privateSkills(id, () => 'local', { action: 'rollback', expectedVersion });
    const bundle = (revision = current().active_revision_id!) => loadEmployeeConfiguration(store.revision(revision)!.bundle_path!);
    const installed = async () => (await bundle()).skills.filter(item => item.manifest.source === 'employee-private')
      .map(item => item.manifest.sourceRevision);
    const a = create('仅验证主路径');
    const b = create('核对发布记录');
    const first = await adopt(a.id);
    const second = await adopt(b.id);
    const both = await bundle();
    expect(await installed()).toEqual([first, second]);
    await checkLegacyReview(true); // Direct adoptions still support rollback without the new table.
    const before = current().version;
    await cp.correctMemory(a.id, { expectedVersion: a.version, text: '改为验证异常路径' }, 'correct');
    const cleaned = await start('filtered-ab');
    const retained = await bundle(cleaned.revision_id!);
    expect(await installed()).toEqual([second]);
    await checkLegacyReview(false); // Never infer a link for an unmarked historical revision, even after upgrade.
    expect(await review()).toMatchObject({ canRollback: true, inactiveCount: 0 });
    await expect(rollback(before)).rejects.toMatchObject({ code: 'version_conflict' });
    store.database.run('UPDATE employee_project_permissions SET can_read=0 WHERE employee_id=?', id);
    await expect(rollback()).rejects.toMatchObject({ code: 'not_found' });
    store.database.run('UPDATE employee_project_permissions SET can_read=1 WHERE employee_id=?', id);
    expect(await rollback()).toMatchObject({ canRollback: false });
    expect(await installed()).toEqual([]);
    const rolled = await bundle();
    expect(rolled.employee).toEqual(retained.employee);
    expect(rolled.employee.skills).toEqual(['code']);
    expect(rolled.template.capabilityCeiling).toEqual(retained.template.capabilityCeiling);
    expect((await bundle(second)).manifest).toEqual(both.manifest);
    expect((await bundle(store.mustTask(cleaned.id).revision_id!)).manifest).toEqual(retained.manifest);
    expect(store.database.get("SELECT action FROM employee_skill_decisions WHERE adopted_id=?", second)).toEqual({ action: 'rollback' });
    expect(store.database.get("SELECT action FROM employee_skill_decisions WHERE adopted_id=?", first)).toEqual({ action: 'adopt' });

    // Another cleanup with two valid skills must retain the approval chain through successive rollbacks.
    await adopt(a.id, 2);
    const c = await adopt(create('核对归档字段').id);
    const d = await adopt(create('确认重试边界').id);
    await cp.changeMemory(a.id, { expectedVersion: store.knowledge.mustMemory(a.id).version }, 'forget', 'forget-a');
    await start('filtered-cd');
    expect(await installed()).toEqual([c, d]);
    expect(await rollback()).toMatchObject({ canRollback: true });
    expect(await installed()).toEqual([c]);
    expect(await rollback()).toMatchObject({ canRollback: false });
    expect(await installed()).toEqual([]);
    await expect(rollback()).rejects.toMatchObject({ code: 'conflict' });
  } finally { await server.release(); removeTestDir(server.dir); }
}, 180_000);
