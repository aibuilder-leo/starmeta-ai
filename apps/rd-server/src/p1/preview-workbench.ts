import {
  GitCommitSha, PREVIEW_RECENT_RESULT_LIMIT, PreviewDeliveryVerification, PreviewRecentResult,
} from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';

type ResultRow = Omit<PreviewRecentResult, 'status'> & { decision: string | null };
type VerificationRow = {
  version: number;
  kind: PreviewRecentResult['kind'];
  reportHash: string;
  commitSha: string | null;
  passed: number | null;
  checksJson: string | null;
};

const deliveryStatus: Readonly<Record<string, PreviewRecentResult['status'] | undefined>> = {
  accept: 'accepted', reject: 'rejected', partial: 'partial',
};
const checks = PreviewDeliveryVerification.shape.checks;

const publishedKinds = "a.kind IN ('coding_delivery', 'report') AND a.delivery_version > 0";
// An evidence ID alone does not establish that these are the checks for this delivery.
const linkedEvidence = `LEFT JOIN evidence e ON e.id=a.evidence_id AND e.task_id=a.task_id
  AND e.delivery_version=a.delivery_version AND e.base_sha=a.base_sha
  AND (a.kind='report' OR e.commit_sha=a.sha256)`;

function parseChecks(raw: string | null): PreviewDeliveryVerification['checks'] | null {
  if (raw === null) return null;
  try {
    const result = checks.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch { return null; }
}

export class P1PreviewWorkbench {
  constructor(private readonly db: Db) {}

  recentResults(projectIds: readonly string[]): PreviewRecentResult[] {
    if (projectIds.length === 0) return [];
    const rows = this.db.all<ResultRow>(`
      WITH deliveries AS (
        SELECT a.task_id, a.delivery_version, a.kind, a.evidence_id, a.base_sha, a.sha256,
          a.rowid AS ordinal, t.public_number, t.title, t.project_id,
          ROW_NUMBER() OVER (PARTITION BY a.task_id, a.delivery_version ORDER BY a.rowid DESC) AS position
        FROM tasks t JOIN artifacts a ON a.task_id=t.id
        WHERE t.project_id IN (SELECT value FROM json_each(?)) AND ${publishedKinds}
      ), recent AS (
        SELECT a.task_id, a.public_number, a.title, a.project_id, a.delivery_version, a.kind,
          e.created_at AS submittedAt, a.ordinal
        FROM deliveries a ${linkedEvidence}
        WHERE a.position=1
        ORDER BY submittedAt DESC NULLS LAST, a.ordinal DESC
        LIMIT ?
      )
      SELECT r.public_number AS publicNumber, r.title, r.project_id AS projectId, r.delivery_version AS version,
        CASE r.kind WHEN 'report' THEN 'report' ELSE 'coding' END AS kind, r.submittedAt,
        (SELECT decision FROM reviews WHERE task_id=r.task_id AND delivery_version=r.delivery_version
          ORDER BY rowid DESC LIMIT 1) AS decision
      FROM recent r ORDER BY r.submittedAt DESC NULLS LAST, r.ordinal DESC`, JSON.stringify(projectIds), PREVIEW_RECENT_RESULT_LIMIT);
    return rows.map(({ decision, submittedAt, ...row }) => PreviewRecentResult.parse({
      ...row, submittedAt: PreviewRecentResult.shape.submittedAt.safeParse(submittedAt).success ? submittedAt : null,
      status: decision && Object.hasOwn(deliveryStatus, decision) ? deliveryStatus[decision] : 'submitted',
    }));
  }

  verificationForTask(taskId: string): Map<number, {
    kind: PreviewRecentResult['kind']; reportHash: string; verification: PreviewDeliveryVerification;
  }> {
    const rows = this.db.all<VerificationRow>(`
      SELECT a.delivery_version AS version, CASE a.kind WHEN 'report' THEN 'report' ELSE 'coding' END AS kind,
        a.sha256 AS reportHash, COALESCE(e.commit_sha, CASE a.kind WHEN 'coding_delivery' THEN a.sha256 END) AS commitSha,
        e.passed, e.checks_json AS checksJson
      FROM artifacts a ${linkedEvidence}
      WHERE a.task_id=? AND ${publishedKinds}
      ORDER BY a.rowid`, taskId);
    // Last published artifact wins, consistent with the session view's newest-first ordering.
    return new Map(rows.map(({ version, kind, reportHash, commitSha, passed, checksJson }) => {
      const parsedSha = GitCommitSha.safeParse(commitSha);
      const parsedChecks = parseChecks(checksJson);
      const status = parsedChecks !== null && (passed === 1 || passed === 0) ? (passed === 1 ? 'passed' : 'not_passed') : 'unverified';
      return [version, { kind, reportHash, verification: { status, checks: parsedChecks ?? [], commitSha: parsedSha.success ? parsedSha.data : null } }];
    }));
  }
}
