import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '@starmeta-ai/contracts/rd';
import { gitOk } from '../src/git';
import { renderReviewReport, ReviewReportError, reviewFindingKey, verifyReviewReport } from '../src/review-report';

let root: string;
let repoPath: string;
let home: string;
let baseSha: string;
const report = () => ({
  schemaVersion: 1, taskKind: 'review', baseSha, summary: 'The feature exists with an incomplete edge case.',
  sections: [{ id: 'feature-1', title: 'Required feature', status: 'partial', summary: 'Implementation is incomplete', evidenceIds: ['design', 'code'] }],
  findings: [{ id: 'f1', severity: 'P2', title: 'Missing edge', description: 'The edge case required by the design is not implemented.', requirementId: 'feature-1', evidenceIds: ['design', 'code'] }],
  evidence: [
    { id: 'design', source: 'design', path: 'design.md', startLine: 1, endLine: 2, claim: 'Feature and edge are required', quote: 'Required feature\nRequired edge' },
    { id: 'code', source: 'code', path: 'src/feature.ts', startLine: 1, endLine: 1, claim: 'Only the main path exists', quote: 'export const feature = true;' },
  ],
  limitations: ['Static review; no project tests executed.'],
});
const verify = (value: unknown, requiredSectionIds?: string[]) => verifyReviewReport({ report: value, repoPath, baseSha, home, requiredSectionIds });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rd-review-report-'));
  repoPath = join(root, 'repo'); home = join(root, 'home');
  mkdirSync(join(repoPath, 'src'), { recursive: true }); mkdirSync(home);
  writeFileSync(join(repoPath, 'design.md'), 'Required feature\nRequired edge\n');
  writeFileSync(join(repoPath, 'src/feature.ts'), 'export const feature = true;\n');
  symlinkSync('design.md', join(repoPath, 'link.md'));
  gitOk(repoPath, ['init', '-q'], home); gitOk(repoPath, ['add', '.'], home);
  gitOk(repoPath, ['commit', '-qm', 'fixture'], home);
  baseSha = gitOk(repoPath, ['rev-parse', 'HEAD'], home);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('read-only review artifact verification', () => {
  it('verifies Git object evidence independent of current worktree and recomputes submitted hashes', () => {
    writeFileSync(join(repoPath, 'design.md'), 'uncommitted drift');
    const value = report();
    const result = verify({ ...value, evidence: value.evidence.map((item) => ({ ...item, sha256: sha256('invented') })) }, ['feature-1']);
    expect(result.report.evidence[0]?.sha256).toBe(sha256('Required feature\nRequired edge\n'));
    expect(result.checks[0]?.result).toBe('pass');
    expect(result.checks.find((check) => check.text === 'Required feature')?.result).toBe('unverified');
    expect(readFileSync(join(repoPath, 'design.md'), 'utf8')).toBe('uncommitted drift');
    expect(verify(value, ['feature-1']).reportHash).toBe(result.reportHash);
  });

  it('rejects stale baselines, missing files, symlinks and traversal', () => {
    expect(() => verify({ ...report(), baseSha: 'b'.repeat(40) })).toThrow(/baseline/);
    for (const path of ['missing.md', 'link.md', '../outside', '/etc/passwd']) {
      const value = report();
      value.evidence[0]!.path = path;
      expect(() => verify(value), path).toThrow();
    }
  });

  it('rejects fake line ranges and non-contiguous or invented quotes', () => {
    const value = report();
    value.evidence[0]!.endLine = 3;
    expect(() => verify(value)).toThrow(/line range/);
    value.evidence[0]!.endLine = 2;
    value.evidence[0]!.quote = 'Required feature ... Required edge';
    expect(() => verify(value)).toThrow(/contiguous/);
    value.evidence[0]!.quote = '   ';
    expect(() => verify(value)).toThrow(/contiguous/);
  });

  it('identifies the rejected evidence location without exposing file or quote content', () => {
    for (const failure of ['path', 'lines', 'quote'] as const) {
      const value = report();
      const item = value.evidence[0]!;
      item.quote = 'PRIVATE_QUOTE_CONTENT';
      if (failure === 'path') item.path = 'missing.md';
      if (failure === 'lines') item.endLine = 99;
      try { verify(value); expect.fail('invalid evidence must remain rejected'); }
      catch (error) {
        expect(error).toBeInstanceOf(ReviewReportError);
        expect((error as ReviewReportError).code).toBe('invalid_evidence_' + failure);
        const message = (error as Error).message;
        expect(message).toContain('"evidenceId":"design"');
        expect(message).toContain('"path":"' + item.path + '"');
        expect(message).toContain('"startLine":1');
        expect(message).toContain('"endLine":' + item.endLine);
        if (failure !== 'path') expect(message).toContain('"actualLineCount":2');
        expect(message).not.toContain('Required feature');
        expect(message).not.toContain('Required edge');
        expect(message).not.toContain('PRIVATE_QUOTE_CONTENT');
        expect(message).not.toContain(repoPath);
        expect(message).not.toContain(home);
      }
    }
  });

  it('blocks incomplete required sections without treating missing implementation as failed review', () => {
    const value = report();
    value.sections[0]!.status = 'missing';
    expect(verify(value, ['feature-1']).checks[0]?.result).toBe('pass');
    value.sections[0]!.status = 'not_reviewed';
    expect(() => verify(value, ['feature-1'])).toThrow(/required review section/);
    const unchecked = verify(value);
    expect(unchecked.checks.some((check) => check.result === 'unverified')).toBe(true);
    expect(renderReviewReport(unchecked.report).split('## 需求覆盖矩阵')[0]).toContain('1 项需求没检查');
    expect(() => verify(report(), ['unknown'])).toThrow(/required review section/);
  });

  it('renders useful escaped Markdown without presenting integrity as semantic approval', () => {
    const value = report();
    value.summary = '<script>fake</script> | summary';
    const result = verify(value);
    const output = renderReviewReport(result.report);
    expect(output).toContain('需求覆盖矩阵');
    expect(output).toContain('src/feature.ts:1–1');
    expect(output).toContain('Static review');
    expect(output).toContain('仍需人工验收');
    expect(output).not.toContain('<script>');
  });

  it('requires v3 levels and derives the content key instead of trusting the model', () => {
    const base = report();
    const leveled = { ...base, findings: [{ ...base.findings[0]!, level: 'blocking' as const }] };
    const verified = verifyReviewReport({ report: leveled, repoPath, baseSha, home, requireFindingLevels: true });
    const finding = verified.report.findings[0]!;
    expect(finding.level).toBe('blocking');
    expect(finding.key).toMatch(/^[0-9a-f]{64}$/);
    expect(finding.key).toBe(reviewFindingKey({ ...finding, level: 'blocking' }));
    // 模型自报的 key 被平台按内容重算覆盖。
    const spoofed = verifyReviewReport({
      report: { ...leveled, findings: [{ ...leveled.findings[0]!, key: 'a'.repeat(64) }] },
      repoPath, baseSha, home, requireFindingLevels: true,
    });
    expect(spoofed.report.findings[0]!.key).toBe(finding.key);
    // 同一份报告重复校验得到相同 reportHash（评论幂等的前提）。
    expect(verifyReviewReport({ report: leveled, repoPath, baseSha, home, requireFindingLevels: true }).reportHash)
      .toBe(verified.reportHash);
  });

  it('rejects missing levels and duplicate content keys but leaves legacy reports unchanged', () => {
    const missing = (() => {
      try { verifyReviewReport({ report: report(), repoPath, baseSha, home, requireFindingLevels: true }); return null; } catch (error) { return error; }
    })();
    expect(missing).toMatchObject({ code: 'invalid_finding_level' });
    expect((missing as Error).message).not.toContain('Missing edge');

    const base = report();
    const duplicate = {
      ...base,
      findings: [
        { ...base.findings[0]!, level: 'suggestion' as const },
        { ...base.findings[0]!, id: 'f2', level: 'suggestion' as const },
      ],
    };
    const duplicated = (() => {
      try { verifyReviewReport({ report: duplicate, repoPath, baseSha, home, requireFindingLevels: true }); return null; } catch (error) { return error; }
    })();
    expect(duplicated).toMatchObject({ code: 'invalid_finding_key' });

    const legacy = verifyReviewReport({ report: report(), repoPath, baseSha, home });
    expect(legacy.report.findings[0]).toEqual(report().findings[0]);
    expect(legacy.report.findings[0]!.key).toBeUndefined();
  });

  it('renders leveled findings grouped by blocking and suggestion', () => {
    const base = report();
    const leveled = {
      ...base,
      findings: [
        { ...base.findings[0]!, id: 'f2', title: '可读性', level: 'suggestion' as const, evidenceIds: ['code'] },
        { ...base.findings[0]!, level: 'blocking' as const },
      ],
    };
    const output = renderReviewReport(verifyReviewReport({ report: leveled, repoPath, baseSha, home, requireFindingLevels: true }).report);
    const [summary] = output.split(baseSha);
    expect(summary).toContain(base.summary);
    expect(summary).toContain(base.findings[0]!.title);
    expect(summary).not.toContain('可读性');
    expect(output).toContain('阻塞 1 条 · 建议 1 条');
    expect(output).toContain('### 阻塞 · design.md:1–2');
    expect(output).toContain('### 建议 · src/feature.ts:1–1');
    expect(output).toContain('**可读性**');
    expect(output).toContain('没有点通过、没有合并、没有改源分支');
  });
});
