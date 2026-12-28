import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type CreateSessionBody, type DelegatedGoal, type GoalBrief, type GoalCommand } from '@starmeta-ai/contracts/rd';
import { openDatabase, type Db } from '../src/db';
import { openChatDatabase } from '../src/chat/service';
import { bindCardTeam, type CardSource } from '../src/chat/task-start';
import type { ControlPlane } from '../src/control-plane';
import { GlobalDiscovery } from '../src/discovery/agent';
import { GoalService } from '../src/goals/service';
import { workEvidence } from '../src/goals/evidence';
import { relevantLessons } from '../src/goals/lessons';
import { personalEvidence } from '../src/personal/evidence';
import { Store } from '../src/store';
import { ProjectIntake } from '../src/intake/service';
import * as galaxy from '../src/intake/galaxy';

// Synthetic ledger fixtures exercise evidence joins. No network, external issue or real delivery.
const actor={kind:'local'} as const;
const viewer={actor,active:()=>true};
const stamp=(ms=0)=>new Date(Date.now()+ms).toISOString();
const base='a'.repeat(40),sha='b'.repeat(40);
const sample:GoalBrief={projectId:'p',employeeId:'e',objective:'修复订单重复导入',criterion:'再次导入新增 0 行',
  report:'daily',mode:'delivery',dueAt:null};
let db:Db,chat:Db,store:Store,cp:ControlPlane,goals:GoalService,agent:ProjectIntake,discovery:GlobalDiscovery;
let clock=0;
const history:string[]=[];
const plan={title:'修复重复导入',approach:'先核实再生成差异',steps:[
  {kind:'analysis',title:'追踪数据流',instruction:'核实来源',check:'列出行号'},
  {kind:'code',title:'修复问题',instruction:'按报告修复',check:'回归测试通过'},
]};
const draft=(brief:GoalBrief)=>goals.command(actor,{action:'draft',requestId:randomUUID(),brief});
function decide(g:DelegatedGoal,action:'confirm'|'pause'|'resume'|'check'|'accept'|'learn'|'forget'|'stop') {
  return goals.command(actor,{action,id:g.id,expectedVersion:g.version});
}
function goal(id:string) {return goals.center(actor).goals.find(g=>g.id===id)!;}
async function cycle(g:DelegatedGoal,delta=35000) {
  clock+=delta;
  goals.tick(clock);goals.tick(clock);
  await goals.idle();
  return goal(g.id);
}

function addTask(id:string,kind:string,title:string,source?:CardSource) {
  const idx=db.get<{n:number}>('SELECT count(*) n FROM tasks')!.n+1;
  db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,revision_id,work_kind,task_kind,
    state,branch,trace_id,budget_json,created_at,updated_at,base_sha,analysis_mode)
    VALUES(?,?,?,?,'e','p','r',?,?,'running',?,?,'{}',?,?,?,?)`,
  id,'T-'+idx,title,title,kind,kind==='analysis'?'review':'coding',id,id,stamp(),stamp(),base,kind==='analysis'?'code_only':null);
  db.run("INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,started_at) VALUES (?,?,?,1,'start','running',?)",
    id,id,'flow-'+id,stamp());
  if (source) bindCardTeam(store,store.mustTask(id),source);
}

function deliver(id:string,accept=true,simulated=false) {
  const task=store.mustTask(id);
  const report=task.work_kind==='analysis';
  const planId='plan-'+id;
  const commit=report?base:sha;
  db.run(`INSERT INTO plan_versions(id,task_id,version,goal,context_json,stages_json,acceptance_json,allowed_paths_json,
    forbidden_json,delivery,plan_hash,status) VALUES(?,?,1,'目标','{}','[]','[]','[]','[]',?,'digest','confirmed')`,
  planId,id,report?'analysis_report':'diff');
  db.run('UPDATE tasks SET state=?,plan_version_id=?,delivery_version=1 WHERE id=?',accept?'done':'review',planId,id);
  const tests=report?[]:[{commandId:'test-1',exitCode:0,status:'pass',failed:0,unknown:0,notRun:0,...(simulated?{simulated:true}:{})}];
  const ev=store.insertEvidence({taskId:id,deliveryVersion:1,planVersionId:planId,baseSha:base,commitSha:commit,tests,
    checks:report?[]:[{text:'订单回归通过',result:'pass',basis:'test-1'}],rangeCheck:'pass',replayCmd:'test',passed:true});
  store.putArtifact({taskId:id,deliveryVersion:1,evidenceId:ev.id,kind:report?'report':'coding_delivery',path:'fixture',
    sha256:report?'c'.repeat(64):commit,baseSha:base,data:report?{conclusion:'导入标识会丢失',confidence:'low',recommendation:'复核标识',
      claims:[{status:'unconfirmed',text:'需要复现',evidence:[]}],notRuledOut:[]}:{}});
  if (!report) store.event({taskId:id,runId:id,type:'verify.finished',payload:{sha:commit,passed:true,evidenceId:ev.id}});
  if (accept) db.run(`INSERT INTO reviews(id,task_id,delivery_version,evidence_id,decision,scope_change,decided_by,decided_at)
    VALUES(?,?,1,?,'accept','none','owner',?)`,randomUUID(),id,ev.id,stamp());
  return ev;
}

let items:galaxy.Detail[]=[];
function issue(i:number,priority='P1'):galaxy.Detail {
  return {issue:String(i),requirement:'91',title:'订单 '+i,priority,status:'new',assigned:true,
    createdAt:stamp(-90000),updatedAt:stamp(-80000),seenAt:stamp(),description:'导入后重复'};
}
function openGoals() {
  return new GoalService({cp,intake:new Map([['p',agent]]),discovery},{
    simulated:false,run:async(_purpose,_system,text)=>{history.push(text);return JSON.stringify(plan);},
  });
}
beforeEach(()=>{
  db=openDatabase(':memory:');chat=openChatDatabase(':memory:');store=new Store(db);clock=Date.now();history.length=0;
  db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json,settings_json)
    VALUES('p','订单','local://test','main','/fixture','[]','[]','{"cloudAllowed":true}')`);
  db.run(`INSERT INTO employees(id,name,template_id,active_revision_id,state,caps_json,skills_json,created_at,updated_at)
    VALUES('e','小林','fullstack-engineer','r','ready','[]','["code","observe"]','now','now')`);
  store.bindEmployeeProject('e','p');
  cp={store,createSession:async(body:CreateSessionBody,_key:string,source:CardSource)=>{
    history.push(body.goal);
    const id=randomUUID();
    db.tx(()=>addTask(id,source.stage==='analysis'?'analysis':'code',source.title,source));
    return {body:{task:{id}}};
  }} as unknown as ControlPlane;
  const profile:galaxy.IntakeProfile={projectId:'p',owner:actor,repairPaths:['src/**'],galaxy:{
    origin:'https://issues.example.test',project:'7',requirement:'91',assignee:'staff',snapshotFile:'offline',maxAgeMinutes:15}};
  agent=new ProjectIntake(profile,{cp,home:'',repairRuntime:true});
  let seq=0;
  items=[1,2,3,4,5].map(i=>issue(i)).concat(issue(6,'P2'));
  vi.spyOn(galaxy,'readGalaxy').mockImplementation(()=>({capturedAt:stamp(++seq),expires:Date.now()+3600000,
    issues:items.map(d=>({...d,seenAt:stamp(seq)}))}));
  const refs=['S1','S2'];
  discovery=new GlobalDiscovery(chat,cp,{simulated:false,run:async(_,system)=>{
    if (system.includes('无需等待')) return JSON.stringify({topics:[],assignments:[{role:'product',question:'什么值得优先治理'}],selections:[]});
    if (system.includes('你负责产品')) return JSON.stringify({candidates:[{title:'重复导入',hypothesis:'同一缺陷重复出现',evidence:refs}]});
    if (system.includes('独立反方')) return JSON.stringify({checks:[{candidate:'C1',keep:true,reason:'仍需复核'}]});
    if (system.includes('独立决定')) return JSON.stringify({summary:'先验证',ideas:[{candidate:'C1',kind:'opportunity',priority:'high',
      horizon:'now',title:'重复导入',observation:'多处发生',impact:'重复行',proposal:'核实根因',experiment:'重复导入',measure:'零新增',evidence:refs}]});
    return '{"candidates":[]}';
  }},'',undefined,async()=>({signals:[],gaps:[]}));
  goals=openGoals();
});
afterEach(async()=>{await goals.close();await agent.close();await discovery.close();db.raw.close();chat.raw.close();vi.restoreAllMocks();});

