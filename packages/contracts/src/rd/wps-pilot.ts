import { z } from 'zod';
import { AttentionKind, isWorkbenchBasePath } from './p1';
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
/** A private recovery command never reissues a code or reads a transcript. */
export function wpsPendingMeetings(turn: Pick<WpsTurn, 'text' | 'chatType'>, role?: WpsSharedApp) {
  if (turn.chatType !== 'p2p') return false;
  const command = turn.text.trim();
  return command === '待确认会议' ? role !== 'secondary' : command === '预发待确认会议' && role !== 'primary';
}
export const WpsSharedApp = z.enum(['primary', 'secondary']);
export type WpsSharedApp = z.infer<typeof WpsSharedApp>;
export const wpsDecision = /^(确认|取消|撤销)\s*([a-f0-9]{8})$/iu;
export const wpsDispatchPrefix = /^(?:\/do|派活|安排开发)(?:[\s:：]+|$)/iu;

export const wpsNewTask = /^(?:另开|新建|另建|再开)(?:一个|一条)?(?:新)?(?:任务|工作项|需求)[\s，,：:]*/u;
const taskNumber = /\bT-\d{1,16}\b/giu;
export function wpsTaskNumbers(text:string) {
  return [...new Set((text.match(taskNumber)??[]).map(n=>n.toUpperCase()))];
}
export function wpsGroupSupplement(text:string) {
  const body = text.trim().replace(wpsDispatchPrefix,'');
  if (wpsNewTask.test(body)) return false;
  const request=body.replace(taskNumber,'').replace(/^[，,：:\s]*(?:请|麻烦|帮我)?(?:给|对|为)?(?:这(?:个|条)?(?:任务|工作项|问题))?[，,：:\s]*(?:再|还要)?/u,'');
  return /^(?:补(?:充|一下|上)?(?:一条|一下)?(?:验收|条件|要求|说明|范围|约束)|补充(?:一下)?[，,:：]|追加|增加验收|(?:调整|变更|修改)(?:一下)?(?:范围|验收|要求)|顺便|改为只|按.+重出报告)/u.test(request);
}

/** Only whole progress questions. "开发查看进度页面" still starts a draft. */
export function wpsGroupProgress(text: string) {
  const body = text.trim().replace(wpsDispatchPrefix, '').replace(taskNumber,'').replace(/\s+/gu,'')
    .replace(/^(?:请问|麻烦|帮我|请)?(?:查看|查询|查一下|看看|现在|目前)?(?:这(?:个|条)?(?:问题|缺陷|任务|工作项))?(?:的|[，,:：])?(?:现在|目前)?/u,'')
    .replace(/[。?？!！]+$/u,'');
  return /^(?:修复|处理|开发)?(?:进度|进展|状态)(?:如何|怎么样|怎样|到哪了|是什么)?(?:了|呢)?$/u.test(body) ||
    /^(?:做|进展|进行|开发|处理|推进)?到哪(?:一?步|里)?了(?:呢|吗)?$/u.test(body) ||
    /^(?:修|做|处理|进展|修复)得(?:怎么样|如何|怎样)了?$/u.test(body) ||
    /^(?:已(?:经)?)?(?:修复|修好|解决|处理完|完成|做完|上线|交付)(?:了|好)?(?:吗|没|没有|了没)$/u.test(body);
}

const WpsCardActionKey = z.string().regex(/^(?:confirm|cancel):[A-F0-9]{8}$/);
const WpsNativeCard = z.strictObject({
  config: z.record(z.string(), z.unknown()),
  i18n_items: z.array(z.strictObject({ key: z.string().min(1).max(32), value: z.record(z.string(), z.unknown()) })).min(1).max(1),
});
export const WpsApprovalCard = z.strictObject({
  kind: z.literal('approval'), cardId: z.string().regex(/^[A-F0-9]{8}$/), native: WpsNativeCard,
  actions: z.array(z.strictObject({ key: WpsCardActionKey, label: z.string().trim().min(1).max(64) })).max(2),
  updateMessageId: id.optional(),
}).refine(({ actions, cardId, updateMessageId }) => updateMessageId ? actions.length === 0 :
  actions[0]?.key === `confirm:${cardId}` && actions[1]?.key === `cancel:${cardId}`, 'Expected a new approval or a read-only result');
