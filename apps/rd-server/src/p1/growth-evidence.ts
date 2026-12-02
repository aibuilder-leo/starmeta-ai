import { AcceptanceCheck, GitCommitSha } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { Db } from '../db';

export interface ReviewEvidenceRef { task_id: string; delivery_version: number; evidence_id: string | null; decided_at: string }
interface ReviewEvidence { id: string; base_sha: string; commit_sha: string; plan_version_id: string; tests_json: string; checks_json: string }

export function verifiedReviewEvidence(db: Db, review: ReviewEvidenceRef): ReviewEvidence | undefined {
  if (!review.evidence_id) return undefined;
  const result = db.get<ReviewEvidence>(`
    SELECT e.id,e.base_sha,e.commit_sha,e.plan_version_id,e.tests_json,e.checks_json FROM evidence e
    WHERE e.id=? AND e.task_id=? AND e.delivery_version=? AND e.passed=1 AND e.stale=0 AND e.range_check='pass' AND e.created_at<=?
      AND EXISTS(SELECT 1 FROM artifacts a
        WHERE a.evidence_id=e.id AND a.task_id=e.task_id AND a.delivery_version=e.delivery_version AND a.base_sha=e.base_sha
          AND ((a.kind='coding_delivery' AND a.sha256=e.commit_sha) OR a.kind='report'))`,
  review.evidence_id, review.task_id, review.delivery_version, review.decided_at);
  if (!result || !GitCommitSha.safeParse(result.base_sha).success || !GitCommitSha.safeParse(result.commit_sha).success) return undefined;
  return result;
}

/** Learn only from a concrete persisted acceptance criterion and its passing command records. */
export function acceptedCriterion(db: Db, taskId: string, evidence: ReviewEvidence): string | undefined {
  const plan = db.get<{ acceptance_checks_json: string }>(`
    SELECT acceptance_checks_json FROM plan_versions WHERE id=? AND task_id=? AND status IN ('published','superseded')`,
  evidence.plan_version_id, taskId);
  if (!plan) return undefined;
  try {
    const mapped = z.array(AcceptanceCheck).parse(JSON.parse(plan.acceptance_checks_json));
    const checks = z.array(z.object({ text: z.string(), result: z.string() })).parse(JSON.parse(evidence.checks_json));
    const tests = z.array(z.object({ commandId: z.string().optional(), status: z.string() })).parse(JSON.parse(evidence.tests_json));
    const failing = new Set(tests.filter(({ status }) => status !== 'pass').flatMap(({ commandId }) => commandId ?? []));
    const passing = new Set(tests.filter(({ status }) => status === 'pass').flatMap(({ commandId }) => commandId ?? []));
    const passed = new Set(checks.filter(({ result }) => result === 'pass').map(({ text }) => text));
    const notPassed = new Set(checks.filter(({ result }) => result !== 'pass').map(({ text }) => text));
    return mapped.find(({ text, required, commandIds }) => required && passed.has(text) && !notPassed.has(text) && commandIds.length > 0 &&
      commandIds.every((commandId) => passing.has(commandId) && !failing.has(commandId)))?.text;
  } catch { return undefined; }
}