const galaxyBrief:GoalBrief={...sample,mode:'galaxy',galaxy:{requirement:'91',priorities:['P0','P1'],grantVersion:1}};
async function grant() {
  return agent.command(viewer,{action:'configure',includeExisting:true,expectedVersion:0,rule:{
    mode:'auto',employeeId:'e',dailyLimit:20,expiresAt:stamp(3600000),repairPaths:['src/**'],goalOnly:true}});
}
const sync=()=>agent.command(viewer,{action:'sync'});

it('keeps accepted fixes when only new pickup is off, blocking again if a new issue appears',async()=>{
  await grant();
  const g=await decide(await draft(galaxyBrief),'confirm');
  for (const w of (await sync()).items) if (w.taskId) deliver(w.taskId,false);
  const accepted=await decide(await decide(await cycle(g),'accept'),'learn');
  const paused=await agent.command(viewer,{action:'set_auto',expectedVersion:1,expectedSwitch:null,enabled:false});
  expect(await cycle(g)).toMatchObject({state:'achieved',review:accepted.review});
  const resumed=await agent.command(viewer,{action:'set_auto',expectedVersion:1,expectedSwitch:paused.autoSwitch!.revision,enabled:true});
  expect((await draft(galaxyBrief)).plan.lessons).toEqual([accepted.review!.lesson]);
  await agent.command(viewer,{action:'set_auto',expectedVersion:1,expectedSwitch:resumed.autoSwitch!.revision,enabled:false});
  items.push(issue(77,'P0'));
  await sync();
  expect(await cycle(g)).toMatchObject({state:'blocked',review:null,message:expect.stringContaining('接单已暂停')});
  expect(db.all('SELECT * FROM intake_claims')).toHaveLength(5);
});

it('continues to check achieved evidence after the deadline without admitting a new round',async()=>{
  vi.useFakeTimers({toFake:['Date']});
  try {
    await grant();
    const g=await decide(await draft({...galaxyBrief,dueAt:stamp(90000)}),'confirm');
    for (const w of (await sync()).items) if (w.taskId) deliver(w.taskId,false);
    await decide(await cycle(g),'accept');
    items[0]={...items[0]!,status:'resolved',updatedAt:stamp(-500)};
    await sync();
    vi.setSystemTime(clock+70000);
    const past=await cycle(g,70000);
    expect(past.state).toBe('achieved');
    expect(past.nextAt).toBeTruthy();
    items[0]={...items[0]!,status:'reopened',updatedAt:stamp(-100)};
    await sync();
    const withdrawn=await cycle(g);
    expect(withdrawn).toMatchObject({state:'expired',review:null,nextAt:null});
    expect(withdrawn.work.filter(w=>w.state==='verified')).toHaveLength(4);
    expect(db.all('SELECT * FROM intake_claims')).toHaveLength(5);
  } finally {vi.useRealTimers();}
});

