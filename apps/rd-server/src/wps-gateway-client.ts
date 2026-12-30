import type { Db } from './db';
import type { WpsSealedGrant } from '@starmeta-ai/contracts/rd';
import { meetingConfig } from './wps-meeting-config';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import { P1IntegrationId, requestHash, WpsGatewayRpc, WpsPilot, WpsSharedApp } from '@starmeta-ai/contracts/rd';
import type { z } from 'zod';
import { wpsGatewayScopes } from './wps-gateway-scope';
import { OutboxUnknownError } from './outbox';

type Rpc = typeof WpsGatewayRpc;
type PersonalRoute='cliRead'|'meetingAccess'|'document'|'personalTranscript';
type GatewayMethods = {
  [K in keyof Rpc]: K extends PersonalRoute
    ? (input:Omit<z.infer<Rpc[K]['input']>,'grant'|'saveRotation'>)=>Promise<z.infer<Rpc[K]['output']>['result']>
    : (input: z.infer<Rpc[K]['input']>) => Promise<z.infer<Rpc[K]['output']>>;
};
type OptionalMethods = 'cliRead' | 'document' | 'personalTranscript' | 'meetingAccess' | 'hostTranscript' | 'groupName';
export type WpsTransport = Omit<GatewayMethods, OptionalMethods> & Partial<Pick<GatewayMethods, OptionalMethods>>;
// Keep only opaque gateway envelopes on the existing durable chat volume.
// Serialize exchanges per account so a late refresh cannot undo a disconnect.
export class WpsGrantStore {
  private readonly busy=new Set<string>();
  constructor(private db:Db){
    db.exec('CREATE TABLE IF NOT EXISTS wps_personal_grants (owner TEXT PRIMARY KEY, blob TEXT NOT NULL, until_ms INTEGER NOT NULL)');
    db.run('DELETE FROM wps_personal_grants WHERE until_ms<=?',Date.now());
  }

  async exchange<T>(input:{account:string;hostId:string},
    run:(grant:WpsSealedGrant|undefined)=>Promise<{result:T;grant?:WpsSealedGrant|null|undefined;resume?:true|undefined}>):Promise<T>{
    const owner=requestHash([input.account,input.hostId]);
    if(this.busy.has(owner))throw new Error('wps_account_busy');
    this.busy.add(owner);
    try {
      const saved=this.db.get<WpsSealedGrant>('SELECT blob,until_ms AS until FROM wps_personal_grants WHERE owner=?',owner);
      const first=await run(saved);
      this.persist(owner,saved,first.grant);
      if (!first.resume) return first.result;
      if (!first.grant || !saved) throw new Error('wps_grant_missing');
      // Keep the account lock across both calls. Never retry the retired token.
      const next=await run(first.grant);
      this.persist(owner,first.grant,next.grant);
      if(next.resume)throw new Error('wps_grant_too_short');
      return next.result;
    }finally{this.busy.delete(owner);}
  }

  // Other workers may have disconnected or reauthorized while the RPC was in flight.
  private persist(owner:string,saved:WpsSealedGrant|undefined,grant:WpsSealedGrant|null|undefined){
    if (grant === null && saved) {
      this.db.run('DELETE FROM wps_personal_grants WHERE owner=? AND blob=?',owner,saved.blob);
    } else if (grant) {
      const written = saved
        ? this.db.run('UPDATE wps_personal_grants SET blob=?,until_ms=? WHERE owner=? AND blob=?',
          grant.blob,grant.until,owner,saved.blob)
        : this.db.run('INSERT OR IGNORE INTO wps_personal_grants VALUES(?,?,?)',owner,grant.blob,grant.until);
      if (!written.changes) throw new Error('wps_grant_changed');
    } else if (saved && !this.db.get('SELECT 1 FROM wps_personal_grants WHERE owner=? AND blob=?',owner,saved.blob)) {
      throw new Error('wps_grant_changed');
    }
  }
}
export interface WpsPilotOptions {
  bindGrantStore?:(db:Db)=>void;
  gateway: WpsTransport;
  companyId: string;
  pilot: WpsPilot;
  sharedApp?: WpsSharedApp;
  workbenchEntry?: boolean;
  web?: { origin: string; appId: string };
  /** 会后提醒主持人把会议整理成个人纪要。网关侧也要开启。 */
  meetings?: boolean;
  meetingHosts?: string[];
  meetingStart?: number;
}

