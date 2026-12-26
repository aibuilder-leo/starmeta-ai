import {
  AcceptanceCheck, GitCommitSha, GrowthLearningEvidence, requestHash, testCaseCounts, type GrowthLearningProposal,
} from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Db } from '../db';
import { sanitizeEvidenceBatch } from '../evidence-text';
import { independentVerificationSql } from './growth-feedback';
import { TRUSTED_MEMORY_SOURCE } from './growth-support';

export interface LearningScope {
  projectId: string; employeeId: string; templateId: string; revisionId: string | null;
  since: string; until: string; assignedAt: string;
}
export interface LearningIssue extends Pick<GrowthLearningProposal,
  'signal' | 'priority' | 'title' | 'taskCount' | 'resolvedCount' | 'remediationMinutes' | 'remediationTaskCount' | 'lastSeenAt' | 'evidence'> {
  key: string; fingerprint: string; subject: string; example: string; workKind: string;
}

type Signal = LearningIssue['signal'];
type Fact = {
  key: string; signal: Signal; subject: string; example: string; workKind: string;
  source: GrowthLearningEvidence; resolution?: GrowthLearningEvidence; binding: string; remediationMinutes: number | null;
};
type Work = {
  taskId: string; taskPublicNumber: string; example: string; workKind: string;
  sourceId: string; deliveryVersion: number; at: string; employeeRevision: string | null;
};
type Review = Work & {
  decision: string; comment: string | null; remediationMinutes: number | null; falsePassVersion: number | null; reason: string | null;
  planId: string | null; base: string | null; commit: string | null;
  feedback: string | null; ruleId: string | null; ruleRevision: number | null; rule: string | null;
};

const sourceLimit = 500;
const scopeTasks = `WITH bounds AS (SELECT ? AS since, ? AS through), scoped AS (
  SELECT t.id,t.public_number,t.title,t.work_kind,t.revision_id,t.project_id,t.employee_id,
    t.created_at AS start,b.through,t.base_sha
  FROM tasks t CROSS JOIN bounds b LEFT JOIN employee_revisions er ON er.id=t.revision_id AND er.employee_id=t.employee_id
  WHERE t.project_id=? AND t.employee_id=? AND t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id
    AND COALESCE(t.trial,0)=0 AND t.deleted_at IS NULL AND t.created_at BETWEEN b.since AND b.through
    AND (t.revision_id IS NULL OR (er.id IS NOT NULL AND (er.manifest_json IS NULL
      OR CASE WHEN json_valid(er.manifest_json) THEN json_extract(er.manifest_json,'$.templateId') END=?)))
)`;
const taskColumns = 't.id AS taskId,t.title AS example,t.public_number AS taskPublicNumber,t.work_kind AS workKind,t.revision_id AS employeeRevision';
const parameters = (scope: LearningScope) => [scope.assignedAt > scope.since ? scope.assignedAt : scope.since,
  scope.until, scope.projectId, scope.employeeId, scope.templateId, sourceLimit + 1];
const clipped = (text: string, size: number) => text.slice(0, size).replace(/[\uD800-\uDBFF]$/u, '').trim();
type Clean = (text: string) => string;

// Evidence can repeat across hundreds of roots. Only retain this lookup for the current source query.
function cleanSources(values: (string | null)[]): Clean {
  const unique = [...new Set(values.filter(value => value !== null))];
  const safe = sanitizeEvidenceBatch(unique, { maxBytes: 2000 });
  const texts = new Map(unique.map((value, i) => [value, safe[i]!.text.replace(/\s+/gu, ' ').trim()]));
  return text => texts.get(text) ?? '';
}

const normalize = (text: string) => text.normalize('NFKC').trim().replace(/[。！？,.!?]+$/u, '').toLowerCase();
const infrastructure = /(?:沙箱|容器|运行器|服务器|基础设施|模型|外部服务|网络|代理|网关|依赖|环境|凭证).{0,8}(?:不可用|缺失|中断|未就绪|未配置|未安装|超时|过期|故障|停机|限流|不足|连接失败|安装失败)|runner_unavailable|provider_unavailable|rate.limit|command not found|ECONNREFUSED/iu;

