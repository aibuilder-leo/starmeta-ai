import { expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitOk } from '../src/git';
import { memorySetHash, ParallelPlan } from '@starmeta-ai/contracts/rd';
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
    const store = opened.cp.store;
    const lead = store.mustEmployee(employees[0]!);
    const source = store.insertTask({ id: 'source', public_number: 'T-9901', title: '准备经验', goal: '准备经验',
      employee_id: lead.id, project_id: 'prj_demo', revision_id: lead.active_revision_id, state: 'done', wait_reason: null,
      plan_version_id: null, delivery_version: 1, base_sha: null, branch: 'feat/source', trace_id: 'source', budget_json: '{}',
      workspace_path: null, home_path: null });
    const secret = store.knowledge.createMemory({ scope: 'employee', scopeRef: lead.id, state: 'active',
      text: '只供牵头人使用的规范', sourceKind: 'review_comment', sessionId: source.id });
    const shared = store.knowledge.createMemory({ scope: 'project', scopeRef: 'prj_demo', state: 'active',
      text: '项目统一回归规范', sourceKind: 'manual' });
    const base = runtime.run.bind(runtime);
    let proposed: unknown;
    const childInputs: AttemptContext['snapshot']['memories'][] = [];
    runtime.run = async (ctx: AttemptContext): Promise<RuntimeResult> => {
      if (ctx.snapshot.goal === '分工测试' && ctx.nodeType === 'understand') {
        proposed = await (ctx as AttemptContext & { team?: TeamToolkit }).team?.proposeParallel?.(split(employees[1]!,employees[2]!));
        return { type: 'plan', plan: { goal: ctx.snapshot.goal, context: {}, acceptance: ['各目录都有测试'], stages: [{ name: '实现', detail: '分别整理' }],
          allowedPaths: ['test/**'], forbidden: [], delivery: 'diff' } };
      }
      if (ctx.nodeType === 'understand') {
        childInputs.push(ctx.snapshot.memories);
        return { type: 'ask', questions: [{ id: 'q', prompt: '请确认示例', options: [{ id: 'yes', label: '确认' }] }] };
      }
      return base(ctx);
    };
    const { body } = await opened.cp.createSession({ requestId: 'parallel-test', goal: '分工测试', employeeId: employees[0]!, projectId: 'prj_demo',
      workKind: 'code', memberEmployeeIds: employees.slice(1), runnerPref: 'local' }, 'parallel-test');
    expect(proposed).toMatchObject({ accepted: true, estimatedSandboxes: 3 });
    const children = store.children(body.task.id);
    expect(store.mustTask(body.task.id).memory_set_json).toContain(secret.text);
    expect(childInputs).toHaveLength(2);
    for (const input of childInputs) expect(input).toEqual([{ id: shared.id, revision: 1, text: shared.text }]);
    expect(store.knowledge.uses(secret.id)).toHaveLength(1);
    expect(children.map(c => c.employee_id).sort()).toEqual(employees.slice(1).sort());
    expect(store.v3.teamTasks(body.task.id)).toHaveLength(2);
    const workspaces = children.map(c => {
      expect(JSON.parse(c.memory_set_json)).toEqual([{ id: shared.id, revision: 1, scope: 'project', text: shared.text }]);
      expect(c.memory_set_hash).toBe(memorySetHash([shared]));
      expect(c.revision_id).toBe(store.mustEmployee(c.employee_id).active_revision_id);
      expect(JSON.parse(c.runtime_binding_json!).workspaceBackend).toBe('sandbox');
      return store.v3.sandboxesForTask(c.id).find(s => s.purpose === 'work')?.id;
    });
    expect(workspaces.every(Boolean)).toBe(true);
    expect(new Set(workspaces).size).toBe(2);
    expect(store.eventsAfter(body.task.id, 0).filter(e => e.type === 'parallel.started')).toHaveLength(1);
    const delegated = children[0]!;
    // Older installations may already contain a lead's entire snapshot in a child row.
    store.systemPatch(delegated.id, { memory_set_json: store.mustTask(body.task.id).memory_set_json });
    expect(opened.cp.getSession(delegated.id).session.memories).toEqual([{ id: shared.id, revision: 1, scope: 'project', text: shared.text }]);
    store.database.run("UPDATE team_members SET state='left' WHERE root_task_id=? AND employee_id=?", body.task.id, delegated.employee_id);
    expect(opened.cp.getSession(delegated.id).session.memories).toEqual([]);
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
    const dependent = children.find(c => c.child_key === 'web')!;
    const first = children.find(c => c.child_key === 'api')!;
    expect(dependent.base_sha).toBe(opened.cp.store.latestEvidence(first.id)?.commit_sha);
    expect(opened.cp.store.latestEvidence(dependent.id)?.base_sha).toBe(dependent.base_sha);
    expect(opened.cp.store.inputs(dependent.id).some(item=>item.kind==='parallel_context' &&
      JSON.parse(item.text).goal==='合并独立改动')).toBe(true);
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