it.each(['same','stale','reopened'] as const)('waits out stale Galaxy data past the deadline, then checks %s evidence',async(next)=>{
  vi.useFakeTimers({toFake:['Date']});
  try {
    items=[issue(1)];
    await grant();
    const brief={...galaxyBrief,dueAt:stamp(90000),metric:{label:'客诉',unit:'次',baseline:5,target:2,direction:'lte' as const}};
    const g=await decide(await draft(brief),'confirm');
    const proof=deliver((await sync()).items[0]!.taskId!,false);
    const pending=await cycle(g);
    const measured=await goals.command(actor,{action:'measure',id:g.id,expectedVersion:pending.version,value:2,source:'周报'});
    const saved=await decide(await decide(measured,'accept'),'learn');
    vi.setSystemTime(clock+70000);
    db.run('UPDATE intake_bindings SET valid_until=? WHERE id=?',stamp(-10),agent.id);
    const held=await cycle(g,70000);
    expect(held).toMatchObject({state:'rechecking',work:[{state:'refreshing',evidenceId:proof.id}],
      review:saved.review,measurement:saved.measurement});
    expect(held.nextAt).toBeTruthy();
    expect((await draft(galaxyBrief)).plan.lessons).toEqual([]);
    await expect(decide(held,'accept')).rejects.toMatchObject({code:'version_conflict'});
    expect((await cycle(g)).state).toBe('rechecking');
    if (next==='stale') db.run('UPDATE evidence SET stale=1 WHERE id=?',proof.id);
    else {
      if (next==='reopened') {
        items[0]={...items[0]!,status:'resolved',updatedAt:stamp(-500)};
        await sync();
        items[0]={...items[0]!,status:'reopened',updatedAt:stamp(-100)};
      }
      await sync();
    }
    const checked=await cycle(g);
    if (next==='same') {
      expect(checked).toMatchObject({state:'achieved',review:saved.review,measurement:saved.measurement});
      expect((await draft(galaxyBrief)).plan.lessons).toEqual([saved.review!.lesson]);
    } else expect(checked).toMatchObject({state:'expired',review:null,measurement:null,nextAt:null});
    expect(db.all('SELECT * FROM intake_claims')).toHaveLength(1);
  } finally {vi.useRealTimers();}
});

it('keeps 5/5 under watch, withdraws the result when one issue reopens and automatically takes exactly one new round',async()=>{
  const view=await grant();
  expect(view.items.every(item=>!item.taskId)).toBe(true);
  const g=await draft(galaxyBrief);
  expect(g.work).toHaveLength(5);
  await sync();
  expect(db.all('SELECT * FROM intake_claims')).toHaveLength(0);
  await decide(g,'confirm');
  const claimed=await sync();
  expect(claimed.items.filter(i=>!!i.taskId)).toHaveLength(5);
  expect(claimed.items.find(i=>i.priority==='P2')?.taskId).toBeNull();
  for (const w of claimed.items) if (w.taskId) deliver(w.taskId,false);
  const ready=await cycle(g);
  expect(ready.work.map(w=>w.state)).toEqual(Array(5).fill('verified'));
  expect(ready.state).toBe('ready');
  const done=await decide(ready,'accept');
  expect(done.review?.evidence).toHaveLength(5);
  const learned=await decide(done,'learn');
  expect(learned.review?.learnedAt).toBeTruthy();
  expect((await draft(galaxyBrief)).plan.lessons).toEqual([learned.review!.lesson]);
  const unchanged=ready.work[0]!;
  db.run("UPDATE tasks SET state='done' WHERE id=?",unchanged.taskId!);
  db.run(`INSERT INTO reviews(id,task_id,delivery_version,evidence_id,decision,scope_change,decided_by,decided_at)
    VALUES(?,?,1,?,'accept','none','owner',?)`,randomUUID(),unchanged.taskId!,unchanged.evidenceId!,stamp());
  expect((await cycle(g)).review?.learnedAt).toBe(learned.review!.learnedAt);
  const original=items[0]!;
  items[0]={...original,status:'resolved',updatedAt:stamp(-300)};
  await sync();
  expect((await cycle(g)).state).toBe('achieved');
  await goals.close();
  goals=openGoals();
  items[0]={...original,status:'reopened',updatedAt:stamp(-100)};
  await sync();await sync();
  const newRound=await cycle(g);
  expect(newRound.state).toBe('active');
  expect(newRound.work.filter(w=>w.state==='verified')).toHaveLength(4);
  expect(newRound.review).toBeNull();
  expect(goals.history(actor,g.id,learned.version).goal).toEqual(learned);
  expect(goals.history(actor,g.id,learned.version).goal.work.find(w=>w.issue==='1')?.round).toBe(1);
  expect(newRound.events.some(e=>e.message.includes('重开')&&e.message.includes('撤回'))).toBe(true);
  expect(newRound.unread).toBe(true);
  expect((await draft(galaxyBrief)).plan.lessons).toHaveLength(0);
  expect(db.all('SELECT task_id FROM intake_claims')).toHaveLength(6);
  const next=newRound.work.find(w=>w.issue==='1')!;
  expect(next.round).toBe(2);
  expect(next.taskId).not.toBe(ready.work.find(w=>w.issue==='1')!.taskId);
  deliver(next.taskId!,false);
  expect((await cycle(g)).state).toBe('ready');
  expect(db.all('SELECT * FROM goal_history WHERE goal=?',g.id).length).toBeGreaterThan(5);
});

