import { z } from 'zod';
import { AttentionKind } from './p1';
import { P1IntegrationId as id } from './p1-integrations';

// Only the authenticated WPS transport supplies this normalized event.
export const WpsRobotMessage = z.strictObject({
  companyId: id, senderId: id, messageId: id, chatId: id,
  chatType: z.enum(['p2p', 'group']),
  sendTime: z.number().int().positive(),
  quoteMsgId: id.optional(),
  text: z.string().trim().min(1).max(5000),
});
export type WpsRobotMessage = z.infer<typeof WpsRobotMessage>;

export const WpsTurn = WpsRobotMessage.pick({ chatId: true, chatType: true, text: true, quoteMsgId: true }).extend({
  projectId: id, requestId: id, bindingKey: id, sourceMessageId: id.optional(),
});
export type WpsTurn = z.infer<typeof WpsTurn>;
export const WpsReply = z.strictObject({ target: z.enum(['user', 'chat']), text: z.string().trim().min(1).max(5000),
  /** A private confirmation can publish a safe status summary back to its originating WPS group. */
  targetId: id.optional(), replyTo: id.optional() });
export type WpsReply = z.infer<typeof WpsReply>;

export const WpsNotification = z.strictObject({
  taskId: id, userId: id, projectId: id, since: z.iso.datetime(),
  kind: z.enum([...AttentionKind.options, 'done', 'partial', 'cancelled']),
});
export type WpsNotification = z.infer<typeof WpsNotification>;

// Each installation is scoped to one project. Empty groups means private messages only.
export const WpsPilot = z.strictObject({
  // The original pilot was deliberately limited to two users and ten groups.
  // Production projects can have a larger team. Keep a generous safety bound
  // for malformed deployment configuration while allowing the configured team
  // and group set to grow without a code change.
  projectId: id, users: z.array(z.strictObject({ userId: id, wpsUserId: id })).min(1).max(100),
  groups: z.array(id).max(100),
  // Only enable for a tenant whose managed WPS external IDs are its corporate email usernames.
  externalIdEmailDomain: z.hostname().optional(),
}).superRefine(({ users, groups }, ctx) => {
  if (new Set(users.map(user => user.userId)).size !== users.length ||
      new Set(users.map(user => user.wpsUserId)).size !== users.length) {
    ctx.addIssue({ code: 'custom', path: ['users'], message: 'WPS pilot users must be distinct' });
  }
  if (new Set(groups).size !== groups.length) {
    ctx.addIssue({ code: 'custom', path: ['groups'], message: 'WPS pilot groups must be unique' });
  }
});
export type WpsPilot = z.infer<typeof WpsPilot>;

// The webview never asserts a user, tenant, return URL or OAuth client.
export const WpsWebStart = z.strictObject({ appId: id, challenge: z.string().regex(/^[\w-]{43}$/) });
export const WpsWebCode = z.strictObject({ code: z.string().min(1).max(2048).regex(/^[!-~]+$/) });
export const WpsWebLogin = WpsWebCode.extend({ challenge: WpsWebStart.shape.challenge });
export const WpsWebSession = z.strictObject({ ok: z.literal(true) });
export type WpsWebLogin = z.infer<typeof WpsWebLogin>;

// Private mutually authenticated gateway protocol. No arbitrary API forwarding.
export const WpsGatewayRpc = {
  login: {
    input: WpsWebCode,
    output: z.strictObject({ companyId: id, wpsUserId: id, expiresIn: z.number().int().positive() }),
  },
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

const QUESTION_START = /^(?:请问|咨询一下|为什么|为啥|怎么|如何|怎样|是否|能否|有没有|是不是|哪|什么|谁|多少|几)/u;
const QUESTION_END = /(?:[?？]|吗|呢|么)[。！!\s]*$/u;
const REQUEST_WORDS = /帮我|帮忙|麻烦|派活|安排|需要|实现|新增|增加|添加|加个|加一|修复|修一|修改|改成|改为|改一|重构|开发|上线到|发布到|部署到|删除|优化|补测试|补一/u;

/**
 * 群里 @ 员工的消息是提问还是派活。只认明显的提问：以疑问词开头或以问号、疑问语气结尾，
 * 且不含派活类词语；拿不准时按派活处理，仍要本人确认后才会开工。
 */
export function wpsMentionIntent(text: string): 'question' | 'request' {
  const value = text.trim();
  if (!value || REQUEST_WORDS.test(value)) return 'request';
  return QUESTION_START.test(value) || QUESTION_END.test(value) ? 'question' : 'request';
}
