import { createHash, createHmac } from 'node:crypto';
import { OutboxRetryableError, OutboxUnknownError } from './outbox';
import type { WpsCard, WpsClient } from './wps-outbox';

/**
 * WPS 开放平台官方客户端（移植自旧 starmeta 仓库 packages/wps 的 OfficialWpsTextClient）。
 * 应用凭证换取令牌、KSO-1 签名、确认应用所属租户后才发送；凭证与上游响应不进入错误、日志或返回值。
 */
export interface OfficialWpsOptions {
  baseUrl?: string; appId: string; appSecret: string; companyId: string;
  /** 卡片里的工作项链接前缀，例如企业工作台的公开地址。 */
  publicOrigin?: string;
  timeoutMs?: number; fetch?: typeof globalThis.fetch; now?: () => Date;
}

const MAX_BYTES = 65_536;
const boundedId = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\s\p{Cc}]/u.test(value);
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function kso1Headers(input: { appId: string; appSecret: string; method: string; uri: string; contentType: string; date: string; body?: string }) {
  const bodyHash = input.body ? createHash('sha256').update(input.body).digest('hex') : '';
  const signature = createHmac('sha256', input.appSecret).update(`KSO-1${input.method.toUpperCase()}${input.uri}${input.contentType}${input.date}${bodyHash}`).digest('hex');
  return { 'content-type': input.contentType, 'x-kso-date': input.date, 'x-kso-authorization': `KSO-1 ${input.appId}:${signature}` };
}

export class OfficialWpsConfigError extends Error {}

