import type { ReactNode } from 'react';
import type { DeliveryView, Overview, V3Session } from '../types';
import { planReplies } from './plan-replies';
import { currentRequest, deliveryStatus, latestDeliveries, proofOf, replayTitle, testSummary, versionFacts, versionOf } from './evidence';

type Details = { v: V3Session; overview: Overview | null; status: string };

export const chapters = ['任务', '执行', '交付', '验证', '经验'] as const;
export function PresentationScenes({ step, ...details }: Details & {step:number}) {
  switch (step) {
    case 0: return <Assignment {...details}/>;
    case 1: return <Execution {...details}/>;
    case 2: return <Iterations {...details}/>;
    case 3: return <Evidence {...details}/>;
    default: return <Experience {...details}/>;
  }
}

function Scene({title, note, caption, children, foot}: {
  title:string; note:string; caption:string; children:ReactNode; foot?:string;
}) {
  return <>
    <div className="show-lead"><h2>{title}</h2><p>{note}</p></div>
    <div className="show-sheet"><h3>{caption}</h3>{children}{foot && <p className="show-footnote">{foot}</p>}</div>
  </>;
}

// Show excerpts only. Logs, diffs, private links and memory bodies stay out of the presentation.
function excerpt(value: string, limit = 52) {
  const text = Array.from(value.replace(/(?:https?:\/\/|www\.)[^\s]+/giu, '〔链接〕').replace(/\s+/gu,' ').trim());
  return text.length > limit ? text.slice(0,limit).join('') + '…' : text.join('');
}

function List({items, empty}:{items:string[]; empty:string}) {
  if (!items.length) return <p>{empty}</p>;
  return <ol className="show-list">{items.slice(0,3).map((item,i)=>
    <li key={i}><span aria-hidden="true">0{i+1}</span>{excerpt(item,40)}</li>)}</ol>;
}

function Assignment({v, overview, status}: Details) {
  const card = v.session.taskCard;
  const criteria = v.plan?.acceptance ?? [];
  const name = v.task.employeeName || overview?.employees?.find(e=>e.id===v.task.employeeId)?.name;
  const handoff = card?.stage === 'build' && card.handoff?.state === 'done' && card.designTaskId;
  const from = handoff && overview?.employees?.find(e=>e.id===card.designEmployeeId)?.name;
  const route = handoff ? (from ? from+' 的方案已交给' : '通过的方案已交给') + (name || '开发员工')
    : name ? name + (v.session.parallel ? ' 牵头' : ' 接手') : '待指派';
  return <Scene title={excerpt(replayTitle(v.task,card?.stage),46)} note={route+' · '+status}
    caption={criteria.length ? criteria.length+' 项验收条件' : '验收条件'}
    foot={criteria.length>3 ? '摘录前 3 项，完整条件见任务简报。' : undefined}>
    <List items={criteria} empty={v.plan ? '计划中没有列出验收条件。' : '还没有可展示的计划。'}/>
  </Scene>;
}

function Execution({v}: Details) {
  const replies = planReplies(v.plan);
  const steps = v.plan?.stages ?? [];
  const events = v.timeline.filter(row=>row.activity);
  const lanes = v.session.parallel?.lanes ?? [];
  const boxes = v.session.sandboxes ?? [];
  const work = boxes.filter(s=>s.purpose==='work').length;
  const verify = boxes.filter(s=>s.purpose==='verify').length;
  const title = lanes.length ? lanes.filter(l=>l.state==='done').length+' / '+lanes.length+' 项分工已交回'
    : replies ? '计划公示前，收到 '+replies.count+' 项答复'
    : steps.length ? '计划分成 '+steps.length+' 步' : '等待执行计划';
  const source = [work && work+' 个工作沙箱',verify && verify+' 个独立验证沙箱'].filter(Boolean).join(' · ');
  const items = lanes.length ? lanes.map(l=>l.subject) : steps.map(s=>s.name);
  const operations = events.length ? '已记录 '+events.length+' 次工具操作'+(source ? '，涉及 '+source : '') : source || '还没有工具操作记录。';
  return <Scene title={title} note={replies ? replies.label+'。'+operations : operations}
    caption={(lanes.length ? '员工分工' : '计划步骤')+(items.length>3?' · 前 3 项':'')}
    foot={boxes.length ? '本任务的沙箱已回收 '+boxes.filter(s=>s.state==='released').length+' / '+boxes.length : undefined}>
    <List items={items} empty="计划公示后可以在这里查看。"/>
  </Scene>;
}

function revisionText(d:DeliveryView) {
  if (d.kind !== 'coding') return '报告';
  const facts = versionFacts(d);
  return facts.mismatch ? '证据不一致' : facts.tests.text;
}

function repeatedCommit(ordered:DeliveryView[]) {
  for (let i=ordered.length-1;i>0;i--) {
    const a = ordered[i-1]!, b = ordered[i]!;
    if (a.kind !== 'coding' || b.kind !== 'coding' || a.baseSha !== b.baseSha || !a.baseSha) continue;
    const older = versionFacts(a), newer = versionFacts(b);
    if (!older.mismatch && !newer.mismatch && older.commit && older.commit === newer.commit)
      return '第 '+a.version+'、'+b.version+' 版指向同一提交';
  }
  return undefined;
}

