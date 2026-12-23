import { randomBytes } from 'node:crypto';
import { ChatSend, requestHash, TaskCardAcceptance, TaskCardGenerate, WpsReply, WpsTurn, wpsMentionIntent, wpsMinutesCommand, wpsPendingMeetings,
  type CallerContext, type ChatTurn, type TaskCard } from '@starmeta-ai/contracts/rd';
import type { ChatService } from '../chat/service';
import type { TaskCards } from '../chat/task-cards';
import { startFromCard } from '../chat/task-start';
import type { Db } from '../db';
import { MinuteLimit } from '../limits';
import type { Store } from '../store';
import type { ProjectAccess } from './ports';
import { ProjectAccessError } from './project-access';
import type { P1StartRequests } from './start-requests';
import type { WpsGroupBridge, WpsGroupResult } from './wps-groups';
import type { WpsMinutes } from './wps-minutes';
import { approvalCard } from './wps-native-card';

type Options = {
  chatDb: Db; chat: ChatService; cards: TaskCards; store: Store; access: ProjectAccess;
  start: Pick<P1StartRequests, 'start'>; publicOrigin?: string; groups?: WpsGroupBridge; minutes?: WpsMinutes;
};
type Input = WpsTurn & { caller: CallerContext; active: (originGroup?: string) => boolean };
type Scope = { account: string; origin: string; owner: string };
type Proposal = { chat_id: string; card_id: string; version: number; expires_at: number };

const groupReply = '请在与星伴的私聊中查看处理结果。';
const groupAnswer = '已在私聊中回复你的问题。';
const expired = '确认码无效、已过期或任务卡已更新。请在星伴查看任务卡或重新派活。';
const command = /^(?:\/do|派活|安排开发)(?:[\s:：]+|$)/iu;
const decision = /^(确认|取消|撤销)\s*([a-f0-9]{8})$/iu;
const cardMessage = /^card:(.+)$/u;
const oneline = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();

// ChatSend uses UUIDs. Keep a deterministic UUIDv8 for a redelivery of the same WPS message.
function turnId(origin: string, requestId: string) {
  const hex = requestHash([origin, requestId]).slice(-32);
  return [hex.slice(0, 8), hex.slice(8, 12), '8' + hex.slice(13, 16), 'a' + hex.slice(17, 20), hex.slice(20)].join('-');
}

/** 绑定、项目或身份变化后，旧确认码随之失效。 */
export function wpsAccountKey(caller: CallerContext, projectId: string, bindingKey: string) {
  return requestHash([caller.issuer, caller.subjectId, projectId, bindingKey]);
}

/** Only normalized, authenticated mentions or private messages reach this boundary. */
export class WpsConversation {
  private readonly messages = new MinuteLimit(20);
  private readonly drafts = new MinuteLimit(6);

  constructor(private readonly options: Options) {
    // Keep links in the chat DB so deleting the owner's conversation removes all confirmation codes too.
    options.chatDb.exec(`
      CREATE TABLE IF NOT EXISTS wps_threads (
        thread_key TEXT PRIMARY KEY, chat_id TEXT NOT NULL UNIQUE REFERENCES chats(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS wps_proposals (
        card_id TEXT PRIMARY KEY REFERENCES chat_task_cards(id) ON DELETE CASCADE, version INTEGER NOT NULL,
        account_key TEXT NOT NULL, origin TEXT NOT NULL, chat_type TEXT NOT NULL, code TEXT NOT NULL,
        expires_at INTEGER NOT NULL, UNIQUE(account_key,code)
      );
      CREATE TABLE IF NOT EXISTS wps_approval_messages (
        account_key TEXT NOT NULL, card_id TEXT NOT NULL, message_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(account_key, card_id)
      );`);
  }

  /** Remember the WPS message ID returned for a native approval card. */
  recordApprovalCard(cardId: string, accountKey: string, messageId: string) {
    this.options.chatDb.run(
      'INSERT OR REPLACE INTO wps_approval_messages(account_key,card_id,message_id,created_at) VALUES(?,?,?,?)',
      accountKey, cardId, messageId, Date.now(),
    );
  }

  private authorize(input: Input, action: 'read' | 'dispatch', projectId = input.projectId) {
    if (input.caller.kind !== 'user' || input.projectId !== projectId || !input.active() || this.options.store.getSetting('kill_switch') === true)
      throw new ProjectAccessError('forbidden');
    this.options.access.require(input.caller, action, { kind: 'project', projectId });
  }

