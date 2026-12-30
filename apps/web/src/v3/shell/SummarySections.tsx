import { agentName } from './parts';
import { experienceOf } from './WorkTrace';
import { markdownText } from '../Markdown';
import type { ReactNode } from 'react';
import type { DeliveryView, Overview, V3Session } from '../types';
import { planReplies } from './plan-replies';
import { excerpt, currentReport, currentRequest, deliveryFocus, deliveryStatus, unreadSummary, manualStatus, latestDeliveries, proofOf, replayTitle, testSummary, versionFacts, versionOf } from './evidence';

type Details = { v: V3Session; overview: Overview | null; status: string };

export function SummarySections(details:Details) {
  return <>
    <Assignment {...details}/>
    <Evidence {...details}/>
    <Iterations {...details}/>
    <Acceptance {...details}/>
    <Execution {...details}/>
    <Experience {...details}/>
  </>;
}

function Section({title, note, caption, children, foot}: {
  title:string; note:string; caption:string; children:ReactNode; foot?:string;
}) {
  return <section>
    <h3>{caption}</h3>
    <strong>{title}</strong>
    {note && <p>{note}</p>}
    {children}
    {foot && <small>{foot}</small>}
  </section>;
}

function List({items, empty}:{items:string[]; empty:string}) {
  if (!items.length) return <p>{empty}</p>;
  return <ol className="summary-list">{items.slice(0,3).map((item,i)=>
    <li key={i}>{excerpt(markdownText(item),80)}</li>)}</ol>;
}

function Assignment({v, overview, status}: Details) {
  const card = v.session.taskCard;
  const name = v.task.employeeName || overview?.employees?.find(e=>e.id===v.task.employeeId)?.name;
  const handoff = card?.stage === 'build' && card.handoff?.state === 'done' && card.designTaskId;
  const from = handoff && overview?.employees?.find(e=>e.id===card.designEmployeeId)?.name;
  const route = handoff ? (from ? from+' 的方案已交给' : '通过的方案已交给') + (name || '开发员工')
    : name ? agentName(name) + (v.session.parallel ? ' 牵头' : ' 接手') : '待指派';
  return <div className="summary-title">
    <h2>{excerpt(markdownText(replayTitle(v.task,card?.stage)),80)}</h2>
    <p>{v.task.projectName && v.task.projectName+' · '}{route} · {status}</p>
  </div>;
}

function Acceptance({v}: Details) {
  const criteria = v.plan?.acceptance ?? [];
  return criteria.length ? <section>
    <h3>{criteria.length} 项验收条件</h3>
    <List items={criteria} empty=""/>
    {criteria.length>3 && <small>摘录前 3 项，完整条件见任务简报。</small>}
  </section> : null;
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
    : replies ? '计划发出前，收到 '+replies.count+' 项答复'
    : steps.length ? '计划分成 '+steps.length+' 步' : '等待执行计划';
  const source = [work && work+' 个工作沙箱',verify && verify+' 个独立验证沙箱'].filter(Boolean).join(' · ');
  const items = lanes.length ? lanes.map(l=>l.subject) : steps.map(s=>s.name);
  const operations = events.length ? '已记录 '+events.length+' 次工具操作'+(source ? '，涉及 '+source : '') : source || '还没有工具操作记录。';
  return <Section title={title} note={replies ? replies.label+'。'+operations : operations}
    caption={(lanes.length ? '员工分工' : '计划步骤')+(items.length>3?' · 前 3 项':'')}
    foot={boxes.length ? '本任务的沙箱已回收 '+boxes.filter(s=>s.state==='released').length+' / '+boxes.length : undefined}>
    <List items={items} empty="计划发出后，步骤会显示在这里。"/>
  </Section>;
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
  if (!versions.length) return null;
  const returns = versions.filter(d=>d.status==='rejected');
  const note = returns.at(-1)?.reworkComment?.trim();
  const handoff = v.session.taskCard?.continuedIn;
  const action = handoff ? '已转交 '+handoff.publicNumber : status;
  const foot = [
    versions.length<v.deliveries.length && v.deliveries.length+' 份交付记录，每版只列最新一份',
    repeatedCommit(versions),
  ].filter(Boolean).join(' · ');
  const title = returns.length ? versions.length+' 版交付，'+returns.length+' 次退回'
    : versions.length+' 版交付';
  const range = versions.length > 5 ? [versions[0]!, ...versions.slice(-4)] : versions;
  return <Section title={title} note={note ? '最近退回意见　'+excerpt(markdownText(note),84) : '当前进度 · '+action}
    caption={versions.length>5 ? '首版与最近四版' : '逐版审阅记录'} foot={foot}>
    <ol className="summary-versions">{range.map(d=><li key={d.version} data-state={d.status}>
      <span>第 {d.version} 版</span>
      <span>{d.version!==v.task.deliveryVersion && d.status==='accepted' ? '历史版本' : deliveryStatus(d.status)}</span>
    </li>)}</ol>
  </Section>;
}

