import { ErrorCodes, RdError } from './errors';

export const EmployeeStates = ['creating', 'needs_setup', 'ready', 'offline', 'paused', 'disabled'] as const;
export type EmployeeState = (typeof EmployeeStates)[number];

export const MemoryStates = ['proposed', 'active', 'forgotten', 'purged'] as const;
export type MemoryState = (typeof MemoryStates)[number];

export const TaskStates = [
  'understanding',
  'waiting',
  'running',
  'verifying',
  'review',
  'done',
  'partial',
  'failed',
  'stopped',
  'cancelled',
  'queued',
] as const;
export type TaskState = (typeof TaskStates)[number];

export const WaitReasons = ['question', 'plan', 'review', 'resource', 'gate', 'publish'] as const;
export type WaitReason = (typeof WaitReasons)[number];

export const AutonomyPolicies = ['v1_confirm', 'v2_publish'] as const;
export type AutonomyPolicy = (typeof AutonomyPolicies)[number];

export const TerminalTaskStates = ['done', 'partial', 'cancelled'] as const;

export type EmployeeEvent = 'probe_ok' | 'probe_fail' | 'retry' | 'pause' | 'resume' | 'disable' | 'go_offline' | 'go_online';

export type TaskEvent =
  | 'ask'
  | 'draft_plan'
  | 'present_plan'
  | 'resume_understand'
  | 'resume_verify'
  | 'retry_understand'
  | 'retry_verify'
  | 'runtime_fail'
  | 'confirm'
  | 'block'
  | 'start_verify'
  | 'verify_retry'
  | 'verify_fail'
  | 'verify_pass'
  | 'accept'
  | 'partial'
  | 'rework'
  | 'scope_upgrade'
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'retry'
  | 'dispatch' | 'publish_plan' | 'gate_open' | 'gate_approve' | 'gate_reject'
  | 'question_timeout' | 'children_settled' | 'mr_merged' | 'mark_done' | 'runner_lost' | 'recover'
  | 'recover_understand' | 'recover_verify' | 'requeue' | 'dispatch_execute' | 'dispatch_verify'
  | 'publish_unknown' | 'publish_confirmed' | 'publish_retry' | 'publish_conflict' | 'budget_stop';

export type RunTrigger = 'start' | 'retry' | 'rework' | 'scope_upgrade';

const employeeEdges: Record<string, EmployeeState> = {
  'creating:probe_ok': 'ready',
  'creating:probe_fail': 'needs_setup',
  'needs_setup:retry': 'creating',
  'needs_setup:probe_ok': 'ready',
  'ready:pause': 'paused',
  'ready:disable': 'disabled',
  // v3：工位失联与恢复；失联期间仍可暂停或停用。
  'ready:go_offline': 'offline',
  'offline:go_online': 'ready',
  'offline:pause': 'paused',
  'offline:disable': 'disabled',
  'paused:resume': 'ready',
  'paused:disable': 'disabled',
};

export function transitionEmployee(from: EmployeeState, event: EmployeeEvent): EmployeeState {
  const next = employeeEdges[`${from}:${event}`];
  if (!next) {
    throw new RdError(ErrorCodes.illegal_transition, `员工不能从 ${from} 执行 ${event}`);
  }
  return next;
}

export function assertEmployeeCanTakeWork(state: EmployeeState): void {
  if (state !== 'ready') {
    throw new RdError(ErrorCodes.not_ready, '员工尚未就绪，不能派代码任务', { state });
  }
}

interface TaskNext {
  state: TaskState;
  waitReason: WaitReason | null;
}

const taskEdges: Record<string, TaskNext> = {
  'understanding::ask': { state: 'waiting', waitReason: 'question' },
  'understanding::draft_plan': { state: 'waiting', waitReason: 'plan' },
  'understanding::present_plan': { state: 'waiting', waitReason: 'plan' },
  'understanding::block': { state: 'waiting', waitReason: 'resource' },
  'understanding::pause': { state: 'stopped', waitReason: null },
  'understanding::runtime_fail': { state: 'failed', waitReason: null },
  'waiting:question:resume_understand': { state: 'understanding', waitReason: null },
  'waiting:question:present_plan': { state: 'waiting', waitReason: 'plan' },
  'waiting:plan:confirm': { state: 'running', waitReason: null },
  'running::start_verify': { state: 'verifying', waitReason: null },
  'running::ask': { state: 'waiting', waitReason: 'question' },
  'running::block': { state: 'waiting', waitReason: 'resource' },
  'running::pause': { state: 'stopped', waitReason: null },
  'running::runtime_fail': { state: 'failed', waitReason: null },
  'running::scope_upgrade': { state: 'waiting', waitReason: 'plan' },
  'verifying::pause': { state: 'stopped', waitReason: null },
  'verifying::runtime_fail': { state: 'failed', waitReason: null },
  'verifying::scope_upgrade': { state: 'waiting', waitReason: 'plan' },
  'verifying::verify_retry': { state: 'running', waitReason: null },
  'verifying::verify_fail': { state: 'failed', waitReason: null },
  'verifying::block': { state: 'waiting', waitReason: 'resource' },
  'verifying::verify_pass': { state: 'review', waitReason: 'review' },
  'review:review:accept': { state: 'done', waitReason: null },
  'review:review:partial': { state: 'partial', waitReason: null },
  'review:review:rework': { state: 'running', waitReason: null },
  'review:review:scope_upgrade': { state: 'waiting', waitReason: 'plan' },
  'stopped::resume': { state: 'running', waitReason: null },
  'stopped::resume_understand': { state: 'understanding', waitReason: null },
  'stopped::resume_verify': { state: 'verifying', waitReason: null },
  'failed::retry': { state: 'running', waitReason: null },
  'failed::retry_understand': { state: 'understanding', waitReason: null },
  'failed::retry_verify': { state: 'verifying', waitReason: null },
  'waiting:resource:resume': { state: 'running', waitReason: null },
  'waiting:resource:resume_understand': { state: 'understanding', waitReason: null },
  'waiting:resource:resume_verify': { state: 'verifying', waitReason: null },
};