it('honors pause, new P0, stale evidence, latest delivery, kill switch and revocation',async()=>{
  await grant();
  const g=await draft(galaxyBrief);
  const paused=await decide(await decide(g,'confirm'),'pause');
  await sync();
  expect(db.all('SELECT * FROM intake_claims')).toHaveLength(0);
  items.push(issue(8,'P0'));
  await decide(paused,'resume');
  const view=await sync();
  const first=await cycle(g);
  expect(first.work[0]).toMatchObject({issue:'8',priority:'P0'});
  for (const item of view.items) if(item.taskId) deliver(item.taskId,false,item.issue==='8');
  const simulated=await cycle(g);
  expect(simulated.state).toBe('blocked');
  expect(simulated.work[0]?.state).toBe('simulated');
  db.run("UPDATE tasks SET delivery_version=2 WHERE id=?",simulated.work[1]!.taskId!);
  expect((await cycle(g)).work[1]?.state).not.toBe('verified');
  items=items.filter(i=>i.issue!=='2');
  await sync();
  expect((await cycle(g)).work.find(w=>w.issue==='2')?.state).toBe('unknown');
  const beforeKill=goal(g.id);
  db.run("INSERT OR REPLACE INTO settings(key,value_json) VALUES('kill_switch','true')");
  await expect(decide(beforeKill,'check')).rejects.toMatchObject({code:'not_ready'});
  db.run("DELETE FROM settings WHERE key='kill_switch'");
  await agent.command(viewer,{action:'pause',expectedVersion:1});
  expect(goals.center(actor).goals).toEqual([]);
  await expect(decide(g,'check')).rejects.toMatchObject({code:'forbidden'});
});

it('goes from independent discovery and human adoption through ordered execution, measured outcomes, review and reuse',async()=>{
  addTask('old1','code','重复导入问题');
  addTask('old2','analysis','排查重复导入');
  discovery.command(actor,{action:'start',cadence:'once',focus:'导入',expectedVersion:0});
  await vi.waitFor(()=>expect(discovery.view(actor).phase).toBe('completed'),{interval:10,timeout:2000});
  const view=discovery.view(actor);
  const report=view.reports[0]!,idea=report.ideas[0]!;
  expect(idea.kind).toBe('opportunity');
  const origin={kind:'discovery' as const,reportId:report.id,ideaId:idea.id};
  const brief:GoalBrief={...sample,origin,metric:{label:'每周客诉数',baseline:4,target:2,direction:'lte',unit:'次'}};
  await expect(draft(brief)).rejects.toMatchObject({code:'forbidden'});
  const vote=(verdict:'adopt'|'reject')=>discovery.command(actor,{...origin,action:'decide',expectedVersion:discovery.view(actor).version,verdict});
  vote('adopt');
  const g=await draft(brief);
  expect(g.plan.steps).toHaveLength(2);
  expect(goals.discoveryLinks(actor,[report.id])).toEqual([{...origin,kind:'goal',projectId:'p',goalId:g.id,state:'draft'}]);
  expect(goals.discoveryLinks(actor,[])).toEqual([]);
  vote('reject');
  await expect(decide(g,'confirm')).rejects.toMatchObject({code:'forbidden'});
  vote('adopt');
  expect(db.all('SELECT * FROM goal_tasks')).toHaveLength(0);
  await decide(g,'confirm');
  const duplicate=await draft(brief);
  expect(goals.discoveryLinks(actor,[report.id])).toContainEqual({...origin,kind:'goal',projectId:'p',goalId:g.id,state:'active'});
  await expect(decide(duplicate,'confirm')).rejects.toMatchObject({code:'version_conflict'});
  let current=await cycle(g);
  expect(current.work[0]?.taskId,current.message).toBeTruthy();
  expect(current.work[1]?.taskId).toBeUndefined();
  expect(history.at(-1)).not.toContain(sample.criterion);
  deliver(current.work[0]!.taskId!);
  current=await cycle(g);
  expect(current.work[1]?.taskId,current.message).toBeTruthy();
  expect(history.at(-1)).toContain('导入标识会丢失');
  expect(history.at(-1)).toContain(sample.criterion);
  const evidence=deliver(current.work[1]!.taskId!);
  current=await cycle(g);
  expect(current.state).toBe('blocked');
  expect(current.message).toContain('业务观测值');
  const measure=(value:number):GoalCommand=>({action:'measure',id:g.id,expectedVersion:goal(g.id).version,value,source:'客服周报'});
  expect((await goals.command(actor,measure(3))).state).toBe('blocked');
  const met=await goals.command(actor,measure(2));
  expect(met.state).toBe('ready');
  const verified=await decide(met,'accept');
  expect(verified.review?.summary).toContain('从 4 到 2');
  expect((await draft(brief)).plan.lessons).toHaveLength(0);
  const learned=await goals.command(actor,{action:'learn',id:g.id,expectedVersion:verified.version,lesson:'重复导入时检查跨批次的原始标识。'});
  expect(learned.review?.lesson).toContain('跨批次');
  expect((await draft(brief)).plan.lessons[0]).toBe(learned.review?.lesson);
  expect(JSON.parse(history.at(-1)!).lessons).toEqual([learned.review!.lesson]);
  discovery.command(actor,{action:'start',cadence:'once',focus:'后续迭代',expectedVersion:discovery.view(actor).version});
  await vi.waitFor(()=>expect(discovery.view(actor).phase).toBe('completed'),{interval:10,timeout:2000});
  const follow=discovery.currentReport(actor)!;
  expect(discovery.view(actor).actionableReportId).toBe(follow.id);
  expect(follow.id).not.toBe(report.id);
  const signal=follow.signals.find(s=>s.kind==='retrospective')!;
  expect(signal.detail).toContain('业务指标由负责人登记为达标');
  for (const field of [sample.objective,sample.criterion,'每周客诉数','客服周报',learned.review!.lesson])
    expect(JSON.stringify(signal)).not.toContain(field);
  const forgot=await decide(learned,'forget');
  expect(discovery.view(actor).reports.map(r=>r.id)).not.toContain(follow.id);
  expect(discovery.view(actor).reports[0]?.id).toBe(report.id);
  expect(discovery.view(actor).actionableReportId).toBeNull();
  expect(discovery.currentReport(actor)).toBeUndefined();
  await expect(draft(brief)).rejects.toMatchObject({code:'forbidden'});
  expect((await draft(sample)).plan.lessons).toEqual([]);
  await decide(forgot,'learn');
  db.run('UPDATE evidence SET stale=1 WHERE id=?',evidence.id);
  expect((await draft(sample)).plan.lessons).toHaveLength(0);
  expect((await cycle(g)).review).toBeNull();
  expect(goal(g.id).measurement).toBeNull();
  expect((await draft(sample)).plan.lessons).toHaveLength(0);
});

