import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DelegatedGoal, ErrorCodes, IntakeView, type ProjectCommand } from '@starmeta-ai/contracts/rd';
import { openServer } from '../src/boot';
import * as commands from '../src/commands';
import * as galaxy from '../src/intake/galaxy';
import * as isolation from '../src/runtime-sandbox';
import { FakeRuntime, type AgentRuntime } from '../src/runtime';
import { acknowledgeCloud, removeTestDir } from './helpers';

// Scripted planning and execution, real HTTP handlers, SQLite, checkout, verifier and delivery decisions.
it('keeps an optional failure visible through local Galaxy dispatch, manual review and goal acceptance',async({onTestFinished})=>{
  const dir=mkdtempSync(join(tmpdir(),'goal-repair-'));
  onTestFinished(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();removeTestDir(dir);});
  vi.stubEnv('STARMATE_COLLABORATION','1');
  const snapshotFile=join(dir,'snapshot.json');
  const origin='https://issues.example.test',project='17',requirement='91',assignee='staff',projectId='prj_demo';
  const now=new Date().toISOString();
  const data=galaxy.snapshot.parse({origin,project,capturedAt:now,issues:[{issue:'501',requirement,
    title:'修复重复导入',priority:'P0',assignee,status:'新建',resolution:'未修复',createdAt:now,updatedAt:now}]});
  if (process.platform==='win32') {
    // This isolated test has neither an external feed nor a model process on Windows.
    vi.spyOn(galaxy,'readGalaxy').mockImplementation(scope=>galaxy.galaxyDetails(scope,data));
    vi.spyOn(isolation,'sandboxAvailable').mockReturnValue(true);
  } else writeFileSync(snapshotFile,JSON.stringify(data),{mode:0o600});
  const fake=new FakeRuntime();
  const runtime:AgentRuntime={id:'dsh',probe:vi.fn<NonNullable<AgentRuntime['probe']>>(),run:async ctx=>{
    const result=await fake.run(ctx);
    if (result.type==='plan') Object.assign(result.plan,{delivery:'diff',allowedPaths:['src/**'],
      acceptance:['必需回归','人工核对','可选兼容性','人工核对'],acceptanceChecks:[
        {text:'必需回归',commandIds:['unit'],required:true},
        {text:'可选兼容性',commandIds:['compat'],required:false}]});
    return result;
  }};
  // The production local command runner requires macOS. Other test hosts supply only its two exit records.
  if (process.platform!=='darwin') vi.spyOn(commands,'executeProjectCommand').mockImplementation(async c=>{
    const pass=c.id==='unit';
    return {commandId:c.id,cmd:c.command,resultFormat:c.resultFormat,exitCode:pass?0:1,passed:Number(pass),
      failed:Number(!pass),notRun:0,unknown:0,status:pass?'pass':'fail',durationMs:1};
  });
  const repairPaths=['src/**'];
  const server=openServer(dir,{runtime,chatRuntime:{async run(){throw new Error('unexpected chat');}},
    backgroundTasks:false,authToken:'local-repair',intake:{profiles:[{projectId,owner:{kind:'local'},repairPaths,
      galaxy:{origin,project,requirement,assignee,snapshotFile,maxAgeMinutes:15}}]},
    view:{runtime:'dsh',publisher:'fake',model:{name:'unit',baseConfigured:true,apiKeyPresent:false},
      gitlab:{baseUrl:'',tokenPresent:false,projectId:'',httpRemoteConfigured:false}}});
  onTestFinished(()=>server.release());
  await server.ready;
  acknowledgeCloud(server);
  const {cp}=server;
  const command=(id:string,required:boolean):ProjectCommand=>({id,required,kind:'test',cwd:'.',resultFormat:'exit_code',
    command:required?'node -e "process.exit(0)"':'node -e "process.exit(1)"',timeoutMs:15000});
  await cp.updateProject(projectId,{expectedVersion:cp.store.mustProject(projectId).version,
    commands:[command('unit',true),command('compat',false)]},'commands');
  const {body:{employee}}=await cp.createEmployee({name:'研发',requestId:'engineer',templateId:'fullstack-engineer',
    responsibility:'分析并修复',skills:['code','observe'],projectIds:[projectId]},'engineer');
  const employeeId=employee.id;
  expect(cp.store.readyEmployeeProjects(employeeId)).toContain(projectId);
  const send=async(url:string,payload:object)=>{
    const r=await server.app.inject({url,method:'POST',payload,headers:{authorization:'Bearer local-repair'}});
    expect(r.statusCode,r.body).toBe(200);
    return r.json();
  };
  const intake=async(payload:object)=>IntakeView.parse(await send('/api/projects/'+projectId+'/intake',payload));
  const goal=async(payload:object)=>DelegatedGoal.parse(await send('/api/goals',payload));
  const decide=(g:DelegatedGoal,action:string)=>goal({action,id:g.id,expectedVersion:g.version});
  const grant=await intake({action:'configure',expectedVersion:0,includeExisting:true,rule:{employeeId,mode:'auto',
    expiresAt:new Date(Date.now()+3600000).toISOString(),dailyLimit:1,repairPaths,goalOnly:true}});
  expect(grant.items[0]?.taskId).toBeFalsy();
  const draft=await goal({action:'draft',requestId:randomUUID(),brief:{projectId,employeeId,objective:'修复重复导入',
    criterion:'通过必需回归',mode:'galaxy',report:'changes',dueAt:null,galaxy:{grantVersion:grant.version,requirement,priorities:['P0']}}});
  const active=await decide(draft,'confirm');
  const picked=(await intake({action:'sync'})).items[0]!;
  expect(picked).toMatchObject({decision:'accepted',issue:'501'});
  const task=cp.store.mustTask(picked.taskId!);
  expect(task.state).toBe('review');
  const pending=await decide(active,'check');
  expect(pending.work[0]).toMatchObject({state:'review',tests:1,delivery:1,taskId:task.id});
  const evidence=cp.store.database.get<{checks_json:string;passed:number}>('SELECT checks_json,passed FROM evidence WHERE id=?',
    pending.work[0]!.evidenceId!)!;
  expect(evidence.passed).toBe(1);
  expect(JSON.parse(evidence.checks_json).map((row:{result:string})=>row.result)).toEqual(['pass','unverified','fail','unverified','pass']);
  const accept={decision:'accept' as const,expectedVersion:task.version};
  await expect(cp.decide(task.id,1,accept,'missing-manual')).rejects.toMatchObject({code:ErrorCodes.validation});
  const evidenceId=pending.work[0]!.evidenceId!;
  await expect(cp.decide(task.id,1,{...accept,manualConfirmation:{evidenceId,checkIndexes:[1]}},'one-manual'))
    .rejects.toMatchObject({code:ErrorCodes.validation});
  await cp.decide(task.id,1,{...accept,manualConfirmation:{evidenceId,checkIndexes:[1,3]}},'manual');
  const ready=await decide(pending,'check');
  expect(ready).toMatchObject({state:'ready',work:[{state:'verified',tests:1,accepted:true,reason:expect.stringContaining('可选')}]});
  expect((await decide(ready,'accept')).state).toBe('achieved');
});
