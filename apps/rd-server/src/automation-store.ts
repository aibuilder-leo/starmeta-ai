import { randomUUID } from 'node:crypto';
import { ErrorCodes, GateAction, RdError, sha256, type InboundEnvelope, type OutboxState, type TaskKind, type TriggerDefinition, type TriggerKind, type TriggerState, type WorkKind } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';
import type { TaskRow } from './store';
import { sanitizeEvidenceText } from './evidence-text';
import { platformQuestion, type StoredQuestion } from './platform-questions';

export type TriggerOutcome = 'created' | 'appended' | 'reworked' | 'skipped_limit' | 'skipped_concurrency' | 'skipped_dedupe' | 'skipped_disabled' | 'skipped_killswitch' | 'skipped_employee_offline' | 'skipped_employee_limit' | 'skipped_missed' | 'skipped_proposal_duplicate' | 'ignored' | 'needs_project';
export interface TriggerRow {
  id: string; name: string; kind: TriggerKind; spec_json: string; task_kind: TaskKind; employee_id: string;
  project_id: string; goal_template: string; runner_pref: string; budget_json: string; daily_limit: number;
  max_concurrency: number; consecutive_failure_limit: number; state: TriggerState; state_reason: string | null;
  next_run_at: string | null; consecutive_failures: number; api_token_hash: string | null; approved_version: number | null;
  work_kind: WorkKind | null; mode: 'act' | 'propose'; duty: number;
  version: number; request_id: string; request_hash: string; created_at: string; updated_at: string;
}
export interface InboundRow {
  id: string; source: string; dedupe_key: string; occurred_at: string; received_at: string; actor_json: string;
  text_digest: string; refs_json: string; project_hint: string | null; employee_hint: string | null;
  trigger_id: string | null; outcome: TriggerOutcome | null; session_id: string | null; reason: string | null;
}
export interface TriggerRunRow {
  id: string; trigger_id: string; inbound_event_id: string; slot_key: string | null; session_id: string | null;
  outcome: TriggerOutcome; trial: number; at: string; public_number?: string | null;
}
export interface OutboxRow {
  id: string; channel: string; session_id: string; kind: string; target_json: string; payload_json: string;
  dedupe_key: string; state: OutboxState; attempts: number; next_attempt_at: string | null; last_error: string | null;
  external_ref: string | null; created_at: string; updated_at: string;
}

const id = (prefix: string) => `${prefix}_${randomUUID()}`;
const triggerColumns = new Set([
  'name', 'spec_json', 'goal_template', 'runner_pref', 'budget_json', 'daily_limit', 'max_concurrency',
  'consecutive_failure_limit', 'state', 'state_reason', 'next_run_at', 'consecutive_failures', 'approved_version',
  'work_kind', 'task_kind', 'mode', 'duty', 'api_token_hash',
]);
const outboxColumns = new Set(['state', 'attempts', 'next_attempt_at', 'last_error', 'external_ref']);

export function shanghaiDayRange(now: Date): [string, string] {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).map((part) => [part.type, part.value]));
  const start = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) - 8 * 60 * 60 * 1000;
  return [new Date(start).toISOString(), new Date(start + 24 * 60 * 60 * 1000).toISOString()];
}

export class AutomationStore {
  constructor(private readonly db: Db, private readonly now: () => string) {}

  insertTrigger(def: TriggerDefinition, requestId: string, hash: string, tokenHash: string | null): TriggerRow {
    const triggerId = id('trg'); const now = this.now();
    this.db.run(`INSERT INTO triggers(id,name,kind,spec_json,task_kind,employee_id,project_id,goal_template,runner_pref,
      budget_json,daily_limit,max_concurrency,consecutive_failure_limit,state,api_token_hash,request_id,request_hash,created_at,updated_at,
      work_kind,mode,duty)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?,?,?,?,?,?)`, triggerId, def.name, def.spec.kind, JSON.stringify(def.spec),
    def.taskKind, def.employeeId, def.projectId, def.goalTemplate, def.runnerPref, JSON.stringify(def.budget),
    def.dailyLimit, def.maxConcurrency, def.consecutiveFailureLimit, tokenHash, requestId, hash, now, now,
    def.workKind ?? null, def.mode, def.duty ? 1 : 0);
    return this.mustTrigger(triggerId);
  }

