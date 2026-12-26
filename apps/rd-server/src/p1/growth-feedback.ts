import { EmployeeGrowthEvidence, METRICS_MIN_RATIO_SAMPLE, REMEDIATION_MAX_MINUTES } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { VERIFIED_SANDBOX_PAIR } from '../verified-inputs';

/** Existing rows were explicit "same issue" selections. An omitted row never meant "unrelated". */
export function migrateGrowthFeedback(db: Db): void {
  if (!db.raw.isTransaction) throw new Error('Growth feedback migration requires a transaction');
  db.exec(`
    ALTER TABLE memory_recurrences ADD COLUMN outcome TEXT NOT NULL DEFAULT 'same_cause'
      CHECK (outcome IN ('same_cause', 'unrelated', 'unknown'));
    ALTER TABLE p1_delivery_decision_requests ADD COLUMN remediation_minutes INTEGER
      CHECK (remediation_minutes IS NULL OR
        (typeof(remediation_minutes)='integer' AND remediation_minutes BETWEEN 0 AND ${REMEDIATION_MAX_MINUTES}));
    CREATE INDEX memory_uses_task_revision ON memory_uses(session_id,memory_id,revision);
    UPDATE memories SET (use_count,last_used_at)=(
      SELECT COUNT(*),MAX(u.at) FROM memory_uses u JOIN tasks t ON t.id=u.session_id
      WHERE u.memory_id=memories.id AND t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id AND COALESCE(t.trial,0)=0
    ) WHERE EXISTS (SELECT 1 FROM memory_uses u WHERE u.memory_id=memories.id);
  `);
}

interface Cohort {
  employeeId?: string | undefined;
  projectIds?: readonly string[] | undefined;
  windowDays: number;
  now: Date;
  revision?: { memoryId: string; revision: number };
}

type ProjectCounts = EmployeeGrowthEvidence['byProject'][number];
type Counts = Omit<ProjectCounts, 'projectId' | 'projectName'>;
type Root = {
  projectId: string; projectName: string;
  completed: number; selected: number; executed: number; verified: number;
  firstDecision: string | null; rejected: number | null;
  sameCause: number | null; unknown: number | null; unrelated: number | null;
};

function emptyCounts(): Counts {
  return {
    total: 0, completed: 0, selected: 0, executed: 0, verified: 0, reviewed: 0, firstPassed: 0,
    firstPassRate: null, rejected: 0, sameCause: 0, unknown: 0, unrelated: 0, unlinked: 0,
  };
}

function addRoot(counts: Counts, row: Root): void {
  counts.total++;
  counts.completed += row.completed;
  counts.selected += row.selected;
  counts.executed += row.executed;
  counts.verified += row.verified;
  if (row.firstDecision) counts.reviewed++;
  if (row.firstDecision === 'accept') counts.firstPassed++;
  counts.firstPassRate = counts.reviewed < METRICS_MIN_RATIO_SAMPLE ? null : counts.firstPassed / counts.reviewed;
  if (!row.rejected) return;
  counts.rejected++;
  // Multiple reviews or revisions still describe one root. A positive attribution wins.
  if (row.sameCause) counts.sameCause++;
  else if (row.unknown) counts.unknown++;
  else if (row.unrelated) counts.unrelated++;
  else counts.unlinked++;
}

// TestRecord has no required flag. Check contradictions against the frozen
// commands and this exact plan, never the project's current configuration.
// Authorization can narrow the command list, so only compare executed commands.
const REQUIRED_COMMAND_IDS = `
  WITH snapshot(commands) AS (
    SELECT json_extract(iif(json_valid(project_snapshot_json),project_snapshot_json,NULL),'$.commands_json')
    FROM tasks WHERE id=e.task_id
  )
  SELECT json_extract(cmd.value,'$.id')
  FROM snapshot, json_each(iif(json_valid(commands),commands,'[]')) cmd
  WHERE CASE WHEN cmd.type='object' THEN
    json_extract(cmd.value,'$.required')=1 OR json_extract(cmd.value,'$.kind')='prepare' ELSE 0 END
  UNION ALL
  SELECT command.value FROM plan_versions p,
    json_each(iif(json_valid(p.acceptance_checks_json),p.acceptance_checks_json,'[]')) mapping,
    json_each(iif(mapping.type='object',mapping.value,NULL),'$.commandIds') command
  WHERE p.id=e.plan_version_id AND p.task_id=e.task_id
    AND json_extract(iif(mapping.type='object',mapping.value,NULL),'$.required')=1`;

