import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type * as WsPackage from 'ws';
import { readWpsStreamEvent } from '../src/wps-stream-event';
import { startWpsStream, type WpsStreamOptions } from '../src/wps-stream';

// Keep the production endpoint fixed. Only the test constructor redirects to an actual loopback WS server.
const transport = vi.hoisted(() => ({
  url: '', connections: [] as { url: string; options: WebSocket.ClientOptions }[],
}));
vi.mock('ws', async importOriginal => {
  const ws = await importOriginal<typeof WsPackage>();
  return { ...ws, default: class extends ws.WebSocket {
    constructor(url: string, options: WebSocket.ClientOptions) {
      transport.connections.push({ url, options });
      super(transport.url, options);
    }
  } };
});

const app = { appId: 'app-1', appSecret: 'secret-1', companyId: 'tenant-1' };
const now = () => Math.floor(Date.now() / 1000);
const sender = { id: 'employee', type: 'user' };
const bot = { type: 'sp', id: 'service-1', app_id: app.appId };
const text = { type: 'text', id: 'msg-1', content: { text: { content: '你好' } } };
const direct = { company_id: app.companyId, send_time: now(), sender, chat: { type: 'p2p', id: 'chat-1' }, message: text };
const group = { ...direct, chat: { type: 'group', id: 'team' } };
const mention = { id: '0', type: 'user', identity: bot };
const groupText = {
  ...text, mentions: [mention], content: { text: { content: '<at id="0">星伴</at> 派活 修复布局' } },
};

function signed(payload: unknown, time = now(), topic = 'kso.app_chat.message') {
  const nonce = randomBytes(16).toString('hex');
  const key = createHash('md5').update(app.appSecret).digest('hex');
  const cipher = createCipheriv('aes-256-cbc', key, nonce.slice(0, 16));
  const encrypted_data = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]).toString('base64');
  const signature = createHmac('sha256', app.appSecret)
    .update([app.appId, topic, nonce, time, encrypted_data].join(':')).digest('base64url');
  return { topic, operation: 'create', time, nonce, encrypted_data, signature };
}

function signedAction(payload: unknown) {
  const frame = signed(payload, now(), 'kso.app_chat.message_card');
  return { ...frame, operation: 'action' };
}

const read = (payload: unknown) => readWpsStreamEvent(signed(payload), app)?.message;
it('rejects forged, stale and misdirected events before passing text to the pilot', () => {
  const frame = signed(direct);
  for (const invalid of [
    null, {}, direct, { ...frame, signature: 'x'.repeat(43) }, { ...frame, nonce: 'x'.repeat(16) },
    { ...frame, encrypted_data: 'AAAA' }, signed(direct, now() - 310), signed(direct, now() + 310),
  ]) expect(readWpsStreamEvent(invalid, app)).toBeUndefined();
  expect(readWpsStreamEvent(frame, { ...app, appId: 'other' })).toBeUndefined();
  expect(readWpsStreamEvent({ ...frame, operation: 'delete' }, app)?.message).toBeUndefined();
  expect(readWpsStreamEvent(signed(direct, now(), 'kso.app_chat'), app)?.message).toBeUndefined();
  for (const change of [
    { company_id: 'other' }, { app_id: 'another-app' }, { sender: { ...sender, company_id: 'other' } },
    { sender: bot }, { sender: { ...sender, id: app.appId } }, { sender: { ...sender, type: 'app' } },
    { chat: { type: 'unknown', id: 'chat' } }, { message: { ...text, type: 'file' } },
    { message: { ...text, content: { text: 'x'.repeat(5001) } } },
    { message: { ...text, id: 'invalid id' } }, { send_time: -1 },
  ]) expect(read({ ...direct, ...change })).toBeUndefined();
});

it('requires a structured mention of this app and strips its indexed tag only', () => {
  const parse = (message: unknown) => read({ ...group, message });
  expect(parse(groupText)).toEqual({ companyId: app.companyId, senderId: sender.id, messageId: text.id,
    chatId: 'team', chatType: 'group', sendTime: group.send_time, text: '派活 修复布局' });
  const identity = { type: 'sp', id: app.appId };
  expect(parse({ ...groupText, content: { text: '<at id="0">星伴</at> 请联系 <at id="1">同事</at>' },
    mentions: [{ ...mention, identity }, { ...mention, id: '1', identity: sender }] })?.text)
    .toBe('请联系 <at id="1">同事</at>');
  for (const mentions of [
    [], undefined, [{ ...mention, type: 'all' }], [{ ...mention, id: app.appId, identity: sender }],
    [{ ...mention, identity: { ...identity, company_id: 'other' } }],
    [{ ...mention, identity: { ...identity, app_id: 'other' } }],
    [{ ...mention, identity: { type: 'user', id: app.appId } }],
  ]) expect(parse({ ...groupText, mentions })).toBeUndefined();
  expect(parse({ ...text, content: { text: '@星伴 派活 修复布局' } })).toBeUndefined();
  expect(parse({ ...groupText, content: { text: '<at id="0">星伴</at>' } })).toBeUndefined();
});

