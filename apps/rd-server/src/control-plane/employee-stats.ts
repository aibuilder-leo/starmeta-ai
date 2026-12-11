import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import type { ControlPlaneDeps } from './deps';

/**
 * 员工统计（只读）：任务完成率、派活到首次通过验证的中位时长、最近任务与结果、没完成或返工的原因分布。
 * 原因只取平台记录（失败代码、验证未通过、超出计划范围、退回），不取员工自述。企业模式按调用者的项目范围过滤。
 */
export interface EmployeeStats {
  windowDays: number;
  total: number; completed: number; completionRate: number | null; leadTimeMedianMs: number | null;
  recent: Array<{ taskId: string; publicNumber: string; title: string; outcome: 'accepted' | 'reworked' | 'failed' | 'cancelled' | 'running'; at: string }>;
  failureReasons: Array<{ code: string; count: number }>;
  /** 近 7 天每天交付通过（完成）的工作项数，最后一项是今天。 */
  daily: number[];
  queue: Array<{ taskId: string; publicNumber: string; title: string }>;
  /** 自进化动态：员工范围新增的记忆（学到）与被退回的交付（被纠正）。 */
  evolution: Array<{ type: 'learn' | 'fix' | 'noted' | 'conflict'; text: string; source: string; at: string;
    /** T5 任务级学习：类别、对未来的帮助与证据；冲突时附带新旧两条记忆，供人选择。 */
    category?: 'rule' | 'coding' | 'description'; futureScore?: number; futureWhy?: string; evidence?: string[];
    projectId?: string; memory?: { id: string; version: number; state: string }; conflict?: { id: string; version: number; text: string; state: string } }>;
}