function Iterations({v,status}: Details) {
  const versions = latestDeliveries(v.deliveries).sort((a,b)=>a.version-b.version);
  const returns = versions.filter(d=>d.status==='rejected');
  const note = returns.at(-1)?.reworkComment?.trim();
  const handoff = v.session.taskCard?.continuedIn;
  const action = handoff ? '已转交 '+handoff.publicNumber : status;
  const foot = [
    versions.length<v.deliveries.length && v.deliveries.length+' 份交付记录，每版只列最新一份',
    repeatedCommit(versions),
  ].filter(Boolean).join(' · ');
  const title = returns.length ? versions.length+' 版交付，'+returns.length+' 次退回'
    : versions.length ? versions.length+' 版交付' : '等待首次交付';
  const range = versions.length > 5 ? [versions[0]!, ...versions.slice(-4)] : versions;
  return <Scene title={title} note={note ? '最近退回意见　'+excerpt(note,84) : '当前进度 · '+action}
    caption={versions.length>5 ? '首版与最近四版' : '逐版审阅记录'} foot={foot}>
    {range.length ? <ol className="show-versions">{range.map(d=><li key={d.version} data-state={d.status}>
      <span>第 {d.version} 版</span><b>{revisionText(d)}</b><span>{deliveryStatus(d.status)}</span>
    </li>)}</ol> : <p>交付后会列出每版的验证和审阅结果。</p>}
  </Scene>;
}

function Evidence({v, status}:Details) {
  const n = v.task.deliveryVersion;
  const delivery = versionOf(v);
  const proof = proofOf(v);
  const facts = delivery && versionFacts({...delivery,evidence:proof});
  const mismatch = facts?.mismatch || delivery?.evidence && !proof ||
    (proof?.baseSha && v.task.baseSha && proof.baseSha!==v.task.baseSha);
  const report = delivery?.report;
  const decision = '第 '+n+' 版 · '+status;
  if (mismatch) return <Scene title="本版证据不一致" note={decision} caption="需要核对">
    <p>请返回交付成果，核对验证版本、基线和提交。</p>
  </Scene>;
  if (report) return <Scene title={'conclusion' in report ? '分析报告' : '评审报告'} note={decision} caption="报告摘要">
    <p>{excerpt('conclusion' in report ? report.conclusion : report.summary,108)}</p>
  </Scene>;
  if (!proof) return <Scene title="暂无本版验证记录" note={decision} caption="版本范围">
    <p>此处只显示当前版本的结果。历史交付请查看上一幕。</p>
  </Scene>;
  const tests = testSummary(proof.tests);
  const checks = proof.checks ?? [];
  const manual = checks.filter(c=>c.result==='unverified').length;
  const request = currentRequest(v.mr,proof);
  const state = request?.changeRequest?.state;
  const outcome = request ? (request.simulated ? '模拟 PR #' : 'PR #')+request.iid+
    (state==='open'?' · 未合并':state==='closed'?' · 已关闭':state==='merged'?' · 已合并':' · 合并状态未知')
    : delivery && v.plan?.delivery==='diff' ? '补丁交付' : '';
  const review = facts?.review;
  const needsContext = review?.observations.some(item=>item.basis==='needs_context');
  return <Scene title={tests.text} note={decision + (outcome ? '　'+outcome : '')} caption="验证与审阅">
    <dl className="show-details">
      <div><dt>平台验证</dt><dd>{proof.passed?'通过':'未通过'}</dd></div>
      {checks.length>0 && <div><dt>条件通过</dt><dd>{checks.filter(c=>c.result==='pass').length} / {checks.length} 项</dd></div>}
      {manual>0 && <div><dt>人工判断</dt><dd>{manual} 项需人工核对</dd></div>}
      {review && <div><dt>交叉检查</dt><dd>{review.reviewerName}{needsContext ? ' · 有待核实项' : review.needsAttention ? ' · 有提醒' : ' · 已检查'}</dd></div>}
    </dl>
  </Scene>;
}

function Experience({v}:Details) {
  const prior = v.session.memories ?? [];
  const trails = v.session.memoryTrails ?? [];
  const origins = new Set(prior.flatMap(m=>trails.filter(t=>t.memoryId===m.id && t.revision===m.revision &&
    t.source.taskId!==v.task.id).map(t=>t.source.publicNumber)));
  const created = trails.filter(t=>t.source.taskId===v.task.id);
  const later = new Set(created.flatMap(t=>t.recent.map(r=>r.publicNumber)));
  const pending = v.session.proposedMemories?.filter(m=>!created.some(t=>t.memoryId===m.id)).length ?? 0;
  const present = prior.length || created.length || pending;
  const title = later.size ? '项目约定已带入后续任务' : prior.length ? '带着 '+prior.length+' 条经验开工'
    : created.length ? '新增 '+created.length+' 条项目约定' : pending ? '有新建议等待确认' : '没有可见的经验记录';
  const note = later.size || prior.length ? '按任务启动时记录的版本追溯。' : pending ? '建议经确认后才会带入新任务。'
    : created.length ? '暂未发现带入这些约定的后续任务。' : '后续有新记录时，回放会同步更新。';
  const numbers = (set:Set<string>) => [...set].slice(0,3).join('、')+(set.size>3?' 等':'');
  return <Scene title={title} note={note} caption="项目经验">
    {present ? <dl className="show-details">
      {prior.length>0 && <div><dt>本次带入</dt><dd>{prior.length} 条{origins.size>0 && ' · 来自 '+numbers(origins)}</dd></div>}
      {created.length>0 && <div><dt>本次生效</dt><dd>{created.length} 条项目约定</dd></div>}
      {later.size>0 && <div><dt>近期复用</dt><dd>已带入 {numbers(later)}</dd></div>}
      {pending>0 && <div><dt>尚未生效</dt><dd>{pending} 条建议待确认</dd></div>}
    </dl> : <p>这里展示有记录的经验来源、确认状态和后续使用情况。</p>}
  </Scene>;
}
