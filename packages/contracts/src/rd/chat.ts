import { z } from 'zod';
import { DiscoverySource } from './discovery';

export const ChatId = z.uuid();
export const ChatPrompt = z.string().trim().min(1).max(8000);
export const ChatSend = z.object({ requestId: z.uuid(), text: ChatPrompt }).strict();
export type ChatSend = z.infer<typeof ChatSend>;
export const ChatCancel = z.object({ turnId: z.uuid() }).strict();

export const ChatSummary = z.object({
  id: ChatId,
  title: z.string().min(1).max(120),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** 对话绑定的项目（三栏外壳）；旧对话没有绑定时为 null。 */
  projectId: z.string().min(1).max(200).nullable().optional(),
  /** 员工私聊（T4）：私聊的员工；普通对话为 null。 */
  employeeId: z.string().min(1).max(200).nullable().optional(),
}).strict();
/** 私聊只归属于本人和员工，不继承任何项目上下文。旧记录仍可用 ChatSummary 读取。 */
export const ChatCreate = z.strictObject({ projectId: z.string().min(1).max(200).optional(), employeeId: z.string().min(1).max(200).optional(),
  discovery:DiscoverySource.optional(),
}).refine(body=>!body.discovery || !!body.projectId)
  .refine(body => !(body.projectId && body.employeeId), { message: '员工私聊不能同时绑定项目' });
export type ChatSummary = z.infer<typeof ChatSummary>;

// Transient counters only. Never put meeting identifiers or excerpts in the stream.
export const MeetingProgress = z.discriminatedUnion('stage', [
  z.strictObject({ stage: z.enum(['list', 'result']) }),
  z.strictObject({ stage: z.enum(['reading', 'writing']), found: z.int().min(0).max(20),
    target: z.int().min(0).max(5), checked: z.int().min(0).max(5), read: z.int().min(0).max(5) }),
]).refine(p => !('read' in p) || (p.read <= p.checked && p.checked <= p.target && p.target <= p.found &&
  (p.stage === 'reading' ? p.checked < p.target : p.checked === p.target)));
export type MeetingProgress = z.infer<typeof MeetingProgress>;

export const ChatTurn = z.object({
  meetingProgress: MeetingProgress.optional(),
  id: z.uuid(),
  text: ChatPrompt,
  reply: z.string(),
  reviewTaskId: z.string().min(1).optional(),
  state: z.enum(['running', 'completed', 'cancelled', 'failed']),
  createdAt: z.iso.datetime(),
}).strict().refine(t => !t.meetingProgress || t.state === 'running');
export type ChatTurn = z.infer<typeof ChatTurn>;

export const ChatView = z.object({ chat: ChatSummary, turns: z.array(ChatTurn) }).strict();
export type ChatView = z.infer<typeof ChatView>;
