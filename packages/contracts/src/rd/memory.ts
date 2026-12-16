import { z } from 'zod';
import { ErrorCodes, RdError } from './errors';
import { canonicalJson, sha256 } from './hash';
import { MemoryStates, type MemoryState } from './states';
export { MemoryStates, type MemoryState } from './states';

/** Deployment approval is project-specific. No conversation history is sent. */
export const AgentkitMemoryBindings = z.record(z.string().min(1).max(200), z.strictObject({
  collectionId: z.uuid(),
  namespace: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  sendConfirmed: z.literal(true),
  sendTaskGoals: z.literal(true),
}));
export type AgentkitMemoryBindings = z.infer<typeof AgentkitMemoryBindings>;

export const GrowthDecisionReceipt = z.strictObject({
  id: z.string().min(1), version: z.number().int().positive(), revision: z.number().int().positive(),
  state: z.enum(MemoryStates),
  // Receipt acknowledges extraction submission only. A remote purge is never inferred.
  agentkit: z.enum(['pending', 'submitted', 'removal_requested', 'unverified']).optional(),
});
export type GrowthDecisionReceipt = z.infer<typeof GrowthDecisionReceipt>;

export const MemoryScope = z.enum(['global', 'project', 'employee']);
export type MemoryScope = z.infer<typeof MemoryScope>;
export function transitionMemory(from: MemoryState, event: 'confirm' | 'forget' | 'restore' | 'purge'): MemoryState {
  if (event === 'purge' && from !== 'purged') return 'purged';
  if (event === 'confirm' && from === 'proposed') return 'active';
  if (event === 'forget' && (from === 'active' || from === 'proposed')) return 'forgotten';
  if (event === 'restore' && from === 'forgotten') return 'active';
  throw new RdError(ErrorCodes.illegal_transition, 'Invalid memory transition');
}
/** 缺省为确认后生效；只有显式 false 才直接生效（OQ-RD11、L-Q5）。 */
export function initialMemoryState(settings: { memory?: { requireConfirm?: boolean } } | undefined): 'proposed' | 'active' {
  return settings?.memory?.requireConfirm === false ? 'active' : 'proposed';
}
export const MemorySourceKind = z.enum(['session_correction', 'review_comment', 'session_summary', 'manual']);
export type MemorySourceKind = z.infer<typeof MemorySourceKind>;
export const MemoryRecord = z.object({
  id: z.string().min(1), scope: MemoryScope, scopeRef: z.string().min(1).nullable(),
  text: z.string().max(500), state: z.enum(MemoryStates), revision: z.number().int().positive(),
  version: z.number().int().positive().optional(), purgePending: z.boolean().optional(),
  source: z.object({ kind: MemorySourceKind, sessionId: z.string().min(1).optional(), quote: z.string().max(500).optional() }).strict(),
  createdAt: z.string().datetime(), updatedAt: z.string().datetime(), useCount: z.number().int().nonnegative(), lastUsedAt: z.string().datetime().nullable(),
}).strict().refine((value) => value.scope === 'global' ? value.scopeRef === null : value.scopeRef !== null, { path: ['scopeRef'], message: 'Scope reference must match scope' })
  .refine((value) => value.state === 'purged' ? value.text === '' : value.text.length > 0, { path: ['text'], message: 'Invalid memory text' });
export type MemoryRecord = z.infer<typeof MemoryRecord>;
export const CreateMemoryBody = z.object({
  requestId: z.string().min(1), scope: MemoryScope, scopeRef: z.string().min(1).optional(), text: z.string().min(1).max(500),
}).strict().refine((value) => value.scope === 'global' ? !value.scopeRef : Boolean(value.scopeRef), { path: ['scopeRef'], message: 'Scope reference must match scope' });
export type CreateMemoryBody = z.infer<typeof CreateMemoryBody>;
export const ConfirmMemoryBody = z.object({ expectedVersion: z.number().int().positive() }).strict();
export type ConfirmMemoryBody = z.infer<typeof ConfirmMemoryBody>;
export const CorrectMemoryBody = z.object({
  expectedVersion: z.number().int().positive(), text: z.string().min(1).max(500), scope: MemoryScope.optional(), scopeRef: z.string().min(1).nullable().optional(),
}).strict();
export type CorrectMemoryBody = z.infer<typeof CorrectMemoryBody>;
export const ForgetMemoryBody = z.object({ expectedVersion: z.number().int().positive(), purge: z.boolean().default(false) }).strict();
export const RestoreMemoryBody = z.object({ expectedVersion: z.number().int().positive() }).strict();
export function selectMemories(candidates: MemoryRecord[], ctx: { projectId: string; employeeId: string }, limits = { maxCount: 20, maxChars: 4000 }): MemoryRecord[] {
  const priority: Record<MemoryScope, number> = { employee: 0, project: 1, global: 2 };
  const sorted = candidates.filter((item) => item.state === 'active' &&
    (item.scope === 'global' || (item.scope === 'project' && item.scopeRef === ctx.projectId) || (item.scope === 'employee' && item.scopeRef === ctx.employeeId)))
    .sort((a, b) => priority[a.scope] - priority[b.scope] || b.useCount - a.useCount || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const selected: MemoryRecord[] = [];
  let chars = 0;
  for (const item of sorted) {
    if (selected.length >= limits.maxCount) break;
    if (chars + item.text.length > limits.maxChars) continue;
    selected.push(item); chars += item.text.length;
  }
  return selected;
}
export function memorySetHash(selected: ReadonlyArray<Pick<MemoryRecord, 'id' | 'revision'>>): string {
  return sha256(canonicalJson(selected.map(({ id, revision }) => ({ id, revision })).sort((a, b) => a.id.localeCompare(b.id))));
}
export const MemoryExport = z.object({
  schemaVersion: z.literal(1), exportedAt: z.string().datetime(), scope: MemoryScope.optional(), items: z.array(MemoryRecord),
}).strict().refine((value) => value.items.every((item) => item.state !== 'purged'), { path: ['items'], message: 'Purged memories cannot be exported' });
export type MemoryExport = z.infer<typeof MemoryExport>;
export function memoryToMarkdown(items: MemoryRecord[]): string {
  return MemoryScope.options.map((scope) => {
    const scoped = items.filter((item) => item.scope === scope && item.state !== 'purged');
    return scoped.length ? `## ${scope}\n\n${scoped.map((item) => `- ${item.text} (${item.source.kind})`).join('\n')}` : '';
  }).filter(Boolean).join('\n\n');
}

/** Project-visible links for one active revision only. A recorded use means
 * inclusion in a task snapshot, with no assertion about causal influence. */
const ProjectMemoryTask = z.strictObject({
  taskId: z.string().min(1).max(128), publicNumber: z.string().min(1).max(64),
  employeeId: z.string().min(1).max(128), title: z.string().min(1).max(200),
});
export const ProjectMemoryTrail = z.strictObject({
  memoryId: z.string().min(1).max(128), revision: z.number().int().positive(),
  source: ProjectMemoryTask, recent: z.array(ProjectMemoryTask).max(5),
}).refine(row => !row.recent.some(t=>t.taskId===row.source.taskId)
  && new Set(row.recent.map(t=>t.taskId)).size===row.recent.length, 'Memory trail must contain distinct tasks');
export type ProjectMemoryTrail = z.infer<typeof ProjectMemoryTrail>;
