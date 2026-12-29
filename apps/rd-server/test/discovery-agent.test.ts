import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { migrateAuth } from '../src/auth/repository';
import type { ControlPlane } from '../src/control-plane';
import { openDatabase, type Db } from '../src/db';
import { openChatDatabase } from '../src/chat/service';
import { GlobalDiscovery } from '../src/discovery/agent';
import { migrateProjectAccess, SqliteProjectAccess } from '../src/p1/project-access';
import { Store } from '../src/store';
import type { CardSource } from '../src/chat/task-start';
import { githubConnectorActor } from '../src/repositories/github-connector';
import { assertP1DiscoveryRead, assertP1StartEnvironment, assertP1WorkEnvironment } from '../src/control-plane/authority';
import type { ControlPlaneDeps } from '../src/control-plane/deps';
import { ensureEmployeeProjectPermissions } from '../src/p1/employee-project-permissions';
import { grantHash } from '../src/intake/claims';
import * as git from '../src/git';

const actor={kind:'user',issuer:'https://auth.example.invalid',subjectId:'owner'} as const;
const start={action:'start',expectedVersion:0,cadence:'daily',focus:''} as const;
let db:Db, chat:Db, cp:ControlPlane, agent:GlobalDiscovery;
const evidence=['S1','S2'];
const plan={topics:['desktop','automation'],assignments:['product','engineering','research'].map(role=>({role,question:'哪些项目可以共享能力'})),selections:[]};
const answer=vi.fn(async (system:string, _text:string) => {
  if (system.includes('无需等待')) return JSON.stringify(plan);
  if (system.includes('你负责产品')) return JSON.stringify({candidates:[{title:'验收等待',hypothesis:'评审积压',evidence}]});
  if (system.includes('独立反方')) return JSON.stringify({checks:[{candidate:'C1',keep:true,reason:'只观察了一个窗口'}]});
  if (system.includes('独立决定')) return JSON.stringify({summary:'建议验证',ideas:[{candidate:'C1',kind:'opportunity',priority:'medium',
    horizon:'next',title:'验收等待',observation:'跨项目有待验收项',impact:'等待周期',proposal:'试验入口',experiment:'对比前后',measure:'等待时长',evidence}]});
  return '{"candidates":[]}';
});
function open() {
  return new GlobalDiscovery(chat,cp,{simulated:false,run:(_,system,text)=>answer(system,text)},'',
    new SqliteProjectAccess(db),async()=>({signals:[],gaps:['公开资料不可用']}));
}
beforeEach(()=>{
  answer.mockClear();
  db=openDatabase(':memory:');
  chat=openChatDatabase(':memory:');
  cp={store:new Store(db)} as ControlPlane;
  db.tx(()=>{migrateAuth(db);migrateProjectAccess(db);});
  db.run("INSERT INTO auth_users VALUES(?,?,?,'Owner')",actor.subjectId,actor.issuer,actor.subjectId);
  for (const id of ['a','b','unrelated']) {
    db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
      VALUES(?,?,'local://fixture','main','/fixture','[]','[]')`,id,id);
    db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,?)",id,actor.subjectId,id==='unrelated'?'viewer':'owner');
    db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at,delivery_version)
      VALUES(?,?,?,'private goal','emp',?,'review',?,?,'{}',?,?,1)`,id,'T-'+id.charCodeAt(0),id,id,id,id,new Date().toISOString(),new Date().toISOString());
  }
  agent=open();
});
afterEach(async()=>{await agent.close();chat.raw.close();db.raw.close();});
const view=()=>agent.view(actor);
const completed=()=>vi.waitFor(()=>expect(view().phase).toBe('completed'),{interval:5});
function reader() {
  db.run(`INSERT INTO employees(id,name,template_id,active_revision_id,state,caps_json,skills_json,created_at,updated_at)
    VALUES('emp','X','fullstack-engineer','rev','ready','[]','["review"]','now','now')`);
  cp.store.bindEmployeeProject('emp','a');
  ensureEmployeeProjectPermissions(db);
}

