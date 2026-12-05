import { z } from 'zod';

const instant = z.iso.datetime({ offset: true });
const rowId = z.number().int().positive();
const cursor = z.strictObject({ id: rowId, until: instant.optional() });
const encodedCursor = z.string().min(1).max(256).transform((value): unknown => {
  try { return JSON.parse(value); } catch { return undefined; }
}).pipe(cursor);

// A date bounds the first page. Subsequent cursors retain it while advancing by the unique audit ID.
const before = z.union([instant.transform((until) => ({ until })), encodedCursor]);
export const AuditQuery = z.strictObject({
  taskId: z.string().min(1).max(160).optional(),
  action: z.string().trim().min(1).max(160).optional(),
  since: instant.optional(),
  before: before.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).refine(({ since, before: end }) => !since || !end?.until || Date.parse(since) < Date.parse(end.until), { path: ['before'] });
export type AuditQuery = z.infer<typeof AuditQuery>;

const auditItem = z.object({
  id: rowId, at: instant, action: z.string(), summary: z.string(),
  task_id: z.string().nullable().optional(), employee_id: z.string().nullable().optional(),
  projectId: z.string().optional(), actorKind: z.string().optional(),
  actorId: z.string().nullable().optional(), traceId: z.string().nullable().optional(),
});
export const AuditPage = z.object({
  items: z.array(auditItem),
  nextBefore: z.string().refine((value) => encodedCursor.safeParse(value).success).nullable().default(null),
});
export type AuditPage = z.infer<typeof AuditPage>;
