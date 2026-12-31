import { useEffect, useState } from 'react';
import { DEFAULT_PERSONAL_LIMITS, PersonalLimits, type PersonalBudgetView, type TaskBudgetView } from '@starmeta-ai/contracts/rd/browser';
import type { V3Session } from '../types';
import { api } from '../api';
import { Dialog } from '../ui';
import { RdApiError } from '../http';
import './work-budget.css';

const minute = 60_000;
const hour = 60 * minute;
type View = PersonalBudgetView | TaskBudgetView;
type Employee = { id: string; name: string };
type Props = { employees?: Employee[]; taskId?: string; onSaved?: () => void; projectLimit?: number };
function time(ms: number) {
  if (ms > 0 && ms < minute) return '不足 1 分钟';
  const h = Math.floor(ms / hour);
  const m = Math.floor((ms % hour) / minute);
  return [h && h + ' 小时', (m || !h) && m + ' 分钟'].filter(Boolean).join(' ');
}
const message = (e: unknown) => e instanceof RdApiError ? e.message : '未能核实预算，请重新读取。';

export function TaskBudget({ session, onSaved, className = 'btn sm' }: {
  session: V3Session; onSaved: () => void; className?: string;
}) {
  const [open, set] = useState(false);
  const { task, p1Features } = session;
  if ((p1Features && !p1Features.canEditBudget) || task.archivedAt || task.groupDissolvedAt || task.deletedAt ||
    ['review', 'cancelled', 'done'].includes(task.state)) return null;
  return <>
    <button type="button" className={className} onClick={() => set(true)}>调整预算</button>
    {open && <Dialog title={'调整预算 · ' + task.publicNumber} open onClose={() => set(false)} size="md">
      <WorkBudget taskId={task.id} onSaved={onSaved} />
    </Dialog>}
  </>;
}

export function WorkBudget(props: Props) {
  const { taskId } = props;
  const [view, setView] = useState<View>();
  const [attempt, load] = useState(0);
  const [error, fail] = useState('');
  useEffect(() => {
    const c = new AbortController();
    const read = taskId ? api.taskBudget(taskId, c.signal) : api.personalBudget(c.signal);
    void read.then(v => { if (!c.signal.aborted) setView(v); })
      .catch(e => { if (!c.signal.aborted) fail(message(e)); });
    return () => c.abort();
  }, [taskId, attempt]);
  const reload = () => { fail(''); setView(undefined); load(n => n + 1); };
  if (!view) return <div className="work-budget">{error
    ? <p role="alert">{error} <button className="btn sm" type="button" onClick={reload}>重新读取</button></p>
    : <p role="status">正在读取预算…</p>}</div>;
  return <BudgetEditor {...props} view={view} reload={reload} update={setView} />;
}

const fields = [
  { key: 'weeklyWallMs', name: '每名员工每周工时', unit: '小时', step: hour, max: 168, help: '按近 7 天更新的工作项累计' },
  { key: 'maxConcurrentWorkItems', name: '每名员工并发工作项', unit: '个', step: 1, max: 20, help: '计入排队、理解、执行和验证中的工作项' },
  { key: 'maxWallMs', name: '单个工作项总时长', unit: '分钟', step: minute, max: 10080, help: '重试和返工累计计时' },
  { key: 'attemptTimeoutMs', name: '单次执行超时', unit: '分钟', step: minute, max: 60, help: '理解需求和执行分别计时，可设 1 至 60 分钟' },
] as const;
type Field = typeof fields[number]['key'];

