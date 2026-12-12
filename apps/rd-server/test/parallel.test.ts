import { expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitOk } from '../src/git';
import { ParallelPlan } from '@starmeta-ai/contracts/rd';
import { checkLanes } from '../src/control-plane/parallel';
import { FakeRuntime, RuntimeFailure, type AttemptContext, type RuntimeResult } from '../src/runtime';
import type { TeamToolkit } from '../src/runtime-proxy';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

const split = (api: string, web: string) => ParallelPlan.parse({ reason: '独立目录', lanes: [
  { key: 'api', subject: '整理接口测试', writeScopes: ['test/api/**'], ownerEmployeeId: api },
  { key: 'web', subject: '整理页面测试', writeScopes: ['test/web/**'], ownerEmployeeId: web },
] });

it('validates scope containment, overlap, owners and the dependency DAG as a whole', () => {
  const plan = split('one','two');
  expect(() => checkLanes(plan, ['test/**'])).not.toThrow();
  for (const changes of [
    { writeScopes: ['test/api/readme.md'] }, { writeScopes: ['src/**'] }, { writeScopes: ['test/*/x'] },
    { ownerEmployeeId: 'one' }, { dependsOn: ['web'] }, { dependsOn: ['missing'] }, { key: 'api' },
  ]) {
    expect(() => checkLanes({ ...plan, lanes: [plan.lanes[0]!, { ...plan.lanes[1]!, ...changes }] }, ['test/**'])).toThrow();
  }
});

it('publishes only rostered lanes with separate frozen employees, sandboxes, board IDs and budgets', async () => {
  const runtime = new FakeRuntime();
  const opened = tempServer({ runtime });
  try {
    await opened.ready;
    acknowledgeCloud(opened);
    const employees: string[] = [];
    for (const name of ['牵头','接口','页面']) {
      const created = await opened.cp.createEmployee({ requestId: 'hire-' + name, name, skills: ['code'], responsibility: '开发', projectIds: ['prj_demo'] }, name);
      employees.push((created.body.employee as { id: string }).id);
    }
    const base = runtime.run.bind(runtime);
    let proposed: unknown;
    runtime.run = async (ctx: AttemptContext): Promise<RuntimeResult> => {
      if (ctx.snapshot.goal === '分工测试' && ctx.nodeType === 'understand') {
        proposed = await (ctx as AttemptContext & { team?: TeamToolkit }).team?.proposeParallel?.(split(employees[1]!,employees[2]!));
        return { type: 'plan', plan: { goal: ctx.snapshot.goal, context: {}, acceptance: ['各目录都有测试'], stages: [{ name: '实现', detail: '分别整理' }],
          allowedPaths: ['test/**'], forbidden: [], delivery: 'diff' } };
      }
      if (ctx.nodeType === 'understand') return { type: 'ask', questions: [{ id: 'q', prompt: '请确认示例', options: [{ id: 'yes', label: '确认' }] }] };
      return base(ctx);
    };
    const { body } = await opened.cp.createSession({ requestId: 'parallel-test', goal: '分工测试', employeeId: employees[0]!, projectId: 'prj_demo',
      workKind: 'code', memberEmployeeIds: employees.slice(1), runnerPref: 'local' }, 'parallel-test');
    expect(proposed).toMatchObject({ accepted: true, estimatedSandboxes: 3 });
    const store = opened.cp.store;
    const children = store.children(body.task.id);
    expect(children.map(c => c.employee_id).sort()).toEqual(employees.slice(1).sort());
    expect(store.v3.teamTasks(body.task.id)).toHaveLength(2);
    const workspaces = children.map(c => {
      expect(c.revision_id).toBe(store.mustEmployee(c.employee_id).active_revision_id);
      expect(JSON.parse(c.runtime_binding_json!).workspaceBackend).toBe('sandbox');
      return store.v3.sandboxesForTask(c.id).find(s => s.purpose === 'work')?.id;
    });
    expect(workspaces.every(Boolean)).toBe(true);
    expect(new Set(workspaces).size).toBe(2);
    expect(store.eventsAfter(body.task.id, 0).filter(e => e.type === 'parallel.started')).toHaveLength(1);
  } finally { await opened.release(); removeTestDir(opened.dir); }
}, 120_000);

