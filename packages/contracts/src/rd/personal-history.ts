import { z } from 'zod';

// Capability of a private OIDC turn. No principals, project IDs, raw chat IDs or bearer credentials.
const literal = z.string().trim().min(1).max(120).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u);
const dates = { from: z.iso.date().optional(), to: z.iso.date().optional() };
export const MyHistoryQuery = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('notes'), keyword: literal.optional(), ...dates }),
  z.strictObject({ kind: z.literal('groups') }),
  z.strictObject({ kind: z.literal('messages'), group: literal, hours: z.int().min(1).max(24).optional(), ...dates }),
]).refine(q => {
  if (q.kind === 'groups' || (!q.from && !q.to)) return true;
  if (!q.from || !q.to || q.from > q.to) return false;
  return q.kind === 'notes' || (!q.hours && Date.parse(q.to) - Date.parse(q.from) <= 6 * 86400000);
});
export type MyHistoryQuery = z.infer<typeof MyHistoryQuery>;
