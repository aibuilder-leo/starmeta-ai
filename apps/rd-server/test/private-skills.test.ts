import { expect, it } from 'vitest';
import { join } from 'node:path';
import { compileEmployeeConfiguration, loadEmployeeConfiguration } from '../src/agent-config';
import { KnowledgeStore } from '../src/knowledge-store';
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
    memory.createMemory({ scope: 'employee', scopeRef: employee.id, state: 'active', text: '检查空输入', sourceKind: 'review_comment', sessionId: first.id });
    const headers = { authorization: 'Bearer dev-session' };
    const url = '/api/employees/' + employee.id + '/skill-proposals';
    const post = (payload: object) => app.inject({ url, headers, method: 'POST', payload });
    const before = (await app.inject({ url, headers })).json();
    expect(before.proposals).toHaveLength(1);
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
