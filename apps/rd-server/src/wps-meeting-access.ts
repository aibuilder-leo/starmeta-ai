import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { requestHash, type WpsConnection, type WpsGatewayRpc } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { OfficialWpsClient } from './wps-official';

type Access = z.infer<typeof WpsGatewayRpc.meetingAccess.input>;
type Read = z.infer<typeof WpsGatewayRpc.personalTranscript.input>|z.infer<typeof WpsGatewayRpc.document.input>;
type Pending = { documents:boolean; challenge:string; code:string; expires:number; next:number; interval:number };
type Client = Pick<OfficialWpsClient,'meetingAuthorization'|'sameHost'|'personalMinutes'> & Partial<Pick<OfficialWpsClient,'personalDocument'>>;
const secret = z.string().min(1).max(16384).regex(/^\S+$/);
const tokens = z.object({access_token:secret,refresh_token:secret.optional(),expires_in:z.int().positive()});
const device = z.object({verification_uri:z.literal('https://openapi.wps.cn/view/oauth/device/verify'),
  device_code:secret, user_code:z.string().regex(/^[A-Za-z0-9-]{4,32}$/), interval:z.int().positive(), expires_in:z.int().positive()});

// Only the gateway handles WPS tokens. Each host, tenant, app, project and binding has a separate grant.
export class MeetingAccess {
  private readonly pending = new Map<string,Pending>();
  private readonly busy = new Set<string>();
  private readonly key: Buffer;
  constructor(private db:DatabaseSync, private client:Client, private scope:string, appSecret:string) {
    this.key=Buffer.from(hkdfSync('sha256',appSecret,scope,'meeting-oauth-v1',32));
    db.exec('CREATE TABLE IF NOT EXISTS wps_meeting_access (owner TEXT PRIMARY KEY, grant_blob BLOB NOT NULL, until_ms INTEGER NOT NULL)');
    db.prepare('DELETE FROM wps_meeting_access WHERE until_ms<=?').run(Date.now());
  }

  private owner(input:Pick<Access,'hostId'|'account'>) {
    return requestHash([this.scope,input.hostId,input.account]);
  }

  private save(owner:string, data:z.infer<typeof tokens>, until:number, documents=false) {
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',this.key,iv);
    cipher.setAAD(Buffer.from(owner));
    const body=Buffer.concat([cipher.update(JSON.stringify({documents,access:data.access_token, refresh:data.refresh_token,
      expires:Date.now()+data.expires_in*1000})),cipher.final()]);
    this.db.prepare('INSERT OR REPLACE INTO wps_meeting_access VALUES(?,?,?)')
      .run(owner,Buffer.concat([iv,cipher.getAuthTag(),body]),until);
  }

  private load(owner:string) {
    const row=this.db.prepare('SELECT grant_blob,until_ms FROM wps_meeting_access WHERE owner=?').get(owner);
    if (!row) return;
    const until=Number(row.until_ms);
    if (until>Date.now()) {
      try {
        const blob=Buffer.from(row.grant_blob as Uint8Array);
        const decipher=createDecipheriv('aes-256-gcm',this.key,blob.subarray(0,12));
        decipher.setAAD(Buffer.from(owner));
        decipher.setAuthTag(blob.subarray(12,28));
        const value=JSON.parse(Buffer.concat([decipher.update(blob.subarray(28)),decipher.final()]).toString()) as
          {documents?:boolean;access:string; refresh?:string; expires:number};
        if (value.refresh || value.expires>Date.now()) return {...value,until};
      } catch { /* A rotated application secret requires fresh consent. */ }
    }
    this.remove(owner);
  }

  private remove(owner:string) {
    this.db.prepare('DELETE FROM wps_meeting_access WHERE owner=?').run(owner);
  }

