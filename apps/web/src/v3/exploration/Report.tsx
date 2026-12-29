import { SourceCode, TaskText, markdownText } from '../Markdown';
import { useState, type FormEvent } from 'react';
import { Delegate } from '../goals/Entry';
import type { ExplorationCommand, ExplorationIdea, ExplorationReport, ExplorationSignal } from '@starmeta-ai/contracts/rd/browser';
import { chatApi } from '../chat/transport';
import { cardApi } from '../shell/TaskCard';
import { WorkspaceIcon } from '../shell/WorkspaceIcon';
import { shellLink } from '../shell/route';
import { downloadReport, experiment, signalName, time } from './format';

type Props = { report: ExplorationReport; projectId:string; current: boolean; version:number;
  onDraft:()=>void; command:(cmd: ExplorationCommand) => Promise<boolean> };
type Choice = NonNullable<ExplorationIdea['decision']>['choice'];
const choices = {adopt:'采纳',defer:'暂缓',decline:'不采用'};
const triggers = { user:'主动委托',schedule:'定期复查',revision:'基线变化' };

function Source({ source }: {source: ExplorationSignal}) {
  return <article className="xp-source">
    <div className="xp-meta"><span className="xp-label">{signalName[source.kind]}</span><a href={source.url} target="_blank"
      rel="noreferrer">{source.title} ↗</a><span>{source.fromSnapshot ? '快照采集于 ' : '读取于 '}{time(source.fetchedAt)}</span></div>
    <p>{source.relevance}</p>
    <details><summary>查看原文摘录</summary>
      <blockquote lang="en">{source.excerpt}</blockquote><small>摘录 SHA-256 · {source.digest}</small>
    </details>
  </article>;
}

export function SourceList({report}: {report: ExplorationReport}) {
  return <div className="xp-sources">
    <h2>本次检查范围</h2>
    <p>{report.work}</p>
    <div className="xp-meta"><span>员工修订 {report.revision.slice(0,8)}</span>
      <span>模型 {report.model}</span><span>分支 {report.branch}</span></div>
    <details><summary>查看 {report.history.length} 条迭代和 {report.inspected.length} 份文件</summary>
      <ul className="xp-files">{report.inspected.map(file => {
        const change = report.changes?.find(item => item.path === file);
        return <li key={file}>{file}{change && <div>最近修改 · {time(change.date)} · {change.sha.slice(0,8)} · {change.subject}</div>}</li>;
      })}</ul>
      <ol className="xp-history">{report.history.map(h => <li key={h.sha}>
        <code>{h.sha.slice(0,8)}</code> {h.subject}</li>)}</ol>
    </details>
    <h2>公开信号</h2>
    {report.signals.map(s => <Source key={s.id} source={s}/>)}
  </div>;
}

function Evidence({ idea, report }: { idea: ExplorationIdea; report: ExplorationReport }) {
  const checked = report.review?.find(item => item.id === idea.id);
  const repo = report.signals.find(s => s.kind === 'project' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(s.url))?.url;
  return <details className="xp-evidence">
    <summary><WorkspaceIcon name="analyze" size={16}/>核对依据 · {idea.proof.length} 处代码，{idea.commits.length} 次迭代</summary>
    {idea.proof.map((p,i) => {
      const label = p.path + ' · 第 ' + p.line + ' 行';
      return <div className="xp-code" key={i}>
        {repo ? <a href={repo + '/blob/' + report.base + '/' + p.path.split('/').map(encodeURIComponent).join('/') + '#L' + p.line}
          target="_blank" rel="noreferrer">{label} ↗</a> : <span>{label}</span>}
        <SourceCode path={p.path} code={p.text}/></div>;
    })}
    {checked && <div className="xp-counter"><strong>核对反例</strong><TaskText text={checked.reason}/>
      {checked.context.map((p,i) => <div className="xp-code" key={i}>{p.path} · 第 {p.line} 行<SourceCode path={p.path} code={p.text}/></div>)}</div>}
    {report.history.filter(h => idea.commits.includes(h.sha)).map(h => <p key={h.sha} className="xp-commit">
      {repo ? <a href={repo+'/commit/'+h.sha} target="_blank" rel="noreferrer">{h.sha.slice(0,8)} ↗</a> : <code>{h.sha.slice(0,8)}</code>} {h.subject}
    </p>)}
    {report.signals.filter(s => idea.signals.includes(s.id)).map(s => <Source key={s.id} source={s}/>)}
  </details>;
}

