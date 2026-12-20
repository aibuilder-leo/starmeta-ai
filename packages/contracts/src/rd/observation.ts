import { z } from 'zod';
import { ContentHash, GitCommitSha, RepositoryPath } from './evidence';

export const SystemKind = z.enum(['monitor', 'log', 'pipeline']);
export type SystemKind = z.infer<typeof SystemKind>;
export const SystemLoginState = z.enum(['ok', 'expired', 'never', 'unreachable']);
export type SystemLoginState = z.infer<typeof SystemLoginState>;

interface Origin { protocol: string; host: string; port: string }

function parseOrigin(raw: string): Origin | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // `file:` / `mailto:` 等没有主机的 URL 没有源可言，不能当作同源依据。
  if (!url.hostname) return null;
  return {
    protocol: url.protocol.toLowerCase(),
    // 主机名大小写不敏感；根域名末尾的点（`example.com.`）与无尾点等价；国际化域名由 URL 规范成 punycode。
    host: url.hostname.toLowerCase().replace(/\.+$/, ''),
    // 默认端口（https 443 / http 80）已由 URL 解析成空串，无需再按协议单独换算。
    port: url.port,
  };
}

/**
 * 同源判断只比较协议、主机、端口（PRD FR-6.14）。`user:pass@` 不属于源，
 * 路径、查询、片段和显式默认端口都不影响结果；任一侧无法解析即不同源。
 */
export function sameOrigin(registered: string, candidate: string): boolean {
  const left = parseOrigin(registered);
  const right = parseOrigin(candidate);
  return left !== null && right !== null &&
    left.protocol === right.protocol && left.host === right.host && left.port === right.port;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

export const ProjectSystem = z.object({
  id: z.string().min(1),
  kind: SystemKind,
  name: z.string().min(1).max(60),
  url: z.string().url().refine(isHttpsUrl, 'System URLs must use https'),
  environment: z.string().max(40),
  accountLabel: z.string().max(80),
  howTo: z.string().max(1000),
  readOnlyConfirmed: z.boolean(),
}).strict().refine((system) => system.kind === 'pipeline' || system.readOnlyConfirmed, {
  // 监控 / 日志只允许只读账号（PRD C9）：写操作能力不能靠“登录成功”推断。
  path: ['readOnlyConfirmed'], message: 'Monitor and log systems must use a confirmed read-only account',
});
export type ProjectSystem = z.infer<typeof ProjectSystem>;

/** 平台留存的一次页面观察。模型只能引用 id，不能自造观察。 */
export const Observation = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  systemId: z.string().min(1),
  url: z.string().url(),
  capturedAt: z.string().datetime(),
  screenshotArtifactId: z.string().nullable(),
  textDigest: ContentHash,
  textBytes: z.number().int(),
}).strict();
export type Observation = z.infer<typeof Observation>;

export const AnalysisEvidenceRef = z.discriminatedUnion('type', [
  z.object({ type: z.literal('observation'), observationId: z.string().min(1) }).strict(),
  z.object({
    type: z.literal('code'),
    path: RepositoryPath,
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    sha: GitCommitSha,
  }).strict().refine((ref) => ref.endLine >= ref.startLine, {
    path: ['endLine'], message: 'endLine must not precede startLine',
  }),
  // MR 或提交引用：只能是 `starmate_changes_recent` 返回过的。
  z.object({ type: z.literal('change'), ref: z.string().max(100) }).strict(),
]);
export type AnalysisEvidenceRef = z.infer<typeof AnalysisEvidenceRef>;

export const AnalysisClaim = z.object({
  text: z.string().min(1).max(500),
  status: z.enum(['confirmed', 'unconfirmed']),
  evidence: z.array(AnalysisEvidenceRef).max(5),
}).strict().refine((claim) => claim.status === 'unconfirmed' || claim.evidence.length > 0, {
  path: ['evidence'], message: 'A confirmed claim requires at least one platform-stored reference',
});
export type AnalysisClaim = z.infer<typeof AnalysisClaim>;

export const AnalysisReport = z.object({
  conclusion: z.string().min(1).max(1500),
  confidence: z.enum(['high', 'medium', 'low']),
  claims: z.array(AnalysisClaim).min(1).max(12),
  notRuledOut: z.array(z.string().max(300)).max(8),
  recommendation: z.string().max(1000),
  // 平台填写，模型给出的值被覆盖；默认值让旧调用方无需自带。
  unreadSystems: z.array(z.string()).default([]),
}).strict();
export type AnalysisReport = z.infer<typeof AnalysisReport>;

/**
 * 平台按规则给出的可信度上限（PRD FR-6.14）：有必需系统未读时最高 medium；
 * 全部 claim 都未确认时最高 low；两者同时成立取更低者。
 */
export function confidenceCeiling(input: {
  requiredSystems: string[]; readSystems: string[]; claims: AnalysisClaim[];
}): 'high' | 'medium' | 'low' {
  const read = new Set(input.readSystems);
  const hasUnreadSystem = input.requiredSystems.some((systemId) => !read.has(systemId));
  // 没有任何已确认的 claim 时同样按最低处理（空数组在这里视为“没有确认依据”）。
  const allUnconfirmed = input.claims.every((claim) => claim.status === 'unconfirmed');
  if (allUnconfirmed) return 'low';
  return hasUnreadSystem ? 'medium' : 'high';
}