export class OfficialWpsClient implements WpsClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private cached?: { token: string; expiresAt: number };
  private preparing?: Promise<string>;

  constructor(private readonly opts: OfficialWpsOptions) {
    let url: URL;
    try { url = new URL(opts.baseUrl ?? 'https://openapi.wps.cn'); } catch { throw new OfficialWpsConfigError('wps.configuration_invalid'); }
    const official = url.origin === 'https://openapi.wps.cn';
    const localFake = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if ((!official && !localFake) || url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !boundedId(opts.appId, 200) || !boundedId(opts.companyId) || !opts.appSecret || opts.appSecret.length > 512 || /[\r\n]/u.test(opts.appSecret)) {
      throw new OfficialWpsConfigError('wps.configuration_invalid');
    }
    this.baseUrl = url.origin;
    this.timeoutMs = opts.timeoutMs ?? 8000;
  }

  private now(): number { return (this.opts.now?.() ?? new Date()).getTime(); }

  private async request(path: string, init: RequestInit, unknown = false): Promise<Record<string, unknown>> {
    const fail = () => unknown ? new OutboxUnknownError('wps_delivery_unknown') : new OutboxRetryableError('wps_unavailable');
    try {
      const response = await (this.opts.fetch ?? globalThis.fetch)(`${this.baseUrl}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) });
      if (!response.ok || Number(response.headers.get('content-length')) > MAX_BYTES) { await response.body?.cancel(); throw fail(); }
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_BYTES) throw fail();
      const data = object(JSON.parse(text));
      if (!data || (data.code !== undefined && data.code !== 0)) throw fail();
      return data;
    } catch { throw fail(); }
  }

  private headers(token: string, method: string, path: string, body?: string) {
    return { ...kso1Headers({ appId: this.opts.appId, appSecret: this.opts.appSecret, method, uri: path, contentType: 'application/json', date: new Date(this.now()).toUTCString(), ...(body ? { body } : {}) }),
      authorization: `Bearer ${token}`, 'x-kso-id-type': 'internal' };
  }

  private async credentials(): Promise<string> {
    if (this.cached && this.now() < this.cached.expiresAt - 60_000) return this.cached.token;
    if (this.preparing) return this.preparing;
    this.preparing = (async () => {
      const issuedAt = this.now();
      const token = await this.request('/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.opts.appId, client_secret: this.opts.appSecret }).toString() });
      if (!boundedId(token.access_token, 16_384) || typeof token.expires_in !== 'number' || !Number.isFinite(token.expires_in) || token.expires_in <= 60) {
        throw new OutboxRetryableError('wps_token_unavailable');
      }
      const path = '/v7/developer/applications/current';
      const current = await this.request(path, { method: 'GET', headers: this.headers(token.access_token, 'GET', path) });
      // 只向配置的企业租户发送；应用属于其他租户时不发。
      if (object(current.data)?.company_id !== this.opts.companyId) throw new OutboxRetryableError('wps_tenant_mismatch');
      this.cached = { token: token.access_token, expiresAt: issuedAt + token.expires_in * 1000 };
      return token.access_token;
    })();
    try { return await this.preparing; } finally { this.preparing = undefined; }
  }

  private text(card: WpsCard): string {
    const path = typeof card.path === 'string' && card.path.startsWith('/') ? card.path : '';
    const link = path && this.opts.publicOrigin ? `\n${this.opts.publicOrigin.replace(/\/$/, '')}${path}` : '';
    return `${card.summary}${link}`.slice(0, 5000);
  }

  private async send(kind: 'chat' | 'user', id: string, card: WpsCard): Promise<{ messageId: string }> {
    if (!boundedId(id) || !card.summary?.trim()) throw new OutboxRetryableError('wps_request_invalid');
    const body = JSON.stringify({ type: 'text', content: { text: { content: this.text(card) } }, receiver: { receiver_id: id, type: kind } });
    const token = await this.credentials();
    const path = '/v7/messages/create';
    const response = await this.request(path, { method: 'POST', headers: this.headers(token, 'POST', path, body), body }, true);
    const messageId = object(response.data)?.message_id;
    if (typeof messageId !== 'string' || !/^[a-z0-9_.:@-]{1,160}$/iu.test(messageId)) throw new OutboxUnknownError('wps_delivery_unknown');
    return { messageId };
  }

  /** 应用所属企业（核验成功才返回）。 */
  async tenant(): Promise<string> { await this.credentials(); return this.opts.companyId; }

  /** 成员在企业内存在且在职时返回其邮箱（小写），否则返回 undefined。 */
  async activeUserEmail(userId: string): Promise<string | undefined> {
    if (!boundedId(userId, 128)) return undefined;
    const token = await this.credentials();
    const path = `/v7/users/${encodeURIComponent(userId)}`;
    const data = object((await this.request(path, { method: 'GET', headers: this.headers(token, 'GET', path) })).data);
    return data?.id === userId && data.status === 'active' && typeof data.email === 'string' ? data.email.trim().toLowerCase() : undefined;
  }

  sendCard(chatId: string, card: WpsCard) { return this.send('chat', chatId, card); }

  async sendUserCard(tenantId: string, wpsUserId: string, card: WpsCard) {
    if (tenantId !== this.opts.companyId) throw new OutboxRetryableError('wps_tenant_mismatch');
    if (card.approval) {
      const endpoint = new URL(process.env.STARMATE_WPS_CARD_ADAPTER ?? '');
      const secret = process.env.STARMATE_WPS_CARD_SIGNING_SECRET;
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        !secret || process.env.STARMATE_WPS_CARDS !== '1') throw new OutboxRetryableError('card_adapter_disabled');
      const timestamp = String(Math.floor(Date.now()/1000));
      const body = JSON.stringify({ tenantId,wpsUserId,card });
      const signature = createHmac('sha256',secret).update(timestamp + '.').update(body).digest('hex');
      const response = await fetch(endpoint,{ method:'POST',body,redirect:'error',signal:AbortSignal.timeout(this.timeoutMs),
        headers:{'content-type':'application/json','x-wps-timestamp':timestamp,'x-wps-signature':signature} });
      if (!response.ok) throw new OutboxUnknownError('card_adapter_unconfirmed');
      const { messageId } = await response.json() as { messageId: string };
      if (!boundedId(messageId)) throw new OutboxUnknownError('card_adapter_unconfirmed');
      return { messageId };
    }
    return this.send('user', wpsUserId, card);
  }

  /** 官方文本消息不支持原地更新；更新类卡片改为补发一条新消息。 */
  async updateCard(chatId: string, _messageId: string, card: WpsCard): Promise<void> { await this.send('chat', chatId, card); }

  /** 开放平台没有按去重键查询消息的接口；返回 null 让发件箱按结果不明处理。 */
  async findCardByDedupeKey(): Promise<{ messageId: string } | null> { return null; }
}

/** 四项都配置时才启用真实发送；只配了一部分视为配置错误。 */
export function officialWpsClientFromEnv(env: NodeJS.ProcessEnv): OfficialWpsClient | undefined {
  const appId = env.STARMATE_WPS_APP_ID?.trim(), appSecret = env.STARMATE_WPS_APP_SECRET, companyId = env.STARMATE_WPS_COMPANY_ID?.trim();
  if (!appId && !appSecret && !companyId) return undefined;
  if (!appId || !appSecret || !companyId) throw new OfficialWpsConfigError('STARMATE_WPS_APP_ID、STARMATE_WPS_APP_SECRET、STARMATE_WPS_COMPANY_ID 需要同时配置');
  return new OfficialWpsClient({ appId, appSecret, companyId,
    ...(env.STARMATE_WPS_API_BASE_URL ? { baseUrl: env.STARMATE_WPS_API_BASE_URL } : {}),
    ...(env.STARMATE_P1_PUBLIC_ORIGIN ? { publicOrigin: env.STARMATE_P1_PUBLIC_ORIGIN } : {}) });
}
