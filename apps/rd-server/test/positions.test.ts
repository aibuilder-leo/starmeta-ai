import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { employeeRoleCatalog, readEmployeeTemplate, templateRoot } from '../src/agent-config';
import { assertPositionPaths, checkPositionCandidate, taskPosition } from '../src/control-plane/positions';
import { gitOk } from '../src/git';
import { assertRepositoryWriteScope, type PathGuardContext } from '../src/runtime-files';
import { verifyCandidate } from '../src/verify';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

it('checks test paths at planning, direct writes, import, and independent verification', async () => {
  const root = mkdtempSync(join(tmpdir(),'rd-position-'));
  try {
    const { template } = await readEmployeeTemplate(templateRoot('test-engineer'));
    const writablePaths = template.writablePaths!;
    const path = 'src/math.ts';
    expect(() => assertPositionPaths({writablePaths}, ['src/**'])).toThrow();
    expect(() => assertPositionPaths({writablePaths}, ['test/unit/**'])).not.toThrow();
    const ctx: PathGuardContext = { cwd:root, epoch:1, nodeType:'execute', fence() {}, snapshot: {
      goal:'补单测', planHash:null, planConfirmed:true, publicNumber:'T-1', allowedPaths:['src/**','test/**'],
      answers:[], taskKind:'coding', delivery:'diff', positionWritablePaths:writablePaths,
    } };
    expect(() => assertRepositoryWriteScope(ctx,path)).toThrow('岗位');
    expect(() => assertRepositoryWriteScope(ctx,'test/math.ts')).not.toThrow();
    const git = (...args: string[]) => gitOk(root,args,root);
    git('init','--quiet'); mkdirSync(join(root,'src')); mkdirSync(join(root,'test'));
    writeFileSync(join(root,path),'export const zero = 0;\n'); git('add','--',path); git('commit','-qm','base');
    const baseSha = git('rev-parse','HEAD');
    writeFileSync(join(root,'test','math.ts'),'// regression fixture\n'); git('add','--','test'); git('commit','-qm','test');
    expect(() => checkPositionCandidate(writablePaths,root,root,baseSha)).not.toThrow();
    writeFileSync(join(root,path),'export const zero = 1;\n'); git('add','--',path); git('commit','-qm','business file');
    expect(() => checkPositionCandidate(writablePaths,root,root,baseSha)).toThrow('岗位');
    const evidence = await verifyCandidate({ repoPath:root, worktree:root, home:root, baseSha, allowedPaths:['src/**','test/**'],
      positionWritablePaths:writablePaths, acceptance:[], testCommands:[] });
    expect(evidence).toMatchObject({rangeCheck:'fail',passed:false});
  } finally { removeTestDir(root); }
}, 120_000);

it('hires the catalog revision and freezes the test-only policy and diff delivery on the task', async () => {
  const opened = tempServer();
  try {
    await opened.ready; acknowledgeCloud(opened);
    const catalog = await employeeRoleCatalog();
    expect(catalog.find(t => t.id === 'review-engineer')).toMatchObject({ revision:'1.1.0', position:'review', skills:['review'] });
    const request = { requestId:'test-hire',name:'小测',responsibility:'补测试',skills:['code' as const],templateId:'test-engineer',projectIds:['prj_demo'] };
    await expect(opened.cp.createEmployee({...request, requestId:'bad-skill', skills:['review']}, 'bad-skill')).rejects.toThrow();
    const hire = await opened.cp.createEmployee(request, 'test-hire');
    const employee = hire.body.employee as { id:string };
    const start = await opened.cp.createSession({requestId:'test-role-work',projectId:'prj_demo',goal:'补单测',workKind:'code',runnerPref:'local',employeeId:employee.id}, 'test-role-work');
    const task = opened.cp.store.mustTask(start.body.task.id);
    expect(taskPosition(opened.cp.store,task)).toMatchObject({position:'test',writablePaths:expect.arrayContaining(['test/**'])});
    expect(task.plan_version_id, JSON.stringify({state:task.state,reason:task.queue_reason,failure:task.failure_json})).toBeTruthy();
    expect(opened.cp.store.getPlan(task.plan_version_id!)?.delivery).toBe('diff');
    expect(opened.cp.store.database.get('SELECT op_id FROM external_ops WHERE task_id=?',task.id)).toBeUndefined();
  } finally { await opened.release(); removeTestDir(opened.dir); }
}, 120_000);
