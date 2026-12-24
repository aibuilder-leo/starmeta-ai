import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { IntakeView, KstaffPreview, requestHash, type IntakeBranch } from '@starmeta-ai/contracts/rd';
import { openServer } from '../src/boot';
import type { AgentRuntime } from '../src/runtime';
import { assertIntakeTask } from '../src/intake/claims';
import { assertPositionPaths, taskPosition } from '../src/control-plane/positions';
import { isDiffOnlyCard } from '../src/chat/task-start';
import { gitOk } from '../src/git';
import { IntakeProfile, intakeForWorkbench, readGalaxy } from '../src/intake/galaxy';
import { transferScope } from '../src/intake/transfer';
import { ProjectIntake } from '../src/intake/service';
import { WpsConversation } from '../src/p1/wps-conversation';
import { openWpsPair } from './wps-fixture';
import type { P1HttpOptions } from '../src/p1/http';
import { openPair, issuer } from './p1-pair';
import { visibleDetail, capture } from '../src/intake/capture';
import { acknowledgeCloud, removeTestDir } from './helpers';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const iso = (delta = 0) => new Date(Date.now()+delta).toISOString();
const origin = 'https://galaxy.example.test';
const project = '7', requirement = '91', assignee = 'reader';

it('activates a live assignment only on its designated workbench, never on a copied staging profile',()=>{
  const production='https://workbench.example.test';
  const profile=IntakeProfile.parse({projectId:'prj_live',owner:{kind:'user',issuer,subjectId:'owner'},
    workbenchOrigin:production,galaxy:{origin,project,assignee,requirement,watch:{processorId:42,api:{spaceId:9}}}});
  expect(intakeForWorkbench([profile],production)).toEqual([profile]);
  expect(intakeForWorkbench([profile],'https://pre.example.test')).toEqual([]);
  expect(intakeForWorkbench([profile])).toEqual([]);
  expect(intakeForWorkbench([{...profile,workbenchOrigin:undefined}],production)).toEqual([]);
  expect(()=>intakeForWorkbench([profile,{...profile,projectId:'prj_second'}],production)).toThrow('duplicate');
});

const url = '/api/projects/prj_demo/intake';
const links = [origin+'/projectInfo/requirementList/requirementDetail/91',origin+'/projectInfo/issue/7/12',
  origin+'/projectInfo/issue/7/13?source=notice',origin+'/projectInfo/issue/9/12',
  'https://galaxy.example.test.invalid/projectInfo/issue/7/14'].join('，');
const issue = { issue:'12',requirement,assignee,title:'检查错误提示',priority:'P1',status:'新建',resolution:'未修复',
  description:'外部证据',createdAt:iso(-900000),updatedAt:iso(-600000) };

async function fixture(repairPaths?: string[], withModel = !!repairPaths, api = false) {
  const dir = mkdtempSync(join(tmpdir(),'rd-intake-'));
  const snapshotFile = join(dir,'source.json');
  const feed = (items: (Partial<typeof issue> & {seenAt?:string})[], capturedAt = iso()) => writeFileSync(snapshotFile,
    JSON.stringify({ origin,project,capturedAt,issues:items.map(p => ({...issue,...p})) }),{ mode:0o600 });
  feed([{}, {issue:'13',status:'已解决',resolution:'修复'}, {issue:'14',assignee:'different'}, {issue:'15',requirement:'99'}]);
  const credentialFile=join(dir,'key.json');
  if (api) writeFileSync(credentialFile,JSON.stringify({origin,token:'glx_'+'intake-test'.repeat(2)}),{mode:0o600});
  const source=api ? {watch:{processorId:42,api:{spaceId:9,credentialFile}}} : {snapshotFile};
  const profile = IntakeProfile.parse({ projectId:'prj_demo',owner:{kind:'local'},repairPaths,
    galaxy:{origin,project,assignee,requirement,...source},ezone:{ executable:'/bin/false',credentialFile:'/not-used',
      origin:'https://repo.example.test',repository:'team/app',company:'org',base:'main',allowCreateBranch:true } });
  const branches = new Map<string,string>();
  const gateway = { head:vi.fn(async (branch: string) => branches.get(branch) ?? null),
    create:vi.fn(async (plan: IntakeBranch, authorize: () => void | Promise<void>) => { await authorize(); branches.set(plan.branch,plan.sha); }) };
  const options = { authToken:'test-only',intake:{ profiles:[profile],gateway:() => gateway },
    ...(withModel ? {
      runtime:{id:'dsh' as const, probe:vi.fn<NonNullable<AgentRuntime['probe']>>(),
        run:async () => { throw new Error('admission test only'); }},
      view:{runtime:'dsh' as const,publisher:'fake' as const,model:{name:'unit',baseConfigured:true,apiKeyPresent:false},
        gitlab:{baseUrl:'',tokenPresent:false,projectId:'',httpRemoteConfigured:false}},
    } : {}) };
  let server = openServer(dir, options);
  cleanups.push(async () => { await server.release(); removeTestDir(dir); });
  await server.ready;
  acknowledgeCloud(server);
  const { cp } = server;
  const path = cp.store.mustProject('prj_demo').repo_path;
  gitOk(path,['remote','add','origin','https://repo.example.test/org/team/app.git'],dir);
  const sha = gitOk(path,['rev-parse','HEAD'],dir).trim();
  branches.set('main',sha);
  const { body:{employee} } = await cp.createEmployee({requestId:'staff',name:'分析员',templateId:'architect',
    skills:['observe'],responsibility:'只读分析',projectIds:['prj_demo']},'staff');
  const headers = { authorization:'Bearer test-only' };
  const post = (payload: Record<string,unknown>) => server.app.inject({ method:'POST',url,headers,payload });
  const send = async (payload: Record<string,unknown>) => {
    const r = await post(payload);
    expect(r.statusCode,r.body).toBe(200);
    return IntakeView.parse(r.json());
  };
  const configure = (mode = 'auto',includeExisting = true,expectedVersion = 0) => send({ action:'configure',expectedVersion,
    rule:{ employeeId:employee.id,mode,expiresAt:iso(3600000),dailyLimit:1 },includeExisting });
  const read = async () => IntakeView.parse((await server.app.inject({url,headers})).json());
  const restart = async (enabled = true) => {
    await server.release();
    server = openServer(dir,{...options,intake:{...options.intake,profiles:enabled?[profile]:[]}});
    await server.ready;
    return server;
  };
  return { feed,profile,post,send,configure,read,cp,gateway,employee,branches,sha,restart,server };
}

