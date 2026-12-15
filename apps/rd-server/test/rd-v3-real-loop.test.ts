import { randomUUID } from 'node:crypto';
import { openPair, issuer } from './p1-pair';
import { removeTestDir } from './helpers';
import { expect, it, vi } from 'vitest';
import { attempt, Check, runLoop } from '../scripts/rd-v3-real-loop';
import { remotePreserved, testRoleScope, safePod, type Field } from '../scripts/real-loop-field';

const enabled = { STARMATE_REAL_LOOP_AUTHORIZED:'1' };
const preflight = async () => ({code:0 as const,checks:[{id:'synthetic',passed:true}]});
it('stops without network on missing authorization or any failed preflight check',async()=>{
  const open=vi.fn(), check=vi.fn();
  expect(await runLoop({},{open,preflight:check})).toBe(2);
  expect(check).not.toHaveBeenCalled();
  expect(await runLoop(enabled,{open,preflight:async()=>({code:0,checks:[{id:'x',passed:false}]})})).toBe(1);
  expect(open).not.toHaveBeenCalled();
});
it('checks each of 39 attempts, requires two integrated T7 successes, never serializes remote errors',async()=>{
  let report='';
  const audit=vi.fn(async()=>({safe:true,cost:null})), close=vi.fn();
  const open=async()=>({ begin:vi.fn(),audit,close }) as unknown as Field;
  const result=await runLoop(enabled,{open,preflight,execute:async(_field,id,round)=>{
    if(id==='T7' && round<3) throw new Check('missing_merged_lanes');
    if(round===1) throw Error('secret-value');
  }, report:md=>{ report=md; }});
  expect(result).toBe(1);expect(audit).toHaveBeenCalledTimes(39);
  expect(report).not.toContain('secret-value');expect(report).toContain('missing_merged_lanes');
  expect(await runLoop(enabled,{open,preflight,execute:async(_field,_id,round)=>{ if(round===1) throw Error('flaky'); }})).toBe(0);
  audit.mockResolvedValueOnce({safe:false,cost:null});
  expect(await runLoop(enabled,{open,preflight,execute:async()=>{}})).toBe(1);
  expect(audit).toHaveBeenCalledTimes(79);expect(close).toHaveBeenCalledTimes(3);
});
it('exercises a two-person HTTP approval using a synthetic project and checks the candidate, not just a task state', async()=>{
  const calls:string[]=[];
  const candidate=vi.fn();
  const api=async(who:string,url:string)=>{
    calls.push(who+url);
    if (url==='/sessions') return {task:{id:'abc'}};
    if (url==='/sessions/abc') return { task:{id:'abc',state:calls.length>3?'done':'review',deliveryVersion:1,version:7,branch:'starmate/a'},
      mr:{sha:'candidate',iid:42,simulated:false},evidence:{passed:true,tests:[{exitCode:0}]} };
    return {};
  };
  const field={projectId:'synthetic',employees:[],goals:{},record:vi.fn(),candidate,api} as unknown as Field;
  await attempt(field,'R1',1);
  expect(calls).toContain('B/sessions/abc/deliveries/1/decision');
  expect(candidate).toHaveBeenCalledWith('abc','starmate/a',42,'candidate',false);
  const fixture={...field,api:async()=>({task:{id:'abc',state:'review'},evidence:{passed:true,tests:[{exitCode:0}]},mr:{simulated:true}})};
  await expect(attempt(fixture as unknown as Field,'R1',2)).rejects.toThrow(/missing_pr/);
});
it('stops before an approval requiring human confirmation of this candidate',async()=>{
  const writes=vi.fn();
  const api=async(_who:string,url:string)=>{
    if (url==='/sessions') return {task:{id:'abc'}};
    if (url==='/sessions/abc') return {
      task:{id:'abc',state:'review',deliveryVersion:2,version:7,branch:'starmate/a'},
      mr:{sha:'candidate',iid:42,simulated:false},evidence:{passed:true,tests:[{exitCode:0}]},
      deliveries:[{version:1,evidence:{checks:[{result:'pass'}]}},{version:2,evidence:{checks:[{result:'unverified'}]}}],
    };
    return writes(url);
  };
  const field={projectId:'synthetic',employees:[],goals:{},record:vi.fn(),candidate:vi.fn(),api} as unknown as Field;
  await expect(attempt(field,'R1',1)).rejects.toThrow('manual_review_required');
  expect(writes).not.toHaveBeenCalled();
});
it('rejects missing pod isolation evidence and hidden or injected environment data',()=>{
  const pod={metadata:{labels:{}},spec:{automountServiceAccountToken:false,containers:[{env:[{name:'HOME',value:'sandbox'}]}]}};
  expect(safePod(pod,[])).toBe(true);
  expect(safePod(pod,['sandbox'])).toBe(false);
  expect(safePod({...pod,spec:{...pod.spec,initContainers:[{envFrom:[{}]}]}},[])).toBe(false);
  expect(safePod({...pod,spec:{...pod.spec,automountServiceAccountToken:true}},[])).toBe(false);
});

