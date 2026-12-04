import { z } from 'zod';

const issuer = z.string().url().max(2048);
const userId = z.string().min(1).max(255);
export const OidcPrincipal = z.strictObject({ issuer, sub: z.string().min(1).max(255) });
export const FirstProjectOwner = z.union([OidcPrincipal, z.strictObject({ userId })]);
export type FirstProjectOwner = z.infer<typeof FirstProjectOwner>;

export const DirectoryQuery = z.strictObject({ query: z.string().trim().max(255).default('') });
export const DirectoryAccount = z.strictObject({ userId, displayName: z.string().min(1).max(320), issuer });
export type DirectoryAccount = z.infer<typeof DirectoryAccount>;
export const DirectoryAccounts = z.strictObject({ users: z.array(DirectoryAccount).max(20) });