const apiList = (processorId=42) => Response.json({code:200,data:{count:1,page_total:1,page_size:10,next:null,
  results:[{id:12,projectId:7,requirementId:91,processorId,title:'目录',description:'API 说明',priorityName:'P1',
    createTime:'2025-05-01 12:00:00',updateTime:processorId===42 ? '2025-05-01 12:00:01' : '2025-05-01 12:00:02',
    statusNameObj:{name:'新建'},solutionNameObj:{name:'未修复'}}]}});

it('does not dispatch stale API data on denial and recovers once after a successful read',async()=>{
  const {configure,send,read,post,cp,profile,restart}=await fixture(undefined,false,true);
  const request=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>apiList());
  try {
    expect((await configure('confirm')).items).toMatchObject([{issue:'12',decision:'pending',verified:true}]);
    request.mockResolvedValueOnce(Response.json({code:403,message:'private company message'}));
    expect((await post({action:'sync'})).statusCode).not.toBe(200);
    const unavailable=await read();
    expect(unavailable.problem).toContain('403');
    expect(unavailable.validUntil).toBeNull();
    expect(unavailable.items[0]?.verified).toBe(false);
    expect(JSON.stringify(unavailable)).not.toContain('private company message');
    expect(JSON.stringify(unavailable)).not.toContain(profile.galaxy.watch!.api!.credentialFile);
    expect(cp.store.database.all('SELECT * FROM intake_claims')).toHaveLength(0);
    const restored=await configure('auto',true,unavailable.version);
    expect(restored).toMatchObject({source:'api',problem:null,items:[{issue:'12',decision:'accepted'}]});
    const id=restored.items[0]!.taskId;
    expect(cp.store.database.all('SELECT * FROM intake_claims')).toHaveLength(1);
    await restart();
    expect((await send({action:'sync'})).items[0]?.taskId).toBe(id);
  } finally { request.mockRestore(); }
});

it('recovers from a Galaxy 403 on startup and claims from the scheduler without links or a sync command',async()=>{
  const {configure,restart}=await fixture(undefined,false,true);
  const request=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(Response.json({code:403}))
    .mockImplementation(async()=>apiList());
  try {
    expect(await configure()).toMatchObject({items:[],problem:expect.stringContaining('403')});
    const {scheduler,cp}=await restart();
    const db=cp.store.database;
    await scheduler.tick(new Date());
    await vi.waitFor(()=>expect(db.all('SELECT issue FROM intake_claims')).toEqual([{issue:'12'}]),{timeout:5000});
    expect(db.all('SELECT id FROM tasks')).toHaveLength(1);
    expect(db.all("SELECT kind FROM intake_events WHERE kind='employee.auto_claim'")).toHaveLength(1);
  } finally { request.mockRestore(); }
});

it('checks the processor again after the remote baseline read, before handing off a task',async()=>{
  const {configure,cp}=await fixture(undefined,false,true);
  const request=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(apiList()).mockResolvedValueOnce(apiList(15));
  try {
    const view=await configure();
    expect(view.items).toMatchObject([{issue:'12',decision:'context',assigned:false}]);
    expect(cp.store.database.all('SELECT * FROM tasks')).toHaveLength(0);
  } finally { request.mockRestore(); }
});

it('drops a delayed API response when the owner pauses during the request',async()=>{
  const {configure,read,send,cp}=await fixture(undefined,false,true);
  let complete!: (r:Response)=>void;
  const request=vi.spyOn(globalThis,'fetch').mockImplementation(()=>new Promise(r=>{complete=r;}));
  try {
    const first=configure();
    await vi.waitFor(()=>expect(request).toHaveBeenCalled());
    await send({action:'pause',expectedVersion:(await read()).version});
    complete(apiList());
    await first;
    expect(await read()).toMatchObject({rule:{mode:'off'},items:[],problem:null});
    expect(cp.store.database.all('SELECT * FROM tasks')).toHaveLength(0);
  } finally { request.mockRestore(); }
});