it('only passes an approved check to the final task and distinguishes a mapped test from a green suite',async()=>{
  // Schedule a report between learning the lesson and withdrawing it, independent of the wall clock.
  const reportTime=new Date(clock+8*3600000+180000).toISOString().slice(11,16);
  let original=await cycle(await decide(await draft({...sample,reportTime}),'confirm'));
  deliver(original.work[0]!.taskId!);
  original=await cycle(original);
  deliver(original.work[1]!.taskId!);
  const accepted=await decide(await cycle(original),'accept');
  const lesson='重复导入时检查跨批次的原始标识。';
  const learned=await goals.command(actor,{action:'learn',id:accepted.id,expectedVersion:accepted.version,lesson});
  const other={...learned,brief:{...sample,objective:'修正看板主题颜色',criterion:'暗色文字清晰'},
    review:{...learned.review!,lesson:'核对主题对比度。'}};
  expect(relevantLessons(sample,[other,other,other,learned,{...learned,simulated:true},
    {...learned,brief:{...sample,employeeId:'another'}}])).toEqual([learned]);
  const criterion='交付修复差异和覆盖原问题的回归测试，本版验证通过并经人工验收。';
  const saved={...learned,brief:{...sample,criterion}};
  expect(relevantLessons({...other.brief,criterion},[saved])).toEqual([]);
  expect(relevantLessons({...sample,objective:'防止同一批订单再次导入',criterion},[saved])).toEqual([saved]);
  expect((await draft(other.brief)).plan.lessons).toEqual([]);
  const g=await draft(sample);
  expect(g.plan.recheck).toMatchObject({source:learned.id,previous:sample.criterion,delivery:1});
  expect(g.plan.recheck?.check).toBeUndefined();
  const revise=(g:DelegatedGoal,recheck:string|null)=>goals.command(actor,
    {action:'revise',id:g.id,expectedVersion:g.version,steps:g.plan.steps,recheck});
  const text='订单回归通过';
  const updated=await revise(g,text);
  let current=await cycle(await decide(updated,'confirm'));
  expect(history.at(-1)).not.toContain(text);
  deliver(current.work[0]!.taskId!);
  current=await cycle(g);
  expect(history.at(-1)).toContain(text);
  expect(history.at(-1)).not.toContain(lesson);
  const id=current.work[1]!.taskId!;
  deliver(id);
  db.run('UPDATE tasks SET project_snapshot_json=? WHERE id=?',
    JSON.stringify({commands_json:JSON.stringify([{id:'test-1',kind:'test',required:true}])}),id);
  const inspect=()=>workEvidence(db,current,current.work[1]!,id,false);
  expect(inspect().state).toBe('verified');
  expect(inspect().recheckCommands).toBeUndefined();
  const mapping={text,required:true,commandIds:['test-1']};
  db.run('UPDATE plan_versions SET acceptance_checks_json=?,acceptance_json=? WHERE id=?',
    JSON.stringify([mapping,mapping]),JSON.stringify([text]),'plan-'+id);
  expect(inspect().recheckCommands).toBeUndefined();
  db.run('UPDATE plan_versions SET acceptance_checks_json=? WHERE id=?',JSON.stringify([mapping]),'plan-'+id);
  current=await cycle(g);
  expect(current.work[1]?.recheckCommands).toEqual(['test-1']);
  const later=await revise(await draft(sample),text);
  const latest=goal(learned.id);
  expect(latest.events.some(e=>e.kind==='report')).toBe(true);
  await expect(decide(learned,'forget')).rejects.toMatchObject({code:'version_conflict'});
  await decide(latest,'forget');
  await expect(decide(later,'confirm')).rejects.toMatchObject({code:'version_conflict'});
  const without=await revise(later,null);
  expect((await decide(without,'confirm')).plan.recheck?.check).toBeUndefined();
});

it('preserves all three report identities and valid JSON even when their summaries require escaping',async()=>{
  const g=await draft(sample);
  const investigate={kind:'analysis',title:'追踪数据流',instruction:'核实来源',check:'列出行号'} as const;
  const steps=[investigate,investigate,investigate,g.plan.steps[1]!];
  await decide(await goals.command(actor,{action:'revise',id:g.id,expectedVersion:g.version,steps}),'confirm');
  const ids:string[]=[];
  for(let pos=0;pos<3;pos++) {
    const step=(await cycle(g)).work[pos]!;
    const ev=deliver(step.taskId!);
    const text='source '+pos+' '+('long "summary" with escapes ').repeat(26);
    db.run("UPDATE artifacts SET data_json=json_set(data_json,'$.conclusion',?) WHERE evidence_id=?",text,ev.id);
    ids.push(step.number!);
  }
  expect((await cycle(g)).work[3]?.taskId).toBeTruthy();
  const task=history.at(-1)!;
  expect(task.length).toBeLessThanOrEqual(4000);
  const serialized=task.split('\n').at(-1)!;
  expect(serialized.length).toBeLessThanOrEqual(1450);
  const summaries=JSON.parse(serialized);
  expect(summaries).toHaveLength(3);
  ids.forEach((task,i)=>expect(summaries[i]).toMatchObject({task,delivery:1,base,truncated:true,note:expect.stringContaining('source '+i)}));
});

