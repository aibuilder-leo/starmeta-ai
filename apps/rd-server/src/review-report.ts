import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { GitCommitSha, ReviewReport, canonicalJson, sha256 } from '@starmeta-ai/contracts/rd';
import type { ReviewFindingLevel } from '@starmeta-ai/contracts/rd';
import { gitEnv } from './git';

export interface ReviewCheck {
  text: string;
  result: 'pass' | 'fail' | 'unverified';
  basis: string;
}

export interface VerifiedReviewReport {
  report: ReviewReport;
  reportHash: string;
  checks: ReviewCheck[];
}

export class ReviewReportError extends Error {
  constructor(readonly code:
    'invalid_report' | 'baseline_mismatch' | 'invalid_evidence_path' | 'invalid_evidence_lines' |
    'invalid_evidence_quote' | 'missing_required_section' | 'evidence_unavailable' |
    'invalid_finding_level' | 'invalid_finding_key',
  message: string) {
    super(message);
    this.name = 'ReviewReportError';
  }
}

type ReviewFinding = ReviewReport['findings'][number];

/**
 * 意见 key 的权威来源：按 finding 内容（级别、标题、说明、排序后的依据 id）算稳定摘要。
 * 同一份报告重复校验得到同一个 key，评论发布因此幂等；模型自报值不被信任。
 */
export function reviewFindingKey(finding: Pick<ReviewFinding, 'level' | 'title' | 'description' | 'evidenceIds'> & {
  level: ReviewFindingLevel;
}): string {
  return createHash('sha256').update(canonicalJson({
    level: finding.level,
    title: finding.title,
    description: finding.description,
    evidenceIds: [...finding.evidenceIds].sort(),
  })).digest('hex');
}

type EvidenceLocation = Pick<ReviewReport['evidence'][number], 'id' | 'path' | 'startLine' | 'endLine'>;

/** Only validated identifiers and locations; never include source text or model quotes. */
function evidenceError(code: ReviewReportError['code'], reason: string, evidence: EvidenceLocation, actualLineCount?: number): ReviewReportError {
  const location = {
    evidenceId: evidence.id.slice(0, 120), path: evidence.path,
    startLine: evidence.startLine, endLine: evidence.endLine,
    ...(actualLineCount === undefined ? {} : { actualLineCount }),
  };
  return new ReviewReportError(code, reason + '; ' + JSON.stringify(location));
}

/** Only reads Git objects. Never checks out, runs project scripts, or follows worktree links. */
function readGit(repoPath: string, args: string[], home: string): Buffer {
  const result = spawnSync('git', args, {
    cwd: repoPath, env: gitEnv(home), timeout: 15_000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0 || result.error) throw new ReviewReportError('evidence_unavailable', 'Cannot read the fixed repository object');
  return result.stdout;
}

function decodeText(bytes: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new ReviewReportError('evidence_unavailable', 'Evidence must refer to UTF-8 text'); }
}

