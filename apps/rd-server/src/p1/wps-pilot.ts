import { randomUUID } from 'node:crypto';
import { requestHash, WpsReply, type CallerContext, type WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import { log } from '../log';
import { OutboxCancelledError, OutboxRetryableError, type OutboxChannel } from '../outbox';
import type { WpsPilotOptions } from '../wps-gateway-client';
import { P1Attention } from './attention';
import type { P1IntegrationsHttpOptions } from './integrations-http';
import { recordP1Audit, SqliteProjectAccess } from './project-access';
import { wpsAccountKey, type WpsConversation } from './wps-conversation';
import type { WpsMinutes } from './wps-minutes';
import { verifyPilotUser } from './wps-integration-port';
import { WpsNotifications } from './wps-notify';

type Options = WpsPilotOptions & Pick<P1IntegrationsHttpOptions, 'db' | 'port'> & {
  chatDb: Db;
  conversation: Pick<WpsConversation, 'handle'>;
  minutes?: WpsMinutes;
  origin: string;
  paused: () => boolean;
};
type Pair = WpsPilotOptions['pilot']['users'][number];

export class WpsPilotBridge {
  private readonly access: SqliteProjectAccess;
  readonly notifications: WpsNotifications;
  readonly reminders: OutboxChannel;
  private timer?: NodeJS.Timeout;
  private polling?: Promise<void>;
  private stopped = false;
  private nextEnrollment = 0;
  private nextMeetings = 0;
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
    db.run("UPDATE outbox SET state='unknown',last_error='interrupted' WHERE channel IN ('wps_notify','im_wps') AND state='sending'");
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

  // Provision the configured members on first use and add newly configured members to
  // an existing project binding. Never overwrite a disabled or changed project binding.
  private async enroll() {
    const { db, port, pilot: { projectId, users }, companyId } = this.opts;
    const target = { kind: 'wps' as const, projectId };
    const existing = port.readBinding(db, target);
    if (existing && (existing.view.state !== 'ready' || !('tenantId' in existing.view) ||
        existing.view.tenantId !== companyId || existing.view.connectionRef !== 'wps-official')) return;
    const proofs = await Promise.all(users.map(p => verifyPilotUser(db, this.opts, p.userId, p.wpsUserId)));
    if (this.stopped || this.opts.paused() || proofs.some((proof, i) => !proof || proof.email !== this.account(users[i]!)?.email)) return;
    db.tx(() => {
      const currentProject = port.readBinding(db, target);
      if (currentProject && (currentProject.view.state !== 'ready' || !('tenantId' in currentProject.view) ||
          currentProject.view.tenantId !== companyId || currentProject.view.connectionRef !== 'wps-official')) return;
      const checkedAt = new Date().toISOString();
      const projectVersion = currentProject?.view.version ?? 1;
      if (!currentProject && port.writeBinding(db, { target, view: { version: projectVersion, checkedAt, tenantId: companyId,
        state: 'ready', connectionRef: 'wps-official' } }, 0) !== 'applied') throw new Error('wps_connection_conflict');
      let enrolled = 0;
      for (const pair of users) {
        const memberTarget = { kind: 'wps_member' as const, projectId, userId: pair.userId };
        const currentMember = port.readBinding(db, memberTarget);
        if (currentMember?.view.state === 'verified' && currentMember.wpsBindingVersion === projectVersion &&
            'wpsUserId' in currentMember.view && currentMember.view.wpsUserId === pair.wpsUserId &&
            currentMember.view.tenantId === companyId) continue;
        const memberVersion = currentMember?.view.version ?? 0;
        if (port.writeBinding(db, { target: { kind: 'wps_member', projectId, userId: pair.userId },
          view: { version: memberVersion + 1, checkedAt, tenantId: companyId, ...pair, state: 'verified' },
          wpsBindingVersion: projectVersion }, memberVersion) !== 'applied') throw new Error('wps_pair_conflict');
        enrolled++;
      }
      if (enrolled || !currentProject) recordP1Audit(db, { kind: 'service', issuer: 'starmate', subjectId: 'wps-pilot', traceId: randomUUID() },
        { action: currentProject ? 'wps.pilot.members_enrolled' : 'wps.pilot.enrolled', targetType: 'project', projectId, targetId: projectId,
          summary: currentProject ? `已为现有 WPS 项目连接补充 ${enrolled} 名试点成员` : `已核验并绑定 ${users.length} 名 WPS 试点成员` }, checkedAt);
    });
  }

  private async check(pair: Pair, key: string) {
    if (this.current(pair)?.bindingKey !== key) return false;
    const account = await verifyPilotUser(this.opts.db, this.opts, pair.userId, pair.wpsUserId);
    return !!account && this.current(pair)?.bindingKey === key;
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
    return {
      userId: pair.userId, issuer: bound.caller.issuer, displayName: profile.displayName, expiresIn: proof.expiresIn,
      active: () => this.current(pair)?.bindingKey === bound.bindingKey,
      recheck: () => this.check(pair, bound.bindingKey),
    };
  }

  private async notify(caller: CallerContext, card: { summary: string; path: string }, allowed: () => boolean) {
    const pair = this.opts.pilot.users.find(p => p.userId === caller.subjectId);
    const bound = pair && this.current(pair);
    if (!pair || !bound || bound.caller.issuer !== caller.issuer || !allowed()) throw new OutboxCancelledError();
    const ok = await this.check(pair, bound.bindingKey).catch(() => { throw new OutboxRetryableError('wps_member_unavailable'); });
    if (!ok || !allowed() || !card.path.startsWith('/#/v3/w/')) throw new OutboxCancelledError();
    return this.opts.gateway.send({ target: 'user', id: pair.wpsUserId, text: card.summary + '\n' + this.opts.origin + card.path });
  }

  private async receive(m: WpsRobotMessage) {
    const { chatDb, gateway, companyId, pilot, conversation } = this.opts;
    const pair = pilot.users.find(p => p.wpsUserId === m.senderId);
    const age = Date.now() / 1000 - m.sendTime;
    if (!pair || m.companyId !== companyId || age < -60 || age > 300 ||
        (m.chatType === 'group' && !pilot.groups.includes(m.chatId))) return;
    const id = requestHash([companyId, m.chatId, m.messageId]);
    if (chatDb.get('SELECT 1 FROM wps_receipts WHERE id=?', id)) return;
    const bound = this.current(pair);
    if (!bound || !await this.check(pair, bound.bindingKey)) return;
    const { caller, bindingKey } = bound;
    const active = () => this.current(pair)?.bindingKey === bindingKey;
    if (!chatDb.run("INSERT OR IGNORE INTO wps_receipts VALUES(?,?,'processing')", id, Date.now()).changes) return;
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
        const { target, text, targetId: requestedTarget, replyTo: requestedReply } = parsed;
        const targetId = requestedTarget ?? (target === 'chat' ? m.chatId : m.senderId);
        if (target === 'chat' && !pilot.groups.includes(targetId)) throw new Error('wps_target_invalid');
        const replyTo = requestedReply ?? (target === 'chat' && m.chatType === 'group' ? m.messageId : undefined);
        if (!await this.check(pair, bindingKey)) { status = 'revoked'; break; }
        await gateway.send({ target, id: targetId, text, ...(replyTo ? { replyTo } : {}) });
      }
    } catch {
      status = 'delivery_unconfirmed';
      log.warn('wps_reply_unconfirmed', {});
    } finally {
      chatDb.run('UPDATE wps_receipts SET status=? WHERE id=?', status, id);
    }
  }

  /** 会后私信主持人，确认前只有会议主题和时间，不读取转写。结果不明时不重发。 */
  private async announceMeetings() {
    const { gateway, minutes, pilot, meetings } = this.opts;
    if (!minutes || !meetings) return;
    const result = await gateway.meetings({ known: minutes.knownMeetings() });
    if (this.stopped) return;
    for (const meeting of result.meetings) {
      const pair = pilot.users.find(user => user.wpsUserId === meeting.hostId), bound = pair && this.current(pair);
      if (!pair || !bound || this.stopped || !await this.check(pair, bound.bindingKey)) continue;
      const text = minutes.announce(meeting, bound.caller, wpsAccountKey(bound.caller, pilot.projectId, bound.bindingKey));
      if (text) await gateway.send({ target: 'user', id: pair.wpsUserId, text }).catch(() => { log.warn('wps_meeting_notice_unconfirmed', {}); });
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
    if (message && !this.stopped) {
      await this.receive(message);
      await gateway.ack({ chatId: message.chatId, messageId: message.messageId });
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
  }
}
