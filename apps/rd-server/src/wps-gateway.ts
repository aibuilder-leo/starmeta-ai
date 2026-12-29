import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TLSSocket } from 'node:tls';
import { P1IntegrationId, requestHash, wpsDecision, WpsGatewayRpc, wpsGroupProgress, wpsGroupSupplement, wpsGroupSyncConfig, wpsGroupUsers, wpsPendingMeetings, WpsPilot, WpsRobotMessage,
  type WpsGroupSyncConfig, type WpsMeetingOffer, type WpsSharedApp } from '@starmeta-ai/contracts/rd';
import { acquireDataDirLock } from './lock';
import { log } from './log';
import { OutboxRetryableError } from './outbox';
import { approvalCard } from './p1/wps-native-card';
import { OfficialWpsClient } from './wps-official';
import { MeetingAccess } from './wps-meeting-access';
import { WpsHistorySync } from './wps-history';
import { startWpsStream } from './wps-stream';
import { normalizeWpsGroupMessage } from './wps-stream-event';

export interface WpsGatewayOptions {
  host: string;
  port: number;
  tlsDir: string;
  dataDir: string;
  appId: string;
  appSecret: string;
  companyId: string;
  pilot: WpsPilot;
  sharedApp?: WpsSharedApp;
  /** A shared bot does not imply a shared device OAuth client. */
  personalApp?: {appId:string;appSecret:string};
  syncPrivate?: boolean;
  syncGroups?: WpsGroupSyncConfig;
  /** 读取试点成员主持的会议。需要另外申请会议权限，部署入口默认开启。 */
  meetings?: boolean;
  meetingHosts?: string[];
  cliPath?: string | undefined;
  webOrigin?: string;
  httpProxy?: string;
  proxyServerName?: string;
  /** Client certificate directory for the HTTPS egress proxy. Defaults to the gateway TLS directory. */
  proxyTlsDir?: string;
}

const maxBytes = 32 * 1024;
const retentionMs = 10 * 60_000;

function inbox(db: DatabaseSync, scope: string, syncGroups?: WpsGroupSyncConfig) {
  db.exec('PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS inbox (' +
    'scope TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL, received INTEGER NOT NULL, ' +
    'body TEXT, PRIMARY KEY (chat_id, message_id)) STRICT');
  const purge = db.prepare('DELETE FROM inbox WHERE scope<>? OR received<?');
  const expire = () => purge.run(scope, Date.now() - retentionMs);
  expire();
  const existing = db.prepare('SELECT body FROM inbox WHERE chat_id=? AND message_id=?');
  const complete = db.prepare('UPDATE inbox SET body=? WHERE chat_id=? AND message_id=? AND body IS NOT NULL');
  const needsQuote = (m: WpsRobotMessage) => m.chatType === 'group' && !m.quoteMsgId &&
    syncGroups?.groups.includes(m.chatId) && (wpsGroupProgress(m.text) || wpsGroupSupplement(m.text));
  const count = db.prepare('SELECT count(*) AS n FROM inbox WHERE body IS NOT NULL');
  const put = db.prepare('INSERT INTO inbox (scope, chat_id, message_id, received, body) VALUES (?,?,?,?,?)');
  const pending = db.prepare('SELECT received,body FROM inbox WHERE body IS NOT NULL ORDER BY rowid');
  const ack = db.prepare('UPDATE inbox SET body=NULL WHERE chat_id=? AND message_id=?');
  return {
    expire,
    put(message: WpsRobotMessage, fromHistory = false) {
      expire();
      const prior = existing.get(message.chatId, message.messageId);
      if (prior) {
        // A signed mention may arrive without the reference present in authenticated history.
        // Fill only the missing ID on the same pending message. Never resurrect an acknowledged row.
        if (fromHistory && message.quoteMsgId && prior.body) {
          const original = WpsRobotMessage.parse(JSON.parse(String(prior.body)));
          if (needsQuote(original) && original.senderId === message.senderId && original.text === message.text &&
              original.companyId === message.companyId && message.chatType === 'group') {
            complete.run(JSON.stringify({ ...original, quoteMsgId: message.quoteMsgId }), message.chatId, message.messageId);
          }
        }
        return false;
      }
      if (Number(count.get()?.n) >= 200) throw new Error('wps.inbox_full');
      put.run(scope, message.chatId, message.messageId, Date.now(), JSON.stringify(message));
      return true;
    },
    first() {
      expire();
      for (const row of pending.iterate()) {
        const message = WpsRobotMessage.parse(JSON.parse(String(row.body)));
        // Leave room for two history polls without holding up approvals or other messages.
        if (needsQuote(message) && Date.now() - Number(row.received) < 12_000) continue;
        return message;
      }
      return null;
    },
    ack(chatId: string, messageId: string) {
      // 核心区确认后立即抹除正文。短期保留消息 ID，防止 WPS 重投时重新入队。
      ack.run(chatId, messageId);
    },
  };
}

