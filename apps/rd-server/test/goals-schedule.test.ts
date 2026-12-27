import { expect, it } from 'vitest';
import type { DelegatedGoal } from '@starmeta-ai/contracts/rd';
import { reportAfter } from '../src/goals/progress';
import { planGoal, validateSteps } from '../src/goals/planner';

const when=(report:'changes'|'daily'|'weekly',now:string)=>reportAfter({brief:{report}} as DelegatedGoal,Date.parse(now));
it('uses Beijing 17:00 for daily reports and Friday summaries even across a year boundary',()=>{
  expect(when('changes','2026-12-31T00:00:00Z')).toBeNull();
  expect(when('daily','2026-12-31T08:59:59Z')).toBe(Date.parse('2026-12-31T09:00:00Z'));
  expect(when('daily','2026-12-31T09:00:00Z')).toBe(Date.parse('2027-01-01T09:00:00Z'));
  expect(when('weekly','2026-12-26T12:00:00Z')).toBe(Date.parse('2027-01-01T09:00:00Z'));
  expect(when('weekly','2027-01-01T09:00:00Z')).toBe(Date.parse('2027-01-08T09:00:00Z'));
});

it('uses the configured Beijing weekday even when the UTC date differs',()=>{
  const goal={brief:{report:'weekly',reportWeekday:1,reportTime:'00:10'}} as DelegatedGoal;
  const due=Date.parse('2026-12-27T16:10:00Z');
  expect(reportAfter(goal,due-1)).toBe(due);
  expect(reportAfter(goal,due)).toBe(Date.parse('2027-01-03T16:10:00Z'));
  goal.brief.reportWeekday=0;
  expect(reportAfter(goal,due)).toBe(Date.parse('2027-01-02T16:10:00Z'));
});

it('preserves the requested investigation before code on generation, re-edit and validation',async()=>{
  const brief={projectId:'project',employeeId:'owner',mode:'delivery',criterion:'回归通过',dueAt:null,report:'changes',
    objective:'先分析登录故障原因，再修复并补上回归测试，明天下午三点前完成，每天同步进展。'} as const;
  const rounds={simulated:true,run:async()=>''};
  const result=await planGoal(brief,true,[],rounds,()=>true);
  expect(result.steps.map(s=>s.kind)).toEqual(['analysis','code']);
  expect(()=>validateSteps(brief,{...result,steps:result.steps.slice(1)},true)).toThrow(/先分析/);
  await expect(planGoal(brief,false,[],rounds,()=>true)).rejects.toThrow(/分析/);
  const analysis=await planGoal({...brief,mode:'analysis'},true,[],rounds,()=>true);
  expect(analysis.steps.map(s=>s.kind)).toEqual(['analysis']);
});