function evidence(row: Review | Verification, kind: GrowthLearningEvidence['kind'], summary: string) {
  const { taskId, taskPublicNumber, sourceId, deliveryVersion, at } = row;
  const result = GrowthLearningEvidence.safeParse({ taskId, taskPublicNumber, sourceId, deliveryVersion, kind, at, summary: clipped(summary, 200),
    ...(row.employeeRevision ? { employeeRevisionId: row.employeeRevision } : {}),
    ...('ruleId' in row && row.ruleId ? { memoryId: row.ruleId, memoryRevision: row.ruleRevision } : {}),
    ...(row.planId && GitCommitSha.safeParse(row.base).success && GitCommitSha.safeParse(row.commit).success
      ? { baseSha: row.base, commitSha: row.commit, planVersionId: row.planId } : {}),
  });
  return result.success ? result.data : undefined;
}

function signalKey(signal: Signal, workKind: string, identity: unknown) {
  return requestHash([signal, workKind, identity]);
}

function fact(clean: Clean, row: Review | Verification, source: GrowthLearningEvidence, signal: Signal, identity: unknown, subject: string,
  binding: unknown, resolution?: GrowthLearningEvidence): Fact {
  return { key: signalKey(signal, row.workKind, identity), signal, subject, source, resolution,
    example: clean(row.example) || row.taskPublicNumber, workKind: row.workKind,
    remediationMinutes: 'decision' in row && row.decision === 'reject' ? row.remediationMinutes : null,
    binding: requestHash([row.employeeRevision, binding]) };
}

/** Only an authenticated, project-scoped decision can make a review a learning signal.
 * Re-read current marks and memory revisions so revoked and forgotten associations cannot be replayed. */
