import { z } from 'zod';

const line = (max = 500) => z.string().trim().min(1).max(max);
const key = line(200);
const time = z.iso.datetime({ offset: true });
// The shared overview only advertises availability. Counts and content stay on the private route.
export const PersonalAvailability = z.strictObject({
  personalAgent: z.literal(true).optional(),
  discovery: z.literal(true).optional(),
});
export type PersonalAvailability = z.infer<typeof PersonalAvailability>;
export const PersonalUnread = z.strictObject({ unread: z.int().nonnegative() });
export type PersonalUnread = z.infer<typeof PersonalUnread>;
export const PersonalTask = z.strictObject({ id: key, projectId: key, publicNumber: line(), title: line(4000) });
export type PersonalTask = z.infer<typeof PersonalTask>;
export const PersonalSource = z.strictObject({
  text: z.string().trim().max(32000), previous: line(4000).optional(), goal: line(1000).optional(),
});
export type PersonalSource = z.infer<typeof PersonalSource>;
export function hasPersonalMaterial(source: PersonalSource) {
  return !!(source.text || source.previous || source.goal);
}
export const PersonalWatch = z.strictObject({ dueAt: time, remindAt: time.optional() })
  .refine(w => !w.remindAt || Date.parse(w.remindAt) < Date.parse(w.dueAt), '提醒时间应早于截止时间');
export type PersonalWatch = z.infer<typeof PersonalWatch>;
// A work page must never receive the assistant's personal notes or findings.
export const PersonalWatchSummary = z.strictObject({
  id: z.uuid(), version: z.int().positive(), dueAt: time, nextCheckAt: time,
});
export type PersonalWatchSummary = z.infer<typeof PersonalWatchSummary>;
export const PersonalCreate = PersonalSource.extend({
  text: PersonalSource.shape.text.default(''),
  requestId: key, title: line(120), task: PersonalTask.pick({ id: true, projectId: true }).optional(),
  watch: PersonalWatch.optional(),
}).refine(body => !!body.text || !!body.task, '请填写材料或选择工作项')
  .refine(body => !body.watch || !!body.task, '持续跟进需要明确选择一个工作项');
export type PersonalCreate = z.infer<typeof PersonalCreate>;

export const PersonalFinding = z.strictObject({
  kind: z.enum(['claim', 'commitment', 'waiting', 'research', 'conflict', 'goal', 'decision', 'withdrawal']),
  quote: line(600), source: z.enum(['text', 'previous', 'goal']), issue: line(), next: line(),
});
export type PersonalFinding = z.infer<typeof PersonalFinding>;
export const PersonalDiscovery = z.strictObject({
  summary: line(1200), findings: z.array(PersonalFinding).max(12),
  checklist: z.array(line()).max(8), replyDraft: line(1600),
});
export type PersonalDiscovery = z.infer<typeof PersonalDiscovery>;
export const PersonalEvidence = z.strictObject({
  taskId: key, publicNumber: line(), deliveryVersion: z.int().nonnegative().nullable(), state: line(100),
  status: z.enum(['rejected', 'partial', 'needs_review', 'accepted', 'disputed', 'in_progress', 'blocked', 'unknown']),
  summary: line(1200), reason: line(2000).optional(), checks: z.array(line(800)).max(16),
  handoff: line().optional(), retestDraft: line(2200), replyDraft: line(1600), fingerprint: key,
});
export type PersonalEvidence = z.infer<typeof PersonalEvidence>;

const changed = { expectedVersion: z.int().positive() };
export const PersonalCommand = z.discriminatedUnion('action', [
  z.strictObject({ ...changed, action: z.literal('watch'), ...PersonalWatch.shape }),
  z.strictObject({ ...changed, action: z.literal('append'), text: line(16000) }),
  z.strictObject({ ...changed, action: z.literal('link'), task: PersonalTask.pick({ id: true, projectId: true }) }),
  z.strictObject({ ...changed, action: z.literal('resolve'), outcome: line(1000) }),
  z.strictObject({ ...changed, action: z.enum(['check', 'pause', 'stop', 'read', 'unlink']) }),
]).refine(c => c.action !== 'watch' || !c.remindAt || Date.parse(c.remindAt) < Date.parse(c.dueAt),
  '提醒时间应早于截止时间');
export type PersonalCommand = z.infer<typeof PersonalCommand>;
export const PersonalEvent = z.strictObject({ at: time, message: line() });
export const PersonalItem = z.strictObject({
  meeting: z.strictObject({ projectId:key, noteId:z.uuid(), actionId:z.uuid(), fingerprint:key, status:line(240), grant:z.int().nonnegative() }).optional(),
  id: z.uuid(), version: z.int().positive(), title: line(120), source: PersonalSource, discovery: PersonalDiscovery,
  simulated: z.boolean(), task: PersonalTask.nullable(), evidence: PersonalEvidence.nullable(),
  state: z.enum(['once', 'watching', 'paused', 'expired', 'revoked', 'resolved', 'stopped']),
  createdAt: time, updatedAt: time, checkedAt: time.nullable(), nextCheckAt: time.nullable(),
  dueAt: time.nullable(), remindAt: time.nullable(), outcome: line(1000).nullable(),
  notice: line().nullable(), events: z.array(PersonalEvent).max(50),
}).refine(item => !item.evidence || item.task?.id === item.evidence.taskId)
  .refine(item => item.state !== 'revoked' || (!item.task && !item.evidence))
  .refine(item => item.state === 'watching' ? Boolean(item.dueAt && item.nextCheckAt) : item.nextCheckAt === null);
export type PersonalItem = z.infer<typeof PersonalItem>;
