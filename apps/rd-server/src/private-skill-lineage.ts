import { requestHash } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';

export function privateSkillId(memoryId: string, revision: number) {
  return 'learned-' + requestHash([memoryId, revision]).slice(-24);
}

/** Include rolled-back adoptions here: those revisions may still be pinned by historical work. */
export function derivedSkillIds(db: Db, memoryId: string) {
  const sources = db.all<{ revision: number }>(`
    SELECT DISTINCT r.revision FROM memory_revisions r JOIN employee_skill_decisions d
      ON d.proposal_id=r.memory_id||':'||r.revision AND d.employee_id=r.scope_ref
    WHERE r.memory_id=? AND d.adopted_id IS NOT NULL`, memoryId);
  return sources.map(row => privateSkillId(memoryId, row.revision));
}

export function containsPrivateSkill(manifest: string, skillId: string) {
  return manifest.includes(JSON.stringify('skills/' + skillId + '/SKILL.md'));
}

/** Never recreate a sandbox with a purged file, even if the original memory missed the retrieval cutoff. */
export function hasPurgedPrivateSkill(db: Db, revisionId: string | null) {
  if (!revisionId) return false;
  const revision = db.get<{ employee_id: string; manifest_json: string }>(
    "SELECT employee_id,manifest_json FROM employee_revisions WHERE id=? AND instr(manifest_json,'skills/learned-')>0", revisionId);
  if (!revision) return false;
  const removed = db.all<{ memory_id: string; revision: number }>(`
    SELECT r.memory_id,r.revision FROM employee_skill_decisions d JOIN memory_revisions r
      ON d.proposal_id=r.memory_id||':'||r.revision AND d.employee_id=r.scope_ref
    JOIN memories m ON m.id=r.memory_id
    WHERE d.employee_id=? AND d.adopted_id IS NOT NULL AND (m.purge_pending=1 OR m.state='purged')`, revision.employee_id);
  return removed.some(source => containsPrivateSkill(revision.manifest_json, privateSkillId(source.memory_id, source.revision)));
}
