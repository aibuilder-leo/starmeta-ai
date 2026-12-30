import { z } from 'zod';

const id = z.string().trim().min(1).max(160);
export const GithubMentionPolicy = z.strictObject({ enabled: z.boolean(), expectedVersion: z.number().int().nonnegative(),
  bot: z.string().trim().regex(/^[\p{L}\p{N}_-]{1,40}$/u).default('星伴') });
export const GithubMemberBinding = z.strictObject({ login: z.string().regex(/^[a-z0-9-]{1,39}$/i).nullable() });
export const WpsCardAction = z.strictObject({ cardId: z.uuid(), tenantId: id, wpsUserId: id, action: z.literal('approve') });

export const ReviewCommand = z.strictObject({
  requestId: z.uuid(),
  text: z.string().trim().regex(/^\/review\s+https:\/\/github\.com\/[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}\/pull\/[1-9]\d{0,9}\/?$/iu,
    '请填写 /review https://github.com/组织/仓库/pull/编号'),
}).transform(({ requestId, text }) => {
  const parts = text.split('/');
  return { requestId, text, repository: parts[4] + '/' + parts[5], iid: Number(parts[7]) };
});
export const GROUP_USER_LIMIT = 50;
export const GROUP_EMPLOYEE_LIMIT = 20;
const groupFields = { name: z.string().trim().min(1).max(60), employeeIds: z.array(id).max(GROUP_EMPLOYEE_LIMIT), userIds: z.array(id).max(GROUP_USER_LIMIT) };
// A group invitation only needs the display name and project member ID.
export const GroupPerson = z.strictObject({ userId: id, displayName: z.string().min(1).max(320) });
export const GroupInviteQuery = z.strictObject({ projectId: id, query: z.string().trim().max(320).default('') });
export const GroupInviteChoices = z.strictObject({
  projectId: id, members: z.array(GroupPerson).max(GROUP_USER_LIMIT), more: z.boolean(),
});
export type GroupPerson = z.infer<typeof GroupPerson>;
export type GroupInviteChoices = z.infer<typeof GroupInviteChoices>;
const groupTeamSettings = z.strictObject({ mode: z.enum(['smart', 'manual']), leadEmployeeId: id }).nullish();
const unique = (ids: string[]) => new Set(ids).size === ids.length;
const hasLead = (input: { team?: z.infer<typeof groupTeamSettings>; employeeIds?: string[] }) =>
  !input.employeeIds || !input.team || (input.employeeIds.includes(input.team.leadEmployeeId) && unique(input.employeeIds));
export const GroupCreate = z.strictObject({ ...groupFields, team: groupTeamSettings, userIds: groupFields.userIds.default([]), projectId: id, requestId: id }).refine(hasLead);
export const GroupPatch = z.strictObject(groupFields).partial().extend({ team: groupTeamSettings, expectedVersion: z.number().int().positive(), archived: z.literal(true).optional() }).refine(hasLead);
export const GROUP_MENTION_LIMIT = 3;
export const GroupPost = z.strictObject({
  requestId: id, text: z.string().trim().min(1).max(4000),
  expectedVersion: z.number().int().positive().optional(),
  mentionIds: z.array(id).max(GROUP_MENTION_LIMIT).optional(),
});
export const GroupSummary = z.strictObject({
  ...groupFields, team: groupTeamSettings, projectId: id, id, version: z.number().int(), canManage: z.boolean(), updatedAt: z.string(), archived: z.boolean().optional(),
  wps: z.enum(['linked', 'history']).optional(),
  people: z.array(GroupPerson).max(GROUP_USER_LIMIT).optional(),
}).refine(g => !g.people || g.people.every(p => g.userIds.includes(p.userId)));

