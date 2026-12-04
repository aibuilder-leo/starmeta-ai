import { z } from 'zod';

const ReviewProvider = z.enum(['github', 'gitlab']);
type Provider = z.infer<typeof ReviewProvider>;

function validRepository(path: string, provider: Provider): boolean {
  const parts = path.split('/');
  return parts.length >= 2 && (provider !== 'github' || parts.length === 2) &&
    parts.every(part => /^[A-Za-z0-9_.-]+$/u.test(part) && part !== '.' && part !== '..');
}

export const ReviewTarget = z.strictObject({
  provider: ReviewProvider, repository: z.string(), iid: z.number().int().positive(),
}).refine(target => validRepository(target.repository, target.provider), {
  path: ['repository'], message: 'Expected a repository path for the selected code host',
});
export type ReviewTarget = z.infer<typeof ReviewTarget>;

/** A registered repository path takes precedence over its display URL after a project is rebound. */
export function registeredReviewRepository(project: { remoteProjectRef?: string | null; displayHttpUrl?: string | null }, provider: Provider) {
  const display = project.displayHttpUrl;
  const url = display && URL.canParse(display) ? new URL(display) : undefined;
  const http = url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : undefined;
  const ref = project.remoteProjectRef?.trim();
  const path = ref && !(provider === 'gitlab' && /^\d+$/u.test(ref)) ? ref : http?.pathname;
  const repository = path?.replace(/^\/+|\/+$/gu, '').replace(/\.git$/u, '');
  return repository && validRepository(repository, provider) ? { repository, origin: http?.origin } : undefined;
}

export function matchesReviewRepository(target: ReviewTarget, repository: string): boolean {
  return target.provider === 'github' ? target.repository.toLowerCase() === repository.toLowerCase() : target.repository === repository;
}