it('keeps links as hints, filters project and host, then inspects without dispatch', async () => {
  const {send,configure,cp,gateway} = await fixture();
  const hints = await send({action:'links',text:links+' '+links});
  expect(hints.items.map(i => i.issue).sort()).toEqual(['12','13']);
  expect(hints.requirements).toEqual(['91']);
  expect(hints.items.every(i => i.decision==='hint' && !i.verified)).toBe(true);
  const view = await configure('observe');
  expect(view.items).toHaveLength(3);
  expect(view.items.filter(i=>i.decision==='observed').map(i=>i.issue)).toEqual(['12']);
  expect(view.items.filter(i=>i.decision==='context')).toHaveLength(2);
  expect(cp.store.database.all('SELECT * FROM tasks')).toHaveLength(0);
  expect(gateway.head).not.toHaveBeenCalled();
});

it('does not ingest history automatically, accepts once across racing approvals and survives restart', async () => {
  const {configure,post,cp,employee,sha,restart,read,send,feed} = await fixture();
  feed([{}, {issue:'17',priority:'P2'}]);
  const item = (await configure('auto',false)).items.find(i => i.issue==='12')!;
  expect(item.decision).toBe('pending');
  const accept = {action:'accept',issue:'12',expectedVersion:item.version};
  const results = await Promise.all([post(accept),post(accept)]);
  expect(results.some(r=>r.statusCode===200),results.map(r=>r.body).join(' ')).toBe(true);
  const after = await read();
  const accepted = after.items.find(i=>i.issue==='12')!;
  expect(after.items.find(i=>i.issue==='17')?.decision).toBe('waiting');
  expect(cp.store.mustTask(accepted.taskId!)).toMatchObject({ employee_id:employee.id,base_sha:sha,work_kind:'analysis',analysis_mode:'code_only' });
  expect(cp.store.database.all('SELECT * FROM tasks')).toHaveLength(1);
  await restart();
  expect((await send({action:'sync'})).items.find(i=>i.issue==='12')?.taskId).toBe(accepted.taskId);
});

it('counts only witnessed automatic Galaxy pickups in the product report, without leaking issue details', async ({ onTestFinished }) => {
  const period = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  vi.useFakeTimers({ toFake:['Date'], now:new Date(period + 'T04:00:00Z') });
  onTestFinished(() => { vi.useRealTimers(); });
  const { feed, send, employee, server } = await fixture();
  feed([{}]);
  const current = await send({ action:'configure', expectedVersion:0, includeExisting:false,
    rule:{ employeeId:employee.id, mode:'auto', expiresAt:iso(3600000), dailyLimit:3 } });
  const manual = current.items.find(i => i.issue === '12')!;
  await send({ action:'accept', issue:'12', expectedVersion:manual.version });
  vi.setSystemTime(Date.now() + 1000);
  const now = iso();
  feed([{}, { issue:'33', createdAt:now, updatedAt:now }]);
  await send({ action:'sync' });
  await send({ action:'sync' });
  const view = await server.app.inject({ url:'/api/settings/kstaff?periodType=daily&period=' + period,
    headers:{ authorization:'Bearer test-only' } });
  const report = KstaffPreview.parse(view.json());
  expect(report.summary.received).toBe(2);
  expect(report.reports[0]!.sections[0]!.content).toContain('自动接手 Galaxy 问题 1 个');
  for (const detail of [issue.title, issue.description, assignee, origin]) expect(view.body).not.toContain(detail);
});

it('requires an observed new assignment or reopening, not a recent comment on a historical issue', async () => {
  const {feed,send,employee,restart} = await fixture();
  feed([]);
  await send({action:'configure',expectedVersion:0,
    rule:{employeeId:employee.id,mode:'auto',expiresAt:iso(3600000),dailyLimit:3},includeExisting:false});
  feed([{status:'重新打开'}, {issue:'14',assignee:'different'}, {issue:'15',status:'已关闭',resolution:'修复'}]);
  const before = await send({action:'sync'});
  expect(before.items.every(i=>!i.taskId)).toBe(true);
  await restart();
  const updatedAt = iso();
  feed([{status:'重新打开',updatedAt}, {issue:'14',updatedAt}, {issue:'15',status:'重新打开',updatedAt},
    {issue:'16',status:'重新打开',updatedAt}]);
  const after = await send({action:'sync'});
  expect(after.items.filter(i=>i.taskId).map(i=>i.issue).sort()).toEqual(['14','15']);
  expect(after.items.filter(i=>i.decision==='pending').map(i=>i.issue).sort()).toEqual(['12','16']);
  const again = await send({action:'sync'});
  expect(again.items.map(i=>i.taskId)).toEqual(after.items.map(i=>i.taskId));
});

