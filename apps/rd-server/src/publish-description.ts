/**
 * 平台生成的 MR 描述（v2-lite 方案第 7 章 / 任务书 §9.2 第 4 条）。
 *
 * 只用已持久化的平台字段：会话号、计划 hash、基线/候选 SHA、范围检查结果、逐条命令结果
 * （命令文本在写入证据时已经过 `sanitizeEvidenceText`）、未验证项与证据 id。
 * 明确不包含：模型自由文本、计划 context/assumptions、执行日志原文（`TestRecord.log`）、令牌与地址。
 *
 * 对同一 evidence 必须确定性输出：R2 发布对账用同一字符串比较远端 MR 是否已更新到期望描述。
 */
import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import type { ReviewFindingLevel, ReviewReport } from '@starmeta-ai/contracts/rd';
import { sanitizeEvidenceText } from './evidence-text';

export const PUBLISH_DESCRIPTION_MAX_LENGTH = 8_000;
const MAX_COMMANDS = 20;
const MAX_UNVERIFIED = 10;
const MAX_COMMAND_CHARS = 300;
const MAX_UNVERIFIED_CHARS = 200;

export interface PublishDescriptionInput {
  publicNumber: string;
  planHash: string;
  baseSha: string;
  commitSha: string;
  rangeCheck: string;
  passed: boolean;
  /** `evidence.tests_json` 原文；非法 JSON 按空处理，发布不能因此失败。 */
  testsJson: string;
  /** `evidence.checks_json` 原文；非法 JSON 按空处理。 */
  checksJson: string;
  evidenceId: string;
}

interface TestEntry { cmd?: unknown; status?: unknown; exitCode?: unknown; simulated?: unknown }
interface CheckEntry { text?: unknown; result?: unknown }