const v2RemovedEdges = new Set([
  'understanding::draft_plan', 'understanding::present_plan', 'waiting:question:present_plan',
  'waiting:plan:confirm', 'running::scope_upgrade', 'verifying::scope_upgrade',
  'review:review:scope_upgrade', 'review:review:partial',
]);
const v2TaskEdges: Record<string, TaskNext> = {
  ...Object.fromEntries(Object.entries(taskEdges).filter(([key]) => !v2RemovedEdges.has(key))),
  'queued::dispatch': { state: 'understanding', waitReason: null },
  'queued::dispatch_execute': { state: 'running', waitReason: null },
  'queued::dispatch_verify': { state: 'verifying', waitReason: null },
  'understanding::requeue': { state: 'queued', waitReason: null },
  'running::requeue': { state: 'queued', waitReason: null },
  'verifying::requeue': { state: 'queued', waitReason: null },
  'running::recover_understand': { state: 'understanding', waitReason: null },
  'running::recover_verify': { state: 'verifying', waitReason: null },
  'queued::pause': { state: 'stopped', waitReason: null },
  'waiting:question:pause': { state: 'stopped', waitReason: null },
  'waiting:gate:pause': { state: 'stopped', waitReason: null },
  'understanding::publish_plan': { state: 'running', waitReason: null },
  'understanding::gate_open': { state: 'waiting', waitReason: 'gate' },
  'running::gate_open': { state: 'waiting', waitReason: 'gate' },
  'verifying::gate_open': { state: 'waiting', waitReason: 'gate' },
  'waiting:gate:gate_approve': { state: 'running', waitReason: null },
  'waiting:gate:gate_reject': { state: 'running', waitReason: null },
  'waiting:question:question_timeout': { state: 'understanding', waitReason: null },
  'running::runner_lost': { state: 'stopped', waitReason: null },
  'understanding::runner_lost': { state: 'stopped', waitReason: null },
  'verifying::runner_lost': { state: 'stopped', waitReason: null },
  'stopped::recover': { state: 'running', waitReason: null },
  'running::children_settled': { state: 'running', waitReason: null },
  'review:review:mark_done': { state: 'done', waitReason: null },
  'review:review:mr_merged': { state: 'done', waitReason: null },
  // R2 发布结果核对（仅 v2）。waiting:publish 不允许 pause，取消走通用 cancel。
  'verifying::publish_unknown': { state: 'waiting', waitReason: 'publish' },
  // v3 非生产发布：触发结果不明发生在执行阶段，同样先进入待核对。
  'running::publish_unknown': { state: 'waiting', waitReason: 'publish' },
  'waiting:publish:publish_confirmed': { state: 'review', waitReason: 'review' },
  'waiting:publish:publish_retry': { state: 'verifying', waitReason: null },
  'waiting:publish:publish_conflict': { state: 'failed', waitReason: null },
  // R1-c 超预算拒绝后终止（仅 v2）。
  'waiting:gate:budget_stop': { state: 'failed', waitReason: null },
};

export function isTerminalTask(state: TaskState): boolean {
  return state === 'done' || state === 'partial' || state === 'cancelled';
}

export function transitionTask(state: TaskState, waitReason: WaitReason | null, event: TaskEvent, policy: AutonomyPolicy = 'v1_confirm'): TaskNext {
  if (event === 'cancel') {
    if (isTerminalTask(state)) {
      throw new RdError(ErrorCodes.illegal_transition, `任务已处于终态 ${state}，不能取消`);
    }
    return { state: 'cancelled', waitReason: null };
  }
  const next = (policy === 'v2_publish' ? v2TaskEdges : taskEdges)[`${state}:${waitReason ?? ''}:${event}`];
  if (!next) {
    throw new RdError(
      ErrorCodes.illegal_transition,
      `任务不能从 ${state}/${waitReason ?? '-'} 执行 ${event}`,
    );
  }
  return next;
}

/** 回答、确认计划、暂停后继续都留在当前 Run。只有这三种动作开新 Run。 */
export function runOpenFor(action: 'answer' | 'confirm' | 'resume' | 'retry' | 'rework' | 'scope_upgrade' | 'create' | 'gate_decision' | 'recover'): {
  newRun: boolean;
  trigger: RunTrigger | null;
} {
  switch (action) {
    case 'create':
      return { newRun: true, trigger: 'start' };
    case 'retry':
      return { newRun: true, trigger: 'retry' };
    case 'rework':
      return { newRun: true, trigger: 'rework' };
    case 'scope_upgrade':
      return { newRun: true, trigger: 'scope_upgrade' };
    default:
      return { newRun: false, trigger: null };
  }
}

export const InboxStates: TaskState[] = ['waiting', 'review'];
export const ActiveStates: TaskState[] = ['understanding', 'running', 'verifying', 'stopped'];
export const RecentStates: TaskState[] = ['done', 'partial', 'failed', 'cancelled'];
export const SessionInboxStates: TaskState[] = ['waiting', 'review', 'failed'];
export const SessionActiveStates: TaskState[] = ['queued', 'understanding', 'running', 'verifying', 'stopped'];

export type TaskListView = 'inbox' | 'active' | 'recent';

export function statesForView(view: TaskListView): TaskState[] {
  if (view === 'inbox') return InboxStates;
  if (view === 'active') return ActiveStates;
  return RecentStates;
}
