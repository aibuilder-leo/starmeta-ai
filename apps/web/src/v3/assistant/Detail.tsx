import { useEffect, useRef, useState, type FormEvent } from 'react';
import { hasPersonalMaterial, type PersonalCommand, type PersonalEvidence, type PersonalFinding, type PersonalItem } from '@starmeta-ai/contracts/rd/browser';
import { meetingLink } from '../shell/route';
import { v3Link } from '../copy';
import { TaskPicker, type Projects } from './Intake';
import { localTime, type TaskRef } from './route';

type Payload<T> = T extends PersonalCommand ? Omit<T, 'expectedVersion'> : never;
export type Command = (payload: Payload<PersonalCommand> | { action: 'delete' }) => Promise<boolean>;
const labels = {
  once: '仅本次', watching: '跟进中', paused: '已暂停', expired: '已到期',
  revoked: '授权失效', resolved: '已解决', stopped: '已停止',
};
export const statusLabel = (item: PersonalItem) => item.state === 'watching' && !item.task && !item.meeting ? '仅提醒' : labels[item.state];
export const finished = (item: PersonalItem) => item.state === 'stopped' || item.state === 'resolved';
export const stamp = (at: string | null) => at ? new Date(at).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
}) : '—';

const findingLabels = {
  claim: '待验证', commitment: '我的承诺', waiting: '等他人', research: '待调研',
  conflict: '有冲突', goal: '目标关联', decision: '已有决定', withdrawal: '可能撤回',
};
const sourceLabels = { text: '会议摘录', previous: '上次结论', goal: '关联目标' };
const evidenceLabels = {
  rejected: '已退回', partial: '部分核实', needs_review: '待审阅', accepted: '已验收',
  disputed: '存在争议', in_progress: '进行中', blocked: '受阻', unknown: '未确定',
};

function Briefing({ item }: { item: PersonalItem }) {
  const { discovery, evidence, state, outcome } = item;
  const findings = discovery.findings;
  const claim = findings.find(f => f.kind === 'claim' && f.source === 'text')
    ?? findings.find(f => f.kind === 'conflict' || f.kind === 'claim');
  const withdrawal = findings.some(f => f.kind === 'withdrawal');
  const cue = withdrawal ? '有人提到撤回，请先确认原来的安排还算不算数。' + (evidence?.summary ?? '')
    : claim && evidence ? (claim.source === 'previous' ? '上次的条件' : '会上提到的说法') +
      '“' + claim.quote.slice(0,90) + (claim.quote.length > 90 ? '…' : '') + '”需要对照所选工作项。' +
      evidence.summary
    : evidence ? evidence.summary : discovery.summary;
  // The copyable recap is built separately. Do not copy the transcript or the source quotes.
  const commitment = findings.some(f => f.kind === 'commitment');
  const waiting = findings.some(f => f.kind === 'waiting');
  const gap = evidence?.checks.find(check => /^【未(验证|通过)】/u.test(check));
  const next = state === 'watching'
    ? (item.meeting ? '核对会议行动项' : item.task ? '检查任务或发送站内提醒' : '仅站内提醒') + '，下次在 ' + stamp(item.nextCheckAt) + '，截止 ' + stamp(item.dueAt)
    : finished(item) ? '已结束，不再检查或提醒。'
    : '未开启持续检查或提醒，需要时重新设置。';
  const recap = [
    '本次结果　' + (outcome || (state === 'stopped' ? '本人停止了跟进。' : '尚未记录最终决定。')),
    item.meeting ? '行动项　' + item.source.text + ' · ' + item.meeting.status : '',
    evidence ? '工作项　' + evidence.summary : item.meeting ? '' : hasPersonalMaterial(item.source) ? '核对范围　仅个人材料，未读取项目。' : '当前没有关联工作项。',
    withdrawal ? '安排有变　请先确认是否继续。' : commitment ? '我的承诺　核对答应了什么、何时交付、实际怎么答复。' : '',
    waiting ? '等他人　确认对方是否已提供约定的材料。' : '',
    !finished(item) && !withdrawal && (gap || claim?.next || discovery.checklist[0])
      ? '待核实　' + (gap || claim?.next || discovery.checklist[0]) : '',
    '后续　' + next,
  ].filter(Boolean).join('\n');
  return <div className="pa-key">
    <h3>重点核对</h3>
    {item.meeting && <p><a href={meetingLink(item.meeting.projectId,item.meeting.noteId)}>回到本人纪要</a> · {item.meeting.status}</p>}
    <p>{cue}</p>
    <details>
      <summary>会前回顾</summary>
      <Draft label="会前简报" text={recap}/>
    </details>
  </div>;
}

