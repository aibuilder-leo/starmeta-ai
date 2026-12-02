import { DatabaseSync } from 'node:sqlite';
import { CallerContext, CandidateAnchorRequest, type CandidateAnchorResult, type CandidateCompareResult } from '@starmeta-ai/contracts/rd';
import { describe, expect, it, vi } from 'vitest';
import fixture from '../../../packages/contracts/test/fixtures/rd-p1-contract-fixtures.json';
import { migrateAuth } from '../src/auth/repository';
import { Db } from '../src/db';
import { migrateRdConfiguration, migrateV2Sessions } from '../src/migrations';
import { migrateP1DeliveryComments, P1DeliveryComments } from '../src/p1/delivery-comments';
import type { CandidateEvidencePort } from '../src/p1/ports';
import { migrateProjectAccess, SqliteProjectAccess } from '../src/p1/project-access';
import { SCHEMA } from '../src/schema';

const published = CandidateAnchorRequest.parse(fixture.anchorRequest);
const { baseSha, commitSha } = published.anchor;
const secondSha = fixture.receipt.result.commitSha;
const when = fixture.event.occurredAt;
const caller = CallerContext.parse(fixture.callers.member);
const viewer = CallerContext.parse(fixture.callers.viewer);
const outsider = CallerContext.parse(fixture.callers.outside);
const delivery = { taskId: published.taskId, deliveryVersion: 1 };
const first = { ...delivery, anchor: published.anchor, text: '行末空输入也要检查。' };
const comparison = { taskId: published.taskId, fromVersion: 1, toVersion: 2 };
const compareResult: CandidateCompareResult = {
  status: 'available', fromVersion: 1, toVersion: 2, fromSha: commitSha, toSha: secondSha,
  files: [{ path: published.anchor.path, additions: 1, deletions: 1, binary: false }],
  filesTruncated: false, patch: { status: 'available', text: '+ new', truncated: false, redacted: false },
};

function seed(): Db {
  const db = new Db(new DatabaseSync(':memory:'));
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(SCHEMA);
  migrateRdConfiguration(db);
  migrateV2Sessions(db);
  db.tx(() => {
    migrateAuth(db);
    migrateProjectAccess(db);
    migrateP1DeliveryComments(db);
  });
  for (const user of Object.values(fixture.callers)) {
    db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', user.subjectId, user.issuer, user.subjectId, user.subjectId);
  }
  for (const project of fixture.projects) {
    db.run(`
      INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
      VALUES (?,?,'https://repo.example.invalid','main','fixture','[]','[]')`, project.projectId, project.projectId);
    for (const member of project.members) {
      db.run('INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,?)', project.projectId, member.userId, member.role);
    }
  }
  db.run(`
    INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at)
    VALUES (?,'T-10','Synthetic','Synthetic','employee_1',?,'review','synthetic','trace','{}',?,?)`,
  published.taskId, published.projectId, when, when);
  for (const [version, sha] of [[1, commitSha], [2, secondSha], [3, secondSha]] as const) {
    const evidenceId = 'ev_' + version;
    db.run(`
      INSERT INTO evidence(id,task_id,delivery_version,plan_version_id,commit_sha,base_sha,tests_json,range_check,checks_json,replay_cmd,passed,created_at)
      VALUES (?,?,?,'plan',?,?,'[]','pass','[]','synthetic',?,?)`, evidenceId, published.taskId, version, sha, baseSha, version < 3 ? 1 : 0, when);
    db.run(`
      INSERT INTO artifacts(id,task_id,evidence_id,delivery_version,kind,path,sha256,base_sha)
      VALUES (?,?,?,?,?,'',?,?)`, 'artifact_' + version, published.taskId, evidenceId, version, version < 3 ? 'coding_delivery' : 'coding_diff', sha, baseSha);
  }
  return db;
}

function harness() {
  const db = seed();
  const evidence = {
    compare: vi.fn<CandidateEvidencePort['compare']>().mockResolvedValue(compareResult),
    validateAnchor: vi.fn<CandidateEvidencePort['validateAnchor']>().mockResolvedValue({ valid: true }),
  };
  const comments = new P1DeliveryComments(db, new SqliteProjectAccess(db), evidence, { now: () => when });
  return { db, comments, evidence };
}

function insertReview(db: Db, reviewId: string): void {
  db.run(`
    INSERT INTO reviews(id,task_id,delivery_version,evidence_id,decision,comment,scope_change,decided_by,decided_at)
    VALUES (?,?,1,'ev_1','reject','Synthetic','none',?,?)`, reviewId, published.taskId, caller.subjectId, when);
}

