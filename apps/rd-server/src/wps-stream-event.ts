import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';

const event = z.object({
  topic: z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/), operation: z.string().min(1).max(64),
  time: z.int().positive(), nonce: z.string().regex(/^[!-9;-~]{16,128}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/), encrypted_data: z.base64().min(1),
});
const identity = z.object({
  type: z.string(), id: z.string(), app_id: z.string().optional(), company_id: z.string().optional(),
}).passthrough();
const mention = z.object({ id: z.string(), type: z.string(), identity: identity.nullish() });
const textContent = z.object({ content: z.string(), type: z.string().optional() }).passthrough();
const payload = z.object({
  company_id: z.string(), app_id: z.string().optional(), send_time: z.int().positive(),
  sender: identity, chat: z.object({ id: z.string(), type: z.enum(['p2p', 'single', 'direct', 'group']) }),
  message: z.object({
    id: z.string(), type: z.enum(['text', 'rich_text']), mentions: z.array(mention).max(100).nullish(),
    quote_msg_id: z.string().optional(),
    content: z.object({
      text: z.union([z.string(), textContent]).optional(),
      rich_text: z.object({ elements: z.array(z.unknown()) }).optional(),
    }).passthrough(),
  }),
});

type Installation = { appId: string; companyId: string; botId?: string };
type Message = z.infer<typeof payload>['message'];
type Identity = z.infer<typeof identity>;
const ACTION_OPERATIONS = new Set(['action', 'card_action', 'click', 'card_click']);

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const pickString = (...values: unknown[]) => values.find(value => typeof value === 'string' && value.trim() !== '') as string | undefined;
const actionKey = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value.trim() || undefined;
  const item = record(value), nested = record(item.value);
  return pickString(item.key, item.action_key, item.name, item.value, nested.key, nested.action_key);
};
function isCardActionEvent(topic: string, operation: string) {
  return ACTION_OPERATIONS.has(operation.toLowerCase()) || (topic.toLowerCase().includes('card') && operation.toLowerCase() !== 'create');
}

// mentions[].id 是 <at> 的序号。机器人身份只来自结构化 identity，不能靠显示名或手写标签触发。
function isBot(id: Identity | null | undefined, app: Installation) {
  if (!id || !['sp', 'app', 'service_principal'].includes(id.type) ||
      (id.company_id && id.company_id !== app.companyId)) return false;
  // History can omit app_id and identify a mention by the tenant's service principal.
  if (id.app_id !== undefined) return id.app_id === app.appId;
  return id.id === app.appId || (id.type === 'sp' && id.company_id === app.companyId && id.id === app.botId);
}

const richElement = z.object({
  // WPS may add emoji, image, doc and other element types without changing the
  // event contract. Unknown non-text nodes are ignored while text siblings are
  // retained, so one attachment cannot erase the command body.
  type: z.string(),
  elements: z.array(z.unknown()).optional(),
  text_content: z.object({ content: z.string() }).passthrough().optional(),
  style_text_content: z.object({ text: z.string() }).passthrough().optional(),
  mention_content: z.object({ identity: identity.nullish(), text: z.string().optional(), alt_text: z.string().optional() }).passthrough().optional(),
  alt_text: z.string().optional(),
}).passthrough();

const atTag = /<at\b[^>]*\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>[\s\S]*?<\/at>/giu;

function stripBotTags(value: string, slots: ReadonlySet<string>) {
  return value.replace(atTag, (tag, doubleQuoted: string | undefined, singleQuoted: string | undefined, bare: string | undefined) =>
    slots.has(doubleQuoted ?? singleQuoted ?? bare ?? '') ? ' ' : tag);
}

