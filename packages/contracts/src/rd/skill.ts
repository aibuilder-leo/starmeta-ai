import { z } from 'zod';
import { SkillManifest } from './configuration';
import { RepositoryPath } from './evidence';
import { canonicalJson, sha256 } from './hash';

export const SKILL_ALLOWED_EXTENSIONS = ['.md', '.txt', '.json', '.yaml', '.yml'] as const;
export function isAllowedSkillFile(path: string): boolean {
  if (!RepositoryPath.safeParse(path).success) return false;
  const basename = path.split('/').at(-1) ?? '';
  if (basename.startsWith('.')) return false;
  const extension = basename.slice(basename.lastIndexOf('.')).toLowerCase();
  return basename.includes('.') && (SKILL_ALLOWED_EXTENSIONS as readonly string[]).includes(extension);
}
export const SkillPackage = z.object({
  manifest: SkillManifest,
  signature: z.object({ keyId: z.string().min(1).max(100), algorithm: z.literal('ed25519'), value: z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/).min(1) }).strict(),
  publishedAt: z.string().datetime(), category: z.enum(['bug_fix', 'tests', 'dependency_upgrade', 'code_review', 'ci_triage', 'other']),
  summary: z.string().min(1).max(300),
}).strict().superRefine((value, ctx) => {
  if (!isAllowedSkillFile(value.manifest.entrypoint)) ctx.addIssue({ code: 'custom', path: ['manifest', 'entrypoint'], message: 'Disallowed skill file' });
  value.manifest.files.forEach((file, index) => {
    if (!isAllowedSkillFile(file)) ctx.addIssue({ code: 'custom', path: ['manifest', 'files', index], message: 'Disallowed skill file' });
  });
  if (value.manifest.requestedTools.length) ctx.addIssue({ code: 'custom', path: ['manifest', 'requestedTools'], message: 'Tools are not supported' });
});
export type SkillPackage = z.infer<typeof SkillPackage>;
export const SkillCatalogEntry = z.object({
  package: SkillPackage, valid: z.boolean(), reason: z.string().optional(),
}).strict();
export type SkillCatalogEntry = z.infer<typeof SkillCatalogEntry>;
export const SkillCatalogIndex = z.object({
  schemaVersion: z.literal(1), keyId: z.string().min(1).max(100), packages: z.array(SkillPackage),
}).strict();
export type SkillCatalogIndex = z.infer<typeof SkillCatalogIndex>;
export const LocalSkillDraft = z.object({
  skillId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
  title: z.string().min(1).max(120), summary: z.string().min(1).max(300),
  category: z.enum(['bug_fix', 'tests', 'dependency_upgrade', 'code_review', 'ci_triage', 'other']),
  content: z.string().min(1).max(8000), sourceSessionId: z.string().min(1),
}).strict();
export type LocalSkillDraft = z.infer<typeof LocalSkillDraft>;
export function skillSigningPayload(pkg: SkillPackage): string {
  const { manifest, publishedAt, category, summary } = pkg;
  return canonicalJson({ manifest, publishedAt, category, summary });
}
export const SkillInstallScope = z.enum(['global', 'project', 'engineer_config']);
export type SkillInstallScope = z.infer<typeof SkillInstallScope>;
export const InstallSkillBody = z.object({
  requestId: z.string().min(1), skillId: z.string().min(1), version: z.string().min(1),
  scope: SkillInstallScope, scopeRef: z.string().min(1).optional(),
}).strict().refine((value) => value.scope === 'global' || Boolean(value.scopeRef), { path: ['scopeRef'], message: 'Scope reference required' });
export type InstallSkillBody = z.infer<typeof InstallSkillBody>;
export function skillSetHash(installs: { skillId: string; version: string; contentHash: string }[]): string {
  return sha256(canonicalJson([...installs].sort((a, b) => a.skillId.localeCompare(b.skillId) || a.version.localeCompare(b.version) || a.contentHash.localeCompare(b.contentHash))));
}
