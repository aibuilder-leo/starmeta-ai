import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { migrateAuth } from '../src/auth/repository';
import type { ControlPlane } from '../src/control-plane';
import { openDatabase, type Db } from '../src/db';
import { openChatDatabase } from '../src/chat/service';
import { GlobalDiscovery } from '../src/discovery/agent';
import { migrateProjectAccess, SqliteProjectAccess } from '../src/p1/project-access';
import { Store } from '../src/store';

const actor={kind:'user',issuer:'https://auth.example.invalid',subjectId:'owner'} as const;
const start={action:'start',expectedVersion:0,cadence:'daily',focus:''} as const;
let db:Db, chat:Db, cp:ControlPlane, agent:GlobalDiscovery;
const evidence=['S1','S2'];
const plan={topics:['desktop','automation'],questions:['哪些项目可以共享能力'],selections:[]};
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