export function verifyReviewReport(input: {
  report: unknown;
  repoPath: string;
  baseSha: string;
  home: string;
  requiredSectionIds?: string[];
  /** v3 评审工作项：每条意见必须分级；v2 历史报告不传，保持旧语义。 */
  requireFindingLevels?: boolean;
}): VerifiedReviewReport {
  const parsed = ReviewReport.safeParse(input.report);
  if (!parsed.success) throw new ReviewReportError('invalid_report', 'Report structure or evidence references are invalid');
  const report = parsed.data;
  if (!GitCommitSha.safeParse(input.baseSha).success || report.baseSha !== input.baseSha) {
    throw new ReviewReportError('baseline_mismatch', 'Report baseline does not match the frozen task baseline');
  }
  const actualSha = decodeText(readGit(input.repoPath, ['rev-parse', '--verify', '--end-of-options', input.baseSha + '^{commit}'], input.home)).trim();
  if (actualSha !== input.baseSha) throw new ReviewReportError('baseline_mismatch', 'Baseline must identify the exact immutable commit');
  const files = new Map<string, { text: string; sha256: string }>();
  for (const evidence of report.evidence) {
    let file = files.get(evidence.path);
    if (!file) {
      try {
        const entry = decodeText(readGit(input.repoPath, ['ls-tree', '-z', '--full-tree', input.baseSha, '--', ':(literal)' + evidence.path], input.home));
        const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)\0$/.exec(entry);
        if (!match || match[3] !== evidence.path) {
          throw new ReviewReportError('invalid_evidence_path', 'Evidence path is absent or is not a regular file at the fixed baseline');
        }
        const bytes = readGit(input.repoPath, ['cat-file', 'blob', match[2]!], input.home);
        const text = decodeText(bytes);
        if (text.includes('\0')) throw new ReviewReportError('evidence_unavailable', 'Binary files cannot provide line evidence');
        file = { text, sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
        files.set(evidence.path, file);
      } catch (error) {
        if (error instanceof ReviewReportError) throw evidenceError(error.code, error.message, evidence);
        throw error;
      }
    }
    const lines = file.text === '' ? [] : file.text.split('\n');
    if (lines.at(-1) === '') lines.pop(); // A terminal newline is not an extra source line.
    if (evidence.endLine > lines.length) {
      throw evidenceError('invalid_evidence_lines', 'Evidence line range exceeds the fixed baseline file', evidence, lines.length);
    }
    const excerpt = lines.slice(evidence.startLine - 1, evidence.endLine).join('\n');
    if (evidence.quote !== undefined && (!evidence.quote.trim() || !excerpt.includes(evidence.quote))) {
      throw evidenceError('invalid_evidence_quote', 'Evidence quote is not contiguous text in the cited line range', evidence, lines.length);
    }
    // Submitted hashes are not authority: recompute from the frozen Git blob.
    evidence.sha256 = file.sha256;
  }
  const findingKeys = new Set<string>();
  for (const [index, finding] of report.findings.entries()) {
    if (finding.level === undefined) {
      // 旧报告没有分级：不补造 level/key，报告内容哈希保持不变。
      if (input.requireFindingLevels) {
        throw new ReviewReportError('invalid_finding_level', 'Every review finding must declare level blocking or suggestion; '
          + JSON.stringify({ findingId: finding.id.slice(0, 120), index }));
      }
      continue;
    }
    const key = reviewFindingKey({ ...finding, level: finding.level });
    if (findingKeys.has(key)) {
      throw new ReviewReportError('invalid_finding_key', 'Duplicate finding content key; merge findings with identical level, title, description and evidence; '
        + JSON.stringify({ findingId: finding.id.slice(0, 120), key }));
    }
    findingKeys.add(key);
    // 模型自报的 key 不是权威：与 evidence.sha256 一样按内容重算。
    finding.key = key;
  }
  for (const id of input.requiredSectionIds ?? []) {
    const section = report.sections.find((item) => item.id === id);
    if (!section || section.status === 'not_reviewed' || section.evidenceIds.length === 0) {
      throw new ReviewReportError('missing_required_section', 'A required review section has no completed evidence coverage');
    }
  }
  const checks: ReviewCheck[] = [{
    text: '报告引用与本次代码是否一致', result: 'pass',
    basis: '已对照本次代码核实 ' + report.evidence.length + ' 条引用。还需要你判断报告的结论是否成立。',
  }];
  for (const section of report.sections) {
    checks.push({
      text: section.title, result: 'unverified',
      basis: section.status === 'not_reviewed'
        ? '这部分还没检查，请补充评审。'
        : '已核对引用。请确认实现是否符合需求，报告指出的问题是否成立。',
    });
  }
  if (input.requiredSectionIds === undefined) {
    checks.push({ text: '评审范围', result: 'unverified', basis: '缺少必查清单，无法确认是否有遗漏。' });
  }
  return { report, reportHash: sha256(canonicalJson(report)), checks };
}

