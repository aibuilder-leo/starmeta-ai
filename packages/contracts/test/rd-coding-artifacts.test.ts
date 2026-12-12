import { describe, expect, it } from 'vitest';
import { CandidateReview, CodingArtifacts, EvidenceText } from '../src/rd';

const sha = 'a'.repeat(40);
const text = { status: 'available', text: 'diff --git a/src/x b/src/x\n', truncated: false, redacted: false };
const artifact = { baseSha: sha, commitSha: 'b'.repeat(40), status: 'available', files: [{ path: 'src/x', additions: 1, deletions: 0, binary: false }], filesTruncated: false, totals: { files: 1, additions: 1, deletions: 0, binaryFiles: 0 }, patch: text };

describe('frozen coding evidence contract', () => {
  it('distinguishes missing historical evidence from an empty captured log', () => {
    expect(EvidenceText.parse({ ...text, text: '' }).status).toBe('available');
    expect(EvidenceText.parse({ ...text, text: '', status: 'unavailable', reason: 'legacy_not_recorded' }).status).toBe('unavailable');
    expect(EvidenceText.safeParse({ ...text, status: 'unavailable' }).success).toBe(false);
  });
  it('requires fixed SHAs and repository-relative paths with honest binary line counts', () => {
    expect(CodingArtifacts.safeParse(artifact).success).toBe(true);
    expect(CodingArtifacts.safeParse({ ...artifact, commitSha: 'HEAD' }).success).toBe(false);
    expect(CodingArtifacts.safeParse({ ...artifact, files: [{ ...artifact.files[0], path: '/Users/host/secret' }] }).success).toBe(false);
    expect(CodingArtifacts.safeParse({ ...artifact, files: [{ ...artifact.files[0], binary: true }] }).success).toBe(false);
    expect(CodingArtifacts.safeParse({ ...artifact, files: [{ ...artifact.files[0], additions: null, deletions: null, binary: true }], totals: { files: 1, additions: 0, deletions: 0, binaryFiles: 1 } }).success).toBe(true);
  });
  it('does not let unavailable or truncated metadata pretend to be a complete diff', () => {
    expect(CodingArtifacts.safeParse({ ...artifact, status: 'unavailable' }).success).toBe(false);
    expect(CodingArtifacts.safeParse({ ...artifact, totals: { ...artifact.totals, files: 2 } }).success).toBe(false);
    expect(CodingArtifacts.safeParse({ ...artifact, filesTruncated: true, totals: { ...artifact.totals, files: 2 } }).success).toBe(true);
    expect(EvidenceText.safeParse({ ...text, text: 'x'.repeat(65537) }).success).toBe(false);
  });
});

describe('team review evidence', () => {
  const row = { reviewerId: 'reviewer', reviewerName: '小林', revisionId: 'r1', teamTaskId: 'team1', evidenceId: 'ev1',
    deliveryVersion: 1, commitSha: sha, summary: '核对计数', needsAttention: true,
    observations: [{ path: 'src/report.ts', line: 8, note: '缺少空输入测试' }] };
  it('keeps old observations unclassified and requires attention for missing context', () => {
    const item = row.observations[0]!;
    const visible = { ...row, needsAttention: false, observations: [{ ...item, basis: 'visible' }] };
    expect(CandidateReview.parse(visible)).toEqual(visible);
    const pending = { ...row, observations: [...visible.observations, { ...item, line: 9, basis: 'needs_context' }] };
    expect(CandidateReview.parse(pending)).toEqual(pending);
    expect(CandidateReview.safeParse({ ...pending, needsAttention: false }).success).toBe(false);
    for (const basis of ['approved', 'verified', '', null, {}]) {
      expect(CandidateReview.safeParse({ ...row, observations: [{ ...item, basis }] }).success).toBe(false);
    }
  });

  it('requires a pinned version, reviewer revision and lines without any approval field', () => {
    expect(CandidateReview.parse(row)).toEqual(row);
    for (const invalid of [{ observations: [] }, { revisionId: '' }, { deliveryVersion: 0 }, { commitSha: 'HEAD' },
      { approved: true }, { observations: [{ ...row.observations[0], path: '../outside' }] }]) {
      expect(CandidateReview.safeParse({ ...row, ...invalid }).success).toBe(false);
    }
  });
});
