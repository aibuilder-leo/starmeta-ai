import type { HistoryRead } from '../chat/history-tool';
import { MinuteLimit } from '../limits';
import { localTime, midnight } from './my-history';
import { createHash, randomUUID } from 'node:crypto';
import { requestHash, wpsDecision, wpsGroupUsers, wpsPendingMeetings, WpsReply,
  type MyHistoryQuery, type WpsCliRead, type WpsConnectionRequest, type WpsHostedRequest, type CallerContext, type WpsMeetingGrant, type WpsMeetingConfirmation, type WpsMeetingImport, type WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { log } from '../log';
import { OutboxCancelledError, OutboxRetryableError, type OutboxChannel } from '../outbox';
import type { WpsPilotOptions } from '../wps-gateway-client';
import { P1Attention } from './attention';
import type { P1IntegrationsHttpOptions } from './integrations-http';
import { recordP1Audit, SqliteProjectAccess } from './project-access';
import { wpsAccountKey, type WpsConversation } from './wps-conversation';
import type { WpsGroupBridge } from './wps-groups';
import type { WpsMinutes } from './wps-minutes';
import { verifyPilotUser } from './wps-integration-port';
import { MeetingNotifications } from '../chat/meeting-tracking';
import { WpsNotifications } from './wps-notify';
import { approvalCard } from './wps-native-card';

type Options = WpsPilotOptions & Pick<P1IntegrationsHttpOptions, 'db' | 'port'> & {
  chatDb: Db;
  conversation: Pick<WpsConversation, 'handle' | 'recordApprovalCard' | 'ownsCode' | 'pendingUpdates' | 'updated'>;
  minutes?: WpsMinutes;
  groups?: WpsGroupBridge;
  origin: string;
  paused: () => boolean;
};
type Pair = WpsPilotOptions['pilot']['users'][number];

export class WpsPilotBridge {
  private readonly access: SqliteProjectAccess;
  readonly notifications: WpsNotifications;
  readonly actions: MeetingNotifications;
  readonly reminders: OutboxChannel;
  private timer?: NodeJS.Timeout;
  private polling?: Promise<void>;
  private readonly meetingReplies = new Set<Promise<void>>();
  private naming: Promise<void> | undefined;
  private stopped = false;
  private nextEnrollment = 0;
  private nextMeetings = 0;
  private nextUpdates = 0;
  private announcing = false;
  private healthy?: boolean;

  constructor(private readonly opts: Options) {
    const { db, pilot, chatDb } = opts;
    this.access = new SqliteProjectAccess(db);
    // Retain only hashed delivery IDs. WPS retains the incoming item until our ACK.
    chatDb.exec(`CREATE TABLE IF NOT EXISTS wps_receipts (
      id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, status TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS wps_receipt_age ON wps_receipts(received_at)`);
    chatDb.run("UPDATE wps_receipts SET status='interrupted' WHERE status='processing'");
    db.run("UPDATE outbox SET state='unknown',last_error='interrupted' WHERE channel IN ('wps_notify','im_wps','meeting_followup') AND state='sending'");
    this.actions = new MeetingNotifications(db, pilot.projectId, projectId => this.meetingMembers(projectId),
      (id, summary, path, allowed) => {
        const pair = pilot.users.find(p => p.userId === id);
        const caller = pair && this.current(pair)?.caller;
        if (!caller) throw new OutboxCancelledError();
        return this.notify(caller, { summary, path }, allowed);
      });
    this.notifications = new WpsNotifications(db, pilot.projectId,
      () => pilot.users.flatMap(p => this.current(p)?.caller ?? []),
      (caller, card, allowed) => this.notify(caller, card, allowed));
    this.reminders = {
      name: 'im_wps',
      send: async row => {
        const target = JSON.parse(row.target_json);
        const pair = pilot.users.find(p => p.wpsUserId === target.wpsUserId);
        const caller = pair && this.current(pair)?.caller;
        if (!caller || row.kind !== 'attention.remind' || target.tenantId !== opts.companyId) throw new OutboxCancelledError();
        const allowed = () => {
          const projectId = pilot.projectId;
          if (!this.access.allows(caller, 'read', { kind: 'task', projectId, taskId: row.session_id })) return false;
          const task = this.access.task(row.session_id);
          return task.project_id === projectId && new P1Attention(db, this.access).forTask(caller, task.id)?.actionableByMe === true;
        };
        const result = await this.notify(caller, JSON.parse(row.payload_json), allowed);
        return { externalRef: result.messageId };
      },
      reconcile: async () => { throw new Error('wps_delivery_unknown'); },
    };
  }

  meetingMembers(projectId: string) {
    if (projectId !== this.opts.pilot.projectId) return [];
    return this.opts.pilot.users.flatMap(pair => {
      const bound = this.current(pair);
      if (!bound || !this.access.allows(bound.caller, 'read', { kind: 'project', projectId })) return [];
      const profile = this.opts.db.get<{ name: string }>('SELECT display_name AS name FROM auth_users WHERE id=?', pair.userId);
      const displayName = profile?.name.trim().slice(0, 40);
      return displayName ? [{ userId: pair.userId, displayName }] : [];
    });
  }

  private account(pair: Pair) {
    return this.opts.db.get<{ issuer: string; email: string; version: number; membership_version: number }>(
      `SELECT u.issuer,lower(e.email) AS email,m.version,p.membership_version FROM auth_users u JOIN auth_directory_emails e ON e.user_id=u.id
        JOIN p1_project_members m ON m.user_id=u.id JOIN projects p ON p.id=m.project_id
        WHERE u.id=? AND m.project_id=?`, pair.userId, this.opts.pilot.projectId);
  }

  private current(pair: Pair) {
    const { db, port, companyId, pilot: { projectId } } = this.opts;
    if (this.stopped || this.opts.paused()) return;
    const account = this.account(pair);
    const project = port.readBinding(db, { kind: 'wps', projectId })?.view;
    const member = port.readBinding(db, { kind: 'wps_member', userId: pair.userId, projectId });
    if (!account || project?.state !== 'ready' || !('tenantId' in project) || project.tenantId !== companyId ||
        project.connectionRef !== 'wps-official' || member?.wpsBindingVersion !== project.version ||
        member.view.state !== 'verified' || !('wpsUserId' in member.view) || member.view.userId !== pair.userId ||
        member.view.wpsUserId !== pair.wpsUserId || member.view.tenantId !== companyId) return;
    const caller: CallerContext = { kind: 'user', issuer: account.issuer, subjectId: pair.userId, traceId: randomUUID() };
    return { caller, bindingKey: requestHash([projectId, companyId, pair, project.version, member.view.version, account]) };
  }

  // Only extend an intact pilot. Never create project memberships or overwrite a binding.
  private async enroll() {
    const { db, port, pilot: { projectId, users }, companyId } = this.opts;
    const target = { kind: 'wps' as const, projectId };
    const project = port.readBinding(db, target)?.view;
    if (project && (project.state !== 'ready' || !('tenantId' in project) ||
        project.tenantId !== companyId || project.connectionRef !== 'wps-official')) return;
    const unbound = (p: Pair) => !port.readBinding(db, { kind: 'wps_member', projectId, userId: p.userId });
    const missing = users.filter(unbound);
    if (!missing.length) return;
    const existing = users.filter(p => !missing.includes(p));
    if (existing.some(p => !this.current(p))) return;
    // Keep an existing group available if an added account cannot be looked up.
    const proofs = await Promise.all(users.map(p => verifyPilotUser(db, this.opts, p.userId, p.wpsUserId))).catch(error => {
      if (!project) throw error;
      log.warn('wps_pilot_enrollment_unavailable', {});
    });
    if (!proofs) return;
    db.tx(() => {
      if (this.stopped || this.opts.paused() || port.readBinding(db, target)?.view.version !== project?.version ||
          !missing.every(unbound) || existing.some(p => !this.current(p)) ||
          proofs.some((proof, i) => !proof || proof.email !== this.account(users[i]!)?.email)) return;
      const checkedAt = new Date().toISOString();
      const base = { version: 1, checkedAt, tenantId: companyId };
      if (!project && port.writeBinding(db, { target, view: { ...base, state: 'ready', connectionRef: 'wps-official' } }, 0) !== 'applied')
        throw new Error('wps_connection_conflict');
      for (const pair of missing) {
        if (port.writeBinding(db, { target: { kind: 'wps_member', projectId, userId: pair.userId },
          view: { ...base, ...pair, state: 'verified' }, wpsBindingVersion: project?.version ?? 1 }, 0) !== 'applied') throw new Error('wps_pair_conflict');
      }
      recordP1Audit(db, { kind: 'service', issuer: 'starmate', subjectId: 'wps-pilot', traceId: randomUUID() },
        { action: project ? 'wps.pilot.members_enrolled' : 'wps.pilot.enrolled', targetType: 'project', projectId, targetId: projectId,
          summary: `已核验并绑定 ${missing.length} 名 WPS 试点成员` }, checkedAt);
    });
  }

  private async check(pair: Pair, key: string) {
    if (this.current(pair)?.bindingKey !== key) return false;
    const account = await verifyPilotUser(this.opts.db, this.opts, pair.userId, pair.wpsUserId);
    return !!account && this.current(pair)?.bindingKey === key;
  }

  /** Only disclose a pending launch to its bound enterprise account. No WPS exchange here. */
  private canHost(id: string) {
    return this.opts.meetings && (!this.opts.meetingHosts || this.opts.meetingHosts.includes(id));
  }

  get importOnly() { return this.opts.sharedApp==='secondary'; }

  hasMeetingGrant(caller: CallerContext, projectId: string) {
    const { pilot, minutes, gateway } = this.opts;
    if (!minutes || !this.canHost(caller.subjectId) || !(gateway.hostTranscript || gateway.personalTranscript) || projectId !== pilot.projectId) return false;
    const pair = pilot.users.find(p => p.userId === caller.subjectId);
    const bound = pair && this.current(pair);
    if (!bound || bound.caller.issuer !== caller.issuer) return false;
    return minutes.pendingGrants(wpsAccountKey(caller, projectId, bound.bindingKey), caller) > 0;
  }

  private async host(caller: CallerContext, form: {projectId:string}, valid: () => boolean) {
    const { pilot, minutes, gateway } = this.opts;
    const pair = pilot.users.find(p => p.userId === caller.subjectId);
    const bound = pair && this.current(pair);
    if (!minutes || !pair || !bound || !this.canHost(pair.userId) || form.projectId !== pilot.projectId ||
        caller.issuer !== bound.caller.issuer || !valid() || !await this.check(pair, bound.bindingKey)) return;
    const active = () => valid() && this.current(pair)?.bindingKey === bound.bindingKey && !this.opts.paused();
    if (!active()) return;
    return {minutes,gateway,active,account:wpsAccountKey(caller,form.projectId,bound.bindingKey),hostId:pair.wpsUserId};
  }

  async hosted(caller: CallerContext, form: WpsHostedRequest, valid: () => boolean) {
    const host=await this.host(caller,form,valid);
    if (!host) return;
    const {minutes,active,account,hostId,gateway}=host;
    return minutes.hosted({ projectId:form.projectId, caller, active, chatType:'p2p', chatId:hostId, requestId:randomUUID() },
      account,hostId,gateway,form.ticket,form);
  }

  private principal(caller:CallerContext){
    if(this.stopped || caller.kind!=='user')return;
    const {pilot,db}=this.opts,account=requestHash([caller.issuer,caller.subjectId]);
    const pair=pilot.users.find(p=>p.userId===caller.subjectId);
    if(pair){
      const bound=this.current(pair);
      if(bound?.caller.issuer!==caller.issuer)return;
      return {account,hostId:pair.wpsUserId};
    }
    const match=db.get<{email:string}>(`SELECT lower(e.email) AS email FROM auth_users u JOIN auth_directory_emails e ON e.user_id=u.id
      WHERE u.id=? AND u.issuer=? AND (SELECT COUNT(*) FROM auth_directory_emails WHERE lower(email)=lower(e.email))=1`,caller.subjectId,caller.issuer);
    if(!match?.email)return;
    const [user,domain]=match.email.split('@');
    const externalHash=user&&domain&&domain===pilot.externalIdEmailDomain?.toLowerCase()?createHash('sha256').update(user).digest('hex'):undefined;
    return {account,hostId:'oidc',emailHash:requestHash(match.email),externalHash};
  }

  async meetingAccess(caller:CallerContext,form:WpsConnectionRequest,valid:()=>boolean){
    if(form.projectId && form.projectId!==this.opts.pilot.projectId)return;
    const actor=this.principal(caller);
    if(!actor||!valid()||(this.opts.paused()&&!['disconnect','status'].includes(form.command.op)))return;
    const result=await this.opts.gateway.meetingAccess?.({...actor,command:form.command});
    if(valid()&&requestHash(this.principal(caller)??null)===requestHash(actor))return result;
  }

  private readonly groupReads = new MinuteLimit(12);

  /** App credentials are held by the gateway. A private turn cannot supply a chat ID or a sender. */
  async groupHistory(caller: CallerContext, q: Exclude<MyHistoryQuery, {kind:'notes'}>,
    valid: () => boolean): Promise<HistoryRead | undefined> {
    const { pilot, gateway, companyId, db } = this.opts;
    const pair = pilot.users.find(p => p.userId === caller.subjectId);
    const bound = pair && this.current(pair);
    if (caller.kind !== 'user' || !pair || !bound || caller.issuer !== bound.caller.issuer || !gateway.groupName) return;
    const active = () => valid() && this.current(pair)?.bindingKey === bound.bindingKey &&
      this.access.allows(caller, 'read', {kind:'project', projectId:pilot.projectId});
    if (!active()) return;
    this.groupReads.take(pair.userId);
    if (!await this.check(pair, bound.bindingKey) || !active()) return;
    const groups = [];
    for (const chatId of pilot.groups) {
      const members = wpsGroupUsers(pilot, chatId);
      if (!members.includes(pair) || !members.every(member => this.current(member)) || !active()) continue;
      // groupName is also an exact, live roster check. Never resolve against a cached display name.
      const title = await gateway.groupName({chatId}).catch(() => undefined);
      if (!title || !active()) continue;
      const key = 'G-' + requestHash([companyId, bound.bindingKey, chatId]).slice(-12);
      groups.push({chatId, members, key, name:title.name});
    }
    if (!active()) return;
    if (q.kind === 'groups') {
      return {active, data:{source:'本人所在且已核验的 WPS 群', groups:groups.map(({key,name}) => ({key,name}))}};
    }
    const matches = groups.filter(g => g.key === q.group || g.name === q.group);
    const group = matches[0];
    if (!group || matches.length !== 1) return;
    const {chatId, members, name} = group;
    const current = () => active() && members.every(member => !!this.current(member));
    const now = Math.floor(Date.now() / 1000);
    const since = q.from ? midnight(q.from) / 1000 : now - (q.hours ?? 24) * 3600 + 1;
    const until = q.to ? Math.min(now, midnight(q.to) / 1000 + 86399) : now;
    if (since <= 0 || since >= until || until - since > 7 * 86400) return;
    const senders = new Map(members.map(m => [m.wpsUserId, {
      self:m === pair, name:db.get<{name:string}>('SELECT display_name AS name FROM auth_users WHERE id=?',m.userId)?.name,
    }]));
    const messages = [];
    // Read newest days first. Each gateway request is limited to one day and revalidates membership.
    for (let end = until; end > since && messages.length < 50;) {
      if (!current()) return;
      const start = Math.max(since, end - 86399);
      const page = await gateway.history({chatId, since:start, until:end});
      for (const m of page.messages) {
        const sender = senders.get(m.senderId);
        if (!sender || m.at < start || m.at > end) continue;
        messages.push({...sender, at:localTime(m.at * 1000), text:m.text});
      }
      end = start - 1;
    }
    if (!current() || !await this.check(pair, bound.bindingKey) || !current() ||
        (await gateway.groupName({chatId})).name !== name || !current()) return;
    const recent = messages.sort((a,b) => a.at.localeCompare(b.at)).slice(-50);
    return {active:current, data:{source:'WPS 群文字消息', name, from:localTime(since*1000), to:localTime(until*1000),
      returned:recent.length, mine:recent.filter(m=>m.self).length, messages:recent}};
  }

  async cliRead(caller:CallerContext,operation:WpsCliRead,valid:()=>boolean){
    const actor=this.principal(caller);
    const active=()=>valid()&&!this.opts.paused()&&requestHash(this.principal(caller)??null)===requestHash(actor);
    if(!actor||!active())return;
    const result=await this.opts.gateway.cliRead?.({...actor,operation});
    if(active())return result;
  }

  async importMeeting(caller: CallerContext, form: WpsMeetingImport | WpsMeetingConfirmation, valid: () => boolean) {
    const { pilot, minutes, gateway } = this.opts;
    const pair = pilot.users.find(p => p.userId === caller.subjectId);
    const bound = pair && this.current(pair);
    if (!minutes || !pair || !bound || !valid() || !this.hasMeetingGrant(caller, form.projectId) || !await this.check(pair, bound.bindingKey)) return;
    const active = () => valid() && !this.opts.paused() && this.current(pair)?.bindingKey === bound.bindingKey;
    if (!active()) return;
    const result = await minutes.grant({ projectId: form.projectId, caller, chatType: 'p2p', chatId: pair.wpsUserId,
      requestId: randomUUID(), active }, wpsAccountKey(caller, form.projectId, bound.bindingKey), form);
    if (!active()) return;
    if (result.saved && 'meetingId' in form) {
      const link = result.message.split('\n').at(-1);
      if (link?.startsWith(this.opts.origin + '/#/v3/meetings/')) {
        await gateway.send({ target: 'user', id: pair.wpsUserId, text: '已整理你导入的本场转写，仅本人可见。\n' + link })
          .catch(() => log.warn('wps_meeting_receipt_unconfirmed', {}));
      }
    }
    return result;
  }

  /** A webview can prove control of a provisioned account, never create or rebind one. */
  async webLogin(code: string) {
    const { gateway, pilot, companyId, db } = this.opts;
    const proof = await gateway.login({ code });
    if (proof.companyId !== companyId) return;
    const pair = pilot.users.find(user => user.wpsUserId === proof.wpsUserId);
    if (!pair) return;
    const bound = this.current(pair);
    if (!bound || !await this.check(pair, bound.bindingKey)) return;
    const profile = db.get<{ displayName: string }>('SELECT display_name AS displayName FROM auth_users WHERE id=?', pair.userId);
    if (!profile) return;
    const active = () => this.current(pair)?.bindingKey === bound.bindingKey;
    const account = wpsAccountKey(bound.caller, pilot.projectId, bound.bindingKey);
    const minutes = this.opts.minutes;
    const grants = minutes && this.canHost(pair.userId) && gateway.hostTranscript ? {
      pending: (projectId: string) => projectId === pilot.projectId && active() ? minutes.pendingGrants(account, bound.caller) : 0,
      submit: async (form: WpsMeetingGrant, valid: () => boolean) => {
        if (form.projectId !== pilot.projectId || !valid() || !await this.check(pair, bound.bindingKey) || !valid()) return;
        return minutes.grant({ projectId: pilot.projectId, caller: bound.caller, chatType: 'p2p',
          chatId: pair.wpsUserId, requestId: randomUUID(), active: () => valid() && active() }, account, form);
      },
    } : undefined;
    return {
      userId: pair.userId, issuer: bound.caller.issuer, displayName: profile.displayName, expiresIn: proof.expiresIn,
      active, grants,
      recheck: () => this.check(pair, bound.bindingKey),
    };
  }

  private async notify(caller: CallerContext, card: { summary: string; path: string }, allowed: () => boolean) {
    const pair = this.opts.pilot.users.find(p => p.userId === caller.subjectId);
    const bound = pair && this.current(pair);
    if (!pair || !bound || bound.caller.issuer !== caller.issuer || !allowed()) throw new OutboxCancelledError();
    const ok = await this.check(pair, bound.bindingKey).catch(() => { throw new OutboxRetryableError('wps_member_unavailable'); });
    if (!ok || !allowed() || !(card.path.startsWith('/#/v3/w/') || card.path.startsWith('/#/v3/meetings/' + encodeURIComponent(this.opts.pilot.projectId) + '?shell=3'))) throw new OutboxCancelledError();
    return this.opts.gateway.send({ target: 'user', id: pair.wpsUserId, text: card.summary + '\n' + this.opts.origin + card.path });
  }

  private async receive(m: WpsRobotMessage) {
    const { chatDb, gateway, companyId, pilot, conversation } = this.opts;
    const pair = pilot.users.find(p => p.wpsUserId === m.senderId);
    const age = Date.now() / 1000 - m.sendTime;
    if (!pair || m.companyId !== companyId || age < -60 || age > 300) return;
    const groupActive = (chatId: string) => {
      const members = wpsGroupUsers(pilot, chatId);
      return members.includes(pair) && members.every(p => !!this.current(p));
    };
    if (m.chatType === 'group' && !groupActive(m.chatId)) return;
    const id = requestHash([companyId, m.chatId, m.messageId]);
    if (chatDb.get('SELECT 1 FROM wps_receipts WHERE id=?', id)) return;
    const bound = this.current(pair);
    if (!bound) return;
    const { caller, bindingKey } = bound;
    const account = wpsAccountKey(caller, pilot.projectId, bindingKey);
    // One WPS app can deliver the same DM to multiple installations. Ignore a
    // foreign code before dispatch, even when the user is a member of both.
    const decision = m.chatType === 'p2p' ? wpsDecision.exec(m.text) : null;
    const code = decision?.[2]?.toUpperCase();
    if (this.opts.sharedApp && m.chatType === 'p2p') {
      if (code ? !conversation.ownsCode(account, code) :
        wpsPendingMeetings(m) ? !this.canHost(pair.userId) || !wpsPendingMeetings(m, this.opts.sharedApp) : this.opts.sharedApp === 'secondary') return;
    }
    if (!await this.check(pair, bindingKey)) return;
    const active = (originGroup?: string) => this.current(pair)?.bindingKey === bindingKey &&
      (m.chatType !== 'group' || groupActive(m.chatId)) && (originGroup === undefined || groupActive(originGroup));
    if (!chatDb.run("INSERT OR IGNORE INTO wps_receipts VALUES(?,?,'processing')", id, Date.now()).changes) return;
    const respond = async () => {
      let status = 'completed';
      try {
        const replies = await conversation.handle({ projectId: pilot.projectId, caller, bindingKey, active, chatType: m.chatType,
          chatId: m.chatId, text: m.text, requestId: id, sourceMessageId: m.messageId,
          ...(m.quoteMsgId ? { quoteMsgId: m.quoteMsgId } : {}) }).catch(() => {
          status = 'rejected';
          return [{ target: 'user' as const, text: '此次请求未能完成，请到星伴核对项目权限和任务状态。' }];
        });
        for (const reply of replies) {
          const parsed = WpsReply.parse(reply);
          const { target, text, card, targetId: requestedTarget, replyTo: requestedReply } = parsed;
          const targetId = requestedTarget ?? (target === 'chat' ? m.chatId : m.senderId);
          const replyTo = requestedReply ?? (target === 'chat' && m.chatType === 'group' ? m.messageId : undefined);
          if (!await this.check(pair, bindingKey) || !active() || (target === 'chat' && !groupActive(targetId))) { status = 'revoked'; break; }
          if (card?.updateMessageId) {
            try {
              await gateway.send({ target, id: targetId, text, card });
              conversation.updated(account, card.cardId, card.updateMessageId);
            } catch {
              // The decision is committed. Only the same in-place update can be retried.
              status = 'delivery_unconfirmed';
              log.warn('wps_card_update_unconfirmed', {});
            }
            continue;
          }
          const sent = await gateway.send({ target, id: targetId, text, ...(card ? { card } : {}), ...(replyTo ? { replyTo } : {}) });
          if (card && !sent.textFallback) conversation.recordApprovalCard(card.cardId, account, sent.messageId);
        }
      } catch {
        status = 'delivery_unconfirmed';
        log.warn('wps_reply_unconfirmed', {});
      } finally {
        chatDb.run('UPDATE wps_receipts SET status=? WHERE id=?', status, id);
      }
    };

    // Only detach a live private minutes confirmation. Task cards take precedence in WpsConversation.
    if (!this.opts.minutes || decision?.[1] !== '确认' || !code || m.messageId.startsWith('card:') ||
        !chatDb.get(`SELECT 1 FROM wps_minutes WHERE account_key=? AND code=? AND state='proposed'
          AND body IS NOT NULL AND expires_at>? AND NOT EXISTS (
            SELECT 1 FROM wps_approval_messages WHERE account_key=? AND card_id=?)`, account, code, Date.now(), account, code)) return respond();
    const pending = respond().catch(() => { log.warn('wps_meeting_reply_unconfirmed', {}); });
    this.meetingReplies.add(pending);
    void pending.then(() => this.meetingReplies.delete(pending));
  }

  /** 会后私信主持人，确认前只有会议主题和时间，不读取转写。结果不明时不重发。 */
  private async announceMeetings() {
    const { gateway, minutes, pilot, meetings } = this.opts;
    if (!minutes || !meetings) return;
    const known = minutes.knownMeetings();
    const start = Math.max(minutes.sinceMs() ?? 0, this.opts.meetingStart ?? 0);
    const personal = (this.opts.workbenchEntry || !this.opts.web) && !!gateway.personalTranscript;
    const sinceMs = personal || (this.opts.web && gateway.hostTranscript) ? start : undefined;
    const result = await gateway.meetings({ known, ...(sinceMs ? { sinceMs } : {}),
      ...(personal && sinceMs ? { personalConfirmation:true } : {}) });
    if (this.stopped) return;
    for (const meeting of result.meetings) {
      if ((!meeting.resource && !sinceMs) || meeting.endedAt * 1000 < start) continue;
      const pair = pilot.users.find(user => user.wpsUserId === meeting.hostId), bound = pair && this.current(pair);
      if (!pair || !this.canHost(pair.userId) || !bound || this.stopped || !await this.check(pair, bound.bindingKey)) continue;
      const account = wpsAccountKey(bound.caller, pilot.projectId, bound.bindingKey);
      const notice = minutes.announce(meeting, bound.caller, account);
      // Both installations discover the meeting. Only the primary sends unsolicited prompts.
      if (!notice || this.opts.sharedApp === 'secondary') continue;
      try {
        const text = notice.text + (this.opts.origin ? '\n' + this.opts.origin + '/#/v3/meetings/' +
          encodeURIComponent(pilot.projectId) + '?shell=3' : '');
        const sent = await gateway.send({ target:'user', id:pair.wpsUserId, text, meetingCard:notice.meetingCard });
        if (!sent.textFallback) minutes.recordCard(account,notice.meetingCard.code,sent.messageId);
      } catch { log.warn('wps_meeting_notice_unconfirmed', {}); }
    }
  }

  private async refreshApprovals() {
    const { conversation, gateway, pilot } = this.opts;
    const updates = conversation.pendingUpdates();
    const minutes = this.opts.minutes;
    const meetings = this.opts.sharedApp !== 'secondary' && this.opts.meetings ? minutes?.cardUpdates() : undefined;
    if (!updates.length && !meetings?.length) return;
    const accounts = new Map<string, { pair: Pair; bindingKey: string }>();
    for (const pair of pilot.users) {
      const bound = this.current(pair);
      if (bound) accounts.set(wpsAccountKey(bound.caller, pilot.projectId, bound.bindingKey), { pair, bindingKey: bound.bindingKey });
    }
    for (const row of meetings ?? []) {
      const recipient = accounts.get(row.account_key);
      if (!recipient || !this.canHost(recipient.pair.userId) || !await this.check(recipient.pair, recipient.bindingKey)) continue;
      try {
        await gateway.send({ target:'user', id:recipient.pair.wpsUserId, text:'会议纪要',
          meetingCard:{state:row.state,messageId:row.message_id} });
        minutes!.cardUpdated(row.id,row.message_id);
      } catch { log.warn('wps_meeting_card_update_unconfirmed', {}); }
    }
    for (const row of updates) {
      const recipient = accounts.get(row.account_key);
      if (!recipient || !await this.check(recipient.pair, recipient.bindingKey)) continue;
      const card = approvalCard(row.pending_text, row.card_id, row.outcome, row.message_id);
      try {
        await gateway.send({ target: 'user', id: recipient.pair.wpsUserId, text: row.pending_text, card });
        conversation.updated(row.account_key, row.card_id, row.message_id);
      } catch { log.warn('wps_card_update_unconfirmed', {}); }
    }
  }

  async poll() {
    const { gateway, chatDb, companyId } = this.opts;
    this.opts.minutes?.expire();
    const { message, connected, companyId: tenant } = await gateway.pull({});
    if (tenant !== companyId) throw new Error('wps_tenant_mismatch');
    if (!this.opts.paused() && Date.now() >= this.nextEnrollment) {
      await this.enroll();
      this.nextEnrollment = Date.now() + 60_000;
      chatDb.run('DELETE FROM wps_receipts WHERE received_at<?', Date.now() - 86400_000);
    }
    if (!this.stopped && !this.opts.paused() && Date.now() >= this.nextUpdates) {
      this.nextUpdates = Date.now() + 30_000;
      await this.refreshApprovals().catch(() => { log.warn('wps_card_refresh_failed', {}); });
    }
    if (message && !this.stopped) {
      await this.receive(message);
      await gateway.ack({ chatId: message.chatId, messageId: message.messageId });
    }
    const { groups, pilot } = this.opts;
    if (groups && gateway.groupName && !this.stopped && !this.opts.paused() && !this.naming && Date.now() >= groups.nextNameSync) {
      this.naming = groups.refreshNames(gateway.groupName, chatId => wpsGroupUsers(pilot, chatId).every(pair => !!this.current(pair)))
        .catch(() => { log.warn('wps_group_name_unavailable'); })
        .finally(() => { this.naming = undefined; });
    }
    // 查询会议较慢，不阻塞消息收取。
    if (!this.stopped && !this.opts.paused() && !this.announcing && Date.now() >= this.nextMeetings) {
      this.nextMeetings = Date.now() + 5 * 60_000;
      this.announcing = true;
      void this.announceMeetings().catch(() => { log.warn('wps_meetings_unavailable', {}); }).finally(() => { this.announcing = false; });
    }
    this.health(connected && this.opts.pilot.users.every(p => !!this.current(p)));
    return !!message;
  }

  private health(ok: boolean) {
    if (ok === this.healthy) return;
    this.healthy = ok;
    if (ok) log.info('wps_pilot_connected', {});
    else log.warn('wps_pilot_unavailable', {});
  }

  start() {
    const loop = () => {
      if (this.stopped) return;
      this.polling = this.poll().catch(() => { this.health(false); return false; }).then(more => {
        if (!this.stopped) this.timer = setTimeout(loop, more ? 10 : 1500).unref();
      });
    };
    loop();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.polling;
    await this.naming;
    await Promise.all(this.meetingReplies);
  }
}