function reviewFacts(db: Db, scope: LearningScope) {
  const rows = db.all<Review>(`${scopeTasks}
    SELECT ${taskColumns},r.id AS sourceId,r.delivery_version AS deliveryVersion,
      COALESCE(h.at,r.decided_at) AS at,r.decision,r.comment,d.remediation_minutes AS remediationMinutes,
      f.version AS falsePassVersion,h.reason,
      p.id AS planId,e.commit_sha AS "commit",e.base_sha AS base,
      a.outcome AS feedback,m.id AS ruleId,m.revision AS ruleRevision,m.text AS rule
    FROM scoped t JOIN reviews r ON r.task_id=t.id
    JOIN p1_delivery_decision_requests d ON d.decision_id=r.id AND d.project_id=t.project_id AND d.task_id=t.id
      AND d.delivery_version=r.delivery_version AND d.actor_kind='user' AND d.actor_subject=r.decided_by
    LEFT JOIN evidence e ON e.id=r.evidence_id AND e.task_id=t.id AND e.delivery_version=r.delivery_version
      AND e.base_sha=t.base_sha AND e.created_at BETWEEN t.start AND r.decided_at
    LEFT JOIN plan_versions p ON p.id=e.plan_version_id AND p.task_id=t.id
    LEFT JOIN p1_false_pass_marks f ON f.task_id=t.id AND f.project_id=t.project_id AND f.delivery_version=r.delivery_version
      AND f.acceptance_review_id=r.id AND f.active=1 AND r.decision='accept'
    LEFT JOIN p1_false_pass_history h ON h.task_id=t.id AND h.delivery_version=r.delivery_version AND h.version=f.version
      AND h.active=1 AND length(trim(h.evidence))>0
    -- Only confirmed recurrences replace the text observation. Unrelated and unknown describe the memory's relevance.
    LEFT JOIN memory_recurrences a ON a.review_id=r.id AND a.project_id=t.project_id AND a.root_task_id=t.id
      AND a.actor_user_id=r.decided_by AND a.outcome='same_cause'
    LEFT JOIN memories m ON m.id=a.memory_id AND m.revision=a.memory_revision
      AND m.origin_project_id=t.project_id AND m.state='active' AND m.purge_pending=0 AND ${TRUSTED_MEMORY_SOURCE}
      AND ((m.scope='employee' AND m.scope_ref=t.employee_id) OR (m.scope='project' AND m.scope_ref=t.project_id))
      AND EXISTS (SELECT 1 FROM memory_uses u
        JOIN p1_growth_freezes g ON g.task_id=u.session_id AND g.root_task_id=t.id AND g.project_id=t.project_id
        JOIN memory_revisions mr ON mr.memory_id=u.memory_id AND mr.revision=u.revision
          AND mr.scope=m.scope AND mr.scope_ref=m.scope_ref AND mr.text=m.text
        WHERE u.memory_id=m.id AND u.revision=m.revision AND u.session_id=t.id AND u.at BETWEEN t.start AND r.decided_at)
    WHERE r.decided_at BETWEEN t.start AND t.through AND COALESCE(h.at,r.decided_at) BETWEEN t.start AND t.through
      AND r.decision IN ('reject','accept')
      AND (r.decision='accept' OR r.scope_change='none')
    ORDER BY f.active DESC,at DESC,r.delivery_version DESC,r.id,m.id LIMIT ?`, ...parameters(scope));
  const facts: Fact[] = [];
  const accepted = new Map<string, GrowthLearningEvidence>();
  const rowsInScope = rows.slice(0, sourceLimit);
  const clean = cleanSources(rowsInScope.flatMap(row => [row.example, row.reason, row.rule, row.comment]));
  for (const row of rowsInScope) {
    if (row.decision !== 'accept' || row.falsePassVersion !== null || accepted.has(row.taskId)) continue;
    const proof = evidence(row, 'accepted', '后续交付已由审阅人验收');
    if (proof) accepted.set(row.taskId, proof);
  }
  for (const row of rowsInScope) {
    if (row.falsePassVersion !== null) {
      if (!row.reason) continue;
      const subject = clean(row.reason);
      const source = evidence(row, 'false_pass', '验收后登记假通过，' + subject);
      if (source && subject) facts.push(fact(clean, row, source, 'false_pass', normalize(subject), subject, row.falsePassVersion));
      continue;
    }
    if (row.decision !== 'reject') continue;
    const comment = clean(row.comment ?? '');
    if (!comment) continue;
    const later = accepted.get(row.taskId);
    const resolved = later && later.at >= row.at && later.deliveryVersion! > row.deliveryVersion ? later : undefined;
    if (row.feedback === 'same_cause' && row.ruleId && row.rule) {
      const source = evidence(row, 'rejected', '审阅已确认同因，' + comment);
      const subject = clean(row.rule);
      if (source && subject) facts.push(fact(clean, row, source, 'recurrence', [row.ruleId, row.ruleRevision], subject, comment, resolved));
    } else if (row.feedback === null && !infrastructure.test(comment)) {
      // Incident keywords can describe the behavior under review. Filter inferred text matches
      // only, after checking explicit attribution to a current, frozen memory revision.
      const label = normalize(comment);
      const source = evidence(row, 'rejected', comment);
      if (source && label.length >= 6 && !label.includes('[redacted]')) {
        facts.push(fact(clean, row, source, 'review', label, comment, comment, resolved));
      }
    }
  }
  return { facts, truncated: rows.length > sourceLimit };
}

type Verification = Work & {
  tests: string; mappings: string; planId: string; base: string; commit: string;
  passed: number; stale: number; falsePass: number; corrected: number;
};
const observedTest = z.object({
  commandId: z.string().min(1).max(100),
  status: z.enum(['pass', 'fail']), exitCode: z.number().int(),
  unknown: z.literal(0), notRun: z.literal(0), simulated: z.literal(0), reason: z.string().nullable(),
  resultFormat: z.enum(['starmate', 'exit_code', 'junit', 'vitest_json']).nullable(),
  passed: z.number().int().nonnegative(), failed: z.number().int().nonnegative(),
});