describe('P1 A4 delivery comments and compare', () => {
  it('authorizes the requested published version before calling the evidence port', async () => {
    const { db, comments, evidence } = harness();
    try {
      expect(comments.list(viewer, { ...delivery, taskId: 'T-10' })).toEqual([]);
      expect(() => comments.list(outsider, delivery)).toThrow(expect.objectContaining({ code: 'not_found' }));
      await expect(comments.add(viewer, first, 'viewer')).rejects.toMatchObject({ code: 'forbidden' });
      await expect(comments.add(viewer, { ...first, deliveryVersion: 3 }, 'missing')).rejects.toMatchObject({ code: 'not_found' });
      await expect(comments.compare(outsider, comparison)).rejects.toMatchObject({ code: 'not_found' });
      await expect(comments.compare(viewer, { ...comparison, toVersion: 3 })).rejects.toMatchObject({ code: 'not_found' });
      expect(evidence.compare).not.toHaveBeenCalled();
      expect(evidence.validateAnchor).not.toHaveBeenCalled();
    } finally { db.raw.close(); }
  });

  it('returns only comparison results for the selected frozen versions and rechecks read access after the adapter call', async () => {
    const { db, comments, evidence } = harness();
    try {
      await expect(comments.compare(viewer, comparison)).resolves.toEqual(compareResult);
      expect(evidence.compare).toHaveBeenLastCalledWith({ ...comparison, projectId: published.projectId });
      evidence.compare.mockResolvedValueOnce({ ...compareResult, toSha: baseSha });
      await expect(comments.compare(viewer, comparison)).resolves.toEqual({ status: 'unavailable', reason: 'incompatible_history' });
      evidence.compare.mockResolvedValueOnce({ status: 'unavailable', reason: 'missing_object' });
      await expect(comments.compare(viewer, comparison)).resolves.toEqual({ status: 'unavailable', reason: 'missing_object' });
      evidence.compare.mockImplementationOnce(async () => {
        db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?', published.projectId, viewer.subjectId);
        return compareResult;
      });
      await expect(comments.compare(viewer, comparison)).rejects.toMatchObject({ code: 'not_found' });
    } finally { db.raw.close(); }
  });

  it('preserves the original anchor and text, scopes idempotency and lists same-time comments deterministically', async () => {
    const { db, comments, evidence } = harness();
    try {
      const [one, replay] = await Promise.all([comments.add(caller, first, 'same'), comments.add(caller, first, 'same')]);
      expect(replay).toEqual(one);
      await expect(comments.add(caller, { ...first, text: 'changed' }, 'same')).rejects.toMatchObject({ code: 'idempotency_conflict' });
      const oldSide = { ...published.anchor, side: 'old' as const, line: 2 };
      const anotherCaller = CallerContext.parse(fixture.callers.owner);
      const two = await comments.add(anotherCaller, { ...first, anchor: oldSide, text: '  保留原文  ' }, 'same');
      expect(two).toMatchObject({ anchor: oldSide, text: '  保留原文  ', reviewId: null });
      expect(comments.list(viewer, delivery).map(({ id }) => id)).toEqual([one.id, two.id].sort());
      expect(comments.list(viewer, { ...delivery, deliveryVersion: 2 })).toEqual([]);
      await expect(comments.add(caller, { ...first, anchor: { ...published.anchor, commitSha: secondSha } }, 'wrong-sha'))
        .rejects.toMatchObject({ code: 'validation', details: { reason: 'sha_mismatch' } });
      expect(evidence.validateAnchor).toHaveBeenCalledTimes(3);
    } finally { db.raw.close(); }
  });

  it('rejects unverified anchors and a membership revoked during evidence validation', async () => {
    const { db, comments, evidence } = harness();
    try {
      for (const reason of ['line_outside_diff', 'binary', 'truncated', 'unavailable'] as const) {
        evidence.validateAnchor.mockResolvedValueOnce({ valid: false, reason } satisfies CandidateAnchorResult);
        await expect(comments.add(caller, first, reason)).rejects.toMatchObject({ code: 'validation', details: { reason } });
      }
      evidence.validateAnchor.mockImplementationOnce(async () => {
        db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?', published.projectId, caller.subjectId);
        return { valid: true };
      });
      await expect(comments.add(caller, first, 'revoked')).rejects.toMatchObject({ code: 'not_found' });
      expect(comments.list(viewer, delivery)).toEqual([]);
    } finally { db.raw.close(); }
  });

  it('links only selected comments from the target version, once and in the decision transaction', async () => {
    const { db, comments } = harness();
    try {
      const original = await comments.add(caller, first, 'original');
      const unselected = await comments.add(caller, { ...first, text: '保留未提交' }, 'unselected');
      const newer = await comments.add(caller, { ...first, deliveryVersion: 2, anchor: { ...first.anchor, commitSha: secondSha } }, 'newer');
      const target = { ...delivery, projectId: published.projectId };
      expect(() => db.tx(() => {
        insertReview(db, 'wrong');
        comments.linkToDecision(target, 'wrong', [original.id, newer.id]);
      })).toThrow(expect.objectContaining({ code: 'validation' }));
      expect(db.get('SELECT id FROM reviews WHERE id=?', 'wrong')).toBeUndefined();
      expect(comments.list(viewer, delivery).every((item) => item.reviewId === null)).toBe(true);
      db.tx(() => {
        insertReview(db, 'valid');
        comments.linkToDecision(target, 'valid', [original.id]);
      });
      expect(comments.list(viewer, delivery)).toEqual(expect.arrayContaining([
        { ...original, reviewId: 'valid' }, unselected,
      ]));
      expect(() => db.tx(() => {
        insertReview(db, 'duplicate');
        comments.linkToDecision(target, 'duplicate', [original.id]);
      })).toThrow(expect.objectContaining({ code: 'validation' }));
      expect(db.get('SELECT id FROM reviews WHERE id=?', 'duplicate')).toBeUndefined();
      expect(comments.list(viewer, { ...delivery, deliveryVersion: 2 })).toEqual([newer]);
    } finally { db.raw.close(); }
  });
});
