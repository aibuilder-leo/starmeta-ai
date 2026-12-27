import { z } from 'zod';
import { SignalLink } from './exploration';
import { GoalState } from './goal';
import { TaskStates } from './states';

const text = (max: number) => z.string().trim().min(1).max(max);
const id = text(128);
const at = z.iso.datetime({ offset: true });
const project = z.strictObject({ id, name: text(240) });
export const DiscoverySignal = z.strictObject({
  id: z.string().regex(/^S[1-9]\d*$/), projectId: id.nullable(),
  kind: z.enum(['task','review','galaxy','delivery','metric','retrospective','commit','code','docs','release','research','competitor','market','community','technology']),
  title: text(140), detail: text(500), ref: text(180), at: at.optional(),
  // Parse before the shared link policy inspects credentials, ports, queries and fragments.
  url: z.url().startsWith('https://').pipe(SignalLink.shape.url).optional(),
}).refine(s => s.projectId === null || s.url === undefined, {
  path: ['url'], message: '项目内的证据不得携带外部链接',
});
export type DiscoverySignal = z.infer<typeof DiscoverySignal>;

export const DiscoveryStep = z.strictObject({
  id, title: text(100), state: z.enum(['pending','running','done','failed']),
});
export type DiscoveryStep = z.infer<typeof DiscoveryStep>;

const verdict = z.enum(['adopt','watch','reject']);
const refs = z.array(DiscoverySignal.shape.id).min(2).max(8);
export const DiscoveryIdea = z.strictObject({
  id: z.uuid(), kind: z.enum(['problem','opportunity']), priority: z.enum(['high','medium','low']),
  horizon: z.enum(['now','next','later']), title: text(90), observation: text(500), impact: text(420),
  proposal: text(560), counterpoint: text(440), experiment: text(500), measure: text(320),
  evidence: refs, decision: z.strictObject({ verdict, reason: text(400).optional(), at }).nullable(),
});
export type DiscoveryIdea = z.infer<typeof DiscoveryIdea>;
export const DiscoveryReport = z.strictObject({
  id: z.uuid(), createdAt: at, trigger: z.enum(['manual','schedule','change']), summary: text(680),
  projects: z.array(project.extend({ base: text(64).optional() })), team: z.array(DiscoveryStep),
  signals: z.array(DiscoverySignal), ideas: z.array(DiscoveryIdea).max(6), gaps: z.array(text(200)),
}).superRefine((r,ctx) => {
  const all = new Map(r.signals.map(s => [s.id,s]));
  const unique = (ids: string[]) => new Set(ids).size === ids.length;
  const bad = (message: string) => ctx.addIssue({ code:'custom', message });
  if (all.size !== r.signals.length || !unique(r.projects.map(p=>p.id)) || !unique(r.ideas.map(i=>i.id))) bad('重复的标识符');
  for (const s of r.signals) if (s.projectId !== null && !r.projects.some(p=>p.id===s.projectId)) bad('来源超出范围');
  for (const i of r.ideas) {
    if (!unique(i.evidence) || i.evidence.some(k=>!all.has(k))) bad('重复或未知的证据');
    const cited = i.evidence.map(k=>all.get(k)).filter((s): s is DiscoverySignal=>!!s);
    if (!cited.some(s=>s.projectId!==null)) bad('建议需要内部依据');
    if (i.kind==='opportunity' && new Set(cited.map(s=>s.projectId)).size<2 && new Set(cited.map(s=>s.kind)).size<2)
      bad('迭代机会需要不同来源的依据');
  }
});
export type DiscoveryReport = z.infer<typeof DiscoveryReport>;
const version = z.number().int().nonnegative();
const cadence = z.enum(['once','daily','weekly']);
const focus = z.string().trim().max(400);
export const DiscoveryCommand = z.discriminatedUnion('action', [
  z.strictObject({action:z.literal('start'), expectedVersion:version, cadence, focus:focus.default('')}),
  z.strictObject({action:z.enum(['pause','resume','check']), expectedVersion:version}),
  z.strictObject({action:z.literal('decide'),expectedVersion:version,reportId:z.uuid(),ideaId:z.uuid(),verdict,reason:text(400).optional()}),
]);
export type DiscoveryCommand = z.infer<typeof DiscoveryCommand>;
export const DiscoverySource = z.strictObject({reportId:z.uuid(),ideaId:z.uuid()});
export type DiscoverySource = z.infer<typeof DiscoverySource>;
const linked = DiscoverySource.extend({projectId:id});
export const DiscoveryLink = z.discriminatedUnion('kind',[
  linked.extend({kind:z.literal('card'),chatId:z.uuid(),state:z.enum(['proposed','paused'])}),
  linked.extend({kind:z.literal('task'),taskId:text(200),state:z.enum(TaskStates)}),
  linked.extend({kind:z.literal('goal'),goalId:z.uuid(),state:GoalState}),
]);
export type DiscoveryLink = z.infer<typeof DiscoveryLink>;
export const DiscoveryView = z.strictObject({
  version, phase:z.enum(['idle','queued','collecting','researching','completed','unchanged','failed','paused']),
  projects:z.array(project), focus, cadence, team:z.array(DiscoveryStep), nextCheckAt:at.nullable(), lastCheckedAt:at.nullable(),
  issue:text(300).nullable(), reports:z.array(DiscoveryReport).max(5),
  // Old stored snapshots omit this projection. Null means all visible reports are historical.
  actionableReportId:z.uuid().nullable().optional(),
  // A private projection, never persisted in the report or sent to the exploration model.
  links:z.array(DiscoveryLink).optional(),
}).refine(v=>!v.actionableReportId || (v.reports[0]?.id===v.actionableReportId &&
  !['paused','queued','collecting','researching'].includes(v.phase)), '仅允许处理当前可见的最新报告');
export type DiscoveryView = z.infer<typeof DiscoveryView>;
