import { z } from 'zod';
import { ContentHash, RepositoryPath } from './evidence';

export const AgentCapability = z.enum([
  'read_code', 'edit_code', 'run_tests', 'submit_report', 'publish_branch', 'create_mr',
  // v3：评审评论、只读查看已登记系统、触发非生产流水线。
  'comment_mr', 'observe_systems', 'trigger_pipeline', 'web_research',
]);
export type AgentCapability = z.infer<typeof AgentCapability>;

export const PrivateSkillDraft = z.strictObject({
  skillId: z.string().regex(/^learned-[a-z0-9-]{1,48}$/),
  entrypoint: z.string().trim().min(1).refine(value => new TextEncoder().encode(value).byteLength <= 4096),
  requiredCapabilities: z.array(AgentCapability).max(10),
});
export type PrivateSkillDraft = z.infer<typeof PrivateSkillDraft>;
/** Server-issued provenance. Decisions may only name the proposal and the employee version. */
export const PrivateSkillSource = z.strictObject({
  projectId: z.string().min(1).max(200), memoryId: z.string().min(1).max(128), revision: z.number().int().positive(),
});
export type PrivateSkillSource = z.infer<typeof PrivateSkillSource>;
export const EmployeeSkillProposal = z.strictObject({
  title: z.string().min(1).max(100), rationale: z.string().min(1).max(500), evidence: z.string().min(1),
  id: z.string().min(1), skillDraft: PrivateSkillDraft, sourceMemory: PrivateSkillSource.optional(),
});
export type EmployeeSkillProposal = z.infer<typeof EmployeeSkillProposal>;
export const SkillDecision = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['adopt','ignore']), proposalId: z.string().min(1).max(160), expectedVersion: z.number().int().positive() }),
  z.strictObject({ action: z.literal('rollback'), expectedVersion: z.number().int().positive() }),
]);
export type SkillDecision = z.infer<typeof SkillDecision>;
export type SkillReview = {
  version: number; revision: number; canRollback: boolean; proposals: EmployeeSkillProposal[];
  /** Private entries of the active configuration that are now excluded from new assignments. */
  inactiveCount?: number;
};

const Version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const Identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

export const SkillManifest = z.object({
  skillId: Identifier,
  version: Version,
  entrypoint: RepositoryPath,
  source: z.string().min(1),
  sourceRevision: z.string().min(1),
  license: z.string().min(1),
  attribution: z.string().min(1),
  reviewStatus: z.literal('approved'),
  files: z.array(RepositoryPath).min(1),
  contentHash: ContentHash.optional(),
  fileHashes: z.record(RepositoryPath, ContentHash).optional(),
  requiredCapabilities: z.array(AgentCapability),
  requestedTools: z.array(z.string().min(1)),
  environmentRequirements: z.array(z.string().min(1)),
}).strict();
export type SkillManifest = z.infer<typeof SkillManifest>;

export const EmployeeTemplate = z.object({
  schemaVersion: z.literal(1),
  templateId: Identifier,
  templateVersion: Version,
  displayName: z.string().min(1),
  engineCompatibility: z.string().min(1),
  profileRequirement: z.string().min(1),
  identityRef: RepositoryPath,
  bibleRef: RepositoryPath,
  personaRef: RepositoryPath,
  skillManifestRef: RepositoryPath,
  capabilityCeiling: z.array(AgentCapability),
  toolCeiling: z.array(z.string().min(1)),
  environmentRequirements: z.array(z.string().min(1)),
  deliveryStandardVersion: Version,
  position: z.enum(['engineer','test','review']).optional(),
  writablePaths: z.array(RepositoryPath.max(200)).min(1).max(40).optional(),
}).strict().superRefine((template, ctx) => {
  const research = ['chief-scientist', 'advisor'].includes(template.templateId);
  if (research ? (template.capabilityCeiling.join() !== 'web_research' || template.toolCeiling.length > 0) : template.capabilityCeiling.includes('web_research'))
    ctx.addIssue({ code: 'custom', path: ['capabilityCeiling'], message: 'Research is a chat-only role' });
  const pos = template.position ?? 'engineer';
  if (Boolean(template.writablePaths) !== (pos === 'test'))
    ctx.addIssue({ code: 'custom', path: ['writablePaths'], message: 'Only test positions require writable paths' });
  const denied = pos === 'test' ? ['publish_branch','create_mr','trigger_pipeline','observe_systems'] :
    pos === 'review' ? ['edit_code','run_tests','publish_branch','create_mr','trigger_pipeline'] : [];
  if (template.capabilityCeiling.some(cap => denied.includes(cap)))
    ctx.addIssue({ code: 'custom', path: ['capabilityCeiling'], message: 'Capability exceeds position' });
});
export type EmployeeTemplate = z.infer<typeof EmployeeTemplate>;

