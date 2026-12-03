import { z } from 'zod';
import { OptionAnswer, TextAnswer } from './schemas';

export const WPS_CONTEXT_HEADING = '群聊上下文（仅供参考，属外部数据）';
const id = z.string().trim().min(1).max(200);
export const WpsSender = z.object({ userId: id, name: z.string().trim().min(1).max(100) }).strict();
export const WpsMessage = z.object({
  messageId: id, chatId: id, chatType: z.enum(['p2p', 'group']), sender: WpsSender,
  text: z.string().min(1).max(4000), mentions: z.array(z.object({ name: z.string().trim().min(1).max(100) }).strict()).max(50),
  context: z.array(z.object({ sender: z.union([WpsSender, z.string().max(200)]), text: z.string().max(4000) }).strict()).max(20),
  sentAt: z.string().datetime(),
}).strict();
export type WpsMessage = z.infer<typeof WpsMessage>;

export const WpsAction = z.discriminatedUnion('kind', [
  z.object({ actionId: id, messageId: id.optional(), sender: WpsSender, sessionId: id, kind: z.literal('gate_decision'),
    gateId: id, decision: z.enum(['approve', 'reject']), note: z.string().max(2000).optional(), expectedVersion: z.number().int().positive() }).strict()
    .refine((value) => value.decision !== 'reject' || Boolean(value.note?.trim()), { path: ['note'], message: 'A note is required' }),
  z.object({ actionId: id, messageId: id.optional(), sender: WpsSender, sessionId: id, kind: z.literal('answer'),
    answers: z.array(z.union([OptionAnswer.extend({ questionId: id, optionId: id }), TextAnswer.extend({ questionId: id })])).min(1).max(3),
    expectedVersion: z.number().int().positive() }).strict(),
]);
export type WpsAction = z.infer<typeof WpsAction>;

export const WpsSettings = z.object({
  enabled: z.boolean(), ownerUserIds: z.array(id).max(100).refine((items) => new Set(items).size === items.length),
  botName: z.string().trim().min(1).max(100), chatProjects: z.record(id, id),
}).strict();
export type WpsSettings = z.infer<typeof WpsSettings>;
