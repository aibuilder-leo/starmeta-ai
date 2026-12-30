import { expect, it } from 'vitest';
import { PersonalItem } from '@starmeta-ai/contracts/rd';
import { openServer } from '../src/boot';
import { tempServer, removeTestDir } from './helpers';
import { openPair, openGate } from './p1-pair';

const root = '/api/personal-agent';
const headers = { authorization: 'Bearer dev-session' };
const sample = {
  title: '周五演示', requestId: 'm1',
  text: '小李：批量导入已经修好了。\n我：我周四前给出演示结论。\n小王：要不调研一下竞品？',
  previous: '演示前需要复测同一个文件导入两次。', goal: '批量导入全量成功率达到 99%。',
};
const task = { projectId: 'prj_demo', id: 'work-pa-1' };
const minutes = (n: number) => new Date(Date.now() + 60_000 * n);

it('uses the current delivery only, keeps the mandate across restart, and does not create or approve work', async () => {
  let server = tempServer({ backgroundTasks: false });
  const dir = server.dir;
  const read = async () => (await server.app.inject({ url: root, headers })).json().items.map((i: unknown) => PersonalItem.parse(i)) as PersonalItem[];
  const post = (payload: object, id?: string) => server.app.inject({ method: 'POST', url: root + (id ? '/' + id : ''), headers, payload });
  try {
    await server.ready;
    const store = server.cp.store, db = store.database;
    const time = new Date().toISOString();
    db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
      created_at,updated_at,delivery_version) VALUES (?,'W-317','批量导入','核对重复行','employee',?,'review',?,'pa-trace','{}',?,?,1)`,
      task.id, task.projectId, task.id, time, time);
    const sha = 'b'.repeat(40), base = 'a'.repeat(40);
    const evidence = store.insertEvidence({ taskId: task.id, deliveryVersion: 1, planVersionId: 'p1', commitSha: sha, baseSha: base,
      tests: [], rangeCheck: 'pass', checks: [{ text: '同一文件重复导入', result: 'unverified', basis: '需人工复测' }], replayCmd: 'test', passed: true });
    store.putArtifact({ taskId: task.id, deliveryVersion: 1, evidenceId: evidence.id, kind: 'coding_delivery', path: 'patch', sha256:sha, baseSha:base, data:{} });
    const tasks = await server.app.inject({ url: root + '/tasks?projectId=prj_demo', headers });
    expect(tasks.json().tasks).toContainEqual({ ...task, title: '批量导入', publicNumber: 'W-317' });
    for (let i = 0; i < 61; i++) {
      db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
        created_at,updated_at) VALUES (?,?,?,'复测','employee',?,'done',?,'pa-older','{}',?,?)`,
        'new' + i, 'W-' + (400 + i), 'new' + i, task.projectId, 'new' + i, time, minutes(1).toISOString());
    }
    const picked = await server.app.inject({ url: root + '/tasks?projectId=prj_demo&taskId=' + task.id, headers });
    expect(picked.json().tasks[0]).toMatchObject(task);
    const created = await post({ ...sample, task });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.headers['cache-control']).toContain('no-store');
    const first = PersonalItem.parse(created.json());
    expect(first.discovery.findings.map(f => f.kind)).toEqual(expect.arrayContaining(['claim', 'commitment', 'research']));
    expect(first.evidence?.retestDraft).toContain('同一文件重复导入');
    expect(first.evidence?.replyDraft).toBe('W-317 第 1 版还没验收。「同一文件重复导入」还没验证，请先核对这一项。');
    expect(first.state).toBe('once');
    expect((await post({ ...sample, task })).json().id).toBe(first.id);
    expect((await post({ ...sample, title: 'other', task })).statusCode).toBe(409);
    expect(db.all('SELECT id FROM meeting_notes')).toHaveLength(0);
    expect(db.all('SELECT id FROM tasks')).toHaveLength(62);
    const watch = { action: 'watch', expectedVersion: 1, dueAt: minutes(220).toISOString(), remindAt: minutes(160).toISOString() };
    expect((await post(watch, first.id)).json().state).toBe('watching');
    expect((await post(watch, first.id)).statusCode).toBe(409);
    await server.release();
    server = { ...openServer(dir, { backgroundTasks: false }), dir };
    await server.ready;
    await server.scheduler.tick(minutes(31));
    expect((await read())[0]).toMatchObject({ state: 'watching', version: 2, notice: null });
    const next = server.cp.store.database;
    server.cp.store.systemPatch(task.id, { delivery_version: 2, state: 'running' });
    await server.scheduler.tick(minutes(32));
    const changed = (await read())[0]!;
    expect(changed.notice).toContain('版本');
    expect(changed.notice).not.toContain('已交付');
    expect(changed.evidence?.replyDraft).not.toContain('同一文件重复导入');
    expect(changed.evidence?.deliveryVersion).toBe(2);
    expect(changed.evidence?.checks).toEqual([]);
    expect((await server.app.inject({ url: root + '/unread', headers })).json().unread).toBe(1);
    expect((await post({ action: 'read', expectedVersion: changed.version }, first.id)).json().notice).toBeNull();
    await server.scheduler.tick(minutes(95));
    expect((await read())[0]!.notice).toBeNull();
    await server.scheduler.tick(minutes(160));
    const due = (await read())[0]!;
    expect(due.notice).toContain('提醒');
    expect(due.remindAt).toBeNull();
    const resolve = await post({ action: 'resolve', outcome: '本人已答复', expectedVersion: due.version }, first.id);
    expect(resolve.json()).toMatchObject({ state: 'resolved', nextCheckAt: null, notice: null });
    await server.scheduler.tick(minutes(230));
    expect((await read())[0]?.state).toBe('resolved');
    expect(next.all('SELECT id FROM reviews')).toHaveLength(0);
    expect((await post({ ...watch, expectedVersion: resolve.json().version }, first.id)).statusCode).toBe(409);
  } finally { await server.release(); removeTestDir(dir); }
}, 60000);