export type WpsApprovalCard = z.infer<typeof WpsApprovalCard>;
export const WpsReply = z.strictObject({ target: z.enum(['user', 'chat']), text: z.string().trim().min(1).max(5000),
  /** A private confirmation can publish a safe status summary back to its originating WPS group. */
  targetId: id.optional(), replyTo: id.optional(), card: WpsApprovalCard.optional() });
export type WpsReply = z.infer<typeof WpsReply>;

// The gateway constructs the private actions. Callers cannot choose a link or a conversation.
export const WpsMeetingCard = z.union([
  z.strictObject({ state: z.literal('pending'), code: z.string().regex(/^[A-F0-9]{8}$/),
    subject: z.string().trim().min(1).max(100), endedAt: z.int().positive(), expiresAt: z.int().positive(),
    indexed: z.boolean() }),
  z.strictObject({ state: z.enum(['confirmed','cancelled','expired']), messageId: id }),
]);
export type WpsMeetingCard = z.infer<typeof WpsMeetingCard>;

export const WpsNotification = z.strictObject({
  taskId: id, userId: id, projectId: id, since: z.iso.datetime(),
  kind: z.enum([...AttentionKind.options, 'done', 'partial', 'cancelled']),
});
export type WpsNotification = z.infer<typeof WpsNotification>;

// Seven-person groups must be opted into explicitly, never inferred from the installation.
const groupSize = { min: 2, implicitMax: 6, max: 7 };
// Each installation is scoped to one project. Empty groups means private messages only.
export const WpsPilot = z.strictObject({
  projectId: id, users: z.array(z.strictObject({ userId: id, wpsUserId: id })).min(1).max(100),
  groups: z.array(id).max(100),
  // Pin smaller groups to an exact subset of project users. Omitted groups require the full roster.
  groupMembers: z.record(id, z.array(id).min(groupSize.min).max(groupSize.max)).optional(),
  // Only enable for a tenant whose managed WPS external IDs are its corporate email usernames.
  externalIdEmailDomain: z.hostname().optional(),
}).superRefine(({ users, groups, groupMembers }, ctx) => {
  const ids = new Set(users.map(user => user.userId));
  if (ids.size !== users.length || new Set(users.map(user => user.wpsUserId)).size !== users.length) {
    ctx.addIssue({ code: 'custom', path: ['users'], message: 'WPS pilot users must be distinct' });
  }
  if (new Set(groups).size !== groups.length) {
    ctx.addIssue({ code: 'custom', path: ['groups'], message: 'WPS pilot groups must be unique' });
  }
  if ((users.length < groupSize.min || users.length > groupSize.implicitMax) &&
      groups.some(chatId => !groupMembers || !Object.hasOwn(groupMembers, chatId))) {
    ctx.addIssue({ code: 'custom', path: ['groups'], message: 'Specify 2 to 7 groupMembers for each group when the pilot exceeds 6 users' });
  }
  for (const [chatId, members] of Object.entries(groupMembers ?? {})) {
    if (!groups.includes(chatId) || new Set(members).size !== members.length || !members.every(id => ids.has(id))) {
      ctx.addIssue({ code: 'custom', path: ['groupMembers', chatId], message: 'Expected distinct pilot users in a configured group' });
    }
  }
});
export type WpsPilot = z.infer<typeof WpsPilot>;

/** Only named pilot groups may recover missed mentions from WPS history. */
export function wpsGroupSyncConfig(pilot: WpsPilot) {
  return z.strictObject({
    botId: id,
    groups: z.array(id).min(1).max(10).refine(groups =>
      new Set(groups).size === groups.length && groups.every(chat => pilot.groups.includes(chat))),
  });
}
export type WpsGroupSyncConfig = z.infer<ReturnType<typeof wpsGroupSyncConfig>>;

export function wpsGroupUsers(pilot: WpsPilot, chatId: string) {
  if (!pilot.groups.includes(chatId)) return [];
  const roster = pilot.groupMembers;
  if (!roster || !Object.hasOwn(roster, chatId)) return pilot.users;
  return pilot.users.filter(user => roster[chatId]!.includes(user.userId));
}

