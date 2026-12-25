import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrateAuth } from '../src/auth/repository';
import { ensureChangeRequestTable } from '../src/change-request-store';
import { openDatabase, type Db } from '../src/db';
import { internalScopeStamp, internalSignals } from '../src/discovery/internal';
import { grantHash } from '../src/intake/claims';
import { migrateP1FalsePass } from '../src/p1/false-pass';
import { migrateProjectAccess } from '../src/p1/project-access';
import { setGithubSource } from '../src/repositories/github-source';
import { Store } from '../src/store';

const past = '2025-01-02T03:04:05.000Z';
const until = '2099-01-01T00:00:00.000Z';
const actor = {kind:'user', issuer:'https://auth.example.invalid', subjectId:'owner-a'} as const;
let db: Db;
let store: Store;

function task(id:string, number:number, title:string, project='a') {
  db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at,delivery_version)
    VALUES(?,?,?,'private goal','emp',?,'done',?,?,'{}',?,?,1)`, id,'T-'+number,title,project,'branch-'+id,id,past,past);
}

function failedRun() {
  db.run(`INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,started_at,ended_at,end_reason)
    VALUES('r','x','w',1,'retry','failed',?,?,'private run')`,past,past);
}

function owner() {
  db.tx(()=>{migrateAuth(db);migrateProjectAccess(db);});
  db.run("INSERT INTO auth_users VALUES(?,?,?,'A')",actor.subjectId,actor.issuer,actor.subjectId);
  db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('a',?,'owner')",actor.subjectId);
}

function bindGitHub() {
  db.run("UPDATE projects SET settings_json=?,display_http_url='https://github.com/acme/repo' WHERE id='a'",
    JSON.stringify({codeHostKind:'github',remoteProjectRef:'acme/repo'}));
  db.run(`INSERT INTO repository_connections(project_id,actor,operation_key,request_digest,source,repository,remote,provider_repo_id,installation_id)
    VALUES('a','github-connector','key','digest','github-app','acme/repo','https://github.com/acme/repo.git','17',1)`);
  setGithubSource(db,'a',true,past);
  db.run(`INSERT INTO github_source_events VALUES
    ('a','issue',11,'导出失败 @private-user user@private.invalid','private author',?),
    ('a','pull_request',12,'修复导出 https://private.invalid','private actor',?),
    ('a','issue',13,'private past','private','2025-01-01'),
    ('b','pull_request',14,'private project','private',?)`,past,past,past);
}

function bindGalaxy() {
  owner();
  db.run(`INSERT INTO employees(id,name,template_id,active_revision_id,state,caps_json,created_at,updated_at)
    VALUES ('emp','X','fullstack-engineer','rev','ready','[]',?,?)`,past,past);
  db.run("INSERT INTO employee_projects(employee_id,project_id,created_at) VALUES('emp','a',?)",past);
  const rule = {mode:'observe',employeeId:'emp',dailyLimit:1,expiresAt:until};
  db.run(`INSERT INTO intake_bindings(id,project_id,profile_hash,owner_json,rule_json,grant_hash,captured_at,valid_until,enabled,version)
    VALUES('binding','a','h',?,?,?,?,?,1,2)`,JSON.stringify(actor),JSON.stringify(rule),grantHash(db,'a',actor,'emp'),past,until);
  const card = {title:'导出卡住 密码：private',status:'reopened',priority:'P1',requirement:'501',updatedAt:past,description:'private description'};
  db.run(`INSERT INTO intake_items(binding,issue,round,version,detail_json,captured_at,decision,reason,updated_at)
    VALUES ('binding','12',2,1,?,?,'accepted','private reason',?)`,JSON.stringify(card),past,past);
  db.run(`INSERT INTO intake_claims(binding,issue,round,grant_version,digest,card_id,task_id,accepted_at)
    VALUES ('binding','12',2,2,'d','c','x',?)`,past);
}

beforeEach(()=>{
  db = openDatabase(':memory:');
  store = new Store(db);
  for (const id of ['a','b']) db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
    VALUES(?,?,'local://fixture','main','/fixture','[]','[]')`,id,id);
  task('x',1,'修复登录跳转 https://private.example.invalid/u 账号 user@private.example.invalid');
  task('y',2,'private project','b');
});
afterEach(()=>db.raw.close());

