import { expect, it } from 'vitest';
import type { DelegatedGoal } from '@starmeta-ai/contracts/rd';
import { reportAfter } from '../src/goals/progress';

const when=(report:'changes'|'daily'|'weekly',now:string)=>reportAfter({brief:{report}} as DelegatedGoal,Date.parse(now));
it('uses Beijing 17:00 for daily reports and Friday summaries even across a year boundary',()=>{
  expect(when('changes','2026-12-31T00:00:00Z')).toBeNull();
  expect(when('daily','2026-12-31T08:59:59Z')).toBe(Date.parse('2026-12-31T09:00:00Z'));
  expect(when('daily','2026-12-31T09:00:00Z')).toBe(Date.parse('2027-01-01T09:00:00Z'));
  expect(when('weekly','2026-12-26T12:00:00Z')).toBe(Date.parse('2027-01-01T09:00:00Z'));
  expect(when('weekly','2027-01-01T09:00:00Z')).toBe(Date.parse('2027-01-08T09:00:00Z'));
});
