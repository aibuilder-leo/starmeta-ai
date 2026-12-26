import { GrowthTrialPage, TRIAL_LIMITS, TrialRun, type CallerContext } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { practiceMemory, type P1Practice } from './learning-practice';
import type { ProjectAccess } from './ports';
import { bankSummary, type Design, scopeSql } from './trial-inputs';
import { changed, develop, fingerprint, type TrialTarget } from './trial-policy';
import { decision } from './trial-selector';
import { admitted, environment, programHash, type TrialResources } from './trial-verifier';

export type TrialContext = { db: Db; practice: P1Practice; access: ProjectAccess; resources?: TrialResources; now(): string };

export function plan(ctx: TrialContext, caller: CallerContext, target: TrialTarget) {
  const { db, access, resources, now } = ctx;
  const context = ctx.practice.current(caller, target, false);
  const { view, binding, item } = context;
  const { projectId, employeeId } = target;
  const ref = practiceMemory(item);
  const employee = db.get<{ role: string; revision: string | null; environment: string | null; version: number }>(`
    SELECT template_id AS role,active_revision_id AS revision,environment_id AS environment,version
    FROM employees WHERE id=? AND state='ready'`, employeeId);
  if (!employee) throw changed();
  const design = develop(db, access, caller, target, item, ref, now, programHash);
  // Only the public development result chooses the contender. Private labels are opened later, at launch.
  const bank = bankSummary(db, context);
  const verifier = environment(resources?.provider) ?? null;
  const snapshot = {
    schema: 1, programHash, verifier, projectId, employeeId, employee, proposalId: item.id, version: item.version,
    source: ref ?? null, options: design.options, chosen: design.chosen, rule: design.rule,
    publicDraft: fingerprint([item.method, item.cases]), publicCorrect: design.currentCorrect, publicProof: design.publicProof,
    slots: view.slots, bank, pairs: view.pairs, controls: TRIAL_LIMITS,
    evidence: item.evidence.map(({ summary: _summary, ...ids }) => ids),
  };
  return { binding, design, bank, context, snapshot, planHash: fingerprint(snapshot) };
}

export type Plan = ReturnType<typeof plan>;

type History = {
  id: string; candidate: string; fingerprint: string; plan_hash: string; attempt: number; budget_seconds: number;
  state: string; started_at: string; finished_at: string | null; elapsed_ms: number; steps: number;
  failure: string | null; report_json: string | null;
};

function publicRun(r: History) {
  return TrialRun.parse({
    id: r.id, candidate: r.candidate, fingerprint: r.fingerprint, attempt: r.attempt, budgetSeconds: r.budget_seconds,
    state: r.state, startedAt: r.started_at, elapsedMs: r.elapsed_ms, steps: r.steps,
    ...(r.finished_at ? { finishedAt: r.finished_at } : {}), ...(r.failure ? { failure: r.failure } : {}),
    ...(r.report_json ? { report: JSON.parse(r.report_json) } : {}),
  });
}

function isSpent(db: Db, { binding, context, planHash }: Plan) {
  // An unscored attempt may only be retried intact. Resealing or changing a version cannot reset its budget.
  return context.latest.some(slot => slot.goal_hash && db.get(`SELECT 1 FROM p1_trial_inputs i
    JOIN p1_trial_runs r ON r.id=i.run_id WHERE i.practice_hash=? AND r.project_id=? AND r.employee_id=?
    AND (r.state='completed' OR r.plan_hash<>?) LIMIT 1`, slot.goal_hash, binding[0], binding[1], planHash));
}

type Observation = NonNullable<GrowthTrialPage['observation']>;
const until = (start: string) => new Date(Date.parse(start) + TRIAL_LIMITS.observationDays * 86400000).toISOString();

