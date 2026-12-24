import { z } from 'zod';
import { ErrorCodes, KstaffDay, KstaffEmployeeCode, METRICS_MIN_RATIO_SAMPLE, ONBOARDING_GOAL, RdError,
  type KstaffKind, type KstaffQuery } from '@starmeta-ai/contracts/rd';
import { legacyOnboardingGoal, onboardingQuery } from './control-plane/employee-stats';
import type { Db } from './db';
import { measuredCost } from './metrics';

const metricNames = { reviewed: '收到审阅结果的工作项数', accepted: '人工验收通过的工作项数', firstPassRate: '一次通过率' };
const metricId = z.int().positive();
const id = z.string().trim().min(1).max(160);
export const KstaffBindings = z.array(z.strictObject({
  employeeId: id, projectId: id, employeeCode: KstaffEmployeeCode, startDate: KstaffDay.optional(),
  metricIds: z.strictObject({ reviewed: metricId, accepted: metricId, firstPassRate: metricId })
    .refine(ids => new Set(Object.values(ids)).size === 3),
})).min(1).refine(rows => new Set(rows.map(r => r.employeeId)).size === rows.length &&
  new Set(rows.map(r => r.employeeCode)).size === rows.length);
export type KstaffBinding = z.infer<typeof KstaffBindings>[number];

// Beijing calendar days, independent of the host's TZ. SQL bounds are UTC [since, until).
export function reportPeriod({ periodType, period }: KstaffQuery, now: Date) {
  const day = 86_400_000;
  const midnight = new Date(period + 'T00:00:00Z');
  if (periodType === 'weekly') midnight.setUTCDate(midnight.getUTCDate() - (midnight.getUTCDay() + 6) % 7);
  if (periodType === 'monthly') midnight.setUTCDate(1);
  const next = new Date(midnight);
  if (periodType === 'monthly') next.setUTCMonth(next.getUTCMonth() + 1);
  else next.setUTCDate(next.getUTCDate() + (periodType === 'weekly' ? 7 : 1));
  const start = midnight.toISOString().slice(0, 10);
  const end = new Date(next.getTime() - day).toISOString().slice(0, 10);
  const since = beijingMidnight(start);
  const until = new Date(next.getTime() - 8 * 3_600_000).toISOString();
  if (since > now.toISOString()) throw new RdError(ErrorCodes.validation, '请选择已开始的周期');
  return { start, end, since, until };
}

function beijingMidnight(date: string) {
  return new Date(date + 'T00:00:00+08:00').toISOString();
}

export interface ReportDraft {
  kind: KstaffKind;
  sections: { title: string; content: string }[];
  metrics?: { metric_id: number; data: string }[];
  blocked?: string;
  notice?: string;
}

const roots = `SELECT t.id, t.project_id, t.created_at, t.trigger_id, t.source_kind, t.channel, t.budget_json
  FROM tasks t WHERE t.employee_id=? AND t.project_id=? AND t.parent_task_id IS NULL
    AND t.trial=0 AND NOT ${onboardingQuery}`;
const children = `FROM tasks child JOIN roots r ON r.id=COALESCE(child.root_task_id,child.parent_task_id)
  AND r.project_id=child.project_id WHERE child.parent_task_id IS NOT NULL AND child.trial=0`;
const outcomes = `WITH roots AS (${roots}), reviewed AS (
  SELECT t.id, MAX(r.decision='accept') AS accepted,
    (SELECT first.decision FROM reviews first WHERE first.task_id=t.id
      AND first.decision IN ('accept','reject','partial') ORDER BY first.decided_at, first.rowid LIMIT 1) AS initial
  FROM reviews r JOIN roots t ON t.id=r.task_id
  WHERE r.decision IN ('accept','reject','partial') AND r.decided_at>=? AND r.decided_at<? GROUP BY t.id
)`;

