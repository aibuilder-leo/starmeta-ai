import { afterEach, expect, it, vi } from 'vitest';
import { hasRoom, projectSandboxLimit, withWorkSlot } from '../src/control-plane/sandbox-budget';
import type { ControlPlaneDeps } from '../src/control-plane/deps';
import { MinuteLimit } from '../src/limits';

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
