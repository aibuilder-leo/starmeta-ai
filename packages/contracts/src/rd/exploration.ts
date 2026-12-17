import { z } from 'zod';

const line = (size = 400) => z.string().trim().min(1).max(size);
const version = z.int().nonnegative();
const time = z.iso.datetime();
const sha = z.string().regex(/^[0-9a-f]{40,64}$/);
const key = line(128);
export const ExplorationCadence = z.enum(['once', 'daily', 'weekly']);
export const ExplorationSettings = z.strictObject({
  employeeId: key, goal: line(600), cadence: ExplorationCadence,
});
export type ExplorationSettings = z.infer<typeof ExplorationSettings>;
export const ExplorationFeedback = z.strictObject({
  choice: z.enum(['adopt', 'defer', 'decline']), reason: line(600),
});
export const ExplorationCommand = z.discriminatedUnion('action', [
  ExplorationSettings.extend({ action: z.literal('start'), expectedVersion: version }),
  z.strictObject({ action: z.enum(['pause', 'check', 'resume']), expectedVersion: version }),
  ExplorationFeedback.extend({
    action: z.literal('decide'), expectedVersion: version, reportId: z.uuid(), ideaId: z.uuid(),
  }),
]);
export type ExplorationCommand = z.infer<typeof ExplorationCommand>;

export const SignalKind = z.enum(['competitor', 'research', 'market', 'project']);
export type SignalKind = z.infer<typeof SignalKind>;
export const SignalLink = z.strictObject({
  kind: SignalKind, title: line(96),
  url: z.url({ protocol: /^https$/ }).max(420).refine(raw => {
    const url = new URL(raw);
    return !(url.username || url.password || url.port || url.hash || url.search);
  }),
});
export const ExplorationSource = SignalLink.extend({
  id: key, excerpt: line(1200), fetchedAt: time, digest: z.string().regex(/^[0-9a-f]{64}$/),
});
export const ExplorationSignal = ExplorationSource.extend({
  relevance: line(500), fromSnapshot: z.literal(true).optional(),
});
export type ExplorationSignal = z.infer<typeof ExplorationSignal>;
export const ExplorationCase = z.strictObject({ input: line(400), expected: line(480) });
export const ExplorationProof = z.strictObject({
  path: line(300), line: z.int().positive(), text: line(500), blob: sha,
});
export type ExplorationProof = z.infer<typeof ExplorationProof>;
export const ExplorationReview = z.strictObject({
  id: z.uuid(), title: line(100), keep: z.boolean(), reason: line(520),
  context: z.array(ExplorationProof).min(1).max(3),
});
export type ExplorationReview = z.infer<typeof ExplorationReview>;
export const ExplorationIdea = z.strictObject({
  id: z.uuid(), title: line(100), problem: line(700), impact: line(480), uncertainty: line(480),
  recommendation: line(700), measure: line(480),
  commits: z.array(sha).min(1).max(4), signals: z.array(key).min(1).max(6),
  proof: z.array(ExplorationProof).min(1).max(4), cases: z.array(ExplorationCase).min(2).max(5),
  decision: ExplorationFeedback.extend({ at: time }).nullable(),
});
export type ExplorationIdea = z.infer<typeof ExplorationIdea>;
export const ExplorationReport = z.strictObject({
  id: z.uuid(), createdAt: time, triggeredBy: z.enum(['user', 'schedule', 'revision']),
  goal: line(600), employeeId: key, employee: line(100), revision: key, model: line(200),
  base: sha, branch: line(256), digest: sha, summary: line(700),
  history: z.array(z.strictObject({ sha, subject: line(320), date: line(45) })).min(1).max(40),
  work: line(480), signals: z.array(ExplorationSignal).min(3).max(6),
  review: z.array(ExplorationReview).max(3).optional(),
  changes: z.array(z.strictObject({ path: line(300), sha, date: line(45), subject: line(320) })).max(6).optional(),
  inspected: z.array(line(300)).min(1).max(6), ideas: z.array(ExplorationIdea).max(3),
}).superRefine((report, ctx) => {
  const bad = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (!report.history.some(entry => entry.sha === report.base)) bad('缺少基线提交');
  if (new Set(report.signals.map(source => source.id)).size !== report.signals.length) bad('来源编号重复');
  for (const kind of ['competitor', 'research', 'market'])
    if (!report.signals.some(source => source.kind === kind)) bad('缺少 ' + kind + ' 资料');
  if (report.review && (report.review.some(item => item.keep !== report.ideas.some(i => i.id === item.id) ||
    item.context.some(p => !report.inspected.includes(p.path))) ||
    report.ideas.some(i => !report.review?.some(v => v.id === i.id && v.keep)))) bad('复核与建议不一致');
  if (report.changes?.some(c => !report.inspected.includes(c.path))) bad('变更文件不在核对范围内');
  for (const idea of report.ideas) {
    if (idea.commits.some(ref => !report.history.some(commit => commit.sha === ref)) ||
      idea.signals.some(ref => !report.signals.some(source => source.id === ref)) ||
      idea.proof.some(ref => !report.inspected.includes(ref.path))) bad('建议包含未核对的依据');
  }
});
export type ExplorationReport = z.infer<typeof ExplorationReport>;

export const ExplorationPhase = z.enum(['idle', 'queued', 'collecting', 'reading', 'reviewing', 'checking', 'completed', 'unchanged', 'failed', 'paused']);
export type ExplorationPhase = z.infer<typeof ExplorationPhase>;
export const ExplorationState = z.strictObject({
  version, settings: ExplorationSettings.nullable(), phase: ExplorationPhase,
  lastCheckedAt: time.nullable(), nextCheckAt: time.nullable(), issue: line(360).nullable(),
  reports: z.array(ExplorationReport).max(5),
});
export type ExplorationState = z.infer<typeof ExplorationState>;
export const ExplorationView = ExplorationState.extend({
  projectId: key, employees: z.array(z.strictObject({ id: key, name: line(100) })),
  feeds: z.array(SignalLink).max(6), fromSnapshot: z.boolean(), unavailable: line(240).nullable(),
});
export type ExplorationView = z.infer<typeof ExplorationView>;
export function explorationBusy(phase: ExplorationPhase) {
  return ['queued', 'collecting', 'reading', 'reviewing', 'checking'].includes(phase);
}
