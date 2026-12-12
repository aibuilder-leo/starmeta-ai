import { PlanReplySummary } from '@starmeta-ai/contracts/rd/browser';
import type { V3Session } from '../types';

export function planReplies(plan: V3Session['plan']) {
  if (!plan?.replySummary) return;
  const trace = PlanReplySummary.safeParse(plan.replySummary);
  if (!trace.success || trace.data.planId !== plan.id) return;
  const { choices, written } = trace.data;
  const label = [choices && '选项答复 '+choices+' 项', written && '书面答复 '+written+' 项'].filter(Boolean).join(' · ');
  return { ...trace.data, count: choices+written, label };
}
