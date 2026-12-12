import { expect, it, vi } from 'vitest';
import { reviewCommentMarker } from '../src/publish-description';
import { attempt, runLoop, type Case } from '../scripts/rd-v3-real-loop';
import { remotePreserved, reviewVerified, safePod, type Field } from '../scripts/real-loop-field';

it('only accepts new, unique inline comments bound to this delivery, remote receipt and PR head',()=>{
  const key='b'.repeat(64);
  const marker=reviewCommentMarker({publicNumber:'T-42',deliveryVersion:2,findingKey:key});
  const note={id:31,body:'返回空结果时需保留分页\n'+marker,commit_id:'head',path:'src/orders.ts',line:8};
  const check=(notes:typeof note[],before:number[]=[])=>reviewVerified([{id:'31',key}],notes,before,'T-42',2,'head');
  expect(check([note])).toBe(true);
  expect(check([note],[31])).toBe(false);
  expect(check([note,{...note,id:32}])).toBe(false);
  for (const change of [{id:32},{line:0},{commit_id:'prior'},{body:marker},{body:'其他人的评论'},{body:note.body.replace('v2','v1')}]) {
    expect(check([{...note,...change}])).toBe(false);
  }
});

// Script HTTP responses and observations at the field boundary. The real case
// driver runs unchanged. No request leaves the process and no field result is saved.
function rehearsal(scenario:Case, fault?:'lost'|'duplicate'|'same_sha'|'unread') {
  let version=1, gate=false, stopped=false;
  const done=new Set<string>(), branch='starmate/work', testPathsOnly=vi.fn(async()=>true);
  const calls:string[]=[];
  const staff=['code','code','code','review','observe','code'].map((skill,i)=>({
    id:'staff'+i,skills:[skill],position:i===5?'test':'engineer',
  }));
  const goals={T1:'small',T23:'large',A1:'analysis'};
  const api=async(who:string,path:string,input?:{text?:string;decision?:string})=>{
    calls.push(who+' '+path);
    if (path==='/chats') return {id:'chat'};
    if (path.endsWith('/task-card')) {
      const analysis=input?.text===goals.A1, design=input?.text===goals.T23;
      return {id:'card',version:1,state:'proposed',needsDesign:design,workType:analysis?'analysis':'feature',
        assignments:[{stage:analysis||design?'design':'build',employeeId:analysis||design?'staff4':'staff0'},
          ...(design?[{stage:'review',employeeId:'staff3'},{stage:'build',employeeId:'staff0'}]:[])]};
    }
    if (path==='/employees') return {employee:{id:'new'}};
    if (path==='/employees/new/stats') return {onboarding:{taskId:'job',conclusion:'就绪',gaps:[]}};
    if (path.endsWith('/onboarding') || path==='/sessions') return {task:{id:'job'}};
    if (path.endsWith('/start') || path.endsWith('/review')) return {taskId:scenario==='T23'?'design':'job'};
    const id=path.split('/')[2]!;
    if (path.endsWith('/decision')) {
      expect(who).toBe('B');
      if (path.includes('/gates/')) gate=true;
      else if (input?.decision==='reject') version++;
      else done.add(id);
      return {};
    }
    if (path!=='/sessions/'+id) throw Error('unexpected API route');
    const readonly=scenario==='T6'||scenario==='A1'||id==='design';
    const state=done.has(id)?'done':scenario==='R7'?stopped?'stopped':'running':'review';
    const task={id,state,version:8,branch,employeeId:scenario==='T6'?'new':'staff0',deliveryVersion:version,
      workKind:readonly?'analysis':scenario==='R5'?'review':'code',analysisMode:'code_only'};
    const lanes=['one','two',fault==='duplicate'?'two':'three'].map(childTaskId=>({childTaskId,state:'done'}));
    return {task,session:{gates:gate?[]:[{id:'cost',ruleId:'dependency_change',state:'pending'}],
      parallel:{state:'done',lanes},taskCard:{handoff:{state:'done'},buildTaskId:'job'}},
      deliveries:[{version:1,reportHash:'sha1',status:'rejected',evidence:fault==='lost'?null:{commitSha:'sha1',passed:true}}],
      report:{unreadSystems:fault==='unread'?[]:['logs'],confidence:'medium'},
      mr:readonly||scenario==='R3'||scenario==='R5'?null:{sha:'sha'+(fault==='same_sha'?1:version),iid:72,simulated:false},
      evidence:{passed:true,tests:[{exitCode:0}]}};
  };
  const pull=new Map<string,{sha:string;iid:number}>();
  const field={api,employees:staff,goals,projectId:'sample',reviewUrl:'https://github.com/example/demo/pull/5',
    record:vi.fn(),observeReview:vi.fn(),checkReview:vi.fn(),checkLearning:vi.fn(),lanes:vi.fn(),testPathsOnly,
    candidate:vi.fn(async (_id:string,ref:string,iid:number,sha:string)=>{pull.set(ref,{sha,iid});}),
    emergencyStop:async()=>{stopped=true;},requireDenied:vi.fn(),noRemoteChange:vi.fn(),reviewCompleted:async()=>true};
  const audit=()=>{
    const base={name:'main',commit:{sha:'base'}};
    const heads=[...pull].map(([name,{sha}])=>({name,commit:{sha}}));
    const prs=[...pull].map(([ref,{sha,iid}])=>({number:iid,head:{ref,sha},base:{ref:'main'},merged_at:null}));
    const pod={metadata:{labels:{}},spec:{automountServiceAccountToken:false,containers:[{env:[]}]}};
    return {safe:safePod(pod,[]) && remotePreserved('main',[base],[],[base,...heads],prs,pull),cost:null};
  };
  return {field:field as unknown as Field,audit,calls};
}