const demand = z.string().trim().min(1).max(4000);
const groupVersion = z.number().int().positive();
export const GroupCandidateQuery = z.strictObject({ projectId: id });
export const GroupCandidate = z.strictObject({ employeeId: id, canLead: z.boolean(), canDevelop: z.boolean(), canReview: z.boolean() });
export const GroupRecommend = z.strictObject({ projectId: id, text: demand, requestId: id.optional() });
export const GroupRecommendation = z.strictObject({
  name: groupFields.name, leadEmployeeId: id, employeeIds: groupFields.employeeIds.min(1),
  reason: z.string().trim().min(1).max(400),
}).refine(row => unique(row.employeeIds) && row.employeeIds.includes(row.leadEmployeeId));
const workFields = { requestId: id, text: demand, diffOnly: z.boolean().optional() };
export const GroupAutoRequest = z.strictObject({ ...workFields, projectId: id, leadEmployeeId: id.optional() });
export const GroupWorkRequest = z.strictObject({ ...workFields, expectedVersion: groupVersion, autoStart: z.boolean().optional() });
export const GroupWorkStart = z.strictObject({ expectedVersion: groupVersion, requestId: id.optional() });
const delegates = z.array(z.strictObject({ employeeId: id, subject: z.string().trim().min(1).max(80) }))
  .max(3).refine(rows => unique(rows.map(r => r.employeeId)));
// A temporary worker inherits the lead's execution role. It cannot name an identity or grant itself permissions.
const delegation = z.strictObject({ delegates, assistantTask: z.string().trim().min(1).max(80).optional() })
  .refine(row => !row.assistantTask || !row.delegates.length);
export const GroupTeam = delegation.safeExtend({ groupId: id, groupVersion, workId: id });
export const GroupWorkPlan = delegation.safeExtend({
  // Existing group drafts predate read-only dispatch and always describe development.
  workKind: z.enum(['analysis', 'code']).optional(),
  summary: z.string().trim().min(1).max(80), acceptance: z.array(z.string().trim().min(1).max(200)).min(1).max(6),
  reviewEmployeeId: id.nullable(),
}).refine(row => !row.delegates.some(d => d.employeeId === row.reviewEmployeeId))
  .refine(row => row.workKind !== 'analysis' || (!row.assistantTask && !row.delegates.length && row.reviewEmployeeId === null));
export const GroupWork = z.strictObject({
  id, groupId: id, groupVersion, messageId: id, text: demand, createdAt: z.string(), authorId: id, canStart: z.boolean(),
  leadEmployeeId: id, plan: GroupWorkPlan, taskId: id.nullable(), state: z.string().min(1),
  deliveryVersion: z.number().int().nonnegative(), diffOnly: z.boolean(),
});
export type GroupTeam = z.infer<typeof GroupTeam>;
export type GroupCandidate = z.infer<typeof GroupCandidate>;
export type GroupRecommendation = z.infer<typeof GroupRecommendation>;
export type GroupWork = z.infer<typeof GroupWork>;
export type GroupWorkPlan = z.infer<typeof GroupWorkPlan>;
export const MeetingCitation = z.strictObject({
  noteId: z.uuid(), title: z.string().min(1).max(100), locator: z.string().min(1).max(100),
});
export type MeetingCitation = z.infer<typeof MeetingCitation>;
export const GroupMessage = z.strictObject({
  id, seq: z.number().int().positive(), authorKind: z.enum(['employee', 'user']), authorId: id, text: z.string(),
  sources: z.array(z.string().max(400).url().startsWith('https://')).max(5).optional(),
  meetingSources: z.array(MeetingCitation).max(3).optional(),
  replyTo: id.nullable(), state: z.enum(['posted','running','failed']), createdAt: z.string(),
});
export const MeetingInput = z.strictObject({ requestId: id, projectId: id, title: z.string().trim().min(1).max(100), text: z.string().trim().min(1).max(32000) });
export const MeetingStatusQuery = MeetingInput.pick({ projectId: true, requestId: true });
export const MeetingPending = z.strictObject({ state: z.literal('pending'), requestId: id });
export type MeetingPending = z.infer<typeof MeetingPending>;
export const MeetingListQuery = z.strictObject({ projectId: id, noteId: z.uuid().optional() });
const bullets = z.array(z.string().trim().min(1).max(500)).max(16);
export const MeetingSummary = z.strictObject({ discussion: bullets, decisions: bullets, todos: bullets, candidates: bullets });
/** 纪要原文的来源：人工提供、WPS 协作群讨论，或 WPS 会议转写。 */
export const MeetingSource = z.enum(['manual', 'wps_group', 'wps_meeting', 'wps_host_import']);
export const MeetingActionOwner = z.string().trim().min(1).max(40);
export const MeetingFollow = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('assign'), userId: id, deadline: z.iso.datetime() }),
  z.strictObject({ op: z.literal('claim') }),
  z.strictObject({ op: z.literal('reschedule'), deadline: z.iso.datetime() }),
  z.strictObject({ op: z.literal('submit'), evidence: z.string().trim().min(1).max(1000) }),
  z.strictObject({ op: z.literal('return'), reason: z.string().trim().min(1).max(500) }),
  z.strictObject({ op: z.literal('accept') }),
  z.strictObject({ op: z.literal('withdraw') }),
]);
export type MeetingFollow = z.infer<typeof MeetingFollow>;
export const MeetingTracking = z.strictObject({
  userId: id, phase: z.enum(['offered', 'claimed', 'submitted', 'accepted', 'withdrawn']),
  deadline: z.iso.datetime(), evidence: z.string().nullable(), reason: z.string().nullable(),
  updatedAt: z.iso.datetime(), delivery: z.enum(['pending','sent','unknown','failed']).optional(),
});
export type MeetingTracking = z.infer<typeof MeetingTracking>;
export type MeetingMember = { userId: string; displayName: string };
/** 纪要里的一条行动项。关联任务后，状态由任务推导，不能手动改写。 */
export const MeetingAction = z.strictObject({
  id, text: z.string().min(1).max(500), kind: z.enum(['todo', 'development']),
  owner: MeetingActionOwner.nullable(), due: z.iso.date().nullable(),
  state: z.enum(['open', 'doing', 'done', 'dropped']), version: z.number().int().positive(),
  tracking: MeetingTracking.optional(),
  receipt: z.lazy((): typeof MeetingReceipt => MeetingReceipt).optional(),
  task: z.strictObject({ id, publicNumber: z.string(), state: z.string() }).nullable(),
});
export const MeetingActionPatch = z.strictObject({
  follow: MeetingFollow.optional(),
  expectedVersion: z.number().int().positive(), state: z.enum(['open', 'done', 'dropped']).optional(),
  owner: MeetingActionOwner.nullable().optional(), due: z.iso.date().nullable().optional(),
}).refine(patch => Boolean(patch.follow) !== (patch.state !== undefined || patch.owner !== undefined || patch.due !== undefined),
  '请选择一种行动项操作');
