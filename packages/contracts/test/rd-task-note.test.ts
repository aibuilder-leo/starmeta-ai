import { expect, it } from 'vitest';
import { requestsScopeChange, TaskNoteBody, TaskCardGenerate } from '../src/rd';

it('requires an explicit report version, document and consistent follow-up action',()=>{
  const report={taskId:'t',deliveryVersion:2,reportHash:'sha',action:'verify'};
  const draft={requestId:'draft',text:'复核时间边界',repositoryAnalysis:true,report};
  expect(TaskCardGenerate.parse(draft)).toEqual(draft);
  for(const change of [{repositoryAnalysis:undefined},{designFirst:true},{report:{...report,reportHash:''}},
    {report:{...report,action:'repair'}},{meetingActionId:'unrelated'}])
    expect(TaskCardGenerate.safeParse({...draft,...change}).success).toBe(false);
});

it('records background separately from proposed changes and rejects embedded execution flags',()=>{
  const note={expectedVersion:2,text:'补充背景，昨天也出现过。'};
  expect(requestsScopeChange(note.text)).toBe(false);
  expect(TaskNoteBody.parse(note)).toEqual(note);
  for (const partial of [{upgrade:true},{openRelated:true},{forceContinue:true},{text:' '},{text:'a'.repeat(2001)}])
    expect(TaskNoteBody.safeParse({...note,...partial}).success).toBe(false);
  for (const text of ['补一下验收条件，空订单显示为零','只核查 iOS，按这个范围重出报告','顺便把安卓也查一下'])
    expect(requestsScopeChange(text)).toBe(true);
});
