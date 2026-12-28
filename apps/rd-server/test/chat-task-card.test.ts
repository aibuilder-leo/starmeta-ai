import { randomUUID } from 'node:crypto';
import { gitOk } from '../src/git';
import { markIndependentWorkspace } from '../src/repositories/independent-workspace';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TaskCard, type TaskCard as Card } from '@starmeta-ai/contracts/rd';
import { ChatService, FakeChatRuntime, openChatDatabase, type ChatRuntime } from '../src/chat/service';
import { TaskCards } from '../src/chat/task-cards';
import { acceptedDesignInput } from '../src/control-plane/design-stage';
import { CardSource, isDiffOnlyCard } from '../src/chat/task-start';
import { modelTaskCard, recentCardTurns, TASK_CARD_PROMPT_VERSION } from '../src/chat/task-card-prompt';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';
import { issuer, openPair } from './p1-pair';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function fixture() {
  const server = tempServer({ authToken: 'test-only' });
  cleanup.push(async () => { await server.release(); removeTestDir(server.dir); });
  await server.ready;
  acknowledgeCloud(server);
  const headers = { authorization: 'Bearer test-only' };
  const post = (url: string, payload: Record<string, unknown>) => server.app.inject({ method: 'POST', url, headers, payload });
  const chat = (await post('/api/chats', { projectId: 'prj_demo' })).json() as { id: string };
  const path = '/api/chats/' + chat.id + '/task-card';
  return { ...server, path, post, headers };
}

async function say({post,path,app,headers}:Awaited<ReturnType<typeof fixture>>, text:string) {
  const url = path.replace('/task-card','');
  const result = await post(url+'/messages', {text,requestId:randomUUID()});
  expect(result.statusCode,result.body).toBe(202);
  let id='';
  await vi.waitFor(async()=>{
    const turn=(await app.inject({method:'GET',url,headers})).json().turns.at(-1);
    expect(turn).toMatchObject({state:'completed',text});
    id=turn.id;
  });
  return id;
}

it('honors a previous no-push limit in the current work without sharing a private conversation or affecting a different chat',async()=>{
  const f=await fixture();
  await say(f,'这次只交付代码差异，不要推送，也不要创建 PR。这个内部讨论不进任务。');
  const text='帮我实现刚才的清空功能，清空后回到第一页。';
  const card=TaskCard.parse((await f.post(f.path,{text,requestId:'make'})).json());
  expect(card).toMatchObject({diffOnly:true,limitTurnId:expect.any(String),requestText:text});
  expect(JSON.stringify(card)).not.toContain('这个内部讨论');
  const id=(await f.post('/api/chats',{projectId:'prj_demo'})).json().id;
  const other=(await f.post('/api/chats/'+id+'/task-card',{text,requestId:'make'})).json();
  expect(other.diffOnly).toBeUndefined();
});

it('keeps read-only constraints, asks before carrying a scope and starts a fresh task without the previous restriction', async () => {
  const f = await fixture();
  const previous = await say(f,'只给建议，不要修改代码，只查 iOS 端。内部细节不要转发。');
  const card = TaskCard.parse((await f.post(f.path, {text:'继续看刚才的登录问题',requestId:'check'})).json());
  expect(card).toMatchObject({workType:'analysis',limitTurnId:previous,coveredThrough:null});
  expect(JSON.stringify(card)).not.toContain('内部细节');
  const url = f.path+'/'+card.id;
  const result = await f.post(url+'/adjust',{expectedVersion:1,followUp:{turnId:previous,action:'apply',criterion:'只查 iOS 端'}});
  expect(result.statusCode,result.body).toBe(200);
  expect(result.json().acceptance.at(-1)).toBe('只查 iOS 端');
  expect((await f.post(url+'/dismiss',{expectedVersion:2})).statusCode).toBe(200);
  const fresh = TaskCard.parse((await f.post(f.path,{text:'新建任务，修复导入功能',requestId:'fresh'})).json());
  expect(fresh.workType).toBe('bugfix');
  expect(fresh.limitTurnId).toBeUndefined();
});

it('acknowledges concrete extra deliverables after a read-only draft without asking for them again',async()=>{
  const f=await fixture();
  const text='只读分析当前项目。只检查 apps/web/src/v3/goals/intent.ts 中的汇报规则。';
  const card=TaskCard.parse((await f.post(f.path,{text,requestId:'draft',repositoryAnalysis:true})).json());
  await say(f,'请同时给出两句话，分别说明何时会和不会预填周报。');
  const after=(await f.app.inject({url:f.path.replace('/task-card',''),headers:f.headers})).json();
  expect(after.turns.at(-1).reply).toContain('更新这张卡');
  expect((await f.post(f.path+'/'+card.id+'/start',{expectedVersion:card.version,requestId:'start'})).statusCode).toBe(409);
});

it('answers questions with the current private draft only while it is open', async () => {
  const f = await fixture();
  const text = '只读分析当前项目。只检查 apps/web/src/v3/goals/intent.ts 中的汇报规则。';
  const card = TaskCard.parse((await f.post(f.path, {text, requestId:'draft', repositoryAnalysis:true})).json());
  const model = vi.spyOn(FakeChatRuntime.prototype, 'run');
  try {
    const question = '请问刚才说的范围是哪些文件？';
    await say(f, question);
    const turn = model.mock.calls.at(-1)?.[0];
    expect(turn?.text).toBe(question);
    expect(turn?.draft).toMatchObject({requestText:text, acceptance:card.acceptance});
    expect(turn?.draft).not.toHaveProperty('assignments');
    await say(f, '再帮我列出两个相反的例子');
    expect(model).toHaveBeenCalledTimes(1);
    expect((await f.post(f.path+'/'+card.id+'/dismiss',{expectedVersion:card.version})).statusCode).toBe(200);
    await say(f, '请问接下来可以做什么？');
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls.at(-1)?.[0].draft).toBeUndefined();
  } finally { model.mockRestore(); }
});

it('requires a decision on each post-draft message, then shares only confirmed criteria with the same task',async()=>{
  const f=await fixture();
  await f.cp.createEmployee({requestId:'analyst',templateId:'architect',name:'分析员',skills:['observe'],
    responsibility:'排查原因',projectIds:['prj_demo']}, 'analyst');
  const text='帮我分析这个项目的登录逻辑，只给修复建议，不要修改代码';
  const card=TaskCard.parse((await f.post(f.path,{text,requestId:'draft'})).json());
  expect(card.workType).toBe('analysis');
  const url=f.path+'/'+card.id;
  const first=await say(f,'只查 iOS 端。这个内部说明别转发。');
  const after=(await f.app.inject({method:'GET',url:f.path.replace('/task-card',''),headers:f.headers})).json();
  expect(after.turns.at(-1).reply).toContain('更新这张卡');
  const second=await say(f,'顺便问一句，你怎么看这个方案？');
  const start=(expectedVersion:number)=>f.post(url+'/start',{expectedVersion,requestId:'launch'});
  expect((await start(1)).statusCode).toBe(409);
  const discuss={turnId:second,action:'discuss'};
  expect((await f.post(url+'/adjust',{expectedVersion:1,followUp:discuss})).statusCode).toBe(409);
  const criterion='只查 iOS 端，安卓先不看。';
  const change={expectedVersion:1,followUp:{turnId:first,action:'apply',criterion}};
  const applied=TaskCard.parse((await f.post(url+'/adjust',change)).json());
  expect(applied.acceptance.at(-1)).toBe(criterion);
  expect((await f.post(url+'/adjust',change)).statusCode).toBe(409);
  expect((await start(2)).statusCode).toBe(409);
  const saved=TaskCard.parse((await f.post(url+'/adjust',{expectedVersion:2,followUp:discuss})).json());
  expect(saved.acceptance).toEqual(applied.acceptance);
  expect((await f.app.inject({method:'GET',url:f.path,headers:f.headers})).json().coveredThrough).toBe(second);
  const res=await start(3);
  expect(res.statusCode,res.body).toBe(200);
  expect((await start(3)).json().taskId).toBe(res.json().taskId);
  const task=f.cp.store.mustTask(res.json().taskId);
  expect(task.work_kind).toBe('analysis');
  expect(task.goal).toContain(criterion);
  expect(task.goal+task.source_ref_json).not.toMatch(/内部说明|顺便问/);
  expect(f.cp.teamTimeline(task.id).items).toContainEqual(expect.objectContaining({kind:'request',text:expect.stringContaining(criterion)}));
});

