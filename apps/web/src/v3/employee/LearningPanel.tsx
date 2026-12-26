import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  GrowthLearningPage, type GrowthLearningDecision, type GrowthLearningDraft,
  type GrowthLearningEvidence, type GrowthLearningProposal,
} from '@starmeta-ai/contracts/rd/browser';
import { post, rd, RdApiError } from '../http';
import type { V3Employee } from '../types';
import { readyForProject } from './assignments';
import { LearningEditor } from './LearningEditor';
import { PracticeChecks } from './PracticeChecks';
import './growth-learning.css';

type Link = (source: GrowthLearningEvidence) => string;
type Target = { projectId: string; employeeId: string };
type Action = Exclude<GrowthLearningDecision['action'], 'edit'> | GrowthLearningDraft;
const states = { draft: '待评审', ready: '待练习', dismissed: '已搁置' };
const priorities = { urgent: '优先处理', high: '重点关注', normal: '建议复核' };
const caseLabels = { positive: '适用题', negative: '排除题', regression: '回归题' };
const labels = { rejected: '审阅退回', failed: '验证失败', false_pass: '误放行', accepted: '后续通过审阅', passed: '后续验证通过', control: '其他主工作项对照' };
const outcomes = { edit: '修改已保存，请重新确认。', ready: '已标为待练习，员工配置保持不变。', dismiss: '已搁置，可重新评审。', reopen: '已回到待评审。' };
const date = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });

function parsePage(raw: unknown, target: Target) {
  const page = GrowthLearningPage.parse(raw);
  if (page.projectId !== target.projectId || page.employeeId !== target.employeeId) throw new Error('成长提案与当前范围不一致');
  return page;
}