  async handle(raw: Input): Promise<WpsReply[]> {
    const { caller, active, ...message } = raw;
    const input = { ...WpsTurn.parse(message), caller, active };
    this.authorize(input, 'read');
    const account = wpsAccountKey(caller, input.projectId, input.bindingKey);
    const origin = requestHash([account, input.chatType, input.chatId]);
    const scope = { account, origin, owner: caller.issuer + '\u0000' + caller.subjectId };
    const match = decision.exec(input.text);
    let text: string;
    let card: WpsReply['card'];
    let groupResult: WpsGroupResult | undefined;
    // 群里明显的提问直接回答（只需读权限），不生成任务草稿；回答仍只发给提问人。
    const { minutes } = this.options;
    const summarize = minutes && !match ? wpsMinutesCommand(input.text) : null;
    const question = input.chatType === 'group' && !match && !command.test(input.text) && wpsMentionIntent(input.text) === 'question';
    if (minutes && wpsPendingMeetings(input)) {
      this.messages.take(scope.owner);
      text = minutes.pending(input, account);
    }
    else if (match) {
      groupResult = await minutes?.decide(input, account, match[2]!.toUpperCase(), match[1] === '确认')
        ?? await this.options.groups?.decide(input, scope, match[2]!.toUpperCase(), match[1] === '确认');
      text = groupResult?.privateText ?? await this.decide(input, scope, match[2]!.toUpperCase(), match[1] === '确认');
    }
    else if (/^(?:确认|取消|撤销)(?:\s|$)/u.test(input.text)) text = '请按任务草稿中的格式回复「确认 八位确认码」或「取消 八位确认码」。';
    else if (minutes && summarize) {
      groupResult = await minutes.propose(input, account, summarize.hours);
      text = groupResult.privateText;
    }
    else if (minutes && question) {
      text = await minutes.answer(input, input.text, () => this.messages.take(scope.owner)) ?? await this.discuss(input, scope);
    }
    else if (!question && input.chatType === 'group' && this.options.groups) {
      const body = input.text.replace(command, '').trim();
      if (!body) text = '请发送「派活 需求与验收条件」生成群协作任务草稿。';
      else {
        groupResult = await this.options.groups.propose({ ...input, text: body }, scope);
        text = groupResult.privateText;
      }
    }
    else if (!question && (input.chatType === 'group' || command.test(input.text))) text = await this.propose(input, scope);
    else text = await this.discuss(input, scope);
    this.authorize(input, 'read');
    const code = match?.[2]?.toUpperCase() ?? /「(?:确认|取消)\s+([A-F0-9]{8})」/u.exec(text)?.[1];
    const cardSource = input.sourceMessageId ? cardMessage.exec(input.sourceMessageId)?.[1] : undefined;
    const deliveredCard = code && !cardSource ? this.options.chatDb.get<{ message_id: string }>(
      'SELECT message_id FROM wps_approval_messages WHERE account_key=? AND card_id=?', scope.account, code,
    )?.message_id : undefined;
    if (code && (cardSource || deliveredCard)) {
      const state = /已创建/u.test(text) ? 'confirmed' : /已取消/u.test(text) ? 'cancelled' : /无效|过期/u.test(text) ? 'expired' : 'pending';
      card = approvalCard(text, code, state, cardSource ?? deliveredCard);
    } else if (code && /任务草稿|群协作任务草稿/u.test(text) && /「确认\s+[A-F0-9]{8}」/u.test(text)) {
      card = approvalCard(text, code, 'pending');
    }
    const replies = [WpsReply.parse({ target: 'user', text, ...(card ? { card } : {}) })];
    if (input.chatType === 'group') replies.push({ target: 'chat', text: question ? groupAnswer : groupResult?.groupText ?? groupReply });
    else if (groupResult?.groupText && groupResult.groupId) replies.push({ target: 'chat', targetId: groupResult.groupId, text: groupResult.groupText });
    return replies;
  }

