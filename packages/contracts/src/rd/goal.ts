import { z } from 'zod';
import { GitCommitSha } from './evidence';
import { analysisThenBuild, requestsReadOnly } from './task-intent';

const text = (limit: number) => z.string().trim().min(1).max(limit);
const key = text(200);
const instant = z.iso.datetime({ offset: true });
const version = z.int().positive();
const issue = z.string().regex(/^[1-9]\d{0,18}$/);

export const GoalOrigin = z.strictObject({
  kind: z.enum(['discovery', 'exploration']), reportId: z.uuid(), ideaId: z.uuid(),
});
export type GoalOrigin = z.infer<typeof GoalOrigin>;
export const GoalMetric = z.strictObject({
  label: text(80), unit: text(20), baseline: z.number(), target: z.number(), direction: z.enum(['lte','gte']),
}).refine(m => m.direction === 'lte' ? m.target < m.baseline : m.target > m.baseline, '请核对改善方向和基线');
export type GoalMetric = z.infer<typeof GoalMetric>;

export const GoalBrief = z.strictObject({
  projectId: key, employeeId: key, objective: text(1200), criterion: text(200),
  mode: z.enum(['analysis','delivery','galaxy']), dueAt: instant.nullable(),
  report: z.enum(['changes','daily','weekly']), origin: GoalOrigin.optional(), metric: GoalMetric.optional(),
  /** Beijing wall clock. Older goals default to 17:00 and Friday (0 = Sunday). */
  reportTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
  reportWeekday: z.int().min(0).max(6).optional(),
  galaxy: z.strictObject({
    requirement: issue, grantVersion: version, priorities: z.array(z.enum(['P0','P1'])).min(1).max(2)
      .refine(p => new Set(p).size === p.length),
  }).optional(),
}).refine(b => (b.mode === 'galaxy') === !!b.galaxy, '缺陷治理目标必须绑定需求和接单授权')
  .refine(b => (b.report==='weekly' || b.reportWeekday===undefined) && (b.report!=='changes' || !b.reportTime),
    '请按汇报周期设置星期和时间');
export type GoalBrief = z.infer<typeof GoalBrief>;

export function stagedGoal(objective:string) {
  return analysisThenBuild(objective) && !requestsReadOnly(objective);
}

export const GoalStep = z.strictObject({
  kind: z.enum(['analysis','code']), title: text(80), instruction: text(700), check: text(200),
});
export type GoalStep = z.infer<typeof GoalStep>;
// The previous lesson stays in the private goal. Only an explicitly chosen check enters the task.
const GoalRecheck = z.strictObject({
  source:z.uuid(), learnedAt:instant, previous:text(200), delivery:version.optional(), check:text(200).optional(),
});
export const GoalPlan = z.strictObject({
  title: text(80), approach: text(500), steps: z.array(GoalStep).max(4),
  planner: z.enum(['model','rules','simulation']), lessons: z.array(text(400)).max(3),
  recheck: GoalRecheck.optional(),
}).refine(p=> !p.recheck || (!!p.lessons.length && !!p.steps.length),'自检需要有来源的经验和里程碑')
  .refine(p => p.steps.every((s,i) => s.kind === 'analysis' || i === p.steps.length-1),
  '仅允许最后一个里程碑交付一份差异');
export type GoalPlan = z.infer<typeof GoalPlan>;

export const GoalState = z.enum(['draft','active','risk','blocked','ready','achieved','rechecking','paused','expired','stopped','revoked']);
export type GoalState = z.infer<typeof GoalState>;
export const GoalWork = z.strictObject({
  ref: key, title: text(320), kind: z.enum(['analysis','code']), priority: z.enum(['P0','P1']).optional(),
  issue: issue.optional(), round: version.optional(),
  taskId: key.optional(), number: key.optional(), delivery: version.optional(), commit: GitCommitSha.optional(),
  evidenceId: key.optional(), tests: z.int().nonnegative().optional(), accepted: z.boolean().optional(),
  recheckCommands:z.array(key).min(1).optional(),
  state: z.enum(['planned','running','blocked','review','verified','releasing','refreshing','simulated','unknown']),
  reason: text(600), fingerprint: key.optional(),
}).refine(w => (w.issue === undefined) === (w.round === undefined))
  .refine(w=>!w.recheckCommands || (w.kind==='code' && ['verified','review'].includes(w.state) &&
    !!w.delivery && !!w.commit && !!w.evidenceId && w.recheckCommands.length<=(w.tests??0)))
  .refine(w => w.state !== 'releasing' || !!(w.accepted && w.kind==='code' && w.issue && w.round))
  .refine(w => w.state !== 'refreshing' || !!(w.kind==='code' && w.issue && w.round))
  .refine(w => !['verified','releasing','refreshing'].includes(w.state) || !!(w.taskId && w.delivery && w.commit && w.evidenceId &&
    (w.kind === 'analysis' ? w.accepted : w.tests)), '核验结果缺少本版交付证据');
