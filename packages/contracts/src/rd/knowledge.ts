import { z } from 'zod';
import { ContentHash } from './evidence';
import { canonicalJson, sha256 } from './hash';

/** Bounded retrieval budget shared by the adapter, snapshot and prompt injection. */
export const KNOWLEDGE_MAX_HITS = 6;
export const KNOWLEDGE_MAX_HIT_CHARS = 2_000;
export const KNOWLEDGE_MAX_TOTAL_CHARS = 8_000;

const KnowledgeBaseId = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/,
  'Knowledge base ID must be an opaque identifier');

/** Enterprise deployment policy. A project owner must still consent to external retrieval. */
export const ProjectKnowledgeBindings = z.record(z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/), KnowledgeBaseId);

/** Only the current project's permitted target is disclosed to its owner. */
export const ProjectKnowledgeAccess = z.object({
  configured: z.boolean(),
  knowledgeBaseId: KnowledgeBaseId.nullable(),
  revoked: z.boolean(),
}).strict();
export type ProjectKnowledgeAccess = z.infer<typeof ProjectKnowledgeAccess>;

const DisplayText = (max: number) => z.string().min(1).max(max).refine((value) =>
  ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
  'Expected display text without control characters');

/**
 * Project-level binding to an externally managed knowledge base. The server stores only
 * this non-secret selector; credentials and endpoint configuration remain in the process
 * environment and never enter the project row, browser or model prompt.
 */
export const KnowledgeBinding = z.object({
  provider: z.literal('agentkit'),
  knowledgeBaseId: KnowledgeBaseId,
  enabled: z.boolean(),
  externalContentAcknowledged: z.boolean(),
}).strict().refine((value) => !value.enabled || value.externalContentAcknowledged, {
  path: ['externalContentAcknowledged'],
  message: 'Enabling a knowledge base requires acknowledging external content transfer',
});
export type KnowledgeBinding = z.infer<typeof KnowledgeBinding>;

/** A null knowledgeBaseId unbinds; ack is mandatory when enabling or changing destination. */
export const UpdateProjectKnowledgeBody = z.object({
  expectedVersion: z.number().int().positive(),
  knowledgeBaseId: KnowledgeBaseId.nullable(),
  enabled: z.boolean(),
  acknowledgeExternalContent: z.literal(true).optional(),
}).strict().superRefine((value, context) => {
  if (value.knowledgeBaseId === null && value.enabled) {
    context.addIssue({ code: 'custom', path: ['enabled'], message: 'Cannot enable an unbound knowledge base' });
  }
});
export type UpdateProjectKnowledgeBody = z.infer<typeof UpdateProjectKnowledgeBody>;

export const KnowledgeSnapshotStatus = z.enum(['ready', 'empty', 'not_configured', 'disabled', 'unavailable']);
export type KnowledgeSnapshotStatus = z.infer<typeof KnowledgeSnapshotStatus>;
export const KnowledgeUnavailableReason = z.enum(['timeout', 'unauthorized', 'not_found', 'invalid_response', 'upstream', 'not_configured']);
export type KnowledgeUnavailableReason = z.infer<typeof KnowledgeUnavailableReason>;

/** One bounded retrieved chunk. The server recomputes contentHash; adapter input is never trusted for it. */
export const KnowledgeHit = z.object({
  knowledgeBaseId: KnowledgeBaseId,
  documentId: DisplayText(300),
  chunkId: DisplayText(300),
  title: DisplayText(300),
  sourceUri: DisplayText(2_000).optional(),
  locator: DisplayText(300).optional(),
  text: z.string().min(1).max(KNOWLEDGE_MAX_HIT_CHARS).refine((value) => !value.includes('\0'),
    'Knowledge text must not contain NUL'),
  contentHash: ContentHash,
  score: z.number().finite().nonnegative().optional(),
}).strict();
export type KnowledgeHit = z.infer<typeof KnowledgeHit>;

/** Independent of AgentKit availability. Never send project minutes to the external search service. */
export const MeetingKnowledge = z.strictObject({
  queryHash: ContentHash,
  hits: z.array(KnowledgeHit.extend({ documentId: z.uuid(), knowledgeBaseId: z.string().regex(/^project-meetings$/) })).min(1).max(3),
});

/**
 * An immutable, session-scoped retrieval result. `snapshotHash` covers the query, status and every
 * hit field except timestamps, so evidence can be reproduced and tampering is detectable.
 */