export function reportDrafts(db: Db, employeeId: string, query: KstaffQuery,
  range: ReturnType<typeof reportPeriod>, binding?: KstaffBinding): ReportDraft[] {
  const since = binding?.startDate && binding.startDate > range.start ? beijingMidnight(binding.startDate) : range.since;
  const window = [since, range.until];
  const scope = [employeeId, query.projectId, ONBOARDING_GOAL, legacyOnboardingGoal];
  // A reworked delivery counts once. The first decision may predate this period.
  const { reviewed, accepted, firstPassed } = db.get<{ reviewed: number; accepted: number; firstPassed: number }>(`
    ${outcomes} SELECT COUNT(*) AS reviewed, COUNT(*) FILTER (WHERE accepted) AS accepted,
      COUNT(*) FILTER (WHERE initial='accept') AS firstPassed FROM reviewed`, ...scope, ...window)!;
  const work = db.get<{ received: number; triggered: number; wps: number; github: number; children: number; verified: number }>(`
    WITH roots AS (${roots}) SELECT COUNT(*) AS received,
      COUNT(*) FILTER (WHERE trigger_id IS NOT NULL) AS triggered,
      COUNT(*) FILTER (WHERE source_kind='im_wps' OR channel='im_wps') AS wps,
      COUNT(*) FILTER (WHERE source_kind='inbound' AND id IN (
        SELECT task_id FROM github_comments WHERE project_id=?)) AS github,
      (SELECT COUNT(*) ${children} AND child.created_at>=? AND child.created_at<?) AS children,
      (SELECT COUNT(DISTINCT e.task_id) FROM evidence e JOIN roots r ON r.id=e.task_id
        WHERE e.passed=1 AND e.created_at>=? AND e.created_at<?) AS verified
    FROM roots WHERE created_at>=? AND created_at<?`, ...scope, query.projectId, ...window, ...window, ...window)!;

  const sources = [
    work.triggered && `触发器发起 ${work.triggered} 个`,
    work.wps && `来自 WPS 协作 ${work.wps} 个`,
    work.github && `来自 GitHub 评论 ${work.github} 个`,
  ].filter(Boolean);
  const intake = work.received
    ? `本期新接到 ${work.received} 个主工作项${sources.length ? '，' + sources.join('，') : ''}。`
    : '本期没有新接的主工作项。';
  const collaboration = work.children ? `本期拆出 ${work.children} 个协作子任务，子任务不另计交付。` : '';
  const verification = work.verified ? `本期有 ${work.verified} 个主工作项留下验证通过记录。` : '';
  const review = reviewed ? `${reviewed} 个主工作项收到人工审阅结果，其中 ${accepted} 个通过验收。` : '';
  const sections = [
    { title: '任务与协作', content: intake + collaboration },
    { title: '验证与验收', content: verification + review || '本期没有新增的验证通过记录，也没有收到人工审阅结果。' },
  ];
  let notice: string | undefined;
  if (accepted) {
    // Budgets are cumulative. Attribute each tree once, on first acceptance, never as period spend.
    const budgets = db.all<{ budget_json: string }>(`${outcomes}, completed AS (
      SELECT id FROM reviewed WHERE accepted AND NOT EXISTS (
        SELECT 1 FROM reviews earlier WHERE earlier.task_id=reviewed.id AND earlier.decision='accept' AND earlier.decided_at<?)
    ) SELECT budget_json FROM roots WHERE id IN completed
      UNION ALL SELECT child.budget_json ${children} AND r.id IN completed`, ...scope, ...window, since);
    if (budgets.length) {
      const cost = measuredCost(budgets);
      if (cost === null) notice = '部分任务缺少计量记录，本期不汇总费用。';
      else sections.push({ title: '验收任务的模型费用',
        content: `本期首次验收通过的主工作项及其子任务，从接单到交付累计记录模型费用 ${cost} 毫。` });
    }
  }
  const reports: ReportDraft[] = [{ kind: 'work-report', sections, notice }];
  if (query.periodType === 'daily') return reports;

  const values = { reviewed: String(reviewed), accepted: String(accepted),
    firstPassRate: reviewed < METRICS_MIN_RATIO_SAMPLE ? null : (firstPassed * 100 / reviewed).toFixed(1) + '%' };
  const keys = Object.keys(metricNames) as Array<keyof typeof metricNames>;
  const metrics = keys.flatMap(key => {
    const data = values[key];
    return binding && data !== null ? [{ metric_id: binding.metricIds[key], data }] : [];
  });
  reports.push({ kind: 'metric', metrics,
    sections: keys.map(key => ({
      title: metricNames[key] + (binding ? ' · ID ' + binding.metricIds[key] : ''),
      content: values[key] ?? '暂不计算',
    })),
    notice: values.firstPassRate === null
      ? `审阅样本不足 ${METRICS_MIN_RATIO_SAMPLE} 项，只报两项计数，跳过一次通过率。`
      : `${reviewed} 项中有 ${firstPassed} 项首次审阅就通过了。返工后通过只计入验收数。`,
  });

  const hasGrowth = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_growth_activity'");
  const lessons = hasGrowth && db.get<{ n: number }>(`
    WITH roots AS (${roots})
    SELECT COUNT(DISTINCT a.memory_id) AS n FROM p1_growth_activity a JOIN memories m ON m.id=a.memory_id
    WHERE a.employee_id=? AND a.project_id=? AND a.kind='memory.confirm' AND a.at>=? AND a.at<?
      AND (COALESCE(a.task_id,m.source_session_id) IS NULL OR COALESCE(a.task_id,m.source_session_id) IN (SELECT id FROM roots))
      AND m.origin_project_id=a.project_id AND m.state='active' AND m.purge_pending=0 AND m.revision=a.revision
      AND ((m.scope='employee' AND m.scope_ref=a.employee_id) OR (m.scope='project' AND m.scope_ref=a.project_id))`,
  ...scope, employeeId, query.projectId, ...window)?.n;
  reports.push(lessons ? { kind: 'growth', sections: [{
    title: '知识拓宽｜新增经人工确认的项目经验',
    content: `以前：这些经验尚待人工确认。\n现在：本期确认了 ${lessons} 条经验，当前版本仍有效。\n预期：后续同类任务可参考这些经验，减少重复返工。`,
  }] } : { kind: 'growth', sections: [], blocked: hasGrowth ? '本期没有新确认且仍有效的经验，跳过成长记录。' : '当前环境没有可核验的成长记录。' });
  return reports;
}
