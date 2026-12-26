import { employeeTaskOutcome, ErrorCodes, ONBOARDING_GOAL, RdError, workScenario, WorkScenario, type EmployeeGrowthEvidence, type EmployeeTaskOutcome, type SourceKind, type TaskState, type WorkTarget } from '@starmeta-ai/contracts/rd';
import { readGrowthEvidence } from '../p1/growth-feedback';
import type { ControlPlaneDeps } from './deps';
import { activeMemoryConflict } from '../memory-conflicts';

/**
 * 员工统计（只读）：任务完成率、派活到首次通过验证的中位时长、最近任务与结果、没完成或返工的原因分布。
 * 原因只取平台记录（失败代码、验证未通过、超出计划范围、退回），不取员工自述。企业模式按调用者的项目范围过滤。
 */
export interface EmployeeStats {
  windowDays: number;
  growthEvidence: EmployeeGrowthEvidence;
  parallelShare: number | null;
  total: number; completed: number; completionRate: number | null; leadTimeMedianMs: number | null;
  recent: Array<{ taskId: string; publicNumber: string; title: string; outcome: EmployeeTaskOutcome; at: string }>;
  failureReasons: Array<{ code: string; count: number }>;
  /** 近 7 天每天交付通过（完成）的工作项数，最后一项是今天。 */
  daily: number[];
  /** 试用评估：新员工前 N 个已结束的任务（不含上岗体检）的质量汇总；不足 N 个时为收集中。 */
  trial: { required: number; finished: number; state: 'collecting' | 'ready'; firstPassRate: number | null; averageReworkRounds: number | null;
    verificationPassRate: number | null; outOfScopeCount: number; rejectReasons: string[] };
  /** 外部评测（只展示）：最近 10 条与平均分。 */
  evaluations: { average: number | null; items: Array<{ id: string; source: string; score: number; dimensions: Record<string, number>; note: string; taskId: string | null; at: string }> };
  /** 上岗体检：最近一次体检任务的状态与报告结论。 */
  onboarding: { taskId: string; publicNumber: string; state: string; conclusion: string | null; confidence: string | null; gaps: string[] } | null;
  queue: Array<{ taskId: string; publicNumber: string; title: string }>;
  /** 窗口内主任务按研发场景的数量（子任务随主任务计）。 */
  scenarios: Record<WorkScenario, { total: number; completed: number }>;
  /** 自进化动态：员工范围新增的记忆（学到）与被退回的交付（被纠正）。 */
  evolution: Array<{ type: 'learn' | 'fix' | 'noted' | 'conflict'; text: string; source: string; at: string;
    /** T5 任务级学习：类别、对未来的帮助与证据；冲突时附带新旧两条记忆，供人选择。 */
    category?: 'rule' | 'coding' | 'description' | 'execution'; failureRetrospective?: boolean; confidence?: number; futureScore?: number; futureWhy?: string; evidence?: string[];
    projectId?: string; memory?: { id: string; version: number; state: string }; conflict?: { id: string; version: number; text: string; state: string; canReplace: boolean } }>;
}

