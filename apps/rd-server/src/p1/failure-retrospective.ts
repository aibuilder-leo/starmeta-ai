import { DeliveryEventV1, FailureRetrospectiveAnalysis, testCaseCounts, type FailureRetrospectiveView } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { persistedTestEvidence, sanitizeEvidenceText } from '../evidence-text';
import type { TaskRow, RunRow } from '../store';

type FailedEvent = Extract<DeliveryEventV1, { kind: 'task.failed' }>;
export type FailureSnapshot = NonNullable<FailedEvent['payload']['failure']>;

const clean = (value: string, maxBytes: number, balanced = false) => sanitizeEvidenceText(value, { maxBytes, redactLocalPaths: true, balanced }).text;
const json = (value: string | null): Record<string, unknown> => {
  try { const parsed: unknown = JSON.parse(value ?? '{}'); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; } catch { return {}; }
};
// A generic agent command exit is weaker than independent verification (e.g. a search may exit 1).
// Keep the existing corroboration rule for command-only snapshots, not as a gate for verified failures.
const COMMAND_ONLY_FAILURES = ['verification_failed', 'execution_failed', 'integration_conflict'];
const eligibleFact = (fact: FailureSnapshot['facts'][number], reason: string) => fact.failed &&
  (fact.ref.startsWith('test:') || (fact.ref.startsWith('action:') && COMMAND_ONLY_FAILURES.includes(reason)));

/** A failed test or command is a fact, not proof that the employee caused the failure. */
export function failureEvidenceEligible(event: FailedEvent): boolean {
  return Boolean(event.payload.failure?.facts.some(fact => eligibleFact(fact, event.payload.reasonCode)));
}

function completedTestFailure(test: ReturnType<typeof persistedTestEvidence>[number]): boolean {
  if (test.status !== 'fail' || typeof test.exitCode !== 'number' || !Number.isSafeInteger(test.exitCode) || test.unknown > 0 || test.notRun > 0) return false;
  // Real case counters are stronger than a shell exit. An unavailable/denied runner or a shell
  // that could not start a command is not, by itself, an observed software test failure.
  if ((testCaseCounts(test)?.failed ?? 0) > 0) return true;
  return test.exitCode !== 0 && test.exitCode !== 126 && test.exitCode !== 127 && !test.reason;
}

function unsuccessfulCommand(data: Record<string, unknown>): boolean {
  return data.tool === 'command' && typeof data.exitCode === 'number' && Number.isSafeInteger(data.exitCode) &&
    data.exitCode > 0 && data.exitCode !== 126 && data.exitCode !== 127;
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
  // Inspect this run's evidence before deciding eligibility: the last exit reason need not
  // describe the earlier, independently observed failures.
  const capture = configured?.enabled === true && typeof configured.enabledAt === 'string' && run.ended_at >= configured.enabledAt;
  const facts: FailureSnapshot['facts'] = [];
  const append = (ref: string, text: string, failed = false, maxBytes = 750, balanced = false) => {
    if (facts.length < 24) facts.push({ ref, text: clean(text, maxBytes, balanced), failed });
  };
  if (capture) append('terminal', `终态失败：${reason}；运行结束原因：${run.end_reason ?? 'unknown'}；${typeof failure.message === 'string' ? failure.message : ''}`);
  const plan = capture && task.plan_version_id ? db.get<{ stages_json: string; acceptance_json: string; allowed_paths_json: string }>(
    'SELECT stages_json,acceptance_json,allowed_paths_json FROM plan_versions WHERE id=? AND task_id=?', task.plan_version_id, task.id) : undefined;
  if (plan) append('plan', `阶段：${plan.stages_json}\n验收：${plan.acceptance_json}\n允许路径：${plan.allowed_paths_json}`, false, 1500);
  const events = (type: string, limit: number) => capture ? db.all<{ id: number; payload_json: string }>(`
    SELECT id,payload_json FROM run_events WHERE task_id=? AND run_id=?
      AND type=? ORDER BY id DESC LIMIT ?`, task.id, run.id, type, limit) : [];
  // Prioritize independent verification and preserve earlier and later attempts.
  for (const event of events('verify.finished', 4)) {
    const payload = json(event.payload_json);
    const tests = persistedTestEvidence(payload.tests);
    append(`verify:${event.id}`, `平台验证 passed=${String(payload.passed)}; rangeCheck=${JSON.stringify(payload.rangeCheck)}; `
      + tests.map(t => `${t.commandId}: ${t.status}, exit=${t.exitCode}${t.reason ? `, reason=${t.reason}` : ''}`).join('; '));
    let failed = 0;
    for (const [i, test] of tests.entries()) {
      if (payload.passed !== false || !completedTestFailure(test)) continue;
      const counts = testCaseCounts(test);
      append(`test:${event.id}:${i}`, `${test.commandId} ${test.cmd}; status=${test.status}; exitCode=${test.exitCode}` +
        `${counts ? `; cases passed=${counts.passed}, failed=${counts.failed}` : ''}\n${test.log.text}`, true, 1600, true);
      if (++failed >= 2) break;
    }
  }
  const actions = events('agent.action', 120).reverse();
  const unsuccessful = actions.filter(e => unsuccessfulCommand(json(e.payload_json))).slice(-5);
  const recent = [...new Map([...unsuccessful, ...actions.slice(-6)].map(e=>[e.id,e])).values()].sort((a,b)=>a.id-b.id);
  for (const event of recent) {
    const payload = json(event.payload_json);
    if (typeof payload.summary !== 'string') continue;
    append(`action:${event.id}`, payload.summary + (payload.tool === 'command' && typeof payload.exitCode === 'number' ? `; exitCode=${payload.exitCode}` : ''),
      COMMAND_ONLY_FAILURES.includes(reason) && unsuccessfulCommand(payload));
  }
  // No qualifying failure: retain only the status, not an unnecessary copy of goal/logs.
  const eligible = facts.some(fact => eligibleFact(fact, reason));
  const event = DeliveryEventV1.safeParse({
    schemaVersion: 1, eventId, kind: 'task.failed', projectId: task.project_id, taskId: task.id,
    deliveryVersion: null, responsibleUserId: null, actor: { kind: 'service', subjectId: 'failure-retrospective' },
    traceId: task.trace_id, occurredAt: run.ended_at,
    payload: { reasonCode: reason, failure: { runId: run.id, employeeId: task.employee_id, goal: eligible ? clean(task.goal, 2000) : '',
      checkpoint: clean(task.checkpoint ?? run.end_reason ?? 'unknown', 100), facts: eligible ? facts : [] } },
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