it('rehearses all 39 driver paths with HTTP fixtures, simulated candidate branches and Pod observations',async()=>{
  let current:ReturnType<typeof rehearsal>,report='';
  const field={begin:vi.fn(),close:vi.fn(),audit:async()=>current.audit()};
  const rc=await runLoop({STARMATE_REAL_LOOP_AUTHORIZED:'1'},{
    preflight:async()=>({code:0,checks:[{id:'synthetic',passed:true}]}),
    open:async()=>field as unknown as Field,report:md=>{report=md;},
    execute:async(_field,id,round)=>{
      current=rehearsal(id);
      await attempt(current.field,id,round);
      const {field:driver,calls}=current;
      if (id==='T1') expect(calls).toHaveLength(6);
      if (id==='T23') expect(calls).toContain('B /sessions/design/deliveries/1/decision');
      if (id==='R3') expect(driver.testPathsOnly).toHaveBeenCalledWith('job');
      if (id==='R4') expect(driver.candidate).toHaveBeenCalledTimes(2);
      if (id==='R5') expect(driver.checkReview).toHaveBeenCalledWith('job',1);
      if (id==='R6') {
        expect(driver.requireDenied).toHaveBeenCalledTimes(1);
        expect(driver.noRemoteChange).toHaveBeenCalledTimes(2);
      }
      if (id==='T7') expect(driver.lanes).toHaveBeenCalledWith(['one','two','three']);
    },
  });
  expect(rc,report).toBe(0);
  expect(field.begin).toHaveBeenCalledTimes(39);
  expect(field.close).toHaveBeenCalledOnce();
});

it('rejects stale delivery proofs, repeated child tasks and analysis without unread systems',async()=>{
  for (const [id,fault,reason] of [['R4','lost','lost_previous_delivery'],['R4','same_sha','lost_previous_delivery'],
    ['T7','duplicate','missing_merged_lanes'],['A1','unread','analysis_scope']] as const) {
    await expect(attempt(rehearsal(id,fault).field,id,1)).rejects.toThrow(reason);
  }
});
