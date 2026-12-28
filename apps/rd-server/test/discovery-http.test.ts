import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiscoveryReport, DiscoveryView } from '@starmeta-ai/contracts/rd';
import { GlobalDiscovery } from '../src/discovery/agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH_LOGIN_COOKIE, AUTH_SESSION_COOKIE, createAuthService } from '../src/auth';
import { openServer, type OpenedServer } from '../src/boot';
import { DshChatRuntime } from '../src/chat/runtime';
import { DshCodingRuntime } from '../src/dsh-coding';
import { P1PreviewWorkbench } from '../src/p1/preview-workbench';
import { createWritableP1 } from '../src/p1/writable';
import { removeTestDir } from './helpers';

const origin = 'https://starmate.example.test';
const issuer = 'https://auth.example.test';
const root = '/rd-api/api';
const path = root + '/discovery';
const returnTo = '/#/v3/explore';
const config = { baseUrl: 'https://unused.invalid', model: 'unused' };
let dir: string;
let server: OpenedServer | undefined;

beforeEach(()=>{
  dir = mkdtempSync(join(tmpdir(),'starmate-discovery-'));
  vi.stubEnv('STARMATE_COLLABORATION','1');
  vi.stubEnv('STARMATE_PERSONAL_AGENT',undefined);
  vi.stubEnv('STARMATE_GLOBAL_DISCOVERY',undefined);
  vi.stubEnv('STARMATE_EXPLORATION_FEEDS',undefined);
});
afterEach(async ()=>{
  await server?.release();
  server = undefined;
  removeTestDir(dir);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(mode: 'company'|'preview'|'local'|'proxy'|'fake') {
  const company = createWritableP1(dir,{
    redirectUri:new URL(root+'/auth/callback',origin), platformAdmins:[],
    existingProjectOwners:[{projectId:'prj_demo',issuer,sub:'owner'}],
    auth: repository=>createAuthService({repository, publicOrigin:origin,
      challengeKeys:{activeId:'test',keys:{test:randomBytes(32)}},
      csrfKeys:{activeId:'test',keys:{test:randomBytes(32)}},
      oidc:{
        async authorize({state}) { return issuer+'/authorize?'+new URLSearchParams({state}); },
        async exchange({url}) {
          const sub = url.searchParams.get('code')!;
          return {issuer,sub,displayName:sub,expiresAt:Date.now()+3600000};
        },
      },
    }),
  });
  server = openServer(dir,{
    intake:{profiles:[]}, backgroundTasks:false, trustProxyUser:mode==='proxy',
    ...(mode==='fake' ? {} : {runtime:new DshCodingRuntime(config), chatRuntime:new DshChatRuntime(dir,config)}),
    p1:mode==='company' ? company : mode==='preview' ? {
      ...company, http(db,cp) {
        const at = new Date().toISOString();
        return {...company.http(db,cp),preview:{preparedAt:at,sourceModifiedAt:at,workbench:new P1PreviewWorkbench(db)}};
      },
    } : undefined,
  });
  await server.ready;
  const {app,scheduler} = server;
  async function login(sub:string) {
    const login = await app.inject({url:root+'/auth/login?'+new URLSearchParams({returnTo})});
    expect(login.statusCode).toBe(303);
    const state = new URL(login.headers.location!).searchParams.get('state')!;
    const transaction = login.cookies.find(c=>c.name===AUTH_LOGIN_COOKIE)!;
    const callback = await app.inject({url:root+'/auth/callback?'+new URLSearchParams({state,code:sub}),
      headers:{cookie:AUTH_LOGIN_COOKIE+'='+transaction.value}});
    expect(callback.statusCode).toBe(303);
    expect(callback.headers.location).toBe(returnTo);
    const cookie = AUTH_SESSION_COOKIE+'='+callback.cookies.find(c=>c.name===AUTH_SESSION_COOKIE)!.value;
    const me = await app.inject({url:root+'/auth/me',headers:{cookie}});
    expect(me.statusCode).toBe(200);
    return {cookie,origin,'x-csrf-token':me.json<{csrfToken:string}>().csrfToken};
  }
  return {app,login,scheduler};
}

describe('global discovery HTTP',()=>{
  it('rechecks the cited project and restores the original private draft from a fresh read',async()=>{
    const {app}=await fixture('local');
    const headers={authorization:'Bearer dev-session'};
    const post=(url:string,payload:object)=>app.inject({method:'POST',url:root+url,headers,payload});
    const get=async()=>DiscoveryView.parse((await app.inject({url:path,headers})).json());
    const view=await get();
    const projectId='prj_demo',at=new Date().toISOString();
    const discovery={ideaId:crypto.randomUUID(),reportId:crypto.randomUUID()};
    const report=DiscoveryReport.parse({id:discovery.reportId,createdAt:at,trigger:'manual',summary:'检查重试',
      projects:[{id:projectId,name:'示例'}],team:[],gaps:[],
      signals:[{id:'S1',kind:'task',projectId,ref:'T-1',title:'导入重试',detail:'观察记录'},
        {id:'S2',kind:'review',projectId,ref:'T-2',title:'校验',detail:'有待复核'}],
      ideas:[{id:discovery.ideaId,kind:'problem',priority:'high',horizon:'now',title:'重复导入',observation:'重试',
        proposal:'回归验证',impact:'产生重复行',counterpoint:'界面重复',experiment:'重试',measure:'零新增',
        evidence:['S1','S2'],decision:{verdict:'adopt',at}}]});
    vi.spyOn(GlobalDiscovery.prototype,'view').mockReturnValue({...view,phase:'completed',reports:[report],actionableReportId:report.id});
    const current=vi.spyOn(GlobalDiscovery.prototype,'currentReport').mockReturnValue(report);
    vi.spyOn(DshChatRuntime.prototype,'run').mockImplementation(async input=>{input.emit('{}');});
    const original={projectId,discovery};
    expect((await post('/chats',{projectId,discovery:{...discovery,ideaId:crypto.randomUUID()}})).statusCode).toBe(409);
    const created=await post('/chats',original);
    expect(created.statusCode).toBe(201);
    const chatId=created.json().id;
    expect((await get()).links).toBeUndefined();
    const draft=await post('/chats/'+chatId+'/task-card',{requestId:'one',text:'隔离的任务草稿'});
    expect(draft.statusCode).toBe(202);
    expect((await get()).links).toEqual([{...discovery,projectId,kind:'card',state:'paused',chatId}]);
    expect((await post('/chats',original)).statusCode).toBe(409);
    current.mockReturnValue(undefined);
    expect((await post('/chats',original)).statusCode).toBe(409);
  });

  it('runs a complete owner-authorized check through boot, retaining history without a write to the project',async()=>{
    vi.stubEnv('STARMATE_DISCOVERY_SNAPSHOT_FILE','');
    const {app,login}=await fixture('company');
    const owner=await login('owner');
    const db=server!.cp.store.database;
    const at=new Date().toISOString();
    db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at,delivery_version)
      VALUES('item','T-8788','反馈','内容','emp','prj_demo','review','sample','trace','{}',?,?,1)`,at,at);
    const previous=db.get('SELECT count(*) AS n FROM tasks');
    const mock=vi.spyOn(DshChatRuntime.prototype,'run').mockImplementation(async input=>{
      const {files,candidates}=JSON.parse(input.text);
      const result=files ? {topics:['desktop','evaluation'],assignments:['product','engineering','research'].map(role=>({role,question:'有什么新机会'})),selections:files.length?[{file:files[0][0],terms:['setup']}]:[]} :
        candidates ? input.system?.includes('"checks"') ? {checks:[]} : {summary:'材料不足',ideas:[]} : {candidates:[]};
      input.emit(JSON.stringify(result));
    });
    const started=await app.inject({method:'POST',url:path,headers:owner,payload:{action:'start',expectedVersion:0,cadence:'once'}});
    expect(started.statusCode).toBe(200);
    await vi.waitFor(async()=>{
      const response=await app.inject({url:path,headers:owner});
      const state=DiscoveryView.parse(response.json());
      expect(state.phase).toBe('completed');
      expect(state.reports[0]?.signals.some(s=>s.ref==='T-8788')).toBe(true);
      expect(state.nextCheckAt).toBeNull();
    },{timeout:10000});
    expect(mock).toHaveBeenCalledTimes(6);
    expect(db.get('SELECT count(*) AS n FROM tasks')).toEqual(previous);
  });

  it('keeps the signed-in owner’s report private, protects writes and rechecks sessions without project feeds',async ()=>{
    const {app,login} = await fixture('company');
    const unauthenticated = await app.inject({url:path});
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.headers.link).toContain('/rd-api/api/auth/login');
    const owner = await login('owner');
    const other = await login('other');
    const overview = (await app.inject({url:root+'/overview',headers:owner})).json();
    expect(overview.discovery).toBe(true);
    expect(overview.explorationProjectIds).toBeUndefined();
    expect((await app.inject({url:root+'/overview',headers:other})).json().discovery).toBeUndefined();
    const read = await app.inject({url:path,headers:owner});
    expect(read.statusCode).toBe(200);
    expect(read.headers['cache-control']).toBe('private, no-store');
    const view = DiscoveryView.parse(read.json());
    expect(view).toMatchObject({phase:'idle',projects:[{id:'prj_demo'}],reports:[]});
    expect((await app.inject({url:path,headers:other})).statusCode).toBe(404);
    // Exercise the version fence without starting a networked model round.
    const payload = {action:'start',cadence:'once',expectedVersion:view.version+1};
    const post = (headers:Record<string,string>,body:object=payload)=>app.inject({method:'POST',url:path,headers,payload:body});
    expect((await post({cookie:owner.cookie,origin})).statusCode).toBe(403);
    expect((await post({...owner,origin:'https://other.example.test'})).statusCode).toBe(403);
    expect((await post(other)).statusCode).toBe(404);
    expect((await post(owner,{...payload,actor:'other'})).statusCode).toBe(400);
    expect((await post(owner)).statusCode).toBe(409);
    expect((await app.inject({method:'POST',url:root+'/auth/logout',headers:owner})).statusCode).toBe(204);
    expect((await app.inject({url:path,headers:owner})).statusCode).toBe(401);
    expect((await post(owner)).statusCode).toBe(401);
  });

  it('requires the local bearer token and registers the scheduler only with real DSH support',async ()=>{
    const {app,scheduler} = await fixture('local');
    expect((await app.inject({url:path})).statusCode).toBe(401);
    const headers = {authorization:'Bearer dev-session'};
    expect((await app.inject({url:path,headers})).statusCode).toBe(200);
    expect((await app.inject({url:root+'/overview',headers})).json().discovery).toBe(true);
    expect(scheduler.heartbeats(Date.now(),Date.now())).toHaveProperty('globalDiscovery');
  });

  it.each(['preview','proxy','fake','disabled','no-personal'] as const)('disables the route, advertisement and schedule in %s mode',async mode=>{
    if (mode==='disabled') vi.stubEnv('STARMATE_GLOBAL_DISCOVERY','0');
    if (mode==='no-personal') vi.stubEnv('STARMATE_PERSONAL_AGENT','0');
    const {app,login,scheduler} = await fixture(mode==='disabled'||mode==='no-personal' ? 'local' : mode);
    const headers = mode==='preview' ? await login('owner') : {authorization:'Bearer dev-session'};
    expect((await app.inject({url:path,headers})).statusCode).toBe(404);
    const overview = await app.inject({url:root+'/overview',headers});
    expect(overview.statusCode).toBe(200);
    expect(overview.json().discovery).toBeUndefined();
    expect(scheduler.heartbeats(Date.now(),Date.now())).not.toHaveProperty('globalDiscovery');
  });
});