it('allows the GitHub read connector only for confirmed latest-branch analysis with current project access', () => {
  reader();
  const row = { source: 'github-app', actor: githubConnectorActor, repository: 'org/repo', remote: 'https://github.com/org/repo.git' };
  const deps = {store:cp.store, state:{p1Active:true}, runtime:{id:'dsh'}, workspace:{dataDir:''},
    sandboxProvider:{id:'pod', health:()=>({available:true})},
    repositoryConnections:{connection:()=>row, connected:()=>undefined, requireRead:()=>undefined, intakePublisher:()=>undefined, githubPublisher:()=>{throw Error('no publisher');}}} as unknown as ControlPlaneDeps;
  const project = {...cp.store.mustProject('a'), gitlab_id:row.repository, settings_json:JSON.stringify({
    cloudAllowed:true, remoteProjectRef:row.repository, codeHostKind:'github'})};
  const source: CardSource = {cardId:'card', stage:'analysis', latestBranch:true, startedBy:{kind:'local'}, title:'读取最新主分支',
    designEmployeeId:'emp', buildEmployeeId:null, reviewEmployeeId:null, acceptance:[]};
  const read = () => assertP1WorkEnvironment(deps,project,'emp','analysis',source);
  const remote = vi.spyOn(git,'git').mockReturnValue({status:0,stdout:row.remote,stderr:''});
  try {
    expect(read).not.toThrow();
    expect(()=>assertP1WorkEnvironment(deps,project,'emp','code',source)).toThrow('no publisher');
    expect(()=>assertP1WorkEnvironment(deps,project,'emp','analysis',{...source,latestBranch:undefined})).toThrow('no publisher');
    remote.mockReturnValueOnce({status:0,stdout:'other',stderr:''});
    expect(read).toThrow('不匹配');
    db.run('UPDATE employee_project_permissions SET can_read=0');
    expect(read).toThrow('未获准');
  } finally { remote.mockRestore(); }
});

it('checks cloud admission, original EzOne repository and read permission independently of publishing',()=>{
  reader();
  const row={source:'ezone-token',actor:'service',repository:'org/repo',remote:'https://example.invalid/org/repo.git'};
  const deps={store:cp.store,state:{p1Active:true},runtime:{id:'dsh'},workspace:{dataDir:''},
    sandboxProvider:{id:'pod',health:()=>({available:true})},
    repositoryConnections:{connection:()=>row, connected:()=>undefined, requireRead:()=>undefined,intakePublisher:()=>({mode:'ezone'})}} as unknown as ControlPlaneDeps;
  const project={...cp.store.mustProject('a'),gitlab_id:row.repository};
  const read=()=>assertP1DiscoveryRead(deps,project,'emp');
  expect(read).toThrow(/云端沙箱/);
  project.settings_json=JSON.stringify({cloudAllowed:true,remoteProjectRef:row.repository});
  const remote=vi.spyOn(git,'git').mockReturnValue({status:0,stdout:row.remote,stderr:''});
  try {
    expect(read).not.toThrow();
    expect(()=>assertP1StartEnvironment(deps,project)).toThrow(/Galaxy/);
    remote.mockReturnValueOnce({status:0,stdout:'other',stderr:''});
    expect(read).toThrow();
    db.run('UPDATE employee_project_permissions SET can_read=0');
    expect(read).toThrow();
  } finally { remote.mockRestore(); }
});

