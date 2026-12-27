import { z } from 'zod';

export function hasTestIntent(goal: string): boolean {
  return /补测试|单测|单元测试|测试用例|覆盖率|集成测试|端到端|\b(?:e2e|tests?|spec)\b/iu.test(goal);
}
import { GitCommitSha } from './evidence';
import type { EmployeeSkill } from './employee';
import type { TaskKind } from './schemas';
import type { SessionSource } from './session';

/** 工作项类型（v3）。权限模式仍由 TaskKind 决定，只有 code 可写仓库。 */
export const WorkKind = z.enum(['code', 'review', 'analysis', 'release', 'proposal']);
export type WorkKind = z.infer<typeof WorkKind>;

export function taskKindOf(kind: WorkKind): TaskKind {
  return kind === 'code' ? 'coding' : 'review';
}

/** 各类型需要的员工能力。proposal 取其目标类型的能力。 */
export const REQUIRED_SKILL: Record<Exclude<WorkKind, 'proposal'>, EmployeeSkill> = {
  code: 'code',
  review: 'review',
  analysis: 'observe',
  release: 'release',
};

/**
 * 提议类工作项以“提议开工后变成什么”取能力；未指定目标类型时按开发处理，
 * 这样只具备评审能力的员工不会被分到提议上。
 */
export function requiredSkillOf(kind: WorkKind, proposalTarget: Exclude<WorkKind, 'proposal'> = 'code'): EmployeeSkill {
  return kind === 'proposal' ? REQUIRED_SKILL[proposalTarget] : REQUIRED_SKILL[kind];
}

const REVIEW_WORDS = ['评审', '审查', '代码审查', 'review', '只读', 'audit', '审计'] as const;
const REVIEW_QUESTION = /看一下.{0,100}有没有问题/;
const ANALYSIS_WORDS = [
  '告警', '延迟', '报错', '排查', '为什么', '监控', '日志', '分析', '异常', '故障', '定位',
  '变高', '变慢', '超时', '抖动', '吞吐', '崩溃',
] as const;
const ANALYSIS_WORDS_EN = /\b(?:error|errors|alert|alerts|latency|investigate|analysis|analyze|monitor|logs?|why|p99|p95|cpu|memory|timeout|crash)\b/;
/** 发布词要求指向某个环境，避免把“release pipeline 重构”这类开发任务判成发布。 */
const RELEASE_WORDS = ['发布到', '发布至', '上线到', '上线至', '部署到', '部署至', '发到', '发版', '灰度发布'] as const;
const RELEASE_WORDS_EN = /\b(?:release|deploy|rollout)\b/;
const WRITE_WORDS = ['修复', '修改', '实现', '新增', '添加', '重构', '开发', '编写', '补充', '删除', '优化', '调整', '修正', '改成', '改为'] as const;
const WRITE_WORDS_EN = /\b(?:fix|implement|add|refactor|update|change|create|write|migrate|build)\b/;

const includesAny = (text: string, words: readonly string[]): boolean => words.some((word) => text.includes(word));

/** Only the user's clear limits narrow the operation. A suggestion is not permission to dispatch. */
export function requestsReadOnly(value: string) {
  const text = value.replace(/\s+/gu,'');
  return /(?:不要|不用|无需|禁止|不允许|不能|不准|别|不)(?:做任何|直接|去|实际|再)?(?:改动|修改|改写|更改|动|写|改)(?:任何|项目|仓库|现有|我的|源)*代码(?!格式|风格|路径|注释)|只(?:给|出|提供|需要)(?:分析|排查|修复|优化|改进)?(?:建议|结论|分析报告|报告)|(?:^|[，,。！!])(?:请|先)?只(?:做)?(?:读分析|读排查|分析|调研|排查|检查)(?!.*(?:然后|之后|再)(?:实现|开发|修复|修改))/u.test(text);
}

/** A filename such as src/main.ts is not a request for a particular branch. */
export function requestedMainBranch(value: string) {
  return /(?:^|origin\/|[^\w./-])(main|master)(?![\w./-])/iu.exec(value)?.[1]?.toLowerCase();
}