function checks(row: Verification) {
  if (!GitCommitSha.safeParse(row.commit).success || !GitCommitSha.safeParse(row.base).success) return [];
  let mapping: AcceptanceCheck[];
  try { mapping = z.array(AcceptanceCheck).parse(JSON.parse(row.mappings)); } catch { return []; }
  const tested = new Set<string>(), failed = new Set<string>();
  for (const test of JSON.parse(row.tests) as unknown[]) {
    const item = observedTest.safeParse(test);
    if (!item.success) continue;
    const t = item.data;
    if (t.status === 'pass' && t.exitCode === 0 && t.passed > 0 && t.failed === 0 && !t.reason) tested.add(t.commandId);
    if (t.status === 'fail' && !t.reason && t.exitCode >= 0 && t.exitCode < 124) {
      const counts = testCaseCounts({ ...t, resultFormat: t.resultFormat ?? undefined });
      if ((counts?.failed ?? 0) > 0 || t.exitCode > 0) {
        failed.add(t.commandId);
      }
    }
  }
  // Command IDs such as "test" alone are too broad to infer a shared failure across tasks.
  return mapping.filter(check => check.required && check.commandIds.length > 0 && (row.passed
    ? check.commandIds.every(id => tested.has(id) && !failed.has(id))
    : check.commandIds.some(id => failed.has(id))));
}

/** Read the independent candidate checks, including automatic repair attempts that never reached human review.
 * Only command metadata is projected, never the command or test logs. */
function verificationFacts(db: Db, scope: LearningScope) {
  const rows = db.all<Verification>(`${scopeTasks}
    SELECT ${taskColumns},e.id AS sourceId,e.delivery_version AS deliveryVersion,e.created_at AS at,
      e.commit_sha AS "commit",e.base_sha AS base,e.passed,e.stale,p.id AS planId,p.acceptance_checks_json AS mappings,
      EXISTS (SELECT 1 FROM p1_false_pass_marks f WHERE f.project_id=t.project_id AND f.task_id=t.id
        AND f.delivery_version=e.delivery_version AND f.active=1) AS falsePass,
      (EXISTS (SELECT 1 FROM reviews r WHERE r.task_id=t.id AND r.decision IN ('reject','partial')
          AND r.decided_at BETWEEN t.start AND t.through)
        OR EXISTS (SELECT 1 FROM p1_false_pass_marks f WHERE f.project_id=t.project_id AND f.task_id=t.id AND f.active=1)) AS corrected,
      (SELECT json_group_array(json_object('commandId',j.value->>'commandId','status',j.value->>'status',
        'simulated',COALESCE(j.value->>'simulated',0),'unknown',j.value->>'unknown','notRun',j.value->>'notRun',
        'exitCode',j.value->>'exitCode','reason',j.value->>'reason','resultFormat',j.value->>'resultFormat',
        'passed',j.value->>'passed','failed',j.value->>'failed'))
        FROM json_each(CASE WHEN json_valid(e.tests_json) THEN e.tests_json ELSE '[]' END) j WHERE j.type='object') AS tests
    FROM scoped t JOIN evidence e ON e.task_id=t.id
    JOIN plan_versions p ON p.id=e.plan_version_id AND p.task_id=t.id AND p.status IN ('published','superseded')
    WHERE t.work_kind='code' AND e.id IN (${independentVerificationSql('either')})
    ORDER BY e.created_at DESC,e.rowid DESC LIMIT ?`, ...parameters(scope));
  const facts: Fact[] = [];
  const controls = new Map<string, GrowthLearningEvidence[]>();
  const repairs = new Map<string, { event: GrowthLearningEvidence; commit: string }>();
  const observed = rows.slice(0, sourceLimit).map(row => ({ row, results: checks(row) }));
  const clean = cleanSources(observed.flatMap(({ row, results }) => [row.example, ...results.map(check => check.text)]));
  // Rows are newest first. A later pass counts as a repair only for the same task, plan, check and baseline.
  for (const { row, results } of observed) {
    for (const check of results) {
      const subject = clean(check.text);
      if (!subject || infrastructure.test(subject)) continue;
      const identity = [normalize(subject), [...check.commandIds].sort()];
      const pair = requestHash([row.taskId, row.planId, row.base, identity]);
      if (row.passed) {
        if (row.stale || row.falsePass || repairs.has(pair)) continue;
        const event = evidence(row, 'passed', '后续候选通过同一验收项，' + subject);
        if (!event) continue;
        repairs.set(pair, { event, commit: row.commit });
        if (!row.corrected && rows.length <= sourceLimit) {
          const key = signalKey('verification', row.workKind, identity);
          const peers = controls.get(key) ?? [];
          const control = evidence(row, 'control', '独立对照任务通过同一验收项，' + subject);
          if (control) peers.push(control);
          controls.set(key, peers);
        }
      } else {
        const source = evidence(row, 'failed', '独立验证未通过，' + subject);
        if (!source) continue;
        const after = repairs.get(pair);
        const repaired = after && after.commit !== row.commit ? after : undefined;
        facts.push(fact(clean, row, source, 'verification', identity, subject,
          [row.base, row.planId, row.commit, repaired?.commit], repaired?.event));
      }
    }
  }
  return { facts, controls, truncated: rows.length > sourceLimit };
}

