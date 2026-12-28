import { goalMetricMet, requestHash, type DelegatedGoal, type GoalReview, type GoalState, type GoalWork } from '@starmeta-ai/contracts/rd';
import type { GoalContext } from './access';
import { galaxyWork, milestones } from './evidence';
import { iso, record, type RecordGoal } from './store';

const day = 86_400_000;
export function reportAfter(g:DelegatedGoal, now:number) {
  if (g.brief.report === 'changes') return null;
  // Work in Beijing calendar days, including times before 08:00 on the next local day.
  const beijing = 8*3600000;
  const clock = g.brief.reportTime ?? '17:00';
  const minute = Number(clock.slice(0,2))*60 + Number(clock.slice(3));
  let next = Math.floor((now+beijing)/day)*day + minute*60000;
  if (next <= now+beijing) next += day;
  if (g.brief.report === 'weekly') next += (((g.brief.reportWeekday??5)-new Date(next).getUTCDay()+7)%7)*day;
  return next-beijing;
}
export function finished(w:GoalWork, g:DelegatedGoal) {
  return w.state === 'verified' || !!(g.simulated && w.state === 'simulated' && w.accepted);
}
export function nextStep(g:DelegatedGoal) {
  if (g.brief.mode === 'galaxy' || !['active','risk'].includes(g.state)) return -1;
  const i = g.work.findIndex(w=>!finished(w,g));
  return g.work[i]?.state === 'planned' ? i : -1;
}
export function currentWork(context:GoalContext, g:DelegatedGoal, now:number) {
  if (g.brief.galaxy) return galaxyWork(context.intake.get(g.brief.projectId)!,g,now,!!context.p1);
  return {current:milestones(context.cp.store.database,g,!!context.p1),problem:null};
}
function metricNotice(g:DelegatedGoal) {
  const metric = g.brief.metric;
  if (!metric) return '';
  const value = g.measurement?.value;
  if (value === undefined) return '交付已核实，请补充当前版本的业务观测值和来源。';
  return goalMetricMet(metric,value) ? '' : '业务指标尚未达标，建议复查假设并补充新的观测。';
}

function assessment(g:DelegatedGoal, problem:string|null, now:number, same:boolean):[GoalState,string] {
  const deadline = g.brief.dueAt ? Date.parse(g.brief.dueAt) : Infinity;
  const open = g.work.filter(w=>w.state!=='verified');
  const metric = metricNotice(g);
  const unchanged=same && !metric && ['ready','achieved','rechecking'].includes(g.state);
  if (unchanged && problem && open.length && open.every(w=>w.state==='refreshing'))
    return ['rechecking','Galaxy 快照缺失或过期，等待同步。暂不确认结果或复用经验。'];
  const retained=unchanged && !problem;
  if (retained && open.length && open.every(w=>w.state==='releasing'))
    return ['rechecking','等待工作沙箱回收，保留原观测和复盘，暂不确认结果或复用经验。'];
  if (!problem && g.work.length && !open.length && !metric) {
    if (retained && g.review) return ['achieved','已验收，继续留意交付变化及重开。'];
    if (now < deadline || retained) return ['ready',g.brief.galaxy ?
      '当前范围的修复均已通过核验，请确认可提测目标。' : '本版交付已验收，请核对目标结果。'];
  }
  if (now>=deadline) return ['expired','已到截止时间，停止派发。请核对未完成项后延期或结束。'];
  if (problem) return ['blocked',problem];
  if (!g.work.length) return ['active','暂未发现符合范围的问题，继续观察，不计为达标。'];
  if (!open.length && metric) return ['blocked',metric];
  if (g.work.every(w=>finished(w,g))) return ['blocked','演练结束。模拟交付不计为实际目标达成。'];
  const obstacle = open.find(w=>w.state==='unknown'||w.state==='blocked'||w.state==='review'||w.state==='releasing'||
    (w.state==='simulated' && !finished(w,g)));
  if (obstacle) return ['blocked',(obstacle.number || obstacle.title)+' · '+obstacle.reason];
  if (deadline-now<=day) return ['risk','距截止不足一天，还有 '+open.length+' 项待核对。请优先处理阻塞和审阅。'];
  const step = open.find(w=>w.state==='running'||w.state==='planned');
  return ['active',step ? '优先推进「'+step.title+'」' : '按计划持续跟进。'];
}

// An upstream status update can change sort order without changing the accepted set of candidates.
const signature = (items:GoalWork[]) => requestHash([...items].sort((a,b)=>a.ref.localeCompare(b.ref)).map(w=>[w.ref,w.title,w.priority??null,w.taskId??null,
  w.state,w.delivery??null,w.commit??null,w.evidenceId??null,w.state==='verified' ? w.tests??0 : w.fingerprint??null,
  w.recheckCommands??null]));
