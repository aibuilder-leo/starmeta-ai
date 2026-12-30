import { runWpsCli } from './wps-cli';
import { createHash, createHmac } from 'node:crypto';
import { type WpsCliRead, P1IntegrationId, requestHash, WPS_MINUTES_CHARS, WpsGatewayRpc, WpsMeeting, WpsResourceId } from '@starmeta-ai/contracts/rd';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import type { z } from 'zod';
import { OutboxRetryableError, OutboxUnknownError } from './outbox';
import type { WpsCard, WpsClient } from './wps-outbox';
import { workbenchPath } from './workbench-path';

/**
 * WPS 开放平台官方客户端（移植自旧 starmeta 仓库 packages/wps 的 OfficialWpsTextClient）。
 * 应用凭证换取令牌、KSO-1 签名、确认应用所属租户后才收发。凭证与上游响应不进入错误或日志。
 */
export interface OfficialWpsOptions {
  cliPath?: string | undefined;
  baseUrl?: string; appId: string; appSecret: string; companyId: string;
  /** 卡片里的工作项链接前缀，例如企业工作台的公开地址。 */
  publicOrigin?: string;
  /** 仅供独立网关兑换网页登录授权码，和工作项链接配置分开。 */
  webOrigin?: string;
  timeoutMs?: number; fetch?: typeof globalThis.fetch; now?: () => Date;
  proxy?: { url: string; ca: Buffer; cert: Buffer; key: Buffer; servername: string };
}

const MAX_BYTES = 65_536;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const safeChatId = (value: unknown): value is string => typeof value === 'string' &&
  value !== '.' && value !== '..' && /^[a-zA-Z0-9._-]{1,160}$/.test(value);
const boundedId = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\s\p{Cc}]/u.test(value);
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function kso1Headers(input: { appId: string; appSecret: string; method: string; uri: string; contentType: string; date: string; body?: string }) {
  const bodyHash = input.body ? createHash('sha256').update(input.body).digest('hex') : '';
  const signature = createHmac('sha256', input.appSecret).update(`KSO-1${input.method.toUpperCase()}${input.uri}${input.contentType}${input.date}${bodyHash}`).digest('hex');
  return { 'content-type': input.contentType, 'x-kso-date': input.date, 'x-kso-authorization': `KSO-1 ${input.appId}:${signature}` };
}

export class OfficialWpsConfigError extends Error {}
class MeetingPermissionError extends OutboxRetryableError {}

