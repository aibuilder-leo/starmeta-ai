import type { PlanProgress, SessionPhase, TaskState, WaitReason } from '@starmeta-ai/contracts/rd';
import type { SessionCard } from '../v2/types';

/** The four user-facing states from the v2-lite product plan (plus the failure tone). */
export type UserStatus = 'running' | 'need' | 'failed' | 'done' | 'stopped';
export type StatusGroup = 'need' | 'active' | 'recent';
export type DotTone = '' | 'run' | 'warn' | 'err' | 'ok';

export interface StatusView {
  status: UserStatus;
  dot: DotTone;
  label: string;
  group: StatusGroup;
}

const unknown: StatusView = { status: 'stopped', dot: '', label: '状态未知', group: 'recent' };

/**
 * Server queue reasons (control-plane dispatch) → user-facing Chinese (design §5 F3).
 * Values outside this table show no raw text; the label already says "排队中".
 */
export const queueReasonLabels: Record<string, string> = {
  '等待依赖子会话': '等待并行子任务完成',
  '运行器容量已满': '等待运行资源释放',
  '运行器不可用': '运行环境暂不可用',
  '等待首次上传确认': '等待确认上传到云端',
  '该项目不允许云端运行': '项目未开启云端运行',
  '项目写锁被占用': '等待前一个改代码会话结束',
};

/** Mapped user-facing queue reason, or null for an unknown server value (never show the raw text). */
export function queueReasonText(reason?: string | null): string | null {
  if (!reason) return null;
  return queueReasonLabels[reason] ?? null;
}

/**
 * Internal state + wait reason → the four user-facing states (design §4.4).
 * An unknown combination never falls back to "running"; it stays visibly unknown.
 * A session with a server queue reason is still grouped under "进行中" but labelled "排队中"
 * with a grey dot (design §5 F3).
 */
export function statusOf(state: TaskState | string, wait: WaitReason | string | null, queueReason?: string | null): StatusView {
  const view = statusOfState(state, wait);
  if (queueReason && view.group === 'active') return { status: 'running', dot: '', label: '排队中', group: 'active' };
  return view;
}

function statusOfState(state: TaskState | string, wait: WaitReason | string | null): StatusView {
  switch (state) {
    case 'queued':
    case 'understanding':
    case 'running':
    case 'verifying':
      return { status: 'running', dot: 'run', label: '进行中', group: 'active' };
    case 'waiting':
      switch (wait) {
        case 'gate': return { status: 'need', dot: 'warn', label: '等你确认', group: 'need' };
        case 'question': return { status: 'need', dot: 'warn', label: '等你回答', group: 'need' };
        case 'publish': return { status: 'need', dot: 'warn', label: '发布待核对', group: 'need' };
        case 'resource': return { status: 'running', dot: 'run', label: '恢复中（等待运行资源）', group: 'active' };
        default: return unknown;
      }
    case 'review': return { status: 'need', dot: 'warn', label: '待你审阅', group: 'need' };
    case 'failed': return { status: 'failed', dot: 'err', label: '失败', group: 'need' };
    case 'done': return { status: 'done', dot: 'ok', label: '已完成', group: 'recent' };
    case 'partial': return { status: 'done', dot: 'ok', label: '部分完成', group: 'recent' };
    case 'stopped': return { status: 'stopped', dot: '', label: '已停止（可继续）', group: 'recent' };
    case 'cancelled': return { status: 'stopped', dot: '', label: '已结束', group: 'recent' };
    default: return unknown;
  }
}

export function statusOfCard(card: SessionCard): StatusView {
  return statusOf(card.state, card.waitReason, card.queueReason);
}

/**
 * X8: coarse plan phases. Plan stages cannot be mapped to execution nodes, so the UI shows one
 * phase next to the plan card instead of ticking individual steps.
 */
export const planPhaseLabels: Record<SessionPhase, string> = {
  understanding: '理解中', executing: '执行中', verifying: '验证中', publishing: '发布中',
};
export function planPhaseText(progress?: PlanProgress | null): string | null {
  return progress ? planPhaseLabels[progress.phase] ?? null : null;
}

/** One-line explanation for the "需要你处理" list; the server-computed summary wins when present. */
export function needLine(card: SessionCard): string {
  if (card.attention?.text) return card.attention.text;
  const status = statusOfCard(card);
  if (card.state === 'waiting' && card.waitReason === 'gate') return '要你确认';
  if (card.state === 'waiting' && card.waitReason === 'question') return '要你回答';
  if (card.state === 'waiting' && card.waitReason === 'publish') return '发布待核对';
  if (card.state === 'review') return `交付 v${card.deliveryVersion} 待你审阅`;
  if (card.state === 'failed') return '失败';
  return status.label;
}

