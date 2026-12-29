import { markdownText } from '../Markdown';
import { useEffect, useMemo, useState } from 'react';
import { sourceCategory } from '@starmeta-ai/contracts/rd/browser';
import { api } from '../api';
import { sourceCategoryLabel, v3Link, workKindLabel } from '../copy';
import type { Overview, V3SessionCard, WorkKind } from '../types';
import { attentionText, toneOf, userStateLabelOf } from '../status';
import { Button, Dot, ListShell, Time } from '../ui';

type Filter = 'all' | 'inbox' | 'active' | 'recent';

const filters: Array<{ id: Filter; label: string }> = [
  { id: 'all', label: '全部' }, { id: 'inbox', label: '等你处理' }, { id: 'active', label: '进行中' }, { id: 'recent', label: '最近' },
];

function kindOf(item: V3SessionCard): WorkKind {
  return item.workKind ?? ((item.taskKind ?? item.kind) === 'review' ? 'review' : 'code');
}

/** 工作项列表：状态筛选 + 列（编号、标题、类型、来源、员工、项目、状态、更新）。 */
export function WorkList({ kind, overview, onChanged }: {
  kind?: WorkKind; overview: Overview | null; onChanged: () => void;
}) {
  const [filter, setFilter] = useState<Filter>('all');
  const [items, setItems] = useState<V3SessionCard[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const read = async () => {
      try {
        const views: Array<'inbox' | 'active' | 'recent'> = filter === 'all' ? ['inbox', 'active', 'recent'] : [filter];
        const results = await Promise.all(views.map((view) => api.sessions(view)));
        if (cancelled) return;
        const merged = new Map<string, V3SessionCard>();
        for (const result of results) for (const item of result.tasks) merged.set(item.id, item);
        setItems([...merged.values()].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')));
      } catch (readError) {
        if (cancelled) return;
        setItems(null);
        setError(readError instanceof Error ? readError.message : '请求失败');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void read();
    return () => { cancelled = true; };
  }, [filter, overview]);

  const rows = useMemo(() => kind ? (items ?? []).filter((item) => kindOf(item) === kind) : items ?? [], [items, kind]);
  const state = loading ? 'loading' : error ? 'failed' : rows.length ? 'ready' : 'empty';

  return (
    <div className="v3-page">
      <header className="v3-page-head">
        <h1>工作项</h1>
        <div className="v3-filter" role="group" aria-label="状态筛选">
          {filters.map((item) => (
            <button key={item.id} type="button" className={`v3-filter-btn${filter === item.id ? ' v3-filter-active' : ''}`}
              aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.label}</button>
          ))}
        </div>
        <select className="v3-select" aria-label="类型筛选" value={kind ?? ''} onChange={(event) => {
          const value = event.target.value;
          location.hash = v3Link(value ? '/w?kind=' + encodeURIComponent(value) : '/w');
        }}>
          <option value="">全部类型</option>
          {Object.entries(workKindLabel).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <Button kind="ghost" onClick={onChanged}>刷新</Button>
      </header>
      <ListShell state={state} error={error ?? undefined} onRetry={onChanged} empty={kind ? '没有符合筛选条件的工作项。' : <div className="v3-empty-guide"><p>还没有工作项。</p>
        <a className="v3-btn v3-btn-default v3-link-btn" href={v3Link('/desk')}>去工作台派活</a></div>} testId="work-list">
        <table className="v3-table v3-work-table" aria-label="工作项列表" data-testid="work-list-table">
          <thead>
            <tr><th>编号</th><th>标题</th><th>类型</th><th>来源</th><th>员工</th><th>项目</th><th>状态</th><th>更新</th></tr>
          </thead>
          <tbody>
            {rows.map((item) => {
              const href = v3Link(`/w/${encodeURIComponent(item.publicNumber)}`);
              const source = item.sourceCategory ?? sourceCategory({ kind: item.sourceKind, ref: item.sourceRef ?? {}, trial: item.trial ?? false });
              return <tr key={item.id} className="v3-table-row" onClick={(event) => {
                if (event.target instanceof Element && !event.target.closest('a')) location.hash = href;
              }}
                data-testid={`work-row-${item.publicNumber}`}>
                <td className="v3-mono v3-work-number">{item.publicNumber}</td>
                <td className="v3-work-subject"><a href={href}>{markdownText(item.title)}</a></td>
                <td data-label="类型">{workKindLabel[kindOf(item)]}</td>
                <td data-label="来源">{sourceCategoryLabel[source] ?? '—'}</td>
                <td data-label="员工">{item.employee.name}</td>
                <td data-label="项目">{item.projectName ?? '—'}</td>
                <td className="v3-work-state"><span className="v3-status"><Dot tone={toneOf(item.state, item.waitReason)} />{userStateLabelOf(item.state, item.waitReason)}</span></td>
                <td data-label="更新"><Time value={item.updatedAt} /></td>
              </tr>;
            })}
          </tbody>
        </table>
      </ListShell>
      {rows.some((item) => attentionText(item.attention ?? undefined, item.state, item.waitReason)) && (
        <p className="v3-muted v3-foot-note">等你处理的事项停在对应工作项的输入框上方。</p>
      )}
    </div>
  );
}