function parseArray(value: string): unknown[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 单行化并截断：多行内容不能破坏“一行一条命令结果”的结构，也不能无限增长。 */
function singleLine(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex -- Platform fields are data; strip control characters before composing.
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

function commandLine(entry: unknown, index: number): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const test = entry as TestEntry;
  const command = singleLine(test.cmd, MAX_COMMAND_CHARS);
  const simulated = test.simulated === true ? '（模拟）' : '';
  const status = singleLine(test.status, 40);
  const exit = typeof test.exitCode === 'number' && Number.isFinite(test.exitCode) ? String(test.exitCode) : 'n/a';
  if (!command && !status) return null;
  return `- 检查 ${index + 1}：${command || '(未记录命令)'} → ${status || 'unknown'}${simulated}（exit ${exit}）`;
}

function unverifiedText(entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const check = entry as CheckEntry;
  if (check.result !== 'unverified') return null;
  return singleLine(check.text, MAX_UNVERIFIED_CHARS) || null;
}

/**
 * 生成确定性的 MR 描述。长度超限时先按条数截掉命令结果，再截断未验证列表；
 * 会话/计划/基线/候选/证据 id 与“验证”结论始终保留。
 */
export function publishDescription(input: PublishDescriptionInput): string {
  const tests = parseArray(input.testsJson);
  const simulated = tests.some(item => (item as TestEntry | null)?.simulated === true);
  const header = [
    `会话：${singleLine(input.publicNumber, 80)}`,
    `计划：${singleLine(input.planHash, 128)}`,
    `基线：${singleLine(input.baseSha, 128)}`,
    `候选：${singleLine(input.commitSha, 128)}`,
    `验证：${simulated ? '含模拟结果，' : ''}${input.passed ? '通过' : '未通过'}（范围检查=${singleLine(input.rangeCheck, 40) || 'unknown'}）`,
  ];
  const footer = [`证据：${singleLine(input.evidenceId, 128)}`];
  const commands = tests.map((entry, index) => commandLine(entry, index))
    .filter((line): line is string => line !== null).slice(0, MAX_COMMANDS);
  const checks = parseArray(input.checksJson).map(unverifiedText).filter((line): line is string => line !== null);
  const unverified = checks.slice(0, MAX_UNVERIFIED);
  const result = simulated ? '记录含模拟测试，请在实际环境复验。' : input.passed ? '平台检查通过。' : '平台检查未通过。';
  const lead = result +
    (checks.length ? `还有 ${checks.length} 项需要人工核对。` : '');
  const unverifiedLine = unverified.map(text => '- 未验证：' + text);
  const render = (commandLines: string[], unverifiedLines: string[]) => [
    lead, ...unverifiedLines, ...(checks.length > unverifiedLines.length ? ['其余待核对项见本次验证记录。'] : []),
    '', ...commandLines, '', ...header, ...footer,
  ].join('\n');

  let keptCommands = commands;
  let keptUnverified = unverifiedLine;
  let text = render(keptCommands, keptUnverified);
  while (text.length > PUBLISH_DESCRIPTION_MAX_LENGTH && keptCommands.length) {
    keptCommands = keptCommands.slice(0, -1);
    text = render(keptCommands, keptUnverified);
  }
  while (text.length > PUBLISH_DESCRIPTION_MAX_LENGTH && keptUnverified.length) {
    keptUnverified = keptUnverified.slice(0, -1);
    text = render(keptCommands, keptUnverified);
  }
  return text.slice(0, PUBLISH_DESCRIPTION_MAX_LENGTH);
}

/**
 * 评审评论正文（技术方案 7.2 第 5 步 / PRD FR-6.8、FR-6.9）。
 *
 * 每条 finding 一条评论：级别 + 文件与行号、说明、平台校验过的依据；
 * 末尾是不可见的去重标记 `<!-- starmate:W-<编号>:v<交付版本>:<finding_key> -->`，
 * 结果不明时用 `CodeHost.listOwnNotes` 回读后只补发缺失的。
 * 评论只含平台字段与已脱敏的模型说明；令牌、工作区路径和内部 id 不进入正文。
 */
export const REVIEW_COMMENT_MAX_LENGTH = 4_000;
const REVIEW_MARKER_PATTERN = /<!--\s*starmate:(W-\d+):v(\d+):([0-9a-f]{64})\s*-->/;
const MAX_REVIEW_REFERENCES = 8;
const MAX_REFERENCE_CLAIM_BYTES = 500;
const LEVEL_LABELS: Record<ReviewFindingLevel, string> = { blocking: '阻塞', suggestion: '建议' };
const SOURCE_LABELS: Record<string, string> = { code: '代码', design: '设计', test: '验证', scope: '范围' };

export interface ReviewCommentEvidence {
  id: string;
  source: string;
  path: string;
  startLine: number;
  endLine: number;
  claim: string;
}

export interface ReviewCommentFinding {
  level: ReviewFindingLevel;
  title: string;
  description: string;
  evidenceIds: readonly string[];
}

export interface ReviewCommentInput {
  publicNumber: string;
  deliveryVersion: number;
  findingKey: string;
  finding: ReviewCommentFinding;
  evidence: readonly ReviewCommentEvidence[];
}

/** 去重标记：工作项编号 + 交付版本 + 意见 key。 */
export function reviewCommentMarker(input: { publicNumber: string; deliveryVersion: number; findingKey: string }): string {
  if (!/^[TW]-\d+$/.test(input.publicNumber)) {
    throw new RdError(ErrorCodes.validation, '工作项编号格式不支持评审评论标记', { publicNumber: input.publicNumber.slice(0, 40) });
  }
  const number = input.publicNumber.replace(/^[TW]-/, '');
  return `<!-- starmate:W-${number}:v${input.deliveryVersion}:${input.findingKey} -->`;
}

/** 从评论正文回读去重标记；没有标记（非平台评论）返回 null。 */
export function extractReviewMarker(text: string): string | null {
  const match = REVIEW_MARKER_PATTERN.exec(text);
  return match ? match[0] : null;
}

function commentText(value: string, maxBytes: number): string {
  const sanitized = sanitizeEvidenceText(value, { maxBytes }).text;
  // 模型文本里的 HTML 注释开头必须转义，否则可以伪造去重标记。
  return sanitized.replaceAll('<!--', '&lt;!--').replaceAll('-->', '--&gt;');
}

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

export function reviewCommentBody(input: ReviewCommentInput): string {
  const { finding } = input;
  const references = finding.evidenceIds
    .map((id) => input.evidence.find((item) => item.id === id))
    .filter((item): item is ReviewCommentEvidence => item !== undefined)
    .slice(0, MAX_REVIEW_REFERENCES);
  const primary = references[0];
  const header = `**${LEVEL_LABELS[finding.level]}** · ${primary ? `${primary.path}:${primary.startLine}–${primary.endLine}` : '未引用文件'}`;
  const title = `**${commentText(finding.title, 300)}**`;
  const description = `说明：${commentText(finding.description, REVIEW_COMMENT_MAX_LENGTH - 1_024)}`;
  const basis = references.length
    ? references.map((item) => `- ${SOURCE_LABELS[item.source] ?? '依据'} ${item.path}:${item.startLine}–${item.endLine} — ${commentText(item.claim, MAX_REFERENCE_CLAIM_BYTES)}`)
    : ['- 未引用平台校验过的证据'];
  const content = [header, '', title, '', description, '', '依据：', ...basis].join('\n');
  const marker = reviewCommentMarker({
    publicNumber: input.publicNumber, deliveryVersion: input.deliveryVersion, findingKey: input.findingKey,
  });
  return truncateUtf8(content, REVIEW_COMMENT_MAX_LENGTH - Buffer.byteLength(marker) - 2) + '\n\n' + marker;
}

export interface ReviewNote {
  key: string;
  path: string;
  line: number;
  body: string;
}

/** 把校验后的报告转成 CodeHost.postReview 的逐条评论；级别/key 缺失即拒绝（v3 评审必须分级）。 */
export function reviewNotes(input: { publicNumber: string; deliveryVersion: number; report: ReviewReport }): ReviewNote[] {
  return input.report.findings.map((finding) => {
    if (finding.level === undefined || finding.key === undefined) {
      throw new RdError(ErrorCodes.validation, '评审评论要求每条意见包含分级与内容 key', { findingId: finding.id });
    }
    const primary = input.report.evidence.find((item) => item.id === finding.evidenceIds[0]);
    if (!primary) throw new RdError(ErrorCodes.validation, '评审意见缺少可引用的文件位置', { findingId: finding.id });
    return {
      key: finding.key,
      path: primary.path,
      line: primary.startLine,
      body: reviewCommentBody({
        publicNumber: input.publicNumber,
        deliveryVersion: input.deliveryVersion,
        findingKey: finding.key,
        finding: { ...finding, level: finding.level },
        evidence: input.report.evidence,
      }),
    };
  });
}
