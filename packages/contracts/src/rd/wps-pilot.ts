import { z } from 'zod';
import { AttentionKind } from './p1';
import { P1IntegrationId as id } from './p1-integrations';

// Only the authenticated WPS transport supplies this normalized event.
export const WpsRobotMessage = z.strictObject({
  companyId: id, senderId: id, messageId: id, chatId: id,
  chatType: z.enum(['p2p', 'group']),
  sendTime: z.number().int().positive(),
  text: z.string().trim().min(1).max(5000),
});
export type WpsRobotMessage = z.infer<typeof WpsRobotMessage>;

export const WpsTurn = WpsRobotMessage.pick({ chatId: true, chatType: true, text: true }).extend({
  projectId: id, requestId: id, bindingKey: id,
});
export type WpsTurn = z.infer<typeof WpsTurn>;
export const WpsReply = z.strictObject({ target: z.enum(['user', 'chat']), text: z.string().trim().min(1).max(5000) });
export type WpsReply = z.infer<typeof WpsReply>;

export const WpsNotification = z.strictObject({
  taskId: id, userId: id, projectId: id, since: z.iso.datetime(),
  kind: z.enum([...AttentionKind.options, 'done', 'partial', 'cancelled']),
});
export type WpsNotification = z.infer<typeof WpsNotification>;

// Each installation is scoped to one project. Empty groups means private messages only.
export const WpsPilot = z.strictObject({
  projectId: id, users: z.array(z.strictObject({ userId: id, wpsUserId: id })).length(2),
  groups: z.array(id).max(10),
  // Only enable for a tenant whose managed WPS external IDs are its corporate email usernames.
  externalIdEmailDomain: z.hostname().optional(),
}).refine(({ users: [a, b] }) => !!a && !!b && a.userId !== b.userId && a.wpsUserId !== b.wpsUserId);
export type WpsPilot = z.infer<typeof WpsPilot>;

// Private mutually authenticated gateway protocol. No arbitrary API forwarding.
export const WpsGatewayRpc = {
  pull: {
    input: z.strictObject({}),
    output: z.strictObject({ companyId: id, connected: z.boolean(), message: WpsRobotMessage.nullable() }),
  },
  ack: {
    input: WpsRobotMessage.pick({ messageId: true, chatId: true }),
    output: z.strictObject({ ok: z.literal(true) }),
  },
  send: { input: WpsReply.extend({ id }), output: z.strictObject({ messageId: id }) },
  user: {
    input: z.strictObject({ userId: id }),
    output: z.strictObject({ email: z.email().nullable(), active: z.boolean(), externalIdHash: z.string().regex(/^[0-9a-f]{64}$/).optional() }),
  },
};