const signals = {
  false_pass: { label: '验收后发现遗漏', priority: 'urgent' },
  recurrence: { label: '已确认同因返工', priority: 'high' },
  verification: { label: '同一验收项反复未过', priority: 'high' },
  review: { label: '退回意见重复，待核实原因', priority: 'normal' },
} as const;
const rank = { urgent: 0, high: 1, normal: 2 };

type Group = {
  roots: Map<string, Fact>;
  interventions: Map<string, { taskId: string; minutes: number }>;
};

function byRecordedCost(a: LearningIssue, b: LearningIssue) {
  if (a.remediationMinutes === null) return b.remediationMinutes === null ? 0 : 1;
  if (b.remediationMinutes === null) return -1;
  return b.remediationMinutes - a.remediationMinutes;
}

export function collectLearningSignals(db: Db, scope: LearningScope) {
  const reviews = reviewFacts(db, scope), verification = verificationFacts(db, scope);
  const groups = new Map<string, Group>();
  for (const row of [...reviews.facts, ...verification.facts]) {
    const group: Group = groups.get(row.key) ?? { roots: new Map(), interventions: new Map() };
    // Each root gets one vote. Each recorded intervention counts once, even with multiple feedback rows.
    const { taskId, sourceId } = row.source;
    if (!group.roots.has(taskId)) group.roots.set(taskId, row);
    if (row.remediationMinutes !== null) {
      group.interventions.set(sourceId, { taskId, minutes: row.remediationMinutes });
    }
    groups.set(row.key, group);
  }
  const issues: LearningIssue[] = [];
  for (const [key, { roots, interventions }] of groups) {
    const facts = [...roots.values()];
    const first = facts[0]!;
    const { signal, example, workKind, subject } = first;
    if (signal !== 'false_pass' && facts.length < 2) continue;
    const { label, priority } = signals[signal];
    const recorded = [...interventions.values()];
    const remediationMinutes = recorded.length ? recorded.reduce((sum, row) => sum + row.minutes, 0) : null;
    const remediationTaskCount = new Set(recorded.map(row => row.taskId)).size;
    // A control must never be one of the failing roots. It carries no vote and is not a repair.
    const control = verification.controls.get(key)?.find(event => !roots.has(event.taskId));
    const fixes = facts.filter(item => item.resolution);
    const slots = control ? 11 : 12;
    const paired = fixes.slice(0, Math.max(3, slots - facts.length));
    const shown = [...new Set([first, ...paired, ...facts])].slice(0, slots - paired.length);
    const evidence = [...shown.map(item => item.source), ...paired.map(item => item.resolution!)];
    if (control) evidence.push(control);
    issues.push({ key, signal, priority, subject, example, workKind, title: clipped(label + ' · ' + subject, 200),
      taskCount: facts.length, resolvedCount: fixes.length, remediationMinutes, remediationTaskCount,
      lastSeenAt: first.source.at, evidence, fingerprint: requestHash([facts, control, [...interventions]]) });
  }
  issues.sort((a, b) => rank[a.priority] - rank[b.priority] || b.taskCount - a.taskCount || byRecordedCost(a, b) ||
    b.lastSeenAt.localeCompare(a.lastSeenAt) || a.key.localeCompare(b.key));
  return { issues, truncated: reviews.truncated || verification.truncated };
}
