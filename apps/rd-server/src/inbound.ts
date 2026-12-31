import { budgetSettings } from './work-budget';
import { ErrorCodes, RdError, isWeeklyBudgetExceeded, sha256, transitionTrigger, type InboundEnvelope } from '@starmeta-ai/contracts/rd';
import type { TriggerOutcome, TriggerRow } from './automation-store';
import type { Store, TaskRow } from './store';

export interface InboundResult {
  outcome: TriggerOutcome;
  sessionId?: string;
  publicNumber?: string;
}
export interface InboundOptions {
  trial?: boolean;
  expectedVersion?: number;
  slotKey?: string;
  now?: Date;
  reviewTaskId?: string;
  reviewBranch?: string;
}
export interface InboundDispatcher {
  readonly store: Store;
  ingestEnvelope(envelope: InboundEnvelope, triggerId: string, options?: InboundOptions): Promise<InboundResult>;
}

export interface InboundHost<Prepared> {
  store: Store;
  killSwitch(): boolean;
  prepare(trigger: TriggerRow, envelope: InboundEnvelope): Promise<Prepared>;
  insert(trigger: TriggerRow, envelope: InboundEnvelope, prepared: Prepared, inboundId: string, trial: boolean): TaskRow;
  rework(task: TaskRow, text: string): TaskRow;
  dispatch(task: TaskRow): Promise<void>;
}

export async function ingestDirect<Prepared>(host: {
  store: Store;
  killSwitch(): boolean;
  authorized(): boolean;
  prepare(): Promise<Prepared>;
  insert(prepared: Prepared, inboundId: string): TaskRow;
  dispatch(task: TaskRow): Promise<void>;
}, envelope: InboundEnvelope, contextDigest: string, disposition: 'create' | 'ignored' | 'needs_project'): Promise<InboundResult> {
  const existing = host.store.automation.inboundByKey(envelope.dedupeKey);
  if (existing) return response(host.store, existing.outcome ?? 'skipped_dedupe', existing.session_id);
  const prepared = disposition === 'create' && !host.killSwitch() && host.authorized() ? await host.prepare() : undefined;
  const result = host.store.atomic(() => {
    const duplicate = host.store.automation.inboundByKey(envelope.dedupeKey);
    if (duplicate) return { value: response(host.store, duplicate.outcome ?? 'skipped_dedupe', duplicate.session_id) };
    const inbound = host.store.automation.insertInbound(envelope, null, new Date().toISOString(), contextDigest);
    const outcome: TriggerOutcome = !host.authorized() ? 'ignored' : host.killSwitch() ? 'skipped_killswitch' : disposition === 'create' ? 'created' : disposition;
    if (outcome === 'created' && !prepared) throw new RdError(ErrorCodes.conflict, '来源状态已变化，请重试');
    const task = outcome === 'created' && prepared ? host.insert(prepared, inbound.id) : undefined;
    host.store.automation.setInboundOutcome(inbound.id, outcome, task?.id ?? null);
    host.store.audit(`wps.${outcome}`, outcome === 'created' ? 'WPS 模拟消息创建会话' : 'WPS 模拟消息未派发', { taskId: task?.id });
    if (outcome === 'needs_project') host.store.automation.enqueueWpsReply(inbound.id, envelope.refs.chatId!);
    return { value: response(host.store, outcome, task?.id ?? null), task };
  });
  if (result.task) await host.dispatch(result.task);
  return result.value;
}

function target<Prepared>(host: InboundHost<Prepared>, trigger: TriggerRow, envelope: InboundEnvelope, options: InboundOptions): TaskRow | undefined {
  if (options.trial) return undefined;
  if (options.reviewTaskId && envelope.source === 'gitlab_event' && envelope.refs.event === 'mr_comment') {
    const task = host.store.getTask(options.reviewTaskId);
    if (task?.state === 'review' && task.project_id === trigger.project_id && task.branch === options.reviewBranch) return task;
  }
  return envelope.refs.targetRef ? host.store.automation.targetSession(trigger.id, envelope.refs.targetRef) : undefined;
}