function BudgetEditor({ view, update, reload, onSaved, employees = [], projectLimit }: Props & {
  view: View; update: (v: View) => void; reload: () => void;
}) {
  const own = 'limits' in view;
  const current = own ? view.limits : { ...DEFAULT_PERSONAL_LIMITS, maxWallMs: view.maxWallMs, attemptTimeoutMs: view.attemptTimeoutMs };
  const [draft, set] = useState<PersonalLimits>(current);
  const [confirm, check] = useState(false);
  const [busy, lock] = useState(false);
  const [notice, notify] = useState('');
  const [error, fail] = useState('');
  const available = own ? fields : fields.slice(2);
  const first = own && !view.version;
  const touched = available.filter(f => first || current[f.key] !== draft[f.key]);
  const reason = !own && view.reason;
  const timeout = view.runtimeTimeoutMs;
  const fromPlatform = '平台默认' + (timeout ? '（' + time(timeout) + '）' : '');
  const format = (limits: PersonalLimits, k: Field) => {
    const n = limits[k];
    return n === null ? fromPlatform : k === 'maxConcurrentWorkItems' ? n + ' 个' : time(n);
  };
  const remaining = draft.maxWallMs - (own ? 0 : view.spentMs);
  const change = (limits: PersonalLimits) => { set(limits); fail(''); notify(''); check(false); };
  const valid = PersonalLimits.safeParse(draft).success && remaining > 0;
  const save = async () => {
    if (busy || !valid || !confirm || reason) return;
    lock(true);
    try {
      const after = own ? await api.savePersonalBudget(view.version, draft)
        : await api.saveTaskBudget(view.id, view.version, { maxWallMs: draft.maxWallMs, attemptTimeoutMs: draft.attemptTimeoutMs });
      update(after);
      notify(own ? '已保存。新工作项将使用这份预算。' : '已保存。下次执行将使用新预算，未自动重试。');
      onSaved?.();
    } catch (e) { fail(message(e)); }
    finally { lock(false); check(false); }
  };
  return <div className="work-budget">
    <section className="wb-card">
      {own ? <><h3>我的执行预算</h3>
        <p>{first ? '首次保存后，派活和重试都会检查我的工时和并发上限。' : '派活和重试会检查我的工时和并发上限。'}已有任务的时长可在任务群内单独调整。</p></> :
        <><strong>仅调整当前工作项</strong>
          <p>累计已用 {time(view.spentMs)}，{remaining > 0 ? '调整后剩余 ' + time(remaining) : '总时长必须大于已用时长'}。
            {view.active && '正在执行的步骤沿用原计时，结算后计入累计时长。'}保存不会自动重试。</p></>}
      {reason && <p role="status">{reason}</p>}
      {confirm ? <div className="wb-confirm" aria-live="polite"><h4>确认调整以下预算</h4>
        {touched.map(f => <div className="wb-row" key={f.key}><b>{f.name}</b><span>{current[f.key] !== draft[f.key] && format(current, f.key) + ' → '}<strong>{format(draft, f.key)}</strong></span></div>)}
      </div> : available.map(({ key, name, unit, step, max, help }) => {
        const value = draft[key];
        const inherited = value === null;
        const count = inherited ? null : value / step;
        const invalid = count !== null && (!Number.isInteger(count) || count < 1 || count > max || key === 'maxWallMs' && remaining <= 0);
        return <div key={key} className="wb-row">
          <div><b>{name}</b><small>{help}</small></div>
          <div className="wb-value">
            {key === 'attemptTimeoutMs' && <label className="wb-follow"><input type="checkbox" checked={inherited}
              disabled={!!reason || busy} onChange={e => change({ ...draft, attemptTimeoutMs: e.target.checked ? null :
                Math.min(60, Math.max(1, Math.ceil((timeout ?? 5 * minute) / minute))) * minute })} />跟随平台默认</label>}
            <label className="wb-input"><input aria-label={name} type="number" inputMode="numeric" min={1} max={max} step={1}
              aria-invalid={invalid} disabled={inherited || !!reason || busy} placeholder={inherited ? '默认' : ''}
              value={inherited ? (timeout ? Number((timeout / minute).toFixed(2)) : '') : count || ''} onChange={e => change({ ...draft, [key]: Number(e.target.value) * step })} />
              <span>{unit}</span></label>
            {invalid && <small role="alert">{key === 'maxWallMs' && remaining <= 0 && !own ? '总时长须大于已用时长' : '请输入 1 至 ' + max + ' 的整数'}</small>}
          </div>
        </div>;
      })}
      <p className="wb-note">{draft.attemptTimeoutMs === null && '自动修复岗位的执行阶段可能有单独的平台时限。'}每次执行还受剩余总时长和沙箱存活时间限制。{own ? '项目并发限制仍然生效。' : '已用时长、费用和重试次数保留。'}</p>
      {error && <p role="alert">{error} <button className="btn sm" type="button" onClick={reload}>重新读取</button></p>}
      {notice && <p role="status" className="wb-saved">{notice}</p>}
      {!reason && <div className="wb-actions">
        {own && !confirm && <button type="button" className="btn sm" onClick={() => change(DEFAULT_PERSONAL_LIMITS)}>恢复默认值</button>}
        <div className="wb-spacer"/>
        {confirm ? <>
          <button type="button" className="btn sm" disabled={busy} onClick={() => check(false)}>返回修改</button>
          <button type="button" className="btn sm ink" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '确认保存'}</button></> :
          <button type="button" className="btn sm ink" disabled={!valid || !touched.length || busy} onClick={() => check(true)}>保存预算</button>}
      </div>}
    </section>
    {own && <section className="wb-card">
      <h3>我的近 7 天用量</h3>
      <p>按员工分别计算，运行中的时间在本轮结束时结算。{projectLimit ? '单个项目最多同时使用 ' + projectLimit + ' 个沙箱。' : ''}</p>
      {!view.usage.length && <div className="wb-note">近 7 天还没有工作项记录。</div>}
      {view.usage.map(r => <div className="wb-usage" key={r.employeeId}>
        <div><b>{employees.find(e => e.id === r.employeeId)?.name ?? '员工'}</b><small>进行中 {r.active} / {current.maxConcurrentWorkItems}</small></div>
        <div><span>{time(r.spentMs)} / {time(current.weeklyWallMs)}</span>
          <progress aria-label="每周工时用量" max={current.weeklyWallMs} value={Math.min(current.weeklyWallMs, r.spentMs)} /></div>
      </div>)}
    </section>}
  </div>;
}