const ANALYSIS_ISSUE_CODES = ['confirmed_without_evidence', 'unknown_observation', 'unknown_change', 'code_ref_invalid'] as const;

/**
 * 分析报告的引用校验（技术方案 7.3）。只返回稳定的问题代码，空数组表示通过；
 * 调用方按固定顺序展示，不依赖遍历顺序。
 */
export function analysisReportIssues(
  report: AnalysisReport,
  ctx: { observations: Set<string>; changes: Set<string> },
): string[] {
  const found = new Set<string>();
  for (const claim of report.claims) {
    if (claim.status === 'confirmed' && claim.evidence.length === 0) found.add('confirmed_without_evidence');
    for (const ref of claim.evidence) {
      if (ref.type === 'observation') {
        if (!ctx.observations.has(ref.observationId)) found.add('unknown_observation');
      } else if (ref.type === 'change') {
        if (!ctx.changes.has(ref.ref)) found.add('unknown_change');
      } else if (!RepositoryPath.safeParse(ref.path).success || !GitCommitSha.safeParse(ref.sha).success ||
        ref.startLine < 1 || ref.endLine < ref.startLine) {
        // 代码引用必须能在固定提交上定位：路径、行号区间、提交 SHA 同时合法。
        found.add('code_ref_invalid');
      }
    }
  }
  return [...ANALYSIS_ISSUE_CODES].filter((code) => found.has(code));
}

const confidenceText = { high: '高', medium: '中', low: '低' } as const;
function evidenceText(ref: AnalysisEvidenceRef): string {
  if (ref.type === 'observation') return '观察记录 ' + ref.observationId;
  if (ref.type === 'change') return '变更 ' + ref.ref;
  return `${ref.path}:${ref.startLine}${ref.endLine !== ref.startLine ? '-' + ref.endLine : ''}@${ref.sha.slice(0, 8)}`;
}

/** 排查报告里引用过的变更（MR 或提交），去重后按出现顺序返回。 */
export function incidentChanges(report: Pick<AnalysisReport, 'claims'>): string[] {
  const refs = report.claims.flatMap((claim) => claim.evidence.flatMap((ref) => ref.type === 'change' ? [ref.ref] : []));
  return [...new Set(refs)];
}

export interface IncidentMeta {
  title: string; publicNumber: string; systemId?: string | undefined; alertId?: string | undefined;
  employeeName?: string | undefined; finishedAt?: string | undefined;
}

/**
 * 线上问题的复盘草稿（Markdown）。只整理排查报告里已有的内容：已确认与待核实分开，
 * 不补写报告没有的结论；后续行动留给负责人勾选。
 */
export function incidentPostmortem(report: AnalysisReport, meta: IncidentMeta): string {
  const confirmed = report.claims.filter((claim) => claim.status === 'confirmed');
  const pending = report.claims.filter((claim) => claim.status === 'unconfirmed');
  const changes = incidentChanges(report);
  const line = (claim: AnalysisClaim) => '- ' + claim.text + (claim.evidence.length ? '（证据：' + claim.evidence.map(evidenceText).join('；') + '）' : '');
  const alert = meta.alertId ? `告警 ${meta.alertId}${meta.systemId ? `（系统 ${meta.systemId}）` : ''}` : meta.systemId ? `系统 ${meta.systemId}` : null;
  const sections = [
    `# 复盘草稿：${meta.title}`,
    `> 根据排查任务 ${meta.publicNumber} 的报告生成，发布前请负责人核对。`,
    ['## 概要', ...(alert ? [`- 来源：${alert}`] : []), `- 排查：${meta.employeeName ?? '数字员工'}，可信度${confidenceText[report.confidence]}`,
      ...(meta.finishedAt ? [`- 报告时间：${meta.finishedAt}`] : [])].join('\n'),
    '## 结论\n' + report.conclusion,
    confirmed.length ? '## 已确认的事实\n' + confirmed.map(line).join('\n') : '## 已确认的事实\n- 暂无已确认的事实',
    ...(pending.length ? ['## 待核实\n' + pending.map(line).join('\n')] : []),
    ...(changes.length ? ['## 相关变更\n' + changes.map((ref) => '- ' + ref).join('\n')] : []),
    ...(report.notRuledOut.length ? ['## 尚未排除\n' + report.notRuledOut.map((item) => '- ' + item).join('\n')] : []),
    ...(report.unreadSystems.length ? ['## 未读取的系统\n' + report.unreadSystems.map((item) => '- ' + item).join('\n')] : []),
    '## 建议与后续行动\n' + (report.recommendation ? report.recommendation + '\n' : '') +
      '- [ ] 负责人确认根因\n- [ ] 安排修复并补回归测试\n- [ ] 评估是否需要调整监控或告警',
  ];
  return sections.join('\n\n') + '\n';
}