it('normalizes local-dsh-channel style card callbacks into the guarded confirmation path', () => {
  const callback = signedAction({
    company_id: app.companyId, app_id: app.appId, send_time: now(),
    sender: { id: sender.id, type: 'user' }, chat: { id: 'chat-1', type: 'p2p' },
    message: { id: 'card-message-1' }, action: { key: 'confirm:12ab34cd' },
  });
  expect(readWpsStreamEvent(callback, app)?.message).toEqual({
    companyId: app.companyId, senderId: sender.id, messageId: 'card:card-message-1',
    chatId: 'chat-1', chatType: 'p2p', sendTime: expect.any(Number), text: '确认 12AB34CD',
  });
  const forged = signedAction({
    company_id: app.companyId, app_id: app.appId, send_time: now(),
    sender: { id: sender.id, type: 'sp', app_id: app.appId }, chat: { id: 'chat-1', type: 'p2p' },
    message: { id: 'card-message-1' }, action: { key: 'confirm:12ab34cd' },
  });
  expect(readWpsStreamEvent(forged, app)?.message).toBeUndefined();
  const at = now();
  const click = { company_id: app.companyId, app_id: app.appId, send_time: at * 1000,
    sender, chat: { id: 'chat-1', type: 'p2p' }, message: { id: 'original' }, action: { value: 'cancel:12ab34cd' } };
  expect(readWpsStreamEvent(signedAction(click), app)?.message).toMatchObject({ sendTime: at, text: '取消 12AB34CD' });
  expect(readWpsStreamEvent(signedAction({ ...click, chat: { id: 'chat-1', type: 'group' } }), app)?.message).toBeUndefined();
  expect(readWpsStreamEvent(signedAction({ ...click, company_id: 'other' }), app)?.message).toBeUndefined();
});

it('keeps the body when WPS sends structured at text with non-numeric slots and extra identity fields', () => {
  const parse = (message: unknown) => read({ ...group, message });
  const addressed = parse({
    ...text,
    content: { text: { content: '<at id="bot-slot">星伴</at> 派活 修复结构化 @ 正文', type: 'markdown' } },
    mentions: [{ id: 'bot-slot', type: 'user', identity: { ...bot, name: '星伴', avatar: 'https://example.test/avatar' } }],
  });
  expect(addressed?.text).toBe('派活 修复结构化 @ 正文');
});

it('keeps text siblings in a mixed rich_text message instead of dropping the whole event', () => {
  const parse = (elements: unknown[]) => read({ ...group, message: {
    id: text.id, type: 'rich_text', mentions: [mention],
    content: { rich_text: { elements } },
  } });
  const at = { type: 'mention', mention_content: { identity: bot, text: '@星伴' } };
  expect(parse([
    at,
    { type: 'text', text_content: { content: '派活 ' } },
    { type: 'image', alt_text: '[图片]' },
    { type: 'style_text', style_text_content: { text: '修复正文丢失' } },
    { type: 'doc', elements: [{ type: 'text', text_content: { content: '并保留嵌套文本' } }] },
  ])?.text).toBe('派活 修复正文丢失并保留嵌套文本');
});

it('falls back to the rich_text body when a client labels a mixed message as text', () => {
  const parsed = read({ ...group, message: {
    id: text.id, type: 'text', mentions: [mention],
    content: {
      text: { content: '<at id="0">星伴</at>', type: 'markdown' },
      rich_text: { elements: [
        { type: 'mention', mention_content: { identity: bot, text: '@星伴' } },
        { type: 'text', text_content: { content: '派活 正文来自 rich_text' } },
      ] },
    },
  } });
  expect(parsed?.text).toBe('派活 正文来自 rich_text');
});

it('recognizes text-only WPS rich mentions without extracting a command from mixed media', () => {
  const parse = (elements: unknown[]) => read({ ...group, message: {
    id: text.id, type: 'rich_text', content: { rich_text: { elements: [{ type: 'nl', elements }] } },
  } });
  const at = { type: 'mention', mention_content: { identity: bot, text: '@星伴' } };
  const content = { type: 'text', text_content: { content: '安排开发 修复布局' } };
  expect(parse([at, content])?.text).toBe('安排开发 修复布局');
  expect(parse([content])).toBeUndefined();
  expect(parse([at, content, { type: 'image' }])?.text).toBe('安排开发 修复布局');
});