it('carries the previous round through a handover without copying a task, and claims only a witnessed reopen',async()=>{
  const {profile,server,cp,employee,gateway,feed,post,send,read,restart}=await fixture();
  const intake=new ProjectIntake(profile,{cp,home:server.dataDir,gateway});
  const viewer={actor:{kind:'local' as const},active:()=>true};
  const rule={mode:'auto' as const,employeeId:employee.id,dailyLimit:'unlimited' as const,expiresAt:iso(360000)};
  const {issue:id,updatedAt,seenAt,...content}=readGalaxy(profile.galaxy).issues[0]!;
  const proof={scope:transferScope(profile),armedAt:iso(-300000),stoppedAt:iso(),items:[{
    issue:id,updatedAt,seenAt,assigned:true,status:'new',round:2,claim:'T-1010',ignored:false,digest:requestHash(content),
  }]};
  expect(()=>intake.takeOver(viewer,rule,{...proof,scope:'other'})).toThrow();
  expect(()=>intake.takeOver(viewer,rule,{...proof,items:[...proof.items,...proof.items]})).toThrow();
  expect((await read()).version).toBe(0);
  intake.takeOver(viewer,rule,proof);
  expect((await read()).items[0]).toMatchObject({decision:'transferred',verified:false,taskId:null});
  await intake.close();
  const next=await restart();
  const sync=async()=> (await send({action:'sync'})).items.find(x=>x.issue===id)!;
  const carried=await sync();
  expect(carried).toMatchObject({decision:'transferred',verified:true,round:2,taskId:null});
  expect(carried.reason).toContain('T-1010');
  for(const action of ['ignore','accept'])
    expect((await post({action,issue:id,expectedVersion:carried.version})).statusCode).toBeGreaterThanOrEqual(400);
  feed([{title:'仅补充说明',updatedAt:iso(-500)}]);
  expect((await sync()).decision).toBe('transferred');
  expect(next.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
  feed([{status:'已解决',resolution:'修复',updatedAt:iso(-250)}]);
  await sync();
  feed([{status:'重新打开',updatedAt:iso()}]);
  expect(await sync()).toMatchObject({decision:'accepted',round:3});
  await sync();
  expect(next.cp.store.database.all('SELECT issue,round FROM intake_claims')).toEqual([{issue:id,round:3}]);
  const after=await send({action:'pause',expectedVersion:1});
  const retry=new ProjectIntake(profile,{cp:next.cp,home:next.dataDir,gateway});
  expect(()=>retry.takeOver(viewer,rule,proof)).toThrow();
  expect((await read()).version).toBe(after.version);
  expect((await read()).rule?.mode).toBe('off');
  await retry.close();
});

it('does not lose a new card first seen after the previous runner stopped',async()=>{
  const {profile,server,cp,employee,gateway,feed,send,restart}=await fixture();
  const intake=new ProjectIntake(profile,{cp,home:server.dataDir,gateway});
  intake.takeOver({actor:{kind:'local'},active:()=>true},
    {mode:'auto',employeeId:employee.id,dailyLimit:'unlimited',expiresAt:iso(360000)},
    {scope:transferScope(profile),armedAt:iso(-300000),stoppedAt:iso(-60000),items:[]});
  await intake.close();
  feed([{}, {issue:'42',createdAt:iso(-30000),updatedAt:iso(-20000)}]);
  const next=await restart();
  const first=await send({action:'sync'});
  expect(first.items.find(item=>item.issue==='42')).toMatchObject({decision:'accepted'});
  await send({action:'sync'});
  expect(next.cp.store.database.all('SELECT issue,round FROM intake_claims')).toEqual([{issue:'42',round:1}]);
});

it('keeps an explicit unlimited grant after restart without replaying history or bypassing a later pause',async()=>{
  const {feed,configure,employee,send,restart,read}=await fixture();
  const original=await configure();
  const recorded=original.items.find(item=>item.issue==='12')!.taskId;
  expect(recorded).toBeTruthy();
  const enabled=await send({action:'configure',expectedVersion:original.version,includeExisting:false,
    rule:{employeeId:employee.id,mode:'auto',dailyLimit:'unlimited',expiresAt:iso(3600000)}});
  const {scheduler,cp}=await restart();
  const now=iso();
  feed([{}, {issue:'30'}, {issue:'31',createdAt:now,updatedAt:now}, {issue:'32',createdAt:now,updatedAt:now}]);
  await scheduler.tick(new Date());
  await vi.waitFor(()=>expect(cp.store.database.all('SELECT issue FROM intake_claims ORDER BY issue'))
    .toEqual([{issue:'12'},{issue:'31'},{issue:'32'}]),{timeout:10000});
  const current=await read();
  expect(current.rule).toEqual(enabled.rule);
  expect(current.items.find(item=>item.issue==='12')?.taskId).toBe(recorded);
  expect(current.items.find(item=>item.issue==='30')?.decision).toBe('pending');
  await send({action:'pause',expectedVersion:current.version});
  feed([{issue:'33',createdAt:now,updatedAt:now}]);
  await scheduler.tick(new Date(Date.now()+90000));
  expect(cp.store.database.all('SELECT issue FROM intake_claims')).toHaveLength(3);
});

it('charges the daily limit once, guards SHA and branch approval, reconciles a lost write response without reposting', async () => {
  const {feed,configure,send,gateway,post,sha,branches,cp,server} = await fixture();
  const provider=Object.assign(server.sandboxProvider,{supportsShallowImport:true});
  const imports=vi.spyOn(provider,'importBundle');
  feed([{}, {issue:'17',priority:'P2'}]);
  const view = await configure();
  const accepted = view.items.find(i=>i.issue==='12')!;
  expect(accepted).toMatchObject({decision:'accepted',branchEligible:true});
  expect(imports).toHaveBeenCalledWith(expect.any(String),expect.any(String),expect.any(String),sha,sha);
  expect(view.items.find(i=>i.issue==='17')?.decision).toBe('waiting');
  expect(cp.store.database.all('SELECT * FROM card_analysis_tasks')).toHaveLength(1);
  expect(gateway.create).not.toHaveBeenCalled();
  const preview = (await send({action:'prepare_branch',issue:'12',expectedVersion:accepted.version})).items.find(i=>i.issue==='12')!;
  const approve = {action:'create_branch',issue:'12',expectedVersion:preview.version,branch:preview.branch!.branch,expectedSha:sha};
  expect((await post({...approve,expectedSha:'b'.repeat(40)})).statusCode).not.toBe(200);
  expect((await post({...approve,branch:'main'})).statusCode).not.toBe(200);
  expect(gateway.create).not.toHaveBeenCalled();
  gateway.create.mockImplementationOnce(async (_,authorize) => { await authorize(); throw new Error('timeout'); });
  const unknown = (await send(approve)).items.find(i=>i.issue==='12')!;
  expect(unknown.branch?.state).toBe('unknown');
  await post(approve);
  branches.set(approve.branch,sha);
  const result = await send({action:'reconcile',issue:'12',expectedVersion:unknown.version});
  expect(result.items.find(i=>i.issue==='12')?.branch?.state).toBe('confirmed');
  expect(gateway.create).toHaveBeenCalledTimes(1);
});

it('stops a pending automatic pickup across restarts and rechecks the backlog once on resume',async () => {
  const {post,read,send,configure,feed,gateway,sha,restart} = await fixture();
  const stop = {action:'set_auto',enabled:false,expectedVersion:1,expectedSwitch:null};
  gateway.head.mockImplementationOnce(async () => { await send(stop); return sha; });
  const paused = await configure();
  expect(paused.autoSwitch?.enabled).toBe(false);
  expect(paused.items.find(i=>i.issue==='12')).toMatchObject({decision:'waiting',taskId:null});
  const {cp}=await restart();
  feed([{},{issue:'33'}]);
  const waiting=await send({action:'sync'});
  expect(waiting.items.find(i=>i.issue==='33')).toMatchObject({decision:'waiting',taskId:null});
  expect((await post({...stop,enabled:true})).statusCode).not.toBe(200);
  expect(cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
  const resumed=await send({...stop,enabled:true,expectedSwitch:paused.autoSwitch!.revision});
  expect(resumed.autoSwitch?.enabled).toBe(true);
  expect(resumed.version).toBe(paused.version);
  expect(resumed.rule).toEqual(paused.rule);
  await send({action:'sync'});
  expect((await read()).items.filter(i=>i.decision==='accepted')).toHaveLength(1);
  expect(cp.store.database.all('SELECT issue FROM intake_claims')).toHaveLength(1);
});

it('stops after a pause during a remote lookup and never accepts an expired snapshot',async () => {
  const {post,read,send,configure,feed,gateway,sha,cp} = await fixture();
  const item = (await configure('confirm')).items.find(i=>i.issue==='12')!;
  gateway.head.mockImplementationOnce(async () => { await send({action:'pause',expectedVersion:1}); return sha; });
  expect((await post({action:'accept',issue:'12',expectedVersion:item.version})).statusCode).not.toBe(200);
  expect((await read()).rule?.mode).toBe('off');
  feed([{}],iso(-3600000));
  expect((await configure('auto',true,2)).problem).toContain('快照');
  expect(cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
});
it('extracts visible issue fields, ignores comments as authority and never trusts a different project or stale detail',async () => {
  const { profile,configure,send,cp } = await fixture();
  const scope = profile.galaxy;
  const captureAt = Date.now();
  const clock = new Date(captureAt-3000).toISOString().replace('T',' ').slice(0,19);
  const input = { url:origin+'/projectInfo/issue/7/22',offset:0,
    text:['#22','复制链接','检查目录','状态: 新建解决结果: 未修复','创建于 '+clock,
      '关联需求:','91-应用','描述：','经办人 : 其他人 · stranger','附件：','上传','问题动态',clock,
      '发布','发现方式 : 手工','优先级 : ','P1','经办人 : ','负责人 · reader','解决人 : ','无'].join('\n') };
  expect(visibleDetail(scope,{...input,url:input.url.replace('/7/','/77/')})).toBeUndefined();
  expect(visibleDetail(scope,{...input,url:input.url+'9'})).toBeUndefined();
  expect(visibleDetail(scope,{...input,text:input.text.replace('负责人 · reader','其他人 · stranger')} )?.assignee).toBeNull();
  expect(capture(scope,[input],captureAt)).toEqual(['22']);
  const item = (await configure('observe')).items.find(i=>i.issue==='22')!;
  expect(item).toMatchObject({decision:'observed',verified:true,assigned:true,title:'检查目录'});
  expect((await send({action:'sync'})).items.find(i=>i.issue==='22')?.version).toBe(item.version);
  expect(cp.store.database.all('SELECT * FROM tasks')).toHaveLength(0);
});

it('keeps the P1 intake private, creates one delegated operation and stops a queued task after revocation',async () => {
  const initial = openPair();
  const {dir} = initial;
  let stopped = false;
  cleanups.push(async()=>{ if (!stopped) await initial.server.release(); removeTestDir(dir); });
  await initial.server.ready;
  const alice = await initial.signIn('alice');
  const reg = await alice.write('POST','/projects',{requestId:'galaxy-p',name:'项目',
    repoPath:initial.server.cp.store.mustProject('prj_demo').repo_path,codeHostKind:'fake',firstOwner:{issuer,sub:'alice'}},'p');
  const projectId = reg.json().project.id;
  const path = '/projects/'+projectId;
  const staff = await alice.write('POST','/employees',{requestId:'hire',name:'小审',responsibility:'分析',
    skills:['review'],projectIds:[projectId],templateId:'review-engineer'},'hire');
  expect(staff.statusCode,staff.body).toBe(201);
  const consent = { expectedVersion:(await alice.read('/projects')).json().projects[0].version,allowed:true,acknowledgeUpload:true };
  expect((await alice.write('POST',path+'/cloud',consent,'consent')).statusCode).toBe(200);
  const snapshotFile = join(dir,'galaxy.json');
  writeFileSync(snapshotFile,JSON.stringify({origin,project,capturedAt:iso(),issues:[issue]}),{mode:0o600});
  const profile = IntakeProfile.parse({projectId,owner:{kind:'user',issuer,subjectId:alice.userId},
    galaxy:{origin,project,assignee,requirement,snapshotFile}});
  await initial.server.release(); stopped=true;
  let start: P1HttpOptions['start'];
  const second = openPair(undefined,{dir,backgroundTasks:false,intake:{profiles:[profile]},configure:o=>{ start=o.start; }});
  cleanups.push(async()=>second.server.release());
  await second.server.ready;
  const owner = await second.signIn('alice'),other = await second.signIn('bob');
  const endpoint=path+'/intake';
  const view=await owner.read(endpoint);
  expect(view.statusCode,view.body).toBe(200);
  expect((await other.read(endpoint)).statusCode).not.toBe(200);
  const db=second.server.cp.store.database;
  const rule={mode:'auto',employeeId:view.json().employees[0].id,dailyLimit:1,expiresAt:iso(3600000)};
  const configured=await owner.write('POST',endpoint,{action:'configure',rule,expectedVersion:0,includeExisting:true},'grant');
  expect(configured.statusCode,configured.body).toBe(200);
  expect(configured.json().items[0],configured.body).toMatchObject({decision:'accepted'});
  expect(db.all('SELECT state,actor_id FROM p1_start_operations')).toEqual([{state:'queued',actor_id:alice.userId}]);
  expect(db.all("SELECT * FROM intake_events WHERE kind='employee.auto_claim'")).toHaveLength(1);
  db.run('DELETE FROM p1_project_members WHERE user_id=? AND project_id=?',alice.userId,projectId);
  await start!.drain();
  expect(db.get('SELECT state FROM p1_start_operations')).toMatchObject({state:'failed'});
  expect((await owner.read(endpoint)).statusCode).not.toBe(200);
});
it('discovers a later snapshot on scheduler recovery, deduplicates hints and only opens a new round after resolution',async () => {
  const { configure,feed,read,server,cp,send,post } = await fixture();
  feed([]);
  await configure('auto',true);
  await send({action:'links',text:links});
  feed([{}]);
  await server.scheduler.tick(new Date(Date.now()+90000));
  await vi.waitFor(async()=>expect((await read()).items.find(i=>i.issue==='12')?.decision).toBe('accepted'));
  await send({action:'links',text:links});
  const db=cp.store.database;
  expect(db.all('SELECT * FROM tasks')).toHaveLength(1);
  feed([{status:'已解决',resolution:'修复',updatedAt:iso(-3000)}]);
  const closed=await send({action:'sync'});
  expect(closed.items.find(i=>i.issue==='12')).toMatchObject({status:'resolved',round:1,verified:true,branchEligible:false});
  feed([{status:'重新打开',updatedAt:iso(-1000)}]);
  const reopened=await send({action:'sync'});
  const next=reopened.items.find(i=>i.issue==='12')!;
  expect(next).toMatchObject({status:'reopened',verified:true});
  expect(next).toMatchObject({round:2,taskId:null,decision:'waiting'});
  expect(db.all('SELECT * FROM intake_claims')).toHaveLength(1);
  feed([{status:'新建',updatedAt:iso(-5000)}]);
  const failed=await post({action:'sync'});
  expect(failed.statusCode).not.toBe(200);
  const stale=await read();
  expect(stale.problem).toContain('快照');
  expect(stale.items.find(i=>i.issue==='12')).toMatchObject({round:2,verified:false});
});

it('records only project-scoped hints from authenticated WPS turns, not the private message or a task draft',async()=>{
  const { alice,actor,input,options,cp,projectId,run,tasks }=await openWpsPair();
  const dir=mkdtempSync(join(tmpdir(),'rd-wps-intake-'));
  cleanups.push(async()=>removeTestDir(dir));
  const snapshotFile=join(dir,'feed.json');
  writeFileSync(snapshotFile,JSON.stringify({origin,project,capturedAt:iso(),issues:[]}),{mode:0o600});
  const profile=IntakeProfile.parse({projectId,owner:{kind:'user',issuer,subjectId:alice.userId},
    galaxy:{origin,project,requirement,assignee,snapshotFile}});
  const intake=new ProjectIntake(profile,{ cp,home:dir,p1:options });
  const { body:{employee} }=await cp.createEmployee({requestId:'staff',templateId:'architect',name:'分析员',
    skills:['observe'],responsibility:'分析',projectIds:[projectId]},'staff');
  const viewer={actor:profile.owner,active:()=>true};
  await intake.command(viewer,{action:'configure',expectedVersion:0,
    rule:{employeeId:employee.id,dailyLimit:1,expiresAt:iso(60000),mode:'observe'},includeExisting:false});
  const conversation=new WpsConversation({...options,intake:new Map([[projectId,intake]])});
  const turn={...input('private phrase '+links),caller:actor(alice.userId)};
  const first=await conversation.handle(turn);
  expect(first[0]?.text).toContain('3 条 Galaxy');
  expect(await conversation.handle(turn)).toEqual(first);
  expect(intake.inspect(viewer).items).toHaveLength(2);
  expect(intake.db.all("SELECT * FROM intake_events WHERE kind='wps'")).toHaveLength(3);
  expect(JSON.stringify(intake.db.all('SELECT * FROM intake_events'))).not.toContain('private phrase');
  expect(run).not.toHaveBeenCalled();
  expect(tasks()).toHaveLength(0);
  await expect(conversation.handle({...turn,active:()=>false})).rejects.toThrow();
  expect(intake.wps(input('').caller,'different',links,()=>true)).toBe(0);
  const question='请问这张卡跟哪个项目有关？ '+origin+'/projectInfo/issue/7/12';
  const answer=await conversation.handle({...input(question),caller:actor(alice.userId)});
  expect(answer).toEqual([{target:'user',text:'回复 '+question}]);
  expect(tasks()).toHaveLength(0);
});
it('does not refresh an expired issue by keeping another tab fresh in the same snapshot',async () => {
  const { feed,configure,post,send,cp }=await fixture();
  const now=Date.now();
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  try {
    feed([{seenAt:iso(-895000)},{issue:'13',seenAt:iso()}]);
    const initial=await configure('confirm');
    const older=initial.items.find(i=>i.issue==='12')!;
    expect(older).toMatchObject({verified:true,decision:'pending'});
    clock.mockReturnValue(now+6000);
    const recent=await send({action:'sync'});
    expect(recent.capturedAt).toBe(initial.capturedAt);
    expect(recent.items.find(i=>i.issue==='12')).toMatchObject({verified:false,decision:'blocked'});
    expect(recent.items.find(i=>i.issue==='13')).toMatchObject({verified:true,decision:'pending'});
    const stale=await post({action:'accept',issue:'12',expectedVersion:older.version});
    expect(stale.statusCode).not.toBe(200);
    expect(cp.store.database.all('SELECT * FROM tasks')).toHaveLength(0);
  } finally { clock.mockRestore(); }
});

it('revokes the rule if an administrator removes the source and later restores it',async()=>{
  const {configure,feed,read,restart,post}=await fixture();
  feed([]);
  await configure('auto');
  await restart(false);
  feed([{}]);
  await restart();
  const restored=await read();
  expect(restored.rule).toBeNull();
  expect(restored.version).toBeGreaterThan(1);
  expect((await post({action:'sync'})).statusCode).not.toBe(200);
  expect((await read()).items).toHaveLength(0);
});

it('does not report a successful branch creation when a competing writer created the same ref before authorization',async()=>{
  const {configure,send,post,read,sha,branches,gateway}=await fixture();
  const accepted=(await configure()).items.find(i=>i.issue==='12')!;
  const preview=(await send({action:'prepare_branch',issue:'12',expectedVersion:accepted.version})).items.find(i=>i.issue==='12')!;
  const approval={action:'create_branch',issue:'12',expectedVersion:preview.version,branch:preview.branch!.branch,expectedSha:sha};
  gateway.create.mockImplementationOnce(async plan=>{
    branches.set(plan.branch,plan.sha);
    throw new Error('preflight_failed');
  });
  expect((await post(approval)).statusCode).not.toBe(200);
  const item=(await read()).items.find(i=>i.issue==='12')!;
  expect(item.branch?.state).toBe('preview');
  expect((await post({action:'reconcile',issue:'12',expectedVersion:item.version})).statusCode).not.toBe(200);
  expect(gateway.create).toHaveBeenCalledTimes(1);
});

it('records a mismatched remote SHA without retrying or offering to overwrite it',async()=>{
  const {configure,send,post,sha,branches,gateway}=await fixture();
  const accepted=(await configure()).items.find(i=>i.issue==='12')!;
  const preview=(await send({action:'prepare_branch',issue:'12',expectedVersion:accepted.version})).items.find(i=>i.issue==='12')!;
  gateway.create.mockImplementationOnce(async (plan,authorize)=>{
    await authorize();
    await authorize();
    branches.set(plan.branch,'c'.repeat(40));
  });
  const approval={action:'create_branch',issue:'12',expectedVersion:preview.version,branch:preview.branch!.branch,expectedSha:sha};
  const item=(await send(approval)).items.find(i=>i.issue==='12')!;
  expect(item.branch?.state).toBe('conflict');
  expect((await post({...approval,expectedVersion:item.version})).statusCode).not.toBe(200);
  expect(gateway.create).toHaveBeenCalledTimes(1);
});
const repairPaths = ['src/client/**','tests/form.test.mjs'];
const engineer = async (cp: Awaited<ReturnType<typeof fixture>>['cp']) => (await cp.createEmployee({
  requestId:'engineer',name:'研发',templateId:'fullstack-engineer',skills:['code','review'],
  responsibility:'分析并修复',projectIds:['prj_demo']},'engineer')).body.employee;
const repairCommand = (employeeId:string, paths = repairPaths) => ({ action:'configure',expectedVersion:0,
  rule:{employeeId,mode:'auto',expiresAt:iso(3600000),dailyLimit:1,repairPaths:paths}, includeExisting:true });

it('resumes a stopped, clean repair once with the original identity and acceptance time only after a fresh matching read',async()=>{
  const {profile,server,cp,sha,gateway,feed,send,restart}=await fixture(repairPaths);
  const employee=await engineer(cp);
  const intake=new ProjectIntake(profile,{cp,home:server.dataDir,gateway,repairRuntime:true});
  const viewer={actor:{kind:'local' as const},active:()=>true};
  const rule={mode:'auto' as const,employeeId:employee.id,dailyLimit:'unlimited' as const,expiresAt:iso(360000),repairPaths};
  feed([{}],iso(-100000));
  const {issue:id,seenAt,updatedAt,...content}=readGalaxy(profile.galaxy).issues[0]!;
  const recovery={taskId:'tsk_1234abcd',cardId:'galaxy-'+'a'.repeat(48),acceptedAt:iso(-250000),
    baseSha:sha,failure:'runtime_model_upstream',deliveryVersion:0,clean:true,published:false};
  const item={issue:id,seenAt,updatedAt,round:1,assigned:true,status:'new',claim:'T-1011',ignored:false,digest:requestHash(content)};
  const proof={scope:transferScope(profile),armedAt:iso(-1000000),stoppedAt:iso(-60000)};
  for(const invalid of [{published:true},{clean:false},{deliveryVersion:1}])
    expect(()=>intake.takeOver(viewer,rule,{...proof,items:[{...item,recovery:{...recovery,...invalid}}]})).toThrow();
  intake.takeOver(viewer,rule,{...proof,items:[{...item,recovery}]});
  await intake.close();
  expect(cp.store.database.all('SELECT * FROM intake_claims')).toEqual([]);
  feed([{}]);
  expect((await send({action:'sync'})).items[0]).toMatchObject({decision:'accepted',taskId:recovery.taskId});
  const next=await restart();
  await send({action:'sync'});
  const db=next.cp.store.database;
  expect(db.all('SELECT issue,task_id,card_id,accepted_at FROM intake_claims')).toEqual([{
    issue:id,task_id:recovery.taskId,card_id:recovery.cardId,accepted_at:recovery.acceptedAt}]);
  expect(db.all("SELECT kind FROM intake_events WHERE kind IN ('claim.resumed','employee.auto_claim')")).toEqual([{kind:'claim.resumed'}]);
});

it('freezes the owner-selected repair scope, consumes a single claim and revokes it on pause',async()=>{
  const {send,cp,employee,post,read}=await fixture(repairPaths);
  const dev = await engineer(cp);
  expect((await post(repairCommand(employee.id))).json().error.code).toBe('forbidden');
  expect((await post(repairCommand(dev.id,['src/**']))).json().error.code).toBe('forbidden');
  expect((await read()).employees.find(e=>e.id===dev.id)?.canRepair).toBe(true);
  const view=await send(repairCommand(dev.id));
  const picked=view.items.find(i=>i.issue==='12')!;
  expect(picked).toMatchObject({decision:'accepted',branchEligible:false});
  const task=cp.store.mustTask(picked.taskId!);
  expect(task).toMatchObject({work_kind:'code',task_kind:'coding',employee_id:dev.id});
  expect(isDiffOnlyCard(task)).toBe(true);
  const role=taskPosition(cp.store,task);
  expect(role).toMatchObject({writablePaths:repairPaths,ceiling:['read_code','edit_code','run_tests']});
  expect(()=>assertPositionPaths(role,['src/client/page.mjs'])).not.toThrow();
  expect(()=>assertPositionPaths(role,['src/server/page.mjs'])).toThrow();
  const db=cp.store.database;
  const source=JSON.parse(task.source_ref_json);
  source.intakeRef.repairPaths=['src/**'];
  expect(()=>assertIntakeTask(db,{...task,source_ref_json:JSON.stringify(source)})).toThrow();
  await send({action:'sync'});
  expect(db.all('SELECT * FROM intake_claims')).toHaveLength(1);
  expect(()=>assertIntakeTask(db,task)).not.toThrow();
  const off=await send({action:'set_auto',expectedVersion:view.version,expectedSwitch:null,enabled:false});
  expect(off.autoSwitch?.enabled).toBe(false);
  expect(()=>assertIntakeTask(db,task)).not.toThrow();
  await send({action:'pause',expectedVersion:view.version});
  expect(()=>assertIntakeTask(db,task)).toThrow();
});

it('refuses an automatic repair grant with no model, no profile limit or a repository-wide wildcard', async()=>{
  for (const [paths,withModel] of [[repairPaths,false],[undefined,true]] as const) {
    const {post,cp}=await fixture(paths,withModel);
    const dev=await engineer(cp);
    expect((await post(repairCommand(dev.id))).json().error.code).toBe('forbidden');
  }
  expect(IntakeProfile.shape.repairPaths.safeParse(['**']).success).toBe(false);
});
