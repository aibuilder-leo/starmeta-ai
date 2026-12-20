import { z } from 'zod';
import { ErrorCodes, RdError } from './errors';
import { TaskKind } from './schemas';
import { RunnerPreference, SessionBudget } from './session';
import { WorkKind } from './workitem';

export const TriggerKind = z.enum(['schedule', 'gitlab_event', 'api', 'alert']);
export type TriggerKind = z.infer<typeof TriggerKind>;
/** 带令牌入站地址的规则：API 与告警。告警只是单独成类，入站方式相同。 */
export function isInboundTriggerKind(kind: TriggerKind): kind is 'api' | 'alert' {
  return kind === 'api' || kind === 'alert';
}
export const TriggerStates = ['draft', 'trial', 'enabled', 'paused', 'auto_paused', 'disabled'] as const;
export type TriggerState = (typeof TriggerStates)[number];
export const TriggerEvents = ['start_trial', 'enable', 'pause', 'resume', 'auto_pause', 'disable'] as const;
export type TriggerEvent = (typeof TriggerEvents)[number];
export function transitionTrigger(from: TriggerState, event: TriggerEvent): TriggerState {
  if (event === 'disable' && from !== 'disabled') return 'disabled';
  const edges: Record<string, TriggerState> = {
    'draft:start_trial': 'trial', 'draft:enable': 'enabled', 'trial:enable': 'enabled',
    'enabled:pause': 'paused', 'paused:resume': 'enabled', 'auto_paused:resume': 'enabled',
    'enabled:auto_pause': 'auto_paused', 'trial:auto_pause': 'auto_paused',
  };
  const next = edges[`${from}:${event}`];
  if (!next) throw new RdError(ErrorCodes.illegal_transition, 'Invalid trigger transition');
  return next;
}