function Draft({ label, text }: { label: string; text: string }) {
  const [copy, setCopy] = useState('');
  const block = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!copy) return;
    const timer = setTimeout(() => setCopy(''), 3200);
    return () => clearTimeout(timer);
  }, [copy]);
  const copyText = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopy('已复制');
    } catch {
      if (block.current) window.getSelection()?.selectAllChildren(block.current);
      setCopy('请手动复制所选文字');
    }
  };
  return <section className="pa-draft">
    <div className="pa-row pa-between">
      <h3>{label}</h3>
      <button type="button" className="pa-text" aria-label={'复制' + label} onClick={() => void copyText()}>复制</button>
    </div>
    {copy && <small role="status">{copy}</small>}
    <p className="pa-pre" ref={block}>{text}</p>
  </section>;
}

function Evidence({ evidence }: { evidence: PersonalEvidence }) {
  return <section className="pa-section">
    <div className="pa-row">
      <h3>工作项依据</h3>
      {evidence.deliveryVersion != null && <span className="pa-small">交付 v{evidence.deliveryVersion}</span>}
      <span className="pa-tag">{evidenceLabels[evidence.status]}</span>
    </div>
    {evidence.reason && <p className="pa-pre pa-muted">{evidence.reason}</p>}
    {evidence.handoff && <p>交接 · {evidence.handoff}</p>}
    {!!evidence.checks.length && <details>
      <summary>检查记录（{evidence.checks.length}）</summary>
      <ul>{evidence.checks.map((c,i) => <li key={i}>{c}</li>)}</ul>
    </details>}
    <Draft label="复测建议" text={evidence.retestDraft}/>
    <Draft label="工作项答复草稿" text={evidence.replyDraft}/>
  </section>;
}

function Finding({ finding }: { finding: PersonalFinding }) {
  return <li className="pa-finding">
    <span className="pa-kind">{findingLabels[finding.kind]}</span>
    <div>
      <p>{finding.issue}</p>
      <p className="pa-muted">{finding.next}</p>
      <blockquote>{sourceLabels[finding.source]} · {finding.quote}</blockquote>
    </div>
  </li>;
}

type DetailProps = {
  item: PersonalItem; projects: Projects; busy: boolean; paused: boolean; error: string; run: Command;
};
type Action = 'watch' | 'link' | 'append' | 'resolve' | 'stop' | 'unlink' | 'delete';
const confirms = { watch: '确认跟进', link: '确认关联', append: '保存并核对', resolve: '确认解决',
  stop: '确认停止', unlink: '确认解除', delete: '确认删除' };

const future = (value: string | null) => value && Date.parse(value) > Date.now() ? localTime(Date.parse(value)) : '';

