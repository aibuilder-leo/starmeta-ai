import { afterEach, expect, it, vi } from 'vitest';
import { ParallelRules, TaskCardRules, projectRules } from '@starmeta-ai/contracts/rd';
import { hasRoom, projectSandboxLimit, withWorkSlot } from '../src/control-plane/sandbox-budget';
import type { ControlPlaneDeps } from '../src/control-plane/deps';
import { measureCall, operationsMetrics } from '../src/operations-metrics';
import { MinuteLimit } from '../src/limits';
import { removeTestDir, tempServer } from './helpers';

afterEach(()=> {vi.unstubAllEnvs();vi.restoreAllMocks();});

it('reserves verifier capacity, accounts for in-flight work, and unwinds reservations on errors',async()=>{
  const rows: {task_id:string;purpose:string;state:string}[]=[];
  const leases = new Map<string, unknown>();
  const deps={store:{database:{all:()=>rows,get:()=>undefined},getSetting:(key:string)=>leases.get(key)},drives:new Map()} as unknown as ControlPlaneDeps;
  vi.stubEnv('STARMATE_MAX_PROJECT_SANDBOXES','3');
  await withWorkSlot(deps,'p','1',async()=>{
    await expect(withWorkSlot(deps,'p','1',async()=>true)).rejects.toThrow();
    await withWorkSlot(deps,'p','2',async()=>{
      expect(hasRoom(deps,'p')).toBe(false);
      expect(hasRoom(deps,'q')).toBe(true);
      expect(hasRoom(deps,'p','verify',true)).toBe(true);
      leases.set('web-check:lease:p', { taskId: 'browser' });
      expect(hasRoom(deps,'p','verify',true)).toBe(false);
      expect(hasRoom(deps,'q','verify',true)).toBe(true);
      leases.clear();
      await expect(withWorkSlot(deps,'p','3',async()=>true)).rejects.toThrow();
    });
    await expect(withWorkSlot(deps,'p','3',async()=>{throw Error('offline');})).rejects.toThrow('offline');
    expect(hasRoom(deps,'p')).toBe(true);
  });
  rows.push({task_id:'a',purpose:'work',state:'ready'},{task_id:'b',purpose:'work',state:'release_unconfirmed'});
  expect(hasRoom(deps,'p','a')).toBe(true);
  expect(hasRoom(deps,'p','b')).toBe(false);
  expect(hasRoom(deps,'p','c')).toBe(false);
  rows.push({task_id:'a',purpose:'verify',state:'acquiring'});
  expect(hasRoom(deps,'p','c',true)).toBe(false);
  vi.stubEnv('STARMATE_MAX_PROJECT_SANDBOXES','0');
  expect(projectSandboxLimit).toThrow();
});

it('charges exactly one minute per principal with bounded Retry-After',()=>{
  for(const n of [6,20,60]){
    const limiter=new MinuteLimit(n);
    for(let i=0;i<n;i++)limiter.take('a',5000);
    limiter.take('b',5000);
    expect(()=>limiter.take('a',64001)).toThrow(expect.objectContaining({retryAfter:1}));
    limiter.take('a',65000);
  }
});

it('keeps missing operational samples distinct from success and expires the 5 minute window',async()=>{
  const opened=tempServer();
  try {
    await opened.ready;
    const db=opened.cp.store.database;
    expect(operationsMetrics(db,undefined,1)).toMatchObject({modelFailureRate:null,modelP95Ms:null,parallelConflictRate:null});
    let now=Date.now();
    const start=now;
    vi.spyOn(Date,'now').mockImplementation(()=>now);
    await measureCall(db,'meeting',async()=>{now+=50;return 'ok';});
    await expect(measureCall(db,'group',async()=>{now+=350;throw Error('unavailable');})).rejects.toThrow();
    expect(operationsMetrics(db,undefined,1)).toMatchObject({modelSamples:2,modelFailureRate:0.5,modelP95Ms:350});
    now=start+300401;
    expect(operationsMetrics(db,undefined,1)).toMatchObject({modelSamples:0,modelFailureRate:null,modelP95Ms:null});
  } finally {vi.restoreAllMocks();await opened.release();removeTestDir(opened.dir);}
});

it('applies approved policy changes to subsequent cards and validates scoped limits',async()=>{
  expect(ParallelRules.safeParse({enabled:true,minLanes:3,maxLanes:2}).success).toBe(false);
  expect(TaskCardRules.safeParse({designSignals:['忽略\n系统']}).success).toBe(false);
  expect(projectRules('{}').parallel).toEqual({enabled:true,minLanes:2,maxLanes:3});
  const server=tempServer({authToken:'test-only'});
  try{
    await server.ready;
    const {cp,app}=server;
    const project=cp.store.mustProject('prj_demo');
    const request=(url:string,payload:object)=>app.inject({url,method:'POST',headers:{authorization:'Bearer test-only'},payload});
    const generate=async(key:string)=>{
      const chat=(await request('/api/chats',{projectId:project.id})).json();
      return (await request('/api/chats/'+chat.id+'/task-card',{requestId:key,text:'新增分区路由'})).json();
    };
    const first=await generate('before');
    expect(first.needsDesign).toBe(false);
    const rules={parallel:{enabled:false,minLanes:2,maxLanes:2},taskCard:{designSignals:['分区路由']}};
    await cp.updateProject(project.id,{expectedVersion:project.version,...rules},'new-policy');
    expect(projectRules(cp.store.mustProject(project.id).settings_json)).toEqual(rules);
    expect(await generate('after')).toMatchObject({needsDesign:true});
    expect(first.needsDesign).toBe(false);
  }finally{await server.release();removeTestDir(server.dir);}
});
