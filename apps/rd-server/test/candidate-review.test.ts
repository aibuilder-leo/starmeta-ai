import { describe, expect, it, vi } from 'vitest';
import { CandidateReview, CodingArtifacts, TaskCard } from '@starmeta-ai/contracts/rd';
import { reviewClarifications } from '../src/control-plane/review-clarifications';
import { reviewRework } from '../src/control-plane/review-rework';
import { maskReviewReferences } from '../src/review-references';
import { ReadOnlyRounds } from '../src/chat/discussion';
import type { ChatRun } from '../src/chat/service';
import { requestReviewReply, resolveReviewReply, reviewAdditions, reviewChecks, reviewContext, reviewEvidence } from '../src/control-plane/candidate-review';
import { acknowledgeCloud, removeTestDir, tempServer } from './helpers';

const patch = [
  'diff --git a/a.js b/a.js', '--- a/a.js', '+++ b/a.js', '@@ -3,2 +3,3 @@', ' context', '-old', '+new', '+++ b/fake.js',
  'diff --git a/b.js b/b.js', '--- a/b.js', '+++ b/b.js', '@@ -0,0 +1 @@', '+check()', '',
].join('\n');
const example = CodingArtifacts.parse({
  baseSha: 'a'.repeat(40), commitSha: 'b'.repeat(40), status: 'available', filesTruncated: false,
  files: [{path:'a.js',additions:2,deletions:1,binary:false},{path:'b.js',additions:1,deletions:0,binary:false}],
  totals:{files:2, additions:3, deletions:1,binaryFiles:0},patch:{text:patch,status:'available',truncated:false,redacted:false},
});
const reply = (change: number) => JSON.stringify({summary:'还需核对空数组',needsAttention:true,observations:[{change,basis:'needs_context',note:'空列表的行为需要核对'}]});

const details = {
  reviewer: '评审', role: '工程师', duty: '评审', title: '汇总订单', acceptance: ['按编号去重'],
  checks: [{commandId:'test',status:'pass' as const,passed:1,failed:0}],
};
function manyChanges(n: number, content: string) {
  const path = 'src/totals/calculate-summary.ts';
  const file = ['diff --git a/' + path + ' b/' + path, '--- /dev/null', '+++ b/' + path, '@@ -0,0 +1,' + n + ' @@'];
  for (let i = 1; i <= n; i++) file.push('+' + content + i);
  return CodingArtifacts.parse({
    ...example, patch: {...example.patch, text: patch + file.join('\n') + '\n'},
    files: [...example.files, {path, additions:n, deletions:0, binary:false}],
    totals: {...example.totals, files:3, additions:n + 3},
  });
}

