import { z } from 'zod';

const SessionListView = z.enum(['inbox', 'active', 'recent', 'all']);
export type SessionListView = z.infer<typeof SessionListView>;
export const DEFAULT_SESSION_PAGE_LIMIT = 30;

const Id = z.string().min(1).max(160);
const Cursor = z.object({ updatedAt: z.iso.datetime({ precision: 3 }), id: Id }).strict();

const Before = z.string().min(1).max(240).transform((value): unknown => {
  try { return JSON.parse(value); } catch { return undefined; }
}).pipe(Cursor);

export const SessionListQuery = z.object({
  view: SessionListView,
  employeeId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  before: Before.optional(),
});
export type SessionListQuery = z.infer<typeof SessionListQuery>;

export const SessionListMetadata = z.object({
  view: SessionListView,
  nextBefore: z.string().refine((value) => Before.safeParse(value).success).nullable().optional(),
});
export type SessionListPage<T> = z.infer<typeof SessionListMetadata> & { tasks: T[] };
