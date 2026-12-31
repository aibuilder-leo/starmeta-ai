import type { Db } from './db';

export interface WorkWindow {
  outcomes: string;
  exclusions: string[];
  since: string;
  until: string;
  hasIntake: boolean;
}

export interface WorkFact {
  project: string;
  received: string;
  kind: 'fix' | 'development' | 'design' | 'analysis' | 'review' | 'release' | 'proposal' | 'other';
  area: 'draft' | 'extension' | 'publish' | 'conversation' | 'navigation' | 'access' | 'runtime' | 'schedule' | 'knowledge' | 'notification' | null;
  filed: string | null;
  sent: string | null;
  submitted: number;
  original: string | null;
  pending: string | null;
  accepted: string | null;
  firstVersion: number;
  reviewed: number;
  checksPassed: number;
  checksFailed: number;
  unchecked: number;
  designAccepted: string | null;
  timedOut: number;
}

// Keep the same root set and decisions as the metrics. Only closed categories, counts and timestamps
// go to the writer. Never project titles, questions, test logs, review comments or source links.
export function workFacts(db: Db, { outcomes, exclusions, since, until, hasIntake }: WorkWindow) {
  const claims = hasIntake ? `SELECT c.task_id, b.project_id,
      CASE WHEN json_valid(i.detail_json) THEN json_extract(i.detail_json,'$.createdAt') END AS filed
    FROM intake_claims c JOIN intake_bindings b ON b.id=c.binding
    LEFT JOIN intake_items i ON i.binding=c.binding AND i.issue=c.issue AND i.round=c.round AND i.digest=c.digest`
    : 'SELECT NULL AS task_id, NULL AS project_id, NULL AS filed WHERE 0';
  return db.all<WorkFact>(`${outcomes}, bounds AS (SELECT ? AS start, ? AS stop),
    claims AS (${claims}),
    requests AS (
      SELECT h.task_id, MIN(h.created_at) AS sent, MAX(h.created_at>=start) AS submitted,
        MAX(h.created_at) FILTER (WHERE h.status='open' OR h.resolved_at>=stop) AS pending
      FROM human_requests h, bounds WHERE h.type='review' AND h.created_at<stop GROUP BY h.task_id
    ), active AS (
      SELECT t.id, t.work_kind, t.project_id, t.created_at, t.updated_at, t.state,
        CASE WHEN t.source_kind='task_card' AND json_valid(t.source_ref_json) THEN t.source_ref_json END AS card,
        r.id IS NOT NULL AS reviewed, r.acceptedAt, r.initial, h.sent, h.submitted, h.pending,
        (SELECT u.id FROM runs u WHERE u.task_id=t.id AND u.started_at<stop
          ORDER BY u.seq DESC,u.rowid DESC LIMIT 1) AS last_run
      FROM roots w JOIN tasks t ON t.id=w.id CROSS JOIN bounds
      LEFT JOIN reviewed r ON r.id=w.id LEFT JOIN requests h ON h.task_id=w.id
      WHERE t.created_at<stop AND (t.created_at>=start OR r.id IS NOT NULL OR h.pending IS NOT NULL OR h.submitted
        OR EXISTS (SELECT 1 FROM runs u WHERE u.task_id=t.id AND u.ended_at>=start AND u.ended_at<stop
          AND u.end_reason='runtime_timeout'))
    ), accepted AS (
      SELECT a.id, d.delivery_version, d.evidence_id, a.acceptedAt
      FROM active a JOIN reviews d ON d.rowid=(
        SELECT f.rowid FROM reviews f WHERE f.task_id=a.id AND f.decision='accept'
          AND f.decided_at=a.acceptedAt ORDER BY f.rowid LIMIT 1)
      WHERE a.acceptedAt IS NOT NULL
    ), results AS (
      SELECT d.id, json_extract(iif(j.type='object',j.value,NULL),'$.result') AS result
      FROM accepted d JOIN evidence e ON e.id=d.evidence_id AND e.task_id=d.id
        AND e.delivery_version=d.delivery_version AND e.created_at<=d.acceptedAt AND e.stale=0
      CROSS JOIN json_each(CASE WHEN json_valid(e.checks_json) THEN
        CASE WHEN json_type(e.checks_json)='array' THEN e.checks_json END END) j
    ), checks AS (
      SELECT id, COUNT(*) FILTER (WHERE result='pass') AS passed, COUNT(*) FILTER (WHERE result='fail') AS failed,
        COUNT(*) FILTER (WHERE result='unverified') AS unchecked FROM results GROUP BY id
    )
    SELECT a.project_id AS project, a.created_at AS received, a.acceptedAt AS accepted,
      a.sent, COALESCE(a.submitted,0) AS submitted, a.pending, c.filed,
      CASE WHEN a.work_kind='code' AND (c.task_id IS NOT NULL OR json_extract(a.card,'$.reportSource.action')='repair') THEN 'fix'
           WHEN a.work_kind='code' THEN 'development'
           WHEN a.work_kind='analysis' AND json_extract(a.card,'$.stage')='design' THEN 'design'
           WHEN a.work_kind IN ('analysis','review','release','proposal') THEN a.work_kind ELSE 'other' END AS kind,
      CASE WHEN a.work_kind='analysis' AND json_extract(a.card,'$.repositoryQuestion') LIKE '%推送%' THEN 'notification'
           WHEN json_extract(a.card,'$.title') LIKE '%草稿%' AND json_extract(a.card,'$.title') LIKE '%发布%' THEN 'draft'
           WHEN json_extract(a.card,'$.title') LIKE '%技能%' AND json_extract(a.card,'$.title') LIKE '%发布%' THEN 'extension'
           WHEN a.work_kind='code' AND json_extract(a.card,'$.title') LIKE '%发布%' THEN 'publish'
           WHEN json_extract(a.card,'$.title') LIKE '%对话%' OR json_extract(a.card,'$.title') LIKE '%会话%' THEN 'conversation'
           WHEN json_extract(a.card,'$.title') LIKE '%导航%' OR json_extract(a.card,'$.title') LIKE '%跳转%' THEN 'navigation'
           WHEN json_extract(a.card,'$.title') LIKE '%权限%' OR json_extract(a.card,'$.title') LIKE '%访问%' THEN 'access'
           WHEN json_extract(a.card,'$.title') LIKE '%运行环境%' OR json_extract(a.card,'$.title') LIKE '%本地运行%' THEN 'runtime'
           WHEN json_extract(a.card,'$.title') LIKE '%知识库%' THEN 'knowledge'
           WHEN json_extract(a.card,'$.title') LIKE '%定时%' OR json_extract(a.card,'$.title') LIKE '%排期%' THEN 'schedule'
      END AS area,
      a.reviewed, a.initial='accept' AND v.delivery_version=1 AS firstVersion,
      COALESCE(k.passed,0) AS checksPassed, COALESCE(k.failed,0) AS checksFailed, COALESCE(k.unchecked,0) AS unchecked,
      (SELECT MAX(d.decided_at) FROM roots p JOIN reviews d ON d.task_id=p.id
        JOIN tasks plan ON plan.id=p.id AND plan.work_kind='analysis' AND plan.source_kind='task_card'
        WHERE a.work_kind='code' AND json_extract(a.card,'$.stage')='build'
          AND p.id=json_extract(a.card,'$.designTaskId') AND p.project_id=a.project_id
          AND json_extract(plan.source_ref_json,'$.stage')='design'
          AND d.decision='accept' AND d.decided_at<=a.created_at) AS designAccepted,
      (SELECT MIN(d.decided_at) FROM roots p JOIN reviews d ON d.task_id=p.id
        WHERE json_extract(a.card,'$.reportSource.action')='verify' AND p.id=json_extract(a.card,'$.reportSource.taskId')
          AND p.project_id=a.project_id AND d.decision='accept' AND d.decided_at<=a.created_at
          AND d.delivery_version=json_extract(a.card,'$.reportSource.deliveryVersion')) AS original,
      CASE WHEN u.end_reason='runtime_timeout' AND u.ended_at>=start AND u.ended_at<stop
        AND (a.updated_at>=stop OR a.state='failed') AND a.acceptedAt IS NULL
        AND a.pending IS NULL AND NOT COALESCE(a.submitted,0)
        THEN (SELECT COUNT(*) FROM runs f WHERE f.task_id=a.id AND f.end_reason='runtime_timeout'
          AND f.ended_at>=start AND f.ended_at<stop) ELSE 0 END AS timedOut
    FROM active a CROSS JOIN bounds LEFT JOIN claims c ON c.task_id=a.id AND c.project_id=a.project_id
    LEFT JOIN accepted v ON v.id=a.id LEFT JOIN checks k ON k.id=a.id
    LEFT JOIN runs u ON u.id=a.last_run ORDER BY a.created_at,a.id`, ...exclusions, since, until, since, until);
}
