import { z } from 'zod';
import { ChatId } from './chat';

const UserId = z.string().min(1).max(160);

export const HandoffMarkdown = z.string().trim()
  .transform(value => value.replace(/^\x60{3}(?:markdown|md)\s*\n([\s\S]*?)\n\x60{3}$/i, '$1').trim())
  .pipe(z.string().min(1).max(24_000));

export const SendHandoff = z.strictObject({
  requestId: z.uuid(),
  recipientId: UserId,
  expectedResponsibleId: UserId.nullable(),
  chatId: ChatId,
  turnId: z.uuid(),
});
export type SendHandoff = z.infer<typeof SendHandoff>;

export const DecideHandoff = z.strictObject({ decision: z.enum(['accept', 'withdraw']) });
export type DecideHandoff = z.infer<typeof DecideHandoff>;

const HandoffPerson = z.strictObject({ userId: UserId, displayName: z.string() });
export const WorkHandoff = z.strictObject({
  id: z.uuid(),
  sender: HandoffPerson,
  recipient: HandoffPerson,
  state: z.enum(['pending', 'accepted', 'withdrawn']),
  markdown: HandoffMarkdown,
  createdAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
  canAccept: z.boolean(),
  canWithdraw: z.boolean(),
});
export type WorkHandoff = z.infer<typeof WorkHandoff>;

export const WorkHandoffs = z.strictObject({
  responsible: HandoffPerson.nullable(),
  canDraft: z.boolean(),
  candidates: z.array(HandoffPerson),
  handoffs: z.array(WorkHandoff),
});
export type WorkHandoffs = z.infer<typeof WorkHandoffs>;

export const HandoffInboxItem = z.strictObject({
  taskId: z.string().min(1),
  projectId: z.string().min(1).optional(),
  handoffId: z.string().min(1).optional(),
  publicNumber: z.string().min(1),
  title: z.string(),
  sender: HandoffPerson,
  createdAt: z.iso.datetime(),
});
export type HandoffInboxItem = z.infer<typeof HandoffInboxItem>;
