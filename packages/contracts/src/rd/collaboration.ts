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
export const GroupCreate = z.strictObject({ ...groupFields, userIds: groupFields.userIds.default([]), projectId: id, requestId: id });
export const GroupPatch = z.strictObject(groupFields).partial().extend({ expectedVersion: z.number().int().positive(), archived: z.literal(true).optional() });
export const GROUP_MENTION_LIMIT = 3;
export const GroupPost = z.strictObject({
  requestId: id, text: z.string().trim().min(1).max(4000),
  expectedVersion: z.number().int().positive().optional(),
  mentionIds: z.array(id).max(GROUP_MENTION_LIMIT).optional(),
});
export const GroupSummary = z.strictObject({
  ...groupFields, projectId: id, id, version: z.number().int(), canManage: z.boolean(), updatedAt: z.string(),
  people: z.array(GroupPerson).max(GROUP_USER_LIMIT).optional(),
}).refine(g => !g.people || g.people.every(p => g.userIds.includes(p.userId)));
export const GroupMessage = z.strictObject({
  id, seq: z.number().int().positive(), authorKind: z.enum(['employee', 'user']), authorId: id, text: z.string(),
  sources: z.array(z.string().max(400).url().startsWith('https://')).max(5).optional(),
  replyTo: id.nullable(), state: z.enum(['posted','running','failed']), createdAt: z.string(),
});
export const MeetingInput = z.strictObject({ requestId: id, projectId: id, title: z.string().trim().min(1).max(100), text: z.string().trim().min(1).max(32000) });
const bullets = z.array(z.string().trim().min(1).max(500)).max(16);
export const MeetingSummary = z.strictObject({ discussion: bullets, decisions: bullets, todos: bullets, candidates: bullets });
export const MeetingNote = MeetingInput.omit({ requestId: true }).extend({ id, summary: MeetingSummary, createdAt: z.string(), simulated: z.boolean() });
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