// 协作客户端有时把 @ 和正文编码成 rich_text。只还原文本，忽略附件等非文本节点，保留同一消息中的正文。
function extractText(message: Message, app: Installation) {
  const slots = new Set(message.mentions?.filter(m => m.type === 'user' && isBot(m.identity, app)).map(m => m.id));
  let addressed = slots.size > 0;

  const value = message.content.text;
  const plain = typeof value === 'string' ? value : value?.content;
  const textBody = plain === undefined ? undefined : stripBotTags(plain, slots);

  const parts: string[] = [];
  function walk(elements: unknown[], depth: number): boolean {
    if (depth > 8) return false;
    for (const entry of elements) {
      const el = richElement.safeParse(entry).data;
      if (!el) continue;
      if (el.type === 'mention') {
        if (!el.mention_content) continue;
        if (isBot(el.mention_content.identity, app)) {
          addressed = true;
          parts.push(' ');
        } else if (el.mention_content.text || el.mention_content.alt_text) {
          parts.push(el.mention_content.text ?? el.mention_content.alt_text ?? '');
        }
      } else {
        if (el.type === 'nl' || el.type === 'ol' || el.type === 'ul') parts.push('\n');
        parts.push(el.text_content?.content ?? el.style_text_content?.text ??
          (el.type === 'emoji' ? el.alt_text ?? '' : ''));
      }
      if (el.elements) walk(el.elements, depth + 1);
    }
    return true;
  }
  walk(message.content.rich_text?.elements ?? [], 0);
  // Some WPS clients label a mixed @ message as text while also supplying a
  // rich_text tree. Prefer the richer tree when it contains body text, and
  // fall back to the text payload for the documented text format.
  const richBody = parts.join('');
  const text = richBody.trim() ? richBody : textBody;
  return { text, addressed };
}

function normalize(input: unknown, app: Installation): WpsRobotMessage | undefined {
  const data = payload.safeParse(input).data;
  if (!data || data.company_id !== app.companyId || (data.app_id && data.app_id !== app.appId)) return;
  const { sender, chat, message } = data;
  if (sender.type !== 'user' || sender.app_id || sender.id === app.appId ||
    (sender.company_id && sender.company_id !== app.companyId)) return;
  const { text, addressed } = extractText(message, app);
  if (chat.type === 'group' && !addressed) return;
  return WpsRobotMessage.safeParse({
    companyId: data.company_id, chatId: chat.id, chatType: chat.type === 'group' ? 'group' : 'p2p',
    senderId: sender.id, messageId: message.id, text,
    ...(message.quote_msg_id ? { quoteMsgId: message.quote_msg_id } : {}),
    sendTime: data.send_time >= 1e12 ? Math.floor(data.send_time / 1000) : data.send_time,
  }).data;
}

/**
 * WPS card callbacks have appeared under several event topics. We accept only
 * the two command keys emitted by our approval card and turn the callback into
 * the same authenticated command path as a typed confirmation.
 */
function normalizeCardAction(input: unknown, app: Installation): WpsRobotMessage | undefined {
  const value = record(input);
  const chat = record(value.chat), sender = record(value.sender ?? value.operator), message = record(value.message);
  const chatId = pickString(chat.id, value.chat_id, value.chatId);
  const senderId = pickString(sender.id, value.sender_id, value.senderId, value.user_id, value.operator_id);
  const cardMessageId = pickString(message.id, value.message_id, value.messageId, value.card_message_id);
  const key = actionKey(value.action ?? value.action_content ?? value.interaction);
  const companyId = pickString(value.company_id, value.companyId);
  const appId = pickString(value.app_id, value.appId);
  const chatType = pickString(chat.type, value.chat_type, value.chatType);
  const sendTime = Number(value.send_time ?? value.sendTime ?? Math.floor(Date.now() / 1000));
  if (!chatId || !senderId || !cardMessageId || !key || companyId !== app.companyId || (appId && appId !== app.appId) ||
      (sender.company_id && sender.company_id !== app.companyId) || !['p2p', 'single', 'direct'].includes(chatType ?? '') ||
      !Number.isSafeInteger(sendTime) || sendTime <= 0 ||
      !/^[A-Za-z0-9._:@+=~/-]{1,140}$/.test(cardMessageId)) return;
  const match = /^(confirm|cancel):([a-f0-9]{8})$/i.exec(key);
  if (!match || !['user', 'operator'].includes(sender.type as string) || sender.app_id) return;
  const text = `${match[1]!.toLowerCase() === 'confirm' ? '确认' : '取消'} ${match[2]!.toUpperCase()}`;
  return WpsRobotMessage.safeParse({ companyId, senderId, messageId: `card:${cardMessageId}`,
    chatId, chatType: 'p2p', sendTime: sendTime >= 1e12 ? Math.floor(sendTime / 1000) : sendTime, text }).data;
}