  async connect(input:Access):Promise<WpsConnection> {
    const owner=this.owner(input), {command}=input, now=Date.now();
    for (const [id,p] of this.pending) if (p.expires<=now) this.pending.delete(id);
    // Move a matched pilot grant to the durable OIDC subject once, without extending its lifetime.
    if(input.legacy&&input.legacy!==input.account&&!input.emailHash){
      const prior=this.owner({hostId:input.hostId,account:input.legacy});
      const grant=this.load(prior);
      if(grant){
        if(!this.load(owner))this.save(owner,{access_token:grant.access,refresh_token:grant.refresh,
          expires_in:Math.floor((grant.expires-now)/1000)},grant.until,grant.documents);
        this.remove(prior);
      }
    }
    if(command.op==='status'){
      const grant=this.load(owner);
      return grant?{status:'connected',...(grant.documents?{documents:true}:{})}:{status:'disconnected'};
    }
    if (this.busy.has(owner)) return {status:command.op==='poll'?'pending':'unavailable'};
    this.busy.add(owner);
    try {
      if (command.op==='disconnect') {
        this.pending.delete(owner);
        this.remove(owner);
        return {status:'disconnected'};
      }
      if (command.op==='start') {
        const prior=this.pending.get(owner);
        if ((prior && prior.next>now) || this.pending.size>=200) return {status:'unavailable'};
        const documents=!!command.documents;
        const response=await this.client.meetingAuthorization('device','',documents);
        if(response.error==='invalid_scope')return {status:'scope'};
        const result=device.parse(response);
        const challenge=randomUUID(),expiresAt=now+Math.min(result.expires_in,600)*1000, interval=Math.max(5,result.interval);
        this.pending.set(owner,{documents,challenge,code:result.device_code,expires:expiresAt,next:now+interval*1000,interval});
        return {status:'challenge',challenge,userCode:result.user_code,expiresAt,interval};
      }
      const pending=this.pending.get(owner);
      if (!pending || pending.challenge!==command.challenge) return {status:'expired'};
      if (pending.next>now) return {status:'pending'};
      pending.next=now+pending.interval*1000;
      const result=await this.client.meetingAuthorization('poll',pending.code);
      if (result.error==='authorization_pending') return {status:'pending'};
      if (result.error==='slow_down') {
        pending.interval+=5;
        pending.next=Date.now()+pending.interval*1000;
        return {status:'pending'};
      }
      this.pending.delete(owner);
      if (result.error || pending.expires<=Date.now()) return {status:result.error==='access_denied'?'denied':'expired'};
      const data=tokens.parse(result);
      if (!await this.client.sameHost(data.access_token,input.hostId,input)) return {status:'identity'};
      this.save(owner,data,now+365*86400_000,pending.documents);
      return {status:'connected',...(pending.documents?{documents:true}:{})};
    } catch { return {status:'unavailable'}; }
    finally { this.busy.delete(owner); }
  }

  async read(input:Read):Promise<z.infer<typeof WpsGatewayRpc.personalTranscript.output>> {
    const owner=this.owner(input);
    if (this.busy.has(owner)) return {status:'unavailable'};
    this.busy.add(owner);
    try {
      const grant=this.load(owner);
      if (!grant || ('driveId' in input && !grant.documents)) return {status:'forbidden'};
      let token=grant.access;
      if (grant.expires<Date.now()+60_000 && grant.refresh) {
        const response=await this.client.meetingAuthorization('refresh',grant.refresh);
        if (response.error==='invalid_grant') { this.remove(owner); return {status:'forbidden'}; }
        const data=tokens.parse(response);
        if (!await this.client.sameHost(data.access_token,input.hostId,'driveId' in input?input:undefined)) { this.remove(owner); return {status:'identity'}; }
        this.save(owner,{...data,refresh_token:data.refresh_token??grant.refresh},grant.until,grant.documents);
        token=data.access_token;
      }
      if('driveId' in input){
        if(!this.client.personalDocument||!await this.client.sameHost(token,input.hostId,input)){
          this.remove(owner);return {status:'identity'};
        }
        return await this.client.personalDocument(token,input.driveId,input.fileId);
      }
      const result=await this.client.personalMinutes(token,input.hostId,input.meetingId,input.endedAt);
      if (result.status==='identity') this.remove(owner);
      return result;
    } catch { return {status:'unavailable'}; }
    finally { this.busy.delete(owner); }
  }
}
