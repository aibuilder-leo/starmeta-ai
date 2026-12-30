import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { MeetingNote, TaskCard } from '@starmeta-ai/contracts/rd';
import { openServer } from '../src/boot';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';
import { issuer, openPair } from './p1-pair';

const headers = { authorization: 'Bearer dev-session' };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function open() {
  const server = tempServer();
  cleanup.push(async () => { if (server.cp.store.database.raw.isOpen) await server.release(); removeTestDir(server.dir); });
  await server.ready;
  acknowledgeCloud(server);
  const post = (url: string, payload: object) => server.app.inject({ method: 'POST', url, headers: { ...headers, 'idempotency-key': randomUUID() }, payload });
  const notes = async () => (await server.app.inject({ url: '/api/meetings?projectId=prj_demo', headers })).json().notes as MeetingNote[];
  const meet = async (text: string) => {
    const response = await post('/api/meetings', { requestId: randomUUID(), projectId: 'prj_demo', title: '导出评审', text });
    expect(response.statusCode, response.body).toBe(201);
    return response.json() as MeetingNote;
  };
  const draft = async (meetingActionId: string, text: string) => {
    const chat = await post('/api/chats', { projectId: 'prj_demo' });
    expect(chat.statusCode, chat.body).toBe(201);
    return post(`/api/chats/${chat.json().id}/task-card`, { requestId: randomUUID(), text, meetingActionId });
  };
  const start = (card: TaskCard) => post(`/api/chats/${card.chatId}/task-card/${card.id}/start`, { expectedVersion: card.version, requestId: randomUUID() });
  return { server, post, notes, meet, draft, start };
}

it('accepts one slow meeting once, serves progress without a transcript and replays the saved note', async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  let budget: number | undefined;
  const server = tempServer({ chatRuntime: { async run({ emit, readTimeoutMs }) {
    calls++;
    budget = readTimeoutMs;
    await hold;
    emit(JSON.stringify({ decisions: ['保留历史账单'], discussion: [], candidates: [{text:'支持重新下载账单',owner:'小吴'}],
      todos: [{text:'核算费用',owner:'不存在',due:'不是日期'}] }));
  } } });
  cleanup.push(async () => { release(); await server.release(); removeTestDir(server.dir); });
  await server.ready;
  const body = { projectId: 'prj_demo', title: '账单', text: '小吴负责支持重新下载账单', requestId: randomUUID() };
  const submit = (text = body.text) => server.app.inject({ method: 'POST', url: '/api/meetings', headers: { ...headers, prefer: 'respond-async', 'idempotency-key': body.requestId }, payload: { ...body, text } });
  const progress = () => server.app.inject({ url: '/api/meetings/status?projectId=prj_demo&requestId=' + body.requestId, headers });
  const pending = { state: 'pending', requestId: body.requestId };
  const first = await submit();
  expect(first.statusCode, first.body).toBe(202);
  expect(first.json()).toEqual(pending);
  expect((await progress()).json()).toEqual(pending);
  expect((await submit()).statusCode).toBe(202);
  expect((await submit('不同的会议')).statusCode).toBe(409);
  release();
  await vi.waitFor(async () => expect((await progress()).statusCode).toBe(200));
  const note = (await progress()).json() as MeetingNote;
  expect(note.summary.candidates).toEqual(['支持重新下载账单']);
  expect(note.actions).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'development', owner: '小吴' }),
    expect.objectContaining({ kind: 'todo', owner: null, due: null }),
  ]));
  expect((await submit()).json()).toEqual(note);
  expect((await submit('换内容')).statusCode).toBe(409);
  expect(calls).toBe(1);
  // A long transcript can take longer than the ordinary three-minute chat budget.
  expect(budget).toBeGreaterThan(180_000);
});

