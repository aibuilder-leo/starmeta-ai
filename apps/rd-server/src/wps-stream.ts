import WebSocket from 'ws';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { P1IntegrationId, type WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { kso1Headers, OfficialWpsConfigError } from './wps-official';
import { readWpsStreamEvent } from './wps-stream-event';

const path = '/v7/event/ws';
const endpoint = 'wss://openapi.wps.cn' + path;
const heartbeatMs = 150_000;
const maxInFlight = 16;

export interface WpsStreamOptions {
  appId: string;
  appSecret: string;
  companyId: string;
  /** 接收成功后返回，抛出异常会请求重投。业务方仍需按消息 ID 持久化去重。 */
  onMessage: (message: WpsRobotMessage) => void | Promise<void>;
  proxy?: { url: string; ca: Buffer; cert: Buffer; key: Buffer; servername: string };
}

function acknowledge(ws: WebSocket, nonce: string, code: 200 | 500) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'ack', nonce, code }), error => { if (error) ws.terminate(); });
  }
}

/**
 * WPS v7 长连接。遵循 open-event-sdk 1.0.2 的握手和 ACK 协议，限定官方地址、
 * 强制校验证书并限制帧大小。ACK 和日志均不包含异常内容、原始帧或消息正文。
 */
export function startWpsStream(options: WpsStreamOptions) {
  const { appId, appSecret, companyId } = options;
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(appId) || !P1IntegrationId.safeParse(companyId).success ||
    !appSecret?.trim() || appSecret.length > 512 || /[\r\n]/u.test(appSecret)) {
    throw new OfficialWpsConfigError('wps.configuration_invalid');
  }

  let socket: WebSocket | undefined;
  let retry: NodeJS.Timeout | undefined;
  let stopped = false;
  let backoff = 1000;
  const pending = new Map<string, Promise<200 | 500>>();
  const confirmed = new Set<string>();

  function stop() {
    stopped = true;
    clearTimeout(retry);
    socket?.terminate();
  }

  async function receive(ws: WebSocket, input: unknown) {
    const frame = readWpsStreamEvent(input, { appId, appSecret, companyId });
    if (!frame) return;
    const { nonce, message } = frame;
    if (!message || confirmed.has(nonce)) return acknowledge(ws, nonce, 200);
    let result = pending.get(nonce);
    if (!result) {
      if (pending.size >= maxInFlight) return acknowledge(ws, nonce, 500);
      result = Promise.resolve().then(() => options.onMessage(message)).then(() => {
        confirmed.add(nonce);
        if (confirmed.size > 4096) confirmed.delete(confirmed.values().next().value!);
        return 200 as const;
      }, () => 500 as const).finally(() => pending.delete(nonce));
      pending.set(nonce, result);
    }
    const code = await result;
    if (!stopped && ws === socket) acknowledge(ws, nonce, code);
  }

  function connect() {
    if (stopped) return;
    const signed = kso1Headers({ appId, appSecret, method: 'GET', uri: path, contentType: '', date: new Date().toUTCString() });
    const agent = options.proxy ? new HttpsProxyAgent(options.proxy.url, {
      ca: options.proxy.ca, cert: options.proxy.cert, key: options.proxy.key,
      servername: options.proxy.servername, rejectUnauthorized: true,
    }) : undefined;
    const ws = new WebSocket(endpoint, {
      headers: {
        'x-kso-date': signed['x-kso-date'], 'x-kso-authorization': signed['x-kso-authorization'],
        'x-ack-mode': 'required',
      },
      handshakeTimeout: 10_000, maxPayload: 256 * 1024, perMessageDeflate: false,
      followRedirects: false, rejectUnauthorized: true, ...(agent ? { agent } : {}),
    });
    socket = ws;
    let heartbeat: NodeJS.Timeout | undefined;
    let serverDelay = 0;
    ws.on('open', () => {
      heartbeat = setTimeout(() => ws.terminate(), heartbeatMs).unref();
    });
    // ws 自动回复 pong。收到 ping 才表明连接稳定，避免握手成功后立即掉线时反复抢连。
    ws.on('ping', () => { heartbeat?.refresh(); backoff = 1000; });
    ws.on('message', raw => {
      if (stopped || ws.readyState !== WebSocket.OPEN) return;
      let input;
      try { input = JSON.parse(raw.toString()); } catch { return; }
      if (input?.type === 'goaway') {
        if (input.reason === 'connection_replaced') return stop();
        if (Number.isSafeInteger(input.reconnect_ms)) serverDelay = Math.min(300_000, input.reconnect_ms);
        ws.terminate();
        return;
      }
      void receive(ws, input).catch(() => ws.terminate());
    });
    ws.on('unexpected-response', (_req, response) => {
      if (response.statusCode === 401 || response.statusCode === 403) stopped = true;
      ws.terminate();
      response.destroy();
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(heartbeat);
      socket = undefined;
      if (stopped) return;
      const delay = Math.max(serverDelay, Math.round(backoff * (0.8 + Math.random() * 0.4)));
      backoff = Math.min(60_000, backoff * 2);
      retry = setTimeout(connect, delay).unref();
    });
  }

  connect();
  return { isConnected: () => !stopped && socket?.readyState === WebSocket.OPEN, stop };
}
