import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TLSSocket } from 'node:tls';
import { P1IntegrationId, requestHash, WpsGatewayRpc, WpsPilot, WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { acquireDataDirLock } from './lock';
import { OutboxRetryableError } from './outbox';
import { OfficialWpsClient } from './wps-official';
import { WpsPrivateSync } from './wps-private';
import { startWpsStream } from './wps-stream';

export interface WpsGatewayOptions {
  host: string;
  port: number;
  tlsDir: string;
  dataDir: string;
  appId: string;
  appSecret: string;
  companyId: string;
  pilot: WpsPilot;
  syncPrivate?: boolean;
  webOrigin?: string;
  httpProxy?: string;
  proxyServerName?: string;
}

const maxBytes = 32 * 1024;
const retentionMs = 10 * 60_000;

function inbox(db: DatabaseSync, scope: string) {
  db.exec('PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS inbox (' +
    'scope TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL, received INTEGER NOT NULL, ' +
    'body TEXT, PRIMARY KEY (chat_id, message_id)) STRICT');
  const purge = db.prepare('DELETE FROM inbox WHERE scope<>? OR received<?');
  const expire = () => purge.run(scope, Date.now() - retentionMs);
  expire();
  const exists = db.prepare('SELECT 1 FROM inbox WHERE chat_id=? AND message_id=?');
  const count = db.prepare('SELECT count(*) AS n FROM inbox WHERE body IS NOT NULL');
  const put = db.prepare('INSERT INTO inbox (scope, chat_id, message_id, received, body) VALUES (?,?,?,?,?)');
  const first = db.prepare('SELECT body FROM inbox WHERE body IS NOT NULL ORDER BY rowid LIMIT 1');
  const ack = db.prepare('UPDATE inbox SET body=NULL WHERE chat_id=? AND message_id=?');
  return {
    expire,
    put(message: WpsRobotMessage) {
      expire();
      if (exists.get(message.chatId, message.messageId)) return;
      if (Number(count.get()?.n) >= 200) throw new Error('wps.inbox_full');
      put.run(scope, message.chatId, message.messageId, Date.now(), JSON.stringify(message));
    },
    first() {
      expire();
      const row = first.get();
      return row ? WpsRobotMessage.parse(JSON.parse(String(row.body))) : null;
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
  const companyId = P1IntegrationId.parse(opts.companyId);
  const pilot = WpsPilot.parse(opts.pilot);
  const scope = requestHash([companyId, pilot]);
  const users = new Set(pilot.users.map(user => user.wpsUserId));
  const groups = new Set(pilot.groups);
  const permitted = (m: WpsRobotMessage) => m.companyId === companyId && users.has(m.senderId) &&
    (m.chatType === 'p2p' || groups.has(m.chatId));
  const proxy = opts.httpProxy ? {
    url: opts.httpProxy,
    ca: readFileSync(join(tlsDir, 'ca.crt')),
    cert: readFileSync(join(tlsDir, 'tls.crt')),
    key: readFileSync(join(tlsDir, 'tls.key')),
    servername: opts.proxyServerName || new URL(opts.httpProxy).hostname,
  } : undefined;
  const client = new OfficialWpsClient({ appId, appSecret, companyId, webOrigin: opts.webOrigin, ...(proxy ? { proxy } : {}) });
  // 只有免登依赖两端声明同一应用和 HTTPS 入口，分批升级不影响既有消息。
  const loginScope = client.webOrigin ? requestHash([companyId, pilot, client.webOrigin, appId]) : undefined;
  let stream: ReturnType<typeof startWpsStream> | undefined;
  let privateSync: WpsPrivateSync | undefined;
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
      privateSync?.stop();
      stream?.stop();
      client.close();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      try { db?.close(); } finally { release(); }
    })();
  }
  try {
    // client.tenant 在获取令牌后比对 /v7/developer/applications/current 返回的企业 ID。
    await client.tenant();
    db = new DatabaseSync(join(dataDir, 'wps-gateway.sqlite'));
    const queue = inbox(db, requestHash([companyId, appId, pilot]));
    // 核心区断开、没有新消息时也定期清理过期内容。
    cleanup = setInterval(() => {
      try { queue.expire(); } catch { void close(); }
    }, 60_000).unref();
    async function handle(req: IncomingMessage, res: ServerResponse) {
      if (!(req.socket instanceof TLSSocket) || !req.socket.authorized) return respond(res, 403);
      const expectedScope = req.url === '/login' ? loginScope : scope;
      if (!expectedScope) return respond(res, 404);
      if (req.headers['x-starmeta-wps-scope'] !== expectedScope) return respond(res, 403);
      if (req.method !== 'POST') return respond(res, 405);
      const raw = await json(req);
      switch (req.url) {
        case '/login': {
          const input = WpsGatewayRpc.login.input.safeParse(raw).data;
          if (!input) return respond(res, 400);
          const account = await client.login(input.code);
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
          const { id, target, text, targetId, replyTo } = input;
          const destination = targetId ?? id;
          if (replyTo && target !== 'chat') return respond(res, 400);
          if (!(target === 'user' ? users : groups).has(destination)) return respond(res, 403);
          if (target === 'user' && !(await client.activeUser(destination)).active) return respond(res, 403);
          if (target === 'chat' && !await client.chatRestrictedTo(destination, users)) return respond(res, 403);
          if (closing || res.destroyed) return respond(res, 503);
          const card = { kind: 'wps.text', summary: text, dedupeKey: requestHash([target, id, text]) };
          const sent = target === 'user' ? await client.sendUserCard(companyId, destination, card) :
            (replyTo ? await client.replyCard(destination, replyTo, card) : await client.sendCard(destination, card));
          return respond(res, 200, WpsGatewayRpc.send.output.parse(sent));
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
      if (message.chatType === 'group' && !await client.chatRestrictedTo(message.chatId, users)) return;
      if (closing) throw new Error('wps.gateway_closing');
      queue.put(message);
    } });
    if (opts.syncPrivate) {
      privateSync = new WpsPrivateSync(client, companyId, [...users], message => {
        if (!closing && permitted(message)) queue.put(message);
      }, Date.now());
      privateSync.start();
    }
    return { port: address.port, close };
  } catch (error) {
    await close();
    throw error;
  }
}
