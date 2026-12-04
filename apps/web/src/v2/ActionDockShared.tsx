import { browserRequestId } from '../browser-request-id';
import { useRef, useState } from 'react';
import { rd, RdApiError } from '../studio/api';
import { budgetDimensionLabels, errorText, formatBudgetLimit } from './common';
import type { GateBudgetAction, GateDeletePathsAction, SessionBudgetView, SessionView } from './types';

const PATH_LIMIT = 20;

type ClassPrefix = 'v2' | 'lt';

/** Mass-deletion gate card: counts first, then repository-relative paths (never host paths). */
export function DeletePathsCard({ action, prefix = 'v2' }: { action: GateDeletePathsAction; prefix?: ClassPrefix }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? action.paths : action.paths.slice(0, PATH_LIMIT);
  const rest = action.paths.length - PATH_LIMIT;
  return <>
    <p>将删除 {action.paths.length} 个文件 / 约 {action.deletedLines} 行</p>
    <ul className={`${prefix}-paths`} aria-label="将删除的路径">
      {visible.map((path) => <li key={path}><code>{path}</code></li>)}
      {rest > 0 && <li><button className={`${prefix}-btn quiet`} onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : `另 ${rest} 个`}</button></li>}
    </ul>
  </>;
}

/** Budget gate card: dimension, the authored limits we can read, and the limit after approval. */
export function BudgetCard({ view, action, prefix = 'v2' }: { view: SessionView; action: GateBudgetAction; prefix?: ClassPrefix }) {
  const budget = view.task.budget as SessionBudgetView | undefined;
  const current = action.dimension === 'wall_ms' ? budget?.maxWallMs
    : action.dimension === 'model_cost' ? budget?.maxModelCostMilli
      : budget?.maxVerifyFails;
  return <dl className={`${prefix}-kv`}>
    <dt>维度</dt><dd>{budgetDimensionLabels[action.dimension]}</dd>
    {typeof current === 'number' && <><dt>当前上限</dt><dd>{formatBudgetLimit(action.dimension, current)}</dd></>}
    <dt>批准后上限</dt><dd>{formatBudgetLimit(action.dimension, action.limit)}</dd>
    {typeof budget?.budgetExtensions === 'number' && <><dt>已追加</dt><dd>{budget.budgetExtensions} 次</dd></>}
  </dl>;
}

export const reconcileOutcomes: Record<string, string> = {
  published: '远端已确认发布，进入待审阅。',
  retried: '已用原验证证据补发并确认。',
  conflict: '远端已被他人改动，平台未覆盖，请人工处理。',
  still_unknown: '仍未确认，平台会继续自动核对，也可稍后手动核对。',
};

/**
 * Read-only publish reconciliation (R2). Exported so the v2-lite dock reuses the
 * same idempotency-key state machine instead of copying it.
 * One Idempotency-Key per session version: retries during pending reuse it, a new
 * view/attempt gets a new one.
 */
export function usePublishReconcile(view: SessionView, refresh: () => Promise<void>) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const key = useRef<{ version: number; key: string } | null>(null);
  const id = encodeURIComponent(view.task.id);
  const reconcileNow = async () => {
    if (pending) return;
    const version = view.task.version;
    if (!key.current || key.current.version !== version) key.current = { version, key: browserRequestId() };
    const current = key.current.key;
    setPending(true); setNotice('');
    try {
      const result = await rd<{ outcome?: string }>(`/api/sessions/${id}/publish/reconcile`, {
        method: 'POST', body: { expectedVersion: version }, idempotencyKey: current,
      });
      key.current = null;
      setNotice(reconcileOutcomes[result.outcome ?? ''] ?? '核对请求已提交。');
      await refresh();
    } catch (error) {
      if (error instanceof RdApiError && error.status === 409) { key.current = null; await refresh(); setNotice('状态已变化，已刷新'); }
      else setNotice(errorText(error));
    } finally { setPending(false); }
  };
  return { pending, notice, reconcileNow, clearNotice: () => setNotice('') };
}