function ActionForm({ item, projects, run, action, close, paused, busy }: DetailProps & { action: Action; close: () => void }) {
  const [due, setDue] = useState(() => future(item.dueAt) || localTime(Date.now() + 86_400_000));
  const [remind, setRemind] = useState(() => future(item.remindAt));
  const [text, setText] = useState('');
  const [picked, pick] = useState<TaskRef>();
  const [error, setError] = useState('');
  const [revision] = useState(item.version);
  const stale = revision !== item.version;
  const destructive = action === 'stop' || action === 'unlink' || action === 'delete';
  const max = action === 'append' ? Math.min(16_000, 32_000 - item.source.text.length - 2) : 1000;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (stale || busy || ((action === 'append' || action === 'resolve') && text.length > max)) return;
    setError('');
    let result: boolean;
    switch (action) {
      case 'watch': {
        const end = Date.parse(due), early = Date.parse(remind);
        if (!Number.isFinite(end) || end <= Date.now() || end > Date.now() + 366 * 86_400_000) {
          setError('请把截止时间设在未来一年内。'); return;
        }
        if (remind && (!Number.isFinite(early) || early <= Date.now() || early >= end)) {
          setError('提醒时间需晚于现在，早于截止时间。'); return;
        }
        result = await run({ action, dueAt: new Date(end).toISOString(), remindAt: remind ? new Date(early).toISOString() : undefined });
        break;
      }
      case 'append': result = await run({ action, text: text.trim() }); break;
      case 'resolve': result = await run({ action, outcome: text.trim() }); break;
      case 'link':
        if (!picked || !projects.some(p => p.id === picked.projectId)) return;
        result = await run({ action, task: picked });
        break;
      default: result = await run({ action });
    }
    if (result) close();
  };
  return <form className="pa-action" onSubmit={e => void submit(e)}>
    {action === 'watch' && <>
      <p>{item.task ? '只跟进 ' + item.task.publicNumber + '，约每 30 分钟核对一次，依据变化时更新草稿。'
        : '仅在约定时间提醒你补充材料，不会读取项目。'}</p>
      <label>跟进截止时间<input type="datetime-local" value={due} required onChange={e => setDue(e.target.value)}/></label>
      <label>提前提醒时间（选填）<input type="datetime-local" value={remind} onChange={e => setRemind(e.target.value)}/></label>
      <p className="pa-small">按本机时间。截止时站内提醒并停止跟进。可另设一次提前提醒。</p>
    </>}
    {action === 'append' && <label>补充会议材料
      <textarea rows={5} required value={text} onChange={e => setText(e.target.value)}
        placeholder="补充新结论、改期或撤回的原话…"/>
      <small>与原摘录合并核对，本次最多可补充 {Math.max(0,max)} 字。</small>
      {text.length > max && <span role="alert">补充材料超出长度，请精简后再核对。</span>}
    </label>}
    {action === 'link' && <>
      <TaskPicker projects={projects} onPick={pick}/>
      <p className="pa-small">确认后核对一次，原有提醒将结束。如需持续跟进，请重新设置时间。</p>
    </>}
    {action === 'resolve' && <label>最终结果
      <textarea rows={4} required maxLength={max} value={text} onChange={e => setText(e.target.value)}
        placeholder="例如，已回复同事，决定延后演示。"/>
      <small>标记解决后，助理会停止跟进。不会替你回复或验收任务。</small>
    </label>}
    {action === 'stop' && <p>停止后将不再检查或提醒，此事项不能恢复。项目工作项不受影响。</p>}
    {action === 'unlink' && <p>解除与 {item.task?.publicNumber} 的关联，清除工作项依据并停止检查和提醒，保留你的个人材料。</p>}
    {action === 'delete' && <p>永久删除这条个人记录和相关草稿。删除后无法恢复，原工作项不受影响。</p>}
    {(error || stale) && <p role="alert">{stale ? '事项已更新，请取消并重新核对。' : error}</p>}
    <div className="pa-row">
      <button type="submit" className={'pa-btn ' + (destructive ? 'pa-danger' : 'pa-primary')}
        disabled={stale || (paused && !destructive) || (action === 'link' && !picked) || ((action === 'append' || action === 'resolve') && (!text.trim() || text.length > max))}>
        {busy ? '处理中…' : action === 'watch' && item.state === 'watching' ? '保存改期' : confirms[action]}</button>
      <button type="button" className="pa-btn" onClick={close}>取消</button>
    </div>
  </form>;
}