/** Dedicated CA and client identity. Never forward browser cookies or use system trust. */
export function wpsGatewayFromEnv(env: NodeJS.ProcessEnv): WpsPilotOptions | undefined {
  const url = env.STARMATE_WPS_GATEWAY_URL;
  if (!url && !env.STARMATE_WPS_PILOT) return;
  try {
    const dir = env.STARMATE_WPS_TLS_DIR;
    const origin = new URL(url ?? '');
    if (!dir || origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' ||
        origin.search || origin.hash || env.STARMATE_P1_MODE !== 'writable' || env.STARMATE_WPS_APP_SECRET || env.STARMATE_WPS_APP_ID) {
      throw new Error();
    }
    const companyId = P1IntegrationId.parse(env.STARMATE_WPS_COMPANY_ID);
    const pilot = WpsPilot.parse(JSON.parse(env.STARMATE_WPS_PILOT ?? ''));
    const sharedApp = WpsSharedApp.optional().parse(env.STARMATE_WPS_SHARED_APP);
    const webOrigin = sharedApp==='secondary' ? undefined : env.STARMATE_WPS_WEB_ORIGIN;
    const appId = env.STARMATE_WPS_WEB_APP_ID;
    const web = webOrigin && webOrigin.startsWith('https://') && URL.canParse(webOrigin) &&
      new URL(webOrigin).origin === webOrigin && appId && P1IntegrationId.safeParse(appId).success
      ? { origin: webOrigin, appId } : undefined;
    const { scope, loginScope } = wpsGatewayScopes(companyId, pilot, sharedApp, env.STARMATE_WPS_EXPECTED_APP_ID, web);
    const tls = { ca: readFileSync(join(dir, 'ca.crt')), cert: readFileSync(join(dir, 'tls.crt')),
      key: readFileSync(join(dir, 'tls.key')), rejectUnauthorized: true };
    const post = (route: keyof Rpc, value: unknown) => new Promise<unknown>((resolve, reject) => {
      const body = JSON.stringify(WpsGatewayRpc[route].input.parse(value));
      const failed = () => reject(new Error('wps_gateway_unavailable'));
      const routeScope = route === 'login' || route === 'hostTranscript' ? loginScope : scope;
      if (!routeScope) return failed();
      // 群消息和会议转写体积较大，且网关要向 WPS 查询多次。
      const bulk = route === 'cliRead' || route === 'document' || route === 'personalTranscript' || route === 'meetingAccess' || route === 'history' || route === 'meetings' || route === 'transcript' || route === 'hostTranscript';
      const limit = bulk ? 256 * 1024 : 65536;
      const req = request(new URL('/' + route, origin), {
        ...tls, method: 'POST', signal: AbortSignal.timeout(bulk ? 60_000 : 10_000),
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-starmeta-wps-scope': routeScope },
      }, res => {
        let size = 0;
        const chunks: Buffer[] = [];
        res.on('error', failed);
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) res.destroy(new Error('oversize'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode !== 200 || !res.complete || size > limit) return failed();
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { failed(); }
        });
      });
      req.on('error', failed);
      req.end(body);
    });
    const start = env.STARMATE_WPS_MEETING_START;
    const meetingStart = start === undefined ? undefined : Date.parse(start);
    if (meetingStart !== undefined && (!Number.isFinite(meetingStart) || meetingStart <= 0 || meetingStart > Date.now()))
      throw new Error('invalid_meeting_start');
    let store:WpsGrantStore;
    return {workbenchEntry:env.STARMATE_WPS_MEETING_ENTRY==='workbench',bindGrantStore:db=>{store=new WpsGrantStore(db);}, companyId, pilot, sharedApp, ...(meetingStart ? { meetingStart } : {}), ...(web ? { web } : {}), ...meetingConfig(env, pilot), gateway: {
      login: async input => WpsGatewayRpc.login.output.parse(await post('login', input)),
      pull: async input => WpsGatewayRpc.pull.output.parse(await post('pull', input)),
      ack: async input => WpsGatewayRpc.ack.output.parse(await post('ack', input)),
      groupName: async input => WpsGatewayRpc.groupName.output.parse(await post('groupName', input)),
      history: async input => WpsGatewayRpc.history.output.parse(await post('history', input)),
      meetings: async input => WpsGatewayRpc.meetings.output.parse(await post('meetings', input)),
      meetingAccess:input=>sharedApp==='secondary' && input.command.op!=='disconnect'
        ? Promise.resolve({status:'primary_only' as const}) : store.exchange(input,async grant=>
        WpsGatewayRpc.meetingAccess.output.parse(await post('meetingAccess',{...input,grant}))),
      cliRead:input=>sharedApp==='secondary' ? Promise.resolve({status:'primary_only' as const}) : store.exchange(input,async grant=>
        WpsGatewayRpc.cliRead.output.parse(await post('cliRead',{...input,grant,saveRotation:true}))),
      document:input=>sharedApp==='secondary' ? Promise.resolve({status:'primary_only' as const}) : store.exchange(input,async grant=>
        WpsGatewayRpc.document.output.parse(await post('document',{...input,grant,saveRotation:true}))),
      personalTranscript:input=>sharedApp==='secondary' ? Promise.resolve({status:'primary_only' as const}) : store.exchange(input,async grant=>
        WpsGatewayRpc.personalTranscript.output.parse(await post('personalTranscript',{...input,grant,saveRotation:true}))),
      hostTranscript: async input => WpsGatewayRpc.hostTranscript.output.parse(await post('hostTranscript', input)),
      transcript: async input => WpsGatewayRpc.transcript.output.parse(await post('transcript', input)),
      user: async input => WpsGatewayRpc.user.output.parse(await post('user', input)),
      send: async input => {
        try { return WpsGatewayRpc.send.output.parse(await post('send', input)); }
        catch { throw new OutboxUnknownError('wps_delivery_unknown'); }
      },
    } };
  } catch { throw new Error('请核对 WPS 可写工作台、应用企业、共享模式、试点名单（每群 2 至 7 人，超过 6 名试点成员须逐群配置 groupMembers）、网关 HTTPS 地址和双向证书'); }
}
