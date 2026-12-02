import type { TaskState, WaitReason } from '@starmeta-ai/contracts/rd';
import type { UserState } from './copy';

/** 内部状态 → 用户五态（设计规范 §1、PRD 5.2）。只在这里做映射，组件不散落判断。 */
export function userStateOf(state: TaskState, waitReason: WaitReason | null): UserState {
  if (state === 'waiting' || state === 'review') return 'waiting';
  if (state === 'failed') return 'failed';
  if (state === 'done' || state === 'partial') return 'done';
  if (state === 'stopped' || state === 'cancelled') return 'stopped';
  void waitReason;
  return 'running';
}

export function userStateLabelOf(state: TaskState, waitReason: WaitReason | null): string {
  const user = userStateOf(state, waitReason);
  if (user === 'running') {
    if (state === 'queued') return '排队中';
    if (state === 'understanding') return '理解中';
    if (state === 'verifying') return '验证中';
    return '进行中';
  }
  if (user === 'waiting') {
    if (state === 'review') return '成果待审';
    if (waitReason === 'gate') return '等你确认';
    if (waitReason === 'question') return '等你回答';
    if (waitReason === 'publish') return '发布结果待核对';
    return '等你处理';
  }
  if (user === 'done') return state === 'partial' ? '部分完成' : '已完成';
  if (user === 'failed') return '失败';
  return state === 'cancelled' ? '已停止' : '已停止';
}

export type Tone = 'run' | 'warn' | 'err' | 'ok' | 'muted';

export function toneOf(state: TaskState, waitReason: WaitReason | null): Tone {
  const user = userStateOf(state, waitReason);
  return user === 'running' ? 'run' : user === 'waiting' ? 'warn' : user === 'failed' ? 'err' : user === 'done' ? 'ok' : 'muted';
}

export function employeeTone(state: string): Tone {
  if (state === 'ready') return 'ok';
  if (state === 'creating') return 'run';
  if (state === 'needs_setup') return 'err';
  return 'muted';
}

export function sandboxTone(state: string): Tone {
  if (state === 'ready') return 'run';
  if (state === 'release_unconfirmed') return 'err';
  if (state === 'released') return 'muted';
  if (state === 'failed') return 'err';
  return 'warn';
}

/** “等你处理”一句话摘要只由平台字段拼成（服务端 attention）；没有时按状态给固定文案。 */
export function attentionText(attention: { kind: string; text: string } | undefined, state: TaskState, waitReason: WaitReason | null): string | null {
  if (attention?.text) return attention.text;
  if (state === 'waiting' && waitReason === 'gate') return '需要你确认';
  if (state === 'waiting' && waitReason === 'question') return '需要你回答';
  if (state === 'review') return '成果待你审阅';
  return null;
}