export class OfficialWpsClient implements WpsClient {
  readonly webOrigin?: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly dispatcher?: ProxyAgent;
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
    if (opts.proxy) {
      const proxy = new URL(opts.proxy.url);
      if (proxy.protocol !== 'https:' || proxy.username || proxy.password || proxy.pathname !== '/' || proxy.search || proxy.hash) {
        throw new OfficialWpsConfigError('wps.proxy_configuration_invalid');
      }
      // The managed WPS egress endpoint accepts HTTP CONNECT and preserves
      // the end-to-end TLS connection to openapi.wps.cn.
      this.dispatcher = new ProxyAgent({ uri: proxy.toString(), proxyTls: {
        ca: opts.proxy.ca, cert: opts.proxy.cert, key: opts.proxy.key, servername: opts.proxy.servername,
        rejectUnauthorized: true,
      } });
    }
    const origin = opts.webOrigin;
    if (origin?.startsWith('https://') && URL.canParse(origin) && new URL(origin).origin === origin &&
        P1IntegrationId.safeParse(opts.appId).success) this.webOrigin = origin;
  }

  private now(): number { return (this.opts.now?.() ?? new Date()).getTime(); }

  private async request(path: string, init: RequestInit, mode: 'read' | 'send' | 'history' | 'resource' | 'oauth' = 'read'): Promise<Record<string, unknown>> {
    const fail = () => mode === 'send' ? new OutboxUnknownError('wps_delivery_unknown') : new OutboxRetryableError('wps_unavailable');
    try {
      // Keep fetch and ProxyAgent on the same undici implementation. Node's
      // global fetch can reject a dispatcher created by the workspace's
      // explicit undici dependency with `invalid onRequestStart method`.
      const fetchImpl = this.dispatcher
        ? undiciFetch
        : (this.opts.fetch ? this.opts.fetch as unknown as typeof undiciFetch : globalThis.fetch as unknown as typeof undiciFetch);
      const response = await fetchImpl(`${this.baseUrl}${path}`, {
        ...init, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      } as Parameters<typeof undiciFetch>[1]);
      const denied = mode === 'resource' && response.status === 403;
      const oauthError = mode === 'oauth' && (response.status === 400 || response.status === 401);
      const limit = !denied && (mode === 'history' || mode === 'resource') ? MAX_PAGE_BYTES : MAX_BYTES;
      if ((!response.ok && !denied && !oauthError) || !response.body || Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw fail(); }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > limit) throw fail();
        chunks.push(chunk);
      }
      const data = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      // Only a specific WPS resource denial can prompt a host for authorization.
      if (denied && data?.code === 403000001) throw new MeetingPermissionError('wps_meeting_forbidden');
      if (oauthError) {
        // WPS also returns RFC 8628 states as {code:40000999,msg:'authorization_pending'}.
        const error=data?.error ?? data?.msg;
        if (typeof error==='string' && ['authorization_pending','slow_down','access_denied','expired_token','invalid_grant','invalid_scope'].includes(error))
          return {error};
      }
      if (!response.ok || !data || (data.code !== undefined && data.code !== 0)) throw fail();
      return data;
    } catch (error) {
      if (error instanceof MeetingPermissionError) throw error;
      throw fail();
    }
  }

  async meetingAuthorization(flow:'device'|'poll'|'refresh', value='',documents=false) {
    const device = flow === 'device';
    const params = new URLSearchParams({client_id:this.opts.appId});
    if (device) {
      params.set('scope', ['kso.meeting.read','kso.meeting_minutes.read','kso.meeting_minutes_content.read',
        'kso.meeting_recording.read','kso.meeting_recording_content.read','kso.user_base.read',...(documents?['kso.airpage.read']:[])].join(' '));
    } else {
      params.set('client_secret',this.opts.appSecret);
      params.set('grant_type',flow==='poll'?'urn:ietf:params:oauth:grant-type:device_code':'refresh_token');
      params.set(flow==='poll'?'device_code':'refresh_token',value);
    }
    return this.request(device ? '/oauth2/device/authorize' : '/oauth2/token', {
      method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:params.toString(),
    },'oauth');
  }

  async sameHost(token:string,hostId:string,proof?:{emailHash?:string|undefined;externalHash?:string|undefined}) {
    const user = await this.get('/v7/users/current', token);
    if(user?.company_id!==this.opts.companyId||!boundedId(user.id,128)||(user.status!==undefined&&user.status!=='active'))return false;
    if(!proof?.emailHash)return user.id===hostId;
    const profile=await this.activeUser(user.id);
    return profile.active && (profile.email ? requestHash(profile.email)===proof.emailHash :
      !!profile.externalIdHash && profile.externalIdHash===proof.externalHash);
  }

  private activeCli = 0;
  private async cli(token:string,method:'GET'|'POST',path:string,args:string[]) {
    if (this.activeCli >= 2) throw new OutboxRetryableError('wps_cli_busy');
    this.activeCli++;
    try {
      return await runWpsCli(this.opts.cliPath??'',args,method,path,()=>
        this.request(path,{method,headers:this.headers(token,method,path)},'resource'));
    } finally { this.activeCli--; }
  }

  async personalCli(token:string,op:WpsCliRead):Promise<z.infer<typeof WpsGatewayRpc.cliRead.output>['result']> {
    try {
      if(op.kind==='document')return await this.personalDocument(token,op.fileId,true);
      if(op.kind==='me'){
        const me=await this.cli(token,'GET','/v7/users/current',['user','me']);
        const display=me.user_name??me.name;
        const name=typeof display==='string'?display.trim().slice(0,128):'';
        return name?{status:'ready',text:name,truncated:false}:{status:'empty'};
      }
      if(op.kind==='meetings'){
        const now = Math.floor(this.now()/1000);
        const last = op.through ? Date.parse(op.through+'T23:59:59+08:00')/1000 : now;
        const start = last - op.days * 86400 + (op.through ? 1 : 0);
        const end = Math.min(now, last);
        if (!Number.isSafeInteger(start) || start <= 0 || start >= end) return {status:'unavailable'};
        const page=await this.cli(token,'GET',`/v7/meetings?end_time=${end}&page_size=20&start_time=${start}`,
          ['meeting','list','--start',String(start),'--end',String(end)]);
        if(!Array.isArray(page.items))return {status:'unavailable'};
        const rows = [];
        let truncated = !!page.next_page_token || !!page.has_more || page.items.length > 20;
        // Brief records can omit timestamps. Only look up IDs from this delegated page.
        // Reuse the signed user transport. Do not start a CLI process per meeting.
        const deadline = Date.now() + 30000;
        for (let offset = 0; offset < Math.min(20, page.items.length); offset += 4) {
          const batch = await Promise.all(page.items.slice(offset,offset+4).map(async item => {
            const m = object(item), id = WpsResourceId.safeParse(m?.id).data;
            if (!id) return;
            let started = Number(m?.start_time) || null, ended = Number(m?.end_time) || null;
            if (!started && !ended && Date.now() < deadline) {
              const detail = await this.get('/v7/meetings/'+encodeURIComponent(id),token,'resource').catch(()=>undefined);
              if (detail?.id === id) {
                started = Number(detail.start_time) || null;
                ended = Number(detail.end_time) || null;
              }
            }
            const at = started ?? ended;
            if (at && (at < start || at > end)) return;
            return {id, title:typeof m?.subject==='string'?m.subject.slice(0,160):'', start:started, end:ended};
          }));
          for (const row of batch) {
            if (row) rows.push(row);
            else truncated = true;
          }
        }
        if (!rows.length && truncated) return {status:'unavailable'};
        return rows.length ? {status:'ready', text:JSON.stringify(rows), truncated} : {status:'empty'};
      }
      return await this.personalCopy(token,op.meetingId,true);
    } catch(error) {
      return {status:error instanceof MeetingPermissionError?'forbidden':'unavailable'};
    }
  }

  async personalDocument(token:string,fileId:string,cli=false){
    const path='/v7/airpage/'+encodeURIComponent(WpsResourceId.parse(fileId))+'/export_to_json';
    const data=cli?await this.cli(token,'POST',path,['api','post',path]):
      object((await this.request(path,{method:'POST',headers:this.headers(token,'POST',path)},'resource')).data);
    const text=airpageText(data?.content);
    return text?{status:'ready' as const,text:text.slice(0,WPS_MINUTES_CHARS),truncated:text.length>WPS_MINUTES_CHARS}:{status:'empty' as const};
  }

  async personalMinutes(token: string, hostId: string, meetingId: string, endedAt: number):
    Promise<z.infer<typeof WpsGatewayRpc.personalTranscript.output>['result']> {
    const meeting = await this.endedMeeting(meetingId,new Set([hostId]));
    if (!meeting || meeting.endedAt!==endedAt || !await this.sameHost(token,hostId)) return {status:'identity'};
    return this.personalCopy(token,meetingId,false);
  }

  private async personalCopy(token:string, meetingId:string, cli:boolean):
    Promise<z.infer<typeof WpsGatewayRpc.personalTranscript.output>['result']> {
    let forbidden=false, pending=false;
    for (const kind of ['minutes','recordings'] as const) {
      try {
        const ids=await this.meetingParts(meetingId,kind,token,cli);
        if (!ids.length) continue;
        const {text,truncated}=await this.joinTranscript(meetingId,kind,ids,token,cli);
        if (text) return {status:'ready',text,truncated};
        pending=true;
      } catch(error) {
        if (!(error instanceof MeetingPermissionError)) throw error;
        forbidden=true;
      }
    }
    return {status:pending?'pending':forbidden?'forbidden':'empty'};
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
    const body = JSON.stringify(card.nativeCard
      ? { type: 'card', receiver: { receiver_id: id, type: kind }, content: { card: card.nativeCard } }
      : { type: 'text', content: { text: { content: this.text(card) } }, receiver: { receiver_id: id, type: kind } });
    const token = await this.credentials();
    const path = '/v7/messages/create';
    const response = await this.request(path, { method: 'POST', headers: this.headers(token, 'POST', path, body), body }, 'send');
    const messageId = object(response.data)?.message_id;
    if (typeof messageId !== 'string' || !/^[a-z0-9_.:@-]{1,160}$/iu.test(messageId)) throw new OutboxUnknownError('wps_delivery_unknown');
    return { messageId };
  }

  /** 应用所属企业（核验成功才返回）。 */
  async tenant(): Promise<string> { await this.credentials(); return this.opts.companyId; }

  /** 用户令牌只在本次查询中使用，不写入机器人凭证缓存。 */
  async login(code: string) {
    return (await this.exchangeUserCode(code))?.account;
  }

  private async exchangeUserCode(code: string) {
    if (!this.webOrigin || !WpsGatewayRpc.login.input.safeParse({ code }).success) return;
    const started = this.now();
    const token = await this.request('/oauth2/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: this.opts.appId,
        client_secret: this.opts.appSecret, code, redirect_uri: this.webOrigin + '/' }).toString(),
    });
    if (token.error !== undefined || !boundedId(token.access_token, 16_384) ||
        (token.token_type !== undefined && (typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer')) ||
        typeof token.expires_in !== 'number' || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) return;
    const path = '/v7/users/current';
    const current = await this.request(path, { method: 'GET', headers: this.headers(token.access_token, 'GET', path) });
    const user = object(current.data);
    if (user?.company_id !== this.opts.companyId) return;
    const elapsed = Math.max(0, Math.ceil((this.now() - started) / 1000));
    const account = WpsGatewayRpc.login.output.safeParse({
      companyId: user.company_id, wpsUserId: user.id, expiresIn: Math.min(7200, token.expires_in) - elapsed,
    }).data;
    if (account) return { account, accessToken: token.access_token, active: user.status === undefined || user.status === 'active' };
  }

  /** 邮箱另需字段授权。缺少邮箱不代表成员已停用，非活跃账号不披露邮箱。 */
  async activeUser(userId: string): Promise<{ active: boolean; email: string | null; externalIdHash?: string }> {
    if (!boundedId(userId, 128) || userId === '.' || userId === '..') return { active: false, email: null };
    const token = await this.credentials();
    const path = `/v7/users/${encodeURIComponent(userId)}`;
    const data = object((await this.request(path, { method: 'GET', headers: this.headers(token, 'GET', path) })).data);
    if (data?.id !== userId || data.status !== 'active') return { active: false, email: null };
    const externalId = typeof data.ex_user_id === 'string' ? data.ex_user_id.trim().toLowerCase() : '';
    return { active: true, email: typeof data.email === 'string' ? data.email.trim().toLowerCase() : null,
      ...(externalId ? { externalIdHash: createHash('sha256').update(externalId).digest('hex') } : {}) };
  }

  async activeUserEmail(userId: string): Promise<string | undefined> {
    return (await this.activeUser(userId)).email ?? undefined;
  }

  /** 只接受官方用户与本应用之间的单聊，不按会话名或会话列表猜测。 */
  async privateChatId(userId: string): Promise<string | undefined> {
    if (!P1IntegrationId.safeParse(userId).success) return;
    const token = await this.credentials();
    const path = `/v7/chats/get_p2p_chat?${new URLSearchParams({ user_id: userId })}`;
    const data = object((await this.request(path, { method: 'GET', headers: this.headers(token, 'GET', path) })).data);
    if (data?.type === 'p2p' && safeChatId(data.id)) return data.id;
  }

  /** 仅由网关用已核验的单聊或试点群 ID 读取一页。查询按秒，响应时间兼容秒和毫秒。 */
  async privateMessages(chatId: string, startTime: number, endTime: number, pageToken?: string):
    Promise<{ items: unknown[]; nextPageToken?: string }> {
    if (!safeChatId(chatId) || !Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) ||
      startTime < 0 || endTime < startTime || endTime >= 1e10 || (pageToken !== undefined && !boundedId(pageToken, 4096))) {
      throw new OutboxRetryableError('wps_request_invalid');
    }
    // 当前租户会把 order 解析成整数，拒绝文档中的 asc。网关在取完各页后统一排序。
    const query = new URLSearchParams({ start_time: String(startTime), end_time: String(endTime), page_size: '50' });
    if (pageToken) query.set('page_token', pageToken);
    const path = `/v7/chats/${encodeURIComponent(chatId)}/messages?${query}`;
    const token = await this.credentials();
    const data = object((await this.request(path, { method: 'GET', headers: this.headers(token, 'GET', path) }, 'history')).data);
    if (!Array.isArray(data?.items) || data.items.length > 50) throw new OutboxRetryableError('wps_history_invalid');
    for (const item of data.items) {
      const message = object(item);
      const time = message?.ctime;
      if (message?.chat_id !== chatId || typeof time !== 'number' || !Number.isSafeInteger(time)) throw new OutboxRetryableError('wps_history_invalid');
      const seconds = time >= 1e12 ? Math.floor(time / 1000) : time;
      if (seconds < startTime || seconds > endTime) throw new OutboxRetryableError('wps_history_invalid');
    }
    const next = data.next_page_token;
    if (next == null || next === '') {
      if (data.has_more) throw new OutboxRetryableError('wps_history_invalid');
      return { items: data.items };
    }
    if (!boundedId(next, 4096) || next === pageToken) throw new OutboxRetryableError('wps_history_invalid');
    return { items: data.items, nextPageToken: next };
  }

  async meetingPage(userId:string,window:{from:number;to:number;page?:string|undefined}){
    if(!P1IntegrationId.safeParse(userId).success)throw new OutboxRetryableError('wps_invalid_member');
    const params=new URLSearchParams({user_id:userId,start_time:String(window.from),end_time:String(window.to),page_size:'20'});
    if(window.page)params.set('page_token',window.page);
    const data=await this.get('/v7/meetings?'+params);
    if(!Array.isArray(data?.items)||data.items.length>20)throw new OutboxRetryableError('wps_meetings_invalid');
    const next=data.next_page_token;
    if((next && (!boundedId(next,4096)||next===window.page))||(!next&&data.has_more)) throw new OutboxRetryableError('wps_meetings_invalid');
    return {ids:data.items.map(row=>WpsResourceId.parse(object(row)?.id)),...(typeof next==='string'&&next?{next}: {})};
  }

  /** 近一天内该用户参加的会议 ID。应用授权能查全企业，这里必须按参会用户过滤。 */
  async meetingIds(userId: string): Promise<string[]> {
    if (!P1IntegrationId.safeParse(userId).success) return [];
    const until = Math.floor(this.now() / 1000);
    const data = await this.get(`/v7/meetings?${new URLSearchParams({ user_id: userId, start_time: String(until - 86400), end_time: String(until), page_size: '50' })}`);
    if (!Array.isArray(data?.items)) throw new OutboxRetryableError('wps_meetings_invalid');
    return data.items.flatMap(item => WpsResourceId.safeParse(object(item)?.id).data ?? []);
  }

  /** 只返回由指定用户主持、已经结束的会议。时间兼容数字与数字字符串。 */
  async endedMeeting(meetingId: string, hosts: ReadonlySet<string>): Promise<Omit<WpsMeeting, 'resource'> | undefined> {
    const data = await this.get(`/v7/meetings/${encodeURIComponent(WpsResourceId.parse(meetingId))}`);
    const host = object(data?.host_user), endedAt = Number(data?.end_time);
    if (data?.id !== meetingId || data.status !== 'ended' || host?.type !== 'user' || typeof host.user_id !== 'string' || !hosts.has(host.user_id)) return;
    const subject = typeof data.subject === 'string' ? data.subject.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 100) : '';
    return WpsMeeting.omit({ resource: true }).safeParse({ meetingId, subject: subject || 'WPS 会议', hostId: host.user_id, endedAt }).data;
  }

  private async meetingParts(meetingId: string, kind: WpsMeeting['resource']['kind'], userToken?: string, cli=false) {
    const data = await this.get(`/v7/meetings/${encodeURIComponent(WpsResourceId.parse(meetingId))}/${kind}`, userToken, 'resource',cli);
    if (!Array.isArray(data?.items)) throw new OutboxRetryableError('wps_meeting_parts_invalid');
    const parts = data.items.map(item => {
      const part = object(item);
      if (part?.meeting_id !== undefined && part.meeting_id !== meetingId) throw new OutboxRetryableError('wps_meeting_resource_changed');
      return { id: WpsResourceId.parse(part?.id), at: Number(part?.start_time) };
    });
    if (parts.every(part => Number.isFinite(part.at))) parts.sort((a, b) => a.at - b.at);
    return [...new Set(parts.map(part => part.id))];
  }

  /** 先查纪要，再独立检查录制。无资料返回 undefined，需要本人授权返回 null。 */
  async meetingResource(meetingId: string): Promise<WpsMeeting['resource'] | null | undefined> {
    let denied = false, unavailable = false;
    for (const kind of ['minutes', 'recordings'] as const) {
      try {
        const [id] = await this.meetingParts(meetingId, kind);
        if (id) return { kind, id };
      } catch (error) {
        if (error instanceof MeetingPermissionError) denied = true;
        else unavailable = true;
      }
    }
    if (unavailable) throw new OutboxRetryableError('wps_meeting_parts_unavailable');
    if (denied) return null;
  }

  /** Only the verified host can authorize this meeting and one kind of material. */
  async hostTranscript(input: z.infer<typeof WpsGatewayRpc.hostTranscript.input>): Promise<z.infer<typeof WpsGatewayRpc.hostTranscript.output>> {
    const { meetingId, hostId, endedAt, kind, code } = input;
    try {
      const meeting = await this.endedMeeting(meetingId, new Set([hostId]));
      if (!meeting || meeting.endedAt !== endedAt) return { status: 'forbidden' };
      const user = await this.exchangeUserCode(code);
      if (!user?.active || user.account.wpsUserId !== hostId) return { status: 'identity' };
      const ids = await this.meetingParts(meetingId, kind, user.accessToken);
      if (!ids.length) return { status: 'empty' };
      const { text, truncated } = await this.joinTranscript(meetingId, kind, ids, user.accessToken);
      return text ? { status: 'ready', text, truncated } : { status: 'pending' };
    } catch (error) {
      return { status: error instanceof MeetingPermissionError ? 'forbidden' : 'unavailable' };
    }
  }

  /** Confirm the original resource still belongs to this meeting, then join segments of the same kind. */
  async meetingTranscript(meetingId: string, resource: WpsMeeting['resource']): Promise<{ text: string | null; truncated: boolean }> {
    const ids = await this.meetingParts(meetingId, resource.kind);
    if (!ids.includes(resource.id)) throw new OutboxRetryableError('wps_meeting_resource_changed');
    return this.joinTranscript(meetingId, resource.kind, ids);
  }

  private async joinTranscript(meetingId: string, kind: WpsMeeting['resource']['kind'], ids: string[], userToken?: string,cli=false) {
    let text = '';
    for (const id of ids.slice(0, 8)) {
      const part = await this.transcriptPart(meetingId, { kind, id }, userToken,cli);
      if (!part) return { text: null, truncated: false };
      text += (text ? '\n' : '') + part;
      if (text.length > WPS_MINUTES_CHARS) break;
    }
    return { text: text.slice(0, WPS_MINUTES_CHARS).trim() || null, truncated: ids.length > 8 || text.length > WPS_MINUTES_CHARS };
  }

  /** 转写可能晚于会后资源就绪。官方字段名为 sentenses。 */
  private async transcriptPart(meetingId: string, resource: WpsMeeting['resource'], userToken?: string,cli=false) {
    const data = await this.get(`/v7/meetings/${encodeURIComponent(WpsResourceId.parse(meetingId))}/${resource.kind}/${encodeURIComponent(WpsResourceId.parse(resource.id))}/transcript`, userToken, 'resource',cli);
    const lines = (Array.isArray(data?.paragraphs) ? data.paragraphs : []).flatMap(item => {
      const paragraph = object(item), name = object(paragraph?.speaker)?.name;
      const text = (Array.isArray(paragraph?.sentenses) ? paragraph.sentenses : []).map(sentence => object(sentence)?.text).filter(value => typeof value === 'string').join('').trim();
      return text ? [(typeof name === 'string' && name.trim() ? name.trim() + '：' : '') + text] : [];
    });
    return lines.join('\n').trim();
  }

  private async get(path: string, userToken?: string, mode: 'history' | 'resource' = 'history',cli=false) {
    if(cli){
      if(!userToken)throw new Error('wps_personal_token_required');
      return this.cli(userToken,'GET',path,['api','get',path]);
    }
    const token = userToken ?? await this.credentials();
    return object((await this.request(path, { method: 'GET', headers: this.headers(token, 'GET', path) }, mode)).data);
  }

  async groupName(chatId: string) {
    if (!safeChatId(chatId)) return;
    const chat = await this.get('/v7/chats/' + encodeURIComponent(chatId));
    if (chat?.id !== chatId || chat.type !== 'group' || chat.status !== 'active') return;
    return WpsGatewayRpc.groupName.output.safeParse({ name: chat.name }).data;
  }

  /** 按 status=normal 核对全部真人成员，人数相同但名单不符时也拒绝。 */
  async chatRestrictedTo(chatId: string, users: ReadonlySet<string>): Promise<boolean> {
    if (!boundedId(chatId) || chatId === '.' || chatId === '..') return false;
    const token = await this.credentials();
    const cursors = new Set<string>();
    const members = new Set<string>();
    const query = new URLSearchParams({ page_size: '100', status: 'normal' });
    for (;;) {
      const path = `/v7/chats/${encodeURIComponent(chatId)}/members?${query}`;
      const data = object((await this.request(path, { method: 'GET', headers: this.headers(token, 'GET', path) })).data);
      if (!Array.isArray(data?.items) || !data.items.length) return false;
      for (const item of data.items) {
        const identity = object(object(item)?.identity);
        if (!identity || (identity.company_id && identity.company_id !== this.opts.companyId) || identity.type !== 'user') return false;
        const id = identity.id;
        if (!boundedId(id) || members.has(id) || !users.has(id)) return false;
        members.add(id);
      }
      const next = data.next_page_token;
      if (next == null || next === '') {
        if (data.has_more || (data.total != null && data.total !== members.size) || members.size !== users.size) return false;
        break;
      }
      if (!boundedId(next, 4096) || cursors.has(next)) return false;
      cursors.add(next);
      query.set('page_token', next);
    }
    return true;
  }

  sendCard(chatId: string, card: WpsCard) { return this.send('chat', chatId, card); }

  /** Reply to the authenticated source message so group follow-ups stay attached to the original request. */
  async replyCard(chatId: string, messageId: string, card: WpsCard): Promise<{ messageId: string }> {
    if (!safeChatId(chatId) || !boundedId(messageId) || !card.summary?.trim()) throw new OutboxRetryableError('wps_request_invalid');
    if (card.nativeCard) return this.send('chat', chatId, card);
    const body = JSON.stringify({ type: 'text', content: { text: { content: this.text(card) } } });
    const token = await this.credentials();
    const path = `/v7/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/reply`;
    const response = await this.request(path, { method: 'POST', headers: this.headers(token, 'POST', path, body), body }, 'send');
    const id = object(response.data)?.message_id;
    if (typeof id !== 'string' || !/^[a-z0-9_.:@-]{1,160}$/iu.test(id)) throw new OutboxUnknownError('wps_delivery_unknown');
    return { messageId: id };
  }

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

  /** Native cards use the official update endpoint. Text fallback remains append-only. */
  async updateCard(chatId: string, messageId: string, card: WpsCard): Promise<void> {
    if (!card.nativeCard) { await this.send('chat', chatId, card); return; }
    if (!safeChatId(chatId) || !boundedId(messageId)) throw new OutboxRetryableError('wps_request_invalid');
    const body = JSON.stringify({ type: 'card', content: { card: card.nativeCard } });
    const token = await this.credentials();
    const path = `/v7/messages/${encodeURIComponent(messageId)}/update`;
    await this.request(path, { method: 'POST', headers: this.headers(token, 'POST', path, body), body }, 'send');
  }

  /** 开放平台没有按去重键查询消息的接口；返回 null 让发件箱按结果不明处理。 */
  async findCardByDedupeKey(): Promise<{ messageId: string } | null> { return null; }

  close(): void { void this.dispatcher?.close(); }
}

