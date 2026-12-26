import { requestHash, type DelegatedGoal } from '@starmeta-ai/contracts/rd';
import type { SignalInput } from '../discovery/internal';

// No user-authored text, raw source, link or identifier goes from a private goal to project research.
export function outcomeSignal(g:DelegatedGoal):SignalInput {
  const kind={analysis:'只读分析',delivery:'开发交付',galaxy:'缺陷治理'}[g.brief.mode];
  const reopened=g.work.filter(w=>(w.round??1)>1).length;
  const rounds=g.work.reduce((total,w)=>total+(w.round??1)-1,0);
  const tests=g.work.reduce((total,w)=>total+(w.tests??0),0);
  const review=g.review!;
  const detail=[
    '负责人已验收，核实 '+g.work.length+' 项交付，'+tests+' 条测试命令通过。',
    g.brief.galaxy ? '其中 '+reopened+' 个问题有重开记录，合计重开 '+rounds+' 次。后续需逐轮检查复现与回归范围。':'',
    g.measurement?'业务指标由负责人登记为达标，需用后续观测验证可持续性。':'未登记业务观测值，不能推断业务收益。',
    '未核实上线效果。',
  ].join('');
  return {kind:'retrospective',title:kind+'目标验收复盘',ref:'目标复盘 · '+requestHash([g.id,review.at,review.learnedAt]).slice(-16),
    at:review.learnedAt!,detail};
}