function Respond({ idea, report, current, command, version, projectId, onDraft }: Props & {idea: ExplorationIdea}) {
  const [choice,choose] = useState<Choice>();
  const [reason,change] = useState('');
  const [pending,setPending] = useState(false);
  const [error,fail] = useState('');
  const [draft,write] = useState<string>();
  const [chatId,saveChat] = useState<string>();
  const decide = async (event:FormEvent) => {
    event.preventDefault();
    if (choice && reason.trim() && await command({action:'decide',reportId:report.id,ideaId:idea.id,choice,
      reason:reason.trim(),expectedVersion:version})) {choose(undefined);change('');}
  };
  const prepare = async () => {
    if (!draft?.trim() || !current || pending || draft.length > 4000) return;
    setPending(true);fail('');
    const source = location.hash;
    try {
      const id = chatId ?? (await chatApi.create(projectId)).id;
      saveChat(id);
      await cardApi.generate(id,draft.trim());
      if (source === location.hash) {
        onDraft();
        location.hash = shellLink('/chat/' + encodeURIComponent(id));
      }
    } catch (e) { fail(e instanceof Error ? e.message : '任务草稿生成失败。'); }
    finally {setPending(false);}
  };
  return <div className="xp-respond">
    {idea.decision && <p className="xp-record"><strong>{choices[idea.decision.choice]}</strong> · {idea.decision.reason}</p>}
    {current && !choice && draft === undefined && <div className="xp-actions">
      {idea.decision?.choice === 'adopt' && <button className="xp-primary" onClick={() => write(experiment(idea,report))}>起草任务</button>}
      {idea.decision?.choice==='adopt' && <Delegate seed={{origin:{kind:'exploration',reportId:report.id,ideaId:idea.id},
        projects:[projectId],objective:[idea.title,idea.recommendation].join('\n'),criterion:idea.measure}}/>}
      {(Object.keys(choices) as Choice[]).map(k => k !== idea.decision?.choice &&
        <button key={k} className={k === 'adopt' ? 'xp-primary' : ''} onClick={() => choose(k)}>{choices[k]}</button>)}
    </div>}
    {choice && <form onSubmit={e => void decide(e)}><label>{choices[choice]}的理由
      <textarea value={reason} rows={2} maxLength={600} required placeholder="写下判断依据，下轮探索会参考这次决定。"
        onChange={e => change(e.target.value)}/></label>
      <div className="xp-actions"><button className="xp-primary" disabled={!reason.trim() || !current}>记录决定</button>
        <button type="button" onClick={() => choose(undefined)}>取消</button><small>只记录，不派活</small></div>
    </form>}
    {draft !== undefined && <form onSubmit={e => { e.preventDefault(); void prepare(); }}>
      <label>核对任务草稿<textarea value={draft} rows={8} onChange={e => write(e.target.value)} maxLength={4000} required/></label>
      <p className="xp-note">确认后在新对话里生成任务卡，仍需手动确认才能开工。{draft.length} / 4000</p>
      <div className="xp-actions"><button disabled={!draft.trim() || draft.length > 4000 || !current || pending}
        className="xp-primary">{pending ? '正在整理…' : '生成任务卡'}</button>
        <button type="button" disabled={pending} onClick={() => {write(undefined);fail('');}}>取消</button></div>
      {error && <p role="alert">{error}</p>}
    </form>}
  </div>;
}

export function Report(props: Props) {
  const {report} = props;
  const dismissed = report.review?.filter(item => !item.keep) ?? [];
  const cases = report.ideas.reduce((count,idea) => count+idea.cases.length,0);
  return <>
    <div className="xp-summary">
      <div className="xp-meta"><strong>{report.employee}</strong><span>{time(report.createdAt)}</span>
        <span>{triggers[report.triggeredBy]}</span><code>{report.branch} · {report.base.slice(0,8)}</code>
        <button type="button" onClick={() => downloadReport(report)}>导出报告</button></div>
      <TaskText text={report.summary} />
      <div className="xp-steps">
        <span>{report.history.length} 条迭代</span><span>{report.signals.length} 份资料</span><span>{report.inspected.length} 个文件</span>
        {report.review && <span>{report.review.length} 项反证复核</span>}<span>{cases} 条待验用例</span>
      </div>
      {report.ideas.length === 0 && <p>本轮没有足够依据提出新的改动。</p>}
    </div>
    {dismissed.length > 0 && <details className="xp-dismissed"><summary>排除了 {dismissed.length} 个假设</summary>
      {dismissed.map(item => <div key={item.id} className="xp-counter">
        <strong>{item.title}</strong><TaskText text={item.reason} />
        {item.context.map((p,i) => <div key={i} className="xp-code">{p.path} · 第 {p.line} 行<SourceCode path={p.path} code={p.text}/></div>)}
      </div>)}</details>}
    {report.ideas.map((idea,i) => <article className="xp-idea" key={idea.id} aria-label={idea.title}>
      <div className="xp-ordinal"><span>{String(i+1).padStart(2,'0')}</span>{i===0 ? '优先建议' : '后续建议'}</div>
      <h2>{markdownText(idea.title)}</h2>
      <TaskText text={idea.problem} />
      <div className="xp-impact"><TaskText text={idea.impact}/></div>
      <Evidence idea={idea} report={report}/>
      <dl>
        <dt>建议怎么做</dt><dd><TaskText text={idea.recommendation} /></dd>
        <dt>还有哪些疑点</dt><dd><TaskText text={idea.uncertainty} /></dd>
        <dt>如何判断有效</dt><dd><TaskText text={idea.measure} /></dd>
      </dl>
      <details className="xp-tests">
        <summary>已准备 {idea.cases.length} 条验收用例 <small>待执行</small></summary>
        {idea.cases.map((c,index) => <div className="xp-case" key={index}>
          <div><small>输入与操作</small><TaskText text={c.input} /></div><div><small>期望结果</small><TaskText text={c.expected} /></div>
        </div>)}
      </details>
      <Respond {...props} idea={idea} />
    </article>)}
  </>;
}