export function requestsLatestBranch(value: string) {
  const text = value.replace(/(?:^|origin\/|[^\w./-])(?:main|master)(?![\w./-])/giu, s => s+'主分支').replace(/\s+/gu, '');
  return /(?:最新|远端|上游|github|origin\/).{0,28}(?:主分支|主干|默认分支)|(?:主分支|主干|默认分支).{0,18}最新/iu.test(text);
}

export function analysisThenBuild(value: string) {
  return /先(?:分析|排查|定位|梳理|调研).{0,120}?(?:再|然后|之后)(?:帮我|进行|动手)?(?:修复|改动|修改|实现|开发|重构|补(?:上|充)?(?:回归)?测试)/u.test(value.replace(/\s+/gu,''));
}

export function suggestsCodeAnalysis(value: string) {
  const text = value.replace(/\s+/gu,'');
  return requestsReadOnly(text) || (requestsLatestBranch(text) && /(?:看|分析|核对|查|评估|检查|读|基于|根据)/u.test(text)
    && !/(?:修复|开发|实现|提交|推送|合并|修改代码)/u.test(text.replace(/(?:最新|当前)?提交(?:号|版本)?/g,''))) ||
    /(?:看|检查|评估|分析|审视).{0,20}(?:项目|代码库|仓库).{0,60}(?:需要提升|需要改进|不够好|不好用|不顺|不够聪明|有什么问题)/u.test(text);
}

/**
 * 默认推断（PRD FR-5.4）：评审、分析要求不含修改类词语，发布不要求；
 * 调用方可以用显式 `workKind` 覆盖推断结果。
 */
export function inferWorkKind(goal: string): WorkKind {
  const text = goal.toLowerCase();
  if (requestsReadOnly(text)) return 'analysis';
  const modifying = includesAny(text, WRITE_WORDS) || WRITE_WORDS_EN.test(text);
  if (!modifying && (includesAny(text, REVIEW_WORDS) || REVIEW_QUESTION.test(text))) return 'review';
  if (!modifying && (includesAny(text, ANALYSIS_WORDS) || ANALYSIS_WORDS_EN.test(text))) return 'analysis';
  if (includesAny(text, RELEASE_WORDS) || RELEASE_WORDS_EN.test(text)) return 'release';
  return 'code';
}

export const SourceCategory = z.enum(['human', 'event', 'duty', 'proposal']);
export type SourceCategory = z.infer<typeof SourceCategory>;

/**
 * 工作项来源分类（界面“来源”筛选）。定时值守算职责；事件入口只有在触发规则
 * 被标为值守职责时才算职责，否则算事件；被提议采纳后开工的会话单独成类。
 */
export function sourceCategory(source: SessionSource, trigger?: { duty: boolean }): SourceCategory {
  switch (source.kind) {
    case 'proposal':
      return 'proposal';
    case 'schedule':
      return 'duty';
    case 'gitlab_event':
    case 'api':
      return trigger?.duty ? 'duty' : 'event';
    default:
      return 'human';
  }
}

export const WorkTarget = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }).strict(),
  z.object({ type: z.literal('merge_request'), iid: z.number().int().positive(), headSha: GitCommitSha }).strict(),
  z.object({ type: z.literal('deploy'), targetId: z.string().min(1), sha: GitCommitSha }).strict(),
  z.object({ type: z.literal('alert'), systemId: z.string().min(1).optional(), externalId: z.string().max(200) }).strict(),
]);
export type WorkTarget = z.infer<typeof WorkTarget>;

/**
 * 研发日常场景（场景工作台）。只按平台字段判断，不读目标文字：告警目标算线上问题；
 * WPS 群消息进来的算群里的请求；定时、事件、提议算值守与提议；其余都是日常需求。
 * 会议纪要来自纪要接口，不在工作项上标记。
 */
export const WorkScenario = z.enum(['incident', 'chat', 'request', 'routine']);
export type WorkScenario = z.infer<typeof WorkScenario>;

export function workScenario(work: { sourceKind: SessionSource['kind']; target?: WorkTarget | null }): WorkScenario {
  if (work.target?.type === 'alert') return 'incident';
  switch (work.sourceKind) {
    case 'im_wps': return 'chat';
    case 'schedule':
    case 'gitlab_event':
    case 'api':
    case 'proposal': return 'routine';
    default: return 'request';
  }
}