/** “同一事由”指纹：来源、目标引用与正文决定；格式稳定，便于未处理去重（FR-6.28）。 */
export function proposalReasonFingerprint(envelope: InboundEnvelope): string {
  return sha256(`${envelope.source}:${envelope.refs.targetRef ?? ''}:${envelope.text}`);
}

/**
 * 触发前检查（AC-V3-17 / FR-7.8）：任一不满足就记一次跳过并写明原因，不排队补跑。
 * 顺序固定：紧急停用 → 规则停用 → 员工不在线 → 每日上限 → 规则并发上限 → 员工同时进行上限
 * → 同一事由已有未处理提案。
 */
export function triggerSkipReason(host: { store: Store; killSwitch(): boolean }, trigger: TriggerRow, envelope: InboundEnvelope,
  now: Date, options: InboundOptions = {}): TriggerOutcome | null {
  const { store } = host;
  if (host.killSwitch()) return 'skipped_killswitch';
  if (trigger.state !== 'enabled' && !options.trial) return 'skipped_disabled';
  if (store.mustEmployee(trigger.employee_id).state !== 'ready') return 'skipped_employee_offline';
  if (store.automation.dailyCreated(trigger.id, now) >= trigger.daily_limit) return 'skipped_limit';
  if (store.automation.activeCount(trigger.id) >= trigger.max_concurrency) return 'skipped_concurrency';
  const { limits } = budgetSettings(store, undefined);
  if (store.automation.employeeActiveCount(trigger.employee_id) >= limits.maxConcurrentWorkItems) return 'skipped_employee_limit';
  if (isWeeklyBudgetExceeded(store.automation.employeeWeeklyWallMs(trigger.employee_id, now), limits)) return 'skipped_employee_limit';
  if (trigger.mode === 'propose' && store.automation.openProposal(trigger.id, proposalReasonFingerprint(envelope))) return 'skipped_proposal_duplicate';
  return null;
}

function response(store: Store, outcome: TriggerOutcome, sessionId: string | null): InboundResult {
  const task = sessionId ? store.getTask(sessionId) : undefined;
  return { outcome, ...(sessionId ? { sessionId } : {}), ...(task ? { publicNumber: task.public_number } : {}) };
}