describe('project chat task cards', () => {
  it('binds generation to project and input, coalesces requests and rejects stale changes', async () => {
    const { post, path, app, headers } = await fixture();
    const unbound = (await post('/api/chats', {})).json() as { id: string };
    expect((await post('/api/chats/' + unbound.id + '/task-card', { requestId: 'u', text: '修复文案' })).statusCode).toBe(422);
    expect((await post(path, { requestId: 'e' })).statusCode).toBe(422);
    const [a,b] = await Promise.all(['a','b'].map(requestId => post(path, { requestId, text: '修复文案' })));
    expect(a!.statusCode, a!.body).toBe(202);
    const card = TaskCard.parse(a!.json());
    expect(card).toMatchObject({ state: 'proposed', simulated: true, needsDesign: false, requestText: '修复文案' });
    const listTitle = async () => (await app.inject({ method:'GET', url:'/api/chats', headers })).json().chats
      .find((entry:{id:string}) => entry.id === card.chatId).title;
    expect(await listTitle()).toBe(card.title);
    expect(b!.json().id).toBe(card.id);
    expect((await post(path, { requestId: 'a', text: '另一需求' })).statusCode).toBe(409);
    expect((await post(path + '/' + card.id + '/adjust', { expectedVersion: 12, needsDesign: true })).statusCode).toBe(409);
    expect((await post(path + '/' + card.id + '/dismiss', { expectedVersion: 1 })).json().state).toBe('dismissed');
    expect(await listTitle()).toBe('新对话');
  });

  it('refreshes eligible reviewers on read without saving, reassigning or changing a dispatched team', async () => {
    const { cp, path, app, headers, post } = await fixture();
    const read = async () => TaskCard.parse((await app.inject({ url:path, headers })).json());
    await cp.createEmployee({ requestId:'dev', name:'开发', templateId:'fullstack-engineer', responsibility:'开发',
      skills:['code'], projectIds:['prj_demo'] }, 'dev');
    const draft = TaskCard.parse((await post(path, { requestId:'proposal', text:'修正退款汇总' })).json());
    expect(draft.eligibleEmployeeIds?.review).toEqual([]);
    const { body:{employee} } = await cp.createEmployee({ requestId:'review', name:'新评审', templateId:'review-engineer',
      responsibility:'评审', skills:['review'], projectIds:['prj_demo'] }, 'review');
    expect(await read()).toEqual({ ...draft, eligibleEmployeeIds:{ ...draft.eligibleEmployeeIds, review:[employee.id] } });
    const endpoint = path + '/' + draft.id;
    const edited = TaskCard.parse((await post(endpoint + '/adjust', { expectedVersion:draft.version,
      assignments:draft.assignments.map(a => ({stage:a.stage, employeeId:a.stage === 'review' ? employee.id : a.employeeId})) })).json());
    expect(edited.version).toBe(draft.version + 1);
    expect(edited.assignments).toContainEqual({ stage:'review', employeeId:employee.id, problem:null });
    const toggle = (state:'paused'|'ready') => cp.store.patchEmployee(employee.id, cp.store.mustEmployee(employee.id).version, {state});
    toggle('paused');
    expect(await read()).toEqual({ ...edited, eligibleEmployeeIds:{ ...edited.eligibleEmployeeIds, review:[] } });
    expect((await post(endpoint + '/start', { expectedVersion:edited.version, requestId:'paused' })).statusCode).toBe(409);
    toggle('ready');
    for (const status of ['needs_setup', 'suspended']) {
      cp.store.database.run('UPDATE employee_projects SET status=? WHERE employee_id=?', status, employee.id);
      expect((await read()).eligibleEmployeeIds?.review).toEqual([]);
      expect((await post(endpoint + '/start', { expectedVersion:edited.version, requestId:status })).statusCode).toBe(409);
    }
    cp.store.database.run("UPDATE employee_projects SET status='ready' WHERE employee_id=?", employee.id);
    const started = await post(endpoint + '/start', { expectedVersion:edited.version, requestId:'start' });
    expect(started.statusCode, started.body).toBe(200);
    toggle('paused');
    expect(await read()).toEqual(started.json().card);
  });

  it('charges only new card generations and emits a bounded retry hint', async () => {
    const { post, path } = await fixture();
    for (let i = 0; i < 6; i++) expect((await post(path, { requestId: 'g' + i, text: '变更' + i })).statusCode).toBe(202);
    expect((await post(path, { requestId: 'repeat', text: '变更5' })).statusCode).toBe(202);
    const excess = await post(path, { requestId: 'extra', text: '另一项' });
    expect(excess.statusCode).toBe(429);
    expect(Number(excess.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('proposes only a report for an explicit repository question and rechecks eligibility after setup', async () => {
    const { cp, path, post } = await fixture();
    const text = '分析一下当前这个代码库';
    const first = { requestId: 'inspect', text, repositoryAnalysis: true };
    const draft = TaskCard.parse((await post(path, first)).json());
    expect(draft).toMatchObject({ title: text, workType: 'analysis', state: 'proposed', startedTaskId: null, needsDesign: false });
    expect((await post(path, { requestId: 'inspect', text })).statusCode).toBe(409);
    const standard = TaskCard.parse((await post(path, { requestId: 'standard', text })).json());
    expect(standard.id).not.toBe(draft.id);
    const { body: { employee } } = await cp.createEmployee({ requestId: 'staff', templateId:'architect', name: '项目分析员',
      skills:['observe'], responsibility:'只读分析', projectIds:['prj_demo'] },'staff');
    const card = TaskCard.parse((await post(path, { ...first, requestId: 'again' })).json());
    expect(card.assignments).toEqual([{ stage: 'design', employeeId: employee.id, problem: null }]);
    const started = await post(path + '/' + card.id + '/start', { requestId: 'begin', expectedVersion: card.version });
    expect(started.statusCode, started.body).toBe(200);
    expect(cp.store.mustTask(started.json().taskId)).toMatchObject({ work_kind:'analysis', employee_id: employee.id });
  });

  it('keeps the full repository question through editing, with a short title and no write stage', async () => {
    const { cp, path, post } = await fixture();
    const { body:{ employee } } = await cp.createEmployee({ requestId:'analyst', templateId:'architect', name:'分析员',
      skills:['observe'], responsibility:'排查原因', projectIds:['prj_demo'] }, 'analyst');
    const text = '订单导入'.repeat(20) + '问题\n同一文件重试为什么多两行？';
    const card = TaskCard.parse((await post(path, { requestId:'read', preferredEmployeeId:employee.id, text, repositoryAnalysis:true })).json());
    expect(card.title.length).toBeLessThanOrEqual(80);
    expect(card).toMatchObject({state:'proposed', workType:'analysis', requestText:text, startedTaskId:null});
    const url = path + '/' + card.id;
    expect((await post(url+'/adjust',{expectedVersion:1,needsDesign:true})).statusCode).toBe(400);
    const updated = TaskCard.parse((await post(url+'/adjust',{expectedVersion:1,acceptance:['给出文件和行号']})).json());
    const start = await post(url+'/start', {requestId:'start', expectedVersion:updated.version});
    expect(start.statusCode, start.body).toBe(200);
    expect(cp.store.mustTask(start.json().taskId)).toMatchObject({ work_kind:'analysis', employee_id:employee.id,
      goal: expect.stringContaining(text+'\n\n验收：\n给出文件和行号') });
    expect(cp.teamTimeline(start.json().taskId).items).toContainEqual(expect.objectContaining({
      kind:'request', text: text+'\n验收：\n1. 给出文件和行号' }));
  });

  it('binds the requested employee to generation, caching and retries without self review', async () => {
    const {cp,path,post} = await fixture();
    const ids:string[] = [];
    for (const name of Array.from({length:21}, (_,i)=>'研发'+i)) {
      const {body:{employee}} = await cp.createEmployee({requestId:name, name, skills:['code','review'],
        responsibility:'修复问题', projectIds:['prj_demo']},name);
      ids.push(employee.id);
    }
    ids.sort((a,b)=>b.localeCompare(a)); // The first choice lies beyond the default roster limit.
    const first = {requestId:'a',text:'修复订单导入',preferredEmployeeId:ids[0]};
    const card = TaskCard.parse((await post(path,first)).json());
    expect(card.assignments.find(a=>a.stage==='build')?.employeeId).toBe(ids[0]);
    expect(card.eligibleEmployeeIds?.build.length).toBeLessThanOrEqual(20);
    expect((await post(path,{...first,preferredEmployeeId:ids[1]})).statusCode).toBe(409);
    const second = TaskCard.parse((await post(path,{...first,requestId:'b',preferredEmployeeId:ids[1]})).json());
    expect(card.id).not.toBe(second.id);
    expect(second.assignments.find(a=>a.stage==='build')?.employeeId).toBe(ids[1]);
    expect(second.assignments.find(a=>a.stage==='review')?.employeeId).not.toBe(ids[1]);
    expect((await post(path,{...first,requestId:'missing',preferredEmployeeId:'unknown'})).statusCode).toBe(409);
    expect((await post(path,{...first,requestId:'forbidden',repositoryAnalysis:true})).statusCode).toBe(409);
  });

  it('preselects patch-only delivery from an explicit restriction even before editing the criteria', async () => {
    const {path,post} = await fixture();
    for (const text of ['修复重复导入，只交付代码差异。','开发筛选，不推送分支','修改按钮文案，仅提供 diff']) {
      const card = TaskCard.parse((await post(path,{requestId:text,text})).json());
      expect(card.diffOnly).toBe(true);
      expect(card.diffOnlyRequired).toBeUndefined();
    }
    const normal = TaskCard.parse((await post(path,{requestId:'normal',text:'修复重复导入并提交 PR'})).json());
    expect(normal.diffOnly).toBeUndefined();
  });

  it('keeps dispatch atomic with chat deletion and retains the started task after removal', async () => {
    const { cp, path, app, headers, post } = await fixture();
    await cp.createEmployee({ requestId:'staff', templateId:'architect', name:'项目分析员',
      skills:['observe'], responsibility:'只读分析', projectIds:['prj_demo'] }, 'staff');
    const card = TaskCard.parse((await post(path, {requestId:'draft', text:'分析当前仓库', repositoryAnalysis:true})).json());
    const remove = () => app.inject({method:'DELETE', url:'/api/chats/' + card.chatId, headers});
    const create = cp.createSession.bind(cp);
    let duringStart: number | undefined;
    // A second tab confirms deletion after dispatch, before the result can be attached to the card.
    vi.spyOn(cp,'createSession').mockImplementationOnce(async (...args) => {
      const response = await create(...args);
      duringStart = (await remove()).statusCode;
      return response;
    });
    const started = await post(path + '/' + card.id + '/start', {requestId:'start', expectedVersion:card.version});
    expect(duringStart).toBe(409);
    expect(started.statusCode, started.body).toBe(200);
    expect((await remove()).statusCode).toBe(204);
    expect((await app.inject({url:path, headers})).statusCode).toBe(404);
    expect(cp.store.mustTask(started.json().taskId).work_kind).toBe('analysis');
  });

  it('keeps a read-only request read-only through edits, acceptance, and recovery', async () => {
    const { cp, path, post, dir, app, headers, scheduler } = await fixture();
    for (const [name, templateId, skill] of [['架构','architect','observe'], ['开发','fullstack-engineer','code']] as const) {
      await cp.createEmployee({ requestId: name, name, templateId, responsibility: name, skills: [skill], projectIds: ['prj_demo'] }, name);
    }
    const card = TaskCard.parse((await post(path, { requestId: 'inspect', text: '只读排查数据库迁移失败原因' })).json());
    expect(card).toMatchObject({ workType: 'analysis', needsDesign: false, assignments: [{ stage: 'design' }] });
    const endpoint = path + '/' + card.id;
    expect((await post(endpoint + '/adjust', { expectedVersion: 1, needsDesign: true })).statusCode).toBe(400);
    expect((await post(endpoint + '/adjust', { expectedVersion: 1, diffOnly: true })).statusCode).toBe(400);
    const first = await post(endpoint + '/start', { expectedVersion: 1, requestId: 'inspect-start' });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().card.startedPlan.mode).toBe('analysis');
    const task = cp.store.mustTask(first.json().taskId);
    expect(task).toMatchObject({ work_kind: 'analysis', state: 'review', analysis_mode: 'code_only' });
    await cp.decide(task.id, task.delivery_version, { expectedVersion: task.version, decision: 'accept' }, 'approve');
    await cp.designHandoffs.recover();
    expect(cp.store.database.all('SELECT id FROM tasks WHERE derived_from=?', task.id)).toEqual([]);
    expect(cp.store.database.all('SELECT * FROM design_handoffs WHERE design_task_id=?', task.id)).toEqual([]);
    expect(cp.store.database.all('SELECT * FROM external_ops WHERE task_id=?', task.id)).toEqual([]);
    expect(cp.getSession(task.id).session.taskCard?.stage).toBe('analysis');
    const chats = openChatDatabase(dir + '/starmate-chats.sqlite');
    try {
      chats.run("UPDATE chat_task_cards SET card_json=?, state='proposed',version=1 WHERE id=?", JSON.stringify(card), card.id);
      await scheduler.tick(new Date());
      expect((await app.inject({ url: path, headers })).json()).toMatchObject({ state: 'started', startedTaskId: task.id });
      expect(cp.store.database.all('SELECT id FROM tasks')).toHaveLength(1);
    } finally { chats.raw.close(); }
  });

  it('separates report verification from repair and rechecks the latest accepted document at launch', async () => {
    const {cp,path,post}=await fixture();
    await cp.createEmployee({requestId:'both',templateId:'fullstack-engineer',name:'全栈',skills:['observe','code'],
      responsibility:'分析和开发',projectIds:['prj_demo']},'both');
    const draft=TaskCard.parse((await post(path,{requestId:'analysis',text:'核对重复导入',repositoryAnalysis:true})).json());
    const start=(card:Card)=>post(path+'/'+card.id+'/start',{requestId:'start-'+card.id,expectedVersion:card.version});
    const task=cp.store.mustTask((await start(draft)).json().taskId);
    const report=cp.store.artifacts(task.id).find(a=>a.kind==='report')!;
    const ref={taskId:task.id,deliveryVersion:task.delivery_version,reportHash:report.sha256};
    const repair={requestId:'repair',text:'核实后修复重复导入，保留按渠道汇总。',report:{...ref,action:'repair',attachAdvice:true}};
    expect((await post(path,repair)).statusCode).toBe(409);
    await cp.decide(task.id, task.delivery_version, {expectedVersion:task.version,decision:'accept'},'approve');
    const verify={requestId:'verify',text:'只核实金额为空的情况',repositoryAnalysis:true,report:{...ref,action:'verify'}};
    const read=TaskCard.parse((await post(path,verify)).json());
    expect(read).toMatchObject({workType:'analysis',repositoryAnalysis:true,reportSource:{...ref,action:'verify'}});
    const checked=cp.store.mustTask((await start(read)).json().taskId);
    expect(checked.work_kind).toBe('analysis');
    expect(cp.store.inputs(checked.id).find(i=>i.kind==='source_report')?.text).toContain(report.sha256);
    const fix=TaskCard.parse((await post(path,repair)).json());
    expect(fix).toMatchObject({workType:'bugfix',diffOnlyRequired:true,diffOnly:true,reportSource:{...ref,action:'repair'}});
    expect((await post(path,{...repair,requestId:'limit',text:'只给修复建议，不要修改代码'})).statusCode).toBe(400);
    expect((await post(path+'/'+fix.id+'/adjust',{expectedVersion:1,diffOnly:false})).json().error.code).toBe('forbidden');
    const build=cp.store.mustTask((await start(fix)).json().taskId);
    expect(build.goal).toContain('保留按渠道汇总');
    const reference=JSON.parse(cp.store.inputs(build.id).find(i=>i.kind==='source_report')!.text);
    expect(reference.referenceOnly).toContain(JSON.parse(report.data_json).recommendation);
    expect(reference.referenceOnly).not.toContain(repair.text);
    expect(build.goal).not.toContain(reference.referenceOnly);
    expect(isDiffOnlyCard(build)).toBe(true);
    expect(cp.teamTimeline(build.id).items.some(i=>i.text.includes(task.public_number!+' · v1') &&
      i.text.includes('保留按渠道汇总'))).toBe(true);
    const stale=TaskCard.parse((await post(path,{...verify,text:'只核实另一条记录',requestId:'stale'})).json());
    cp.store.database.run('UPDATE artifacts SET sha256=? WHERE id=?','0'.repeat(64),report.id);
    expect((await start(stale)).statusCode).toBe(409);
    expect((await post(path,{...repair,requestId:'stale-repair'})).statusCode).toBe(409);
    expect(cp.store.database.all('SELECT id FROM tasks')).toHaveLength(3);
  });

  it('locks independent workspaces to diff delivery on the server and rejects widening the scope', async () => {
    const { cp, path, post } = await fixture();
    markIndependentWorkspace(cp.store, cp.store.mustProject('prj_demo'));
    const card = TaskCard.parse((await post(path, { requestId: 'scope', text: '修正退款汇总' })).json());
    expect(card).toMatchObject({ diffOnlyRequired: true, diffOnly: true });
    expect(TaskCard.safeParse({ ...card, diffOnly: false }).success).toBe(false);
    const adjust = path + '/' + card.id + '/adjust';
    expect((await post(adjust, { expectedVersion: 1, diffOnly: false })).json().error.code).toBe('forbidden');
    expect((await post(adjust, { expectedVersion: 1, acceptance: ['检查退款汇总'] })).json())
      .toMatchObject({ diffOnlyRequired: true, diffOnly: true, version: 2 });
  });

  it('freezes edited checks and a non-publishing ceiling before planning, even if the model asks for a PR', async () => {
    const { cp, path, post, app, headers, runtime } = await fixture();
    for (const [name, templateId, skill] of [['开发','fullstack-engineer','code'], ['评审','review-engineer','review']] as const) {
      await cp.createEmployee({ requestId: name, name, templateId, responsibility: name, skills: [skill], projectIds: ['prj_demo'] }, name);
    }
    const card = TaskCard.parse((await post(path, { requestId: 'propose', text: '修正退款汇总' })).json());
    const url = path + '/' + card.id;
    const reviewId = card.assignments.find(a => a.stage === 'review')!.employeeId!;
    cp.store.patchEmployee(reviewId, cp.store.mustEmployee(reviewId).version, { state: 'paused' });
    const acceptance = ['同号只计一次，合计 500 分', '执行 node test/check.mjs'];
    const edit = { expectedVersion: card.version, acceptance, diffOnly: true };
    const saved = TaskCard.parse((await post(url + '/adjust', edit)).json());
    expect(saved).toMatchObject({ state: 'proposed', acceptance, version: 2, diffOnly: true,
      title: card.title, requestText: card.requestText, assignments: card.assignments });
    expect((await app.inject({ url: path, headers })).json()).toEqual(saved);
    expect((await post(url + '/adjust', { ...edit, diffOnly: false })).statusCode).toBe(409);
    expect((await post(url + '/start', { expectedVersion: 1, requestId: 'stale' })).statusCode).toBe(409);
    expect((await post(url + '/start', { expectedVersion: 2, requestId: 'offline' })).statusCode).toBe(409);
    expect(cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
    cp.store.patchEmployee(reviewId, cp.store.mustEmployee(reviewId).version, { state: 'ready' });
    const assigned = TaskCard.parse((await post(url + '/adjust', { expectedVersion: 2, needsDesign: false,
      assignments: card.assignments.map(({ stage, employeeId }) => ({ stage, employeeId })) })).json());
    expect(assigned).toMatchObject({ acceptance, version: 3, diffOnly: true });
    const run = runtime.run.bind(runtime);
    const capabilities: unknown[] = [];
    vi.spyOn(runtime, 'run').mockImplementation(async ctx => {
      const result = await run(ctx);
      if (result.type === 'plan') {
        capabilities.push(ctx.snapshot.publisherCapabilities);
        return { ...result, plan: { ...result.plan, delivery: 'merge_request' as const } };
      }
      return result;
    });
    const start = await post(url + '/start', { expectedVersion: 3, requestId: 'approved' });
    expect(start.statusCode, start.body).toBe(200);
    const task = cp.store.mustTask(start.json().taskId);
    expect(task.state).toBe('review');
    expect(isDiffOnlyCard(task)).toBe(true);
    expect(() => isDiffOnlyCard({ ...task, source_ref_json: '{}' })).toThrow();
    expect(capabilities).toEqual([[]]);
    expect(task.goal).toContain(acceptance.join('\n- '));
    expect(CardSource.parse(JSON.parse(task.source_ref_json))).toMatchObject({ acceptance, diffOnly: true });
    expect(cp.store.getPlan(task.plan_version_id!)?.delivery).toBe('diff');
    expect(cp.store.latestEvidence(task.id)?.passed).toBe(1);
    expect(cp.store.database.all('SELECT * FROM external_ops WHERE task_id=?', task.id)).toEqual([]);
    expect(cp.teamTimeline(task.id).items.find(i => i.kind === 'request')?.text).toContain('仅交付代码差异');
    expect((await post(url + '/adjust', { expectedVersion: start.json().card.version, diffOnly: false })).statusCode).toBe(409);
  }, 120_000);

  it('starts a new isolated development task at the exact accepted delivery after its workspace is removed', async () => {
    const { cp, path, post } = await fixture();
    await cp.createEmployee({ requestId: 'baseline-dev', name: '开发', templateId: 'fullstack-engineer',
      responsibility: '开发', skills: ['code'], projectIds: ['prj_demo'] }, 'baseline-dev');
    const proposed = TaskCard.parse((await post(path, { requestId: 'first', text: '修改第一个模块' })).json());
    const first = TaskCard.parse((await post(path + '/' + proposed.id + '/adjust', {
      expectedVersion: proposed.version, diffOnly: true,
    })).json());
    const response = await post(path + '/' + first.id + '/start', { expectedVersion: first.version, requestId: 'run-first' });
    expect(response.statusCode, response.body).toBe(200);
    const source = cp.store.mustTask(response.json().taskId);
    const evidence = cp.store.latestEvidence(source.id)!;
    expect(source.state, source.failure_json ?? undefined).toBe('review');
    expect(evidence.passed).toBe(1);
    expect(evidence.commit_sha).not.toBe(source.base_sha);
    const baseline = { taskId: source.id, deliveryVersion: source.delivery_version, evidenceId: evidence.id };
    const chat = (await post('/api/chats', { projectId: source.project_id })).json();
    const nextPath = '/api/chats/' + chat.id + '/task-card';
    const next = { requestId: 'next-module', text: '在第一个模块的基础上修改第二个模块', baseline };
    expect((await post(nextPath, next)).statusCode).toBe(409);
    const checks = (JSON.parse(evidence.checks_json) as {result: string}[])
      .flatMap((check, index) => check.result === 'unverified' ? [index] : []);
    await cp.decide(source.id, source.delivery_version, { expectedVersion: source.version, decision: 'accept',
      ...(checks.length ? { manualConfirmation: { evidenceId: evidence.id, checkIndexes: checks } } : {}) }, 'accept-first');
    removeTestDir(source.workspace_path!);
    expect((await post(nextPath, { ...next, baseline: { ...baseline, evidenceId: 'other-evidence' } })).statusCode).toBe(409);
    const draftResponse = await post(nextPath, next);
    expect(draftResponse.statusCode, draftResponse.body).toBe(202);
    const draft = TaskCard.parse(draftResponse.json());
    expect(draft).toMatchObject({ diffOnlyRequired: true, baseline: { ...baseline, commitSha: evidence.commit_sha } });
    const launch = await post(nextPath + '/' + draft.id + '/start', { expectedVersion: draft.version, requestId: 'run-next' });
    expect(launch.statusCode, launch.body).toBe(200);
    const task = cp.store.mustTask(launch.json().taskId);
    expect(task.base_sha).toBe(evidence.commit_sha);
    expect(task.workspace_path).not.toBe(source.workspace_path);
    expect(gitOk(task.workspace_path!, ['merge-base', '--is-ancestor', evidence.commit_sha, 'HEAD'], task.home_path!)).toBe('');
    const result = cp.store.latestEvidence(task.id);
    expect(result).toMatchObject({ base_sha: evidence.commit_sha, passed: 1 });
    expect(gitOk(cp.store.mustProject(source.project_id).repo_path, ['rev-parse', 'HEAD'], task.home_path!)).toBe(source.base_sha);
  }, 120_000);

  it('starts a direct build with its reviewer exactly once and requires a valid assignment', async () => {
    const { cp, path, post } = await fixture();
    for (const [name, templateId, skill] of [['开发','fullstack-engineer','code'], ['评审','review-engineer','review']] as const) {
      await cp.createEmployee({ requestId: name, name, templateId, responsibility: name, skills: [skill], projectIds: ['prj_demo'] }, name);
    }
    const card = TaskCard.parse((await post(path, { requestId: 'direct', text: '修正文案' })).json());
    const buildId = card.assignments.find(a => a.stage === 'build')!.employeeId!;
    const reviewId = card.assignments.find(a => a.stage === 'review')!.employeeId!;
    expect(card.needsDesign).toBe(false);
    expect(reviewId).toBeTruthy();
    const url = path + '/' + card.id + '/start';
    const body = { expectedVersion: card.version, requestId: 'direct-start' };
    cp.store.patchEmployee(reviewId, cp.store.mustEmployee(reviewId).version, { state: 'paused' });
    expect((await post(url, body)).statusCode).toBe(409);
    expect(cp.store.database.get('SELECT 1 FROM card_stage_tasks WHERE card_id=?', card.id)).toBeUndefined();
    cp.store.patchEmployee(reviewId, cp.store.mustEmployee(reviewId).version, { state: 'ready' });
    const [first, repeated] = await Promise.all([post(url, body), post(url, body)]);
    expect(first.statusCode, first.body).toBe(200);
    expect(repeated.json().taskId).toBe(first.json().taskId);
    const task = cp.store.mustTask(first.json().taskId);
    expect(task).toMatchObject({ work_kind: 'code', derived_from: null, employee_id: buildId });
    expect(isDiffOnlyCard(task)).toBe(false);
    expect(cp.store.v3.teamMembers(task.id).map(member => member.employee_id).sort()).toEqual([buildId, reviewId].sort());
    expect(cp.store.database.all('SELECT stage FROM card_stage_tasks WHERE card_id=?', card.id)).toEqual([{stage:'build'}]);
  }, 120_000);

  it('requires an accepted design, creates one build and returns it after recovery', async () => {
    const { cp, runtime, app, headers, post, path } = await fixture();
    for (const [name, skill, templateId] of [['架构','observe','architect'], ['开发','code','fullstack-engineer'], ['评审','review','review-engineer']] as const) {
      await cp.createEmployee({ requestId: 'hire-' + skill, name, templateId, responsibility: name, skills: [skill], projectIds: ['prj_demo'] }, 'hire-' + skill);
    }
    const proposed = TaskCard.parse((await post(path, { requestId: 'card', text: '数据库迁移和接口变更' })).json());
    const card: Card = TaskCard.parse((await post(path + '/' + proposed.id + '/adjust',
      { expectedVersion: proposed.version, acceptance: ['兼容已有数据', '验证回滚方案'], diffOnly: true })).json());
    const assignment = (stage: string) => card.assignments.find(a => a.stage === stage)?.employeeId;
    expect(assignment('design')).toBeTruthy(); expect(assignment('build')).toBeTruthy();
    const endpoint = path + '/' + card.id + '/start';
    const body = { expectedVersion: card.version, requestId: 'start' };
    const response = await post(endpoint, body);
    expect(response.statusCode, response.body).toBe(200);
    const firstVersion = cp.store.mustTask(response.json().taskId as string);
    expect(firstVersion.state).toBe('review');
    await cp.decide(firstVersion.id, firstVersion.delivery_version, { expectedVersion: firstVersion.version, decision: 'reject', comment: '补充回滚步骤' }, 'revise');
    expect(cp.store.database.get('SELECT 1 FROM tasks WHERE derived_from=?', firstVersion.id)).toBeUndefined();
    const design = cp.store.mustTask(firstVersion.id);
    expect(design.delivery_version).toBeGreaterThan(firstVersion.delivery_version);
    expect(design).toMatchObject({ work_kind: 'analysis', analysis_mode: 'code_only', state: 'review', employee_id: assignment('design') });
    expect(cp.store.database.get('SELECT 1 FROM tasks WHERE derived_from=?', design.id)).toBeUndefined();
    expect((await post(endpoint, body)).json().taskId).toBe(design.id);
    const coder = cp.store.mustEmployee(assignment('build')!);
    cp.store.patchEmployee(coder.id, coder.version, { state: 'paused' });
    await cp.decide(design.id, design.delivery_version, { expectedVersion: design.version, decision: 'accept' }, 'accept');
    const read = async () => TaskCard.parse((await app.inject({ url: path, headers })).json());
    expect((await read()).designHandoff).toMatchObject({ state: 'paused', pausedReason: 'employee_not_ready' });
    cp.store.patchEmployee(coder.id, cp.store.mustEmployee(coder.id).version, { state: 'ready' });
    const planningNotes: unknown[] = [];
    const run = runtime.run.bind(runtime);
    vi.spyOn(runtime, 'run').mockImplementation(async ctx => {
      if (ctx.nodeType === 'understand') planningNotes.push(...ctx.snapshot.notes ?? []);
      return run(ctx);
    });
    const retried = await post('/api/sessions/' + design.id + '/design-handoff/retry', {});
    expect(retried.statusCode, retried.body).toBe(200);
    expect(retried.json().handoff).toMatchObject({ state: 'done' });
    const current = await read();
    expect(current.designHandoff?.state).toBe('done');
    const build = cp.store.mustTask(current.startedPlan!.buildTaskId!);
    expect(build).toMatchObject({ employee_id: coder.id, derived_from: design.id, source_kind: 'task_card', work_kind: 'code' });
    const note = cp.store.inputs(build.id).find(x => x.kind === 'source_report')!;
    expect(planningNotes).toContainEqual(note);
    expect(cp.getSession(design.id).session.taskCard?.continuedIn).toEqual({ taskId: build.id, publicNumber: build.public_number });
    const timeline = cp.teamTimeline(build.id).items;
    expect(timeline).toContainEqual(expect.objectContaining({ taskId: design.id, kind: 'message', text: '补充回滚步骤' }));
    expect(timeline).toContainEqual(expect.objectContaining({ taskId: design.id, kind: 'decision', text: '第 2 版已验收' }));
    expect(design.goal).toContain('请只读阅读代码');
    const requests = timeline.filter(item => item.kind === 'request');
    expect(requests.find(item => item.taskId === design.id)).toMatchObject({
      actor: { kind: 'user' }, text: card.title + '\n验收：\n1. 兼容已有数据\n2. 验证回滚方案\n仅交付代码差异，不推送分支或创建合并请求。',
    });
    expect(requests.find(item => item.taskId === build.id)).toMatchObject({
      actor: { kind: 'platform' }, text: expect.stringContaining('按已确认方案开发：' + card.title),
    });
    expect(requests.map(item => item.text).join('')).not.toContain('请只读阅读代码');
    expect(timeline).toContainEqual(expect.objectContaining({ taskId: design.id, kind: 'handoff', text: '方案已确认，已转交 ' + coder.name }));
    expect(timeline.some(item => item.text === note.text)).toBe(false);
    const approved = cp.store.artifacts(design.id).find(a => a.kind === 'report' && a.delivery_version === design.delivery_version)!;
    const report = JSON.parse(approved.data_json);
    const material = JSON.parse(note.text);
    expect(material).toMatchObject({ source: 'untrusted_accepted_design', taskId: design.id, deliveryVersion: design.delivery_version,
      baseSha: design.base_sha, reportHash: approved.sha256, truncated: false });
    for (const text of [report.conclusion, report.recommendation, report.notRuledOut[0], report.claims[0].text]) expect(material.report).toContain(text);
    const source = CardSource.parse(JSON.parse(build.source_ref_json));
    expect(source).toMatchObject({ acceptance: card.acceptance, diffOnly: true });
    expect(isDiffOnlyCard(build)).toBe(true);
    expect(isDiffOnlyCard(design)).toBe(false);
    expect(() => acceptedDesignInput(cp.store, design.project_id, { ...source, diffOnly: undefined }, design.id, design.delivery_version)).toThrow();
    expect(() => acceptedDesignInput(cp.store, design.project_id, { ...source, acceptance: ['更换验收'] }, design.id, design.delivery_version)).toThrow();
    expect(() => acceptedDesignInput(cp.store, design.project_id, { ...source, cardId: 'another-card' }, design.id, design.delivery_version)).toThrow();
    expect(() => acceptedDesignInput(cp.store, design.project_id, source, design.id, design.delivery_version + 1)).toThrow();
    cp.store.database.run("UPDATE design_handoffs SET state='pending',build_task_id=NULL WHERE design_task_id=?", design.id);
    await cp.designHandoffs.recover();
    expect((await read()).startedPlan?.buildTaskId).toBe(build.id);
    expect(cp.store.database.all('SELECT id FROM tasks WHERE derived_from=?', design.id)).toHaveLength(1);
    await cp.createProjectSystem('prj_demo', { kind: 'monitor', name: '合成监控', url: 'https://monitor.example.test/overview',
      environment: 'staging', accountLabel: 'fixture', howTo: '只读观察', readOnlyConfirmed: true }, 'register-observer');
    const monitored = TaskCard.parse((await post(path, { requestId: 'monitored', text: '数据库迁移的接口设计' })).json());
    expect(monitored.eligibleEmployeeIds?.design).not.toContain(assignment('design'));
    expect(monitored.assignments.find(a => a.stage === 'design')?.employeeId).toBeNull();
  }, 120_000);

  it.each(['offline reviewer', 'failed derive', 'crash before dispatch'])('commits acceptance once with %s', async fault => {
    const { cp, post, path } = await fixture();
    for (const [name, skill, templateId] of [['架构','observe','architect'], ['开发','code','fullstack-engineer'], ['评审','review','review-engineer']] as const) {
      await cp.createEmployee({ requestId: 'hire-' + skill, name, templateId, responsibility: name, skills: [skill], projectIds: ['prj_demo'] }, 'hire-' + skill);
    }
    const card = TaskCard.parse((await post(path, { requestId: 'design', text: '数据库迁移和接口变更' })).json());
    const started = await post(path + '/' + card.id + '/start', { expectedVersion: card.version, requestId: 'start' });
    const design = cp.store.mustTask(started.json().taskId as string);
    const reviewer = cp.store.mustEmployee(card.assignments.find(a => a.stage === 'review')!.employeeId!);
    if (fault === 'offline reviewer') cp.store.patchEmployee(reviewer.id, reviewer.version, { state: 'paused' });
    if (fault === 'failed derive') vi.spyOn(cp,'createSession').mockRejectedValueOnce(Error('fixture'));
    if (fault === 'crash before dispatch') vi.spyOn(cp.designHandoffs,'accepted').mockResolvedValueOnce();
    await cp.decide(design.id, design.delivery_version, { expectedVersion: design.version, decision: 'accept' }, 'accept');
    expect(cp.store.mustTask(design.id).state).toBe('done');
    expect(cp.store.reviews(design.id).filter(row => row.decision === 'accept')).toHaveLength(1);
    const builds = () => cp.store.database.all<{id:string}>('SELECT id FROM tasks WHERE derived_from=?',design.id);
    if (fault === 'failed derive') {
      expect(cp.getSession(design.id).session.taskCard?.handoff).toMatchObject({state:'paused',pausedReason:'derive_failed'});
      await cp.designHandoffs.recover();
      expect(builds()).toHaveLength(0);
      expect((await post('/api/sessions/' + design.id + '/design-handoff/retry', {})).statusCode).toBe(200);
    }
    if (fault === 'crash before dispatch') expect(builds()).toHaveLength(0);
    await Promise.all([cp.designHandoffs.recover(),cp.designHandoffs.recover()]);
    expect(builds()).toHaveLength(1);
    const build = cp.store.mustTask(builds()[0]!.id);
    expect(build.employee_id).toBe(card.assignments.find(a => a.stage === 'build')!.employeeId);
    expect(cp.store.eventsAfter(design.id,0).filter(event => event.type==='design.accepted')).toHaveLength(1);
    expect(cp.getSession(design.id).session.taskCard?.continuedIn?.taskId).toBe(build.id);
    expect(cp.store.eventsAfter(build.id,0).some(e=>e.type==='team.reviewer_unavailable')).toBe(fault==='offline reviewer');
    expect(cp.store.database.get('SELECT state,build_task_id FROM design_handoffs WHERE design_task_id=?',design.id)).toEqual({state:'done',build_task_id:build.id});
  });

  it('honors dispatch revocation at design acceptance and binds an explicit retry to the new dispatcher', async () => {
    const { server, dir, signIn } = openPair();
    cleanup.push(async () => { await server.release(); removeTestDir(dir); });
    await server.ready;
    const owner = await signIn('alice'), member = await signIn('bob');
    const registered = await owner.write('POST', '/projects', {requestId:'handoff',name:'方案交接测试',codeHostKind:'fake',
      repoPath:server.cp.store.mustProject('prj_demo').repo_path,firstOwner:{issuer,sub:'alice'}}, 'handoff');
    expect(registered.statusCode, registered.body).toBe(201);
    const projectId = registered.json().project.id;
    const projectPath = '/projects/' + projectId;
    const projectVersion = async () => (await owner.read('/projects')).json().projects.find((p: {id:string}) => p.id === projectId).version;
    const setRole = async (role: 'member' | 'viewer') => {
      const roster = (await owner.read(projectPath + '/members')).json();
      const changed = await owner.write('PUT', projectPath + '/members/' + member.userId, {role,expectedVersion:roster.version},role);
      expect(changed.statusCode, changed.body).toBe(200);
    };
    await setRole('member');
    for (const skill of ['observe','code']) {
      const hired = await owner.write('POST','/employees',{requestId:skill,name:skill,responsibility:'研发',skills:[skill],
        projectIds:[projectId],templateId:'fullstack-engineer'},skill);
      expect(hired.statusCode,hired.body).toBe(201);
    }
    expect((await owner.write('POST', projectPath + '/config', {expectedVersion:await projectVersion(),
      commands:[{id:'tests',kind:'test',command:'node test/check.mjs',cwd:'.',required:true,resultFormat:'starmate'}]}, 'config')).statusCode).toBe(200);
    expect((await owner.write('POST', projectPath + '/cloud', {expectedVersion:await projectVersion(),allowed:true,acknowledgeUpload:true},'cloud')).statusCode).toBe(200);
    const chat = await member.write('POST','/chats',{projectId},'chat');
    const cardPath = '/chats/' + chat.json().id + '/task-card';
    const card = TaskCard.parse((await member.write('POST',cardPath,{requestId:'plan',text:'数据库迁移与接口变更'},'plan')).json());
    const launch = await member.write('POST',cardPath + '/' + card.id + '/start',{expectedVersion:1,requestId:'design'},'design');
    expect(launch.statusCode,launch.body).toBe(200);
    const designId = launch.json().taskId;
    const state = () => server.cp.store.mustTask(designId);
    await expect.poll(() => state().state, {timeout:70_000}).toBe('review');
    const url = '/sessions/' + designId + '/deliveries/' + state().delivery_version + '/decision';
    const assigned = await owner.write('PUT','/sessions/' + designId + '/responsible-user',{expectedVersion:state().version,userId:owner.userId},'assign');
    expect(assigned.statusCode,assigned.body).toBe(200);
    await setRole('viewer');
    const accept = {expectedVersion:state().version,decision:'accept'};
    expect((await member.write('POST',url,accept,'revoked-review')).statusCode).toBe(403);
    const accepted = await owner.write('POST',url,accept,'accept');
    expect(accepted.statusCode,accepted.body).toBe(200);
    expect(server.cp.getSession(designId).session.taskCard?.handoff).toMatchObject({state:'paused',pausedReason:'dispatch_denied'});
    expect(server.cp.store.database.all('SELECT id FROM tasks WHERE derived_from=?',designId)).toHaveLength(0);
    const retry = '/sessions/' + designId + '/design-handoff/retry';
    expect((await member.write('POST',retry,{},'denied')).statusCode).toBe(403);
    const continued = await owner.write('POST',retry,{},'authorized');
    expect(continued.statusCode,continued.body).toBe(200);
    expect(continued.json().handoff.state).toBe('done');
    expect(server.cp.store.mustTask(continued.json().buildTaskId)).toMatchObject({created_by_user_id:owner.userId,project_id:projectId,derived_from:designId});
  }, 180_000);

  it('requires one owner per stage and rejects a second build assignment without silently choosing', async () => {
    const draft = { title:'订单增加渠道', acceptance:['兼容旧订单'], signals:['迁移'], needsDesign:true, workType:'feature', reasons:['需迁移'],
      assignments:[{stage:'design',employeeId:'a'}, {stage:'build',employeeId:'b'}, {stage:'build',employeeId:'t'}, {stage:'review',employeeId:'r'}] };
    let rules = '';
    const runtime: ChatRuntime = { async run({ system, emit }) { rules = system ?? ''; emit(JSON.stringify(draft)); } };
    const generate = () => modelTaskCard(runtime, '接口变更，补单测并交叉检查', new AbortController().signal);
    expect(await generate()).toBeNull();
    draft.assignments.pop();
    expect(await generate()).toBeNull();
    draft.assignments[2] = { stage: 'review', employeeId:'r' };
    expect(await generate()).toEqual(draft);
    expect(rules).toMatch(/每个 stage 最多出现一次/);
    expect(rules).toContain('test-engineer');
  });

  it('tracks one discovery draft across tabs and only links to tasks the caller can still read',async()=>{
    const {cp}=await fixture();
    const db=openChatDatabase(':memory:');
    const runtime:ChatRuntime={async run(){throw Error('unexpected runtime');}};
    const chat=new ChatService(db,runtime,()=>false);
    const cards=new TaskCards(db,chat,runtime,cp.store,true);
    cleanup.push(async()=>{await cards.close();await chat.close();db.raw.close();});
    const source={reportId:crypto.randomUUID(),ideaId:crypto.randomUUID()};
    const owner='alice',projectId='prj_demo';
    const make=()=>({owner,chatId:chat.createFromDiscovery(owner,projectId,source).id,authorize:()=>{}});
    const one=make(),two=make();
    const generate=(ctx:typeof one)=>cards.generate(ctx,{requestId:'draft',text:'修复导入时的重复记录'});
    const card=await generate(one);
    await expect(generate(two)).rejects.toMatchObject({code:'version_conflict'});
    const links=(who=owner,visible=true)=>cards.discoveryLinks(who,[source.reportId],()=>visible);
    expect(links()).toEqual([{...source,projectId,chatId:one.chatId,kind:'card',state:'proposed'}]);
    db.exec('ALTER TABLE chat_discovery_links DROP COLUMN card_id');
    const upgraded=new TaskCards(db,chat,runtime,cp.store,true);
    await upgraded.close();
    expect(links()).toMatchObject([{kind:'card',chatId:one.chatId}]);
    // Updates to a proposal advance the chat cursor, without changing which draft the user adopted.
    db.run("UPDATE chat_task_cards SET turn_seq=1,version=2,card_json=? WHERE id=?",
      JSON.stringify({...card,version:2,acceptance:[...card.acceptance,'只检查导入重试']}),card.id);
    expect(links()).toMatchObject([{kind:'card',chatId:one.chatId,state:'proposed'}]);
    await expect(generate(two)).rejects.toMatchObject({code:'version_conflict'});
    expect(links('bob')).toEqual([]);
    expect(cards.discoveryLinks(owner,[crypto.randomUUID()],()=>true)).toEqual([]);
    const now=new Date().toISOString();
    cp.store.database.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at)
      VALUES('linked','T-9031','导入','修复','dev','prj_demo','review','fixture','trace','{}',?,?)`,now,now);
    db.run("UPDATE chat_task_cards SET state='started',card_json=? WHERE id=?",
      JSON.stringify({...card,state:'started',startedTaskId:'linked'}),card.id);
    expect(links()).toEqual([{...source,projectId,kind:'task',taskId:'linked',state:'review'}]);
    expect(links(owner,false)).toEqual([]);
    await chat.remove(owner,one.chatId);
    expect(links()).toEqual([]);
    expect((await generate(two)).chatId).toBe(two.chatId);
  });

  it('follows a retry of a paused discovery draft without switching to unrelated work in the same chat',async()=>{
    const {cp}=await fixture();
    const db=openChatDatabase(':memory:');
    const runtime:ChatRuntime={async run(){throw Error('offline');}};
    const chat=new ChatService(db,runtime,()=>false);
    const cards=new TaskCards(db,chat,runtime,cp.store,false);
    cleanup.push(async()=>{await cards.close();await chat.close();db.raw.close();});
    const source={reportId:crypto.randomUUID(),ideaId:crypto.randomUUID()};
    const owner='alice',chatId=chat.createFromDiscovery(owner,'prj_demo',source).id;
    const ctx={owner,chatId,authorize:()=>{}};
    const links=()=>cards.discoveryLinks(owner,[source.reportId],()=>true);
    const text='核对导入重试记录';
    await cards.generate(ctx,{requestId:'first',text});
    expect(links()).toMatchObject([{kind:'card',state:'paused',chatId}]);
    const retry=await cards.generate(ctx,{requestId:'retry',text,repositoryAnalysis:true});
    expect(links()).toMatchObject([{kind:'card',state:'proposed',chatId}]);
    await cards.dismiss(ctx,retry.id,retry.version);
    await cards.generate(ctx,{requestId:'different',text:'检查文件名',repositoryAnalysis:true});
    expect(links()).toEqual([]);
  });

  it('regenerates after a prompt change but keeps the original receipt for idempotent retries', async () => {
    const { cp } = await fixture();
    const db = openChatDatabase(':memory:');
    const runtime: ChatRuntime = { async run() { throw Error('unexpected runtime'); } };
    const chat = new ChatService(db, runtime, () => false);
    const cards = new TaskCards(db, chat, runtime, cp.store, true);
    cleanup.push(async () => { await cards.close(); await chat.close(); db.raw.close(); });
    const ctx = { owner:'alice', chatId:chat.create('alice','prj_demo').id, authorize: () => {} };
    const make = (requestId: string) => cards.generate(ctx, {requestId,text:'迁移订单，更新接口和测试'});
    const first = await make('old');
    expect(first.assignments.find(a => a.stage === 'review')).toMatchObject({ employeeId: null, problem: null });
    db.run("UPDATE chat_task_cards SET prompt_version='previous' WHERE id=?", first.id);
    expect((await make('old')).id).toBe(first.id);
    const next = await make('new');
    expect(next.id).not.toBe(first.id);
    expect(db.get('SELECT prompt_version FROM chat_task_cards WHERE id=?',next.id)).toMatchObject({prompt_version:TASK_CARD_PROMPT_VERSION});
    expect((await make('again')).id).toBe(next.id);
  });

  it('persists invalid output and runtime failure without substituting simulated assignments', async () => {
    const { cp } = await fixture();
    const db = openChatDatabase(':memory:');
    let fail = false;
    const runtime: ChatRuntime = { async run({ emit }) { if (fail) throw Error('offline'); emit('{"title":"incomplete"}'); } };
    const chat = new ChatService(db, runtime, () => false);
    const cards = new TaskCards(db, chat, runtime, cp.store, false);
    cleanup.push(async () => { await cards.close(); await chat.close(); db.raw.close(); });
    const ctx = { owner: 'alice', chatId: chat.create('alice','prj_demo').id, authorize: () => {} };
    const first = await cards.generate(ctx, { requestId: 'a', text: '修复' });
    expect(first).toMatchObject({ state: 'paused', simulated: false, paused: { reason: 'invalid_output' }, assignments: [] });
    fail = true;
    expect((await cards.generate(ctx, { requestId: 'b', text: '修复', designFirst: true })).paused)
      .toMatchObject({reason:'runtime_failed',designFirst:true});
    expect((await cards.latest(ctx)).paused?.designFirst).toBe(true);
    await expect(cards.latest({ ...ctx, owner: 'bob' })).rejects.toThrow();
    await expect(cards.latest({ ...ctx, authorize: () => { throw Error('revoked'); } })).rejects.toThrow('revoked');
  });

  it('bounds multi-byte history without dropping the latest turn', () => {
    const input = recentCardTurns([{ text: '旧', reply: '' }, { text: '需'.repeat(6000), reply: '回'.repeat(6000) }]);
    expect(input).toHaveLength(1);
    expect(Buffer.byteLength(input[0]!.text + input[0]!.reply)).toBeLessThanOrEqual(12 * 1024);
  });
});
