import { z } from 'zod';
import { RepositoryPath } from './evidence';
import { TaskStates } from './states';

const id = z.string().trim().min(1).max(128);
const revision = z.int().nonnegative();
const number = z.string().regex(/^[1-9]\d{0,18}$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);

// A grant can cover files or named subdirectories, never a repository-wide wildcard.
export const IntakeRepairPaths = z.array(RepositoryPath.refine(p =>
  p.length <= 240 && /^[^*?:[\]{}\p{Cc}\p{Cf}]+(?:\/\*\*)?$/u.test(p) && !p.split('/').includes('.git')
)).min(1).max(8).refine(paths=>new Set(paths).size===paths.length && JSON.stringify(paths).length<=1200);
export const IntakeRule = z.strictObject({
  mode: z.enum(['off', 'observe', 'confirm', 'auto']),
  // Unlimited requires an explicit selection. Missing/invalid numeric limits must never grant it.
  employeeId: id, dailyLimit: z.union([z.int().min(1).max(30), z.literal('unlimited')]),
  expiresAt: z.iso.datetime(), repairPaths: IntakeRepairPaths.optional(),
  repairTarget: z.literal('ezone-review').optional(),
  /** Additional restriction on automatic pickup. Only an active, matching goal may trigger it. */
  goalOnly: z.literal(true).optional(),
}).refine(rule => !rule.repairTarget || (rule.mode!=='observe' && !!rule.repairPaths))
  .refine(rule => !rule.goalOnly || ((rule.mode==='auto'||rule.mode==='off') && !!rule.repairPaths));
export type IntakeRule = z.infer<typeof IntakeRule>;

// Callers can supply links, never a trusted assignee, the service endpoint, or an execution identity.
const decision = z.strictObject({ issue: number, expectedVersion: revision });
export const IntakeCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('configure'), expectedVersion: revision, rule: IntakeRule,
    includeExisting: z.boolean().default(false) }),
  z.strictObject({ action: z.literal('pause'), expectedVersion: revision }),
  z.strictObject({ action: z.literal('set_auto'), expectedVersion: revision,
    expectedSwitch: z.uuid().nullable(), enabled: z.boolean() }),
  z.strictObject({ action: z.literal('sync') }),
  z.strictObject({ action: z.literal('links'), text: z.string().trim().min(1).max(8000) }),
  decision.extend({ action: z.enum(['accept','ignore','prepare_branch','reconcile']) }),
  decision.extend({ action: z.literal('create_branch'), expectedSha: commit, branch: id }),
]);
export type IntakeCommand = z.infer<typeof IntakeCommand>;

export const IntakeBranch = z.strictObject({
  repository: id, base: id, sha: commit, branch: id,
  state: z.enum(['preview','pending','confirmed','unknown','conflict']),
});
export type IntakeBranch = z.infer<typeof IntakeBranch>;

export const IntakeIssue = z.strictObject({
  issue: number, requirement: number.nullable(), title: z.string().max(300), url: z.url(),
  status: z.enum(['new','reopened','resolved','closed','unknown']),
  priority: z.string().max(16), assigned: z.boolean(), verified: z.boolean(),
  version: revision, round: z.int().positive(),
  decision: z.enum(['hint','context','ignored','observed','pending','ready','waiting','accepted','transferred','blocked']),
  reason: z.string().max(250), updatedAt: z.iso.datetime(),
  taskId: id.nullable(), taskNumber: id.nullable(), taskState: z.enum(TaskStates).nullable(), branch: IntakeBranch.nullable(),
  branchEligible: z.boolean(),
});
export type IntakeIssue = z.infer<typeof IntakeIssue>;

export const IntakeView = z.strictObject({
  projectId: id, galaxyProject: number, watch:z.boolean().optional(), requirement: number, assignee: z.string().max(256),
  source: z.enum(['api','browser','detail']).optional(),
  capturedAt: z.iso.datetime().nullable(), validUntil: z.iso.datetime().nullable(),
  version: revision, rule: IntakeRule.nullable(),
  autoSwitch: z.strictObject({ enabled: z.boolean(), revision: z.uuid().nullable() }).optional(),
  repairPaths: IntakeRepairPaths.optional(),
  canRequestReview: z.boolean().optional(),
  employees: z.array(z.strictObject({ id, name: id, canRepair: z.boolean().optional() })), repository: id.nullable(),
  canCreateBranch: z.boolean(), lastSync: z.iso.datetime().nullable(), problem: z.string().max(250).nullable(),
  items: z.array(IntakeIssue), requirements: z.array(number),
});
export type IntakeView = z.infer<typeof IntakeView>;