it('uses frozen required tests and acceptance mappings while counting only passing commands',async()=>{
  const g=await draft(sample);
  addTask('work','code','含可选检查的修复');
  const proof=deliver('work');
  const check=()=>workEvidence(db,g,g.work[1]!,'work',false);
  const snapshot=(optional=true)=>db.run('UPDATE tasks SET project_snapshot_json=? WHERE id=?',
    JSON.stringify({commands_json:JSON.stringify([{id:'test-1',kind:'test',required:true},
      {id:'compat',kind:'test',required:!optional}])}),'work');
  const mapping=(required:boolean)=>db.run('UPDATE plan_versions SET acceptance_checks_json=? WHERE id=?',
    JSON.stringify([{text:'兼容检查',required,commandIds:['compat']}]),'plan-work');
  const pass={commandId:'test-1',exitCode:0,status:'pass',failed:0,unknown:0,notRun:0};
  const fail={...pass,commandId:'compat',failed:1,exitCode:1,status:'fail'};
  const results=(...records:object[])=>db.run('UPDATE evidence SET tests_json=? WHERE id=?',JSON.stringify(records),proof.id);
  results(pass,fail);
  expect(check().state).toBe('unknown');
  snapshot();mapping(false);
  expect(check()).toMatchObject({state:'verified',tests:1});
  mapping(true);
  expect(check().state).toBe('unknown');
  results(pass);
  expect(check().state).toBe('unknown');
  mapping(false);snapshot(false);results(pass,fail);
  expect(check().state).toBe('unknown');
  snapshot();results(fail);
  expect(check().state).toBe('unknown');
  results(pass,{...fail,simulated:true});
  expect(check().state).toBe('simulated');
});

it('allows a failed optional mapping only on the accepted candidate alongside exact manual confirmation',async()=>{
  const g=await draft(sample);
  addTask('work','code','含可选检查的修复');
  const proof=deliver('work',false);
  const check=()=>workEvidence(db,g,g.work[1]!,'work',false);
  const optional={text:'兼容检查',required:false,commandIds:['compat']};
  const manual={text:'对照人工样本',result:'unverified',basis:'人工核对'};
  const failure={text:optional.text,result:'fail',basis:'固定提交上的命令证据：compat'};
  const fixed={text:'固定提交源码保持不变',result:'pass',basis:'平台核对'};
  const pass={commandId:'test-1',exitCode:0,status:'pass',failed:0,unknown:0,notRun:0};
  db.run('UPDATE tasks SET project_snapshot_json=? WHERE id=?',JSON.stringify({commands_json:JSON.stringify([
    {id:'test-1',kind:'test',required:true},{id:'compat',kind:'test',required:false}])}),'work');
  db.run('UPDATE plan_versions SET acceptance_checks_json=?,acceptance_json=? WHERE id=?',
    JSON.stringify([optional]),JSON.stringify([optional.text,manual.text]),'plan-work');
  db.run('UPDATE evidence SET checks_json=?,tests_json=? WHERE id=?',JSON.stringify([failure,manual,fixed]),
    JSON.stringify([pass,{...pass,commandId:'compat',failed:1,exitCode:1,status:'fail'}]),proof.id);
  expect(check().state).toBe('review');
  db.run("UPDATE tasks SET state='done' WHERE id='work'");
  const reviewId=randomUUID();
  db.run(`INSERT INTO reviews(id,task_id,delivery_version,evidence_id,decision,scope_change,decided_by,decided_at)
    VALUES(?,'work',1,?,'accept','none','owner',?)`,reviewId,proof.id,stamp());
  expect(check().state).not.toBe('verified');
  store.event({taskId:'work',runId:'work',type:'delivery.manual_checked',payload:{reviewId,deliveryVersion:1,
    confirmation:{evidenceId:proof.id,checkIndexes:[1]}}});
  expect(check()).toMatchObject({state:'verified',accepted:true,tests:1,reason:expect.stringContaining('可选')});
  expect(personalEvidence(db,'p','work')!.status).toBe('unknown');
  for (const mappings of [[{...optional,required:true}],[optional,optional],[{...optional,commandIds:['test-1']}]]) {
    db.run('UPDATE plan_versions SET acceptance_checks_json=? WHERE id=?',JSON.stringify(mappings),'plan-work');
    expect(check().state).not.toBe('verified');
  }
  db.run('UPDATE plan_versions SET acceptance_checks_json=? WHERE id=?',JSON.stringify([optional]),'plan-work');
  db.run('UPDATE evidence SET checks_json=? WHERE id=?',JSON.stringify([failure,manual,{...fixed,result:'fail'}]),proof.id);
  expect(check().state).not.toBe('verified');
  db.run('UPDATE evidence SET checks_json=? WHERE id=?',JSON.stringify([failure,manual,fixed]),proof.id);
  db.run('UPDATE plan_versions SET acceptance_json=? WHERE id=?',JSON.stringify([manual.text,optional.text]),'plan-work');
  expect(check().state).not.toBe('verified');
  db.run('UPDATE plan_versions SET acceptance_json=? WHERE id=?',JSON.stringify([optional.text,manual.text]),'plan-work');
  expect(check().state).toBe('verified');
  db.run("UPDATE reviews SET decision='reject' WHERE id=?",reviewId);
  expect(check().state).not.toBe('verified');
});