/** 任务卡和任务记录的来源行动项。 */
export const MeetingActionRef = z.strictObject({ id, noteId: id, noteTitle: z.string().min(1).max(100) });
export const MeetingNote = MeetingInput.omit({ requestId: true }).extend({ id, summary: MeetingSummary, createdAt: z.string(), simulated: z.boolean(),
  createdBy: id.optional(), knowledgeIndexed: z.boolean().optional(),
  source: MeetingSource.optional(), actions: z.array(MeetingAction).max(32).optional() });
export type MeetingAction = z.infer<typeof MeetingAction>;
export type MeetingActionPatch = z.infer<typeof MeetingActionPatch>;
export type MeetingActionRef = z.infer<typeof MeetingActionRef>;
export type MeetingSource = z.infer<typeof MeetingSource>;

/** 行动项闭环进度。放弃的不计入总数；today 为本地日期 YYYY-MM-DD，当天到期不算逾期。 */
export function meetingProgress(actions: readonly Pick<MeetingAction, 'state' | 'due' | 'tracking'>[], today: string, now = Date.now()) {
  const kept = actions.filter(action => action.state !== 'dropped');
  return { total: kept.length, done: kept.filter(action => action.state === 'done').length,
    overdue: kept.filter(action => action.state !== 'done' && (action.tracking ? Date.parse(action.tracking.deadline) < now : action.due !== null && action.due < today)).length };
}
export type GroupSummary = z.infer<typeof GroupSummary>;
export type GroupMessage = z.infer<typeof GroupMessage>;
export type MeetingNote = z.infer<typeof MeetingNote>;
export type MeetingSummary = z.infer<typeof MeetingSummary>;

type GroupParticipant = { name: string; id: string };
export function isMentionStart(text: string, at: number) {
  return /[@＠]/u.test(text[at] ?? '') && (!at || !/[\w@＠]/u.test(text[at - 1]!));
}