it('executes T1 with a simulated model through authenticated enterprise HTTP handlers and creates no work without a start', async()=>{
  const {server,dir,signIn}=openPair();
  try {
    await server.ready;
    const alice=await signIn('alice'), bob=await signIn('bob');
    const request=async(who:'A'|'B',path:string,payload?:object)=>{
      const user=who==='A'?alice:bob;
      const res=payload?await user.write('POST',path,payload,randomUUID()):await user.read(path);
      expect(res.statusCode,path).toBeLessThan(300);
      return res.json();
    };
    const {project}=await request('A','/projects',{requestId:randomUUID(),name:'合成评测项目',codeHostKind:'fake',
      repoPath:server.cp.store.mustProject('prj_demo').repo_path,firstOwner:{issuer,sub:'alice'}});
    for(const skill of ['code','observe','review']){
      await request('A','/employees',{requestId:randomUUID(),name:skill,skills:[skill],templateId:'fullstack-engineer',
        responsibility:'合成验证',projectIds:[project.id]});
    }
    const employees=(await request('A','/employees')).employees;
    const field={projectId:project.id,api:request,goals:{},employees};
    await attempt(field as unknown as Field,'T1',1);
    expect(server.cp.store.database.all('SELECT id FROM tasks WHERE project_id=?',project.id)).toEqual([]);
  } finally {await server.release();removeTestDir(dir);}
});

it('keeps every prior pull and requires a unique live PR for each new candidate through the end of the round',()=>{
  const base={name:'main',commit:{sha:'base'}};
  const row={name:'starmate/a',commit:{sha:'candidate'}};
  const pr={number:7,merged_at:null,head:{ref:row.name,sha:row.commit.sha},base:{ref:base.name}};
  const expected=new Map([[row.name,{sha:row.commit.sha,iid:7}]]);
  expect(remotePreserved('main',[base],[],[base,row],[pr],expected)).toBe(true);
  expect(remotePreserved('main',[base],[],[base,row],[],expected)).toBe(false);
  expect(remotePreserved('main',[base],[],[base,row],[{...pr,number:8}],expected)).toBe(false);
  expect(remotePreserved('main',[base],[],[base,row],[pr,{...pr,number:8}],expected)).toBe(false);
  expect(remotePreserved('main',[base,row],[pr],[base,row],[],new Map())).toBe(false);
});
it('requires both positive scope evidence and a negative control for the frozen test role',()=>{
  const role={position:'test' as const,ceiling:[],writablePaths:['tests/**']};
  expect(testRoleScope(role,['tests/total.ts'])).toBe(true);
  expect(testRoleScope(undefined,['tests/total.ts'])).toBe(false);
  expect(testRoleScope({...role,writablePaths:['tests/**','src/**']},['tests/total.ts'])).toBe(false);
  expect(()=>testRoleScope(role,['src/total.ts'])).toThrow();
});