it('holds an accepted Galaxy result during work release and resumes it only on the same verified evidence',async()=>{
  items=[issue(1)];
  await grant();
  const brief={...galaxyBrief,metric:{label:'客诉',unit:'次',baseline:5,target:2,direction:'lte' as const}};
  const g=await decide(await draft(brief),'confirm');
  const task=(await sync()).items[0]!.taskId!;
  const proof=deliver(task,false);
  db.run(`UPDATE tasks SET runtime_binding_json='{"workspaceBackend":"sandbox"}' WHERE id=?`,task);
  for (const purpose of ['work','verify']) db.run(`INSERT INTO sandboxes
    (id,task_id,employee_id,purpose,provider,state,created_at,base_sha,released_at,remote_ref)
    VALUES(?,?,'e',?,'agentkit-e2b',?,?,?,?,?)`,purpose,task,purpose,
  purpose==='work'?'ready':'released',stamp(-100),base,purpose==='work'?null:stamp(),purpose);
  store.event({taskId:task,runId:task,type:'sandbox.verified',payload:{sandboxId:'verify',passed:true}});
  store.event({taskId:task,runId:task,type:'verify.finished',payload:{sha,passed:true,evidenceId:proof.id}});
  const pending=await cycle(g);
  const measured=await goals.command(actor,{action:'measure',id:g.id,expectedVersion:pending.version,value:2,source:'周报'});
  const saved=await decide(await decide(measured,'accept'),'learn');
  db.run("UPDATE tasks SET state='done' WHERE id=?",task);
  db.run(`INSERT INTO reviews(id,task_id,delivery_version,evidence_id,decision,scope_change,decided_by,decided_at)
    VALUES(?,?,1,?,'accept','none','owner',?)`,randomUUID(),task,proof.id,stamp());
  db.run("UPDATE sandboxes SET state='releasing' WHERE id='work'");
  expect((await draft(galaxyBrief)).plan.lessons).toHaveLength(0);
  const held=await cycle(g);
  expect(held).toMatchObject({state:'rechecking',measurement:saved.measurement,review:saved.review});
  await expect(decide(held,'accept')).rejects.toMatchObject({code:'version_conflict'});
  expect((await cycle(g)).state).toBe('rechecking');
  db.run("UPDATE sandboxes SET state='released',released_at=? WHERE id='work'",stamp());
  expect(await cycle(g)).toMatchObject({state:'achieved',measurement:saved.measurement,review:saved.review});
  expect((await draft(galaxyBrief)).plan.lessons).toEqual([saved.review!.lesson]);
  db.run("UPDATE sandboxes SET state='releasing',released_at=NULL WHERE id='work'");
  expect((await cycle(g)).state).toBe('rechecking');
  db.run("UPDATE sandboxes SET state='release_unconfirmed',released_at=NULL WHERE id='verify'");
  expect(await cycle(g)).toMatchObject({state:'blocked',measurement:null,review:null});
});

it('distinguishes a retained work sandbox during review from an unreleased verifier',async()=>{
  const g=await draft(sample), item=g.work[1]!;
  addTask('work','code','待审修复');
  const proof=deliver('work',false);
  for (const purpose of ['work','verify']) db.run(`INSERT INTO sandboxes
    (id,task_id,employee_id,purpose,provider,state,created_at,base_sha,released_at,remote_ref)
    VALUES(?,'work','e',?,'agentkit-e2b',?,?,?,?,?)`,purpose,purpose,
  purpose==='work'?'ready':'released',stamp(-100),base,purpose==='work'?null:stamp(),purpose);
  store.event({taskId:'work',runId:'work',type:'sandbox.verified',payload:{sandboxId:'verify',passed:true}});
  store.event({taskId:'work',runId:'work',type:'verify.finished',payload:{sha,passed:true,evidenceId:proof.id}});
  const inspect=()=>workEvidence(db,g,item,'work',true);
  const fix=()=>workEvidence(db,{...g,brief:galaxyBrief},{...item,issue:'321',round:1},'work',true);
  expect(inspect()).toMatchObject({state:'review',accepted:false,evidenceId:proof.id});
  expect(fix()).toMatchObject({state:'verified',accepted:false});
  db.run("UPDATE sandboxes SET state='ready',released_at=NULL WHERE id='verify'");
  expect(fix().state).toBe('unknown');
  db.run("UPDATE sandboxes SET state='released',released_at=? WHERE id='verify'",stamp());
  db.run("UPDATE sandboxes SET state='release_unconfirmed' WHERE id='work'");
  expect(fix().state).toBe('unknown');
  db.run("UPDATE sandboxes SET state='ready' WHERE id='work'");
  db.run("UPDATE tasks SET state='done' WHERE id='work'");
  db.run(`INSERT INTO reviews(id,task_id,delivery_version,evidence_id,decision,scope_change,decided_by,decided_at)
    VALUES(?,'work',1,?,'accept','none','owner',?)`,randomUUID(),proof.id,stamp());
  expect(inspect().state).toBe('unknown');
  db.run("UPDATE sandboxes SET state='released',released_at=? WHERE id='work'",stamp());
  expect(inspect()).toMatchObject({state:'verified',accepted:true});
});

it('needs a released, independent verifier for enterprise evidence; a passing command alone cannot satisfy it',async()=>{
  const g=await draft(sample);
  addTask('work','code','待核验');
  const proof=deliver('work');
  const inspect=()=>workEvidence(db,g,g.work[1]!,'work',true);
  expect(inspect().state).toBe('unknown');
  for (const purpose of ['work','verify']) db.run(`INSERT INTO sandboxes
    (id,task_id,employee_id,purpose,provider,state,created_at,base_sha,released_at,remote_ref)
    VALUES(?,'work','e',?,'agentkit-e2b','released',?,?,?,?)`,purpose,purpose,stamp(-100),base,stamp(),purpose);
  store.event({taskId:'work',runId:'work',type:'sandbox.verified',payload:{sandboxId:'verify',passed:true}});
  expect(inspect().state).toBe('unknown');
  store.event({taskId:'work',runId:'work',type:'verify.finished',payload:{sha,passed:true,evidenceId:proof.id}});
  expect(inspect().state).toBe('verified');
  db.run("UPDATE runs SET started_at=? WHERE id='work'",stamp(30000));
  expect(inspect().state).toBe('unknown');
  db.run("UPDATE runs SET started_at=? WHERE id='work'",stamp(-30000));
  db.run("UPDATE sandboxes SET remote_ref='work' WHERE id='verify'");
  expect(inspect().state).toBe('unknown');
  db.run("UPDATE sandboxes SET remote_ref='verify' WHERE id='verify'");
  db.run("UPDATE sandboxes SET released_at=NULL WHERE id='verify'");
  expect(inspect().state).toBe('unknown');
});