describe('internal discovery evidence',()=>{
  it('only counts attributable retry actors and disabled retrospectives for the matching project and run',()=>{
    owner();
    db.exec(`CREATE TABLE p1_retrospectives(task_id,project_id,decision,state,run_id,reason_code);
      INSERT INTO p1_retrospectives VALUES
        ('x','a','failure','skipped','r1','disabled'),
        ('x','a','failure','skipped','r2','insufficient_failure_evidence'),
        ('x','b','failure','skipped','r3','disabled');
      INSERT INTO audit_log(at,action,project_id,task_id,target_type,target_id,actor_kind,summary) VALUES
        ('now','task.retry','a','x','run','r1','service','private'),
        ('now','task.retry','a','x','run','r2','service','private'),
        ('now','task.retry','a','x','run','r3','user','private'),
        ('now','task.retry','b','y','run','r1','user','private');`);
    for (let i=1;i<=3;i++) db.run(`INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,started_at,ended_at,end_reason)
      VALUES(?,'x','w',?,'retry','failed',?,?,?)`,'r'+i,i,past,past,i===1?'runtime_timeout':'runtime_model_upstream');
    const history = internalSignals(store,'a',actor).find(s=>s.ref.startsWith('T-1 · 执行'));
    expect(history?.detail).toMatch(/模型上游失败 2 次.*超时 1 次.*服务发起重试 2 次.*用户发起重试 1 次.*未启用跳过 1 次/);
    expect(JSON.stringify(history)).not.toContain('private');
  });

  it('reads only owner-visible GitHub opening labels from this subscription without asserting live status',()=>{
    owner();
    bindGitHub();
    db.exec('PRAGMA query_only=ON');
    const events = (viewer?:Parameters<typeof internalSignals>[2])=>internalSignals(store,'a',viewer).filter(s=>s.ref.startsWith('GitHub'));
    expect(events(actor)).toMatchObject([
      {kind:'task',ref:'GitHub Issue #11',at:past,title:expect.stringContaining('导出失败'),detail:expect.stringContaining('当前状态未核实')},
      {kind:'review',ref:'GitHub PR #12',at:past,title:expect.stringContaining('修复导出')},
    ]);
    expect(JSON.stringify(events(actor))).not.toContain('private');
    expect(events()).toEqual([]);
    expect(events({kind:'local'})).toEqual([]);
    expect(events({...actor,issuer:'other'})).toEqual([]);
    expect(events({...actor,subjectId:'other'})).toEqual([]);
  });

  it('revokes GitHub scope on disable, new binding or owner loss, never on routine polling',()=>{
    owner();
    bindGitHub();
    const stamp = ()=>internalScopeStamp(store,'a',actor);
    const events = ()=>internalSignals(store,'a',actor).filter(s=>s.ref.startsWith('GitHub'));
    const first = stamp();
    db.run("UPDATE github_source_subscriptions SET checked_at='2025-01-03',last_check_failed=1");
    expect(stamp()).toBe(first);
    expect(events()[0]?.detail).toContain('轮询失败');
    setGithubSource(db,'a',false,'2025-01-04T00:00:00.000Z');
    expect(stamp()).not.toBe(first);
    expect(events()).toEqual([]);
    setGithubSource(db,'a',true,'2025-01-05T00:00:00.000Z');
    const second = stamp();
    expect(second).not.toBe(first);
    expect(events()).toEqual([]);
    db.run("INSERT INTO github_source_events VALUES('a','issue',33,'新问题','private','2025-01-06T00:00:00.000Z')");
    expect(events().map(s=>s.ref)).toEqual(['GitHub Issue #33']);
    db.run("UPDATE repository_connections SET installation_id=2");
    expect(stamp()).not.toBe(second);
    db.run("UPDATE repository_connections SET actor='personal:other'");
    expect(events()).toEqual([]);
    db.run("UPDATE repository_connections SET actor='github-connector',repository='acme/other'");
    expect(events()).toEqual([]);
    db.run("UPDATE repository_connections SET repository='acme/repo'");
    db.run("UPDATE p1_project_members SET role='viewer'");
    expect(events()).toEqual([]);
    expect(stamp()).not.toBe(second);
  });

  it('keeps project subscriptions bounded in local mode',()=>{
    bindGitHub();
    for (let i=20;i<48;i++) db.run("INSERT INTO github_source_events VALUES ('a','issue',?,'另一个问题','private',?)",i,past);
    const events = internalSignals(store,'a',{kind:'local'}).filter(s=>s.ref.startsWith('GitHub'));
    expect(events.map(s=>s.ref)).toEqual(['GitHub Issue #47','GitHub Issue #46','GitHub PR #12']);
  });

  it('uses only visible project work and counts retries, rejections and false passes without reading chat or private text',()=>{
    task('child',3,'private child');
    task('trial',4,'private trial');
    task('deleted',5,'private deleted');
    db.exec(`UPDATE tasks SET parent_task_id='x' WHERE id='child';
      UPDATE tasks SET trial=1 WHERE id='trial';
      UPDATE tasks SET deleted_at='2025-02-01' WHERE id='deleted';
      UPDATE tasks SET state='waiting',wait_reason='gate' WHERE id='x';`);
    failedRun();
    db.run(`INSERT INTO gates(id,session_id,rule_id,epoch,plan_hash,action_digest,action_json,summary_json,state,created_at)
      VALUES('g','x','budget_exceed',1,'p','d','{}','{}','pending',?)`,past);
    for (const decision of ['reject','accept']) db.run(`INSERT INTO reviews(id,task_id,delivery_version,decision,comment,scope_change,decided_by,decided_at)
      VALUES (?,'x',1,?,'private review','none','human',?)`,decision,decision,past);
    migrateP1FalsePass(db);
    db.run("INSERT INTO p1_false_pass_marks VALUES('a','x',1,'accept',1,1)");
    db.exec('PRAGMA query_only=ON');
    const signals = internalSignals(store,'a');
    expect(signals.find(s=>s.kind==='metric')).toMatchObject({ref:expect.stringContaining('1 个'),detail:expect.stringContaining('等待 1 个')});
    expect(signals.find(s=>s.kind==='review')?.detail).toMatch(/首次通过 0 个.*退回 1 次.*误放行的任务 1 个/);
    expect(signals.filter(s=>s.kind==='task')).toMatchObject([
      {ref:'T-1',at:past,title:expect.stringContaining('修复登录跳转'),detail:expect.stringMatching(/budget_exceed.*失败 1 次.*重试 1 次/)}]);
    expect(JSON.stringify(signals)).not.toContain('private');
    expect(internalSignals(store,'empty')).toEqual([]);
  });

  it('reserves space for failures in a bounded recent window',()=>{
    for (let i=3;i<=61;i++) task('x'+i,i,'常规任务'.repeat(100));
    db.run("UPDATE tasks SET state='failed' WHERE id='x4'");
    db.run(`INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,started_at,ended_at,end_reason)
      VALUES('r','x4','w',1,'start','failed',?,?,'runtime_timeout')`,past,past);
    const signals = internalSignals(store,'a');
    expect(signals.find(s=>s.kind==='metric')?.ref).toContain('50 个');
    expect(signals.find(s=>s.ref==='T-4')?.detail).toContain('超时');
    expect(signals.length).toBeLessThanOrEqual(24);
    for (const s of signals) {
      expect(s.title.length).toBeLessThanOrEqual(140);
      expect(s.detail.length).toBeLessThanOrEqual(500);
      expect(s.ref.length).toBeLessThanOrEqual(180);
    }
  });

  it('shows only the binding owner’s fresh Galaxy labels and links claims from the same project and round',()=>{
    bindGalaxy();
    const cards = ()=>internalSignals(store,'a',actor).filter(s=>s.kind==='galaxy');
    expect(cards()).toMatchObject([{ref:'Galaxy #12',title:expect.stringContaining('导出卡住'),detail:expect.stringMatching(/需求 #501.*P1.*reopened.*第 2 轮.*T-1/)}]);
    expect(JSON.stringify(cards())).not.toContain('private');
    for (const viewer of [undefined,{...actor,subjectId:'other'},{...actor,issuer:'other'}]) {
      expect(internalSignals(store,'a',viewer).some(s=>s.kind==='galaxy')).toBe(false);
    }
    db.run("UPDATE intake_items SET digest='changed'");
    expect(cards()[0]?.detail).toContain('接单后卡片内容有变化');
    db.run("UPDATE intake_claims SET task_id='y'");
    expect(cards()[0]?.detail).not.toContain('T-2');
    db.run("UPDATE intake_claims SET task_id='x',round=1");
    expect(cards()[0]?.detail).not.toContain('T-1');
    db.run("UPDATE intake_items SET captured_at='2025-01-01'");
    expect(cards()).toEqual([]);
  });

  it('invalidates prior discovery scope on renewal, expiry, disable and owner access revocation',()=>{
    bindGalaxy();
    const stamp = ()=>internalScopeStamp(store,'a',actor);
    const first = stamp();
    db.run('UPDATE intake_bindings SET version=version+1');
    const second = stamp();
    expect(second).not.toBe(first);
    for (const sql of ["UPDATE intake_bindings SET rule_json=json_set(rule_json,'$.expiresAt','2025-01-01T00:00:00.000Z')",'UPDATE intake_bindings SET enabled=0',
      "UPDATE p1_project_members SET role='viewer'"]) {
      db.run("UPDATE intake_bindings SET rule_json=json_set(rule_json,'$.expiresAt',?),enabled=1",until);
      expect(stamp()).toBe(second);
      db.run(sql);
      expect(stamp()).not.toBe(second);
      expect(internalSignals(store,'a',actor).some(s=>s.kind==='galaxy')).toBe(false);
    }
  });

  it('keeps a stable mandate on transient failures while suppressing unusable Galaxy events',()=>{
    bindGalaxy();
    const stamp = internalScopeStamp(store,'a',actor);
    const cards = ()=>internalSignals(store,'a',actor).filter(s=>s.kind==='galaxy');
    db.run("UPDATE intake_bindings SET problem='temporary',valid_until=NULL");
    expect(internalScopeStamp(store,'a',actor)).toBe(stamp);
    expect(cards()).toHaveLength(0);
    db.run("UPDATE intake_bindings SET problem=NULL,valid_until=?",past);
    expect(internalScopeStamp(store,'a',actor)).toBe(stamp);
    expect(cards()).toHaveLength(0);
    db.run('UPDATE intake_bindings SET valid_until=?',until);
    expect(cards()).toHaveLength(1);
  });

  it('distinguishes local verification from the last matching real EzOne review, excluding simulated and stale results',()=>{
    const sha = 'b'.repeat(40);
    db.run(`INSERT INTO evidence(id,task_id,delivery_version,plan_version_id,commit_sha,base_sha,tests_json,range_check,checks_json,replay_cmd,passed,created_at)
      VALUES('e','x',1,'plan',?,'base','[]','pass','[]','private',1,?)`,sha,past);
    const mr = {iid:17,sha,simulated:false,url:'https://private.example.invalid/team/repo/-/reviews/17'};
    db.run(`INSERT INTO artifacts(id,task_id,evidence_id,kind,path,sha256,data_json,delivery_version)
      VALUES('a','x','e','coding_delivery','',?,?,1)`,sha,JSON.stringify({mr}));
    const delivery = ()=>internalSignals(store,'a').find(s=>s.kind==='delivery');
    expect(delivery()).toMatchObject({ref:'T-1 · EzOne 评审 #17',detail:expect.stringMatching(/验证通过.*未确认/)});
    expect(JSON.stringify(delivery())).not.toContain('private');
    ensureChangeRequestTable(db);
    db.run("INSERT INTO change_request_states VALUES('x',16,'merged',?)",past);
    expect(delivery()?.detail).toContain('未确认');
    db.run("UPDATE change_request_states SET iid=17");
    expect(delivery()?.detail).toContain('已合并');
    db.run("UPDATE change_request_states SET checked_at='2025-01-01'");
    expect(delivery()?.detail).toContain('未确认');
    db.run("UPDATE evidence SET stale=1");
    expect(delivery()).toBeUndefined();
    db.run("UPDATE evidence SET stale=0");
    db.run('UPDATE artifacts SET data_json=?',JSON.stringify({mr:{...mr,simulated:true}}));
    expect(delivery()).toBeUndefined();
  });

  it('includes only categorized failures after retrospective opt-in and never copies model free text',()=>{
    failedRun();
    db.exec('CREATE TABLE p1_retrospectives(task_id,project_id,decision,state,run_id,analysis_json,updated_at)');
    db.run("INSERT INTO p1_retrospectives VALUES('x','a','failure','succeeded','r',?,?)",
      JSON.stringify({category:'verification',symptom:'private trace'}),past);
    const retro = ()=>internalSignals(store,'a').find(s=>s.kind==='retrospective');
    expect(retro()).toBeUndefined();
    const disabled = internalScopeStamp(store,'a');
    const enable = (enabledAt:string)=>db.run("UPDATE projects SET settings_json=? WHERE id='a'",
      JSON.stringify({retrospective:{enabled:true,enabledAt}}));
    enable(until);
    expect(retro()).toBeUndefined();
    enable(past);
    expect(internalScopeStamp(store,'a')).not.toBe(disabled);
    expect(retro()?.detail).toContain('verification');
    expect(JSON.stringify(retro())).not.toContain('private');
    db.run("UPDATE p1_retrospectives SET project_id='b'");
    expect(retro()).toBeUndefined();
  });
});
