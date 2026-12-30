import { z } from 'zod';
import { IntakeRepairPaths } from './intake';

export const ConnectorProvider = z.enum(['github', 'ezone', 'galaxy']);
export type ConnectorProvider = z.infer<typeof ConnectorProvider>;
const code = z.string().regex(/^[1-9]\d{0,15}$/);
const account = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/);
export const GalaxyScope = z.strictObject({
  spaceId: z.int().positive(),
  project: code,
  requirement: code,
  processorId: z.int().positive(),
  assignee: account,
});
export type GalaxyScope = z.infer<typeof GalaxyScope>;
const token = z
  .string()
  .trim()
  .regex(/^[!-~]{8,4096}$/);
export const ConnectorSecret = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('github'), token }),
  z.strictObject({ provider: z.literal('ezone'), token, username: account, company: account }),
  z.strictObject({
    provider: z.literal('galaxy'),
    token: z.string().regex(/^glx_[A-Za-z0-9_-]{12,256}$/),
    scope: GalaxyScope.optional(),
  }),
]);
export type ConnectorSecret = z.infer<typeof ConnectorSecret>;
// Legacy clients and private imports can still send the complete EzOne record.
export const ConnectorInput = z.union([ConnectorSecret, z.strictObject({ provider: z.literal('ezone'), token })]);
export type ConnectorInput = z.infer<typeof ConnectorInput>;
export type GitHubLogin =
  | { flow: 'web'; url: string }
  | { flow: 'device'; challenge: string; userCode: string; expiresAt: number; interval: number };
const version = z.uuid().nullable();
export const ConnectorCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('bind'), secret: ConnectorInput, version }),
  z.strictObject({ action: z.literal('github-login'), version }),
  z.strictObject({ action: z.literal('github-poll'), challenge: z.uuid() }),
  z.strictObject({ action: z.literal('github-cancel'), challenge: z.uuid() }),
  z.strictObject({ action: z.literal('prepare') }),
  z.strictObject({
    action: z.literal('sealed'),
    challenge: z.uuid(),
    publicKey: z.string().length(44).base64(),
    nonce: z.string().length(32).base64(),
    box: z.string().min(24).max(16384).base64(),
  }),
  z.strictObject({ action: z.literal('import'), provider: ConnectorProvider, version }),
  z.strictObject({ action: z.literal('test'), provider: ConnectorProvider, version: z.uuid() }),
  z.strictObject({ action: z.literal('remove'), provider: ConnectorProvider, version: z.uuid() }),
  z.strictObject({
    action: z.literal('create'),
    background: z.literal(true).optional(),
    provider: ConnectorProvider.exclude(['galaxy']),
    version: z.uuid(),
    repository: z.string().trim().min(3).max(512),
    name: z.string().trim().min(1).max(80).optional(),
    baseBranch: z
      .string()
      .trim()
      .regex(/^[\w][\w./-]{0,118}$/)
      .refine((v) => !v.includes('..'))
      .optional(),
  }),
]);
export type ConnectorCommand = z.infer<typeof ConnectorCommand>;
const grant = { version, credential: z.uuid(), days: z.int().min(1).max(90) };
export const DelegationCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('repository'), ...grant, publish: z.boolean() }),
  z.strictObject({
    action: z.literal('galaxy'),
    ...grant,
    scope: GalaxyScope,
    repairPaths: IntakeRepairPaths.optional(),
    review: z.boolean(),
  }),
  z.strictObject({ action: z.literal('revoke'), provider: ConnectorProvider, version: z.uuid() }),
  z.strictObject({ action: z.literal('verify') }),
]);
export type DelegationCommand = z.infer<typeof DelegationCommand>;
export interface MyConnector {
  provider: ConnectorProvider;
  origin: string;
  importReady: boolean;
  githubLogin?: GitHubLogin['flow'];
  bound: null | {
    version: string;
    account: string;
    verifiedAt: string;
    oauth?: boolean;
    reauthorize?: boolean;
    scope?: GalaxyScope;
    projects: string[];
  };
}
export interface ConnectorChallenge {
  challenge: string;
  publicKey: string;
}
export type CheckoutProgress = { key: string; phase: 'checking' | 'downloading' | 'retrying' | 'cached' | 'verifying' };
export interface ConnectorsView {
  sealedBinding?: boolean;
  checkout?: CheckoutProgress;
  secure: boolean;
  connectors: MyConnector[];
}
export interface ProjectDelegations {
  repository?: { provider: 'ezone' | 'github'; name: string; base: string };
  grants: {
    provider: ConnectorProvider;
    version: string;
    owner: string;
    expiresAt: string;
    publish: boolean;
    scope?: GalaxyScope;
    repairPaths?: string[];
  }[];
  intakeManaged: boolean;
}