  private thread(input: Input, scope: Scope) {
    const { chatDb, chat } = this.options;
    // A group mention gets an empty thread. No DM history, previous mentions or group transcript enter the prompt.
    const key = input.chatType === 'group' ? requestHash([scope.origin, input.requestId]) : scope.origin;
    return chatDb.tx(() => {
      const existing = chatDb.get<{ chat_id: string }>('SELECT chat_id FROM wps_threads WHERE thread_key=?', key);
      if (existing) {
        const thread = chat.requireChat(scope.owner, existing.chat_id);
        if (thread.projectId !== input.projectId || thread.employeeId) throw new ProjectAccessError('forbidden');
        return thread.id;
      }
      // Charge a fresh group mention before creating a thread so throttled messages leave no empty chats.
      if (input.chatType === 'group') this.drafts.take(scope.owner);
      const id = chat.create(scope.owner, input.projectId).id;
      chatDb.run('INSERT INTO wps_threads(thread_key,chat_id) VALUES(?,?)', key, id);
      return id;
    });
  }

  private async discuss(input: Input, scope: Scope) {
    const { chat } = this.options;
    const id = this.thread(input, scope);
    const allowed = () => {
      try { this.authorize(input, 'read'); return true; } catch { return false; }
    };
    const turn = chat.send(scope.owner, id, ChatSend.parse({ text: input.text, requestId: turnId(scope.origin, input.requestId) }),
      allowed, undefined, () => this.messages.take(scope.owner));
    const result = turn.state !== 'running' ? turn : await new Promise<ChatTurn>(resolve => {
      const stop = chat.watch(scope.owner, id, event => {
        if (event.type !== 'turn' || event.data.id !== turn.id || event.data.state === 'running') return;
        stop();
        resolve(event.data);
      });
    });
    if (result.state !== 'completed' || !result.reply.trim()) return '本次回复未完成，请稍后重试。';
    return result.reply.length <= 5000 ? result.reply : result.reply.slice(0, 4900) + '\n…完整回复请在星伴「最近对话」中查看。';
  }

  private context(input: Input, scope: Scope, chatId: string) {
    return { chatId, owner: scope.owner, authorize: (project: string) => this.authorize(input, 'dispatch', project),
      admit: () => { if (input.chatType !== 'group') this.drafts.take(scope.owner); } };
  }

  private preview(card: TaskCard) {
    const { store } = this.options;
    const analysis = card.workType === 'analysis';
    const stage = { design: analysis ? '分析' : '方案', build: '开发', review: '评审' };
    const staff = card.assignments.flatMap(a => a.employeeId ? [stage[a.stage] + ' ' + oneline(store.mustEmployee(a.employeeId).name)] : []);
    const delivery = analysis ? '只读分析，仅交付报告' :
      (card.needsDesign ? '先出方案，通过后再开发' : '直接开发') + (card.diffOnly ? '，仅交付代码差异' : '，按项目配置交付');
    return ['任务草稿（未启动）', '项目 · ' + oneline(store.mustProject(card.projectId).name), '需求 · ' + oneline(card.title),
      '交付 · ' + delivery, '分工 · ' + (staff.join('，') || '待选择员工'), '验收条件',
      ...card.acceptance.map((item, index) => (index + 1) + '. ' + oneline(item))].join('\n');
  }