export function isV2Session(card: { autonomyPolicy?: string }): boolean {
  return card.autonomyPolicy === 'v2_publish';
}

export function modeLabel(kind: 'coding' | 'review' | undefined): string {
  return kind === 'review' ? '只读评审' : '改代码';
}

/** Event type → whether it renders as an employee message, folded activity, or nothing. */
export type EventKind = 'agent' | 'activity' | 'hidden';
export const eventKinds: Record<string, EventKind> = {
  'plan.published': 'agent', 'plan.confirmed': 'agent', 'plan.revised': 'agent', 'plan.drafted': 'activity',
  'plan.children_rejected': 'agent',
  'question.asked': 'agent', 'question.reminder': 'agent', 'question.assumed': 'agent',
  'gate.opened': 'agent', 'gate.published': 'agent', 'gate.decided': 'agent',
  'publish.unknown': 'agent', 'publish.conflict': 'agent', 'publish.confirmed': 'agent',
  'publish.auto_reconcile_exhausted': 'agent', 'mr.updated': 'agent',
  'session.recovered': 'agent', 'session.handed_to_parent': 'agent', 'session.assigned': 'activity',
  'budget.rejected': 'agent', 'budget.extended': 'agent', 'memory.remembered': 'hidden',
  'trigger.disabled': 'agent', 'trigger.auto_paused': 'agent',
  'runner.lost': 'agent', 'runner.connection_lost': 'agent', 'attempt.lost': 'activity',
  'timeline.step': 'activity', 'run.opened': 'activity', 'session.queued': 'activity',
  'session.dispatched': 'activity', 'task.updated': 'activity', 'request.opened': 'activity',
  'verify.started': 'activity', 'children.created': 'activity', 'children.updated': 'activity',
  'children.integrated': 'activity', 'sessions.updated': 'hidden',
  'verify.finished': 'hidden',
};

/** Chinese fallback used when the server summary is the raw event type. */
export const eventLabels: Record<string, string> = {
  'plan.published': '计划已公示，按计划执行',
  'plan.confirmed': '计划已确认',
  'plan.revised': '计划已修订',
  'plan.drafted': '已提出执行计划',
  'plan.children_rejected': '子会话范围或运行器不符合约束，继续单线程执行',
  'question.asked': '提出澄清问题',
  'question.reminder': '仍需要人工回答',
  'question.assumed': '超时未回答，按推荐选项只读推进',
  'gate.opened': '需要你确认高风险操作',
  'gate.published': '高风险操作等待你确认',
  'gate.decided': '已处理确认',
  'publish.unknown': '发布结果未确认，平台会核对远端',
  'publish.conflict': '远端分支已被他人改动，平台未覆盖',
  'publish.confirmed': '发布已确认',
  'publish.auto_reconcile_exhausted': '自动核对已停止，可在处理区手动核对',
  'mr.updated': 'MR 状态已更新',
  'session.recovered': '已从检查点恢复',
  'session.handed_to_parent': '子会话已交回父会话',
  'session.assigned': '已分配员工',
  'budget.rejected': '预算追加被拒绝',
  'budget.extended': '已追加预算',
  'memory.remembered': '已记住',
  'trigger.disabled': '来源规则已停用，自动授权已撤回',
  'trigger.auto_paused': '来源规则已自动暂停',
  'runner.lost': '运行器失联，停止确认中',
  'runner.connection_lost': '运行器连接中断',
  'attempt.lost': '执行尝试已丢失，等待恢复',
  'timeline.step': '进展更新',
  'run.opened': '开始执行',
  'session.queued': '排队中',
  'session.dispatched': '已派发执行',
  'task.updated': '会话状态已更新',
  'request.opened': '等待你处理',
  'verify.started': '开始平台验证',
  'children.created': '已创建并行子会话',
  'children.updated': '并行子会话状态已更新',
  'children.integrated': '并行子会话已整合',
};

export function eventKind(type: string): EventKind {
  return eventKinds[type] ?? 'activity';
}

export function eventText(type: string, summary: string): string {
  return summary && summary !== type ? summary : eventLabels[type] ?? type;
}

/** True when the event message is redundant with a dedicated block we already render. */
export function isRenderedAsBlock(type: string): boolean {
  return type === 'verify.finished';
}

export const testLabels: Record<string, string> = { pass: '通过', fail: '失败', unknown: '未验证', timeout: '超时', cancelled: '已取消' };
export const checkLabels: Record<string, string> = { pass: '通过', fail: '失败', unverified: '未验证' };
