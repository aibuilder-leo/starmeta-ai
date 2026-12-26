import { randomUUID } from 'node:crypto';
import { DelegatedGoal, GoalCenter, type GoalBrief } from '@starmeta-ai/contracts/rd';
import { afterEach, expect, it, vi } from 'vitest';
import { openServer } from '../src/boot';
import { acknowledgeCloud, tempServer, removeTestDir } from './helpers';
import { openGate, openPair } from './p1-pair';

const headers = {authorization:'Bearer dev-session'};
const url = '/api/goals';
const sample = {objective:'修复重复导入',criterion:'同一文件第二次导入新增 0 行',
  mode:'delivery',report:'daily',dueAt:null,projectId:'prj_demo'} as const;
const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for (const fn of cleanup.splice(0)) await fn();vi.unstubAllEnvs();});

async function fixture(cloudAllowed=true) {
  let server = tempServer({backgroundTasks:false});
  const {dir}=server;
  cleanup.push(async()=>{await server.release();removeTestDir(dir);});
  await server.ready;
  if (cloudAllowed) acknowledgeCloud(server);
  const {body:{employee}} = await server.cp.createEmployee({name:'小林',requestId:'goal-employee',
    templateId:'fullstack-engineer',skills:['code','observe'],responsibility:'研发',projectIds:['prj_demo']},'employee');
  const post = (payload:object) => server.app.inject({method:'POST',url,headers,payload});
  const read = async()=>GoalCenter.parse((await server.app.inject({url,headers})).json());
  const send = async(payload:object)=>{
    const result=await post(payload);
    expect(result.statusCode,result.body).toBe(200);
    return DelegatedGoal.parse(result.json());
  };
  const restart = async()=>{
    await server.release();
    server={...openServer(dir,{backgroundTasks:false}),dir};
    await server.ready;
  };
  return {get server(){return server;},post,send,read,restart,brief:{...sample,employeeId:employee.id} satisfies GoalBrief};
}
const update = (g:DelegatedGoal,action:string) => ({action,id:g.id,expectedVersion:g.version});

it('requires cloud checkout approval for local projects before creating even a read-only plan',async()=>{
  const f=await fixture(false);
  expect((await f.read()).projects).toHaveLength(0);
  const cmd={action:'draft',requestId:randomUUID(),brief:{...f.brief,mode:'analysis'}};
  const rejected=await f.post(cmd);
  expect(rejected.statusCode).toBe(400);
  expect(rejected.json()).toMatchObject({error:{code:'forbidden'}});
  expect((await f.read()).goals).toHaveLength(0);
  acknowledgeCloud(f.server);
  expect((await f.send(cmd)).state).toBe('draft');
});