export interface ParsedCron { minute: Set<number>; hour: Set<number>; day: Set<number>; month: Set<number>; weekday: Set<number> }
export type CronTimeZone = 'Asia/Shanghai' | 'UTC';
function cronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  for (const part of field.split(',')) {
    if (part === '*') { for (let n = min; n <= max; n++) result.add(n); continue; }
    const step = /^\*\/(\d+)$/.exec(part);
    if (step) {
      const size = Number(step[1]);
      if (size < 1 || size > max - min + 1) throw new Error('Invalid cron step');
      for (let n = min; n <= max; n += size) result.add(n);
      continue;
    }
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) throw new Error('Invalid cron field');
    const start = Number(range[1]); const end = range[2] === undefined ? start : Number(range[2]);
    if (start < min || end > max || end < start) throw new Error('Cron value out of range');
    for (let n = start; n <= end; n++) result.add(n);
  }
  return result;
}
export function parseCron(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('Cron requires five fields');
  return {
    minute: cronField(fields[0]!, 0, 59), hour: cronField(fields[1]!, 0, 23),
    day: cronField(fields[2]!, 1, 31), month: cronField(fields[3]!, 1, 12), weekday: cronField(fields[4]!, 0, 6),
  };
}
export const CronExpression = z.string().refine((value) => {
  try { parseCron(value); return true; } catch { return false; }
}, 'Invalid cron expression');
function cronMatchesWithFormatter(parsed: ParsedCron, date: Date, formatter: Intl.DateTimeFormat): boolean {
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return parsed.minute.has(Number(parts.minute)) && parsed.hour.has(Number(parts.hour)) &&
    parsed.day.has(Number(parts.day)) && parsed.month.has(Number(parts.month)) && parsed.weekday.has(weekdays[parts.weekday ?? ''] ?? -1);
}
function cronFormatter(timeZone: CronTimeZone): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', minute: '2-digit', hour: '2-digit', day: '2-digit', month: '2-digit', weekday: 'short' });
}
export function cronMatches(parsed: ParsedCron, date: Date, timeZone: CronTimeZone): boolean {
  return cronMatchesWithFormatter(parsed, date, cronFormatter(timeZone));
}
export function nextCronSlot(expr: string, after: Date, timeZone: CronTimeZone): Date | null {
  const parsed = parseCron(expr);
  const formatter = cronFormatter(timeZone);
  const first = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 366 * 24 * 60; i++) {
    const date = new Date(first + i * 60_000);
    if (cronMatchesWithFormatter(parsed, date, formatter)) return date;
  }
  return null;
}
export const ScheduleSpec = z.object({ kind: z.literal('schedule'), cron: CronExpression, timeZone: z.enum(['Asia/Shanghai', 'UTC']).default('Asia/Shanghai') }).strict();
export const GitlabEventSpec = z.object({
  kind: z.literal('gitlab_event'), event: z.enum(['issue_labeled', 'issue_assigned', 'mr_comment', 'mr_opened', 'pipeline_failed']),
  provider: z.enum(['gitlab', 'github']).optional(),
  label: z.string().min(1).optional(), commentPrefix: z.string().optional(),
}).strict().refine((v) => v.event !== 'issue_labeled' || Boolean(v.label), { path: ['label'], message: 'Label required' });
export const ApiSpec = z.object({ kind: z.literal('api') }).strict();
/** 告警入站：语义同 `api`（带令牌的入站地址），单独成类以便界面区分。 */
export const AlertSpec = z.object({ kind: z.literal('alert') }).strict();
export const TriggerSpec = z.discriminatedUnion('kind', [ScheduleSpec, GitlabEventSpec, ApiSpec, AlertSpec]);
export type TriggerSpec = z.infer<typeof TriggerSpec>;
export const TriggerDefinition = z.object({
  name: z.string().min(1).max(60), spec: TriggerSpec, taskKind: TaskKind, workKind: WorkKind.optional(),
  employeeId: z.string().min(1), projectId: z.string().min(1), goalTemplate: z.string().min(1).max(2000),
  runnerPref: RunnerPreference.default('auto'), mode: z.enum(['act', 'propose']).default('act'), duty: z.boolean().default(true),
  budget: SessionBudget, dailyLimit: z.number().int().min(1).max(50).default(10),
  maxConcurrency: z.number().int().min(1).max(10).default(2),
  consecutiveFailureLimit: z.number().int().min(1).max(10).default(3),
}).strict();
export type TriggerDefinition = z.infer<typeof TriggerDefinition>;
export const CreateTriggerBody = TriggerDefinition.extend({ requestId: z.string().min(1) });
export type CreateTriggerBody = z.infer<typeof CreateTriggerBody>;
export const UpdateTriggerBody = z.object({
  expectedVersion: z.number().int().positive(),
  name: TriggerDefinition.shape.name.optional(),
  spec: TriggerDefinition.shape.spec.optional(),
  workKind: TriggerDefinition.shape.workKind,
  goalTemplate: TriggerDefinition.shape.goalTemplate.optional(),
  runnerPref: TriggerDefinition.shape.runnerPref.removeDefault().optional(),
  mode: TriggerDefinition.shape.mode.removeDefault().optional(),
  duty: TriggerDefinition.shape.duty.removeDefault().optional(),
  budget: TriggerDefinition.shape.budget.optional(),
  dailyLimit: TriggerDefinition.shape.dailyLimit.removeDefault().optional(),
  maxConcurrency: TriggerDefinition.shape.maxConcurrency.removeDefault().optional(),
  consecutiveFailureLimit: TriggerDefinition.shape.consecutiveFailureLimit.removeDefault().optional(),
}).strict();
export type UpdateTriggerBody = z.infer<typeof UpdateTriggerBody>;
const TriggerSample = z.object({ text: z.string().max(8000).default(''), refs: z.record(z.string(), z.string().max(500)).default({}) }).strict();
/** 重新签发 API / 告警规则的入站令牌：旧令牌立即失效，新令牌只返回这一次。 */
export const RotateTriggerTokenBody = z.object({ expectedVersion: z.number().int().positive() }).strict();
export type RotateTriggerTokenBody = z.infer<typeof RotateTriggerTokenBody>;
export const TriggerStateBody = z.object({
  expectedVersion: z.number().int().positive(), event: z.enum(TriggerEvents),
  acknowledgeCodingAutonomy: z.literal(true).optional(), sample: TriggerSample.optional(),
}).strict();
export type TriggerStateBody = z.infer<typeof TriggerStateBody>;
export const FireTriggerBody = TriggerSample.extend({
  externalId: z.string().min(1).max(200), targetRef: z.string().max(300).optional(),
  /** 告警来源的已登记系统 id；未在项目登记的系统会被忽略。 */
  systemId: z.string().min(1).max(100).optional(),
}).strict();
export type FireTriggerBody = z.infer<typeof FireTriggerBody>;
/**
 * 告警只触发只读排查：工作项类型必须是分析，修复另行由人确认后安排。
 * 返回问题说明，满足要求时返回 null。
 */