const historyItem = payload.shape.message.extend({
  chat_id: z.string(), ctime: z.int().positive(), sender: identity,
  content: payload.shape.message.shape.content.strict(),
});

/** Only for application-scoped history fetched by the gateway over authenticated HTTPS. */
export function normalizeWpsPrivateMessage(item: unknown, companyId: string, userId: string, chatId: string) {
  const row = historyItem.safeParse(item).data;
  if (!row || row.chat_id !== chatId || row.sender.id !== userId || row.sender.company_id !== companyId ||
      row.sender.type !== 'user' || row.sender.app_id) return;
  const at = row.ctime >= 1e12 ? row.ctime : row.ctime * 1000;
  const message = WpsRobotMessage.safeParse({
    companyId, senderId: userId, chatId, chatType: 'p2p', messageId: row.id,
    sendTime: Math.floor(at / 1000), text: extractText(row, { companyId, appId: '' }).text,
    ...(row.quote_msg_id ? { quoteMsgId: row.quote_msg_id } : {}),
  }).data;
  return message && { at, message };
}

/** Only the gateway may call this for freshly verified group history. */
export function normalizeWpsGroupMention(item: unknown, app: Installation, chatId: string) {
  const row = historyItem.safeParse(item).data;
  if (!row || row.chat_id !== chatId || row.sender.company_id !== app.companyId) return;
  const message = normalize({ company_id: app.companyId, send_time: row.ctime, sender: row.sender,
    chat: { type: 'group', id: chatId }, message: row }, app);
  if (message) return { at: row.ctime >= 1e12 ? row.ctime : row.ctime * 1000, message };
}

/** 已核验试点群的历史消息。忽略机器人、外部成员、非文本内容，以及发给机器人的指令。 */
export function normalizeWpsGroupMessage(item: unknown, app: Installation, chatId: string) {
  const row = historyItem.safeParse(item).data;
  if (!row || row.chat_id !== chatId || row.sender.type !== 'user' || row.sender.app_id ||
      (row.sender.company_id && row.sender.company_id !== app.companyId)) return;
  const { text, addressed } = extractText(row, app);
  const body = text?.replace(/<at\b[^>]*>([\s\S]*?)<\/at>/giu, '@$1').trim().slice(0, 5000);
  if (addressed || !body) return;
  return { senderId: row.sender.id, at: row.ctime >= 1e12 ? Math.floor(row.ctime / 1000) : row.ctime, text: body };
}

/** WPS v7 事件安全校验。验签失败不确认，签名有效但不处理的消息仅确认接收。 */
export function readWpsStreamEvent(input: unknown, app: Installation & { appSecret: string }) {
  const frame = event.safeParse(input).data;
  if (!frame || Math.abs(Math.floor(Date.now() / 1000) - frame.time) > 300) return;
  const { topic, operation, nonce, time, signature, encrypted_data } = frame;
  const mac = createHmac('sha256', app.appSecret)
    .update([app.appId, topic, nonce, time, encrypted_data].join(':')).digest('base64url');
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(mac))) return;
  const messageEvent = topic === 'kso.app_chat.message' && operation === 'create';
  const cardActionEvent = isCardActionEvent(topic, operation);
  if (!messageEvent && !cardActionEvent) return { nonce, message: undefined };

  try {
    // WPS 规定用 MD5 的 32 字节十六进制文本作为 AES 密钥，IV 取 nonce 前 16 字节。
    const key = createHash('md5').update(app.appSecret).digest('hex');
    const cipher = createDecipheriv('aes-256-cbc', key, nonce.slice(0, 16));
    const body = cipher.update(encrypted_data, 'base64', 'utf8') + cipher.final('utf8');
    const parsed = JSON.parse(body);
    return { nonce, message: messageEvent ? normalize(parsed, app) : normalizeCardAction(parsed, app) };
  } catch {
    // 不记录上游载荷或解密异常。
    return;
  }
}