function Controls(props: DetailProps) {
  const { item, busy, paused, run, error, projects } = props;
  const [action, setAction] = useState<Action>();
  const active = item.state === 'watching';
  const done = finished(item);
  const watch = active ? '改期' : item.state === 'paused' ? '恢复跟进' : item.state === 'expired' ? '重新跟进' : '帮我盯住';
  return <aside className="pa-controls" aria-label="跟进安排">
    <h3>跟进安排</h3>
    {item.task && <div>
      <a className="pa-text" href={v3Link('/w/' + encodeURIComponent(item.task.id))}>{item.task.publicNumber} · {item.task.title} ↗</a>
      {item.checkedAt && <p className="pa-small">上次核对 {stamp(item.checkedAt)}</p>}
    </div>}
    {item.state === 'watching' ? <div>
      <p>跟进至 {stamp(item.dueAt)}</p>
      {item.remindAt && <p>提前提醒 {stamp(item.remindAt)}</p>}
      <p className="pa-small">{item.task || item.meeting ? '下次检查或提醒 ' + stamp(item.nextCheckAt) : '只作站内提醒，等待你补充材料。'}</p>
    </div> : <p className="pa-muted">{{
      once: item.task ? '只查了这一次。要继续跟进，请设置时间。' : '还没关联任务。你可以设提醒或补充材料。',
      paused: '已暂停检查和提醒，恢复前请确认截止时间。',
      expired: '已到截止时间，需要继续时请重新设置。',
      revoked: '原工作项授权已失效，相关依据已移除。',
      stopped: '已停止检查和提醒，未改动原工作项。',
      resolved: item.meeting ? '跟进已结束，请查看行动项结果。' : '你已确认结果，跟进已结束。',
    }[item.state]}</p>}
    <fieldset disabled={busy}>
      {action ? <ActionForm {...props} action={action} close={() => setAction(undefined)}/> : <>
        {!done && <>
          <div className="pa-row">
            <button type="button" className="pa-btn pa-primary" disabled={paused} onClick={() => setAction('watch')}>{watch}</button>
            {active && <button type="button" className="pa-btn" onClick={() => void run({ action: 'pause' })}>暂停跟进</button>}
            {(item.task || item.meeting) && <button type="button" className="pa-btn" disabled={paused} onClick={() => void run({ action: 'check' })}>立即核对</button>}
            <button type="button" className="pa-btn" disabled={paused} onClick={() => setAction('append')}>补充材料</button>
            {!item.task && projects.length > 0 && <button type="button" className="pa-btn" disabled={paused} onClick={() => setAction('link')}>关联工作项</button>}
            <button type="button" className="pa-btn" disabled={paused} onClick={() => setAction('resolve')}>记录结果</button>
          </div>
        </>}
        <div className="pa-row pa-manage">
          {item.task && <button type="button" className="pa-text" onClick={() => setAction('unlink')}>解除关联</button>}
          {done ? <button type="button" className="pa-text" onClick={() => setAction('delete')}>删除记录</button>
            : <button type="button" className="pa-text" onClick={() => setAction('stop')}>停止跟进</button>}
        </div>
      </>}
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <details>
      <summary>跟进记录（{item.events.length}）</summary>
      <ol className="pa-events">{[...item.events].reverse().map((entry,i) => <li key={i}>
        <time className="pa-small" dateTime={entry.at}>{stamp(entry.at)}</time><div>{entry.message}</div>
      </li>)}</ol>
    </details>
  </aside>;
}

export function Detail(props: DetailProps) {
  const { item, busy, run } = props;
  const { source, discovery } = item;
  const material = hasPersonalMaterial(source);
  return <>
    <div className="pa-title">
      <h2>{item.title}</h2>
      <div className="pa-row pa-small">
        <span className="pa-tag">{statusLabel(item)}</span>
        {item.simulated && material && <span>模拟整理</span>}
        <span>更新于 {stamp(item.updatedAt)}</span>
      </div>
    </div>
    {item.notice && <div role="status" className="pa-row pa-notification">
      <p>新提醒 · {item.notice}</p>
      <button type="button" className="pa-text" disabled={busy} onClick={() => void run({ action: 'read' })}>知道了</button>
    </div>}
    {item.outcome && <div className="pa-outcome"><h3>最终结果</h3><p className="pa-pre">{item.outcome}</p></div>}
    <div className="pa-layout">
      <Controls {...props}/>
      <div className="pa-report">
        <Briefing item={item}/>
        {item.evidence && <Evidence key={item.evidence.fingerprint} evidence={item.evidence}/>}
        {material && <section className="pa-section">
          <h3>材料核对</h3>
          {item.evidence && <p className="pa-small">下面是你提供的材料。任务有没有交付、验收，请看上面的记录。</p>}
          {(item.evidence || discovery.findings.some(f => f.kind === 'withdrawal')) && <p className="pa-pre">{discovery.summary}</p>}
          <details>
            <summary>查看原始材料</summary>
            <div className="pa-source">
              {(['text', 'previous', 'goal'] as const).map(field => source[field] && <div key={field}>
                <b>{sourceLabels[field]}</b><p className="pa-pre">{source[field]}</p>
              </div>)}
            </div>
          </details>
          {discovery.findings.length > 0 && <ul className="pa-findings">
            {discovery.findings.map((finding,i) => <Finding key={i} finding={finding}/>)}
          </ul>}
          {discovery.checklist.length > 0 && <div>
            <h3>核对清单</h3>
            <ol>{discovery.checklist.map((c,i) => <li key={i}>{c}</li>)}</ol>
          </div>}
          <Draft label={item.evidence ? '材料答复草稿' : '答复草稿'} text={discovery.replyDraft}/>
        </section>}
      </div>
    </div>
  </>;
}