it('persists a confirmed plan, starts through the original task pipeline once and never promotes a simulation',async()=>{
  const f=await fixture();
  const draft={action:'draft',requestId:randomUUID(),brief:f.brief};
  const g=await f.send(draft);
  expect(g).toMatchObject({state:'draft',simulated:true,version:1,plan:{planner:'simulation'}});
  expect((await f.send(draft)).id).toBe(g.id);
  expect((await f.post({...draft,brief:{...f.brief,objective:'其他'}})).statusCode).toBe(409);
  expect(f.server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
  const ready=await f.send(update(g,'confirm'));
  expect((await f.post(update(g,'confirm'))).statusCode).toBe(409);
  const paused=await f.send(update(ready,'pause'));
  await f.restart();
  await f.server.scheduler.tick(new Date());
  expect(f.server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
  await f.send(update(paused,'resume'));
  await f.server.scheduler.tick(new Date());
  const current=(await f.read()).goals[0]!;
  expect(current.work[0]?.taskId,current.message).toBeTruthy();
  expect(current.state).not.toBe('ready');
  const task=f.server.cp.store.mustTask(current.work[0]!.taskId!);
  expect(JSON.parse(task.source_ref_json)).toMatchObject({diffOnly:true,stage:'build',startedBy:{kind:'local'}});
  expect(task.employee_id).toBe(f.brief.employeeId);
  expect(task.goal).toContain(f.brief.criterion);
  await f.server.scheduler.tick(new Date(Date.now()+90000));
  expect(f.server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(1);
  const latest=(await f.read()).goals[0]!;
  expect((await f.post(update(latest,'accept'))).statusCode).toBe(409);
  expect((await f.server.app.inject({url:url+'/unread',headers})).json().unread).toBe(1);
  const seen=await f.send(update(latest,'read'));
  expect(seen.unread).toBe(false);
  const final=await f.send(update(seen,'stop'));
  expect(final.nextAt).toBeNull();
  expect(f.server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(1);
},120000);

it('rejects forged adoption, unsupported stages, past deadlines, stale grants and outage dispatch',async()=>{
  const f=await fixture();
  const post=(change:object)=>f.post({action:'draft',requestId:randomUUID(),brief:{...f.brief,...change}});
  const forged=await post({origin:{kind:'discovery',ideaId:randomUUID(),reportId:randomUUID()}});
  expect(forged.json()).toMatchObject({error:{code:'forbidden'}});
  expect((await post({dueAt:'2020-01-01T00:00:00Z'})).statusCode).toBe(400);
  const g=await f.send({action:'draft',requestId:randomUUID(),brief:f.brief});
  const step=g.plan.steps[0]!;
  const amended=await f.send({...update(g,'revise'),steps:[{...step,kind:'analysis',title:'确认原因'},step]});
  expect(amended.revision).toBe(2);
  expect((await f.post({...update(amended,'revise'),steps:[step,step]})).statusCode).toBe(400);
  const started=await f.send(update(amended,'confirm'));
  f.server.cp.store.database.run('UPDATE employees SET version=version+1 WHERE id=?',f.brief.employeeId);
  expect((await f.post(update(started,'check'))).json()).toMatchObject({error:{code:'forbidden'}});
  expect((await f.read()).goals).toHaveLength(0);
  await f.server.scheduler.tick(new Date());
  expect(f.server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
},30000);

it('disables both the entry and endpoints without deleting the mandate',async()=>{
  const f=await fixture();
  await f.send({action:'draft',requestId:randomUUID(),brief:f.brief});
  vi.stubEnv('STARMATE_GOALS','0');
  await f.restart();
  expect((await f.server.app.inject({url,headers})).statusCode).toBe(404);
  expect((await f.server.app.inject({url:'/api/overview',headers})).json().goals).toBeUndefined();
  vi.stubEnv('STARMATE_GOALS','1');
  await f.restart();
  expect((await f.read()).goals).toHaveLength(1);
},30000);

it('requires the real enterprise owner and dispatch right, keeping an approver and anonymous readers out',async()=>{
  const pair=openPair();
  cleanup.push(async()=>{await pair.server.release();removeTestDir(pair.dir);});
  const {alice,bob,projectId}=await openGate(pair,'goal-auth');
  const response=await alice.read('/goals');
  expect(response.statusCode,response.body).toBe(200);
  expect(response.headers['cache-control']).toContain('no-store');
  const employeeId=GoalCenter.parse(response.json()).projects.find(p=>p.projectId===projectId)!.employees[0]!.id;
  const draft={action:'draft',requestId:randomUUID(),brief:{...sample,projectId,employeeId}};
  const created=await alice.write('POST','/goals',draft,'goal-create');
  expect(created.statusCode,created.body).toBe(200);
  const g=DelegatedGoal.parse(created.json());
  const history='/goals/history?id='+g.id+'&version=1';
  const snapshot=await alice.read(history);
  expect(snapshot.statusCode).toBe(200);
  expect(snapshot.headers['cache-control']).toContain('no-store');
  expect(snapshot.json().goal).toEqual(g);
  expect((await alice.read(history+'junk')).statusCode).toBe(400);
  expect((await bob.read(history)).statusCode).toBe(403);
  expect((await bob.read('/goals')).json().goals).toHaveLength(0);
  expect((await bob.write('POST','/goals',update(g,'confirm'),'goal-forged')).statusCode).toBe(403);
  expect((await pair.server.app.inject({url:'/rd-api/api/goals'})).statusCode).toBe(401);
  expect((await alice.write('POST','/goals',update(g,'confirm'),'goal-confirm')).statusCode).toBe(200);
  await pair.server.scheduler.tick(new Date());
  await vi.waitFor(async()=>{
    const state=GoalCenter.parse((await alice.read('/goals')).json()).goals[0]!;
    expect(state.work[0]?.taskId,state.message).toBeTruthy();
  },{timeout:15000,interval:100});
  const row=pair.server.cp.store.database.get<{n:number}>('SELECT COUNT(*) n FROM p1_start_operations p JOIN goal_tasks g ON g.task=p.task_id');
  expect(row?.n).toBe(1);
},90000);