it('recovers a paused lead and keeps the work with it after three invalid proposals', async () => {
  const runtime = new FakeRuntime();
  const opened = tempServer({runtime});
  try {
    await opened.ready;
    acknowledgeCloud(opened);
    const ids: string[] = [];
    for (const name of ['牵头','接口','页面']) {
      const employee = await opened.cp.createEmployee({requestId:name,name,responsibility:'开发',skills:['code'],projectIds:['prj_demo']},name);
      ids.push((employee.body.employee as {id:string}).id);
    }
    const base = runtime.run.bind(runtime);
    let available = false;
    runtime.run = async ctx => {
      if (ctx.nodeType !== 'understand') return base(ctx);
      if (!available) throw new RuntimeFailure('runtime_model_upstream');
      const propose = (ctx as AttemptContext & {team?:TeamToolkit}).team?.proposeParallel;
      expect(propose).toBeTypeOf('function');
      for (const remaining of [2,1,0]) expect(await propose!({lanes:[]})).toMatchObject({accepted:false,attemptsRemaining:remaining});
      expect(await propose!(split(ids[1]!,ids[2]!))).toMatchObject({accepted:false,attemptsRemaining:0});
      return {type:'plan',plan:{goal:ctx.snapshot.goal,context:{},acceptance:['交付'],stages:[{name:'实现',detail:'独立完成'}],
        allowedPaths:['test/**'],forbidden:[],delivery:'diff',
        children:[{childKey:'override',goal:'无效分路',allowedPaths:['test/**'],runnerPref:'local',dependsOn:[]}]}};
    };
    const {body} = await opened.cp.createSession({requestId:'invalid-proposals',goal:'由牵头完成',projectId:'prj_demo',employeeId:ids[0],
      memberEmployeeIds:ids.slice(1),workKind:'code',runnerPref:'local'},'invalid-proposals');
    const store = opened.cp.store;
    const paused = opened.cp.getSession(body.task.id);
    expect(paused.session.parallel).toMatchObject({state:'paused',pausedReason:'model_unavailable',lanes:[]});
    expect(opened.cp.teamTimeline(body.task.id).items).toContainEqual(expect.objectContaining({kind:'handoff',text:'牵头模型暂不可用，新的分路已暂停'}));
    expect(store.children(body.task.id)).toHaveLength(0);
    available = true;
    await opened.cp.retry(body.task.id, {expectedVersion:store.mustTask(body.task.id).version}, 'resume-proposal');
    expect(store.children(body.task.id)).toHaveLength(0);
    expect(store.v3.teamTasks(body.task.id)).toHaveLength(0);
    expect(store.eventsAfter(body.task.id,0).filter(e=>e.type==='parallel.declined')).toHaveLength(1);
    expect(store.eventsAfter(body.task.id,0).some(e=>e.type==='parallel.started')).toBe(false);
    expect(store.mustTask(body.task.id).state).toBe('review');
  } finally { await opened.release(); removeTestDir(opened.dir); }
}, 120_000);

