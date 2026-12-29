import { z } from 'zod';

/** Match the raw address before URL normalization can hide a dot segment or userinfo. */
export function personalRepositoryAddress(input: string, ezoneOrigin: string | null) {
  const raw = input.trim();
  if (raw.length > 400 || !/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/[a-z0-9_./-]+$/i.test(raw)) return;
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if (raw.toLowerCase() !== url.origin + url.pathname.toLowerCase()) return;
  const provider = url.origin === 'https://github.com' ? 'github' : url.origin === ezoneOrigin ? 'ezone' : undefined;
  if (!provider) return;
  const parts = url.pathname.slice(1).replace(/\/$/, '').replace(/\.git$/, '').split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || p.startsWith('-') || p.endsWith('.git')
    || /^(?:github_pat_|gh[pousr]_|glpat-|xox[baprs]-|sk-[a-z0-9]{12})/i.test(p))) return;
  if (provider === 'github') {
    if (parts.length !== 2 || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(parts[0]!) || parts[1]!.length > 100) return;
  } else if (parts.length < 3 || parts.length > 16) return;
  const repository = parts.join('/');
  return { provider, repository, url: url.origin + '/' + repository } as const;
}

export const PersonalRepositoryInput = z.strictObject({ url: z.string().trim().min(1).max(400) });
export const PersonalRepositoryDraft = z.strictObject({
  id: z.uuid(), url: z.string().max(400), provider: z.enum(['github', 'ezone']), createdAt: z.iso.datetime(),
});
export type PersonalRepositoryDraft = z.infer<typeof PersonalRepositoryDraft>;
export const PendingRepository = PersonalRepositoryDraft.extend({
  authorization: z.enum(['https_required', 'unavailable', 'verified_email_required', 'github']),
});
export type PendingRepository = z.infer<typeof PendingRepository>;
export const PersonalRepositoryList = z.strictObject({ pending: z.array(PendingRepository) });
export type PersonalRepositoryPolicy = { connectors?: boolean; ezoneOrigin: string | null; secureOrigin: boolean };

export const PersonalProjectName = z.string().trim().min(1).max(64)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._()·（）-]*$/u)
  .refine(name => !/(?:github_pat_|gh[pousr]_|glpat-|xox[baprs]-|sk-[a-z0-9]{12}|bearer )/i.test(name));
export const PersonalProjectInput = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('new'), name: PersonalProjectName }),
  z.strictObject({ source: z.literal('public-github'), url: z.string().trim().max(400)
    .refine(value => personalRepositoryAddress(value, null)?.provider === 'github') }),
]);
export type PersonalProjectInput = z.infer<typeof PersonalProjectInput>;
export const PersonalProjectResult = z.strictObject({ project: z.strictObject({
  id: z.string().min(1).max(120), name: z.string().min(1).max(80),
}) });