it('does not save a revoked meeting, and accepts a retry after a failed run', async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const server = tempServer({ chatRuntime: { async run({ emit }) {
    calls++;
    await hold;
    emit(JSON.stringify({ decisions: ['保留历史账单'], discussion: [], candidates: [], todos: [] }));
  } } });
  cleanup.push(async () => { release(); await server.release(); removeTestDir(server.dir); });
  await server.ready;
  const payload = { projectId: 'prj_demo', title: '账单', text: '保留历史账单', requestId: randomUUID() };
  const submit = () => server.app.inject({ method: 'POST', url: '/api/meetings', headers: { ...headers, prefer: 'respond-async', 'idempotency-key': payload.requestId }, payload });
  const poll = () => server.app.inject({ url: '/api/meetings/status?projectId=prj_demo&requestId=' + payload.requestId, headers });
  expect((await submit()).statusCode).toBe(202);
  server.cp.store.setSetting('kill_switch', true);
  release();
  await vi.waitFor(async () => expect((await poll()).statusCode).not.toBe(202));
  expect(server.cp.store.database.get('SELECT id FROM meeting_notes')).toBeUndefined();
  server.cp.store.setSetting('kill_switch', false);
  expect((await submit()).statusCode).toBe(202);
  await vi.waitFor(async () => expect((await poll()).statusCode).toBe(200));
  expect(calls).toBe(2);
});

it('extracts one tracked item per task with only stated owners and dates, and closes items by hand', async () => {
  const { post, notes, meet } = await open();
  const note = await meet('决定先做异步导出。由王磊负责补充导出测试，2026-12-25 前完成。需要更新值班表');
  expect(note.source).toBe('manual');
  expect(note.actions).toMatchObject([
    { text: '由王磊负责补充导出测试，2026-12-25 前完成', kind: 'development', owner: '王磊', due: '2026-12-25', state: 'open', task: null },
    { text: '需要更新值班表', owner: null, due: null, state: 'open' },
  ]);
  const [, item] = note.actions!;
  const path = '/api/meetings/actions/' + item!.id;
  const done = await post(path, { expectedVersion: 1, state: 'done', owner: '林岚', due: '2026-12-30' });
  expect(done.json()).toMatchObject({ state: 'done', owner: '林岚', due: '2026-12-30', version: 2 });
  expect((await post(path, { expectedVersion: 1, state: 'open' })).statusCode).toBe(409);
  expect((await notes())[0]!.actions![1]).toMatchObject({ state: 'done', version: 2 });
  expect((await post('/api/meetings/actions/missing', { expectedVersion: 1, state: 'done' })).statusCode).toBe(404);
});

it('links a started task to its action, follows the task state and allows only one live task', async () => {
  const { server, post, notes, meet, draft, start } = await open();
  const { store } = server.cp;
  await server.cp.createEmployee({ name: '阿程', responsibility: '编码', skills: ['code'], projectIds: ['prj_demo'], requestId: 'hire' }, 'hire');
  const note = await meet('需要新增导出接口的单元测试');
  const action = note.actions![0]!;
  const first = await draft(action.id, action.text), second = await draft(action.id, action.text);
  expect(first.statusCode, first.body).toBe(202);
  const card = first.json() as TaskCard;
  expect(card.meetingAction).toEqual({ id: action.id, noteId: note.id, noteTitle: '个人纪要' });
  // 生成任务卡还不算开工。
  expect((await notes())[0]!.actions![0]!.state).toBe('open');
  const started = await start(card);
  expect(started.statusCode, started.body).toBeLessThan(300);
  const taskId = started.json().taskId as string;
  const current = async () => (await notes())[0]!.actions![0]!;
  expect(await current()).toMatchObject({ task: { id: taskId } });
  expect((await start(second.json() as TaskCard)).statusCode).toBe(409);
  expect((await draft(action.id, action.text)).statusCode).toBe(409);
  expect((await post('/api/meetings/actions/' + action.id, { expectedVersion: 1, state: 'done' })).statusCode).toBe(409);
  await server.scheduler.stop();
  const state = (value: string) => store.database.run('UPDATE tasks SET state=? WHERE id=?', value, taskId);
  state('review'); expect((await current()).state).toBe('doing');
  state('done'); expect((await current()).state).toBe('done');
  // 只有方案完成时仍在进行中，等开发任务完成才闭环。
  store.database.run("UPDATE tasks SET source_ref_json=json_set(source_ref_json,'$.stage','design') WHERE id=?", taskId);
  expect((await current()).state).toBe('doing');
  // 任务取消后行动项重新可派。
  state('cancelled'); expect(await current()).toMatchObject({ state: 'open', task: null });
  expect((await draft(action.id, action.text)).statusCode).toBe(202);
  // 方案已交接到开发后，开发任务被删除也不会退回到旧方案。
  state('done');
  const { id: _id, ...copy } = store.database.get<Record<string, string | number | null>>('SELECT * FROM tasks WHERE id=?', taskId)!;
  const build = { ...copy, id: 'tsk_build', public_number: 'T-BUILD', request_id: 'build-request', branch: 'starmate/T-BUILD', state: 'failed', created_at: new Date(Date.now() + 1000).toISOString(),
    source_ref_json: JSON.stringify({ ...JSON.parse(String(copy.source_ref_json)), stage: 'build', designTaskId: taskId }) };
  const columns = Object.keys(build);
  store.database.run(`INSERT INTO tasks(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`, ...Object.values(build));
  expect(await current()).toMatchObject({ state: 'doing', task: { id: 'tsk_build' } });
  store.database.run('UPDATE tasks SET deleted_at=? WHERE id=?', new Date().toISOString(), 'tsk_build');
  expect(await current()).toMatchObject({ state: 'open', task: null });
  expect((await draft(action.id, action.text)).statusCode).toBe(202);
});

