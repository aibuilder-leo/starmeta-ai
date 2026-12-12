import { expect, it } from 'vitest';
import { join } from 'node:path';
import { compileEmployeeConfiguration, loadEmployeeConfiguration } from '../src/agent-config';
import { KnowledgeStore } from '../src/knowledge-store';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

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