export const KnowledgeSnapshot = z.object({
  status: KnowledgeSnapshotStatus,
  provider: z.literal('agentkit').nullable(),
  knowledgeBaseId: KnowledgeBaseId.nullable(),
  query: z.string().max(4_000),
  queryHash: ContentHash,
  hits: z.array(KnowledgeHit).max(KNOWLEDGE_MAX_HITS),
  meetings: MeetingKnowledge.optional(),
  reason: KnowledgeUnavailableReason.optional(),
  snapshotHash: ContentHash,
  createdAt: z.string().datetime(),
}).strict().superRefine((value, context) => {
  const providerBound = value.provider !== null && value.knowledgeBaseId !== null;
  if (value.status === 'not_configured' && (value.provider !== null || value.knowledgeBaseId !== null)) {
    context.addIssue({ code: 'custom', path: ['status'], message: 'An unconfigured snapshot cannot name a knowledge base' });
  }
  if (['ready', 'empty', 'disabled', 'unavailable'].includes(value.status) && !providerBound) {
    context.addIssue({ code: 'custom', path: ['status'], message: 'Configured snapshot status requires a knowledge base' });
  }
  if (value.status === 'ready' && value.hits.length === 0) {
    context.addIssue({ code: 'custom', path: ['hits'], message: 'A ready snapshot must contain at least one hit' });
  }
  if (value.status !== 'ready' && value.hits.length !== 0) {
    context.addIssue({ code: 'custom', path: ['hits'], message: 'A non-ready snapshot must not contain hits' });
  }
  if (value.status === 'unavailable' && !value.reason) {
    context.addIssue({ code: 'custom', path: ['reason'], message: 'An unavailable snapshot requires a fixed reason' });
  }
  if (value.status !== 'unavailable' && value.reason !== undefined) {
    context.addIssue({ code: 'custom', path: ['reason'], message: 'Only an unavailable snapshot carries a failure reason' });
  }
  const combined = [...value.hits, ...(value.meetings?.hits ?? [])];
  if (combined.length > KNOWLEDGE_MAX_HITS || combined.reduce((total, hit) => total + hit.text.length, 0) > KNOWLEDGE_MAX_TOTAL_CHARS) {
    context.addIssue({ code: 'custom', path: ['hits'], message: 'Knowledge snapshot exceeds the total character budget' });
  }
  if (new Set(combined.map((hit) => `${hit.knowledgeBaseId}\u0000${hit.documentId}\u0000${hit.chunkId}`)).size !== combined.length) {
    context.addIssue({ code: 'custom', path: ['hits'], message: 'Knowledge hits must be unique by source chunk' });
  }
  if (value.snapshotHash !== knowledgeSnapshotHash(value)) {
    context.addIssue({ code: 'custom', path: ['snapshotHash'], message: 'Knowledge snapshot hash does not match its content' });
  }
});
export type KnowledgeSnapshot = z.infer<typeof KnowledgeSnapshot>;

export function knowledgeQueryHash(query: string): string {
  return sha256(query);
}

/** Hash only immutable retrieval facts, not the observation timestamp. */
export function knowledgeSnapshotHash(value: Pick<KnowledgeSnapshot,
  'status' | 'provider' | 'knowledgeBaseId' | 'query' | 'hits' | 'reason' | 'meetings'>): string {
  return sha256(canonicalJson({
    status: value.status,
    provider: value.provider,
    knowledgeBaseId: value.knowledgeBaseId,
    query: value.query,
    hits: value.hits,
    ...(value.meetings ? { meetings: value.meetings } : {}),
    reason: value.reason ?? null,
  }));
}

export function knowledgeHitHash(text: string): string {
  return sha256(text);
}

export function makeKnowledgeHit(input: Omit<KnowledgeHit, 'contentHash'>): KnowledgeHit {
  return KnowledgeHit.parse({ ...input, contentHash: knowledgeHitHash(input.text) });
}

export function makeKnowledgeSnapshot(input: Omit<KnowledgeSnapshot, 'snapshotHash'>): KnowledgeSnapshot {
  return KnowledgeSnapshot.parse({ ...input, snapshotHash: knowledgeSnapshotHash(input) });
}

export function verifyKnowledgeSnapshot(snapshot: KnowledgeSnapshot): boolean {
  return knowledgeSnapshotHash(snapshot) === snapshot.snapshotHash;
}