// The webview never asserts a user, tenant, return URL or OAuth client.
export const WpsWebStart = z.strictObject({ appId: id, challenge: z.string().regex(/^[\w-]{43}$/) });
export const WpsWebCode = z.strictObject({ code: z.string().min(1).max(2048).regex(/^[!-~]+$/) });
export const WpsWebLogin = WpsWebCode.extend({ challenge: WpsWebStart.shape.challenge });
export const WpsWebSession = z.strictObject({ ok: z.literal(true) });
export type WpsWebLogin = z.infer<typeof WpsWebLogin>;

/** WPS 会议与会后资源的 ID，只作为路径片段使用。 */
export const WpsResourceId = z.string().regex(/^[\w.~:@=-]{1,256}$/).refine(value => value !== '.' && value !== '..');
export const WpsMeetingResource = z.strictObject({ kind: z.enum(['minutes', 'recordings']), id: WpsResourceId });
/** 已结束且有会后内容的会议。这里只有元数据，转写要等主持人确认后才读取。 */
export const WpsMeeting = z.strictObject({ meetingId: WpsResourceId, subject: z.string().trim().min(1).max(100), hostId: id,
  endedAt: z.number().int().positive(), resource: WpsMeetingResource });
export type WpsMeeting = z.infer<typeof WpsMeeting>;
// A denied resource list says nothing about whether a transcript exists.
export const WpsMeetingOffer = WpsMeeting.extend({ resource: WpsMeetingResource.nullable() });
export type WpsMeetingOffer = z.infer<typeof WpsMeetingOffer>;
export const WpsMeetingGrantInfo = z.strictObject({ appId: id, pending: z.number().int().nonnegative() });
// The project overview may open the configured WPS app. No confirmation or OAuth code travels in the link.
export const WpsMeetingEntry = z.strictObject({
  // No external redirect for workbench confirmation. The browser builds a same-origin link.
  personal: z.union([z.literal(true),z.literal('import_only')]).optional(),
  launch: z.string().max(2048).refine(value => {
    try {
      const link = new URL(value);
      const target = link.searchParams.get('url') ?? '';
      const url = new URL(target);
      return link.protocol === 'ksoxz:' && link.host === 'xz.wps.cn' && link.pathname === '/webapp' &&
        !link.username && !link.password && !link.hash && link.searchParams.size === 3 &&
        id.safeParse(link.searchParams.get('app_id')).success && link.searchParams.get('mode') === 'window' &&
        url.protocol === 'https:' && url.href === target && !url.username && !url.password && url.search === '?wps=1' &&
        url.pathname.endsWith('/') && isWorkbenchBasePath(url.pathname.slice(0, -1)) &&
        /^#\/v3\/meetings\/(?!\.{1,2}\?)[\w.-]{1,160}\?shell=3$/.test(url.hash);
    } catch { return false; }
  }).nullable(),
}).refine(value => !value.personal || !value.launch);
export const WpsMeetingGrant = WpsWebCode.extend({
  projectId: id, confirmation: z.string().trim().toUpperCase().regex(/^[0-9A-F]{8}$/),
  kind: WpsMeetingResource.shape.kind,
});
export type WpsMeetingGrant = z.infer<typeof WpsMeetingGrant>;
export const WpsMeetingGrantResult = z.strictObject({ saved: z.boolean(), message: z.string().min(1).max(6000) });
export const WPS_MINUTES_CHARS = 32000;
const WpsTranscript = z.string().trim().min(1).max(WPS_MINUTES_CHARS);
// This is a host-supplied copy, not a WPS OAuth assertion. Never accept credentials in the file.
export const WpsMeetingCopy = z.strictObject({ meetingId: WpsResourceId, text: WpsTranscript });
export const WpsMeetingConfirmation = WpsMeetingGrant.pick({ projectId: true, confirmation: true });
export type WpsMeetingConfirmation = z.infer<typeof WpsMeetingConfirmation>;
export const WpsMeetingImport = WpsMeetingConfirmation.extend(WpsMeetingCopy.shape);
export type WpsMeetingImport = z.infer<typeof WpsMeetingImport>;

