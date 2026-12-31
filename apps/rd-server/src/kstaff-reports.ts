import { z } from 'zod';
import { ErrorCodes, KstaffDay, KstaffEmployeeCode, METRICS_MIN_RATIO_SAMPLE, ONBOARDING_GOAL, RdError, kstaffBeijingDay,
  type KstaffKind, type KstaffQuery, type KstaffSummary } from '@starmeta-ai/contracts/rd';
import { legacyOnboardingGoal, onboardingQuery } from './control-plane/employee-stats';
import type { Db } from './db';
import { workSections } from './kstaff-work-report';
import { measuredCost } from './metrics';

const metricNames = { reviewed: '收到审阅结果的工作项数', accepted: '人工验收通过的工作项数', firstPassRate: '一次通过率' };
const metricId = z.int().positive();
export const KstaffProduct = z.strictObject({
  employeeCode: KstaffEmployeeCode, startDate: KstaffDay.optional(),
  metricIds: z.strictObject({ reviewed: metricId, accepted: metricId, firstPassRate: metricId })
    .refine(ids => new Set(Object.values(ids)).size === 3),
});
export type KstaffProduct = z.infer<typeof KstaffProduct>;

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
  const today = kstaffBeijingDay(now);
  const asOf = periodType !== 'monthly' && now.toISOString() < until ? now.toISOString() : undefined;
  return { start, end, since, until, through: today < end ? today : end, asOf };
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
  FROM tasks t WHERE t.parent_task_id IS NULL
    AND t.trial=0 AND NOT ${onboardingQuery}`;
const children = `FROM tasks child JOIN roots r ON r.id=COALESCE(child.root_task_id,child.parent_task_id)
  AND r.project_id=child.project_id WHERE child.parent_task_id IS NOT NULL AND child.trial=0`;
const outcomes = `WITH roots AS (${roots}), reviewed AS (
  SELECT t.id, MIN(r.decided_at) FILTER (WHERE r.decision='accept') AS acceptedAt,
    (SELECT first.decision FROM reviews first WHERE first.task_id=t.id
      AND first.decision IN ('accept','reject','partial') ORDER BY first.decided_at, first.rowid LIMIT 1) AS initial
  FROM reviews r JOIN roots t ON t.id=r.task_id
  WHERE r.decision IN ('accept','reject','partial') AND r.decided_at>=? AND r.decided_at<? GROUP BY t.id
)`;

export function collectKstaff(db: Db, query: KstaffQuery, range: ReturnType<typeof reportPeriod>, product?: KstaffProduct) {
  const dataStart = product?.startDate && product.startDate > range.start ? product.startDate : range.start;
  const since = beijingMidnight(dataStart);
  // Keep the calendar end for submission guards. An in-progress preview stops at the time printed in the report.
  const until = range.asOf ? new Date(Date.parse(range.asOf) + 1).toISOString() : range.until;
  const window = [since, until];
  const exclusions = [ONBOARDING_GOAL, legacyOnboardingGoal];
  // A reworked delivery counts once. The first decision may predate this period.
  const { reviewed, accepted, firstPassed } = db.get<{ reviewed: number; accepted: number; firstPassed: number }>(`
    ${outcomes} SELECT COUNT(*) AS reviewed, COUNT(acceptedAt) AS accepted,
      COUNT(*) FILTER (WHERE initial='accept') AS firstPassed FROM reviewed`, ...exclusions, ...window)!;
  const work = db.get<{ received: number; projects: number; triggered: number; wps: number; github: number; children: number; verified: number }>(`
    WITH roots AS (${roots}) SELECT COUNT(*) AS received, COUNT(DISTINCT project_id) AS projects,
      COUNT(*) FILTER (WHERE trigger_id IS NOT NULL) AS triggered,
      COUNT(*) FILTER (WHERE source_kind='im_wps' OR channel='im_wps') AS wps,
      COUNT(*) FILTER (WHERE source_kind='inbound' AND EXISTS (
        SELECT 1 FROM github_comments g WHERE g.task_id=roots.id AND g.project_id=roots.project_id)) AS github,
      (SELECT COUNT(*) ${children} AND child.created_at>=? AND child.created_at<?) AS children,
      (SELECT COUNT(DISTINCT e.task_id) FROM evidence e JOIN roots r ON r.id=e.task_id
        WHERE e.passed=1 AND e.created_at>=? AND e.created_at<?) AS verified
    FROM roots WHERE created_at>=? AND created_at<?`, ...exclusions, ...window, ...window, ...window)!;

  // A read-only preflight may be looking at a database from before Galaxy intake was installed.
  const hasIntake = !!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intake_claims'");
  const autoClaims = work.received && hasIntake
    ? db.get<{ n: number }>(`WITH roots AS (${roots}) SELECT COUNT(*) AS n FROM roots r
      JOIN intake_claims c ON c.task_id=r.id JOIN intake_bindings b ON b.id=c.binding AND b.project_id=r.project_id
      JOIN intake_events e ON e.binding=c.binding AND e.event_key=c.card_id AND e.object_key='issue:'||c.issue
      WHERE e.kind='employee.auto_claim' AND r.created_at>=? AND r.created_at<?`, ...exclusions, ...window)!.n : 0;
  const sources = [
    work.triggered && `触发器发起 ${work.triggered} 个`,
    autoClaims && `自动接手 Galaxy 问题 ${autoClaims} 个`,
    work.wps && `来自 WPS 协作 ${work.wps} 个`,
    work.github && `来自 GitHub 评论 ${work.github} 个`,
  ].filter((label): label is string => typeof label === 'string');
  const intake = work.received
    ? `星伴本期接到 ${work.projects} 个项目的 ${work.received} 个主工作项${sources.length ? '，' + sources.join('，') : ''}。`
    : '本期没有新接的主工作项。';
  const collaboration = work.children ? `本期拆出 ${work.children} 个协作子任务，子任务不另计交付。` : '';
  const verification = work.verified ? `本期有 ${work.verified} 个主工作项留下验证通过记录。` : '';
  const review = reviewed ? `${reviewed} 个主工作项收到人工审阅结果，其中 ${accepted} 个通过验收。` : '';
  const sections = query.periodType === 'monthly' ? [
    { title: '任务与协作', content: intake + collaboration },
    { title: '验证与验收', content: verification + review || '本期没有新增的验证通过记录，也没有收到人工审阅结果。' },
  ] : workSections(db, {
    weekly: query.periodType === 'weekly', since, until, asOf: range.asOf, outcomes, exclusions, hasIntake,
    work, sources, reviewed, accepted,
  });
  let notice: string | undefined;
  if (accepted) {
    // Budgets are cumulative. Attribute each tree once, on first acceptance, never as period spend.
    const budgets = db.all<{ budget_json: string }>(`${outcomes}, completed AS (
      SELECT id FROM reviewed WHERE acceptedAt IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM reviews earlier WHERE earlier.task_id=reviewed.id AND earlier.decision='accept' AND earlier.decided_at<?)
    ) SELECT budget_json FROM roots WHERE id IN completed
      UNION ALL SELECT child.budget_json ${children} AND r.id IN completed`, ...exclusions, ...window, since);
    if (budgets.length) {
      const cost = measuredCost(budgets);
      if (cost === null) notice = '部分任务缺少计量记录，本期不汇总费用。';
      else sections.push({ title: '验收任务的模型费用',
        content: `本期首次验收通过的主工作项及其子任务，从接单到交付累计记录模型费用 ${cost} 毫。` });
    }
  }
  const reports: ReportDraft[] = [{ kind: 'work-report', sections, notice }];
  const { projects, received, children: childCount, verified } = work;
  const summary: KstaffSummary = { projects, received, children: childCount, verified, reviewed, accepted,
    firstPassRate: null, activity: [] };
  const result = { dataStart, reports, summary };
  if (query.periodType === 'daily') return result;

  // Intake and acceptance can occur in different periods. Plot each at its own event time.
  const activity = db.all<KstaffSummary['activity'][number]>(`${outcomes}, events AS (
    SELECT created_at AS at, 1 AS intake FROM roots WHERE created_at>=? AND created_at<?
    UNION ALL SELECT acceptedAt, 0 FROM reviewed WHERE acceptedAt IS NOT NULL
  ) SELECT date(at,'+8 hours') AS date, SUM(intake) AS received, COUNT(*)-SUM(intake) AS accepted
    FROM events GROUP BY date ORDER BY date`, ...exclusions, ...window, ...window);
  for (let day = dataStart; day <= range.through; day = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10))
    summary.activity.push(activity.find(row => row.date === day) ?? { date: day, received: 0, accepted: 0 });
  summary.firstPassRate = reviewed < METRICS_MIN_RATIO_SAMPLE ? null : Number((firstPassed * 100 / reviewed).toFixed(1));
  const values = { reviewed: String(reviewed), accepted: String(accepted),
    firstPassRate: summary.firstPassRate === null ? null : summary.firstPassRate.toFixed(1) + '%' };
  const keys = Object.keys(metricNames) as Array<keyof typeof metricNames>;
  const metrics = keys.flatMap(key => {
    const data = values[key];
    return product && data !== null ? [{ metric_id: product.metricIds[key], data }] : [];
  });
  reports.push({ kind: 'metric', metrics,
    sections: keys.map(key => ({
      title: metricNames[key] + (product ? ' · ID ' + product.metricIds[key] : ''),
      content: values[key] ?? '暂不计算',
    })),
    notice: values.firstPassRate === null
      ? `审阅样本不足 ${METRICS_MIN_RATIO_SAMPLE} 项，只报两项计数，跳过一次通过率。`
      : `${reviewed} 项中有 ${firstPassed} 项首次审阅就通过了。返工后通过只计入验收数。`,
  });

  const hasGrowth = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_growth_activity'");
  const lessons = hasGrowth && db.get<{ n: number }>(`
    WITH roots AS (${roots}), work_items AS (
      SELECT id,project_id FROM roots UNION ALL SELECT child.id,child.project_id ${children}
    )
    SELECT COUNT(DISTINCT a.memory_id) AS n FROM p1_growth_activity a JOIN memories m ON m.id=a.memory_id
    WHERE a.kind='memory.confirm' AND a.at>=? AND a.at<?
      AND (COALESCE(a.task_id,m.source_session_id) IS NULL OR EXISTS (
        SELECT 1 FROM work_items w WHERE w.id=COALESCE(a.task_id,m.source_session_id) AND w.project_id=a.project_id))
      AND m.origin_project_id=a.project_id AND m.state='active' AND m.purge_pending=0 AND m.revision=a.revision
      AND ((m.scope='employee' AND m.scope_ref=a.employee_id) OR (m.scope='project' AND m.scope_ref=a.project_id))`,
  ...exclusions, ...window)?.n;
  reports.push(lessons ? { kind: 'growth', sections: [{
    title: '知识拓宽｜新增经人工确认的项目经验',
    content: `以前：这些经验尚待人工确认。\n现在：本期确认了 ${lessons} 条经验，当前版本仍有效。\n预期：后续同类任务可参考这些经验，减少重复返工。`,
  }] } : { kind: 'growth', sections: [], blocked: hasGrowth ? '本期没有新确认且仍有效的经验，跳过成长记录。' : '当前环境没有可核验的成长记录。' });
  return result;
}