  private async propose(input: Input, scope: Scope) {
    this.authorize(input, 'dispatch');
    const text = input.text.replace(command, '').trim();
    const help = '请发送「派活 需求与验收条件」生成任务草稿。';
    if (!text && input.chatType === 'group') return help;
    if (text.length > 4000) return '需求超过 4000 字，请精简后重新发送。';
    const { cards, chatDb } = this.options;
    const ctx = this.context(input, scope, this.thread(input, scope));
    if (!text && !chatDb.get("SELECT 1 FROM chat_turns WHERE chat_id=? AND state='completed' LIMIT 1", ctx.chatId)) return help;
    const body = TaskCardGenerate.parse({ ...(text ? { text } : {}), requestId: turnId(scope.origin, input.requestId) });
    let card = await cards.generate(ctx, body);
    this.authorize(input, 'dispatch');
    if (card.state === 'paused') return card.paused?.reason === 'invalid_output'
      ? '未整理出完整的任务和验收条件，尚未派活。请补充预期结果后重新发送「派活 需求与验收条件」。'
      : '暂时无法整理任务，尚未派活。请稍后重试。';
    if (card.state !== 'proposed' || !TaskCardAcceptance.safeParse(card.acceptance).success)
      return '此需求没有可确认的任务草稿，请在星伴查看或重新派活。';
    // A model may omit an assignment. Preselect only an unambiguous required role on a fresh draft.
    // Never remove a requested review, replace a user edit, or start without showing the revised card.
    const missing = card.assignments.filter(a => !a.employeeId && a.stage !== 'review');
    const eligible = card.eligibleEmployeeIds;
    if (card.version === 1 && missing.length && eligible && missing.every(a => eligible[a.stage].length === 1)
      && !card.assignments.some(a => a.stage === 'review' && a.problem)) {
      const assignments = card.assignments.flatMap(a => {
        const employeeId = a.employeeId ?? (a.stage !== 'review' && eligible[a.stage][0]);
        return employeeId ? [{ stage: a.stage, employeeId }] : [];
      });
      card = await cards.adjust(ctx, card.id, { expectedVersion: card.version, assignments });
      this.authorize(input, 'dispatch');
    }
    const preview = this.preview(card);
    if (card.assignments.some(a => !a.employeeId && (a.stage !== 'review' || a.problem))) {
      const origin = this.options.publicOrigin?.replace(/\/$/u, '');
      return preview + '\n分工尚未就绪，请在星伴三栏工作台的「最近对话」中调整分工后再启动。' +
        (origin ? '\n' + origin + '/#/v3/chat/' + encodeURIComponent(card.chatId) + '?shell=3' : '');
    }
    const now = Date.now();
    chatDb.run('DELETE FROM wps_proposals WHERE expires_at<=?', now);
    const deadline = Date.parse(card.updatedAt) + 30 * 60_000;
    if (deadline <= now) return expired;
    chatDb.run(`INSERT INTO wps_proposals(card_id,version,account_key,origin,chat_type,code,expires_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(card_id) DO NOTHING`,
      card.id, card.version, scope.account, scope.origin, input.chatType, randomBytes(4).toString('hex').toUpperCase(), deadline);
    const row = chatDb.get<{ code: string }>('SELECT code FROM wps_proposals WHERE card_id=? AND version=? AND origin=?',
      card.id, card.version, scope.origin);
    if (!row) return expired;
    return preview + '\n请本人在 30 分钟内回复「确认 ' + row.code + '」启动，或回复「取消 ' + row.code + '」放弃。';
  }

  private async decide(input: Input, scope: Scope, code: string, confirm: boolean) {
    this.authorize(input, 'dispatch');
    const { chatDb, cards, start, store, publicOrigin } = this.options;
    // A group draft can also be confirmed privately by its author. A private draft can never be confirmed in a group.
    const row = chatDb.get<Proposal>(`
      SELECT c.chat_id,p.card_id,p.version,p.expires_at FROM wps_proposals p JOIN chat_task_cards c ON c.id=p.card_id
      WHERE p.account_key=? AND p.code=? AND (p.origin=? OR (p.chat_type='group' AND ?='p2p'))
        AND c.state='proposed' AND c.version=p.version AND c.project_id=? AND c.owner=? AND p.expires_at>?`,
      scope.account, code, scope.origin, input.chatType, input.projectId, scope.owner, Date.now());
    if (!row) return expired;
    const ctx = this.context(input, scope, row.chat_id);
    if (!confirm) {
      await cards.dismiss(ctx, row.card_id, row.version);
      return '已取消任务草稿，未启动工作项。';
    }
    const guard = () => {
      this.authorize(input, 'dispatch');
      if (Date.now() >= row.expires_at) throw new ProjectAccessError('forbidden');
    };
    const { caller } = input;
    const result = await cards.start(ctx, row.card_id, { requestId: 'wps:' + row.card_id, expectedVersion: row.version },
      card => startFromCard(card, { kind: 'user', issuer: caller.issuer, subjectId: caller.subjectId },
        (body, source) => start.start(caller, { ...body, cardSource: source }, body.requestId, guard)), guard);
    this.authorize(input, 'read');
    const task = store.mustTask(result.taskId);
    const number = task.public_number || task.id;
    return '工作项 ' + number + ' 已创建，后续审批和验收请在星伴处理。' +
      (publicOrigin ? '\n' + publicOrigin.replace(/\/$/u, '') + '/#/v3/w/' + encodeURIComponent(number) : '');
  }
}