export const sameWork = (a:GoalWork[], b:GoalWork[]) => signature(a)===signature(b);
// For retention only. Permission checks and lesson reuse always compare the actual receipt state.
const candidateSet = (items:GoalWork[]) => items.map(w=>w.state==='releasing'||w.state==='refreshing'
  ? {...w,state:'verified' as const} : w);
function adjustments(before:GoalWork[], current:GoalWork[]) {
  const added = current.filter(item=>!before.some(w=>w.ref===item.ref));
  const reopened = added.filter(w => w.issue && (w.round??0)>1 && before.some(b=>b.issue===w.issue));
  if (reopened.length) return '缺陷 '+reopened.slice(0,5).map(w=>'#'+w.issue+' 第 '+w.round+' 轮').join('、')+' 重开，按新轮次重新核验。';
  if (added.length) return '新增 '+added.length+' 项，重新按优先级安排。';
  return '';
}

export function reconcile(context:GoalContext, job:RecordGoal, now:number) {
  const g = job.goal;
  const previous = g.work;
  const {current,problem} = currentWork(context,g,now);
  const same = sameWork(candidateSet(previous),candidateSet(current));
  const change = adjustments(previous,current);
  if (!same && previous.length) g.measurement = null;
  g.work = current;
  const [state,message] = assessment(g,problem,now,same);
  const lost = ['ready','achieved','rechecking'].includes(g.state) &&
    (!same || !['ready','achieved','rechecking'].includes(state));
  // Planning, queueing and running can all describe the same outstanding work.
  // Still persist the new task state and keep scheduled reports independent.
  const repeatedDeadline = state==='risk' && g.state===state && g.message===message &&
    previous.length===current.length && !change;
  const updated = !same || state!==g.state || message!==g.message || requestHash(previous)!==requestHash(current);
  if (state!=='achieved' && state!=='rechecking') g.review=null;
  g.state=state;
  g.message=message;
  const due = g.brief.dueAt ? Date.parse(g.brief.dueAt) : Infinity;
  g.checkedAt = iso(now);
  // Deadlines fence new work. A retained conclusion still needs evidence checks until stopped.
  g.nextAt = now<due ? iso(Math.min(due,now+30000)) :
    ['achieved','ready','rechecking'].includes(state) ? iso(now+30000) : null;
  const count = g.work.filter(w=>w.state==='verified').length+' / '+g.work.length+' 项已核验。';
  if (updated && !repeatedDeadline) {
    if (change && previous.length) g.revision++;
    const risk = lost || ['blocked','expired','risk'].includes(state);
    record(g,risk?'risk':change?'plan':'progress',
      (lost?'原达标结论已撤回，旧复盘停止复用。':'')+change+count+message,now);
  }
  const report = !!job.reportAt && now>=job.reportAt;
  if (report) {
    record(g,'report',count+message,now);
    job.reportAt=reportAfter(g,now);
  }
  return updated || report;
}

export function retrospective(g:DelegatedGoal,now:number):GoalReview {
  const r = g.work.filter(w=>(w.round??1)>1).length;
  const reviewed = g.work.filter(w=>w.accepted).length;
  const tests = g.work.reduce((total,w)=>total+(w.tests??0),0);
  const metric = g.brief.metric && g.measurement ?
    '负责人登记「'+g.brief.metric.label+'」从 '+g.brief.metric.baseline+' 到 '+g.measurement.value+g.brief.metric.unit+'。' : '';
  const lesson = g.brief.galaxy
    ? (r ? '本次有 '+r+' 个问题经历重开。按问题号和轮次检查新候选，重开后不要沿用首轮结论。' :
      '按需求、经办人和优先级冻结范围，逐项核对本轮修复与测试。上游问题状态不能替代本版交付。')
    : g.brief.metric ? '将「'+g.brief.metric.label+'」的基线与观测来源列为单独验收项。交付版本变更后重新采样。'
      : g.plan.steps.length>1 ? '先验收分析结论，保留基线和引用，再将「'+g.brief.criterion+'」作为后续独立验收条件。'
        : '再次执行类似目标时，请将「'+g.brief.criterion+'」纳入'+
          (g.brief.mode==='analysis'?'报告引用和反例核查。':'回归范围，按候选提交检查测试记录。');
  return {at:iso(now),summary:'核实 '+g.work.length+' 项本版交付，'+reviewed+' 项已有任务验收，'+tests+
    ' 条命令通过。'+metric+'目标结论不证明已合并或发布。',lesson,
    evidence:g.work.map(w=>w.evidenceId!),learnedAt:null};
}