  getTrigger(id: string): TriggerRow | undefined { return this.db.get('SELECT * FROM triggers WHERE id = ?', id); }
  mustTrigger(id: string): TriggerRow {
    const row = this.getTrigger(id);
    if (!row) throw new RdError(ErrorCodes.not_found, '自动规则不存在');
    return row;
  }
  triggerByRequest(requestId: string): TriggerRow | undefined { return this.db.get('SELECT * FROM triggers WHERE request_id = ?', requestId); }
  triggers(): TriggerRow[] { return this.db.all('SELECT * FROM triggers ORDER BY created_at DESC, id DESC'); }

  patchTrigger(id: string, expectedVersion: number, patch: Record<string, string | number | null>): TriggerRow {
    const entries = Object.entries(patch);
    if (entries.some(([key]) => !triggerColumns.has(key))) throw new Error('Invalid trigger patch');
    const assignments = entries.map(([key]) => `${key} = ?`);
    const result = this.db.run(`UPDATE triggers SET ${assignments.join(', ')}${entries.length ? ', ' : ''}version = version + 1, updated_at = ? WHERE id = ? AND version = ?`,
      ...entries.map(([, value]) => value), this.now(), id, expectedVersion);
    if (!result.changes) {
      this.mustTrigger(id);
      throw new RdError(ErrorCodes.version_conflict, '规则已变化，请刷新后重试');
    }
    return this.mustTrigger(id);
  }
  updateSchedule(id: string, previous: string | null, next: string | null): boolean {
    return this.db.run('UPDATE triggers SET next_run_at = ?, updated_at = ? WHERE id = ? AND state = ? AND next_run_at IS ?',
      next, this.now(), id, 'enabled', previous).changes > 0;
  }

  triggerEvent(triggerId: string, type: string, payload: unknown): void {
    this.db.run('INSERT INTO trigger_events(trigger_id,type,payload_json,at) VALUES(?,?,?,?)', triggerId, type, JSON.stringify(payload), this.now());
  }
  triggerEvents(triggerId: string): Array<{ id: number; type: string; payload_json: string; at: string }> {
    return this.db.all('SELECT id,type,payload_json,at FROM trigger_events WHERE trigger_id = ? ORDER BY id DESC LIMIT 20', triggerId);
  }