export function employeeStats(deps: ControlPlaneDeps, employeeId: string, days: number, projectIds?: readonly string[], now = new Date()): EmployeeStats {
  const employee = deps.store.getEmployee(employeeId);
  if (!employee || (projectIds !== undefined && !deps.store.employeeProjects(employeeId).some((id) => projectIds.includes(id)))) {
    throw new RdError(ErrorCodes.not_found, '员工不存在');
  }
  const windowDays = Math.max(1, Math.min(90, Math.trunc(days) || 30));
  const since = new Date(now.getTime() - windowDays * 86_400_000).toISOString();
  const db = deps.store.database;
  const scope = projectIds === undefined ? '' : `AND t.project_id IN (${projectIds.map(() => '?').join(',') || "''"})`;
  const rows = db.all<{ id: string; public_number: string; title: string; state: string; failure_json: string | null; created_at: string; updated_at: string; rejects: number; first_pass: string | null }>(`
    SELECT t.id, t.public_number, t.title, t.state, t.failure_json, t.created_at, t.updated_at,
      (SELECT COUNT(*) FROM reviews r WHERE r.task_id = t.id AND r.decision = 'reject') AS rejects,
      (SELECT MIN(e.created_at) FROM evidence e WHERE e.task_id = t.id AND e.passed = 1) AS first_pass
    FROM tasks t WHERE t.employee_id = ? AND t.created_at >= ? AND COALESCE(t.trial, 0) = 0 ${scope}
    ORDER BY t.created_at DESC`, employeeId, since, ...(projectIds ?? []));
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
  const outcome = (row: typeof rows[number]): EmployeeStats['recent'][number]['outcome'] => row.state === 'done' ? (row.rejects ? 'reworked' : 'accepted')
    : row.state === 'failed' ? 'failed' : row.state === 'cancelled' ? 'cancelled' : 'running';
  const today = new Date(now.toISOString().slice(0, 10) + 'T00:00:00.000Z').getTime();
  const daily = Array.from({ length: 7 }, (_, i) => {
    const start = today - (6 - i) * 86_400_000, end = start + 86_400_000;
    return completed.filter((row) => { const at = Date.parse(row.updated_at); return at >= start && at < end; }).length;
  });
  const queue = db.all<{ id: string; public_number: string; title: string }>(
    `SELECT t.id, t.public_number, t.title FROM tasks t WHERE t.employee_id = ? AND t.state = 'queued' ${scope} ORDER BY t.created_at`, employeeId, ...(projectIds ?? []))
    .map((row) => ({ taskId: row.id, publicNumber: row.public_number, title: row.title }));
  const learned = db.all<{ text: string; created_at: string }>(
    "SELECT text, created_at FROM memories WHERE scope = 'employee' AND scope_ref = ? AND state = 'active' AND created_at >= ? ORDER BY created_at DESC LIMIT 20", employeeId, since)
    .map((row) => ({ type: 'learn' as const, text: row.text, source: '员工记忆', at: row.created_at }));
  const corrected = ids.length ? db.all<{ comment: string | null; decided_at: string; public_number: string }>(
    `SELECT r.comment, r.decided_at, t.public_number FROM reviews r JOIN tasks t ON t.id = r.task_id WHERE r.decision = 'reject' AND r.task_id IN (${ids.map(() => '?').join(',')}) ORDER BY r.decided_at DESC LIMIT 20`, ...ids)
    .map((row) => ({ type: 'fix' as const, text: row.comment?.trim() || '交付被退回返工', source: row.public_number, at: row.decided_at })) : [];
  const hasLearnings = Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_task_learnings'"));
  const learningScope = projectIds === undefined ? '' : `AND l.project_id IN (${projectIds.map(() => '?').join(',') || "''"})`;
  const learnings: EmployeeStats['evolution'] = hasLearnings ? db.all<{ category: 'rule' | 'coding' | 'description'; text: string; state: string; future_score: number; future_why: string;
    evidence_json: string; project_id: string; created_at: string; public_number: string; memory_id: string | null; memory_version: number | null; memory_state: string | null;
    conflict_id: string | null; conflict_version: number | null; conflict_text: string | null; conflict_state: string | null }>(`
    SELECT l.category, l.text, l.state, l.future_score, l.future_why, l.evidence_json, l.project_id, l.created_at, t.public_number,
      m.id AS memory_id, m.version AS memory_version, m.state AS memory_state, c.id AS conflict_id, c.version AS conflict_version, c.text AS conflict_text, c.state AS conflict_state
    FROM p1_task_learnings l JOIN tasks t ON t.id = l.task_id LEFT JOIN memories m ON m.id = l.memory_id LEFT JOIN memories c ON c.id = l.conflict_memory_id
    WHERE l.employee_id = ? AND l.created_at >= ? ${learningScope} ORDER BY l.created_at DESC LIMIT 30`, employeeId, since, ...(projectIds ?? []))
    .map((row) => {
      const unresolved = row.state === 'pending_conflict' && row.memory_state === 'proposed' && row.conflict_state === 'active';
      return {
        type: unresolved ? 'conflict' as const : row.state === 'noted' ? 'noted' as const : 'learn' as const,
        text: row.text, source: row.public_number, at: row.created_at, category: row.category, futureScore: row.future_score, futureWhy: row.future_why,
        evidence: JSON.parse(row.evidence_json) as string[], projectId: row.project_id,
        ...(row.memory_id && row.memory_version ? { memory: { id: row.memory_id, version: row.memory_version, state: row.memory_state ?? '' } } : {}),
        ...(row.conflict_id && row.conflict_version ? { conflict: { id: row.conflict_id, version: row.conflict_version, text: row.conflict_text ?? '', state: row.conflict_state ?? '' } } : {}),
      };
    }) : [];
  // 已由任务级学习展示的记忆不再重复出现在“员工记忆”来源里。
  const learnedTexts = new Set(learnings.map((item) => item.text));
  const evolution = [...learnings, ...learned.filter((item) => !learnedTexts.has(item.text)), ...corrected].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30);
  return {
    daily, queue, evolution,
    windowDays, total: terminal.length, completed: completed.length,
    completionRate: terminal.length ? completed.length / terminal.length : null, leadTimeMedianMs: median,
    recent: rows.slice(0, 10).map((row) => ({ taskId: row.id, publicNumber: row.public_number, title: row.title, outcome: outcome(row), at: row.updated_at })),
    failureReasons: [...reasons].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
  };
}
