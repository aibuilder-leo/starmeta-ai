import { z } from 'zod';
import { FirstProjectOwner } from './project-directory';

const connection = z.object({
  repository: z.string().trim().min(1).max(400),
  name: z.string().trim().min(1).max(80).optional(),
  baseBranch: z.string().trim().min(1).max(120).optional(),
  firstOwner: FirstProjectOwner.optional(),
}).strict();

const token = z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/);

export const RepositoryTokenConnection = z.discriminatedUnion('source', [
  connection.extend({ source: z.literal('github-token'), token }),
  connection.extend({ source: z.literal('ezone-token'), token, username: z.string().trim().min(1).max(160).regex(/^[^:\r\n]+$/) }),
]);
export type RepositoryTokenConnection = z.infer<typeof RepositoryTokenConnection>;

export const GithubAppConnection = connection.extend({ source: z.literal('github-app') });
export type GithubAppConnection = z.infer<typeof GithubAppConnection>;

export interface RepositoryConnectionOptions {
  githubToken: boolean;
  githubApp: { repository: string } | null;
  ezoneOrigin: string | null;
  secureOrigin: boolean;
}

export interface RepositoryConnectionView {
  checkoutOnly?: boolean;
  source: 'github-token' | 'github-app' | 'ezone-token';
  repository: string;
  url: string;
  github: {
    enabled: boolean;
    webhookConfigured: boolean;
    checkedAt: string | null;
    pollFailed: boolean;
    events: Array<{ kind: 'issue' | 'pull_request'; number: number; title: string; actor: string; receivedAt: string; url: string }>;
  } | null;
}
