import type { CSSProperties } from 'react';
import type { GateRuleId, SourceKind, TaskState, WaitReason } from '@starmeta-ai/contracts/rd';
import type { SessionCard } from './types';
import { sessionLink } from './router';

/**
 * Y1-6: the platform-owned Chinese rule names. The server table (`apps/rd-server/src/gates.ts`
 * `gateRuleLabels`) is the single source; this copy must stay identical to it (a regression test
 * compares both tables entry by entry, and the lite home summary and dock show the same name).
 */
export const ruleLabels: Record<GateRuleId, string> = {
  dependency_change: '变更依赖', ci_config: '修改构建或部署配置', db_migration: '修改数据库迁移',
  mass_delete: '大量删除', out_of_scope: '修改计划外文件', network_egress: '访问外部网络',
  first_cloud_run: '首次云端运行', first_coding_trigger: '首次自动编码', budget_exceed: '超出预算', push_branch: '推送任务分支',
  // v3：与 apps/rd-server/src/gates.ts 的 gateRuleLabels 逐条一致（回归测试会比对）。
  nonprod_release: '触发非生产发布',
};
export const checkpointLabels: Record<string, string> = {
  plan_published: '计划已公示', stage_done: '阶段完成', verify_done: '验证完成', before_gate: '等待确认前', before_runner_switch: '切换运行器前',
};
export function stateLabel(state: TaskState, wait: WaitReason | null): string {
  if (state === 'waiting') return ({ gate: '需要确认', question: '需要回答', resource: '等待资源', plan: '等待确认计划', publish: '发布待核对' } as Record<string, string>)[wait ?? ''] ?? '等待中';
  return ({ queued: '排队中', understanding: '理解中', running: '运行中', verifying: '验证中', review: '待审阅', done: '已完成', partial: '部分完成', failed: '失败', stopped: '已暂停', cancelled: '已取消' } as Record<string, string>)[state] ?? state;
}
export function stateTone(state: TaskState): string {
  if (state === 'waiting' || state === 'review') return 'warn';
  if (state === 'failed') return 'err';
  if (state === 'done') return 'ok';
  if (['queued', 'understanding', 'running', 'verifying'].includes(state)) return 'run';
  return '';
}
export function Status({ state, wait }: { state: TaskState; wait: WaitReason | null }) {
  return <span className="v2-status"><span className={`v2-dot ${stateTone(state)}`} />{stateLabel(state, wait)}</span>;
}
export function Avatar({ name, color, id }: { name: string; color?: string | null; id?: string }) {
  const colors = ['#6475a6', '#728b79', '#a28369', '#8b7c9d', '#668a8d'];
  const index = Array.from(id ?? name).reduce((hash, char) => (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0, 0) % colors.length;
  return <span className="v2-avatar" style={{ '--avatar': color ?? colors[index] } as CSSProperties} aria-hidden="true">{Array.from(name)[0] ?? '员'}</span>;
}
export function SessionRow({ item, compact = false }: { item: SessionCard; compact?: boolean }) {
  return <a className={compact ? 'v2-side-session' : 'v2-list-row'} href={sessionLink(item.publicNumber)}>
    <span className={`v2-dot ${stateTone(item.state)}`} /><span className="v2-grow v2-ellipsis">
      <span className="v2-row-title">{item.title}</span>{(!compact || item.sourceKind !== 'web' || item.trial) && <span className="v2-subline">
        {!compact && <>{item.publicNumber} · {stateLabel(item.state, item.waitReason)} · </>}{sourceLabel(item.sourceKind, item.triggerName, item.sourceRef?.targetRef)}{item.trial ? ' · 试运行' : ''}
      </span>}
      {item.queueReason && <span className="v2-subline">排队中 · {item.queueReason}</span>}
      {item.childAttention && <span className="v2-subline">需要你处理（子会话 {item.childAttention}）</span>}
    </span><Avatar name={item.employee.name} color={item.employee.color} id={item.employee.id} />
    {!compact && <span className="v2-muted">{item.employee.name}</span>}<span className="v2-tiny">{item.runner === 'cloud' ? '模拟云端' : item.runner === 'local' ? '本地' : '排队中'}</span>
    {compact && <span className="v2-tiny">{item.publicNumber}</span>}
  </a>;
}
export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return <div className="v2-empty"><strong>{title}</strong>{children && <p>{children}</p>}</div>;
}
export function Failure({ error, retry }: { error: string; retry?: () => void }) {
  return <div className="v2-error" role="alert">读取失败：{error} {retry && <button className="v2-btn" onClick={retry}>重试</button>}</div>;
}
export function errorText(error: unknown): string { return error instanceof Error ? error.message : '请求失败'; }
export function short(value: string | null | undefined): string { return value ? value.length > 20 ? `${value.slice(0, 18)}…` : value : '—'; }
export function sourceLabel(source: SourceKind, triggerName?: string | null, targetRef?: string): string {
  const label = ({ web: '工作台', schedule: '定时', api: 'API', gitlab_event: 'GitLab', im_wps: 'WPS', parent: '子会话' } as Record<SourceKind, string>)[source] ?? source;
  const suffix = source === 'gitlab_event' || source === 'im_wps' ? targetRef : source === 'schedule' || source === 'api' ? triggerName : undefined;
  return suffix ? `${label} · ${suffix}` : label;
}
export function formatTime(value: string): string {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value));
}
export function formatDateTime(value: string): string {
  const date = new Date(value);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.month}月${parts.day}日 ${formatTime(value)}`;
}
/** Human duration for budget walls; keeps the value honest (never rounds a limit down). */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms >= 3_600_000) return `${Number((ms / 3_600_000).toFixed(1))} 小时`;
  if (ms >= 60_000) return `${Number((ms / 60_000).toFixed(ms % 60_000 === 0 ? 0 : 1))} 分钟`;
  if (ms >= 1_000) return `${Number((ms / 1_000).toFixed(ms % 1_000 === 0 ? 0 : 1))} 秒`;
  return `${Math.round(ms)} 毫秒`;
}
/** Budget cost limits are stored in milli-units; expose the stored value without inventing a currency. */
export function formatBudgetLimit(dimension: 'wall_ms' | 'model_cost' | 'retries', value: number): string {
  if (dimension === 'wall_ms') return formatDuration(value);
  if (dimension === 'retries') return `${Math.trunc(value)} 次`;
  return `${Math.trunc(value)} 毫`;
}
export const budgetDimensionLabels: Record<'wall_ms' | 'model_cost' | 'retries', string> = {
  wall_ms: '墙钟（运行时长）', model_cost: '模型费用', retries: '重试次数',
};
export const publishOperations: Record<string, string> = { push: '推送任务分支', merge_request: '创建 MR', interrupted: '服务重启前的发布' };
/** Fixed copy for R2: never render unknown remote error text or credentials. */
export const publishReconcileExplanation = '推送或创建 MR 的结果没有确认。平台会自动核对远端，你也可以现在核对。核对不会重新验证，也不会覆盖他人的改动。';
export const publishConflictText = '远端分支已被他人改动，平台未覆盖。请人工处理后新开会话。';
