import { useEffect, useRef, useState } from 'react';
import { PracticePreparation, type PracticeCheckDecision } from '@starmeta-ai/contracts/rd/browser';
import { post, rd, RdApiError } from '../http';

type Kind = PracticeCheckDecision['kind'];
type Props = { projectId: string; employeeId: string; proposalId: string; version: number; refresh: () => void };
const labels = { positive: '适用新题', negative: '相近反例', regression: '回归检查' };

export function PracticeChecks(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="gl-checks" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>配对回放与封存检查</summary>
    {open && <CheckForm {...props} />}
  </details>;
}

function current(raw: unknown, target: Props) {
  const view = PracticePreparation.parse(raw);
  if (view.employeeId !== target.employeeId || view.projectId !== target.projectId ||
      view.proposalId !== target.proposalId || view.version !== target.version) throw new Error('检查范围已变化');
  return view;
}

function CheckForm(target: Props) {
  const { projectId, employeeId, version, proposalId, refresh } = target;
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
      if (!signal.aborted) show(current(raw, { projectId, employeeId, version, proposalId, refresh }));
    }).catch(problem => {
      if (signal.aborted) return;
      fail('无法读取检查准备情况，请重新核对。');
      if (problem instanceof RdApiError && [401, 403, 404, 409].includes(problem.status)) refresh();
    });
    return () => { mounted.current = false; controller.abort(); };
  }, [path, projectId, employeeId, proposalId, version, reload, refresh]);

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
      <p className="gl-muted">只配对同一主工作项、基线、计划和验收项下的两个不同提交。以下为历史验证记录，尚未重新运行。</p>
      {view.pairs.length ? <ul>{view.pairs.map(pair => <li key={pair.taskId}>
        <strong>{pair.taskPublicNumber}</strong> · 基线 {pair.baseSha.slice(0, 10)} · 计划 {pair.planVersionId}
        <div>失败 {pair.failed.commitSha.slice(0, 10)} → 修复 {pair.repaired.commitSha.slice(0, 10)}</div>
      </li>)}</ul> : <p>暂无可配对的独立验证记录。需补齐失败版和修复版的验证回执。</p>}
      <p className="gl-muted">每类可封存一道新题。请使用脱敏材料，避开已公开的练习和同源任务。题目与预期单独保存在控制库，保存后页面只显示状态，员工和提案生成器均看不到原文。</p>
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
    </>}
    {!view && !error && <p role="status">正在核对配对依据…</p>}
    {error && <div role="alert">{error} {!view && <button type="button" onClick={() => retry(value => value + 1)}>重试</button>}</div>}
    {notice && <p role="status">{notice}</p>}
  </>;
}
