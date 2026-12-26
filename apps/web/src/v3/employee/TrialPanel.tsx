import { useCallback, useEffect, useRef, useState } from 'react';
import { GrowthTrialPage, TrialCheck, TRIAL_LIMITS, type GrowthTrialAction } from '@starmeta-ai/contracts/rd/browser';
import { post, rd, RdApiError } from '../http';
import { TrialCoverage, TrialDesign, TrialHistory, TrialObservation } from './TrialResults';

type Props = { projectId: string; employeeId: string; proposalId: string; version: number; refresh: () => void };
type Choice<T> = T extends GrowthTrialAction ? Omit<T, 'projectId' | 'expectedVersion' | 'token'> : never;
type Send = (choice: Choice<GrowthTrialAction>) => Promise<boolean>;
type FormProps = { view: GrowthTrialPage; send: Send; busy: boolean };
type Budget = Extract<GrowthTrialAction, { action: 'start' }>['budgetSeconds'];
type Percent = Extract<GrowthTrialAction, { action: 'observe' }>['percent'];
const blocked: Record<NonNullable<GrowthTrialPage['blocked']>, string> = {
  disabled: '当前环境已停用影子试验。', checks: '请先在上方分别封存适用新题、相近反例和回归检查。',
  spent: '已用过的封存题不能再次计分。下次请换一组来源独立的新题。', unavailable: '独立验证沙箱不可用，请恢复后刷新。',
  capacity: '验证名额不足或仍有沙箱待清理，请稍后刷新。', running: '这位员工已有试验在运行。',
  retry: '可按原时间预算重试一次，三组都将使用原候选和原封存题重跑。', limit: '同一方案的重试次数已用完。',
  source: '候选在公开练习中的表现已下降，请先复核草稿。',
};
const kinds = new Map<string, TrialCheck['kind']>([
  ['适用', 'positive'], ['反例', 'negative'], ['回归选入', 'keep_selected'], ['回归跳过', 'keep_excluded'], ['边界', 'boundary'],
]);

function Supplement({ view, send, busy }: FormProps) {
  const [raw, setRaw] = useState('');
  const [error, setError] = useState('');
  async function seal(clear = false) {
    const checks: TrialCheck[] = [];
    if (!clear) {
      for (const [i, line] of raw.split('\n').entries()) {
        if (!line.trim()) continue;
        const [name, family, ...parts] = line.split(/[|｜]/u);
        const row = TrialCheck.safeParse({ kind: kinds.get(name!.trim()), family, goal: parts.join('|') });
        if (!row.success) return setError(`第 ${i + 1} 行格式有误。请核对类别、来源编号（最多 64 字）和任务（最多 300 字）。`);
        checks.push(row.data);
      }
      if (!checks.length || checks.length > TRIAL_LIMITS.maxAdditional) return setError(`每批需填写 1 至 ${TRIAL_LIMITS.maxAdditional} 题。`);
    }
    setError('');
    if (await send({ action: 'seal', checks })) setRaw('');
  }
  return <details>
    <summary>补充封存题（已封存 {view.additional} 题）</summary>
    <form className="gl-editor" aria-label="补充封存题" autoComplete="off" onSubmit={e => { e.preventDefault(); void seal(); }}>
      <p>每行一题，类别可填适用、反例、回归选入、回归跳过、边界。边界题在无选入资格时应跳过。上方的回归检查以保持原版选择为准。</p>
      <p className="gl-muted">同一来源只取一题，使用脱敏编号与任务。每次替换整批，最多 {TRIAL_LIMITS.maxAdditional} 题。保存后不再显示原文。</p>
      <label>类别 | 来源编号 | 独立任务<textarea autoComplete="off" spellCheck={false} disabled={busy} rows={4} maxLength={18000}
        value={raw} onChange={e => { setRaw(e.target.value); setError(''); }} placeholder="适用 | A01 | 请输入独立任务" /></label>
      {error && <p role="alert">{error}</p>}
      <div className="gl-actions">
        <button type="submit" disabled={busy || !raw.trim()}>{view.additional ? '替换整批补充题' : '封存补充题'}</button>
        {!!view.additional && <button type="button" disabled={busy} onClick={() => void seal(true)}>撤下整批补充题</button>}
      </div>
    </form>
  </details>;
}

function RunControls({ view, busy, send }: FormProps) {
  const [seconds, budget] = useState<Budget>(120);
  const [confirmed, confirm] = useState(false);
  const latest = view.runs[0];
  if (latest?.state === 'running') return <div className="gl-actions">
    <button type="button" disabled={busy} onClick={() => void send({ action: 'cancel', runId: latest.id })}>取消试验</button>
  </div>;
  if (view.blocked) return <>
    <p className="gl-muted">{blocked[view.blocked]}</p>
    {view.blocked === 'retry' && latest?.state === 'failed' && <div className="gl-actions">
      <button type="button" disabled={busy} onClick={() => void send({ action: 'retry', runId: latest.id })}>重试三组对照</button>
    </div>}
  </>;
  return <>
    <label className="gl-confirm"><input type="checkbox" disabled={busy} checked={confirmed} onChange={e => confirm(e.target.checked)} />
      我已核对来源独立，与公开练习无重复，同意消耗本批封存题。</label>
    <div className="gl-actions">
      <select aria-label="试验时间预算" value={seconds} disabled={busy} onChange={e => budget(Number(e.target.value) as Budget)}>
        {[60, 120, 180].map(n => <option key={n} value={n}>限时 {n} 秒</option>)}
      </select>
      <button type="button" className="gl-primary" disabled={busy || !confirmed}
        onClick={() => void send({ action: 'start', independent: true, budgetSeconds: seconds })}>启动三组对照</button>
    </div>
  </>;
}