it.each(['waiting','integrated'] as const)('limits a three-lane test owner to frozen paths and verified inputs (%s)', async stage => {
  const runtime = new FakeRuntime();
  const opened = tempServer({ runtime });
  try {
    await opened.ready;
    acknowledgeCloud(opened);
    const ids: string[] = [];
    for (const name of ['主程','接口','前端','测试']) {
      const created = await opened.cp.createEmployee({ requestId: name, name, skills: ['code'], responsibility: name, projectIds: ['prj_demo'],
        ...(name === '测试' ? { templateId: 'test-engineer' } : {}) }, name);
      ids.push(created.body.employee.id);
    }
    const plan = (testScope: string) => ({ reason:'分开开发，复跑全部回归', lanes:[
      { key:'api', subject:'渠道筛选', writeScopes:['src/filter.ts'], ownerEmployeeId:ids[1] },
      { key:'web', subject:'选择渠道', writeScopes:['web/channel.ts'], ownerEmployeeId:ids[2] },
      { key:'tests', subject:'补空订单回归', writeScopes:[testScope], ownerEmployeeId:ids[3], dependsOn:['api','web'] },
    ] });
    const attempts: unknown[] = [];
    const run = runtime.run.bind(runtime);
    runtime.run = async ctx => {
      if (ctx.nodeType !== 'understand') return run(ctx);
      if (ctx.snapshot.goal !== '渠道改造' && stage==='integrated') return run(ctx);
      if (ctx.snapshot.goal !== '渠道改造') return { type:'ask', questions:[{id:'q',prompt:'请确认',options:[{id:'ok',label:'继续'}]}] };
      const propose = (ctx as AttemptContext & {team?: TeamToolkit}).team!.proposeParallel!;
      attempts.push(await propose(plan('src/change-product.ts')));
      attempts.push(await propose(plan('test/filter.spec.ts')));
      return {type:'plan',plan:{goal:ctx.snapshot.goal,context:{},acceptance:['筛选与回归'],stages:[{name:'渠道',detail:'实现并验证'}],
        allowedPaths:['src/**','web/**','test/**'],forbidden:[],delivery:'diff'}};
    };
    const {body} = await opened.cp.createSession({ requestId:'three-lanes', goal:'渠道改造', projectId:'prj_demo', employeeId:ids[0],
      memberEmployeeIds:ids.slice(1), workKind:'code', runnerPref:'local' }, 'three-lanes');
    expect(attempts).toMatchObject([{accepted:false, reason:'岗位只允许写入测试路径'}, {accepted:true, estimatedSandboxes:4}]);
    const store = opened.cp.store;
    await opened.cp.dispatchQueued();
    const children = store.children(body.task.id);
    expect(children).toHaveLength(3);
    const board = store.v3.teamTasks(body.task.id);
    expect(board).toHaveLength(3);
    expect(board.find(t => t.owner_employee_id === ids[3])).toMatchObject({kind:'test',state:stage==='waiting'?'todo':'done'});
    const tester = children.find(t => t.employee_id === ids[3])!;
    expect(tester.revision_id).toBe(store.mustEmployee(ids[3]!).active_revision_id);
    expect(JSON.parse(tester.child_scope_json!)).toEqual(['test/filter.spec.ts']);
    expect(JSON.parse(tester.runtime_binding_json!).workspaceBackend).toBe('sandbox');
    expect(store.database.get('SELECT task_id FROM task_positions WHERE task_id=?', tester.id)).toBeTruthy();
    if (stage==='waiting') {
      expect(store.v3.sandboxesForTask(tester.id)).toHaveLength(0);
      return;
    }
    expect(store.mustTask(body.task.id).state).toBe('review');
    expect(store.latestEvidence(tester.id)).toMatchObject({passed:1,base_sha:tester.base_sha});
    const receipts = store.artifacts(tester.id).filter(item=>item.kind==='parallel_inputs');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.sha256).toBe(tester.base_sha);
    const sources = children.filter(c=>c.id!==tester.id);
    for (const child of sources) {
      const evidence = store.latestEvidence(child.id)!;
      expect(JSON.parse(receipts[0]!.data_json)).toContainEqual({id:child.id,evidenceId:evidence.id,sha:evidence.commit_sha});
      expect(gitOk(tester.workspace_path!,['merge-base',evidence.commit_sha,tester.base_sha!],tester.home_path!)).toBe(evidence.commit_sha);
    }
    const paths = gitOk(tester.workspace_path!,['diff','--name-only',tester.base_sha!,store.latestEvidence(tester.id)!.commit_sha],tester.home_path!);
    expect(paths).toBe('test/filter.spec.ts');
    const work = children.map(c=>store.v3.sandboxesForTask(c.id).find(box=>box.purpose==='work')?.id);
    expect(work.every(Boolean)).toBe(true);
    expect(new Set(work).size).toBe(3);
  } finally { await opened.release(); removeTestDir(opened.dir); }
}, 120_000);
