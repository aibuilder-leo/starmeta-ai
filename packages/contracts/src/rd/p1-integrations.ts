import { z } from 'zod';

export const P1IntegrationId = z.string().min(1).max(160).regex(/^[A-Za-z0-9._:@+=~/-]+$/)
  .refine((value) => !value.includes('://'), 'Expected a registered identifier');
export const P1CodeHostProvider = z.enum(['github', 'gitlab']);
const expectedVersion = z.number().int().nonnegative();
const boundVersion = z.number().int().positive();
const checkedAt = z.iso.datetime().optional();

export const P1IntegrationDeleteInput = z.strictObject({ expectedVersion });
export type P1IntegrationDeleteInput = z.infer<typeof P1IntegrationDeleteInput>;

export const P1CodeHostBindingInput = P1IntegrationDeleteInput.extend({
  provider: P1CodeHostProvider, connectionRef: P1IntegrationId, externalRepositoryId: P1IntegrationId,
});
export type P1CodeHostBindingInput = z.infer<typeof P1CodeHostBindingInput>;

export const P1WpsBindingInput = P1IntegrationDeleteInput.extend({ connectionRef: P1IntegrationId });
export type P1WpsBindingInput = z.infer<typeof P1WpsBindingInput>;

export const P1WpsMemberBindingInput = P1IntegrationDeleteInput.extend({ wpsUserId: P1IntegrationId });
export type P1WpsMemberBindingInput = z.infer<typeof P1WpsMemberBindingInput>;

export const P1IntegrationCatalogItem = z.object({
  connectionRef: P1IntegrationId,
  type: z.enum(['github', 'gitlab', 'wps']),
  label: z.string().trim().min(1).max(120).refine((value) => !value.includes('://') &&
    Array.from(value).every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)),
});
export type P1IntegrationCatalogItem = z.infer<typeof P1IntegrationCatalogItem>;
export const P1IntegrationCatalogView = z.object({ connections: z.array(P1IntegrationCatalogItem).max(100) });
export type P1IntegrationCatalogView = z.infer<typeof P1IntegrationCatalogView>;

const unconfigured = z.object({ state: z.literal('unconfigured'), version: z.literal(0) });
const disabled = z.object({ state: z.literal('disabled'), version: boundVersion });
export const P1CodeHostBindingView = z.discriminatedUnion('state', [unconfigured, disabled, z.object({
  state: z.literal('ready'), version: boundVersion, checkedAt,
  provider: P1CodeHostProvider, connectionRef: P1IntegrationId, externalRepositoryId: P1IntegrationId,
})]);
export type P1CodeHostBindingView = z.infer<typeof P1CodeHostBindingView>;

export const P1WpsBindingView = z.discriminatedUnion('state', [unconfigured, disabled, z.object({
  state: z.literal('ready'), version: boundVersion, checkedAt, connectionRef: P1IntegrationId, tenantId: P1IntegrationId,
})]);
export type P1WpsBindingView = z.infer<typeof P1WpsBindingView>;

export const P1WpsMemberBindingView = z.discriminatedUnion('state', [unconfigured, disabled, z.object({
  state: z.literal('verified'), version: boundVersion, checkedAt, userId: P1IntegrationId, tenantId: P1IntegrationId, wpsUserId: P1IntegrationId,
})]);
export type P1WpsMemberBindingView = z.infer<typeof P1WpsMemberBindingView>;

export type P1IntegrationBindingView = P1CodeHostBindingView | P1WpsBindingView | P1WpsMemberBindingView;