// Private mutually authenticated gateway protocol. No arbitrary API forwarding.
export const WpsConnect = z.discriminatedUnion('op', [
  z.strictObject({op:z.literal('status')}),
  z.strictObject({op:z.literal('start'), documents:z.boolean().optional()}),
  z.strictObject({op:z.literal('poll'), challenge:z.uuid()}),
  z.strictObject({op:z.literal('disconnect')}),
]);
export const WpsConnection = z.discriminatedUnion('status', [
  z.strictObject({status:z.literal('challenge'), challenge:z.uuid(), userCode:z.string().regex(/^[A-Za-z0-9-]{4,32}$/),
    expiresAt:z.int().positive(), interval:z.int().positive()}),
  z.strictObject({status:z.literal('connected'),documents:z.boolean().optional()}),
  z.strictObject({status:z.enum(['primary_only','scope','disconnected','pending','expired','identity','denied','unavailable'])}),
]);
export type WpsConnection = z.infer<typeof WpsConnection>;
export const WpsConnectionRequest = z.strictObject({ projectId:id.optional(), command:WpsConnect });
export type WpsConnectionRequest = z.infer<typeof WpsConnectionRequest>;
const digest=z.string().regex(/^sha256:[a-f0-9]{64}$/);
// Gateway RPC only. The browser and the model never receive even the sealed grant.
export const WpsSealedGrant=z.strictObject({blob:z.string().min(40).max(24576).regex(/^[A-Za-z0-9_-]+$/),until:z.int().positive()});
export type WpsSealedGrant=z.infer<typeof WpsSealedGrant>;
const binding=z.strictObject({hostId:id,account:digest,grant:WpsSealedGrant.optional()});
const update={grant:WpsSealedGrant.nullable().optional()};
const personal=binding.extend({emailHash:digest.optional(),externalHash:z.string().regex(/^[a-f0-9]{64}$/).optional()});
const documentIds={fileId:WpsResourceId};
export const WpsReadRequest=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('document'),...documentIds}),
  z.strictObject({kind:z.literal('groups')}),
  z.strictObject({kind:z.literal('messages'),group:digest}),
]);
export type WpsReadRequest=z.infer<typeof WpsReadRequest>;
export type WpsReadResult={text?:string;groups?:{key:string;name:string}[];message?:string};

export const WpsCliRead = z.discriminatedUnion('kind', [
  z.strictObject({kind:z.literal('me')}),
  z.strictObject({kind:z.literal('document'),fileId:WpsResourceId}),
  // Inclusive Beijing calendar date. Omission retains the rolling window ending now.
  z.strictObject({kind:z.literal('meetings'),days:z.int().min(1).max(60),through:z.iso.date().optional()}),
  z.strictObject({kind:z.literal('transcript'),meetingId:WpsResourceId}),
]);
export type WpsCliRead = z.infer<typeof WpsCliRead>;

const transcriptResult = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), text: WpsTranscript, truncated: z.boolean() }),
  z.strictObject({ status: z.enum(['primary_only', 'identity', 'forbidden', 'pending', 'empty', 'unavailable']) }),
]);

// Internal negotiation lets an older workbench keep its existing response contract during a rollout.
const checkpoint = {saveRotation:z.literal(true).optional()};
const readReply = z.strictObject({result:transcriptResult,...update,resume:z.literal(true).optional()})
  .refine(response => !response.resume || (!!response.grant && response.result.status === 'pending'));