it('keeps older notes reachable while they still have unfinished items', async () => {
  const { server, post, notes, meet } = await open();
  const first = await meet('需要更新值班表'), { database } = server.cp.store;
  database.run("UPDATE meeting_notes SET created_at='2026-01-01T00:00:00.000Z' WHERE id=?", first.id);
  for (let i = 0; i < 30; i++) database.run(`INSERT INTO meeting_notes(id,project_id,title,text,summary_json,created_by,created_at,simulated,request_id,input_hash)
    SELECT ?,project_id,title,text,summary_json,created_by,?,simulated,?,input_hash FROM meeting_notes WHERE id=?`, 'n' + i, new Date().toISOString(), 'r' + i, first.id);
  expect((await notes()).at(-1)!.id).toBe(first.id);
  await post('/api/meetings/actions/' + first.actions![0]!.id, { expectedVersion: 1, state: 'done' });
  expect((await notes()).some(note => note.id === first.id)).toBe(false);
});

it('backfills action items for notes saved before this version', async () => {
  const { server, meet } = await open();
  await meet('需要补充发布说明');
  server.cp.store.database.run('DELETE FROM meeting_actions');
  await server.release();
  const next = openServer(server.dir);
  cleanup.push(() => next.release());
  await next.ready;
  const { notes } = (await next.app.inject({ url: '/api/meetings?projectId=prj_demo', headers })).json();
  expect(notes[0].actions).toMatchObject([{ text: '需要补充发布说明', state: 'open' }]);
});

