import { describe, expect, it } from 'vitest';
import { CandidateReview, CodingArtifacts, TaskCard } from '@starmeta-ai/contracts/rd';
import { ReadOnlyRounds } from '../src/chat/discussion';
import { resolveReviewReply, reviewAdditions, reviewContext, reviewEvidence } from '../src/control-plane/candidate-review';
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
const reply = (change: number) => JSON.stringify({summary:'还需核对空数组',needsAttention:true,observations:[{change,note:'空列表的行为需要核对'}]});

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
  it('keeps small prompts compatible without exposing internal line offsets', () => {
    const request = reviewContext(details, example.patch.text, reviewAdditions(example))!;
    const input = JSON.parse(request.text);
    expect(input).toMatchObject({...details, patch});
    expect(input.additions[0]).toEqual({path:'a.js', line:4, change:1, text:'new'});
    expect(request.system).toContain('additions');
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

  it.each(['ok','revoked','fabricated'] as const)('persists only a current, grounded review (%s), keeps the human decision open',async scenario=>{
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
      const card=TaskCard.parse(await send(path,{requestId:'card',text:'修复说明文案'}));
      const reviewer=cp.store.mustEmployee(card.assignments.find(a=>a.stage==='review')!.employeeId!);
      const inputs:string[]=[];
      const rounds=new ReadOnlyRounds(cp.store,{async run({text,emit}){
        inputs.push(text);
        if (scenario==='revoked') cp.store.patchEmployee(reviewer.id,reviewer.version,{state:'paused'});
        emit(reply(scenario==='fabricated'?999:1));
      }},false,()=>undefined);
      cp.enableTeamReview(rounds);
      const confirmed = scenario==='ok' ? TaskCard.parse(await send(path+'/'+card.id+'/adjust',
        {expectedVersion:card.version,acceptance:['保留原有内容'],diffOnly:true})) : card;
      const body = {expectedVersion:confirmed.version,requestId:'begin'};
      const {taskId}=await send(path+'/'+card.id+'/start',body);
      const repeated=await send(path+'/'+card.id+'/start',body);
      expect(repeated.taskId).toBe(taskId);
      await rounds.close();
      const task=cp.store.mustTask(taskId);
      expect(task.state).toBe('review');
      expect(cp.store.reviews(taskId)).toHaveLength(0);
      const evidence=cp.store.latestEvidence(taskId)!;
      expect(inputs).toHaveLength(1);
      const prompt=JSON.parse(inputs[0]!);
      expect(prompt.reviewer).toBe(reviewer.name);
      expect(prompt.additions[0]).toMatchObject({change:1});
      expect(inputs[0]).not.toContain('starmate_finish');
      const records=cp.store.v3.teamTasks(taskId).filter(t=>t.kind==='review');
      const proof=reviewEvidence(cp.store,taskId,evidence.id,task.delivery_version,evidence.commit_sha);
      if(scenario==='ok'){
        expect(cp.store.getPlan(task.plan_version_id!)?.delivery).toBe('diff');
        expect(cp.store.database.all('SELECT * FROM external_ops WHERE task_id=?', task.id)).toEqual([]);
        expect(records).toHaveLength(1);
        expect(CandidateReview.parse(proof)).toMatchObject({reviewerId:reviewer.id,revisionId:reviewer.active_revision_id,teamTaskId:records[0]!.id,
          evidenceId:evidence.id,commitSha:evidence.commit_sha,deliveryVersion:1,needsAttention:true});
        const stored=cp.store.artifacts(task.id).find(a=>a.kind==='coding_delivery');
        expect(JSON.parse(stored!.data_json).candidateReview).toEqual(proof);
        expect(cp.store.v3.teamHandoffs(taskId).some(h=>h.from_employee_id===reviewer.id&&h.to_employee_id===task.employee_id)).toBe(true);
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
