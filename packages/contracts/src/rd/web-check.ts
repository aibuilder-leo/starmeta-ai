import { z } from 'zod';
import { ContentHash, GitCommitSha } from './evidence';
import { DesktopReceipt } from './desktop';

const label = z.string().trim().min(1).max(120);
const value = z.string().max(240);
const stamp = z.iso.datetime();
const key = z.string().regex(/^c[1-9]\d{0,2}$/);
const routeId = z.string().regex(/^w[1-9]\d?$/);
export const WebControl = z.strictObject({
  key, role: z.enum(['button', 'link', 'tab', 'textbox', 'combobox', 'checkbox', 'radio', 'switch', 'spinbutton', 'searchbox', 'status']),
  name: label, unnamed: z.literal(true).optional(), byValue: z.literal(true).optional(), liveId: z.string().regex(/^[A-Za-z][\w-]{0,39}$/).optional(), readOnly: z.literal(true).optional(), group: label.optional(), pressed: z.boolean().optional(), selected: label.optional(), options: z.array(label).max(32).optional(), blocked: z.boolean(),
}).refine(c => !c.byValue || (c.role === 'button' && !c.unnamed && /^\p{L}[\p{L}_-]{0,19}$|^[\p{Sm}*/%.-]$/u.test(c.name)), '仅限短按钮标识')
  .refine(c => !c.liveId || (c.role === 'status' && c.readOnly && !c.unnamed), '动态内容仅用于读取结果');
export type WebControl = z.infer<typeof WebControl>;

// References are resolved against the observed controls, never CSS, JS or a URL.
export const WebAction = z.tuple([key, z.enum(['click', 'fill', 'select', 'enter']), value]);
export const WebExpectation = z.tuple([z.union([key, z.literal('page')]),
  z.enum(['text', 'absent', 'content', 'value', 'pressed', 'selected', 'checked', 'visible']), value]);
export const WebPath = z.strictObject({
  title: label, goal: label, actions: z.array(WebAction).min(1).max(10),
  expect: z.array(WebExpectation).min(1).max(6),
});
export type WebPath = z.infer<typeof WebPath>;
export const WebRoute = WebPath.extend({ id: routeId });
export type WebRoute = z.infer<typeof WebRoute>;
export const WebCall = z.strictObject({
  role: z.enum(['map', 'locate', 'repair', 'judge']), id: z.uuid(), at: stamp, summary: z.string().min(1).max(400),
  receipt: DesktopReceipt, usage: z.strictObject({ input: z.int().nonnegative(), output: z.int().nonnegative(), costMilli: z.number().nonnegative().optional() }).optional(),
  verdict: z.enum(['pass', 'fail', 'unclear']).optional(),
});
export type WebCall = z.infer<typeof WebCall>;
export const WebMapBody = z.strictObject({
  projectId: label, sha: GitCommitSha, environment: ContentHash, at: stamp,
  preview: z.enum(['static', 'dev']), entryPath: z.string().regex(/^\/(?:#\/[a-z0-9_/?=&.-]{0,96})?$/i), sources: z.array(label).max(40), controls: z.array(WebControl).max(160),
  routes: z.array(WebRoute).max(10), entry: ContentHash, discovery: WebCall,
});
export const WebMap = WebMapBody.extend({ revision: ContentHash });
export type WebMap = z.infer<typeof WebMap>;
export const WebFrame = z.strictObject({
  at: stamp, action: z.string().min(1).max(420), image: ContentHash,
  observations: z.array(z.strictObject({ check: label, expected: value, actual: value, ok: z.boolean() })).max(6),
});
export type WebFrame = z.infer<typeof WebFrame>;
export const WebWalk = z.strictObject({
  id: z.uuid(), route: routeId, variant: z.boolean(), outcome: z.enum(['pass', 'fail', 'blocked']),
  frames: z.array(WebFrame).min(1).max(11), note: value, denied: z.int().nonnegative(),
}).refine(w => w.outcome === 'blocked' || w.frames.length > 0 && w.frames.at(-1)!.observations.length > 0 &&
  (w.outcome === 'pass') === w.frames.at(-1)!.observations.every(o => o.ok) && w.denied === 0,
'结论与实际断言或副作用不符');
export type WebWalk = z.infer<typeof WebWalk>;
export const WebPass = z.strictObject({
  id: z.uuid(), phase: z.enum(['discover', 'walk', 'replay', 'verify']), sha: GitCommitSha,
  startedAt: stamp, endedAt: stamp, sandbox: label, browser: label, snapshot: ContentHash,
  entry: ContentHash, walks: z.array(WebWalk).max(20),
});
export type WebPass = z.infer<typeof WebPass>;
export const WebCandidate = z.strictObject({
  sha: GitCommitSha, from: GitCommitSha, files: z.array(z.string().min(1).max(280)).min(1).max(6),
  patch: ContentHash, at: stamp, attempt: z.int().min(1).max(3), status: z.enum(['checking', 'accepted', 'rejected', 'blocked']),
});
export const WebRun = z.strictObject({
  id: z.uuid(), requestId: z.uuid(), projectId: label, actor: label, employeeId: label, employeeRevision: label, sha: GitCommitSha, environment: ContentHash,
  mapRevision: ContentHash.optional(), scope: z.array(routeId).max(10), repair: z.boolean(),
  source: z.enum(['checkout', 'github']).optional(), triggeredBy: z.uuid().optional(), worker: ContentHash.optional(),
  startedAt: stamp, endedAt: stamp.optional(), status: z.enum(['running', 'draft', 'passed', 'reproduced', 'review', 'blocked', 'stopped', 'failed']),
  message: value, passes: z.array(WebPass).max(5), calls: z.array(WebCall).max(24), candidates: z.array(WebCandidate).max(3),
});
export type WebRun = z.infer<typeof WebRun>;

// Only an explicit opt-in allows bounded, read-only replays on later revisions.
const command = { requestId: z.uuid() };
const confirmed = { ...command, employeeId: label, confirmed: z.literal(true), sha: GitCommitSha };
export const WebCheckCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('discover'), ...confirmed }),
  z.strictObject({ action: z.literal('run'), ...confirmed, revision: ContentHash, repair: z.boolean(), follow: z.literal(true).optional(),
    scope: z.array(routeId).min(1).max(5).refine(xs => new Set(xs).size === xs.length) }),
  z.strictObject({ action: z.literal('unfollow'), ...command, runId: z.uuid() }),
  z.strictObject({ action: z.literal('stop'), ...command, runId: z.uuid() }),
]);
export type WebCheckCommand = z.infer<typeof WebCheckCommand>;
export type WebCheckView = {
  enabled: boolean; source?: 'github' | 'checkout'; follow?: { runId: string; remaining: number; until: string };
  employees: { id: string; name: string; repair: boolean }[]; reason?: string; sha?: string; environment?: string; map?: WebMap; current?: WebRun; history: WebRun[];
};
