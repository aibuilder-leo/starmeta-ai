import { z } from 'zod';
import { ChatId } from './chat';
import { MeetingActionRef } from './collaboration';
import type { AnalysisReport } from './observation';
import { requestsReadOnly } from './task-intent';

export const TaskCardStage = z.enum(['design', 'build', 'review']);
export const TaskCardWorkType = z.enum(['feature', 'bugfix', 'refactor', 'test', 'analysis']);

export const TASK_CARD_MAX_CRITERIA = 6;
export const TASK_CARD_CRITERION_LENGTH = 200;
// Leave room in the 4,000 character goal for the full question and all six criteria.
export const TASK_CARD_QUESTION_LIMIT = 2000;
/** 仅对用户原话收紧交付范围。模型输出不能决定是否推送。 */
export function requestsDiffOnly(text: string) {
  return /(?:只|仅)(?:交付|提供|给|保留|输出|需要)?(?:代码)?(?:差异|补丁|diff|patch)|(?:不要|禁止|不允许|别|不用|不)(?:再|往远端|直接|自动)?(?:推送|推到远端|push|提(?:交)?pr|创建(?:合并请求|pr))/iu
    .test(text.replace(/\s+/gu, ''));
}

export const TaskCardAcceptance = z.array(z.string().trim().min(1).max(TASK_CARD_CRITERION_LENGTH)).min(1).max(TASK_CARD_MAX_CRITERIA);

/** 模型输出（服务端严格校验后才使用）。 */
const choices = z.array(z.strictObject({ stage: TaskCardStage, employeeId: z.string().min(1).max(200) })).max(3)
  .refine(rows => new Set(rows.map(row => row.stage)).size === rows.length, '阶段重复');
export const TaskCardModelOutput = z.strictObject({
  title: z.string().trim().min(1).max(80),
  acceptance: TaskCardAcceptance,
  workType: TaskCardWorkType,
  signals: z.array(z.string().trim().min(1).max(20)).max(4),      // 例：["数据库结构", "前后端"]
  needsDesign: z.boolean(),
  reasons: z.array(z.string().trim().min(1).max(120)).min(1).max(3),
  assignments: choices,
});

export const DeliveryBaselineRef = z.strictObject({
  taskId: z.string().min(1).max(200),
  deliveryVersion: z.number().int().positive(),
  evidenceId: z.string().min(1).max(200),
});
export type DeliveryBaselineRef = z.infer<typeof DeliveryBaselineRef>;

export const DeliveryBaseline = DeliveryBaselineRef.extend({
  taskNumber: z.string().min(1),
  commitSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
});
export type DeliveryBaseline = z.infer<typeof DeliveryBaseline>;

/** A delivery can have multiple report records. Bind to one accepted document, not just its version. */
export const ReportReference = z.strictObject({
  taskId:z.string().min(1).max(200),deliveryVersion:z.int().positive(),reportHash:z.string().min(1).max(128),
  action:z.enum(['verify','repair']),
  // The server derives this attachment from the bound report, never from the current instruction.
  attachAdvice:z.literal(true).optional(),
});
export type ReportReference = z.infer<typeof ReportReference>;
export const ReportSource = ReportReference.extend({publicNumber:z.string().min(1),baseSha:z.string().min(1)});

/** Show exactly which report text will be attached. The source is reference material, not a new request. */
export function reportFollowUpText(report:AnalysisReport) {
  const pending=[...(report.notRuledOut??[]),...(report.claims??[]).filter(c=>c.status==='unconfirmed').map(c=>c.text),
    ...(report.unreadSystems??[]).map(system=>'未读取的系统 '+system)];
  const evidence=(report.claims??[]).flatMap(c=>c.evidence.filter(e=>e.type==='code').map(e=>e.path+':'+e.startLine+'–'+e.endLine));
  return ['报告建议',report.recommendation || report.conclusion,...(evidence.length?['报告引用',...new Set(evidence)]:[]),
    ...(pending.length?['待核实（不能视为结论）',...pending]:[])].join('\n');
}

export function reportAdviceExcerpt(report:AnalysisReport) {
  const text=reportFollowUpText(report);
  if (text.length<=TASK_CARD_QUESTION_LIMIT) return text;
  const more='\n其余引用和待核实项见原报告。';
  return text.slice(0,text.lastIndexOf('\n',TASK_CARD_QUESTION_LIMIT-more.length))+more;
}