it('keeps minutes private even when colleagues have project access', async () => {
  const { dir, server, signIn } = openPair();
  cleanup.push(async () => { await server.release(); removeTestDir(dir); });
  await server.ready;
  const alice = await signIn('alice'), bob = await signIn('bob'), mallory = await signIn('mallory');
  const created = await alice.write('POST', '/projects', { name: '项目', requestId: 'p', codeHostKind: 'fake',
    repoPath: server.cp.store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'p');
  const projectId = created.json().project.id as string;
  const members = '/projects/' + projectId + '/members';
  await alice.write('PUT', members + '/' + bob.userId, { role: 'viewer', expectedVersion: (await alice.read(members)).json().version }, 'viewer');
  const note = (await alice.write('POST', '/meetings', { title: '例会', text: '需要修复缺陷', requestId: 'm', projectId }, 'm')).json() as MeetingNote;
  const path = '/meetings/actions/' + note.actions![0]!.id, patch = { expectedVersion: 1, state: 'done' };
  expect((await bob.read('/meetings?projectId=' + projectId)).json()).toMatchObject({ canEdit: false, notes: [], assigned: [] });
  const status = '/meetings/status?projectId=' + projectId + '&requestId=m';
  expect((await alice.read(status)).json()).toEqual(note);
  expect((await bob.read(status)).statusCode).toBe(404);
  expect((await mallory.read(status)).statusCode).toBe(404);
  const share={projectId,noteId:note.id,version:1,userId:bob.userId};
  expect((await bob.read('/meetings/review?projectId='+projectId+'&noteId='+note.id)).statusCode).toBe(404);
  const sent=await alice.write('POST','/meetings/review',{...share,op:'share',excerpt:'下次核对 person@example.org'},'share');
  expect(sent.statusCode,sent.body).toBe(200);
  const box=async()=>(await bob.read('/meetings?projectId='+projectId)).json();
  const inbox=await box();
  expect(inbox).toMatchObject({notes:[],shared:[{excerpt:'下次核对 [邮箱]'}]});
  expect(JSON.stringify(inbox)).not.toContain('需要修复缺陷');
  expect((await alice.write('POST','/meetings/review',{...share,op:'revoke'},'revoke')).statusCode).toBe(200);
  expect((await box()).shared).toEqual([]);
  expect((await bob.write('POST', path, patch, 'bob')).statusCode).toBe(403);
  expect((await mallory.write('POST', path, patch, 'mallory')).statusCode).toBe(404);
  expect((await alice.write('POST', path, patch, 'alice')).json()).toMatchObject({ state: 'done' });
});

it('keeps the original and actions while revising a topic, detecting conflicts and restoring by version',async()=>{
  const {meet,post,notes}=await open();
  const one=await meet('决定先做异步导出。需要更新值班表');
  const two=await meet('决定停止导出。');
  const edit=(id:string,version:number,text:string)=>post('/api/meetings/review',{op:'revise',noteId:id,projectId:'prj_demo',version,
    title:'更新后的评审',topic:'导出',discussion:['要点'],decisions:[{text,state:'active'}]});
  const changed=await edit(one.id,1,'允许导出');
  expect(changed.statusCode,changed.body).toBe(200);
  expect(changed.json()).toMatchObject({version:2,review:{topic:'导出'}});
  expect((await edit(one.id,1,'覆盖')).statusCode).toBe(409);
  const result=(await edit(two.id,1,'禁止导出')).json();
  expect(result.recap).toHaveLength(2);
  expect(result.conflicts).toHaveLength(1);
  const restored=await post('/api/meetings/review',{op:'restore',revision:1,version:2,projectId:'prj_demo',noteId:one.id});
  expect(restored.json()).toMatchObject({version:3,review:{title:one.title}});
  expect((await notes()).find(n=>n.id===one.id)).toMatchObject({text:one.text,actions:one.actions,summary:one.summary});
});

it('watches only the chosen item and resolves on a verified status change',async()=>{
  const {server,meet,post}=await open();
  const note=await meet('需要更新值班表。需要发布操作指南');
  const item=note.actions![0]!;
  const watch={projectId:'prj_demo',noteId:note.id,actionId:item.id,version:item.version,requestId:randomUUID(),
    dueAt:new Date(Date.now()+86400_000).toISOString()};
  const res=await post('/api/meetings/watch',watch);
  expect(res.statusCode,res.body).toBe(200);
  expect((await post('/api/meetings/watch',{...watch,requestId:randomUUID()})).json().id).toBe(res.json().id);
  const list=(await server.app.inject({url:'/api/personal-agent',headers})).json().items;
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({source:{text:item.text},state:'watching',meeting:{actionId:item.id}});
  expect(JSON.stringify(list)).not.toContain('操作指南');
  await post('/api/meetings/actions/'+item.id,{expectedVersion:item.version,state:'done'});
  const checked=await post('/api/personal-agent/'+list[0].id,{expectedVersion:list[0].version,action:'check'});
  expect(checked.json()).toMatchObject({state:'resolved',nextCheckAt:null});
});

it('removes a note from the owner list, deep links, recap and search until restored',async()=>{
  const {server,meet,post,notes}=await open();
  const {searchMeetingKnowledge}=await import('../src/knowledge/meetings');
  const first=await meet('决定先做异步导出。需要更新值班表');
  const other=await meet('决定下周二复测。');
  const key={projectId:'prj_demo',noteId:first.id};
  const trash=(deleted:boolean)=>post('/api/meetings/trash',{...key,deleted});
  const query=()=>searchMeetingKnowledge(server.cp.store.database,'prj_demo','异步导出','local');
  const details=(id:string)=>server.app.inject({headers,url:'/api/meetings/review?projectId=prj_demo&noteId='+id});
  expect((await post('/api/meetings/review',{...key,version:1,op:'index',enabled:true})).statusCode).toBe(200);
  expect(query().length).toBeGreaterThan(0);
  expect((await trash(true)).statusCode).toBe(200);
  expect((await notes()).map(n=>n.id)).toEqual([other.id]);
  expect((await details(first.id)).statusCode).toBe(404);
  expect((await details(other.id)).json().recap).toHaveLength(1);
  expect(query()).toEqual([]);
  expect((await trash(false)).statusCode).toBe(200);
  expect((await details(first.id)).statusCode).toBe(200);
  expect(query().length).toBeGreaterThan(0);
});