it('hides a stale Galaxy report without deleting it, then drops it when the reader is revoked',async()=>{
  reader();
  const future='2099-01-01T00:00:00.000Z';
  const rule={mode:'observe',employeeId:'emp',dailyLimit:1,expiresAt:future};
  db.run(`INSERT INTO intake_bindings(id,project_id,profile_hash,owner_json,rule_json,grant_hash,captured_at,valid_until,enabled,version)
    VALUES('binding','a','h',?,?,?,'now',?,1,2)`,JSON.stringify(actor),JSON.stringify(rule),grantHash(db,'a',actor,'emp'),future);
  db.run(`INSERT INTO intake_items(binding,issue,round,version,detail_json,captured_at,decision,reason,updated_at)
    VALUES('binding','12',1,1,?,'now','observed','','now')`,JSON.stringify({status:'new',title:'历史证据'}));
  const scope = vi.fn(async()=>{throw Error('unavailable');});
  cp.explorationScope=scope;
  agent.command(actor,start);
  await completed();
  const report=view().reports[0]!;
  expect(report.signals.some(s=>s.kind==='galaxy')).toBe(true);
  const next=view().nextCheckAt;
  db.run("UPDATE intake_bindings SET problem='temporary',valid_until=NULL");
  expect(view()).toMatchObject({reports:[],nextCheckAt:next});
  db.run("UPDATE intake_bindings SET problem=NULL,valid_until=?",future);
  expect(view().reports[0]?.id).toBe(report.id);
  db.run('UPDATE employee_project_permissions SET can_read=0');
  expect(view().reports).toEqual([]);
  agent.command(actor,{...start,expectedVersion:view().version});
  await completed();
  expect(scope).toHaveBeenCalledTimes(1);
});
it('collects once per owner, persists the native journal and rechecks on schedule after restarting',async()=>{
  expect(view().projects.map(x=>x.id)).toEqual(['a','b']);
  expect(agent.available({kind:'local'})).toBe(false);
  expect(answer).not.toHaveBeenCalled();
  agent.command(actor,start);
  expect(()=>agent.command(actor,start)).toThrow();
  await completed();
  const first=view(),r=first.reports[0]!;
  expect(r.team.map(s=>s.state)).toEqual(Array(6).fill('done'));
  expect(r.gaps).toContain('公开资料不可用');
  expect(chat.get('SELECT count(*) AS n FROM discovery_journal')).toEqual({n:19});
  expect(JSON.stringify(answer.mock.calls)).not.toMatch(/private goal|unrelated/);
  expect(answer).toHaveBeenCalledTimes(6);
  agent.command(actor,{action:'decide',expectedVersion:first.version,reportId:r.id,ideaId:r.ideas[0]!.id,verdict:'watch',reason:'再看一版'});
  expect(view().reports[0]?.ideas[0]?.decision?.verdict).toBe('watch');
  await agent.close();
  agent=open();
  agent.tick(Date.parse(first.nextCheckAt!));
  agent.tick(Date.parse(first.nextCheckAt!));
  await completed();
  expect(view().reports.map(x=>x.trigger)).toEqual(['schedule','manual']);
  expect(answer).toHaveBeenCalledTimes(12);
  expect(answer.mock.calls[6]?.[1]).toContain('再看一版');
  expect(db.get('SELECT count(*) AS n FROM tasks')).toEqual({n:3});
});
it('hides the whole private report when access narrows and accepts a fresh mandate on the remaining project',async()=>{
  agent.command(actor,start);
  await completed();
  db.run("UPDATE p1_project_members SET role='viewer' WHERE project_id='b'");
  expect(view().reports).toEqual([]);
  expect(view().projects).toEqual([{id:'a',name:'a'}]);
  expect(chat.get('SELECT COUNT(*) AS n FROM discovery_journal')).toEqual({n:0});
  const reset=view();
  expect(reset.phase).toBe('idle');
  expect(()=>agent.command(actor,{...start,expectedVersion:reset.version})).not.toThrow();
  await completed();
  expect(view().reports[0]?.projects).toHaveLength(1);
});
it('prevents a returning model from publishing or restarting a paused round',async()=>{
  let finish!:(text:string)=>void;
  answer.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  agent.command(actor,start);
  await vi.waitFor(()=>expect(answer).toHaveBeenCalledTimes(1),{interval:5});
  agent.command(actor,{action:'pause',expectedVersion:view().version});
  finish(JSON.stringify(plan));
  await agent.close();
  agent=open();
  agent.tick(Date.now()+86400000);
  expect(view()).toMatchObject({phase:'paused',reports:[],nextCheckAt:null});
  expect(answer).toHaveBeenCalledTimes(1);
});
it('drops evidence when an owner loses access during a model call',async()=>{
  answer.mockImplementationOnce(async()=>{
    db.run("DELETE FROM p1_project_members WHERE project_id='a'");
    return JSON.stringify(plan);
  });
  agent.command(actor,start);
  await vi.waitFor(()=>expect(view().phase).toBe('idle'),{interval:5});
  expect(view().reports).toEqual([]);
  expect(answer).toHaveBeenCalledTimes(1);
});
it('pauses a crashed in-progress round, and a one-time check has no automatic redo',async()=>{
  agent.command(actor,{...start,cadence:'once'});
  await completed();
  expect(view().nextCheckAt).toBeNull();
  await agent.close();
  chat.run("UPDATE global_discovery SET due=-1, data=json_set(data,'$.phase','researching')");
  agent=open();
  agent.tick(Date.now()+86400000);
  expect(view()).toMatchObject({phase:'paused',nextCheckAt:null});
  expect(view().reports).toHaveLength(1);
  expect(answer).toHaveBeenCalledTimes(6);
});