  inboundByKey(key: string): InboundRow | undefined { return this.db.get('SELECT * FROM inbound_events WHERE dedupe_key = ?', key); }
  inboundById(id: string): InboundRow | undefined { return this.db.get('SELECT * FROM inbound_events WHERE id = ?', id); }
  insertInbound(envelope: InboundEnvelope, triggerId: string | null, now: string, textDigest?: string): InboundRow {
    const inboundId = id('in');
    this.db.run(`INSERT INTO inbound_events(id,source,dedupe_key,occurred_at,received_at,actor_json,text_digest,refs_json,project_hint,employee_hint,trigger_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`, inboundId, envelope.source, envelope.dedupeKey, envelope.occurredAt, now,
    JSON.stringify(envelope.actor), textDigest ?? sha256(envelope.text), JSON.stringify(envelope.refs), envelope.projectHint ?? null, envelope.employeeHint ?? null, triggerId);
    return this.db.get<InboundRow>('SELECT * FROM inbound_events WHERE id = ?', inboundId)!;
  }
  setInboundOutcome(inboundId: string, outcome: TriggerOutcome, sessionId: string | null, reason: string | null = null): void {
    this.db.run('UPDATE inbound_events SET outcome = ?, session_id = ?, reason = ? WHERE id = ?', outcome, sessionId, reason, inboundId);
  }
  triggerRun(triggerId: string, inboundId: string): TriggerRunRow | undefined {
    return this.db.get('SELECT * FROM trigger_runs WHERE trigger_id = ? AND inbound_event_id = ?', triggerId, inboundId);
  }
  insertRun(input: { triggerId: string; inboundId: string; outcome: TriggerOutcome; sessionId?: string | null; slotKey?: string | null; trial?: boolean; at: string }): void {
    this.db.run(`INSERT OR IGNORE INTO trigger_runs(id,trigger_id,inbound_event_id,slot_key,session_id,outcome,trial,at)
      VALUES(?,?,?,?,?,?,?,?)`, id('trun'), input.triggerId, input.inboundId, input.slotKey ?? null, input.sessionId ?? null,
    input.outcome, input.trial ? 1 : 0, input.at);
  }
  runs(triggerId: string, projectId?: string): TriggerRunRow[] {
    return this.db.all(`SELECT r.*, t.public_number FROM trigger_runs r LEFT JOIN tasks t ON t.id = r.session_id
      WHERE r.trigger_id = ? AND (? IS NULL OR r.session_id IS NULL OR t.project_id = ?)
      ORDER BY r.at DESC, r.rowid DESC LIMIT 20`, triggerId, projectId ?? null, projectId ?? null);
  }
  dailyCreated(triggerId: string, now: Date): number {
    const [start, end] = shanghaiDayRange(now);
    return this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM trigger_runs
      WHERE trigger_id = ? AND outcome = 'created' AND at >= ? AND at < ?`, triggerId, start, end)!.n;
  }
  activeCount(triggerId: string): number {
    return this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE trigger_id = ?
      AND state NOT IN ('done','partial','cancelled','failed')`, triggerId)!.n;
  }
  targetSession(triggerId: string, targetRef: string): TaskRow | undefined {
    return this.db.get(`SELECT * FROM tasks WHERE trigger_id = ? AND json_extract(source_ref_json, '$.targetRef') = ?
      AND state NOT IN ('done','partial','cancelled') ORDER BY created_at DESC LIMIT 1`, triggerId, targetRef);
  }
  reviewByBranch(projectId: string, branch: string): TaskRow | undefined {
    return this.db.get(`SELECT * FROM tasks WHERE project_id = ? AND branch = ? AND state = 'review' LIMIT 1`, projectId, branch);
  }

  /** 员工进行中的工作项（值守触发前检查：同时进行上限，PRD 参数表 = 2）。 */
  employeeActiveCount(employeeId: string): number {
    return this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE employee_id = ?
      AND state IN ('queued','understanding','running','verifying')`, employeeId)!.n;
  }

  /** 员工过去 7 天累计运行时长（毫秒）：供 PRD 60 小时/周主动工作预算上限拦截。 */
  employeeWeeklyWallMs(employeeId: string, now: Date): number {
    const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.db.all<{ budget_json: string }>(
      'SELECT budget_json FROM tasks WHERE employee_id = ? AND updated_at >= ?',
      employeeId, since,
    );
    let total = 0;
    for (const row of rows) {
      try {
        const spent = (JSON.parse(row.budget_json) as { spentMs?: unknown }).spentMs;
        if (typeof spent === 'number' && Number.isFinite(spent) && spent > 0) total += spent;
      } catch { /* ignore malformed historical budget */ }
    }
    return total;
  }

  /** 同一职责下、同一事由指纹的未处理提案（FR-6.28：未处理期间不重复提案）。 */
  openProposal(triggerId: string, reasonFingerprint: string): TaskRow | undefined {
    return this.db.get(`SELECT * FROM tasks WHERE trigger_id = ? AND work_kind = 'proposal'
      AND json_extract(source_ref_json, '$.reasonFingerprint') = ?
      AND state NOT IN ('done','partial','cancelled','failed','stopped') ORDER BY created_at DESC LIMIT 1`, triggerId, reasonFingerprint);
  }

  /** 最近连续失败的次数（FR-7.6：连续 3 次失败自动暂停）。只统计已结束的工作项。 */
  consecutiveFailures(triggerId: string): number {
    const rows = this.db.all<{ state: string }>(`SELECT state FROM tasks WHERE trigger_id = ?
      AND state IN ('done','partial','cancelled','failed','stopped') ORDER BY created_at DESC, rowid DESC LIMIT 20`, triggerId);
    let count = 0;
    for (const row of rows) {
      if (row.state !== 'failed') break;
      count += 1;
    }
    return count;
  }
  questionWaits(): Array<TaskRow & { human_id: string; human_payload: string; human_created_at: string }> {
    return this.db.all(`SELECT t.*, h.id AS human_id, h.payload_json AS human_payload, h.created_at AS human_created_at
      FROM tasks t JOIN human_requests h ON h.task_id = t.id AND h.type = 'question' AND h.status = 'open'
      WHERE t.autonomy_policy = 'v2_publish' AND t.state = 'waiting' AND t.wait_reason = 'question'`);
  }
  lastReminderAt(taskId: string): string | undefined {
    const event = this.db.get<{ at: string; payload_json: string }>("SELECT at,payload_json FROM run_events WHERE task_id = ? AND type = 'question.reminder' ORDER BY id DESC LIMIT 1", taskId);
    return event ? (JSON.parse(event.payload_json) as { reminderAt?: string }).reminderAt ?? event.at : undefined;
  }

  enqueue(task: TaskRow, kind: string, version: string, summary: string, details?: unknown): void {
    if (task.source_kind !== 'gitlab_event' && task.source_kind !== 'im_wps') return;
    const refs = JSON.parse(task.source_ref_json) as { targetRef?: string; chatId?: string };
    const now = this.now();
    const target = task.source_kind === 'im_wps' ? { chatId: refs.chatId } : { projectId: task.project_id, targetRef: refs.targetRef ?? null };
    const payload = task.source_kind === 'im_wps' ? this.wpsCard(task, kind, details) :
      { kind, summary, publicNumber: task.public_number, sessionUrl: `/#/s/${encodeURIComponent(task.public_number)}` };
    this.db.run(`INSERT OR IGNORE INTO outbox(id,channel,session_id,kind,target_json,payload_json,dedupe_key,state,attempts,next_attempt_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,'pending',0,?,?,?)`, id('out'), task.source_kind === 'gitlab_event' ? 'gitlab_note' : 'im_wps',
    task.id, kind, JSON.stringify(target), JSON.stringify(payload),
    `${task.id}:${kind}:${version}`, now, now, now);
  }
  private wpsCard(task: TaskRow, kind: string, details: unknown): Record<string, unknown> {
    const sessionUrl = `/#/s/${encodeURIComponent(task.public_number)}`;
    // R2 发布待核对：固定摘要，只允许到 Web 处理；不带按钮动作、远端信息或错误文本。
    if (kind === 'publish.unknown') {
      return { kind, summary: '发布结果待核对', sessionId: task.id, publicNumber: task.public_number, sessionUrl,
        actions: [{ label: '到 Web 处理', url: sessionUrl }] };
    }
    const clean = (text: string) => sanitizeEvidenceText(text, { maxBytes: 800 }).text.slice(0, 200);
    const employee = this.db.get<{ name: string }>('SELECT name FROM employees WHERE id = ?', task.employee_id);
    const project = this.db.get<{ name: string }>('SELECT name FROM projects WHERE id = ?', task.project_id);
    const assignment = this.db.get<{ payload_json: string }>("SELECT payload_json FROM run_events WHERE task_id = ? AND type = 'session.assigned' ORDER BY id LIMIT 1", task.id);
    const assigned = assignment ? JSON.parse(assignment.payload_json) as { reassignedFrom?: string; reassignReason?: string } : {};
    const data = details && typeof details === 'object' ? details as { gateId?: string; questions?: StoredQuestion[] } : {};
    const gate = data.gateId ? this.db.get<{ action_json: string; summary_json: string }>('SELECT action_json,summary_json FROM gates WHERE id = ?', data.gateId) : undefined;
    const gateSummary = gate ? JSON.parse(gate.summary_json) as { ruleIds: string[]; what: string; consequence: string } : undefined;
    const gateAction = gate ? GateAction.parse(JSON.parse(gate.action_json)) : undefined;
    const webOnly = gateSummary?.ruleIds.includes('out_of_scope') || gateAction?.kind === 'push' ||
      gateAction?.kind === 'delete_paths' || gateAction?.kind === 'budget';
    const questions = data.questions ?? [];
    const trusted = questions.map((question) => question.platformOwned === true ? platformQuestion(question) : undefined);
    const safeQuestions = questions.length > 0 && trusted.every(Boolean);
    const evidence = kind === 'delivery.ready' ? this.db.get<{ tests_json: string; checks_json: string }>(
      'SELECT tests_json,checks_json FROM evidence WHERE task_id = ? AND delivery_version = ? ORDER BY rowid DESC LIMIT 1', task.id, task.delivery_version) :
      kind === 'session.failed' ? this.db.get<{ tests_json: string; checks_json: string }>(
        'SELECT tests_json,checks_json FROM evidence WHERE task_id = ? ORDER BY rowid DESC LIMIT 1', task.id) : undefined;
    const counts = { pass: 0, fail: 0, unverified: 0 };
    if (evidence) {
      const checks = JSON.parse(evidence.checks_json) as Array<{ result?: string }>;
      const tests = JSON.parse(evidence.tests_json) as Array<{ status?: string }>;
      for (const result of [...checks.map((check) => check.result), ...tests.map((test) => test.status)]) {
        if (result === 'pass') counts.pass++; else if (result === 'fail') counts.fail++; else counts.unverified++;
      }
    }
    const summary = kind === 'session.created' ? '会话已创建' : kind === 'gate.opened' ? '需要人工确认' :
      kind === 'question.asked' ? `有 ${questions.length} 个问题需要你回答` :
        kind === 'delivery.ready' ? '交付待审阅' : kind === 'session.failed' ? '会话执行失败' : '会话状态已更新';
    return { kind, summary, sessionId: task.id, publicNumber: task.public_number, sessionUrl,
      ...(kind === 'session.created' ? { employee: clean(employee?.name ?? ''), project: clean(project?.name ?? '') } : {}),
      ...(kind === 'session.created' && assigned.reassignReason ? { reassignedFrom: assigned.reassignedFrom, reassignReason: assigned.reassignReason,
        reassignmentSummary: ({ not_bound: '原员工未绑定该项目', kind_mismatch: '原员工不支持任务类型', not_ready: '原员工未就绪' } as Record<string, string>)[assigned.reassignReason] ?? '已改派' } : {}),
      ...(kind === 'gate.opened' && data.gateId ? { gateId: data.gateId, expectedVersion: task.version,
        ...(gateSummary ? { ruleLabel: gateSummary.what, ruleIds: gateSummary.ruleIds, consequence: gateSummary.consequence,
          paths: gateAction?.kind === 'write_paths' || gateAction?.kind === 'delete_paths' ? gateAction.paths.map(clean) : [] } : {}),
        actions: webOnly ? [{ label: '到 Web 处理', url: sessionUrl }] : [
          { label: '批准', kind: 'gate_decision', gateId: data.gateId, decision: 'approve', expectedVersion: task.version },
          { label: '拒绝', kind: 'gate_decision', gateId: data.gateId, decision: 'reject', expectedVersion: task.version, noteRequired: true },
        ] } : {}),
      ...(kind === 'question.asked' && safeQuestions ? { expectedVersion: task.version, questions: trusted.map((question) =>
        ({ id: question!.id, prompt: question!.prompt, options: question!.options.map((option) =>
          ({ id: option.id, label: option.label, kind: 'choice', questionId: question!.id })) })),
        actions: [{ label: '提交回答', kind: 'answer', expectedVersion: task.version }] } :
        kind === 'question.asked' ? { actions: [{ label: '到 Web 回答', url: sessionUrl }] } : {}),
      ...(['delivery.ready', 'session.failed'].includes(kind) ? { deliveryVersion: task.delivery_version, counts, branch: clean(task.branch) } : {}) };
  }
  enqueueWpsReply(inboundId: string, chatId: string): void {
    const now = this.now();
    this.db.run(`INSERT OR IGNORE INTO outbox(id,channel,session_id,kind,target_json,payload_json,dedupe_key,state,attempts,next_attempt_at,created_at,updated_at)
      VALUES(?,'im_wps',?,'project.required',?,?,?,'pending',0,?,?,?)`, id('out'), inboundId, JSON.stringify({ chatId }),
    JSON.stringify({ kind: 'project.required', summary: '请到 Web 选择项目' }), `${inboundId}:project.required`, now, now, now);
  }
  enqueueWpsUpdate(task: TaskRow, actionId: string, messageId: string | undefined, cardKey: string, summary: string): void {
    const refs = JSON.parse(task.source_ref_json) as { chatId: string }; const now = this.now();
    this.db.run(`INSERT OR IGNORE INTO outbox(id,channel,session_id,kind,target_json,payload_json,dedupe_key,state,attempts,next_attempt_at,created_at,updated_at)
      VALUES(?,'im_wps',?,'card.update',?,?,?,'pending',0,?,?,?)`, id('out'), task.id,
    JSON.stringify({ chatId: refs.chatId, messageId, cardKey }), JSON.stringify({ kind: 'card.update', summary }),
    `wps-action:${actionId}`, now, now, now);
  }
  outboxForSession(sessionId: string): OutboxRow[] {
    return this.db.all("SELECT * FROM outbox WHERE session_id = ? AND channel = 'im_wps' ORDER BY created_at,rowid", sessionId);
  }
  dueOutbox(now: string): OutboxRow[] {
    return this.db.all(`SELECT * FROM outbox WHERE state = 'unknown' OR
      (state IN ('pending','failed_retryable') AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
      ORDER BY state='unknown',created_at LIMIT 100`, now);
  }
  recoverOutbox(): void {
    this.db.run("UPDATE outbox SET state = 'unknown', last_error = 'interrupted', updated_at = ? WHERE state = 'sending'", this.now());
  }
  patchOutbox(id: string, expectedState: OutboxState, patch: Record<string, string | number | null>): boolean {
    const entries = Object.entries(patch);
    if (entries.some(([key]) => !outboxColumns.has(key))) throw new Error('Invalid outbox patch');
    const result = this.db.run(`UPDATE outbox SET ${entries.map(([key]) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND state = ?`,
      ...entries.map(([, value]) => value), this.now(), id, expectedState);
    return result.changes > 0;
  }
}