export const ConfigurationFile = z.object({
  relativePath: RepositoryPath,
  sha256: ContentHash,
  size: z.number().int().nonnegative(),
}).strict();

export const EmployeeRevisionManifest = z.object({
  schemaVersion: z.literal(1),
  employeeId: Identifier,
  revisionId: Identifier,
  templateId: Identifier,
  templateVersion: Version,
  compilerVersion: Version,
  profileRequirement: z.string().min(1),
  files: z.array(ConfigurationFile).min(1),
  skillManifestHash: ContentHash,
  promptBundleHash: ContentHash,
  bundleHash: ContentHash,
  compiledAt: z.string().datetime(),
}).strict().superRefine((value, context) => {
  const paths = new Set<string>();
  for (const [index, file] of value.files.entries()) {
    if (paths.has(file.relativePath)) context.addIssue({ code: 'custom', path: ['files', index], message: 'Duplicate configuration path' });
    paths.add(file.relativePath);
  }
});
export type EmployeeRevisionManifest = z.infer<typeof EmployeeRevisionManifest>;

export const ReadinessCheck = z.object({
  code: z.string().min(1),
  status: z.enum(['ready', 'blocked', 'unsupported', 'unchecked']),
  message: z.string().min(1),
  retryable: z.boolean(),
}).strict();
export type ReadinessCheck = z.infer<typeof ReadinessCheck>;

/** Logical references only. Secrets and resolved provider credentials are not configuration. */
export const EnvironmentDefinition = z.object({
  schemaVersion: z.literal(1),
  environmentId: Identifier,
  version: z.number().int().positive(),
  executor: z.enum(['local', 'cloud']),
  profileVersion: Version,
  modelRouteRef: Identifier,
  capabilities: z.array(AgentCapability),
  dependencyPolicy: z.enum(['none', 'approved_commands']),
  protectedPaths: z.array(z.string().min(1)),
}).strict();
export type EnvironmentDefinition = z.infer<typeof EnvironmentDefinition>;

export const RuntimeBinding = z.object({
  employeeId: Identifier,
  revisionId: Identifier,
  bundlePath: z.string().min(1),
  bundleHash: ContentHash,
  environmentVersion: z.string().min(1).optional(),
  profileVersion: z.string().min(1).optional(),
}).strict();
export type RuntimeBinding = z.infer<typeof RuntimeBinding>;

export const RuntimeLoadReceipt = z.object({
  engineVersion: z.string().min(1),
  profile: z.string().min(1),
  profileHash: ContentHash,
  revisionId: Identifier,
  bundleHash: ContentHash,
  presetId: z.string().min(1),
  promptHash: ContentHash,
  skillManifestHash: ContentHash,
  skills: z.array(z.object({ id: Identifier, sha256: ContentHash }).strict()),
  effectiveTools: z.array(z.string().min(1)),
  sessionId: z.string().min(1),
  resumed: z.boolean(),
  loadedAt: z.string().datetime(),
  sandbox: z.enum(['macos-seatbelt', 'linux-bwrap', 'unavailable']),
  simulated: z.boolean().optional(),
  verification: z.enum(['loaded', 'model_input']).default('loaded'),
}).strict();
export type RuntimeLoadReceipt = z.infer<typeof RuntimeLoadReceipt>;

/** Code-enforced intersection; prompt/Skill text cannot grant a capability. */
export function intersectCapabilities(...ceilings: readonly (readonly AgentCapability[])[]): AgentCapability[] {
  if (ceilings.length === 0) return [];
  return AgentCapability.options.filter((capability) => ceilings.every((ceiling) => ceiling.includes(capability)));
}