/** Read-only, on demand. No hook in the real dispatch transaction and no extra task, memory use or model call. */
function observe(ctx: TrialContext, caller: CallerContext, current: Plan, eligible: string | null): Observation | null {
  const { db, access, resources } = ctx;
  const { binding, snapshot } = current;
  const observation = db.get<{ runId: string; startedAt: string; percent: Observation['percent']; seq: number; actor: string; issuer: string; epoch: number }>(`
    SELECT run_id AS runId,at AS startedAt,percent,seq,actor_id AS actor,actor_issuer AS issuer,permission_epoch AS epoch
    FROM p1_trial_actions WHERE ${scopeSql} AND action='observe' ORDER BY seq DESC LIMIT 1`, ...binding);
  if (!observation) return null;
  const { runId, startedAt, percent } = observation;
  const result: Observation = { runId, startedAt, percent, until: until(startedAt), sampled: 0, added: 0, removed: 0, state: 'watching' };
  const [projectId, employeeId] = binding;
  const now = ctx.now();
  const stopped = db.get<{ final_counts: string; at: string }>(
    "SELECT final_counts,at FROM p1_trial_actions WHERE run_id=? AND action='stop' AND seq>? ORDER BY seq LIMIT 1", runId, observation.seq);
  if (stopped) {
    const { sampled, added, removed } = JSON.parse(stopped.final_counts);
    return { ...result, state: 'stopped', until: stopped.at, sampled, added, removed };
  }
  if (eligible !== runId || resources?.disabled || !db.get(`SELECT 1 FROM p1_project_members m
    JOIN projects p ON p.id=m.project_id JOIN auth_users u ON u.id=m.user_id
    WHERE m.project_id=? AND m.role='owner' AND m.user_id=? AND u.issuer=? AND p.membership_version=?`,
  projectId, observation.actor, observation.issuer, observation.epoch)) return { ...result, state: 'changed' };
  if (now >= result.until) result.state = 'expired';
  // A private card or chat is never a project sample. For a team task require the original
  // authorizing owner, the reader and the employee to still be members of the linked group.
  const rows = db.all<{ id: string }>(`SELECT t.id FROM tasks t
    JOIN p1_growth_freezes f ON t.id=f.task_id AND t.id=f.root_task_id AND f.project_id=t.project_id
    WHERE t.project_id=? AND t.employee_id=? AND t.revision_id IS ? AND t.parent_task_id IS NULL
      AND COALESCE(t.root_task_id,t.id)=t.id AND COALESCE(t.trial,0)=0 AND t.deleted_at IS NULL
      AND ((t.source_kind IN ('web','api','gitlab_event','schedule')
            AND NOT EXISTS (SELECT 1 FROM group_works w WHERE w.task_id=t.id))
        OR (t.source_kind='task_card' AND CASE WHEN json_valid(t.source_ref_json) THEN EXISTS (
          SELECT 1 FROM group_works w JOIN chat_groups g ON g.id=w.group_id AND g.project_id=t.project_id AND g.archived=0
          JOIN chat_group_members a ON a.group_id=g.id AND a.member_kind='user' AND a.member_id=?
          JOIN chat_group_members b ON b.group_id=g.id AND b.member_kind='user' AND b.member_id=?
          JOIN chat_group_members e ON e.group_id=g.id AND e.member_kind='employee' AND e.member_id=t.employee_id
          WHERE w.task_id=t.id AND w.lead_id=t.employee_id AND w.id=t.source_ref_json->>'$.groupTeam.workId'
            AND w.group_id=t.source_ref_json->>'$.groupTeam.groupId'
        ) END))
      AND t.created_at>? AND t.created_at<=? ORDER BY t.created_at,t.id LIMIT 1000`,
  projectId, employeeId, snapshot.employee.revision, observation.actor, caller.subjectId, startedAt, now < result.until ? now : result.until);
  for (const task of rows) {
    if (result.sampled === TRIAL_LIMITS.maxObservations) break;
    if (parseInt(fingerprint([runId, task.id]).slice(0, 8), 16) % 100 >= percent) continue;
    access.require(caller, 'read', { kind: 'task', projectId, taskId: task.id });
    const row = db.get<{ goal: string }>('SELECT goal FROM tasks WHERE id=? AND project_id=?', task.id, projectId);
    if (row) observeOne(current.design, row.goal, result);
  }
  return result;
}

function observeOne(design: Design, goal: string, result: Observation) {
  const question = design.input(goal);
  const previous = decision(design.rule, question, 'current');
  const next = decision(design.rule, question, design.chosen.policy);
  result.sampled++;
  if (previous && !next) result.removed++;
  if (!previous && next) result.added++;
}

export function trialView(ctx: TrialContext, caller: CallerContext, current: Plan): GrowthTrialPage {
  const { db, resources } = ctx;
  const { binding, context, design, planHash, bank, snapshot } = current;
  const [projectId, employeeId, proposalId, version] = binding;
  const history = db.all<History>(`SELECT * FROM p1_trial_runs WHERE ${scopeSql} ORDER BY rowid DESC LIMIT 10`, ...binding);
  const runs = history.map(publicRun);
  const serial = db.get<{ seq: number }>(`SELECT COALESCE(MAX(seq),0) AS seq FROM p1_trial_actions WHERE ${scopeSql}`, ...binding)!.seq;
  const same = db.get<Pick<History, 'id' | 'attempt' | 'state'>>(`SELECT id,attempt,state FROM p1_trial_runs
    WHERE ${scopeSql} AND plan_hash=? ORDER BY attempt DESC LIMIT 1`, ...binding, planHash);
  const latest = runs[0];
  const blocked = (() => {
    if (resources?.disabled) return 'disabled';
    if (db.get("SELECT 1 FROM p1_trial_runs WHERE project_id=? AND employee_id=? AND state='running'", projectId, employeeId)) return 'running';
    if (context.view.slots.some(s => !s.sealed)) return 'checks';
    if (same?.state === 'completed' || (same && latest?.id !== same.id) || isSpent(db, current)) return 'spent';
    if (same && same.attempt >= TRIAL_LIMITS.maxAttempts) return 'limit';
    if (design.chosen.publicCorrect < design.currentCorrect) return 'source';
    if (!admitted(resources)) return 'unavailable';
    if (db.get('SELECT 1 FROM p1_trial_leases l JOIN p1_trial_runs r ON r.id=l.run_id WHERE r.project_id=? AND l.released_at IS NULL',
      projectId) || !resources?.canReserve(projectId)) return 'capacity';
    if (same?.state === 'failed') return 'retry';
    return null;
  })();
  const eligible = !resources?.disabled && same && latest?.id === same.id && latest.state === 'completed' &&
    latest.report.result === 'retain' ? latest.id : null;
  const observation = observe(ctx, caller, current, eligible);
  // Progress within a run does not invalidate the owner's cancellation token.
  const token = fingerprint([planHash, serial, latest?.id, latest?.state, observation?.state]);
  return GrowthTrialPage.parse({
    projectId, employeeId, proposalId, version, token, baseline: snapshot.source ? 'memory' : 'draft',
    publicTotal: design.publicTotal, currentCorrect: design.currentCorrect, options: design.options, chosen: design.chosen.policy,
    groups: bank.groups, additional: bank.additional, runs, eligible, observation, blocked,
  });
}