export const WpsGatewayRpc = {
  groupName: {
    input: WpsRobotMessage.pick({ chatId: true }),
    output: z.strictObject({ name: z.string().trim().min(1).max(60).regex(/^[^\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]+$/u) }),
  },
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
  send: { input: WpsReply.extend({ id, meetingCard: WpsMeetingCard.optional() }).refine(m =>
    !(m.card && m.meetingCard) && (!(m.card || m.meetingCard) || (m.target === 'user' && !m.replyTo && !m.targetId)),
    'Approval cards belong to the bound private recipient'),
    output: z.strictObject({ messageId: id, textFallback: z.literal(true).optional() }) },
  /** 试点群最近的文本消息，按时间升序。 */
  history: {
    input: z.strictObject({ chatId: id, since: z.number().int().positive(), until: z.number().int().positive() })
      .refine(range => range.until > range.since && range.until - range.since <= 86400),
    output: z.strictObject({ messages: z.array(z.strictObject({ senderId: id, at: z.number().int().positive(), text: z.string().trim().min(1).max(5000) })).max(50) }),
  },
  meetings: {
    input: z.strictObject({ known: z.array(WpsResourceId).max(200), personalConfirmation:z.literal(true).optional(), hostId: id.optional(), window:z.strictObject({from:z.int().positive(),to:z.int().positive(),page:z.string().max(4096).optional()})
      .refine(r=>r.from<r.to&&r.to-r.from<=60*86400).optional(), sinceMs: z.number().int().positive().optional() }),
    output: z.strictObject({ meetings: z.array(WpsMeetingOffer).max(20),nextPage:z.string().max(4096).optional() }),
  },
  hostTranscript: {
    input: WpsMeeting.pick({ meetingId: true, hostId: true, endedAt: true }).extend({
      code: WpsWebCode.shape.code, kind: WpsMeetingResource.shape.kind,
    }),
    output: transcriptResult,
  },
  meetingAccess: {input:personal.extend({command:WpsConnect}),output:z.strictObject({result:WpsConnection,...update})},
  cliRead:{input:personal.extend({operation:WpsCliRead,...checkpoint}),output:readReply},
  document:{input:personal.extend({...documentIds,...checkpoint}),output:readReply},
  personalTranscript: {
    input:binding.extend({meetingId:WpsResourceId, endedAt:WpsMeeting.shape.endedAt,...checkpoint}),
    output:readReply,
  },
  transcript: {
    input: z.strictObject({ meetingId: WpsResourceId, hostId: id, resource: WpsMeetingResource }),
    output: z.strictObject({ text: WpsTranscript.nullable(), truncated: z.boolean() }),
  },
  user: {
    input: z.strictObject({ userId: id }),
    output: z.strictObject({ email: z.email().nullable(), active: z.boolean(), externalIdHash: z.string().regex(/^[0-9a-f]{64}$/).optional() }),
  },
};

const MINUTES = /^(?:请|帮我|麻烦)?(?:把)?(?:最近\s*(\d{1,2})\s*个?小时的?)?(?:本群|群聊|群里|群内)?(?:的)?(?:讨论|消息)?(?:整理|生成|总结)(?:一下|成|为)?(?:最近\s*(\d{1,2})\s*个?小时的?)?(?:本群|群聊|群里|群内)?(?:的)?(?:讨论|会议)?(?:的)?纪要[，,\s]*(?:最近\s*(\d{1,2})\s*个?小时)?[。.!！\s]*$/u;

/** 群里 @ 员工整理讨论纪要。整句匹配，“纪要功能有问题，修一下”之类的需求不算。默认最近 2 小时，最长 24 小时。 */
export function wpsMinutesCommand(text: string): { hours: number } | null {
  const match = MINUTES.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1] ?? match[2] ?? match[3] ?? 2);
  return { hours: Math.min(24, Math.max(1, hours)) };
}

// A repository task always inspects its baseline, even in analysis mode.
export function wpsDiscussionOnly(text: string): boolean {
  return /(?:不要|不必|禁止|无需|不允许|不得|不)(?:创建|生成|新建|启动)(?:任何|新的|实际|真实)?(?:业务)?(?:任务|工作项)/u.test(text) ||
    /(?:不要|禁止|不允许|不得|不)(?:读写|读取|访问|查看)(?:任何)?(?:项目|代码)?(?:仓库|代码库)/u.test(text);
}

const QUESTION_START = /^(?:请问|咨询一下|为什么|为啥|怎么|如何|怎样|是否|能否|有没有|是不是|哪|什么|谁|多少|几)/u;
const QUESTION_END = /(?:[?？]|吗|呢|么)[。！!\s]*$/u;
const REQUEST_WORDS = /帮我|帮忙|麻烦|派活|安排|需要|实现|新增|增加|添加|加个|加一|修复|修一|修改|改成|改为|改一|重构|开发|上线到|发布到|部署到|删除|优化|补测试|补一/u;

/**
 * 群里 @ 员工的消息是提问还是派活。只认明显的提问：以疑问词开头或以问号、疑问语气结尾，
 * 且不含派活类词语；拿不准时按派活处理，仍要本人确认后才会开工。
 */
export function wpsMentionIntent(text: string): 'question' | 'request' {
  const value = text.trim();
  if (wpsGroupProgress(value) && !wpsDispatchPrefix.test(value)) return 'question';
  if (!value || REQUEST_WORDS.test(value)) return 'request';
  return QUESTION_START.test(value) || QUESTION_END.test(value) ? 'question' : 'request';
}
