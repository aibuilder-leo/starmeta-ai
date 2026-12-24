import { DeliveryEventV1, FailureRetrospectiveAnalysis, type FailureRetrospectiveView } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { persistedTestEvidence, sanitizeEvidenceText } from '../evidence-text';
import type { TaskRow, RunRow } from '../store';

type FailedEvent = Extract<DeliveryEventV1, { kind: 'task.failed' }>;
export type FailureSnapshot = NonNullable<FailedEvent['payload']['failure']>;

const clean = (value: string, maxBytes: number) => sanitizeEvidenceText(value, { maxBytes, redactLocalPaths: true }).text;
const json = (value: string | null): Record<string, unknown> => {
  try { const parsed: unknown = JSON.parse(value ?? '{}'); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; } catch { return {}; }
};
const LEARNABLE_FAILURES = ['verification_failed', 'execution_failed', 'integration_conflict'];

/** A failed test or command is a fact, not proof that the employee caused the failure. */
export function failureEvidenceEligible(event: FailedEvent): boolean {
  return LEARNABLE_FAILURES.includes(event.payload.reasonCode)
    && Boolean(event.payload.failure?.facts.some(fact => fact.failed));
}

/** Freeze the current run only, before a user can start a different run. Never read workspaces or raw provider logs. */
export function recordFailureRetrospectiveEvent(db: Db, task: TaskRow, run: RunRow | undefined): boolean {
  if (task.state !== 'failed' || !run || run.task_id !== task.id || run.status !== 'failed' || !run.ended_at ||
      task.parent_task_id || (task.work_kind ?? (task.task_kind === 'review' ? 'review' : 'code')) !== 'code') return false;
  const failure = json(task.failure_json);
  const reason = failure.code;
  if (typeof reason !== 'string') return false;
  const eventId = `failure-retrospective:${run.id}`;
  if (db.get('SELECT 1 FROM p1_domain_events WHERE event_id=?', eventId)) return false;
  const settings = json(db.get<{ settings_json: string }>('SELECT settings_json FROM projects WHERE id=?', task.project_id)?.settings_json ?? null).retrospective;
  const configured = settings as { enabled?: boolean; enabledAt?: string } | undefined;
  // Disabled projects and known runtime/infrastructure failures need only the status, not an extra log snapshot.
  const capture = configured?.enabled === true && typeof configured.enabledAt === 'string' && run.ended_at >= configured.enabledAt && LEARNABLE_FAILURES.includes(reason);
  const facts: FailureSnapshot['facts'] = [];
  const append = (ref: string, text: string, failed = false, maxBytes = 750) => {
    if (facts.length < 24) facts.push({ ref, text: clean(text, maxBytes), failed });
  };
  if (capture) append('terminal', `终态失败：${reason}；运行结束原因：${run.end_reason ?? 'unknown'}；${typeof failure.message === 'string' ? failure.message : ''}`);
  const plan = capture && task.plan_version_id ? db.get<{ stages_json: string; acceptance_json: string; allowed_paths_json: string }>(
    'SELECT stages_json,acceptance_json,allowed_paths_json FROM plan_versions WHERE id=? AND task_id=?', task.plan_version_id, task.id) : undefined;
  if (plan) append('plan', `阶段：${plan.stages_json}\n验收：${plan.acceptance_json}\n允许路径：${plan.allowed_paths_json}`, false, 1500);
  const events = capture ? db.all<{ id: number; type: string; payload_json: string }>(`
    SELECT id,type,payload_json FROM run_events WHERE task_id=? AND run_id=?
      AND type IN ('verify.finished','agent.action') ORDER BY id DESC LIMIT 120`, task.id, run.id).reverse() : [];
  // Prioritize independent verification and preserve earlier and later attempts.
  for (const event of events.filter(e => e.type === 'verify.finished').slice(-4).reverse()) {
    const payload = json(event.payload_json);
    const tests = persistedTestEvidence(payload.tests);
    append(`verify:${event.id}`, `平台验证 passed=${String(payload.passed)}; rangeCheck=${JSON.stringify(payload.rangeCheck)}; `
      + tests.map(t => `${t.commandId}: ${t.status}, exit=${t.exitCode}`).join('; '));
    let failed = 0;
    for (const [i, test] of tests.entries()) {
      if (test.status !== 'fail' || typeof test.exitCode !== 'number') continue;
      append(`test:${event.id}:${i}`, `${test.commandId} ${test.cmd}; status=${test.status}; exitCode=${test.exitCode}\n${test.log.text}`, true, 1200);
      if (++failed >= 2) break;
    }
  }
  const actions = events.filter(e => e.type === 'agent.action');
  const unsuccessful = actions.filter(e => { const data = json(e.payload_json); return data.tool === 'command' && typeof data.exitCode === 'number' && data.exitCode !== 0; }).slice(-5);
  const recent = [...new Map([...unsuccessful, ...actions.slice(-6)].map(e=>[e.id,e])).values()].sort((a,b)=>a.id-b.id);
  for (const event of recent) {
    const payload = json(event.payload_json);
    if (typeof payload.summary !== 'string') continue;
    append(`action:${event.id}`, payload.summary,
      payload.tool === 'command' && typeof payload.exitCode === 'number' && payload.exitCode !== 0);
  }
  const event = DeliveryEventV1.safeParse({
    schemaVersion: 1, eventId, kind: 'task.failed', projectId: task.project_id, taskId: task.id,
    deliveryVersion: null, responsibleUserId: null, actor: { kind: 'service', subjectId: 'failure-retrospective' },
    traceId: task.trace_id, occurredAt: run.ended_at,
    payload: { reasonCode: reason, failure: { runId: run.id, employeeId: task.employee_id, goal: capture ? clean(task.goal, 2000) : '',
      checkpoint: clean(task.checkpoint ?? run.end_reason ?? 'unknown', 100), facts } },
  });
  if (!event.success) return false;
  return Boolean(db.run(`INSERT OR IGNORE INTO p1_domain_events(event_id,project_id,task_id,kind,envelope_json) VALUES (?,?,?,?,?)`,
    eventId, task.project_id, task.id, event.data.kind, JSON.stringify(event.data)).changes);
}