it.each(['clean', 'conflict', 'independent-failure', 'paused-lead'] as const)('validates dependency order and handles a %s candidate integration', async outcome => {
  const runtime = new FakeRuntime();
  const opened = tempServer({ runtime, integrationHook({parentWorkspace, home, childKey}) {
    if (outcome !== 'conflict' || childKey !== 'api') return;
    const path = join(parentWorkspace, 'test', 'api.spec.ts');
    writeFileSync(path, 'parent-side fixture\n');
    gitOk(parentWorkspace, ['add','--','test/api.spec.ts'],home);
    gitOk(parentWorkspace, ['commit','-qm','conflicting fixture'],home);
  } });
  try {
    await opened.ready; acknowledgeCloud(opened);
    const ids: string[] = [];
    for (const name of ['牵头','接口','页面']) {
      const hire = await opened.cp.createEmployee({requestId:'hire-'+name,name,responsibility:'开发',skills:['code'],projectIds:['prj_demo']},'hire-'+name);
      ids.push((hire.body.employee as {id:string}).id);
    }
    const base=runtime.run.bind(runtime);
    let observedDependency=false;
    let reportedStages = 0;
    runtime.run = async ctx => {
      if (ctx.nodeType==='understand' && ctx.snapshot.goal==='合并独立改动') {
        const plan=split(ids[1]!,ids[2]!);
        plan.lanes[0]!.writeScopes=['test/api.spec.ts']; plan.lanes[1]!.writeScopes=['test/web.spec.ts']; if (outcome !== 'independent-failure') plan.lanes[1]!.dependsOn=['api'];
        const team=(ctx as AttemptContext & {team?:TeamToolkit}).team;
        expect(await team?.proposeParallel?.(plan)).toMatchObject({accepted:true});
        return {type:'plan',plan:{goal:ctx.snapshot.goal,context:{},acceptance:['两份测试文件'],stages:[{name:'分工',detail:'按依赖提交'}],allowedPaths:['test/**'],forbidden:[],delivery:'diff'}};
      }
      if (outcome === 'independent-failure' && ctx.nodeType === 'understand' && ctx.snapshot.goal === '整理接口测试')
        throw new RuntimeFailure('runtime_model_upstream');
      if (ctx.nodeType==='understand' && ctx.snapshot.goal==='整理页面测试') {
        observedDependency=Boolean(opened.cp.store.database.get("SELECT 1 FROM tasks WHERE child_key='api' AND state='done'"));
      }
      const result = await base(ctx);
      if (ctx.nodeType === 'execute' && ctx.snapshot.goal === '整理接口测试') {
        if (outcome === 'paused-lead') {
          const lead = opened.cp.store.database.get<{id:string}>('SELECT root_id AS id FROM parallel_lanes LIMIT 1')!;
          opened.cp.store.systemPatch(lead.id, {state:'failed',failure_json:JSON.stringify({code:'runtime_model_upstream'})});
        }
        const report = (ctx as AttemptContext & { team?: TeamToolkit }).team?.reportStage;
        expect(report).toBeTypeOf('function');
        const total = ctx.snapshot.plan!.stages.length;
        expect(() => report!(total + 1)).toThrow();
        for (let stage = 1; stage <= total; stage++) expect(report!(stage)).toEqual({ done: stage, total });
        expect(report!(1).done).toBe(total);
        reportedStages = total;
      }
      return result;
    };
    const { body } = await opened.cp.createSession({requestId:'merge-branches',goal:'合并独立改动',projectId:'prj_demo',workKind:'code',
      employeeId:ids[0],memberEmployeeIds:ids.slice(1),runnerPref:'local'},'merge-branches');
    await opened.cp.dispatchQueued();
    if (outcome === 'paused-lead') {
      const children=opened.cp.store.children(body.task.id);
      expect(children.find(c=>c.child_key==='api')?.state).toBe('done');
      expect(children.find(c=>c.child_key==='web')?.state).toBe('queued');
      expect(opened.cp.getSession(body.task.id).session.parallel?.pausedReason).toBe('model_unavailable');
      expect(opened.cp.store.latestEvidence(body.task.id)).toBeUndefined();
      // The lead is once again available. Only lanes still awaiting a dispatch should run.
      opened.cp.store.systemPatch(body.task.id,{state:'running',failure_json:null});
      await opened.cp.dispatchQueued();
      await expect.poll(()=>opened.cp.store.mustTask(body.task.id).state,{timeout:30000}).toBe('review');
    }
    const root=opened.cp.store.mustTask(body.task.id);
    const children=opened.cp.store.children(root.id);
    if (outcome === 'independent-failure') {
      expect(children.find(c=>c.child_key==='api')?.state).toBe('failed');
      expect(children.find(c=>c.child_key==='web')?.state).toBe('done');
      expect(opened.cp.store.eventsAfter(root.id,0).some(e=>e.type==='parallel.blocked')).toBe(true);
      expect(opened.cp.store.latestEvidence(root.id)).toBeUndefined();
      return;
    }
    expect(children.map(c=>[c.child_key,c.state,c.failure_json,c.queue_reason])).toEqual(expect.arrayContaining([
      ['api','done',null,null],['web','done',null,null],
    ]));
    expect(observedDependency).toBe(true);
    expect(reportedStages).toBeGreaterThan(0);
    expect(opened.cp.getSession(root.id).session.parallel?.lanes.find(l => l.key === 'api')?.progress).toEqual({ done: reportedStages, total: reportedStages });
    if (outcome === 'conflict') {
      expect(root.state).toBe('failed');
      expect(opened.cp.getSession(root.id).session.parallel?.state).toBe('conflict');
      const conflict = opened.cp.store.eventsAfter(root.id,0).find(e => e.type === 'parallel.conflict');
      expect(JSON.parse(conflict!.payload_json)).toEqual({paths:['test/api.spec.ts'],summary:'合并冲突：1 个文件，已退回牵头员工处理'});
      expect(opened.cp.store.inputs(root.id).find(x => x.kind === 'parallel_conflict')?.text).toContain('test/api.spec.ts');
      expect(opened.cp.teamTimeline(root.id).items.filter(x => x.text.includes('合并冲突：1 个文件'))).toHaveLength(1);
      expect(opened.cp.store.latestEvidence(root.id)).toBeUndefined();
      return;
    }
    expect(root.state,root.failure_json ?? root.queue_reason ?? '').toBe('review');
    expect(opened.cp.store.latestEvidence(root.id)).toMatchObject({passed:1,base_sha:root.base_sha});
    expect(opened.cp.store.eventsAfter(root.id,0).some(e=>e.type==='children.integrated')).toBe(true);
  } finally { await opened.release();removeTestDir(opened.dir); }
}, 180_000);
