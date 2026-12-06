import { useEffect, useState } from 'react';
import type { AuditPage } from '@starmeta-ai/contracts/rd/browser';
import { api } from '../api';
import { Button, ListShell, Section } from '../ui';
import { auditActionLabel, auditFilterActions, auditSummaryText } from './auditLabels';

const emptyFilters = { action: '', start: '', end: '' };
const localTime = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

function localMidnight(day: string, nextDay = false) {
  if (!day) return undefined;
  const date = new Date(day + 'T00:00:00');
  if (nextDay) date.setDate(date.getDate() + 1);
  if (!Number.isFinite(date.getTime())) return undefined;
  const instant = date.toISOString();
  return /^\d{4}-/.test(instant) ? instant : undefined;
}

export function AuditPanel() {
  const [draft, setDraft] = useState(emptyFilters);
  const [filters, setFilters] = useState<Parameters<typeof api.audit>[0]>({});
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<AuditPage | Error | null>(null);
  const [retry, setRetry] = useState(0);
  const cursor = cursors.at(-1);
  const since = localMidnight(draft.start);
  const until = localMidnight(draft.end, true);
  const dateError = (draft.start && !since) || (draft.end && !until) ? '日期超出可查询范围。'
    : since && until && since >= until ? '结束日期应在开始日期当天或之后。' : '';

  useEffect(() => {
    const controller = new AbortController();
    setPage(null);
    void api.audit(cursor ? { ...filters, before: cursor } : filters, controller.signal).then(result => {
      if (!controller.signal.aborted) setPage(result);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setPage(error instanceof Error ? error : new Error('读取审计记录失败'));
    });
    return () => controller.abort();
  }, [cursor, filters, retry]);

  const data = page instanceof Error ? null : page;
  const next = data?.nextBefore;
  return <Section title="审计">
    <form className="v3-form v3-audit-filters" onSubmit={event => {
      event.preventDefault();
      if (dateError) return;
      const action = draft.action.trim();
      setFilters({ ...(action ? { action } : {}), ...(since ? { since } : {}), ...(until ? { before: until } : {}) });
      setCursors([]);
    }}>
      <label>动作<select aria-label="动作" value={draft.action} onChange={event => setDraft({ ...draft, action: event.target.value })}>
        <option value="">全部动作</option>
        {auditFilterActions.map(action => <option key={action} value={action}>{auditActionLabel[action] ?? action}</option>)}
      </select></label>
      <label>开始日期<input type="date" value={draft.start} onChange={event => setDraft({ ...draft, start: event.target.value })} /></label>
      <label>结束日期<input type="date" value={draft.end} onChange={event => setDraft({ ...draft, end: event.target.value })} /></label>
      <Button type="submit" disabled={Boolean(dateError)}>筛选</Button>
    </form>
    {dateError && <p role="alert">{dateError}</p>}
    <ListShell state={page === null ? 'loading' : page instanceof Error ? 'failed' : page.items.length ? 'ready' : 'empty'}
      error={page instanceof Error ? page.message : undefined} empty="还没有审计记录。" onRetry={() => setRetry(value => value + 1)}>
      {data && <ul aria-label="审计记录" className="v3-rows">{data.items.map(item => <li key={item.id} className="v3-row v3-audit-row">
        <time className="v3-mono v3-tiny" dateTime={item.at}>{localTime.format(new Date(item.at))}</time>
        <span className="v3-grow v3-wrap">{auditSummaryText(item.summary)}</span><span className="v3-tiny v3-wrap" title={item.action}>{auditActionLabel[item.action] ?? item.action}</span>
      </li>)}</ul>}
    </ListShell>
    {(cursors.length > 0 || next) && <div className="v3-work-actions" aria-label="审计分页">
      <Button kind="ghost" disabled={!cursors.length || page === null} onClick={() => setCursors(values => values.slice(0, -1))}>上一页</Button>
      <span className="v3-tiny">第 {cursors.length + 1} 页</span>
      <Button kind="ghost" disabled={!next} onClick={() => { if (next) setCursors(values => [...values, next]); }}>下一页</Button>
    </div>}
  </Section>;
}