it('can check the selected task without inventing meeting material',async()=>{
  const server=tempServer({backgroundTasks:false});
  try {
    await server.ready;
    const now=new Date().toISOString();
    server.cp.store.database.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
      created_at,updated_at) VALUES (?,'W-317','批量导入','核对重复行','employee',?,'running',?,'pa-trace','{}',?,?)`,
      task.id,task.projectId,task.id,now,now);
    const res=await server.app.inject({method:'POST',url:root,headers,payload:{title:'跟进批量导入',requestId:'only',text:'请核对所选工作项的交付、验收情况和仍需确认的内容。',task}});
    expect(res.statusCode,res.body).toBe(200);
    const item=PersonalItem.parse(res.json());
    expect(item.evidence?.publicNumber).toBe('W-317');
    expect(item.discovery.replyDraft).toBe(item.evidence?.replyDraft);
    expect(item.source.text).toBe('');
    const create=await server.app.inject({method:'POST',url:root,headers,payload:{title:'直接查看',requestId:'new',task}});
    expect(create.statusCode,create.body).toBe(200);
    const direct=PersonalItem.parse(create.json());
    expect(direct.discovery).toEqual(item.discovery);
    server.cp.store.database.run("UPDATE tasks SET state='review',delivery_version=1 WHERE id=?",task.id);
    const change=async (payload:object)=>PersonalItem.parse((await server.app.inject({
      method:'POST',url:root+'/'+direct.id,headers,payload})).json());
    const next=await change({action:'check',expectedVersion:direct.version});
    expect(next.evidence?.deliveryVersion).toBe(1);
    expect(next.discovery.summary).toBe(next.evidence?.summary);
    expect(next.discovery.replyDraft).toBe(next.evidence?.replyDraft);
    expect(next.discovery.summary).not.toBe(item.discovery.summary);
    const removed=await change({action:'unlink',expectedVersion:next.version});
    expect(JSON.stringify(removed)).not.toContain('W-317');
    const appended=await change({action:'append',expectedVersion:removed.version,text:sample.text});
    expect(appended.source.text).toBe(sample.text);
    expect(appended.discovery.findings.length).toBeGreaterThan(0);
  } finally {await server.release();removeTestDir(server.dir);}
});

it('keeps reminder-only notes honest and stops old reminders on edits, expiry, pause and delete', async () => {
  const server = tempServer({ backgroundTasks: false });
  try {
    await server.ready;
    const app = server.app;
    const submit = async (payload: object, id?: string) => {
      const r = await app.inject({ url: root + (id ? '/' + id : ''), headers, method: 'POST', payload });
      expect(r.statusCode, r.body).toBe(200);
      return PersonalItem.parse(r.json());
    };
    let item = await submit(sample);
    const change = async (cmd: object) => { item = await submit({ expectedVersion: item.version, ...cmd }, item.id); };
    await change({ action: 'append', text: '我：增加对照实验。' });
    expect(item.source.text).toContain('增加对照');
    const old = item.version;
    await change({ action: 'append', text: '我：增加对照实验。' });
    expect(item.version).toBe(old);
    await change({ action: 'watch', dueAt: minutes(30).toISOString() });
    await change({ action: 'append', text: '我：停止跟进。' });
    expect(item.state).toBe('paused');
    await change({ action: 'watch', dueAt: minutes(5).toISOString() });
    await change({ action: 'append', text: '小陈：已收集另一份测试记录。' });
    expect(item.state).toBe('watching');
    expect(item.nextCheckAt).toBe(item.dueAt);
    expect(item.checkedAt).toBeNull();
    await change({ action: 'watch', dueAt: minutes(10).toISOString() });
    await server.scheduler.tick(minutes(6));
    const list = async () => (await app.inject({ url: root, headers })).json().items as PersonalItem[];
    expect((await list())[0]!.notice).toBeNull();
    await change({ action: 'pause' });
    await server.scheduler.tick(minutes(11));
    expect((await list())[0]!.state).toBe('paused');
    await change({ action: 'watch', dueAt: minutes(15).toISOString() });
    await server.scheduler.tick(minutes(16));
    item = (await list())[0]!;
    expect(item.state).toBe('expired');
    expect(item.nextCheckAt).toBeNull();
    await change({ action: 'stop' });
    const remove = (v: number) => app.inject({ method: 'DELETE', url: root + '/' + item.id + '?expectedVersion=' + v, headers });
    expect((await remove(1)).statusCode).toBe(409);
    expect((await remove(item.version)).statusCode).toBe(200);
    expect(await list()).toHaveLength(0);
  } finally { await server.release(); removeTestDir(server.dir); }
}, 30000);

it.each([{ trustProxyUser: true }, { loopbackOnly: false }])('does not expose one shared private identity to proxy or non-local clients %j', async opts => {
  const server = tempServer(opts);
  try {
    await server.ready;
    expect((await server.app.inject({ url: root, headers })).statusCode).toBe(404);
  } finally { await server.release(); removeTestDir(server.dir); }
}, 30000);

it('checks private titles and outcomes and pauses the mandate when the system is stopped', async () => {
  const server = tempServer();
  try {
    await server.ready;
    const post = (payload: object, id = '') => server.app.inject({ url: root + id, method: 'POST', headers, payload });
    expect((await post({ ...sample, title: '密码：示例' })).statusCode).toBe(400);
    const item = PersonalItem.parse((await post(sample)).json());
    expect((await post({ action: 'resolve', expectedVersion: 1, outcome: '令牌：示例' }, '/' + item.id)).statusCode).toBe(400);
    await post({ action: 'watch', expectedVersion: 1, dueAt: minutes(300).toISOString() }, '/' + item.id);
    server.cp.store.setSetting('kill_switch', true);
    await server.scheduler.tick(minutes(1));
    expect((await server.app.inject({ url: root, headers })).json().items[0]).toMatchObject({ state: 'paused', nextCheckAt: null });
  } finally { await server.release(); removeTestDir(server.dir); }
}, 30000);

it('keeps private notes apart under enterprise login and invalidates earlier subscriptions after re-admission', async () => {
  const pair = openPair();
  try {
    const { alice, bob, path, project, projectId } = await openGate(pair, 'personal-privacy');
    const url = '/personal-agent';
    const ref = { projectId, id: path.split('/').at(-1)! };
    const created = await bob.write('POST', url, { ...sample, task: ref }, 'personal-note');
    expect(created.statusCode, created.body).toBe(200);
    const item = PersonalItem.parse(created.json());
    expect((await alice.read(url)).json().items).toHaveLength(0);
    expect((await alice.write('POST', url + '/' + item.id, { action: 'stop', expectedVersion: 1 }, 'other')).statusCode).toBe(404);
    const watcher = await bob.write('POST', url + '/' + item.id,
      { action: 'watch', dueAt: minutes(120).toISOString(), expectedVersion: 1 }, 'watch');
    expect(watcher.json().state).toBe('watching');
    const watchUrl=url+'/watch?projectId='+projectId+'&taskId='+ref.id;
    expect((await alice.read(watchUrl)).json()).toEqual({watch:null});
    expect((await bob.read(watchUrl)).json()).toEqual({watch:{id:item.id,version:watcher.json().version,
      dueAt:watcher.json().dueAt,nextCheckAt:watcher.json().nextCheckAt}});
    const direct = PersonalItem.parse((await bob.write('POST', url, {
      requestId:'task-only', title:'核对工作项', task:ref,
    }, 'task-only')).json());
    expect(direct.discovery.replyDraft).toBe(direct.evidence?.replyDraft);
    const version = async () => (await alice.read(project + '/members')).json().version;
    const member = project + '/members/' + bob.userId;
    const removed = await alice.write('DELETE', member, { expectedVersion: await version() }, 'revoke');
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await bob.read(url + '/tasks?projectId=' + projectId)).statusCode).toBe(404);
    expect((await bob.read(watchUrl)).statusCode).toBe(404);
    const added = await alice.write('PUT', member, { expectedVersion: await version(), role: 'member' }, 're-admit');
    expect(added.statusCode, added.body).toBe(200);
    const list = (await bob.read(url)).json().items;
    const lookup = (id:string) => list.find((row:PersonalItem)=>row.id===id);
    expect(lookup(item.id)).toMatchObject({ state:'revoked', task:null, evidence:null, nextCheckAt:null, source:{ text:sample.text } });
    expect(lookup(direct.id)).toMatchObject({ state:'revoked', task:null, evidence:null });
    expect(JSON.stringify(lookup(direct.id))).not.toContain(direct.evidence!.publicNumber);
    expect(JSON.stringify(list)).not.toContain(ref.id);
    expect((await bob.read(watchUrl)).json()).toEqual({watch:null});
    expect(pair.server.cp.store.database.all('SELECT id FROM meeting_notes')).toHaveLength(0);
  } finally { await pair.server.release(); removeTestDir(pair.dir); }
}, 90000);

it('saves a scheduled task watch atomically, rejects duplicates and removes it from the task on stop', async () => {
  const server=tempServer({backgroundTasks:false});
  try {
    await server.ready;
    const time=new Date().toISOString();
    server.cp.store.database.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
      created_at,updated_at) VALUES (?,'W-317','批量导入','核对重复行','employee',?,'running',?,'trace','{}',?,?)`,
      task.id,task.projectId,task.id,time,time);
    const post=(payload:object,id='')=>server.app.inject({method:'POST',url:root+id,headers,payload});
    const read=async ()=>(await server.app.inject({url:root,headers})).json().items;
    const status=async ()=>(await server.app.inject({url:root+'/watch?projectId='+task.projectId+'&taskId='+task.id,headers})).json().watch;
    const body={...sample,task,watch:{dueAt:minutes(120).toISOString()}};
    expect((await post({...body,watch:{dueAt:minutes(-1).toISOString()}})).statusCode).toBe(400);
    expect(await read()).toEqual([]);
    const first=PersonalItem.parse((await post(body)).json());
    expect(first).toMatchObject({state:'watching',version:1,dueAt:body.watch.dueAt});
    expect(await status()).toMatchObject({id:first.id,nextCheckAt:first.nextCheckAt});
    expect((await post(body)).json().id).toBe(first.id);
    expect((await post({...body,requestId:'again'})).statusCode).toBe(409);
    expect(await read()).toHaveLength(1);
    server.cp.store.database.run("UPDATE tasks SET state='review',delivery_version=1 WHERE id=?",task.id);
    await server.scheduler.tick(minutes(31));
    const updated=await status();
    expect(updated.version).toBeGreaterThan(first.version);
    const eventCount=(await read())[0].events.length;
    await server.scheduler.tick(minutes(62));
    expect((await read())[0].events).toHaveLength(eventCount);
    expect((await post({action:'stop',expectedVersion:first.version},'/'+first.id)).statusCode).toBe(409);
    expect((await post({action:'stop',expectedVersion:updated.version},'/'+first.id)).json().state).toBe('stopped');
    expect(await status()).toBeNull();
    await server.scheduler.tick(minutes(125));
    expect(await read()).toMatchObject([{state:'stopped',notice:null,nextCheckAt:null}]);
  } finally { await server.release(); removeTestDir(server.dir); }
},30000);