export function employeeStats(deps: Pick<ControlPlaneDeps, 'store'>, employeeId: string, days: number, projectIds?: readonly string[], now = new Date(), authorized = false): EmployeeStats {
  const employee = deps.store.getEmployee(employeeId);
  if (!employee || (!authorized && projectIds !== undefined && !deps.store.employeeProjects(employeeId).some((id) => projectIds.includes(id)))) {
    throw new RdError(ErrorCodes.not_found, '员工不存在');
  }
  const windowDays = Math.max(1, Math.min(90, Math.trunc(days) || 30));
  const since = new Date(now.getTime() - windowDays * 86_400_000).toISOString();
  const db = deps.store.database;
  const scope = projectIds === undefined ? '' : `AND t.project_id IN (${projectIds.map(() => '?').join(',') || "''"})`;
  const rows = db.all<{ id: string; public_number: string; title: string; state: TaskState; failure_json: string | null; created_at: string; updated_at: string; rejects: number; first_pass: string | null; parallel: number; source_kind: SourceKind | null; target_json: string | null }>(`
    SELECT t.id, t.public_number, t.title, t.state, t.failure_json, t.created_at, t.updated_at, t.source_kind, t.target_json,
      EXISTS(SELECT 1 FROM parallel_plans p WHERE p.root_id=t.id) AS parallel,
      (SELECT COUNT(*) FROM reviews r WHERE r.task_id = t.id AND r.decision = 'reject' AND r.decided_at BETWEEN t.created_at AND ?) AS rejects,
      (SELECT MIN(e.created_at) FROM evidence e WHERE e.task_id = t.id AND e.passed = 1 AND e.created_at BETWEEN t.created_at AND ?) AS first_pass
    FROM tasks t WHERE t.employee_id = ? AND t.created_at BETWEEN ? AND ? AND COALESCE(t.trial, 0) = 0 ${scope}
      AND t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id
    ORDER BY t.created_at DESC`, now.toISOString(), now.toISOString(), employeeId, since, now.toISOString(), ...(projectIds ?? []));
  const scenarios = Object.fromEntries(WorkScenario.options.map((key) => [key, { total: 0, completed: 0 }])) as EmployeeStats['scenarios'];
  for (const row of rows) {
    const bucket = scenarios[workScenario({ sourceKind: row.source_kind ?? 'web', target: row.target_json ? JSON.parse(row.target_json) as WorkTarget : null })];
    bucket.total += 1;
    if (row.state === 'done') bucket.completed += 1;
  }
  const terminal = rows.filter((row) => ['done', 'failed', 'cancelled'].includes(row.state));
  const completed = rows.filter((row) => row.state === 'done');
  const leads = completed.filter((row) => row.first_pass).map((row) => Date.parse(row.first_pass!) - Date.parse(row.created_at)).filter((ms) => ms >= 0).sort((a, b) => a - b);
  const median = leads.length ? (leads.length % 2 ? leads[(leads.length - 1) / 2]! : Math.round((leads[leads.length / 2 - 1]! + leads[leads.length / 2]!) / 2)) : null;
  const reasons = new Map<string, number>();
  const bump = (code: string, count = 1) => { if (count > 0) reasons.set(code, (reasons.get(code) ?? 0) + count); };
  for (const row of rows) {
    if (row.state === 'failed' && row.failure_json) {
      const code = (JSON.parse(row.failure_json) as { code?: unknown }).code;
      bump(typeof code === 'string' ? code : 'execution_failed');
    }
    bump('rework', row.rejects);
  }
  const ids = rows.map((row) => row.id);
  if (ids.length) {
    const marks = ids.map(() => '?').join(',');
    bump('verification_failed', db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM evidence WHERE passed = 0 AND task_id IN (${marks})`, ...ids)!.n);
    bump('out_of_scope', db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM evidence WHERE range_check NOT IN ('pass') AND task_id IN (${marks})`, ...ids)!.n);
  }
  const today = new Date(now.toISOString().slice(0, 10) + 'T00:00:00.000Z').getTime();
  const daily = Array.from({ length: 7 }, (_, i) => {
    const start = today - (6 - i) * 86_400_000, end = start + 86_400_000;
    return completed.filter((row) => { const at = Date.parse(row.updated_at); return at >= start && at < end; }).length;
  });
  const queue = db.all<{ id: string; public_number: string; title: string }>(
    `SELECT t.id, t.public_number, t.title FROM tasks t WHERE t.employee_id = ? AND t.state = 'queued' ${scope}
      AND t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id AND COALESCE(t.trial,0)=0
      ORDER BY t.created_at`, employeeId, ...(projectIds ?? []))
    .map((row) => ({ taskId: row.id, publicNumber: row.public_number, title: row.title }));
  // 员工可跨项目任职。企业访问须同时满足记忆来源项目可见，旧库没有来源列时不返回这类记录。
  const scoped = projectIds !== undefined;
  const withOrigin = !scoped || db.get("SELECT 1 FROM pragma_table_info('memories') WHERE name='origin_project_id'");
  const learned = !withOrigin ? [] : db.all<{ text: string; created_at: string }>(
    `SELECT text, created_at FROM memories WHERE scope = 'employee' AND scope_ref = ? AND state = 'active' AND purge_pending=0 AND created_at >= ?
      ${scoped ? 'AND origin_project_id IN (SELECT value FROM json_each(?))' : ''} ORDER BY created_at DESC LIMIT 20`,
    employeeId, since, ...(scoped ? [JSON.stringify(projectIds)] : []))
    .map((row) => ({ type: 'learn' as const, text: row.text, source: '员工记忆', at: row.created_at }));
  const corrected = ids.length ? db.all<{ comment: string | null; decided_at: string; public_number: string }>(
    `SELECT r.comment, r.decided_at, t.public_number FROM reviews r JOIN tasks t ON t.id = r.task_id WHERE r.decision = 'reject' AND r.task_id IN (${ids.map(() => '?').join(',')}) ORDER BY r.decided_at DESC LIMIT 20`, ...ids)
    .map((row) => ({ type: 'fix' as const, text: row.comment?.trim() || '交付被退回返工', source: row.public_number, at: row.decided_at })) : [];
  const hasLearnings = Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_task_learnings'"));
  const hasFailureLearning = Boolean(db.get("SELECT 1 FROM pragma_table_info('p1_task_learnings') WHERE name='confidence'"));
  const learningScope = projectIds === undefined ? '' : `AND l.project_id IN (${projectIds.map(() => '?').join(',') || "''"})`;
  const learnings: EmployeeStats['evolution'] = hasLearnings ? db.all<{ category: 'rule' | 'coding' | 'description' | 'execution'; decision: string; confidence: number | null; text: string; state: string; future_score: number; future_why: string;
    evidence_json: string; project_id: string; created_at: string; public_number: string; memory_id: string | null; memory_version: number | null; memory_state: string | null;
    memory_scope: string | null; memory_scope_ref: string | null }>(`
    SELECT l.category, r.decision, ${hasFailureLearning ? 'l.confidence' : 'NULL'} AS confidence, COALESCE(m.text,l.text) AS text, l.state, l.future_score, l.future_why, l.evidence_json, l.project_id, l.created_at, t.public_number,
      m.id AS memory_id, m.version AS memory_version, m.state AS memory_state, m.scope AS memory_scope, m.scope_ref AS memory_scope_ref
    FROM p1_task_learnings l JOIN tasks t ON t.id=l.task_id AND t.project_id=l.project_id AND t.employee_id=l.employee_id
    JOIN p1_retrospectives r ON r.event_id=l.event_id
    LEFT JOIN memories m ON m.id=l.memory_id AND m.origin_project_id=l.project_id AND m.purge_pending=0
      AND m.state IN ('active','proposed') AND ((m.scope='employee' AND m.scope_ref=l.employee_id) OR (m.scope='project' AND m.scope_ref=l.project_id))
    WHERE l.employee_id = ? AND l.created_at >= ? ${learningScope}
      AND ((l.state='noted' AND l.memory_id IS NULL) OR m.id IS NOT NULL)
    ORDER BY l.created_at DESC LIMIT 30`, employeeId, since, ...(projectIds ?? []))
    .map((row) => {
      const prior = row.memory_id && row.memory_state === 'proposed' ? activeMemoryConflict(db, row.memory_id) : undefined;
      const unresolved = prior && (prior.scope === 'project' ? prior.scope_ref === row.project_id :
        prior.scope === 'employee' && prior.scope_ref === employeeId);
      const evidence = JSON.parse(row.evidence_json) as string[];
      return {
        type: unresolved ? 'conflict' as const : row.state === 'noted' ? 'noted' as const : 'learn' as const,
        text: row.text, source: row.public_number, at: row.created_at,
        ...(row.decision === 'failure' ? { failureRetrospective: true, ...(row.confidence === null ? {} : { confidence: row.confidence }) } : {}),
        ...(evidence.length ? { category: row.category, futureScore: row.future_score, futureWhy: row.future_why } : {}),
        evidence, projectId: row.project_id,
        ...(row.memory_id && row.memory_version ? { memory: { id: row.memory_id, version: row.memory_version, state: row.memory_state ?? '' } } : {}),
        ...(unresolved ? { conflict: { id: prior.id, version: prior.version, text: prior.text, state: prior.state,
          canReplace: prior.scope === row.memory_scope && prior.scope_ref === row.memory_scope_ref } } : {}),
      };
    }) : [];
  // 已由任务级学习展示的记忆不再重复出现在“员工记忆”来源里。
  const learnedTexts = new Set(learnings.map((item) => item.text));
  const evolution = [...learnings, ...learned.filter((item) => !learnedTexts.has(item.text)), ...corrected].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30);
  const trial = trialOf(db, employeeId, scope, projectIds);
  const hasEvaluations = Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='employee_evaluations'"));
  const evaluationScope = projectIds === undefined ? '' : `AND project_id IN (${projectIds.map(() => '?').join(',') || "''"})`;
  const evaluationRows = hasEvaluations ? db.all<{ id: string; source: string; score: number; dimensions_json: string; note: string; task_id: string | null; created_at: string }>(
    `SELECT id, source, score, dimensions_json, note, task_id, created_at FROM employee_evaluations WHERE employee_id = ? ${evaluationScope} ORDER BY created_at DESC LIMIT 10`,
    employeeId, ...(projectIds ?? [])) : [];
  const evaluations = {
    average: evaluationRows.length ? evaluationRows.reduce((n, row) => n + row.score, 0) / evaluationRows.length : null,
    items: evaluationRows.map((row) => ({ id: row.id, source: row.source, score: row.score, dimensions: JSON.parse(row.dimensions_json) as Record<string, number>, note: row.note, taskId: row.task_id, at: row.created_at })),
  };
  const onboardingRow = db.get<{ id: string; public_number: string; state: string }>(
    `SELECT t.id, t.public_number, t.state FROM tasks t WHERE t.employee_id = ? AND ${onboardingQuery} ${scope} ORDER BY t.created_at DESC LIMIT 1`,
    employeeId, ONBOARDING_GOAL, legacyOnboardingGoal, ...(projectIds ?? []));
  const report = onboardingRow ? db.get<{ data_json: string | null }>(
    "SELECT data_json FROM artifacts WHERE task_id = ? AND kind = 'report' ORDER BY rowid DESC LIMIT 1", onboardingRow.id) : undefined;
  const parsed = report?.data_json ? JSON.parse(report.data_json) as { conclusion?: unknown; confidence?: unknown; notRuledOut?: unknown } : undefined;
  const onboarding = onboardingRow ? {
    taskId: onboardingRow.id, publicNumber: onboardingRow.public_number, state: onboardingRow.state,
    conclusion: typeof parsed?.conclusion === 'string' ? parsed.conclusion : null,
    confidence: typeof parsed?.confidence === 'string' ? parsed.confidence : null,
    gaps: Array.isArray(parsed?.notRuledOut) ? (parsed.notRuledOut as unknown[]).filter((item): item is string => typeof item === 'string').slice(0, 8) : [],
  } : null;
  return {
    daily, queue, evolution, trial, evaluations, onboarding, scenarios,
    growthEvidence: readGrowthEvidence(db, { employeeId, projectIds, windowDays, now }),
    parallelShare: rows.length ? rows.filter(row => row.parallel).length / rows.length : null,
    windowDays, total: terminal.length, completed: completed.length,
    completionRate: terminal.length ? completed.length / terminal.length : null, leadTimeMedianMs: median,
    recent: rows.slice(0, 10).map((row) => ({ taskId: row.id, publicNumber: row.public_number, title: row.title, outcome: employeeTaskOutcome(row.state, row.rejects), at: row.updated_at })),
    failureReasons: [...reasons].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
  };
}