export async function ingest<Prepared>(host: InboundHost<Prepared>, envelope: InboundEnvelope, triggerId: string, options: InboundOptions = {}): Promise<InboundResult> {
  const { store } = host;
  const now = options.now ?? new Date();
  for (let attempt = 0; attempt < 3; attempt++) {
    const trigger = store.automation.mustTrigger(triggerId);
    const existing = store.automation.inboundByKey(envelope.dedupeKey);
    if (existing) {
      if (!store.automation.triggerRun(triggerId, existing.id)) {
        store.atomic(() => store.automation.insertRun({ triggerId, inboundId: existing.id, outcome: 'skipped_dedupe', sessionId: existing.session_id, at: now.toISOString() }));
      }
      return response(store, existing.outcome ?? 'skipped_dedupe', existing.session_id);
    }
    if (options.trial && options.expectedVersion !== trigger.version) throw new RdError(ErrorCodes.version_conflict, '规则已变化，请刷新后重试');
    const needsPreparation = triggerSkipReason(host, trigger, envelope, now, options) === null &&
      !target(host, trigger, envelope, options);
    const prepared = needsPreparation ? await host.prepare(trigger, envelope) : undefined;
    const result = store.atomic(() => {
      const current = store.automation.mustTrigger(triggerId);
      const duplicate = store.automation.inboundByKey(envelope.dedupeKey);
      if (duplicate) {
        if (!store.automation.triggerRun(triggerId, duplicate.id)) store.automation.insertRun({ triggerId, inboundId: duplicate.id, outcome: 'skipped_dedupe', sessionId: duplicate.session_id, at: now.toISOString() });
        return { value: response(store, duplicate.outcome ?? 'skipped_dedupe', duplicate.session_id), task: undefined };
      }
      if (options.trial && options.expectedVersion !== current.version) throw new RdError(ErrorCodes.version_conflict, '规则已变化，请刷新后重试');
      const destination = target(host, current, envelope, options);
      const canCreate = triggerSkipReason(host, current, envelope, now, options) === null && !destination;
      if (canCreate && (!prepared || current.version !== trigger.version)) return { retry: true as const };
      const inbound = store.automation.insertInbound(envelope, triggerId, now.toISOString());
      let outcome: TriggerOutcome;
      let task: TaskRow | undefined;
      let dispatch = false;
      // 触发前检查只管“新建工作项”；已有目标工作项时只补充来源，不再受上限影响。
      const blocked = triggerSkipReason(host, current, envelope, now, options);
      if (host.killSwitch()) outcome = 'skipped_killswitch';
      else if (current.state !== 'enabled' && !options.trial) outcome = 'skipped_disabled';
      else if (destination) {
        if (destination.state === 'review' && envelope.source === 'gitlab_event' && envelope.refs.event === 'mr_comment') {
          task = host.rework(destination, envelope.text); outcome = 'reworked'; dispatch = true;
        } else {
          store.addInput(destination.id, 'note', envelope.text);
          task = store.systemPatch(destination.id, { stopping: destination.stopping });
          store.event({ taskId: task.id, runId: store.listRuns(task.id).at(-1)?.id ?? null, type: 'timeline.step', payload: { summary: '已记录来源补充', stage: 'note' } });
          outcome = 'appended';
        }
      } else if (blocked) outcome = blocked;
      else {
        if (options.trial) {
          const next = transitionTrigger(current.state, 'start_trial');
          store.automation.patchTrigger(triggerId, current.version, { state: next, state_reason: null });
          store.automation.triggerEvent(triggerId, 'trigger.trial_started', {});
        }
        task = host.insert(current, envelope, prepared!, inbound.id, Boolean(options.trial));
        outcome = 'created'; dispatch = true;
      }
      store.automation.setInboundOutcome(inbound.id, outcome, task?.id ?? null, outcome.startsWith('skipped_') ? outcome : null);
      store.automation.insertRun({ triggerId, inboundId: inbound.id, outcome, sessionId: task?.id, slotKey: options.slotKey, trial: options.trial, at: now.toISOString() });
      // “上限/前置检查”类跳过记 `trigger.limit`（停用与紧急停用是状态提示，仍记 `trigger.run`）。
      const limited = ['skipped_limit', 'skipped_concurrency', 'skipped_employee_offline', 'skipped_employee_limit',
        'skipped_missed', 'skipped_proposal_duplicate'].includes(outcome);
      store.automation.triggerEvent(triggerId, limited ? 'trigger.limit' : 'trigger.run', { inboundEventId: inbound.id, outcome, sessionId: task?.id ?? null });
      if (limited) store.audit('trigger.limit', skipReasonText(outcome), { employeeId: current.employee_id });
      return { value: response(store, outcome, task?.id ?? null), task: dispatch ? task : undefined };
    });
    if ('retry' in result) continue;
    if (result.task) await host.dispatch(result.task);
    return result.value;
  }
  throw new RdError(ErrorCodes.version_conflict, '规则正在变化，请重试');
}

/** 跳过原因的平台侧文案（界面与审计都用它，不回显内部状态名）。 */
export function skipReasonText(outcome: TriggerOutcome): string {
  const labels: Partial<Record<TriggerOutcome, string>> = {
    skipped_limit: '规则达到每日上限',
    skipped_concurrency: '规则达到同时进行上限',
    skipped_employee_offline: '员工已暂停或离线',
    skipped_employee_limit: '员工同时进行的工作项已达上限',
    skipped_missed: '错过的定时不补跑',
    skipped_proposal_duplicate: '同一事由已有未处理的提案',
    skipped_killswitch: '紧急停用中',
    skipped_disabled: '规则已停用',
  };
  return labels[outcome] ?? '规则未触发';
}
