import { useEffect, useRef, useState } from 'react';
import { PracticePreparation, type PracticeCheckDecision, type GrowthLearningProposal } from '@starmeta-ai/contracts/rd/browser';
import { post, rd, RdApiError } from '../http';
import { TrialPanel } from './TrialPanel';

type Kind = PracticeCheckDecision['kind'];
type Props = { projectId: string; employeeId: string; item: GrowthLearningProposal; refresh: () => void };
const labels = { positive: '适用新题', negative: '相近反例', regression: '回归检查' };

export function PracticeChecks(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="gl-checks" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{props.item.signal === 'recurrence' ? '检查经验选得对不对，准备独立考题' : '对照修复前后的结果，准备独立考题'}</summary>
    {open && <CheckForm {...props} />}
  </details>;
}

function current(raw: unknown, target: Props) {
  const view = PracticePreparation.parse(raw);
  const { item } = target;
  if (view.employeeId !== target.employeeId || view.projectId !== target.projectId ||
      view.proposalId !== item.id || view.version !== item.version) throw new Error('检查范围已变化');
  const check = view.localRecall;
  if (check && (item.signal !== 'recurrence' ||
    !item.evidence.some(row => row.memoryId === check.memoryId && row.memoryRevision === check.revision) ||
    check.cases.length !== item.cases.filter(row => row.kind !== 'regression').length ||
    check.cases.some(row => item.cases[row.caseNumber - 1]?.kind !== row.kind))) throw new Error('练习或经验已变化');
  return view;
}

type Recall = NonNullable<PracticePreparation['localRecall']>;

function RecallPreview({ recall, item }: { recall: Recall; item: GrowthLearningProposal }) {
  const mismatches = recall.cases.filter(row => row.selected !== (row.kind === 'positive')).length;
  return <section aria-label="公开练习的本地检索" className="gl-recall">
    <div className="gl-line">
      <strong>经验 v{recall.revision} · 本地检索预览</strong>
      <span className={mismatches ? 'gl-attention' : 'gl-muted'}>{mismatches ? mismatches + ' 题需核对' : '这几题都选对了'}</span>
    </div>
    {recall.cases.map(row => {
      const positive = row.kind === 'positive';
      const result = positive ? row.selected ? '已选入' : '该选却漏选了' : row.selected ? '不适用，却选中了' : '已排除';
      return <div className="gl-case" key={row.caseNumber}>
        <div className="gl-line">
          <span>第 {row.caseNumber} 题 · {positive ? '适用题' : '排除题'}</span>
          <strong className={positive === row.selected ? 'gl-recall-ok' : 'gl-attention'}>{result}</strong>
        </div>
        <div className="gl-muted">{item.cases[row.caseNumber - 1]!.goal}</div>
      </div>;
    })}
    <p className="gl-muted">仅用公开题目查找这条经验，跳过回归题。不读取答案或封存题，不计入任务统计。真正开工时，还会参考文件路径和工作计划。</p>
  </section>;
}

