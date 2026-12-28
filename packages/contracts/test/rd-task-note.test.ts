import { expect, it } from 'vitest';
import { reportAdviceExcerpt, requestsScopeChange, TASK_CARD_QUESTION_LIMIT, TaskNoteBody, TaskCardGenerate } from '../src/rd';

it('requires an explicit report version, document and consistent follow-up action',()=>{
  const report={taskId:'t',deliveryVersion:2,reportHash:'sha',action:'verify'};
  const draft={requestId:'draft',text:'复核时间边界',repositoryAnalysis:true,report};
  expect(TaskCardGenerate.parse(draft)).toEqual(draft);
  const repair={requestId:'repair',text:'修复导入，仅交付差异',report:{...report,action:'repair',attachAdvice:true}};
  expect(TaskCardGenerate.parse(repair)).toEqual(repair);
  expect(TaskCardGenerate.safeParse({...repair,text:'这次只给建议，不改代码'}).success).toBe(false);
  expect(TaskCardGenerate.safeParse({...repair,report:{...repair.report,advice:'来自客户端的假建议'}}).success).toBe(false);
  expect(TaskCardGenerate.safeParse({...draft,report:{...report,attachAdvice:true}}).success).toBe(false);
  for(const change of [{repositoryAnalysis:undefined},{designFirst:true},{report:{...report,reportHash:''}},
    {report:{...report,action:'repair'}},{meetingActionId:'unrelated'}])
    expect(TaskCardGenerate.safeParse({...draft,...change}).success).toBe(false);
});

it('preserves the report quote and never cuts an individual reference in the preview',()=>{
  const suggestion='建议（只给建议，不改代码）：先核实重试导致的重复写入。';
  const item='未排除'+'另一个端也提交过。'.repeat(30);
  const excerpt=reportAdviceExcerpt({conclusion:'需核实',recommendation:suggestion,unreadSystems:[],confidence:'low',
    notRuledOut:Array(8).fill(item),claims:[{status:'unconfirmed',text:'历史数据尚未核对',evidence:[]}]});
  expect(excerpt).toContain(suggestion);
  expect(excerpt.length).toBeLessThanOrEqual(TASK_CARD_QUESTION_LIMIT);
  expect(excerpt.split('\n').at(-2)).toBe(item);
  expect(excerpt).toContain('见原报告');
});

it('records background separately from proposed changes and rejects embedded execution flags',()=>{
  const note={expectedVersion:2,text:'补充背景，昨天也出现过。'};
  expect(requestsScopeChange(note.text)).toBe(false);
  expect(TaskNoteBody.parse(note)).toEqual(note);
  for (const partial of [{upgrade:true},{openRelated:true},{forceContinue:true},{text:' '},{text:'a'.repeat(2001)}])
    expect(TaskNoteBody.safeParse({...note,...partial}).success).toBe(false);
  for (const text of ['补充要求：请把整数 0 也作为周日处理，其他无效输入仍返回空字符串。', '再补充一个要求，支持负数。',
    '补充一下需求：周末也支持。','补一下验收条件，空订单显示为零','只核查 iOS，按这个范围重出报告','顺便把安卓也查一下'])
    expect(requestsScopeChange(text)).toBe(true);
});