/** Only group members, in order of first mention. Identical names cannot identify a speaker. */
export function resolveGroupMentions(text: string, members: readonly GroupParticipant[]): string[] {
  const sorted = members.filter(row => row.name).sort((a, b) => b.name.length - a.name.length);
  const selected = new Set<string>();
  let end = 0;
  for (const hit of text.matchAll(/[@＠]/gu)) {
    if (hit.index < end || !isMentionStart(text, hit.index)) continue;
    const from = hit.index + 1;
    const member = sorted.find(row => text.startsWith(row.name, from) && !/\w/u.test(text[from + row.name.length] ?? ''));
    if (!member) continue;
    end = from + member.name.length;
    if (sorted.filter(item => item.name === member.name).length === 1) selected.add(member.id);
    if (selected.size === GROUP_MENTION_LIMIT) break;
  }
  return [...selected];
}

// Only the server selects the host and material. A ticket identifies one listing for this user.
export const WpsHostedRequest = z.strictObject({ projectId: id,
  range:z.enum(['week','month','year','calendar']).optional(), month:z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/).optional(),
  cursor:z.uuid().optional(), ticket: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional() });
export type WpsHostedRequest = z.infer<typeof WpsHostedRequest>;
export const WpsHostedResult = z.strictObject({
  meetings: z.array(z.strictObject({ ticket: WpsHostedRequest.shape.ticket.unwrap(), title: MeetingInput.shape.title,
    endedAt: z.int().positive(), ready: z.boolean(), saved: z.uuid().optional() })).max(20),
  next:z.uuid().optional(), period:z.string().optional(),noteId: z.uuid().optional(), message: z.string().max(500).optional(),
});
export type WpsHostedResult = z.infer<typeof WpsHostedResult>;

export const MeetingDecision = z.strictObject({ text: bullets.element, state: z.enum(['active','conflict','superseded','void']),
  reason: z.string().trim().min(1).max(500).optional() }).refine(d => d.state === 'active' || !!d.reason);
export type MeetingDecision = z.infer<typeof MeetingDecision>;
export const MeetingTrash=z.strictObject({projectId:id,noteId:z.uuid(),deleted:z.boolean()});
const noteKey = { projectId: id, noteId: z.uuid() };
export const MeetingWatch = z.strictObject({ ...noteKey, actionId: z.uuid(), version:z.int().positive(), dueAt: z.iso.datetime(), requestId:id });
export type MeetingWatch = z.infer<typeof MeetingWatch>;
export const MeetingReview = z.strictObject({ title: MeetingInput.shape.title, topic: z.string().trim().max(100),
  decisions: z.array(MeetingDecision).max(16), discussion: bullets });
export type MeetingReview = z.infer<typeof MeetingReview>;
const editKey = { ...noteKey, version: z.int().positive() };
export const MeetingEdit = z.discriminatedUnion('op', [
  z.strictObject({ ...editKey, op: z.literal('revise'), ...MeetingReview.shape }),
  z.strictObject({ ...editKey, op: z.literal('index'), enabled: z.boolean() }),
  z.strictObject({ ...editKey, op: z.literal('share'), userId:id, excerpt:z.string().trim().min(1).max(8000) }),
  z.strictObject({ ...editKey, op: z.literal('revoke'), userId:id }),
  z.strictObject({ ...editKey, op: z.literal('restore'), revision:z.int().positive() }),
]);
export type MeetingEdit = z.infer<typeof MeetingEdit>;
export const MeetingReceipt = z.strictObject({
  sha:z.string(), version:z.int().positive(), tests:z.enum(['passed','failed','unknown']),
  merge:z.enum(['merged','open','closed','unknown']), number:z.int().positive().optional(),
  evidenceId:z.string(), releases:z.array(z.strictObject({environment:z.string(), state:z.string(), at:z.string(), reference:z.string()})),
});
export type MeetingReceipt = z.infer<typeof MeetingReceipt>;
export type SharedMinute = {id:string; excerpt:string; at:string; version:number};
export type MeetingHistory = {version:number; at:string; review:MeetingReview};
export type MeetingRecap = {id:string; title:string; createdAt:string; decisions:MeetingDecision[];
  actions: {text:string;state:string;owner:string|null;due:string|null;receipt?:MeetingReceipt}[]};
export type MeetingDetails = {version:number; review:MeetingReview; history:MeetingHistory[]; shared:string[]; preview:string;
  topics:string[]; recap:MeetingRecap[]; conflicts:string[]; indexed:boolean; indexingAvailable:boolean};