export function LearningPanel({ employee, projects, link }: {
  employee: V3Employee; projects: readonly { id: string; name: string }[]; link: Link;
}) {
  const [selected, select] = useState('');
  const available = projects.filter(project => readyForProject(employee, project.id));
  const project = available.find(entry => entry.id === selected) ?? available[0];
  if (!project) return null;
  return <section className="growth-learning" aria-label="工作方法与练习">
    <header className="gl-line">
      <h3>工作方法与练习</h3>
      {available.length === 1 ? <span className="gl-muted">{project.name}</span> :
        <select aria-label="查看成长提案的项目" value={project.id} onChange={event => select(event.target.value)}>
          {available.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>}
    </header>
    <ReviewList key={JSON.stringify([employee.id, employee.version, project.id])} employeeId={employee.id} projectId={project.id} link={link} />
  </section>;
}

function ReviewList({ projectId, employeeId, link }: Target & { link: Link }) {
  const path = '/api/employees/' + encodeURIComponent(employeeId) + '/growth/learning';
  const [page, show] = useState<GrowthLearningPage>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [expanded, expand] = useState<string>();
  const [editing, edit] = useState<string>();
  const request = useRef<AbortController | undefined>(undefined);
  const saving = useRef(false);
  const load = useCallback(async () => {
    if (saving.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setError('');
    try {
      const raw = await rd(path + '?' + new URLSearchParams({ projectId }), { signal });
      if (signal.aborted) return;
      const next = parsePage(raw, { employeeId, projectId });
      show(next);
      if (!next.canManage) edit(undefined);
    } catch (problem) {
      if (signal.aborted) return;
      show(undefined);
      edit(undefined);
      setError(problem instanceof RdApiError && [401, 403, 404].includes(problem.status)
        ? '当前无法查看这个项目的成长提案。' : '暂时无法读取提案，请重试。');
    }
  }, [path, employeeId, projectId]);
  useEffect(() => {
    void load();
    function refresh() { void load(); }
    window.addEventListener('focus', refresh);
    return () => { window.removeEventListener('focus', refresh); request.current?.abort(); };
  }, [load]);

  async function decide(item: GrowthLearningProposal, action: Action) {
    if (saving.current || !page?.canManage) return;
    saving.current = true;
    setBusy(true);
    setNotice('');
    setError('');
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const base = { projectId, expectedVersion: item.version };
    const body: GrowthLearningDecision = typeof action === 'string' ? { ...base, action } : { ...base, action: 'edit', ...action };
    let reload = false;
    try {
      const raw = await post(path + '/' + encodeURIComponent(item.id), body);
      if (controller.signal.aborted) return;
      const next = parsePage(raw, { employeeId, projectId });
      show(next);
      edit(undefined);
      const updated = next.items.find(row => row.id === item.id);
      setNotice(updated?.version === item.version + 1 ? outcomes[body.action] : '提案或来源已变化，请按最新内容重新核对。');
    } catch (problem) {
      if (controller.signal.aborted) return;
      if (problem instanceof RdApiError && [401, 403, 404, 409].includes(problem.status)) {
        show(undefined);
        edit(undefined);
        setNotice('权限、证据或版本已变化，已重新读取提案。');
        reload = true;
      } else {
        setError(problem instanceof RdApiError && problem.status === 400 ? problem.message : '未确认保存结果，请重试。');
      }
    } finally {
      saving.current = false;
      if (!controller.signal.aborted) {
        setBusy(false);
        if (reload) void load();
      }
    }
  }

  return <>
    <p className="gl-muted">从近 30 天新建的主工作项中查找返工、验证失败和误放行。提案仅供评审和练习准备，不会自动执行或更改员工配置。</p>
    {notice && <p role="status">{notice}</p>}
    {!page && (error ? <div role="alert">{error} <button type="button" onClick={() => void load()}>重新读取</button></div>
      : <p role="status">正在核对来源…</p>)}
    {page && <>
      {!page.items.length && <div className="gl-empty">暂无足够的退回、验证失败或误放行记录可生成提案。</div>}
      {!page.canManage && !!page.items.length && <p className="gl-muted">可查看提案，编辑和确认由项目负责人操作。</p>}
      {page.items.map(item => <Proposal key={item.id} item={item} link={link} busy={busy} canManage={page.canManage}
        projectId={projectId} employeeId={employeeId} refresh={load}
        expanded={item.id === expanded} toggle={() => { expand(item.id === expanded ? undefined : item.id); setNotice(''); setError(''); }}
        editing={editing === item.id + ':' + item.version} edit={value => { edit(value ? item.id + ':' + item.version : undefined); setError(''); setNotice(''); }}
        decide={action => void decide(item, action)} />)}
      {page.truncated && <p className="gl-muted">仅展示本次可核对的部分记录，未展示的记录不代表没有问题。</p>}
      {error && <p role="alert">{error}</p>}
    </>}
  </>;
}

function Proposal({ item, link, employeeId, projectId, refresh, expanded, toggle, canManage, busy, editing, edit, decide }: {
  item: GrowthLearningProposal; link: Link; expanded: boolean; toggle: () => void; canManage: boolean;
  refresh: () => void;
  busy: boolean; editing: boolean; edit: (value: boolean) => void; decide: (value: Action) => void;
} & Target) {
  const id = useId();
  const method = item.method;
  return <article className="gl-proposal">
    <button type="button" className="gl-title" aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={toggle} disabled={busy}>
      <span className="gl-line"><strong>{item.title}</strong><span className={'gl-state ' + item.state}>{states[item.state]}</span></span>
      <span className="gl-muted"><span className={'gl-priority ' + item.priority}>{priorities[item.priority]}</span>
        {' · '}{item.taskCount} 个主工作项 · {item.resolvedCount} 个后续通过 · {item.cases.length} 道练习</span>
    </button>
    {expanded && <div className="gl-content" id={id}>
      <p className="gl-muted">提案第 {item.version} 版 · 最近发现于 <time dateTime={item.lastSeenAt}>{date.format(new Date(item.lastSeenAt))}</time></p>
      <p>人工补救 {item.remediationMinutes === null ? '耗时未记录' :
        `已记录 ${item.remediationMinutes} 分钟，覆盖 ${item.remediationTaskCount}/${item.taskCount} 个主工作项`}</p>
      {item.changed && <p className="gl-attention">来源或员工配置有变，原决定已失效。请复核新草稿。</p>}
      <details className="gl-evidence">
        <summary>查看来源与后续结果（{item.evidence.length}）</summary>
        <ul>{item.evidence.map(source => <li key={JSON.stringify([source.kind, source.taskId, source.sourceId])}>
          <div><a href={link(source)}>{source.taskPublicNumber}</a>{source.deliveryVersion !== null && ' · 交付 v' + source.deliveryVersion}
            {' · '}{labels[source.kind]}{' · '}<time dateTime={source.at}>{date.format(new Date(source.at))}</time></div>
          {source.summary}
          {source.memoryRevision && <small>经验 {source.memoryId} · 第 {source.memoryRevision} 版</small>}
          {source.employeeRevisionId && <small>员工修订 {source.employeeRevisionId}</small>}
          {source.commitSha && <small>计划 {source.planVersionId} · 基线 {source.baseSha?.slice(0, 10)} → 候选 {source.commitSha.slice(0, 10)}</small>}
        </li>)}</ul>
      </details>
      {editing && canManage ? <LearningEditor draft={item} save={decide} cancel={() => edit(false)} busy={busy} /> : <>
        <div className="gl-conditions">
          <div><strong>适用条件</strong><p>{method.trigger}</p></div>
          <div><strong>排除条件</strong><p>{method.exclude}</p></div>
        </div>
        <div className="gl-steps"><strong>停止条件</strong><p>{method.stopWhen}</p></div>
        <div className="gl-steps"><strong>操作步骤</strong><ol>{method.steps.map((step, i) => <li key={i}>{step}</li>)}</ol></div>
        <div className="gl-steps"><strong>检查项</strong><ul>{method.checks.map((check, i) => <li key={i}>{check}</li>)}</ul></div>
        <details className="gl-cases">
          <summary>预览练习与预期结果（{item.cases.length}）</summary>
          {item.cases.map((entry, i) => <div key={i} className="gl-case">
            <strong>{i + 1} · {caseLabels[entry.kind]}</strong>
            <p>{entry.goal}</p><p className="gl-muted">预期结果 · {entry.expected}</p>
          </div>)}
        </details>
        {canManage && item.state === 'ready' && <PracticeChecks key={item.version} projectId={projectId} employeeId={employeeId}
          proposalId={item.id} version={item.version} refresh={refresh} />}
        {canManage && <div className="gl-actions">
          {item.state === 'draft' && <button type="button" className="gl-primary" disabled={busy} onClick={() => decide('ready')}>标为待练习</button>}
          {item.state === 'dismissed' ? <button type="button" disabled={busy} onClick={() => decide('reopen')}>重新评审</button> : <>
            <button type="button" disabled={busy} onClick={() => edit(true)}>编辑方法与练习</button>
            <button type="button" disabled={busy} onClick={() => decide('dismiss')}>搁置</button>
          </>}
        </div>}
      </>}
    </div>}
  </article>;
}