/** Task-scoped projection; authorization remains with the existing session endpoint. */
export function failureRetrospectiveViews(db: Db, task: TaskRow): FailureRetrospectiveView[] {
  if (!db.get("SELECT 1 FROM pragma_table_info('p1_retrospectives') WHERE name='run_id'")) return [];
  return db.all<{ envelope_json: string; analysis_json: string | null; state: FailureRetrospectiveView['state'] | null;
    reason_code: string | null; memory_ids_json: string | null }>(`
    SELECT e.envelope_json,r.analysis_json,r.state,r.reason_code,r.memory_ids_json FROM p1_domain_events e
    LEFT JOIN p1_retrospectives r ON r.event_id=e.event_id
    WHERE e.task_id=? AND e.project_id=? AND e.kind='task.failed' ORDER BY e.cursor DESC LIMIT 10`, task.id, task.project_id)
    .flatMap(row => {
      const event = DeliveryEventV1.safeParse(json(row.envelope_json));
      if (!event.success || event.data.kind !== 'task.failed' || !event.data.payload.failure) return [];
      const snapshot = event.data.payload.failure;
      const analysis = FailureRetrospectiveAnalysis.safeParse(json(row.analysis_json));
      const value = analysis.success ? analysis.data : null;
      return [{ runId: snapshot.runId, occurredAt: event.data.occurredAt, reasonCode: event.data.payload.reasonCode,
        state: row.state ?? 'queued', skipReason: row.reason_code, analysis: value,
        facts: value ? snapshot.facts.filter(fact => value.evidence.includes(fact.ref)) : [],
        proposedCount: row.memory_ids_json ? (JSON.parse(row.memory_ids_json) as string[]).length : 0 }];
    });
}