export function alertRuleProblem(def: { spec: { kind: TriggerKind }; taskKind: TaskKind; workKind?: WorkKind | undefined; mode?: 'act' | 'propose' | undefined }): string | null {
  if (def.spec.kind !== 'alert') return null;
  if (def.taskKind !== 'review' || def.workKind !== 'analysis') return '告警规则只能发起只读排查（分析）';
  // 只提议会跳过排查，同意后还会按提案目标开工，所以告警必须直接排查。
  return def.mode === 'propose' ? '告警规则必须直接排查，不能只提议' : null;
}
/** 告警排查需要的能力：项目登记了监控或日志时要能读取这些系统，否则能读代码并提交报告即可。 */
export function alertAnalysisCapabilities(withSystems: boolean): readonly ('read_code' | 'submit_report' | 'observe_systems')[] {
  return withSystems ? ['read_code', 'submit_report', 'observe_systems'] : ['read_code', 'submit_report'];
}
/** 员工技能对应的能力（只用于表单筛选；服务端仍按岗位和环境复核）。 */
export function canAnalyseAlerts(skills: readonly string[], withSystems: boolean): boolean {
  const granted = new Set(['read_code', ...(skills.includes('review') || skills.includes('observe') ? ['submit_report'] : []),
    ...(skills.includes('observe') ? ['observe_systems'] : [])]);
  return alertAnalysisCapabilities(withSystems).every((capability) => granted.has(capability));
}
/** 首次启用需要人确认：直接执行写代码，或任何发布（v2 的 coding 规则由此保持）。 */
export function requiresFirstEnableApproval(def: TriggerDefinition): boolean {
  const workKind = def.workKind ?? (def.taskKind === 'coding' ? 'code' : 'review');
  return (def.mode === 'act' && workKind === 'code') || workKind === 'release';
}
export function scheduleSlotKey(triggerId: string, slot: Date): string {
  return `schedule:${triggerId}:${new Date(Math.floor(slot.getTime() / 60_000) * 60_000).toISOString()}`;
}
export function renderGoalTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (match, name: string) =>
    Object.hasOwn(vars, name) ? (vars[name] ?? '').replace(/\{\{|\}\}/g, '') : match).slice(0, 4000);
}

/**
 * 提议（FR-6.26）：由平台按固定结构生成，作为提案工作项的成果。
 * `reasonFingerprint` 是平台按“同一事由”计算的指纹（依赖公告 / 告警规则 / 事件来源），
 * 未处理期间同一指纹不重复提案（FR-6.28）。提案本身不改代码、不发布。
 */
export const ProposalReport = z.object({
  title: z.string().min(1).max(120),
  reason: z.string().min(1).max(2000),
  impact: z.string().min(1).max(2000),
  action: z.string().min(1).max(2000),
  risk: z.string().max(2000),
  /** 必须写明“没有改代码”；平台校验，不能只写空串。 */
  done: z.string().min(1).max(500),
  reasonFingerprint: z.string().min(1).max(200),
}).strict();
export type ProposalReport = z.infer<typeof ProposalReport>;

/** 提案决定：同意开工（生成独立开发工作项）或不做（关闭提案）。 */
export const ProposalDecisionBody = z.object({
  expectedVersion: z.number().int().positive(),
  decision: z.enum(['accept', 'reject']),
  note: z.string().max(1000).optional(),
}).strict();
export type ProposalDecisionBody = z.infer<typeof ProposalDecisionBody>;

/** 每名员工同时进行的工作项上限（PRD 参数表）：值守触发前检查用。 */
export const EMPLOYEE_ACTIVE_LIMIT = 2;
/** 错过超过该时长（毫秒）的定时不补跑，只记一次跳过（FR-7.8）。 */
export const MISSED_SCHEDULE_GRACE_MS = 5 * 60_000;