function CheckForm(target: Props) {
  const { projectId, employeeId, item, refresh } = target;
  const { version, id: proposalId } = item;
  const path = '/api/employees/' + encodeURIComponent(employeeId) + '/growth/learning/' + encodeURIComponent(proposalId) + '/preparation';
  const [view, show] = useState<PracticePreparation>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [notice, report] = useState('');
  const [kind, choose] = useState<Kind>('positive');
  const [goal, setGoal] = useState('');
  const [expected, setExpected] = useState('');
  const [reload, retry] = useState(0);
  const mounted = useRef(false);
  const lock = useRef(false);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    const { signal } = controller;
    const query = new URLSearchParams({ projectId, expectedVersion: String(version) });
    fail('');
    void rd(path + '?' + query, { signal }).then(raw => {
      if (!signal.aborted) show(current(raw, { projectId, employeeId, item, refresh }));
    }).catch(problem => {
      if (signal.aborted) return;
      fail('无法读取检查准备情况，请重新核对。');
      if (problem instanceof RdApiError && [401, 403, 404, 409].includes(problem.status)) refresh();
    });
    return () => { mounted.current = false; controller.abort(); };
  }, [path, projectId, employeeId, item, version, reload, refresh]);

  function reset() { setGoal(''); setExpected(''); }
  const selected = view?.slots.find(row => row.kind === kind);
  async function submit(action: 'seal' | 'withdraw') {
    if (!selected || lock.current) return;
    const base = { projectId, expectedVersion: version, kind, expectedRevision: selected.revision };
    const decision: PracticeCheckDecision = action === 'seal' ? { ...base, action, goal: goal.trim(), expected: expected.trim() } : { ...base, action };
    lock.current = true;
    setBusy(true);
    fail('');
    report('');
    try {
      const view = current(await post(path, decision), target);
      if (!mounted.current) return;
      show(view);
      reset();
      const slot = view.slots.find(entry => entry.kind === kind)!;
      report(slot.revision !== selected.revision + 1 ? '记录已有更新，已刷新状态。' :
        slot.sealed ? '已封存，仅供独立检查。' : '已撤下这道题。');
    } catch (problem) {
      if (!mounted.current) return;
      if (problem instanceof RdApiError && [401, 403, 404, 409].includes(problem.status)) {
        reset();
        show(undefined);
        retry(previous => previous + 1);
        refresh();
        report('权限或版本已变化，请重新核对。');
      } else fail(problem instanceof RdApiError && problem.status === 400 ? problem.message : '保存未确认，请重试。');
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return <>
    {view && selected && <>
      {view.localRecall ? <RecallPreview recall={view.localRecall} item={item} /> : <>
        <p className="gl-muted">这里只比较同一主任务下的两次不同提交。起始版本、计划和验收条件都要相同。下方是当时的结果，这次没有重跑。</p>
        {view.pairs.length ? <ul>{view.pairs.map(pair => <li key={pair.taskId}>
          <strong>{pair.taskPublicNumber}</strong> · 基线 {pair.baseSha.slice(0, 10)} · 计划 {pair.planVersionId}
          <div>失败 {pair.failed.commitSha.slice(0, 10)} → 修复 {pair.repaired.commitSha.slice(0, 10)}</div>
        </li>)}</ul> : <p>还缺少能对照的独立验证记录。请补齐失败版和修复版的验证结果。</p>}
      </>}
      <p className="gl-muted">每类可封存一道新题。请隐去敏感信息，避开公开练习及来源相同的任务。系统单独保存题目和预期答案，页面只显示状态。员工和生成练习建议的程序都看不到原文。</p>
      <form className="gl-editor" aria-label="封存独立检查" autoComplete="off" onSubmit={event => { event.preventDefault(); void submit('seal'); }}>
        <select aria-label="封存题类型" value={kind} disabled={busy}
          onChange={event => { choose(event.target.value as Kind); reset(); report(''); fail(''); }}>
          {view.slots.map(slot => <option value={slot.kind} key={slot.kind}>{labels[slot.kind]} · {slot.sealed ? '已封存' : '待补充'}</option>)}
        </select>
        {selected.sealed && <p>当前为第 {selected.revision} 版，重新封存会替换本类检查题。</p>}
        <label>独立任务<textarea autoComplete="off" rows={2} required maxLength={300} disabled={busy}
          value={goal} onChange={event => setGoal(event.target.value)} /></label>
        <label>验收依据<textarea autoComplete="off" rows={2} required maxLength={300} disabled={busy}
          value={expected} onChange={event => setExpected(event.target.value)} /></label>
        <div className="gl-actions">
          <button type="submit" className="gl-primary" disabled={busy || !goal.trim() || !expected.trim()}>{selected.sealed ? '替换并封存' : '封存检查题'}</button>
          {selected.sealed && <button type="button" disabled={busy} onClick={() => void submit('withdraw')}>撤下本题</button>}
        </div>
      </form>
      <TrialPanel key={JSON.stringify([projectId, employeeId, proposalId, version, view.slots])}
        projectId={projectId} employeeId={employeeId} proposalId={proposalId} version={version} refresh={refresh} />
    </>}
    {!view && !error && <p role="status">正在读取检查准备情况…</p>}
    {error && <div role="alert">{error} {!view && <button type="button" onClick={() => retry(value => value + 1)}>重试</button>}</div>}
    {notice && <p role="status">{notice}</p>}
  </>;
}