// Pair each verification result with its own immediately preceding sandbox
// receipt. A passing summary alone (including simulated or stale runs) is
// insufficient without the matching candidate, baseline and released verifier.
// sandbox-verify allows optional failures. Require a real result matching the
// paired verdict and reject any failed required command on a passing receipt.
export function independentVerificationSql(result: 'pass' | 'fail' | 'either' = 'pass'): string {
  return `
  SELECT e.id FROM run_events v
  JOIN runs r ON r.id=v.run_id AND r.task_id=t.id AND r.started_at<=v.at
  JOIN evidence e ON e.id=json_extract(iif(json_valid(v.payload_json),v.payload_json,NULL),'$.evidenceId')
    AND e.task_id=t.id AND e.base_sha=t.base_sha AND e.range_check='pass' AND (e.passed=0 OR e.stale=0)
    AND e.commit_sha=json_extract(iif(json_valid(v.payload_json),v.payload_json,NULL),'$.sha')
    AND e.passed=json_extract(iif(json_valid(v.payload_json),v.payload_json,NULL),'$.passed')
    ${result === 'either' ? '' : result === 'pass' ? 'AND e.passed=1' : 'AND e.passed=0'}
  JOIN run_events proof ON proof.id=(SELECT MAX(id) FROM run_events WHERE task_id=t.id AND run_id=v.run_id
    AND id<v.id AND type IN ('verify.finished','sandbox.verified')) AND proof.type='sandbox.verified'
  JOIN sandboxes s ON s.id=json_extract(iif(json_valid(proof.payload_json),proof.payload_json,NULL),'$.sandboxId')
    AND e.passed=json_extract(iif(json_valid(proof.payload_json),proof.payload_json,NULL),'$.passed')
    AND s.task_id=t.id AND s.employee_id=t.employee_id AND s.purpose='verify' AND s.provider<>'fake' AND s.base_sha=t.base_sha
    AND s.state='released' AND s.released_at BETWEEN s.created_at AND t.through
  JOIN sandboxes w ON w.id=(SELECT work.id FROM sandboxes work WHERE work.task_id=t.id AND work.employee_id=t.employee_id
    AND work.purpose='work' AND work.base_sha=t.base_sha AND work.created_at<=s.created_at ORDER BY work.created_at DESC LIMIT 1)
    AND ${VERIFIED_SANDBOX_PAIR} AND (w.remote_ref IS NULL OR s.remote_ref IS NULL OR w.remote_ref<>s.remote_ref)
  JOIN artifacts a ON a.task_id=t.id AND a.kind=CASE e.passed WHEN 1 THEN 'coding_delivery' ELSE 'coding_diff' END
    AND a.evidence_id=e.id AND a.delivery_version=e.delivery_version AND a.sha256=e.commit_sha AND a.base_sha=e.base_sha
  WHERE v.task_id=t.id AND v.type='verify.finished' AND v.at BETWEEN t.start AND t.through
    AND proof.at BETWEEN t.start AND v.at AND e.created_at BETWEEN t.start AND t.through
    AND CASE WHEN json_valid(e.tests_json) THEN json_array_length(e.tests_json)>0 AND NOT EXISTS (
      SELECT 1 FROM json_each(e.tests_json) test WHERE CASE WHEN test.type='object' THEN
        COALESCE(json_extract(test.value,'$.status'),'') NOT IN ('pass','fail')
        OR json_extract(test.value,'$.notRun') IS NOT 0 OR json_extract(test.value,'$.unknown') IS NOT 0
        OR COALESCE(json_extract(test.value,'$.simulated'),0)<>0
        OR (e.passed=1 AND json_extract(test.value,'$.status')='fail' AND (
          COALESCE(json_extract(test.value,'$.commandId'),'')=''
          OR json_extract(test.value,'$.commandId') IN (${REQUIRED_COMMAND_IDS})
        )) ELSE 1 END
    ) AND EXISTS (
      SELECT 1 FROM json_each(e.tests_json) test
      WHERE json_extract(iif(test.type='object',test.value,NULL),'$.status')=CASE e.passed WHEN 1 THEN 'pass' ELSE 'fail' END
    ) ELSE 0 END`;
}

/**
 * One row per root created in the requested window. A frozen selection is only
 * context. Tool events and independently verified deliveries belong to the task,
 * and neither is proof that the model followed an individual memory or skill.
 */
