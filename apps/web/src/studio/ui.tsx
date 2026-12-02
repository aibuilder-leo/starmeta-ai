import { useCallback, useRef, useState } from 'react';
import type { ReadinessCheck } from '@starmeta-ai/contracts/rd';
import { RdApiError } from './api';

export function go(path: string) { location.hash = path.startsWith('#') ? path : `#${path}`; }
export const STATE_LABEL: Record<string, string> = {
  understanding: '理解中', running: '执行中', verifying: '验证中', review: '待验收', done: '已完成', partial: '部分完成',
  failed: '失败', stopped: '已暂停', cancelled: '已取消', creating: '创建中', needs_setup: '需要配置', ready: '可接活', paused: '暂停接活', disabled: '已停用',
};
export const DELIVERY_LABEL: Record<string, string> = { report: '评审报告', diff: '代码差异', push: '任务分支', merge_request: '合并请求', coding: '代码交付' };
export function taskLabel(task: { state: string; waitReason: string | null }): string {
  if (task.state === 'waiting') return `等你处理${({ question: ' · 澄清', plan: ' · 确认计划', resource: ' · 资源' } as Record<string, string>)[task.waitReason ?? ''] ?? ''}`;
  return STATE_LABEL[task.state] ?? task.state;
}
export const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
export function errorText(error: unknown): string {
  if (error instanceof RdApiError) return `${error.message}${error.status === 409 ? '（状态已变化，请刷新后核对；未提交的内容会保留。）' : ''}${error.code ? ` [${error.code}]` : ''}`;
  return error instanceof Error ? error.message : '操作失败，请重试';
}
export function useAction() {
  const lock = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T,>(operation: () => Promise<T>): Promise<T | undefined> => {
    if (lock.current) return undefined;
    lock.current = true; setPending(true); setError(null);
    try { return await operation(); } catch (err) { setError(errorText(err)); return undefined; }
    finally { lock.current = false; setPending(false); }
  }, []);
  return { pending, error, setError, run };
}
export function Readiness({ checks }: { checks?: ReadinessCheck[] }) {
  if (!checks?.length) return <p className="rd-muted">尚无逐项就绪回执</p>;
  return <ul className="rd-checks">{checks.map((check) => <li key={check.code}>
    <span className="rd-tag" data-kind={check.status === 'ready' ? 'ok' : 'wait'}>{({ ready: '已就绪', blocked: '受阻', unsupported: '不支持', unchecked: '待检查' })[check.status]}</span>
    <span>{check.message}</span><small className="rd-muted">{check.code}{check.retryable ? ' · 可重试' : ''}</small>
  </li>)}</ul>;
}