function Evidence({v, status}:Details) {
  const n = v.task.deliveryVersion;
  const delivery = versionOf(v);
  const proof = proofOf(v);
  const facts = delivery && versionFacts({...delivery,evidence:proof});
  const mismatch = facts?.mismatch || delivery?.evidence && !proof ||
    (proof?.baseSha && v.task.baseSha && proof.baseSha!==v.task.baseSha);
  const report = currentReport(v);
  const decision = n ? '第 '+n+' 版 · '+status : status;
  if (mismatch) return <Section title="本版证据不一致" note={decision} caption="需要核对">
    <p>这份验证记录和交付的代码对不上。请先到交付成果里核对提交版本。</p>
  </Section>;
  if (report) return <Section title={'conclusion' in report ? '分析报告' : '评审报告'} note={decision} caption="报告摘要">
    <p>{excerpt(markdownText('conclusion' in report ? report.conclusion : report.summary),320)}</p>
    {'unreadSystems' in report && !!report.unreadSystems?.length && <p>{unreadSummary(report.unreadSystems)}</p>}
    {'recommendation' in report && report.recommendation && report.recommendation !== report.conclusion &&
      <p>{excerpt(markdownText(report.recommendation),240)}</p>}
    {'findings' in report && report.findings.some(item=>item.level==='blocking') &&
      <List items={report.findings.filter(item=>item.level==='blocking').map(item=>'需要先改 · '+item.title)} empty=""/>}
  </Section>;
  if (!proof) return <Section title="暂无本版验证记录" note={decision} caption="版本范围">
    <p>还没收到这一版的检查结果。</p>
  </Section>;
  const tests = testSummary(proof.tests);
  const focus = deliveryFocus(v);
  const checks = proof.checks ?? [];
  const criteria = v.plan?.acceptance ?? [];
  // Only attribute extra checks when the recorded criteria match this plan in order.
  const extra = criteria.length && checks.length > criteria.length && criteria.every((text,i)=>checks[i]?.text===text)
    ? checks.slice(criteria.length) : [];
  const manual = checks.filter(c=>c.result==='unverified').length;
  const request = currentRequest(v.mr,proof);
  const state = request?.changeRequest?.state;
  const outcome = request ? (request.simulated ? '模拟 PR #' : 'PR #')+request.iid+
    (state==='open'?' · 未合并':state==='closed'?' · 已关闭':state==='merged'?' · 已合并':' · 合并状态未知')
    : delivery && v.plan?.delivery==='diff' ? '补丁交付' : '';
  const review = facts?.review;
  const needsContext = review?.observations.some(item=>item.basis==='needs_context');
  const title = focus && review?.needsAttention ? '请在交付成果里核对评审意见' : focus ? markdownText(focus) : tests.text;
  return <Section title={title} note={(focus ? tests.text + ' · ' : '') + decision + (outcome ? '　'+outcome : '')} caption="验证与审阅">
    <dl className="summary-details">
      <div><dt>平台验证</dt><dd>{proof.tests?.some(t=>t.simulated)?'含模拟结果':proof.passed?'通过':'未通过'}</dd></div>
      {checks.length>0 && <div><dt>自动验证通过</dt><dd>{checks.filter(c=>c.result==='pass').length} / {checks.length} 项</dd></div>}
      {extra.length>0 && <div><dt>其中的附加检查</dt><dd>{extra.map(c=>c.text).join('、')}</dd></div>}
      {manual>0 && <div><dt>人工判断</dt><dd>{manual+' 项'+manualStatus(delivery,proof)}</dd></div>}
      {review && <div><dt>交叉检查</dt><dd>{review.reviewerName}{needsContext ? ' · 有待核实项' : review.needsAttention ? ' · 有提醒' : ' · 已检查'}</dd></div>}
    </dl>
  </Section>;
}

function Experience({v}:Details) {
  const {prior, origins, created, later, pending} = experienceOf(v);
  if (!prior.length && !created.length && !pending) return null;
  const title = later.size ? '后续任务已收到这些项目约定' : prior.length ? '带着 '+prior.length+' 条经验开工'
    : created.length ? '新增 '+created.length+' 条项目约定' : '有新建议等待确认';
  const note = later.size || prior.length ? '以下是任务开始时收到的项目约定。' : pending ? '建议经确认后才会带入新任务。'
    : '还没有后续任务收到这些约定。';
  const numbers = (set:Set<string>) => [...set].slice(0,3).join('、')+(set.size>3?' 等':'');
  return <Section title={title} note={note} caption="项目经验">
    <dl className="summary-details">
      {prior.length>0 && <div><dt>本次带入</dt><dd>{prior.length} 条{origins.size>0 && ' · 来自 '+numbers(origins)}</dd></div>}
      {created.length>0 && <div><dt>本次生效</dt><dd>{created.length} 条项目约定</dd></div>}
      {later.size>0 && <div><dt>近期复用</dt><dd>已带入 {numbers(later)}</dd></div>}
      {pending>0 && <div><dt>尚未生效</dt><dd>{pending} 条建议待确认</dd></div>}
    </dl>
  </Section>;
}