describe('independent review of a task-card candidate', () => {
  it('preserves scoped packages and ranges while masking people, email and attachment links', () => {
    for (const spec of ['@scope/pkg@>=2','@scope/ui-kit@>=2 <3 || ^4','@scope/utils@*','@org.test/ui_core@1.2.3-beta','@scope/pkg@"~2 || ^3"'])
      expect(maskReviewReferences('使用 ' + spec + '，请 @同事 核对 user@example.org')).toBe('使用 ' + spec + '，请 [引用已隐藏] 核对 [引用已隐藏]');
    for (const code of ['s/foo//g', '输入 @ 后应仍可提交', 'a // b', '仅显示「@」', '显示 `@`']) {
      expect(maskReviewReferences(code)).toBe(code);
    }
    expect(maskReviewReferences('见 https://docs.example.org/notes。请补测边界。')).toBe('见 [引用已隐藏]。请补测边界。');
    expect(maskReviewReferences('@-webkit-keyframes spin')).toBe('@-webkit-keyframes spin');
    for (const ref of ['//示例.测试/路径','//示例。测试/路径','//示例/路径','@🧑‍💻小禾','＠-小禾']) {
      expect(maskReviewReferences('核对 ' + ref + ' 后复测')).toBe('核对 [引用已隐藏] 后复测');
    }
    for (const link of ['https://docs.example.org/@scope/pkg','[文档](https://docs.example.org/@scope/pkg)','user@example.org/private',
      '@scope/pkg@https://docs.example.org/a.tgz','//docs.example.org/private','@scope/pkg@>=2 @Alice'])
      expect(maskReviewReferences(link)).not.toMatch(/internal|example|private|Alice|文档/u);
  });

  it('keeps small prompts compatible without exposing internal line offsets', () => {
    const request = reviewContext(details, example.patch.text, reviewAdditions(example))!;
    const input = JSON.parse(request.text);
    expect(input).toMatchObject({...details, patch});
    expect(input.additions[0]).toEqual({path:'a.js', line:4, change:1, text:'new'});
    expect(request.system).toContain('additions');
  });

  it('flags claims that depend on missing context and preserves line binding', () => {
    const changes = reviewAdditions(example);
    const unresolved = {change:1,note:'需查看导入声明才能判断比较方式',basis:'needs_context'};
    const visible = {change:3,note:'补丁增加一次调用',basis:'visible'};
    const answer = (observations:unknown[])=>JSON.stringify({summary:'待核对导入', needsAttention:false, observations});
    const parsed = resolveReviewReply(answer([visible,unresolved]),changes);
    expect(parsed.needsAttention).toBe(true);
    expect(parsed.observations).toEqual([
      {path:'b.js',line:1,note:visible.note,basis:'visible'},
      {path:'a.js',line:4,note:unresolved.note,basis:'needs_context'},
    ]);
    expect(resolveReviewReply(answer([visible]),changes).needsAttention).toBe(false);
    // Legacy artifacts remain readable, but a fresh model response must label each observation.
    expect(()=>resolveReviewReply(answer([{change:1,note:'未说明依据'}]),changes)).toThrow();
    for (const extra of [{basis:'approved'},{change:42},{source:'outside'}])
      expect(()=>resolveReviewReply(answer([{...unresolved,...extra}]),changes)).toThrow();
    expect(()=>resolveReviewReply(answer([visible,{...unresolved,change:3}]),changes)).toThrow('invalid_change');
  });

  it('restricts both input formats to the evidence actually shown', () => {
    for (const diff of [example,manyChanges(271,'const item = "订单汇总"; // ')]) {
      const {system,text}=reviewContext(details,diff.patch.text,reviewAdditions(diff))!;
      expect(JSON.parse(text).omittedFileStarts).toEqual([{firstChange:1,lines:2}]);
      expect(system).toContain('needs_context');
      expect(system).toContain('visible');
      expect(system).toContain('未展示');
      expect(system).toContain('导入');
      expect(system).toContain('同一个 change 编号只能出现一次');
      expect(system).toContain('不因原卡未列出就判为计划外');
      expect(system).toContain('静态推演不是运行复现');
      expect(system).toContain('不得声称功能错误、测试失败或已复现');
    }
  });

  it('keeps command status, known counts and matching criteria separate from runtime claims', () => {
    const tests = [
      {commandId:'test',status:'pass',resultFormat:'exit_code',passed:1,failed:0,cmd:'secret command',log:{text:'private'}},
      {commandId:'unit',status:'pass',resultFormat:'starmate',passed:4,failed:0},
    ];
    const outcomes = [
      {text:'名称为空时回退',result:'pass',basis:'private'},
      {text:'约束',result:'pass'}, {text:'约束',result:'unverified'}, {text:'private',result:'pass'},
    ];
    const proof = reviewChecks({tests_json:JSON.stringify(tests),checks_json:JSON.stringify(outcomes)},
      ['名称为空时回退','空白及换行','约束']);
    expect(proof).toEqual({checks:[
      {commandId:'test',status:'pass',resultFormat:'exit_code'},
      {commandId:'unit',status:'pass',resultFormat:'starmate',passed:4,failed:0},
    ],criterionResults:['pass','unverified','unverified']});

    const line = String.raw`const name = input.trim().replace(/\s+/g, ' ') || 'Guest';`;
    const diff = {...example,patch:{...example.patch,text:patch.replace('+new','+'+line)}};
    const context = reviewContext({...details,...proof,acceptance:['名称为空时回退','空白及换行','约束']},
      diff.patch.text,reviewAdditions(diff))!;
    expect(JSON.parse(context.text).additions[0].text).toBe(line);
    expect(context.text).not.toMatch(/private|secret command/u);
    expect(context.system).toContain('区分空串与原始空白');
    expect(context.system).toContain('区分整串输入和内部片段');
    expect(context.system).toContain('exit_code 不提供用例数');
  });

  it('marks only the missing start of a file, even if it has multiple hunks', () => {
    const revision = { ...example, patch:{ ...example.patch, text: patch.replace('+++ b/fake.js','@@ -16,0 +17 @@\n+++ b/fake.js') } };
    const changes = reviewAdditions(revision);
    expect(changes.map(row=>row.line)).toEqual([4,17,1]);
    const make = (diff:CodingArtifacts)=>JSON.parse(reviewContext(details,diff.patch.text,reviewAdditions(diff))!.text);
    expect(make(revision).omittedFileStarts).toEqual([{firstChange:1,lines:2}]);
    expect(make({...revision,patch:{...revision.patch,text:revision.patch.text.replace('+3,3','+1,3')}})).not.toHaveProperty('omittedFileStarts');
    const room = make(revision);
    delete room.omittedFileStarts;
    const remaining = 32000-Buffer.byteLength(JSON.stringify(room));
    const context = reviewContext({...details,duty:details.duty+'x'.repeat(remaining)},revision.patch.text,changes)!;
    expect(JSON.parse(context.text)).not.toHaveProperty('omittedFileStarts');
    expect(JSON.parse(context.text).patch).toBe(revision.patch.text);
  });

  it('sends every line once when repeated metadata would hide a reviewable patch', () => {
    const diff = manyChanges(271, 'const item = "订单汇总"; // ');
    const changes = reviewAdditions(diff);
    const request = reviewContext(details, diff.patch.text, changes)!;
    expect(Buffer.byteLength(request.text)).toBeLessThanOrEqual(32000);
    const input = JSON.parse(request.text);
    expect(input).toMatchObject(details);
    expect(input).not.toHaveProperty('additions');
    expect(input).not.toHaveProperty('patch');
    expect(request.system).toContain('patchLines');
    const lines: [number, string][] = input.patchLines;
    expect(lines.map(([, line]) => line).join('\n')).toBe(diff.patch.text);
    expect(lines).toContainEqual([0, '+++ b/a.js']);
    expect(lines).toContainEqual([0, '-old']);
    expect(lines).toContainEqual([2, '+++ b/fake.js']);
    expect(lines.filter(([id]) => id > 0)).toEqual(changes.map(row => [row.change, '+' + row.text]));
    expect(resolveReviewReply(reply(274), changes).observations[0]).toMatchObject({path:diff.files[2]!.path, line:271});
    expect(() => resolveReviewReply(reply(0), changes)).toThrow();
    expect(() => resolveReviewReply(reply(275), changes)).toThrow();
  });

  it('declines redacted material and over-budget UTF-8 input without partial review', () => {
    const diff = manyChanges(340, '一条用例 ');
    const additions = reviewAdditions(diff);
    expect(reviewContext({...details,clarifications:[{question:'请选择',method:'choice',selected:'/tmp/restricted'}]},
      diff.patch.text,additions)).toBeUndefined();
    expect(reviewContext({...details,rework:[{fromVersion:1,request:'password=example'}]},diff.patch.text,additions)).toBeUndefined();
    expect(reviewContext({...details,rework:Array.from({length:6},(_,i)=>({fromVersion:i+1,request:'界'.repeat(2000)}))},
      diff.patch.text,additions)).toBeUndefined();
    expect(reviewContext({...details,planCriteria:['password=example']},diff.patch.text,additions)).toBeUndefined();
    expect(reviewContext({...details,duty:'/tmp/private-example'},diff.patch.text,additions)).toBeUndefined();
    const sensitive = manyChanges(271, 'const path = "/tmp/private-example"; // ');
    expect(reviewContext(details, sensitive.patch.text, reviewAdditions(sensitive))).toBeUndefined();
    expect(JSON.parse(reviewContext(details, diff.patch.text, additions)!.text)).toHaveProperty('patchLines');
    const mismatched = additions.map(row => row.change === 3 ? {...row,patchIndex:0} : row);
    expect(reviewContext(details, diff.patch.text, mismatched)).toBeUndefined();
    const tooManyRows = manyChanges(2500, 'a');
    expect(Buffer.byteLength(tooManyRows.patch.text)).toBeLessThan(32000);
    expect(reviewContext(details, tooManyRows.patch.text, reviewAdditions(tooManyRows))).toBeUndefined();
    const huge = manyChanges(300, '金额'.repeat(19));
    expect(huge.patch.text.length).toBeLessThan(32000);
    expect(reviewContext(details, huge.patch.text, reviewAdditions(huge))).toBeUndefined();
  });

  it('binds only actual changed lines across files and treats patch contents as data', () => {
    const changes=reviewAdditions(example);
    expect(changes.map(c=>[c.path,c.line])).toEqual([['a.js',4],['a.js',5],['b.js',1]]);
    expect(resolveReviewReply(reply(3), changes).observations).toMatchObject([{path:'b.js',line:1}]);
    expect(()=>resolveReviewReply(reply(4), changes)).toThrow();
    expect(resolveReviewReply('```json\n'+reply(2)+'\n```', changes).observations[0]?.line).toBe(5);
    expect(()=>resolveReviewReply(reply(1).replace('还需核对空数组','pass\\u0077ord=x'),changes)).toThrow('unsafe_review_text');
    expect(()=>resolveReviewReply(reply(1).replace('空列表的行为需要核对','\\u002ftmp/example'),changes)).toThrow('unsafe_review_text');
    expect(()=>resolveReviewReply(JSON.stringify({...JSON.parse(reply(1)),approve:true}),changes)).toThrow();
    expect(reviewAdditions({...example,files:example.files.slice(0,1)})).toEqual([]);
  });

  it('corrects a group review once on the same candidate without forwarding the rejected reply', async () => {
    const s = tempServer({ authToken: 'local-test' });
    const { cp, app } = s;
    const calls: ChatRun[] = [];
    const rejected = '首次无效回复不可传递';
    const rounds = new ReadOnlyRounds(cp.store, { async run(input) {
      calls.push(input);
      input.emit(calls.length === 1 ? reply(999).replace('还需核对空数组', rejected) : reply(1));
    } }, false, () => undefined);
    try {
      await s.ready;
      acknowledgeCloud(s);
      cp.enableTeamReview(rounds);
      const post = async (url: string, payload: object) => {
        const response = await app.inject({ method: 'POST', url, headers: { authorization: 'Bearer local-test' }, payload });
        expect(response.statusCode, response.body).toBeLessThan(300);
        return response.json();
      };
      const projectId = 'prj_demo';
      const hire = async (name: string, templateId: string, skill: 'code' | 'review') => (await cp.createEmployee({
        requestId: name, name, templateId, responsibility: name, skills: [skill], projectIds: [projectId],
      }, name)).body.employee.id;
      const lead = await hire('开发', 'fullstack-engineer', 'code');
      const reviewer = await hire('评审', 'review-engineer', 'review');
      const group = await post('/api/groups', { requestId: 'team', name: '交叉检查', projectId, employeeIds: [lead, reviewer],
        team: { mode: 'manual', leadEmployeeId: lead } });
      const works = '/api/groups/' + group.id + '/works';
      const work = await post(works, { requestId: 'work', expectedVersion: 1, text: '修复说明文案', diffOnly: true });
      const { taskId } = await post(works + '/' + work.id + '/start', { expectedVersion: 1 });
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({ employeeId: reviewer, modelTaskId: taskId });
      expect(calls[1]).toMatchObject({ employeeId: reviewer, modelTaskId: taskId, text: calls[0]!.text });
      expect(calls[1]!.chatId).not.toBe(calls[0]!.chatId);
      expect(calls[1]!.system).toContain('不能使用文件行号');
      expect(calls[1]!.system).not.toContain(rejected);
      const ev = cp.store.latestEvidence(taskId)!;
      const events = cp.store.eventsAfter(taskId, 0);
      const starts = events.filter(e => e.type === 'team.review_started');
      expect(starts).toHaveLength(2);
      expect(JSON.parse(starts[1]!.payload_json)).toMatchObject({ evidenceId: ev.id, attempt: 2, previousFailure: 'invalid_change' });
      expect(JSON.stringify(events)).not.toContain(rejected);
      expect(reviewEvidence(cp.store, taskId, ev.id, 1, ev.commit_sha)).toMatchObject({ reviewerId: reviewer, summary: '还需核对空数组' });
      expect(cp.store.v3.teamTasks(taskId).filter(t => t.kind === 'review')).toHaveLength(1);
      expect(cp.store.mustTask(taskId).state).toBe('review');
      expect(cp.store.reviews(taskId)).toHaveLength(0);
    } finally { await rounds.close(); await s.release(); removeTestDir(s.dir); }
  }, 120_000);

  it('only retries fixable review formats and still validates the second answer', async () => {
    const additions = reviewAdditions(example);
    for (const malformed of ['bad JSON', reply(1).replace('needs_context', 'wrong')]) {
      const ask = vi.fn().mockResolvedValueOnce(malformed).mockResolvedValue(reply(999));
      const started = vi.fn();
      await expect(requestReviewReply('检查', additions, ask, { active: () => true, started })).rejects.toThrow('invalid_change');
      expect(ask).toHaveBeenCalledTimes(2);
      expect(started).toHaveBeenCalledExactlyOnceWith('invalid_format');
    }
  });

  it('does not retry sensitive or oversized output, revoked reviews or upstream errors', async () => {
    const additions = reviewAdditions(example);
    const escaped = reply(999).replace('还需核对空数组', 'pass\\u0077ord=x');
    const blocked = [reply(999).replace('还需核对空数组', 'password=example'), escaped,
      escaped.replace('needs_context', 'wrong'), '界'.repeat(3000),
      reply(999).replace('还需核对空数组', '长'.repeat(301)), new SyntaxError('provider')];
    for (const result of [...blocked, 'revoked']) {
      const ask = vi.fn(async () => {
        if (result instanceof Error) throw result;
        return result === 'revoked' ? reply(999) : result;
      });
      const started = vi.fn();
      await expect(requestReviewReply('检查', additions, ask, { active: () => result !== 'revoked', started })).rejects.toThrow();
      expect(ask).toHaveBeenCalledTimes(1);
      expect(started).not.toHaveBeenCalled();
    }
  });

  it.each(['ok','revoked','fabricated','written','choice','written-rework','choice-rework'] as const)('persists only a current, grounded review (%s), keeps the human decision open',async scenario=>{
    const s=tempServer({authToken:'local-test'});
    const {app,cp}=s;
    try {
      await s.ready;
      acknowledgeCloud(s);
      const send = async(url:string,payload:Record<string,unknown>)=>{
        const response=await app.inject({method:'POST',url,headers:{authorization:'Bearer local-test'},payload});
        expect(response.statusCode,response.body).toBeLessThan(300);
        return response.json();
      };
      for(const [name,templateId,skill] of [['开发','fullstack-engineer','code'],['评审','review-engineer','review']] as const){
        await cp.createEmployee({requestId:name,name,templateId,responsibility:name,skills:[skill],projectIds:['prj_demo']},name);
      }
      const path='/api/chats/'+(await send('/api/chats',{projectId:'prj_demo'})).id+'/task-card';
      const choice = scenario.startsWith('choice');
      const asks = scenario.startsWith('written') || choice;
      const rework = scenario.endsWith('-rework');
      const card=TaskCard.parse(await send(path,{requestId:'card',text:(asks?'【需要澄清】':'')+'修复说明文案'}));
      const reviewer=cp.store.mustEmployee(card.assignments.find(a=>a.stage==='review')!.employeeId!);
      const inputs:string[]=[];
      const rounds=new ReadOnlyRounds(cp.store,{async run({text,emit}){
        inputs.push(text);
        if (scenario==='revoked') cp.store.patchEmployee(reviewer.id,reviewer.version,{state:'paused'});
        emit(choice
          ? JSON.stringify({summary:'确认依赖',needsAttention:false,
              observations:[{change:1,basis:'needs_context',note:'请查看导入以确认调用语义'}]})
          : reply(scenario==='fabricated'?999:1));
      }},false,()=>undefined);
      cp.enableTeamReview(rounds);
      const confirmed = scenario==='ok' || asks ? TaskCard.parse(await send(path+'/'+card.id+'/adjust',
        {expectedVersion:card.version,acceptance:['保留原有内容'],diffOnly:true})) : card;
      const body = {expectedVersion:confirmed.version,requestId:'begin'};
      const {taskId}=await send(path+'/'+card.id+'/start',body);
      const repeated=await send(path+'/'+card.id+'/start',body);
      expect(repeated.taskId).toBe(taskId);
      const written = '私下补充的限制不应原样转述';
      if (asks) {
        const waiting=cp.store.mustTask(taskId);
        expect(waiting.wait_reason).toBe('question');
        const response=choice?{optionId:'current'}:{text:written};
        await cp.answer(taskId,{expectedVersion:waiting.version,answers:[{questionId:'q_scope',...response}]},'answer');
      }
      if (!rework) await rounds.close();
      const task=cp.store.mustTask(taskId);
      expect(task.state).toBe('review');
      expect(cp.store.reviews(taskId)).toHaveLength(0);
      const evidence=cp.store.latestEvidence(taskId)!;
      expect(inputs).toHaveLength(1);
      const prompt=JSON.parse(inputs[0]!);
      const trace=()=>cp.getSession(taskId).plan?.replySummary;
      if (asks) {
        const times=cp.store.database.get<{created_at:string;resolved_at:string}>(
          "SELECT created_at,resolved_at FROM human_requests WHERE type='question' AND task_id=?",taskId)!;
        const publication=cp.store.eventsAfter(taskId,0).find(e=>e.type==='plan.published')!;
        expect(trace()).toEqual({planId:evidence.plan_version_id, choices:Number(choice),
          written:Number(!choice), askedAt:times.created_at, answeredAt:times.resolved_at, publishedAt:publication.at});
        expect(prompt).not.toHaveProperty('replySummary');
      } else expect(trace()).toBeUndefined();
      expect(prompt.reviewer).toBe(reviewer.name);
      expect(prompt.deliveryVersion).toBe(1);
      expect(prompt).not.toHaveProperty('rework');
      const criteria: string[] = JSON.parse(cp.store.mustPlan(evidence.plan_version_id).acceptance_json);
      const outcomes: { text:string; result:string }[] = JSON.parse(evidence.checks_json);
      expect(prompt.planCriteria).toEqual(criteria);
      expect(prompt.criterionResults).toEqual(criteria.map(text => outcomes.find(row => row.text === text)!.result));
      if (asks) {
        const decision=choice?{method:'choice',selected:'按现有范围处理'}:{method:'written'};
        expect(prompt.clarifications).toEqual([{question:'应按什么范围处理？',...decision}]);
        expect(inputs[0]).not.toContain(written);
        expect(inputs[0]).not.toContain('调整范围');
      } else {
        expect(prompt).not.toHaveProperty('clarifications');
        expect(reviewClarifications(cp.store,evidence)).toEqual({planCriteria:criteria});
        expect(reviewClarifications(cp.store,{...evidence,task_id:'other'})).toBeUndefined();
        expect(reviewClarifications(cp.store,{...evidence,created_at:'2000-01-01T00:00:00.000Z'})).toBeUndefined();
        if (scenario === 'ok') expect(criteria).not.toEqual(prompt.acceptance);
      }
      expect(prompt.additions[0]).toMatchObject({change:1});
      expect(inputs[0]).not.toContain('starmate_finish');
      const records=cp.store.v3.teamTasks(taskId).filter(t=>t.kind==='review');
      const proof=reviewEvidence(cp.store,taskId,evidence.id,task.delivery_version,evidence.commit_sha);
      if(scenario==='ok' || asks){
        expect(cp.store.getPlan(task.plan_version_id!)?.delivery).toBe('diff');
        expect(cp.store.database.all('SELECT * FROM external_ops WHERE task_id=?', task.id)).toEqual([]);
        expect(records).toHaveLength(1);
        expect(CandidateReview.parse(proof)).toMatchObject({reviewerId:reviewer.id,revisionId:reviewer.active_revision_id,teamTaskId:records[0]!.id,
          evidenceId:evidence.id,commitSha:evidence.commit_sha,deliveryVersion:1,needsAttention:true});
        if (choice) expect(proof?.observations[0]?.basis).toBe('needs_context');
        const stored=cp.store.artifacts(task.id).find(a=>a.kind==='coding_delivery');
        expect(JSON.parse(stored!.data_json).candidateReview).toEqual(proof);
        expect(cp.store.v3.teamHandoffs(taskId).some(h=>h.from_employee_id===reviewer.id&&h.to_employee_id===task.employee_id)).toBe(true);
        if (rework) {
          const {store} = cp;
          const original = trace()!;
          const first = reviewClarifications(store,evidence)!;
          const sql = store.database;
          // A new answer after the real publication but before the rework
          // must not be mistaken for the decision behind the renewed plan.
          sql.run(`INSERT INTO task_answers(id,task_id,question_id,option_id,assumed,created_at)
            SELECT 'after-publication',task_id,question_id,'adjust',0,? FROM task_answers WHERE task_id=?`,
            evidence.created_at,taskId);
          const comments = ['@开发请给 @app/ui-kit@>=2 增加 4 条断言，覆盖空白和纯换行。',
            '@org.test/ui_core@1.2.3 保留。请 @外部同事 核对 [附件](https://files.invalid/@org/test) 和 user@example.org'];
          const expectedRequests = [
            {fromVersion:1,request:'请给 @app/ui-kit@>=2 增加 4 条断言，覆盖空白和纯换行。'},
            {fromVersion:2,request:'@org.test/ui_core@1.2.3 保留。请 [引用已隐藏] 核对 [引用已隐藏] 和 [引用已隐藏]'},
          ];
          for (const delivery of [1,2]) {
            await cp.decide(taskId,delivery,{expectedVersion:store.mustTask(taskId).version,
              decision:'reject',scopeChange:'none',comment:comments[delivery-1]!},'return-'+delivery);
            const next = store.latestEvidence(taskId)!;
            expect(store.mustTask(taskId).delivery_version).toBe(delivery+1);
            expect(next.plan_version_id).not.toBe(original.planId);
            expect(trace()).toEqual({...original,planId:next.plan_version_id});
            expect(reviewClarifications(store,next)).toEqual(first);
            expect(JSON.parse(inputs[delivery]!)).toMatchObject({...first,acceptance:prompt.acceptance,
              deliveryVersion:delivery+1,rework:expectedRequests.slice(0,delivery)});
            expect(inputs[delivery]).not.toMatch(/外部同事|files\.invalid|@开发/u);
            expect(inputs[delivery]).not.toContain(written);
          }
          await rounds.close();
          const last = store.latestEvidence(taskId)!;
          expect(reviewRework(store,evidence,false)).toEqual([]);
          expect(reviewRework(store,last,true)).toBeUndefined();
          for (const mismatch of [{task_id:'other'},{base_sha:'wrong'},{created_at:evidence.created_at},{delivery_version:4}])
            expect(reviewRework(store,{...last,...mismatch},false)).toBeUndefined();
          const decision = store.reviews(taskId)[0]!;
          for (const unsafe of ['password=example','/tmp/private-example','@开发','[附件](https://files.invalid/private)']) {
            sql.run('UPDATE reviews SET comment=? WHERE id=?',unsafe,decision.id);
            expect(reviewRework(store,last,false)).toBeUndefined();
          }
          sql.run("UPDATE reviews SET comment=?,scope_change='expand' WHERE id=?",decision.comment,decision.id);
          expect(reviewRework(store,last,false)).toBeUndefined();
          sql.run("UPDATE reviews SET scope_change='none' WHERE id=?",decision.id);
          expect(reviewRework(store,last,false)).toEqual(expectedRequests);
          expect(reviewClarifications(store,{...last,created_at:evidence.created_at})).toBeUndefined();
          const revisions = store.eventsAfter(taskId,0).filter(e=>e.type==='plan.revised');
          expect(revisions).toHaveLength(2);
          const link = revisions[0]!;
          const payload = JSON.parse(link.payload_json);
          const parent = store.mustPlan(payload.toPlanId);
          const hidden = () => {
            expect(trace()).toBeUndefined();
            expect(reviewClarifications(store,last)).toBeUndefined();
            expect(reviewClarifications(store,evidence)).toEqual(first);
          };
          for (const edit of [{reason:'gate_approved'},{planHash:'other'},{fromPlanId:last.plan_version_id},
            {fromPlanId:'unknown'},{fromPlanId:parent.id}]) {
            sql.run('UPDATE run_events SET payload_json=? WHERE id=?',JSON.stringify({...payload,...edit}),link.id);
            hidden();
          }
          sql.run('UPDATE run_events SET payload_json=?,at=? WHERE id=?',link.payload_json,'2099-01-01T00:00:00.000Z',link.id);
          hidden();
          sql.run('UPDATE run_events SET at=? WHERE id=?',link.at,link.id);
          sql.run("UPDATE plan_versions SET acceptance_json='[]' WHERE id=?",parent.id);
          hidden();
          sql.run('UPDATE plan_versions SET acceptance_json=?,authorization_json=? WHERE id=?',
            parent.acceptance_json,store.mustPlan(original.planId).authorization_json,parent.id);
          hidden();
          sql.run('UPDATE plan_versions SET authorization_json=? WHERE id=?',parent.authorization_json,parent.id);
          expect(trace()).toEqual({...original,planId:last.plan_version_id});
          sql.run(`INSERT INTO run_events(task_id,run_id,type,payload_json,at)
            SELECT task_id,run_id,type,payload_json,at FROM run_events WHERE id=?`,link.id);
          hidden();
        }
        if (scenario === 'choice') {
          const {store} = cp;
          // Same ids on a different task, another version of the plan, an
          // automatic timeout or an unresolved request are not confirmations.
          expect(reviewClarifications(store,{...evidence,task_id:'another-task'})).toBeUndefined();
          expect(reviewClarifications(store,{...evidence,created_at:'2000-01-01T00:00:00.000Z'})).toBeUndefined();
          const sql = store.database;
          const taskPlanHash = store.mustPlan(evidence.plan_version_id).plan_hash;
          sql.run("UPDATE task_answers SET assumed=1 WHERE task_id=?", taskId);
          expect(reviewClarifications(store,evidence)).toBeUndefined();
          expect(trace()).toBeUndefined();
          sql.run("UPDATE task_answers SET assumed=0 WHERE task_id=?", taskId);
          sql.run("UPDATE human_requests SET status='open' WHERE type='question' AND task_id=?",taskId);
          expect(reviewClarifications(store,evidence)).toBeUndefined();
          expect(trace()).toBeUndefined();
          sql.run("UPDATE human_requests SET status='done' WHERE type='question' AND task_id=?",taskId);
          sql.run("UPDATE plan_versions SET plan_hash='different' WHERE id=?",evidence.plan_version_id);
          expect(reviewClarifications(store,evidence)).toBeUndefined();
          expect(trace()).toBeUndefined();
          sql.run("UPDATE plan_versions SET plan_hash=? WHERE id=?",taskPlanHash,evidence.plan_version_id);
          expect(reviewClarifications(store,evidence)?.clarifications).toEqual(prompt.clarifications);
          expect(trace()?.choices).toBe(1);
          // A later edit may reuse a question id. Keep the answer that was
          // effective at publication, even if the task now has a new answer.
          sql.run(`INSERT INTO task_answers(id,task_id,question_id,option_id,assumed,created_at)
            SELECT 'later',task_id,question_id,'adjust',0,'2099-01-01T00:00:00.000Z'
            FROM task_answers WHERE task_id=?`,taskId);
          expect(reviewClarifications(store,evidence)?.clarifications).toEqual(prompt.clarifications);
          sql.run(`INSERT INTO task_answers(id,task_id,question_id,option_id,assumed,created_at)
            SELECT 'expired',task_id,question_id,option_id,1,created_at
            FROM task_answers WHERE task_id=? AND id!='later'`,taskId);
          expect(trace()).toBeUndefined();
          expect(reviewClarifications(store,evidence)).toBeUndefined();
          sql.run("DELETE FROM task_answers WHERE task_id=? AND id IN ('later','expired')",taskId);
          expect(trace()?.choices).toBe(1);
          sql.run(`INSERT INTO human_requests(id,task_id,type,status,payload_json,created_at,resolved_at)
            SELECT 'legacy_duplicate',task_id,type,status,payload_json,created_at,resolved_at
            FROM human_requests WHERE type='question' AND task_id=?`,taskId);
          expect(reviewClarifications(store,evidence)).toBeUndefined();
          expect(trace()).toBeUndefined();
          sql.run("UPDATE human_requests SET payload_json='{}' WHERE id='legacy_duplicate'");
          expect(trace()).toBeUndefined();
          expect(reviewClarifications(store,evidence)).toBeUndefined();
        }
        expect(reviewEvidence(cp.store,taskId,evidence.id,2,evidence.commit_sha)).toBeUndefined();
        expect(reviewEvidence(cp.store,taskId,evidence.id,1,'0'.repeat(40))).toBeUndefined();
      } else {
        expect(proof).toBeUndefined();
        expect(records).toHaveLength(0);
        expect(cp.store.eventsAfter(taskId,0).some(e=>e.type==='team.review_unavailable')).toBe(true);
      }
    } finally { await s.release(); removeTestDir(s.dir); }
  },120_000);
});
