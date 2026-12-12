import { afterEach, expect, it, vi } from 'vitest';
import { hasRoom, projectSandboxLimit, withWorkSlot } from '../src/control-plane/sandbox-budget';
import type { ControlPlaneDeps } from '../src/control-plane/deps';
import { measureCall, operationsMetrics } from '../src/operations-metrics';
import { MinuteLimit } from '../src/limits';
import { removeTestDir, tempServer } from './helpers';

afterEach(()=> {vi.unstubAllEnvs();vi.restoreAllMocks();});

it('reserves verifier capacity, accounts for in-flight work, and unwinds reservations on errors',async()=>{
  const rows: {task_id:string;purpose:string;state:string}[]=[];
  const deps={store:{database:{all:()=>rows}},drives:new Map()} as unknown as ControlPlaneDeps;
  vi.stubEnv('STARMATE_MAX_PROJECT_SANDBOXES','3');
  await withWorkSlot(deps,'p','1',async()=>{
    await expect(withWorkSlot(deps,'p','1',async()=>true)).rejects.toThrow();
    await withWorkSlot(deps,'p','2',async()=>{
      expect(hasRoom(deps,'p')).toBe(false);
      expect(hasRoom(deps,'q')).toBe(true);
      expect(hasRoom(deps,'p','verify',true)).toBe(true);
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
