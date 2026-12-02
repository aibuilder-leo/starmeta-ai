import { describe, expect, it } from 'vitest';
import { ReviewFindingKey, ReviewFindingLevel, ReviewReport, canonicalJson, sha256 } from '../src/rd';

const baseSha = 'a'.repeat(40);
const findingKey = 'b'.repeat(64);
const evidence = [
  { id: 'design', source: 'design', path: 'design.md', startLine: 1, endLine: 2, claim: '需求存在' },
  { id: 'code', source: 'code', path: 'src/feature.ts', startLine: 1, endLine: 1, claim: '实现不完整', quote: 'export const feature = true;' },
];
const legacyReport = () => ({
  schemaVersion: 1 as const, taskKind: 'review' as const, baseSha, summary: '评审结论',
  sections: [{ id: 's1', title: '需求', status: 'partial' as const, summary: '部分覆盖', evidenceIds: ['design', 'code'] }],
  findings: [{
    id: 'f1', severity: 'P2' as const, title: '缺少边界', description: '边界未实现',
    requirementId: 's1', evidenceIds: ['design', 'code'],
  }],
  evidence,
  limitations: ['未执行测试'],
});
const leveledReport = () => {
  const report = legacyReport();
  return { ...report, findings: [{ ...report.findings[0]!, level: 'blocking' as const, key: findingKey }] };
};

describe('v3 review report findings', () => {
  it('types the finding level and content key', () => {
    expect(ReviewFindingLevel.options).toEqual(['blocking', 'suggestion']);
    expect(ReviewFindingLevel.parse('blocking')).toBe('blocking');
    expect(ReviewFindingLevel.safeParse('critical').success).toBe(false);
    expect(ReviewFindingKey.safeParse(findingKey).success).toBe(true);
    for (const invalid of ['abc', 'b'.repeat(63), 'B'.repeat(64), `sha256:${'b'.repeat(64)}`]) {
      expect(ReviewFindingKey.safeParse(invalid), invalid).toMatchObject({ success: false });
    }
  });

  it('keeps legacy reports (no level/key) unchanged, including their content hash', () => {
    const raw = legacyReport();
    const parsed = ReviewReport.parse(raw);
    // 不补造 level/key：解析结果与旧报告逐字段相同，历史报告哈希语义不变。
    expect(parsed).toEqual(raw);
    expect(Object.hasOwn(parsed.findings[0]!, 'level')).toBe(false);
    expect(Object.hasOwn(parsed.findings[0]!, 'key')).toBe(false);
    expect(sha256(canonicalJson(parsed))).toBe(sha256(canonicalJson(raw)));
  });

  it('accepts leveled findings and lets the platform fill a missing key later', () => {
    expect(ReviewReport.parse(leveledReport()).findings[0]).toMatchObject({ level: 'blocking', key: findingKey });
    const withoutKey = legacyReport();
    expect(ReviewReport.parse({ ...withoutKey, findings: [{ ...withoutKey.findings[0]!, level: 'suggestion' }] })
      .findings[0]).toMatchObject({ level: 'suggestion' });
    expect(sha256(canonicalJson(ReviewReport.parse(leveledReport())))).not.toBe(sha256(canonicalJson(legacyReport())));
  });

  it('rejects invalid levels, keys without a level and duplicate keys', () => {
    const invalidLevel = legacyReport();
    expect(ReviewReport.safeParse({ ...invalidLevel, findings: [{ ...invalidLevel.findings[0]!, level: 'critical' }] }).success).toBe(false);
    const orphanKey = legacyReport();
    expect(ReviewReport.safeParse({ ...orphanKey, findings: [{ ...orphanKey.findings[0]!, key: findingKey }] }).success).toBe(false);
    const duplicate = legacyReport();
    const result = ReviewReport.safeParse({
      ...duplicate,
      findings: [
        { ...duplicate.findings[0]!, level: 'blocking', key: findingKey },
        { ...duplicate.findings[0]!, id: 'f2', level: 'suggestion', key: findingKey },
      ],
    });
    expect(result.success).toBe(false);
    expect(result.success ? [] : result.error.issues).toMatchObject([{ path: ['findings', 1, 'key'], message: 'Duplicate finding key' }]);
  });

  it('still validates evidence references for leveled findings', () => {
    const report = legacyReport();
    const missingEvidence = { ...report, findings: [{ ...report.findings[0]!, level: 'blocking' as const, evidenceIds: ['missing'] }] };
    expect(ReviewReport.safeParse(missingEvidence).success).toBe(false);
    const noEvidence = { ...report, findings: [{ ...report.findings[0]!, level: 'blocking' as const, evidenceIds: [] }] };
    expect(ReviewReport.safeParse(noEvidence).success).toBe(false);
  });
});