let server: WebSocketServer | undefined;
let stream: ReturnType<typeof startWpsStream> | undefined;
async function listen(allow = true) {
  server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: () => allow });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test port');
  transport.url = 'ws://127.0.0.1:' + address.port + '/v7/event/ws';
  return server;
}
async function open(onMessage: WpsStreamOptions['onMessage']) {
  const server = await listen();
  const connected = once(server, 'connection');
  stream = startWpsStream({ ...app, onMessage });
  const [peer, request] = await connected as [WebSocket, IncomingMessage];
  await vi.waitFor(() => expect(stream?.isConnected()).toBe(true));
  return { peer, request, stream, server };
}
afterEach(async () => {
  stream?.stop();
  if (server) {
    for (const ws of server.clients) ws.terminate();
    await new Promise<void>(resolve => server!.close(() => resolve()));
  }
  stream = undefined;
  server = undefined;
  transport.connections.length = 0;
  transport.url = '';
});

async function send(peer: WebSocket, frame: unknown) {
  const ack = once(peer, 'message');
  peer.send(JSON.stringify(frame));
  const [raw] = await ack;
  return JSON.parse(raw.toString());
}

it('signs a real WebSocket upgrade, authenticates encrypted events and acknowledges once handled', async () => {
  const handle = vi.fn();
  const { request, peer } = await open(handle);
  expect(transport.connections[0]).toMatchObject({
    url: 'wss://openapi.wps.cn/v7/event/ws', options: { rejectUnauthorized: true, followRedirects: false },
  });
  const date = request.headers['x-kso-date'];
  const signature = createHmac('sha256', app.appSecret).update('KSO-1GET/v7/event/ws' + date).digest('hex');
  expect(request.headers['x-kso-authorization']).toBe('KSO-1 app-1:' + signature);
  expect(request.headers['x-ack-mode']).toBe('required');
  expect(JSON.stringify(request.headers)).not.toContain(app.appSecret);
  peer.send('not JSON');
  peer.send(JSON.stringify({ ...signed(direct), signature: 'x'.repeat(43) }));
  const frame = signed(direct);
  for (let i = 0; i < 2; i++) {
    expect(await send(peer, frame)).toEqual({ type: 'ack', nonce: frame.nonce, code: 200 });
  }
  expect(handle).toHaveBeenCalledTimes(1);
  expect(handle).toHaveBeenCalledWith({ companyId: app.companyId, senderId: sender.id, messageId: text.id,
    chatId: direct.chat.id, chatType: 'p2p', sendTime: direct.send_time, text: '你好' });
  const other = signed(group);
  expect(await send(peer, other)).toEqual({ type: 'ack', nonce: other.nonce, code: 200 });
  expect(handle).toHaveBeenCalledTimes(1);
});

it('allows a retry after handler failure and never echoes an error in the ACK', async () => {
  const handle = vi.fn().mockRejectedValueOnce(new Error('sensitive diagnostic')).mockResolvedValue(undefined);
  const { peer } = await open(handle);
  const frame = signed(direct);
  expect(await send(peer, frame)).toEqual({ type: 'ack', nonce: frame.nonce, code: 500 });
  expect(await send(peer, frame)).toEqual({ type: 'ack', nonce: frame.nonce, code: 200 });
  expect(handle).toHaveBeenCalledTimes(2);
});

it('reconnects after a disconnect but yields to a replacement consumer', async () => {
  const { peer, stream, server } = await open(vi.fn());
  const connected = once(server, 'connection');
  peer.terminate();
  await vi.waitFor(() => expect(stream.isConnected()).toBe(false));
  const [replacement] = await connected as [WebSocket];
  await vi.waitFor(() => expect(stream.isConnected()).toBe(true));
  replacement.send(JSON.stringify({ type: 'goaway', reason: 'connection_replaced' }));
  await once(replacement, 'close');
  expect(stream.isConnected()).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 2600));
  expect(transport.connections).toHaveLength(2);
});

it('does not retry a rejected websocket credential or allow config to supply extra headers', async () => {
  const handle = vi.fn();
  expect(() => startWpsStream({ ...app, appId: 'bad\r\nid', onMessage: handle })).toThrow('wps.configuration_invalid');
  expect(transport.connections).toHaveLength(0);
  await listen(false);
  stream = startWpsStream({ ...app, onMessage: handle });
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(stream.isConnected()).toBe(false);
  expect(transport.connections).toHaveLength(1);
  expect(handle).not.toHaveBeenCalled();
});
