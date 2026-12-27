import { DiscoverySource, type DiscoveryIdea, type DiscoverySignal } from '@starmeta-ai/contracts/rd/browser';

export const draftKey=({reportId,ideaId}:DiscoverySource)=>'discovery:'+reportId+':'+ideaId;
export function draftSource(key:string) {
  const [,reportId,ideaId]=key.split(':');
  return DiscoverySource.parse({reportId,ideaId});
}

// Suggest a route, never infer permission or turn adoption into a dispatch.
export function nextStep(idea:DiscoveryIdea,cited:DiscoverySignal[],canDraft:boolean,canDelegate:boolean):{action:'verify'|'goal'|'task';reason:string} {
  const local=cited.filter(s=>s.projectId);
  const evidence=local.some(s=>['review','galaxy','delivery','commit','code','metric'].includes(s.kind));
  // Repeated failures can be reproduced in one run. Only a cadence or an observation period
  // indicates ongoing work, not the number of failures in a historical trace.
  const method=[idea.proposal,idea.experiment,idea.measure].join(' ');
  const continuous=/(?:每|按|逐)(?:[天日周月]|个?星期)|定期|(?:持续|连续|长期|多轮)(?:观察|观测|跟踪|跟进|监测|收集|记录|核对|评估)|(?:跟踪|观察|监测).{0,12}趋势/u.test(method) ||
    /(?:连续|持续|未来|跟踪|观察|监测|记录)\s*[一二两三四五六七八九十\d]+\s*(?:天|周|个月)/u.test(method);
  if (!evidence) return {action:'verify',reason:'现有线索还缺少代码、交付或指标佐证。先核实问题能否复现。'};
  if (continuous) return canDelegate?
    {action:'goal',reason:'需要连续观察结果。用目标约定验收指标和汇报周期。'}:
    {action:'verify',reason:'这项建议需要持续观察。当前无法委托目标，先核对观测条件。'};
  if (canDraft && idea.kind==='problem' && idea.horizon!=='later' && local.some(s=>['review','galaxy','delivery','commit','code'].includes(s.kind)))
    return {action:'task',reason:'已有项目内的问题依据和验收办法，可以用一张任务卡验证。'};
  return {action:'verify',reason:'先核对反例、影响范围和验证方法，再决定是否安排开发。'};
}