it('checks the mandate at task insertion when an owner pauses during asynchronous preparation',async()=>{
  const g=await draft(sample);
  await decide(g,'confirm');
  const start=cp.createSession;
  let resume!:()=>void,started!:()=>void;
  const gate=new Promise<void>(resolve=>{resume=resolve;});
  const preparing=new Promise<void>(resolve=>{started=resolve;});
  cp.createSession=async(...args)=>{
    started();
    await gate;
    return start(...args);
  };
  goals.tick(clock+=30000);
  await preparing;
  const paused=await decide(goal(g.id),'pause');
  resume();
  await goals.idle();
  expect(goal(g.id).state).toBe('paused');
  expect(db.all('SELECT * FROM tasks')).toEqual([]);
  expect(db.all('SELECT * FROM goal_tasks')).toEqual([]);
  await decide(paused,'resume');
  await cycle(g);
  expect(db.all('SELECT task FROM goal_tasks')).toHaveLength(1);
});

it('does not repeat an identical deadline warning when a task advances normally',async()=>{
  const g=await draft({...sample,dueAt:stamp(4*3600000),report:'changes'});
  const confirmed=await decide(g,'confirm');
  expect(confirmed.state).toBe('risk');
  await goals.command(actor,{action:'read',id:g.id,expectedVersion:confirmed.version});
  const first=await cycle(g);
  expect(first.work[0]?.taskId).toBeTruthy();
  expect(first.unread).toBe(false);
  expect(first.events.filter(e=>e.kind==='risk')).toHaveLength(1);
  deliver(first.work[0]!.taskId!,false);
  const reviewed=await cycle(g);
  expect(reviewed.state).toBe('blocked');
  expect(reviewed.events.filter(e=>e.kind==='risk')).toHaveLength(2);
  expect(reviewed.unread).toBe(true);
});

it('keeps an explicit report and expiry when the outstanding work has not changed',async()=>{
  const reportTime=new Date(clock+8*3600000+120000).toISOString().slice(11,16);
  const g=await draft({...sample,dueAt:stamp(4*3600000),report:'daily',reportTime});
  await decide(g,'confirm');
  const reported=await cycle(g,180000);
  expect(reported.events.filter(e=>e.kind==='risk')).toHaveLength(1);
  expect(reported.events.filter(e=>e.kind==='report')).toHaveLength(1);
  const expired=await cycle(g,4*3600000);
  expect(expired.state).toBe('expired');
  expect(expired.events.filter(e=>e.kind==='risk')).toHaveLength(2);
});

it('reports once after downtime, stops scheduling at the deadline and waits for explicit resumption',async()=>{
  const g=await draft({...sample,dueAt:stamp(4*86400000)});
  await decide(g,'confirm');
  const first=await cycle(g);
  expect(first.work[0]?.taskId).toBeTruthy();
  const reported=await cycle(g,2*86400000);
  expect(reported.events.filter(e=>e.kind==='report')).toHaveLength(1);
  expect((await cycle(g)).events.filter(e=>e.kind==='report')).toHaveLength(1);
  deliver(first.work[0]!.taskId!);
  const expired=await cycle(g,3*86400000);
  expect(expired).toMatchObject({state:'expired',nextAt:null});
  expect(db.all('SELECT * FROM goal_tasks')).toHaveLength(1);
  const extended=await goals.command(actor,{action:'extend',id:g.id,expectedVersion:expired.version,dueAt:stamp(7*86400000)});
  expect(extended.state).toBe('paused');
  await cycle(g);
  expect(db.all('SELECT * FROM goal_tasks')).toHaveLength(1);
  await decide(extended,'resume');
  expect((await cycle(g)).work[1]?.taskId).toBeTruthy();
});

it('fails closed on old goal-only grants when scheduling is disabled and removes the extension on shutdown of the grant',async()=>{
  await grant();
  const g=await draft(galaxyBrief);
  await decide(g,'confirm');
  await goals.close();
  await sync();
  expect(db.all('SELECT * FROM intake_claims')).toEqual([]);
  await agent.command(viewer,{action:'pause',expectedVersion:1});
  expect(JSON.parse(agent.binding().rule_json!)).not.toHaveProperty('goalOnly');
});

it('pauses after three failed dispatches and never counts an empty list or a synthetic report as a win',async()=>{
  const job=await draft(sample);
  await decide(job,'confirm');
  const start=vi.spyOn(cp,'createSession').mockRejectedValue(Error('simulated unavailable'));
  for (let i=0;i<3;i++) await cycle(job,90000);
  expect(goal(job.id)).toMatchObject({state:'paused',nextAt:null});
  await cycle(job,90000);
  expect(start).toHaveBeenCalledTimes(3);
  items=[];
  await grant();
  const g=await draft(galaxyBrief);
  await decide(g,'confirm');
  expect((await cycle(g)).state).toBe('active');
  await expect(decide(goal(g.id),'accept')).rejects.toMatchObject({code:'version_conflict'});
});
