import { z } from 'zod';
import { ContentHash, GitCommitSha } from './evidence';

// The pilot executes an installed set of actions. A browser/model can never
// supply a script, selector, command, app path or a model endpoint.
export const DesktopCase = z.enum(['D01', 'D02', 'D03', 'M01']);
export type DesktopCase = z.infer<typeof DesktopCase>;
export const DesktopRoute = z.strictObject({
  id: DesktopCase, title: z.string().min(1).max(80), source: z.string().min(1).max(180),
  prerequisite: z.string().min(1).max(240), actions: z.array(z.string().min(1).max(100)).min(1).max(10),
  expected: z.string().min(1).max(240),
});
export type DesktopRoute = z.infer<typeof DesktopRoute>;
const stamp = z.iso.datetime();
export const DesktopStep = z.strictObject({
  action: z.string().min(1).max(100), observed: z.string().min(1).max(360),
  image: ContentHash, at: stamp,
});
export type DesktopStep = z.infer<typeof DesktopStep>;
export const DesktopCheck = z.strictObject({
  id: DesktopCase, outcome: z.enum(['pass', 'fail', 'blocked']),
  steps: z.array(DesktopStep).max(12), actual: z.string().min(1).max(480),
});
export type DesktopCheck = z.infer<typeof DesktopCheck>;
export const DesktopProof = z.strictObject({
  id: z.uuid(), sha: GitCommitSha, phase: z.enum(['map', 'reproduce', 'verify', 'confirm']),
  startedAt: stamp, endedAt: stamp, host: z.string().min(1), plugin: z.string().min(1),
  dsh: z.string().min(1), electron: z.string().min(1), arch: z.string().min(1),
  profile: ContentHash, processId: z.int().positive(), client: ContentHash, loaded: ContentHash,
  response: ContentHash, checks: z.array(DesktopCheck).min(1).max(4),
  turn: z.strictObject({
    marker: z.string().min(8).max(64), model: z.string().min(1), requestId: z.string().min(1).max(150),
    session: ContentHash, request: ContentHash, reply: ContentHash,
  }).optional(),
}).superRefine((proof, ctx) => {
  const ids = new Set(proof.checks.map(c => c.id));
  if (ids.size !== proof.checks.length || proof.client !== proof.loaded || proof.startedAt > proof.endedAt)
    ctx.addIssue({ code: 'custom', message: '窗口、制品或时间与本次验收不符' });
  for (const check of proof.checks) {
    if (check.outcome !== 'blocked' && (!check.steps.length || (check.id === 'M01' && !proof.turn)))
      ctx.addIssue({ code: 'custom', message: '缺少桌面步骤或模型回执' });
  }
});
export type DesktopProof = z.infer<typeof DesktopProof>;
// Identifiers and hashes only. Never save provider headers or message bodies.
export const DesktopReceipt = z.strictObject({
  at: stamp, model: z.string().min(1).max(180), requestId: z.string().regex(/^[\w./:-]{1,150}$/),
  request: ContentHash, response: ContentHash,
});
export type DesktopReceipt = z.infer<typeof DesktopReceipt>;
export const DesktopCodingCall = z.strictObject({
  stage: z.enum(['understand', 'execute']), attempt: z.string().min(1), receipt: DesktopReceipt,
});
export type DesktopCodingCall = z.infer<typeof DesktopCodingCall>;
export const DesktopRound = z.strictObject({
  role: z.enum(['map', 'match', 'probe', 'judge']),
  id: z.uuid(), at: stamp, model: z.string().min(1), summary: z.string().min(1).max(400),
  receipt: DesktopReceipt.optional(),
});
export type DesktopRound = z.infer<typeof DesktopRound>;
// This field order is part of the frozen revision. Normalize before hashing.
export const DesktopMapContent = z.strictObject({
  projectId: z.string().min(1), environment: ContentHash, discovery: DesktopRound,
  calibration: DesktopProof, routes: z.array(DesktopRoute).length(4),
});
export const DesktopMap = DesktopMapContent.extend({ revision: ContentHash }).refine(m => new Set(m.routes.map(r => r.id)).size === 4 && m.calibration.phase === 'map'
  && m.routes.every(r => m.calibration.checks.some(c => c.id === r.id && c.outcome !== 'blocked'
    && c.steps.length === r.actions.length && c.steps.every((s, i) => s.action === r.actions[i]))),
'校准必须实际走完全部路径');
export type DesktopMap = z.infer<typeof DesktopMap>;
export const DesktopCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('discover') }),
  z.strictObject({ action: z.literal('approve'), revision: ContentHash, confirmed: z.literal(true) }),
  z.strictObject({ action: z.literal('revoke'), revision: ContentHash }),
]);
export type DesktopCommand = z.infer<typeof DesktopCommand>;
export type DesktopMapView = {
  draft?: DesktopMap; approved?: DesktopMap; stale?: boolean; busy?: boolean; error?: string;
};
// Only data entered by these two checks can be reused across candidates.
export const DesktopInputs = z.strictObject({
  query: z.enum(['巡检', '巡检助手', '助手']),
  edit: z.string().trim().min(4).max(70).regex(/^[\p{Script=Han}\p{Number}，。！、\s]+$/u),
});
export type DesktopInputs = z.infer<typeof DesktopInputs>;
export const DesktopRun = z.strictObject({
  inputs: DesktopInputs.optional(),
  id: z.uuid(), revision: ContentHash, sha: GitCommitSha, ordinal: z.int().nonnegative(),
  at: stamp, rounds: z.array(DesktopRound).max(5), proofs: z.array(DesktopProof).max(4),
  status: z.enum(['reproduced', 'not_reproduced', 'blocked', 'rework', 'exhausted', 'pass']),
  reason: z.string().min(1).max(640),
});
export type DesktopRun = z.infer<typeof DesktopRun>;
export type DesktopTaskView = {
  map: DesktopMap;
  bound: boolean;
  runs: DesktopRun[];
  calls?: DesktopCodingCall[];
};
