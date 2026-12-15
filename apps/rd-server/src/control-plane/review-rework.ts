import { reworkComment } from '@starmeta-ai/contracts/rd';
import { sanitizeEvidenceText } from '../evidence-text';
import type { EvidenceRow, Store } from '../store';

export type ReworkRequest = { fromVersion: number; request: string };

// Only a formal, same-scope return of a delivered candidate can supplement the card.
// No task input stream, chat history, attachment, line comment or decision author is needed.
export function reviewRework(store: Store, evidence: EvidenceRow, enterprise: boolean): ReworkRequest[] | undefined {
  if (evidence.delivery_version === 1) return [];
  const rows = store.database.all<ReworkRequest>(`
    SELECT r.delivery_version AS fromVersion, r.comment AS request
    FROM reviews r
    JOIN evidence e ON e.id=r.evidence_id AND e.task_id=r.task_id AND e.delivery_version=r.delivery_version
    JOIN run_events verified ON verified.task_id=r.task_id AND verified.type='verify.finished'
      AND json_extract(verified.payload_json,'$.evidenceId')=e.id AND json_extract(verified.payload_json,'$.sha')=e.commit_sha
    JOIN runs next ON next.task_id=r.task_id AND next.parent_run_id=verified.run_id AND next.trigger='rework'
    JOIN run_events opened ON opened.task_id=r.task_id AND opened.run_id=next.id AND opened.type='run.opened'
    WHERE r.task_id=? AND r.decision='reject' AND r.scope_change='none' AND r.delivery_version<?
      AND e.passed=1 AND e.base_sha=? AND e.created_at<=r.decided_at AND r.decided_at<=opened.at AND opened.at<=?
      AND EXISTS (SELECT 1 FROM artifacts a WHERE a.task_id=r.task_id AND a.delivery_version=r.delivery_version
        AND a.kind='coding_delivery' AND a.evidence_id=e.id AND a.sha256=e.commit_sha AND a.base_sha=e.base_sha)
      AND (?=0 OR (json_extract(opened.payload_json,'$.decisionId')=r.id AND EXISTS (
        SELECT 1 FROM run_events w WHERE w.task_id=r.task_id AND w.run_id=next.id AND w.type='p1.rework.woken'
          AND json_extract(w.payload_json,'$.decisionId')=r.id AND w.at<=?
          AND json_extract(w.payload_json,'$.operationId')=json_extract(opened.payload_json,'$.operationId'))))
    ORDER BY r.delivery_version`, evidence.task_id, evidence.delivery_version, evidence.base_sha, evidence.created_at,
    Number(enterprise), evidence.created_at);

  // Never present a partial or ambiguous sequence as the full set of requirements.
  if (rows.length !== evidence.delivery_version - 1) return;
  const names = store.v3.teamMembers(evidence.task_id)
    .filter(member => member.state !== 'left').map(member => store.getEmployee(member.employee_id)?.name ?? '');
  for (const [i, row] of rows.entries()) {
    if (row.fromVersion !== i + 1 || !row.request?.trim()) return;
    // Check the decoded value before JSON escaping. Do not resolve mentions or forward attachment links.
    const safe = sanitizeEvidenceText(row.request.replaceAll('\r\n','\n'), { maxBytes: 8000 });
    if (safe.redacted || safe.truncated) return;
    // A scoped package is part of the requirement. Match links first and keep masking emails and people.
    row.request = reworkComment(safe.text, names).replace(
      /!?\[[^\]\n]*\]\([^)\n]*\)|(?:https?|file):\/\/\S+|(@[\w.-]+\/[\w.-]+(?:@[\w~^.+-]+)?)|[\w.+-]*[@＠][^\s，。；、：]+/giu,
      (_match, packageName?: string) => packageName ?? '[引用已隐藏]');
    if (!row.request.replaceAll('[引用已隐藏]', '').trim()) return;
  }
  return rows;
}