/** 四项都配置时才启用真实发送；只配了一部分视为配置错误。 */
export function officialWpsClientFromEnv(env: NodeJS.ProcessEnv): OfficialWpsClient | undefined {
  const appId = env.STARMATE_WPS_APP_ID?.trim(), appSecret = env.STARMATE_WPS_APP_SECRET, companyId = env.STARMATE_WPS_COMPANY_ID?.trim();
  if (!appId && !appSecret && !companyId) return undefined;
  if (!appId || !appSecret || !companyId) throw new OfficialWpsConfigError('STARMATE_WPS_APP_ID、STARMATE_WPS_APP_SECRET、STARMATE_WPS_COMPANY_ID 需要同时配置');
  return new OfficialWpsClient({ appId, appSecret, companyId,
    ...(env.STARMATE_WPS_API_BASE_URL ? { baseUrl: env.STARMATE_WPS_API_BASE_URL } : {}),
    ...(env.STARMATE_P1_PUBLIC_ORIGIN ? {
      publicOrigin: env.STARMATE_P1_PUBLIC_ORIGIN.replace(/\/$/, '') + workbenchPath(env.STARMATE_P1_BASE_PATH),
    } : {}) });
}

// AirPage binary JSON can be returned inline or base64 encoded. Ignore attachments,
// attributes and links. Only descend through document nodes, never fetch their URLs.
function airpageText(value:unknown):string {
  if(typeof value==='string'){
    const trimmed=value.trim();
    if(!trimmed)return '';
    const json=trimmed.startsWith('[')||trimmed.startsWith('{')?trimmed:Buffer.from(trimmed,'base64').toString('utf8');
    value=JSON.parse(json);
  }
  function render(node:unknown,depth:number):string {
    if(depth>64)throw new Error('wps_airpage_depth');
    if(Array.isArray(node))return node.map(item=>render(item,depth+1)).join('');
    if(typeof node==='string')return node;
    const item=object(node);
    if(!item)return '';
    if(item.type==='hardBreak'||item.type==='hard_break')return '\n';
    const text=typeof item.text==='string'?item.text:render(item.content??item.children,depth+1);
    return ['paragraph','heading','title','p','tableRow','listItem','codeBlock'].includes(String(item.type))?text+'\n':text;
  }
  const page=object(object(value)?.data);
  if(Array.isArray(page?.mainBody)){
    return [render(page.title,0).trim(),render(page.mainBody,0).trim()].filter(Boolean).join('\n');
  }
  return render(value,0).trim();
}