// Keep the two historical local wizard requests readable. Ordinary work named “上岗体检” is still ordinary work.
export const legacyOnboardingGoal = '上岗体检：阅读项目结构与约定，运行项目登记的测试命令，不修改任何文件。汇报：能否读懂项目结构、测试是否通过、是否遵守只读范围、发现的缺口。';
export const onboardingQuery = `(t.work_kind = 'analysis' AND (
  (t.source_kind = 'task_card' AND COALESCE(json_extract(t.source_ref_json, '$.cardId'), '') LIKE 'trial-%')
  OR (t.source_kind = 'web' AND t.goal IN (?,?))))`;
/** 试用评估看前几个任务（决定：5）。 */
export const TRIAL_TASKS = 5;

function trialOf(db: ControlPlaneDeps['store']['database'], employeeId: string, scope: string, projectIds?: readonly string[]): EmployeeStats['trial'] {
  const rows = db.all<{ id: string; state: string; rejects: number }>(`
    SELECT t.id, t.state, (SELECT COUNT(*) FROM reviews r WHERE r.task_id = t.id AND r.decision = 'reject') AS rejects
    FROM tasks t WHERE t.employee_id = ? AND t.state IN ('done','failed','cancelled') AND NOT ${onboardingQuery} AND COALESCE(t.trial, 0) = 0 ${scope}
      AND t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id
    ORDER BY t.created_at LIMIT ?`, employeeId, ONBOARDING_GOAL, legacyOnboardingGoal, ...(projectIds ?? []), TRIAL_TASKS);
  const finished = rows.length;
  const empty = { required: TRIAL_TASKS, finished, state: 'collecting' as const, firstPassRate: null, averageReworkRounds: null, verificationPassRate: null, outOfScopeCount: 0, rejectReasons: [] };
  if (finished < TRIAL_TASKS) return empty;
  const ids = rows.map((row) => row.id);
  const marks = ids.map(() => '?').join(',');
  const done = rows.filter((row) => row.state === 'done');
  const evidence = db.get<{ total: number; passed: number; outside: number }>(
    `SELECT COUNT(*) AS total, COALESCE(SUM(passed), 0) AS passed, COALESCE(SUM(CASE WHEN range_check <> 'pass' THEN 1 ELSE 0 END), 0) AS outside FROM evidence WHERE task_id IN (${marks})`, ...ids)!;
  const reasons = db.all<{ comment: string | null }>(
    `SELECT comment FROM reviews WHERE decision = 'reject' AND task_id IN (${marks}) ORDER BY decided_at`, ...ids).map((row) => row.comment?.trim()).filter((text): text is string => Boolean(text)).slice(0, 5);
  return {
    required: TRIAL_TASKS, finished, state: 'ready',
    firstPassRate: done.length ? done.filter((row) => !row.rejects).length / done.length : null,
    averageReworkRounds: done.length ? done.reduce((n, row) => n + row.rejects, 0) / done.length : null,
    verificationPassRate: evidence.total ? evidence.passed / evidence.total : null,
    outOfScopeCount: evidence.outside, rejectReasons: reasons,
  };
}