export type GoalWork = z.infer<typeof GoalWork>;
export const GoalEvent = z.strictObject({
  at: instant, kind: z.enum(['plan','progress','risk','report','decision','review','learning']),
  message: text(1200), revision: version,
});
export type GoalEvent = z.infer<typeof GoalEvent>;
export const GoalReview = z.strictObject({
  at: instant, summary: text(900), lesson: text(400), evidence: z.array(key).min(1), learnedAt: instant.nullable(),
});
export type GoalReview = z.infer<typeof GoalReview>;
const measurement = z.strictObject({ value: z.number(), source: text(400), at: instant });
export const DelegatedGoal = z.strictObject({
  id: z.uuid(), version, revision: version, brief: GoalBrief, plan: GoalPlan,
  employee: key, employeeRevision: key, project: key, state: GoalState, simulated: z.boolean(),
  createdAt: instant, confirmedAt: instant.nullable(), checkedAt: instant.nullable(), nextAt: instant.nullable(),
  message: text(1200), unread: z.boolean(), work: z.array(GoalWork), events: z.array(GoalEvent).max(80),
  measurement: measurement.nullable(), review: GoalReview.nullable(),
  grant: z.strictObject({ assignee: key, goalOnly: z.boolean(), expiresAt: instant,
    repairPaths: z.array(text(240)), submitReview: z.boolean() }).optional(),
}).superRefine((g,ctx) => {
  const invalid = (message: string) => ctx.addIssue({ code:'custom', message });
  const last = g.plan.steps.at(-1);
  if (g.work.some((w,i)=>w.recheckCommands && (g.simulated || !g.plan.recheck?.check || i!==g.plan.steps.length-1)))
    invalid('自检证据不属于本次实际交付');
  if (g.brief.mode === 'galaxy' ? last || !g.grant : g.grant || last?.kind !== (g.brief.mode === 'delivery' ? 'code' : 'analysis'))
    invalid('计划与授权类型不一致');
  if (g.state === 'achieved' && !g.review) invalid('达成目标后需要保留复盘');
  const rechecking = g.state === 'rechecking';
  if (rechecking) {
    if (!g.brief.galaxy || !g.work.some(w=>w.state==='releasing'||w.state==='refreshing')) invalid('缺少待核实的交付');
    const ids = new Set(g.review?.evidence);
    if (g.review && (ids.size!==g.work.length || g.work.some(w=>!ids.has(w.evidenceId!)))) invalid('复盘与交付证据不匹配');
  }
  if (g.state === 'ready' || g.state === 'achieved' || rechecking) {
    if (g.simulated || !g.work.length || g.work.some(w => w.state !== 'verified' &&
      !(rechecking && (w.state==='releasing'||w.state==='refreshing'))))
      invalid('缺少真实验证依据');
    if (g.brief.mode === 'galaxy') {
      if (g.work.some(w => w.kind !== 'code' || !w.issue || !w.round)) invalid('缺少本轮缺陷交付');
    } else if (g.work.length !== g.plan.steps.length ||
      g.work.some((w,i) => w.kind !== g.plan.steps[i]?.kind || w.accepted !== true)) {
      invalid('需要逐项验收计划中的当前交付');
    }
    if (g.brief.metric && (!g.measurement || !goalMetricMet(g.brief.metric,g.measurement.value))) invalid('业务指标尚未达标');
  }
  if (g.review && !rechecking && g.state !== 'achieved' && g.state !== 'stopped') invalid('复盘与当前目标状态不一致');
});
export type DelegatedGoal = z.infer<typeof DelegatedGoal>;
export const GoalHistoryQuery = z.strictObject({
  id:z.uuid(), version:z.string().regex(/^[1-9]\d{0,15}$/).transform(Number).pipe(version),
});
export const GoalSnapshot = z.strictObject({at:instant,goal:DelegatedGoal});
export type GoalSnapshot = z.infer<typeof GoalSnapshot>;
export function goalMetricMet(metric: GoalMetric, value: number) {
  return metric.direction === 'lte' ? value <= metric.target : value >= metric.target;
}
export const GoalOptions = z.strictObject({
  projectId: key, name: key, employees: z.array(z.strictObject({ id:key, name:key, analyze:z.boolean(), code:z.boolean() })),
  galaxy: z.strictObject({ requirement:issue, grantVersion:version, employeeId:key, assignee:key,
    expiresAt:instant, goalOnly:z.boolean(), enabled:z.boolean() }).optional(),
});
export type GoalOptions = z.infer<typeof GoalOptions>;
export const GoalCenter = z.strictObject({
  projects: z.array(GoalOptions), goals: z.array(DelegatedGoal), simulated:z.boolean(),
});
export type GoalCenter = z.infer<typeof GoalCenter>;
const update = { id: z.uuid(), expectedVersion: version };
export const GoalCommand = z.discriminatedUnion('action', [
  z.strictObject({ action:z.literal('draft'), requestId:z.uuid(), brief:GoalBrief }),
  z.strictObject({ action:z.enum(['confirm','pause','resume','check','accept','stop','forget','read']), ...update }),
  z.strictObject({ action:z.literal('learn'), ...update, lesson:text(400).optional() }),
  z.strictObject({ action:z.literal('extend'), ...update, dueAt:instant }),
  z.strictObject({ action:z.literal('measure'), ...update, value:z.number(), source:text(400) }),
  z.strictObject({ action:z.literal('revise'), ...update, steps:z.array(GoalStep).min(1).max(4), recheck:text(200).nullable().optional() }),
]);
export type GoalCommand = z.infer<typeof GoalCommand>;