async function json(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') ||
    Number(req.headers['content-length']) > maxBytes || req.headers['content-encoding']) return;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) return;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return; }
}

function respond(res: ServerResponse, status: number, body?: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
    ...(status === 200 ? {} : { connection: 'close' }) });
  res.end(JSON.stringify(body ?? { ok: false }));
}

/** 在独立联网区运行。只信任该通道的专用客户端 CA，不转发任意 URL、请求头或卡片内容。 */
export async function launchWpsGateway(opts: WpsGatewayOptions) {
  const { appId, appSecret, tlsDir, dataDir, host, port } = opts;
  if (opts.personalApp && opts.personalApp.appId.trim().toLowerCase() === appId.trim().toLowerCase()) {
    throw new Error('wps_personal_app_conflict');
  }
  const companyId = P1IntegrationId.parse(opts.companyId);
  const pilot = WpsPilot.parse(opts.pilot);
  const syncGroups = wpsGroupSyncConfig(pilot).optional().parse(opts.syncGroups);
  const scope = requestHash([companyId, pilot]);
  const users = new Set(pilot.users.map(user => user.wpsUserId));
  const hosts = new Set(pilot.users.filter(p => !opts.meetingHosts || opts.meetingHosts.includes(p.userId)).map(p => p.wpsUserId));
  let meetingCursor = 0;
  const groupUsers = new Map(pilot.groups.map(chatId => [
    chatId, new Set(wpsGroupUsers(pilot, chatId).map(user => user.wpsUserId)),
  ]));
  const permitted = (m: WpsRobotMessage) => m.companyId === companyId &&
    (wpsPendingMeetings(m) ? !!opts.meetings && wpsPendingMeetings(m, opts.sharedApp)
      : opts.sharedApp !== 'secondary' || m.chatType !== 'p2p' || wpsDecision.test(m.text)) &&
    (m.chatType === 'p2p' ? users : groupUsers.get(m.chatId))?.has(m.senderId);
  const proxyDir = opts.proxyTlsDir ?? tlsDir;
  const proxy = opts.httpProxy ? {
    url: opts.httpProxy,
    ca: readFileSync(join(proxyDir, 'ca.crt')),
    cert: readFileSync(join(proxyDir, 'tls.crt')),
    key: readFileSync(join(proxyDir, 'tls.key')),
    servername: opts.proxyServerName || new URL(opts.httpProxy).hostname,
  } : undefined;
  const client = new OfficialWpsClient({ appId, appSecret, companyId, cliPath: opts.cliPath, webOrigin: opts.sharedApp==='secondary' || opts.personalApp ? undefined : opts.webOrigin, ...(proxy ? { proxy } : {}) });
  // In a secondary installation the robot's OAuth grant belongs to the primary.
  // Never fall back to it, even if the personal Secret was missed in a rollout.
  const oauth = opts.personalApp ?? (opts.sharedApp === 'secondary' ? undefined : { appId, appSecret });
  const personal = opts.personalApp ? new OfficialWpsClient({
    ...opts.personalApp, companyId, cliPath: opts.cliPath, webOrigin:opts.webOrigin, organization: client, ...(proxy ? { proxy } : {}),
  }) : client;
  // 每次收发或读取历史都向 WPS 核对该群的完整成员名单。
  async function verifiedGroup(chatId: string) {
    const members = groupUsers.get(chatId);
    if (members?.size && await client.chatRestrictedTo(chatId, members)) return members;
  }
  // 免登和单次会议授权必须绑定同一应用和 HTTPS 入口。
  const loginScope = oauth && personal.webOrigin ? requestHash([companyId, pilot, personal.webOrigin, oauth.appId]) : undefined;
  let stream: ReturnType<typeof startWpsStream> | undefined;
  let historySync: WpsHistorySync | undefined;
  const server = createServer({
    key: readFileSync(join(tlsDir, 'tls.key')), cert: readFileSync(join(tlsDir, 'tls.crt')),
    ca: readFileSync(join(tlsDir, 'ca.crt')), requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2',
    handshakeTimeout: 5000, headersTimeout: 5000, requestTimeout: 10_000, maxHeaderSize: 8192,
  });
  server.maxConnections = 16;
  const release = acquireDataDirLock(dataDir);
  let db: DatabaseSync | undefined;
  let cleanup: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      clearInterval(cleanup);
      historySync?.stop();
      stream?.stop();
      if (personal !== client) personal.close();
      client.close();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      try { db?.close(); } finally { release(); }
    })();
  }
  try {
    // client.tenant 在获取令牌后比对 /v7/developer/applications/current 返回的企业 ID。
    await client.tenant();
    db = new DatabaseSync(join(dataDir, 'wps-gateway.sqlite'));
    if (personal !== client) await personal.tenant();
    const grants = oauth && new MeetingAccess(personal,
      requestHash([companyId, oauth.appId, pilot.projectId, opts.sharedApp]),oauth.appSecret);
    if (!grants) log.warn('wps_personal_app_missing');
    const queue = inbox(db, requestHash([companyId, appId, pilot, opts.sharedApp, ...(syncGroups ? [syncGroups] : [])]), syncGroups);
    // 核心区断开、没有新消息时也定期清理过期内容。
    cleanup = setInterval(() => {
      try { queue.expire(); } catch { void close(); }
    }, 60_000).unref();
    async function handle(req: IncomingMessage, res: ServerResponse) {
      if (!(req.socket instanceof TLSSocket) || !req.socket.authorized) return respond(res, 403);
      const expectedScope = req.url === '/login' || req.url === '/hostTranscript' ? loginScope : scope;
      if (!expectedScope) return respond(res, 404);
      if (req.headers['x-starmeta-wps-scope'] !== expectedScope) return respond(res, 403);
      if (req.method !== 'POST') return respond(res, 405);
      const raw = await json(req);
      switch (req.url) {
        case '/login': {
          const input = WpsGatewayRpc.login.input.safeParse(raw).data;
          if (!input) return respond(res, 400);
          const account = await personal.login(input.code);
          if (!account || !users.has(account.wpsUserId)) return respond(res, 403);
          return respond(res, 200, account);
        }
        case '/pull': {
          if (!WpsGatewayRpc.pull.input.safeParse(raw).success) return respond(res, 400);
          const message = queue.first();
          if (message && !permitted(message)) return respond(res, 403);
          return respond(res, 200, WpsGatewayRpc.pull.output.parse({
            companyId, connected: stream?.isConnected() ?? false, message,
          }));
        }
        case '/ack': {
          const input = WpsGatewayRpc.ack.input.safeParse(raw).data;
          if (!input) return respond(res, 400);
          queue.ack(input.chatId, input.messageId);
          return respond(res, 200, WpsGatewayRpc.ack.output.parse({ ok: true }));
        }
        case '/user': {
          const input = WpsGatewayRpc.user.input.safeParse(raw).data;
          if (!input) return respond(res, 400);
          if (!users.has(input.userId)) return respond(res, 403);
          const info = await client.activeUser(input.userId);
          return respond(res, 200, WpsGatewayRpc.user.output.parse({ ...info, email: info.email || null }));
        }
        case '/send': {
          const input = WpsGatewayRpc.send.input.safeParse(raw).data;
          if (!input) return respond(res, 400);
          const { id, target, text, targetId, replyTo, card: approval } = input;
          const destination = targetId ?? id;
          if (replyTo && target !== 'chat') return respond(res, 400);
          if (target === 'user' && (!users.has(destination) || !(await client.activeUser(destination)).active)) return respond(res, 403);
          if (target === 'chat' && !await verifiedGroup(destination)) return respond(res, 403);
          if (closing || res.destroyed) return respond(res, 503);
          const pending = approval && !approval.updateMessageId;
          // A sendMsg button emits a normal authenticated DM, even on installations
          // without a separate HTTP callback subscription. Resolve it before sending.
          const direct = pending ? await client.privateChatId(destination).catch(() => undefined) : undefined;
          const native = pending ? direct ? approvalCard(text, approval.cardId, 'pending', undefined, direct).native : undefined : approval?.native;
          if (closing || res.destroyed) return respond(res, 503);
          const card = { kind: native ? 'wps.approval' : 'wps.text', summary: text,
            dedupeKey: requestHash([target, id, text, approval?.cardId ?? '']),
            ...(native ? { nativeCard: native } : {}) };
          let sent: { messageId: string };
          if (approval?.updateMessageId) {
            await client.updateCard(destination, approval.updateMessageId, card);
            sent = { messageId: approval.updateMessageId };
          } else if (target === 'user') {
            sent = await client.sendUserCard(companyId, destination, card);
          } else {
            sent = replyTo ? await client.replyCard(destination, replyTo, card) : await client.sendCard(destination, card);
          }
          return respond(res, 200, WpsGatewayRpc.send.output.parse(pending && !direct ? { ...sent, textFallback: true } : sent));
        }
        case '/groupName': {
          const input = WpsGatewayRpc.groupName.input.safeParse(raw).data;
          if (!input) return respond(res, 400);
          if (!await verifiedGroup(input.chatId)) return respond(res, 403);
          const title = await client.groupName(input.chatId);
          return title ? respond(res, 200, title) : respond(res, 404);
        }
        case '/history': {
          const input = WpsGatewayRpc.history.input.safeParse(raw).data;
          if (!input) return respond(res, 400);
          const members = await verifiedGroup(input.chatId);
          if (!members) return respond(res, 403);
          const messages = new Map<string, NonNullable<ReturnType<typeof normalizeWpsGroupMessage>>>();
          let page: string | undefined;
          for (let count = 0; count < 4; count++) {
            const result = await client.privateMessages(input.chatId, input.since, input.until, page);
            for (const item of result.items) {
              const message = normalizeWpsGroupMessage(item, { companyId, appId, botId: syncGroups?.botId }, input.chatId);
              if (message && members.has(message.senderId)) messages.set(String((item as { id?: unknown }).id), message);
            }
            page = result.nextPageToken;
            if (!page) break;
          }
          // 从最新往前取，控制总长度，再按时间顺序返回。
          let size = 0;
          const recent = [...messages.values()].sort((a, b) => b.at - a.at).slice(0, 50).filter(message => (size += message.text.length + 40) <= 30_000).reverse();
          return respond(res, 200, WpsGatewayRpc.history.output.parse({ messages: recent }));
        }
        case '/meetings': {
          const input = WpsGatewayRpc.meetings.input.safeParse(raw).data;
          if (!opts.meetings) return respond(res, 404);
          if (!input) return respond(res, 400);
          const known = new Set(input.known), found: WpsMeetingOffer[] = [];
          if (input.hostId && !hosts.has(input.hostId)) return respond(res, 403);
          if(input.window){
            if(!input.hostId || input.window.to>Math.floor(Date.now()/1000)+60)return respond(res,400);
            const group=new Set([input.hostId]);
            const {ids,next}=await client.meetingPage(input.hostId,input.window);
            for(let i=0;i<ids.length;i+=4){
              const items=await Promise.all(ids.slice(i,i+4).map(async id=>{
                const meeting=await client.endedMeeting(id,group);
                if(!meeting)return;
                const resource=await client.meetingResource(id);
                return {...meeting,resource:resource??null};
              }));
              for(const item of items)if(item)found.push(item);
            }
            return respond(res,200,WpsGatewayRpc.meetings.output.parse({meetings:found,nextPage:next}));
          }
          const selectedHosts = input.hostId ? new Set([input.hostId]) : hosts;
          const lists = await Promise.allSettled([...selectedHosts].map(user => client.meetingIds(user)));
          if (lists.every(list => list.status === 'rejected')) return respond(res, 503);
          const ids = [...new Set(lists.flatMap(list => list.status === 'fulfilled' ? list.value : []))].filter(id => !known.has(id));
          // Rotate the bounded probe so guest meetings and pending transcripts cannot starve later meetings.
          const start = input.hostId ? 0 : meetingCursor % (ids.length || 1);
          const page = ids.slice(start).concat(ids.slice(0, start)).slice(0, 20);
          if (!input.hostId) meetingCursor = start + page.length;
          let failures = 0;
          for (const id of page) {
            try {
              const meeting = await client.endedMeeting(id, selectedHosts);
              if (!meeting || (input.sinceMs !== undefined && meeting.endedAt * 1000 < input.sinceMs)) continue;
              const resource = await client.meetingResource(id);
              if (resource === undefined) continue;
              // 缺少本人授权时，只有支持此流程的新控制面才能接收无资源的提醒。
              if (resource === null && !input.hostId && (input.sinceMs === undefined || (!loginScope && !input.personalConfirmation))) { failures++; continue; }
              found.push({ ...meeting, resource });
            } catch { failures++; }
          }
          if (failures && !found.length) return respond(res, 503);
          return respond(res, 200, WpsGatewayRpc.meetings.output.parse({ meetings: found }));
        }
        case '/meetingAccess': {
          const input=WpsGatewayRpc.meetingAccess.input.safeParse(raw).data;
          if (!input) return respond(res,400);
          if (!input.emailHash&&!pilot.users.some(u=>u.wpsUserId===input.hostId)) return respond(res,403);
          if (!grants) {
            if (input.command.op==='disconnect') return respond(res,200,{result:{status:'disconnected'},grant:null});
            return respond(res,200,{result:{status:input.command.op==='status'?'disconnected':'unavailable'}});
          }
          return respond(res,200,WpsGatewayRpc.meetingAccess.output.parse(await grants.connect(input)));
        }
        case '/cliRead': {
          const input=WpsGatewayRpc.cliRead.input.safeParse(raw).data;
          if(!input)return respond(res,400);
          if(!input.emailHash&&!pilot.users.some(u=>u.wpsUserId===input.hostId))return respond(res,403);
          if (!grants) return respond(res,200,{result:{status:'unavailable'}});
          const reply=WpsGatewayRpc.cliRead.output.parse(await grants.read(input));
          log.info('wps_cli_read',{operation:input.operation.kind,status:reply.result.status});
          return respond(res,200,reply);
        }
        case '/document': {
          const input=WpsGatewayRpc.document.input.safeParse(raw).data;
          if(!input)return respond(res,400);
          if(!input.emailHash&&!pilot.users.some(u=>u.wpsUserId===input.hostId))return respond(res,403);
          if (!grants) return respond(res,200,{result:{status:'unavailable'}});
          return respond(res,200,WpsGatewayRpc.document.output.parse(await grants.read(input)));
        }
        case '/personalTranscript': {
          const input=WpsGatewayRpc.personalTranscript.input.safeParse(raw).data;
          if (!input) return respond(res,400);
          if (!opts.meetings || !hosts.has(input.hostId)) return respond(res,403);
          if (!grants) return respond(res,200,{result:{status:'unavailable'}});
          return respond(res,200,WpsGatewayRpc.personalTranscript.output.parse(await grants.read(input)));
        }
        case '/hostTranscript': {
          if (!opts.meetings) return respond(res, 404);
          const input = WpsGatewayRpc.hostTranscript.input.safeParse(raw).data;
          if (!input) return respond(res, 400);
          if (!hosts.has(input.hostId)) return respond(res, 403);
          return respond(res, 200, WpsGatewayRpc.hostTranscript.output.parse(await personal.hostTranscript(input)));
        }
        case '/transcript': {
          const input = WpsGatewayRpc.transcript.input.safeParse(raw).data;
          if (!opts.meetings) return respond(res, 404);
          if (!input) return respond(res, 400);
          // 不信任请求里的归属，读取正文前重新核对主持人。
          const meeting = await client.endedMeeting(input.meetingId, hosts);
          if (!meeting || meeting.hostId !== input.hostId) return respond(res, 403);
          return respond(res, 200, WpsGatewayRpc.transcript.output.parse(await client.meetingTranscript(input.meetingId, input.resource)));
        }
        default: return respond(res, 404);
      }
    }
    server.on('request', (req, res) => {
      void handle(req, res).catch(error => respond(res, error instanceof OutboxRetryableError ? 503 : 502));
    });
    server.listen(port, host);
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('wps.gateway_listen_failed');
    stream = startWpsStream({ appId, appSecret, companyId, ...(proxy ? { proxy } : {}), async onMessage(message) {
      if (!permitted(message)) return;
      if (message.chatType === 'group' && !await verifiedGroup(message.chatId)) return;
      if (closing) throw new Error('wps.gateway_closing');
      queue.put(message);
    } });
    if (opts.syncPrivate || syncGroups) {
      historySync = new WpsHistorySync(client, companyId, opts.syncPrivate ? [...users] : [], message => {
        if (closing || !permitted(message)) return;
        const added = queue.put(message, true);
        if (added && message.chatType === 'group') log.info('wps_group_history_received');
      }, Date.now(), syncGroups && { ...syncGroups, appId, verifiedGroup });
      historySync.start();
    }
    return { port: address.port, close };
  } catch (error) {
    await close();
    throw error;
  }
}