/** 返回给界面的任务卡。 */
export const TaskCard = z.strictObject({
  reportSource: ReportSource.optional(),
  id: z.string().min(1),                       // 'tcard_' + uuid
  chatId: ChatId,
  projectId: z.string().min(1),
  state: z.enum(['proposed', 'paused', 'started', 'dismissed']),
  version: z.number().int().positive(),         // 乐观锁
  title: z.string(), acceptance: z.array(z.string()),
  /** 项目限制或用户在启动前收紧的交付范围。历史卡片沿用原有项目权限。 */
  diffOnly: z.boolean().optional(),
  /** 由服务端根据独立工作区设置，客户端不能解除。 */
  diffOnlyRequired: z.literal(true).optional(),
  /** Last user message accounted for by this draft. null means no previous turn. */
  coveredThrough: z.uuid().nullable().optional(),
  limitTurnId: z.uuid().optional(),
  lastFollowUp: z.enum(['apply','discuss']).optional(),
  latestBranch: z.literal(true).optional(),
  baseline: DeliveryBaseline.optional(),
  /** 从会议行动项整理出的任务卡，启动后写入任务来源。 */
  meetingAction: MeetingActionRef.optional(),
  workType: TaskCardWorkType, signals: z.array(z.string()),
  needsDesign: z.boolean(), reasons: z.array(z.string()),
  /** 读取未启动草稿时按当前项目和员工修订计算。刷新候选不改写已选分工或版本。 */
  eligibleEmployeeIds: z.record(TaskCardStage, z.array(z.string()).max(20)).optional(),
  assignments: z.array(z.strictObject({
    stage: TaskCardStage,
    employeeId: z.string().nullable(),          // 校验不通过时为 null
    problem: z.string().nullable(),             // 例：'员工不在线'、'员工没有评审能力'
  })),
  paused: z.strictObject({ designFirst: z.literal(true).optional(), preferredEmployeeId: z.string().min(1).max(200).optional(),
    reason: z.enum(['runtime_failed', 'runtime_timeout', 'invalid_output']), at: z.iso.datetime() }).nullable(),
  startedTaskId: z.string().nullable(),
  startedPlan: z.strictObject({
    mode: z.enum(['build', 'design_first', 'analysis']), designTaskId: z.string().nullable(), buildTaskId: z.string().nullable(),
    pending: z.strictObject({ buildEmployeeId: z.string(), reviewEmployeeId: z.string().nullable() }).nullable(),
  }).nullable(),
  designHandoff: z.strictObject({ state: z.enum(['pending','paused','done']), pausedReason: z.string().nullable() }).nullable(),
  /** 从输入框直接整理时的需求原文；从对话入口触发时为 null。界面把它显示为一条用户消息。 */
  requestText: z.string().max(4000).nullable(),
  repositoryAnalysis: z.literal(true).optional(),
  simulated: z.boolean(),                       // 模拟运行时生成的卡为 true，界面不显示差异，仅用于测试与记录
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
}).refine(c => !c.diffOnlyRequired || (c.diffOnly && c.workType !== 'analysis'))
  .refine(c => !c.repositoryAnalysis || (c.workType === 'analysis' && !c.needsDesign && !!c.requestText?.trim() && c.requestText.length <= TASK_CARD_QUESTION_LIMIT))
  .refine(c => !c.baseline || (c.diffOnlyRequired && !c.needsDesign && c.workType !== 'analysis'))
  .refine(c => !c.reportSource || (!c.baseline && !c.needsDesign && !!c.requestText &&
    (c.reportSource.action==='verify' ? c.repositoryAnalysis : c.diffOnlyRequired && c.workType==='bugfix')));

export const TaskCardAdjust = z.strictObject({
  expectedVersion: z.number().int().positive(),
  needsDesign: z.boolean().optional(),
  assignments: choices.optional(),
  acceptance: TaskCardAcceptance.optional(),
  diffOnly: z.boolean().optional(),
  followUp: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('apply'), turnId: z.uuid(), criterion: TaskCardAcceptance.element }),
    z.strictObject({ action: z.literal('discuss'), turnId: z.uuid() }),
  ]).optional(),
}).refine(edit => !edit.followUp || Object.keys(edit).length === 2);
/** 只读问题保留全文，标题单独限长。指定员工只能用于明确提供正文的项目草稿。 */
export const TaskCardGenerate = z.strictObject({
  report: ReportReference.optional(),
  baseline: DeliveryBaselineRef.optional(),
  repositoryAnalysis: z.literal(true).optional(),
  preferredEmployeeId: z.string().trim().min(1).max(200).optional(),
  designFirst: z.literal(true).optional(),
  meetingActionId: z.string().min(1).max(160).optional(),
  requestId: z.string().min(1).max(120),
  text: z.string().trim().min(1).max(4000).optional(),
}).refine(body => !body.repositoryAnalysis || (!body.designFirst && !!body.text && body.text.length <= TASK_CARD_QUESTION_LIMIT))
  .refine(body => !body.preferredEmployeeId || (!!body.text && !body.baseline && !body.meetingActionId && !body.designFirst))
  .refine(body => !body.baseline || (body.text && !body.repositoryAnalysis && !body.designFirst))
  .refine(body => !body.report || (!body.baseline && !body.designFirst && !body.preferredEmployeeId && !body.meetingActionId &&
    !!body.text && body.text.length<=TASK_CARD_QUESTION_LIMIT && !!body.repositoryAnalysis===(body.report.action==='verify')))
  .refine(body => !body.report?.attachAdvice || body.report.action==='repair')
  .refine(body => body.report?.action!=='repair' || !requestsReadOnly(body.text??''),'包含只读要求，请选择先核实证据');
export const TaskCardStart = z.strictObject({ expectedVersion: z.number().int().positive(), requestId: z.string().min(1).max(120) });

export type TaskCardStage = z.infer<typeof TaskCardStage>;
export type TaskCardModelOutput = z.infer<typeof TaskCardModelOutput>;
export type TaskCard = z.infer<typeof TaskCard>;
export type TaskCardGenerate = z.infer<typeof TaskCardGenerate>;
export type TaskCardAdjust = z.infer<typeof TaskCardAdjust>;
export type TaskCardStart = z.infer<typeof TaskCardStart>;
export const TaskCardDismiss = z.strictObject({ expectedVersion: z.number().int().positive() });