export function readGrowthEvidence(db: Db, scope: Cohort): EmployeeGrowthEvidence {
  const { employeeId, projectIds, revision, windowDays, now } = scope;
  const through = now.toISOString();
  const since = new Date(now.getTime() - windowDays * 86_400_000).toISOString();
  const growth = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_growth_freezes'");
  const labelled = growth && db.get("SELECT 1 FROM pragma_table_info('memory_recurrences') WHERE name='outcome'");
  const outcome = !growth ? 'NULL' : labelled ? 'f.outcome' : "CASE WHEN f.review_id IS NOT NULL THEN 'same_cause' END";
  const rows = db.all<Root>(`
    WITH cohort AS (
      SELECT t.id,t.employee_id,t.project_id,p.name,t.base_sha,t.created_at,t.state,? AS through
      FROM tasks t JOIN projects p ON p.id=t.project_id
      WHERE t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id
        AND COALESCE(t.trial,0)=0 AND t.created_at BETWEEN ? AND ?
        ${employeeId === undefined ? '' : 'AND t.employee_id=?'}
        ${projectIds === undefined ? '' : 'AND t.project_id IN (SELECT value FROM json_each(?))'}
    ), selected AS (
      SELECT t.id,u.memory_id,u.revision,u.at
      FROM cohort t JOIN memory_uses u ON u.session_id=t.id AND u.at BETWEEN t.created_at AND t.through
      JOIN memory_revisions m ON m.memory_id=u.memory_id AND m.revision=u.revision
      ${growth ? `JOIN p1_growth_freezes g ON g.task_id=t.id AND g.root_task_id=t.id AND g.project_id=t.project_id
        JOIN memories source ON source.id=u.memory_id AND source.origin_project_id=t.project_id` : ''}
      WHERE ((m.scope='project' AND m.scope_ref=t.project_id) OR (m.scope='employee' AND m.scope_ref=t.employee_id)
        ${growth ? '' : "OR m.scope='global'"})
        ${revision ? 'AND u.memory_id=? AND u.revision=?' : ''}
    ), roots AS (
      SELECT t.*,s.id IS NOT NULL AS selected,${revision ? 's.firstAt' : 't.created_at'} AS start
      FROM cohort t ${revision ? 'JOIN' : 'LEFT JOIN'} (SELECT id,MIN(at) AS firstAt FROM selected GROUP BY id) s ON s.id=t.id
    ), feedback AS (
      SELECT t.id,r.decision,s.memory_id,${outcome} AS outcome,
        ROW_NUMBER() OVER (PARTITION BY t.id ORDER BY r.delivery_version,r.decided_at,r.rowid) AS position
      FROM roots t JOIN reviews r ON r.task_id=t.id AND r.decision IN ('accept','reject','partial')
        AND r.decided_at BETWEEN t.start AND t.through
      LEFT JOIN selected s ON s.id=t.id AND s.at<=r.decided_at AND r.decision='reject'
      ${growth ? `LEFT JOIN memory_recurrences f ON f.project_id=t.project_id AND f.memory_id=s.memory_id
        AND f.memory_revision=s.revision AND f.root_task_id=t.id AND f.review_id=r.id AND f.actor_user_id=r.decided_by` : ''}
    ), decisions AS (
      SELECT id,MAX(CASE WHEN position=1 THEN decision END) AS firstDecision,MAX(decision='reject') AS rejected,
        MAX(outcome='same_cause') AS sameCause,MAX(outcome='unrelated') AS unrelated,
        MAX(memory_id IS NOT NULL AND COALESCE(outcome,'unknown')='unknown') AS unknown
      FROM feedback GROUP BY id
    )
    SELECT t.project_id AS projectId,t.name AS projectName,t.state='done' AS completed,t.selected,
      d.firstDecision,d.rejected,d.sameCause,d.unknown,d.unrelated,
      EXISTS (
        SELECT 1 FROM run_events a JOIN runs r ON r.id=a.run_id AND r.task_id=t.id AND r.started_at<=a.at
        WHERE a.task_id=t.id AND a.type='agent.action' AND a.at BETWEEN t.start AND t.through
          AND json_extract(iif(json_valid(a.payload_json),a.payload_json,NULL),'$.tool') IN ('read','search','write','command')
      ) AS executed,
      EXISTS (${independentVerificationSql()}) AS verified
    FROM roots t LEFT JOIN decisions d ON d.id=t.id ORDER BY t.name,t.project_id`,
  through, since, through, ...(employeeId === undefined ? [] : [employeeId]),
  ...(projectIds === undefined ? [] : [JSON.stringify(projectIds)]), ...(revision ? [revision.memoryId, revision.revision] : []));
  const total = emptyCounts();
  const projects = new Map<string, ProjectCounts>();
  for (const row of rows) {
    const project = projects.get(row.projectId) ?? { ...emptyCounts(), projectId: row.projectId, projectName: row.projectName };
    addRoot(project, row);
    projects.set(row.projectId, project);
    addRoot(total, row);
  }
  return EmployeeGrowthEvidence.parse({ ...total, windowDays, byProject: [...projects.values()] });
}