function markdown(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\\x60*_[\]{}|]/g, '\\$&').replaceAll('\r', '').replaceAll('\n', '<br>');
}

const statusLabels: Record<ReviewReport['sections'][number]['status'], string> = {
  covered: '已覆盖', partial: '部分覆盖', missing: '缺失', deferred: '留待后续', not_reviewed: '未检查',
};

const findingLevelLabels: Record<ReviewFindingLevel, string> = { blocking: '阻塞', suggestion: '建议' };

/** 意见的文件与行号取自它引用的第一条证据；引用完整性已在 verifyReviewReport 校验。 */
function findingLocation(report: ReviewReport, finding: ReviewFinding): string | null {
  const primary = report.evidence.find((item) => item.id === finding.evidenceIds[0]);
  return primary ? `${primary.path}:${primary.startLine}–${primary.endLine}` : null;
}

export function renderReviewReport(input: ReviewReport): string {
  const report = ReviewReport.parse(input);
  const blockers = report.findings.filter(item => item.level === 'blocking');
  const unchecked = report.sections.filter(section => section.status === 'not_reviewed');
  const first = blockers[0] ?? report.findings[0];
  const lines = [
    '# 需求评审报告', '', markdown(report.summary), '',
    ...(first ? [(blockers.length ? '请先处理阻塞问题' : '建议先看') + '「' + markdown(first.title) + '」。', ''] : []),
    ...(unchecked.length ? ['还有 ' + unchecked.length + ' 项需求没检查，请补充评审。', ''] : []),
    '本次检查的提交 `' + report.baseSha + '`', '',
    '## 需求覆盖矩阵', '', '| ID | 需求 | 覆盖状态 | 说明 | 证据 |', '| --- | --- | --- | --- | --- |',
    ...report.sections.map((section) => '| ' + [markdown(section.id), markdown(section.title), statusLabels[section.status], markdown(section.summary), section.evidenceIds.map(markdown).join(', ')].join(' | ') + ' |'),
    '', '## 发现', '',
  ];
  const blocking = blockers.length;
  const suggestions = report.findings.length - blocking;
  if (report.findings.some((finding) => finding.level !== undefined)) {
    lines.push(`阻塞 ${blocking} 条 · 建议 ${suggestions} 条`, '');
  }
  if (report.findings.length === 0) lines.push('本次没有提出修改意见。', '');
  for (const finding of report.findings) {
    const location = findingLocation(report, finding);
    if (finding.level === undefined) {
      // v2 历史报告没有分级，保持原来的严重级别标题。
      lines.push('### ' + finding.severity + ' · ' + markdown(finding.title), '');
    } else {
      lines.push('### ' + findingLevelLabels[finding.level] + (location === null ? '' : ' · ' + markdown(location)), '');
      lines.push('**' + markdown(finding.title) + '**', '');
    }
    lines.push(markdown(finding.description), '',
      '关联需求：' + markdown(finding.requirementId ?? '未单列') + '；证据：' + finding.evidenceIds.map(markdown).join(', '), '');
  }
  lines.push('## 文件证据', '');
  for (const evidence of report.evidence) {
    lines.push('- ' + markdown(evidence.id) + ' [' + evidence.source + '] ' + markdown(evidence.path) + ':' + evidence.startLine + '–' + evidence.endLine + ' — ' + markdown(evidence.claim));
    if (evidence.sha256) lines.push('  - 文件内容哈希：' + evidence.sha256);
  }
  lines.push('', '## 验证限制', '', '已核对引用的文件和行号。需求是否满足、问题是否成立，仍需人工验收。',
    '本次只读评审没有点通过、没有合并、没有改源分支。', '');
  for (const limitation of report.limitations) lines.push('- ' + markdown(limitation));
  return lines.join('\n') + '\n';
}