function ObservationControls({ view, busy, send }: FormProps) {
  const [percent, choose] = useState<Percent>(10);
  const { eligible, observation } = view;
  if (!eligible && !observation) return null;
  return <>
    <h4>影子观察</h4>
    <p className="gl-muted">只比较授权后新任务的选入差异，最多 {TRIAL_LIMITS.observationDays} 天、{TRIAL_LIMITS.maxObservations} 项。刷新时统计，不切换线上版本。</p>
    {observation && <TrialObservation value={observation} />}
    <div className="gl-actions">
      {observation?.state === 'watching' ?
        <button type="button" disabled={busy} onClick={() => void send({ action: 'stop', runId: observation.runId })}>停止观察</button> :
        eligible && <>
          <select aria-label="观察抽样比例" disabled={busy} value={percent} onChange={e => choose(Number(e.target.value) as Percent)}>
            {[10, 25, 50, 100].map(n => <option key={n} value={n}>抽样 {n}%</option>)}
          </select>
          <button className="gl-primary" type="button" disabled={busy} onClick={() => void send({ action: 'observe', runId: eligible, percent })}>授权只读观察</button>
        </>}
    </div>
  </>;
}

function TrialForm({ projectId, employeeId, proposalId, version, refresh }: Props) {
  const path = '/api/employees/' + encodeURIComponent(employeeId) + '/growth/learning/' + encodeURIComponent(proposalId) + '/trials';
  const [view, show] = useState<GrowthTrialPage>();
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const read = useRef<AbortController | undefined>(undefined);
  const mounted = useRef(false);

  const accept = useCallback((raw: unknown) => {
    const result = GrowthTrialPage.parse(raw);
    if (result.employeeId !== employeeId || result.proposalId !== proposalId || result.projectId !== projectId || result.version !== version) {
      throw new Error('试验范围已变化');
    }
    show(result);
    fail('');
  }, [employeeId, proposalId, projectId, version]);

  const handle = useCallback((e: unknown, writing: boolean) => {
    if (e instanceof RdApiError && [401, 403, 404, 409].includes(e.status)) {
      show(undefined);
      fail('权限或版本已变化，请重新核对。');
      refresh();
    } else if (writing && e instanceof RdApiError && e.status === 400) {
      fail('请核对格式和来源，移除敏感信息、已公开或用过的题目。');
    } else {
      if (!writing) show(undefined);
      fail(writing ? '操作结果未确认，请刷新或重试。' : '无法读取试验状态，请刷新。');
    }
  }, [refresh]);

  const load = useCallback(async () => {
    if (pending.current) return;
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    const { signal } = controller;
    try {
      const query = new URLSearchParams({ projectId, expectedVersion: String(version) });
      const result = await rd(path + '?' + query, { signal });
      if (!signal.aborted) accept(result);
    } catch (e) { if (!signal.aborted) handle(e, false); }
  }, [accept, handle, path, projectId, version]);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { read.current?.abort(); mounted.current = false; };
  }, [load]);
  useEffect(() => {
    if (busy || view?.blocked !== 'running') return;
    const timer = window.setTimeout(() => void load(), 1800);
    return () => window.clearTimeout(timer);
  }, [busy, view, load]);

  const send: Send = async choice => {
    if (!view || pending.current) return false;
    const body: GrowthTrialAction = { ...choice, projectId, expectedVersion: version, token: view.token };
    pending.current = true;
    read.current?.abort();
    setBusy(true);
    fail('');
    try {
      const result = await post(path, body);
      if (!mounted.current) return false;
      accept(result);
      return true;
    } catch (e) {
      if (mounted.current) handle(e, true);
      return false;
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return <section aria-label="影子试验详情">
    {!view && !error && <p role="status">正在读取试验状态…</p>}
    {view && <>
      <TrialDesign view={view} />
      <h4>独立封存题</h4>
      <TrialCoverage groups={view.groups} />
      {view.blocked !== 'running' && view.blocked !== 'disabled' && view.observation?.state !== 'watching' &&
        <Supplement view={view} send={send} busy={busy} />}
      <RunControls key={view.token} view={view} send={send} busy={busy} />
      <TrialHistory runs={view.runs} />
      <ObservationControls view={view} send={send} busy={busy} />
    </>}
    {error && <div role="alert">{error}</div>}
    <div className="gl-actions">
      <button type="button" disabled={busy} onClick={() => void load()}>刷新试验状态</button>
    </div>
  </section>;
}

export function TrialPanel(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="gl-trials" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>影子试验 · 比较方法选入</summary>
    {open && <TrialForm {...props} />}
  </details>;
}
