import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { requestHash, type WpsConnection, type WpsSealedGrant, type WpsGatewayRpc } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import { log } from './log';
import type { OfficialWpsClient } from './wps-official';

type Access = z.infer<typeof WpsGatewayRpc.meetingAccess.input>;
type Read = z.infer<typeof WpsGatewayRpc.cliRead.input>|z.infer<typeof WpsGatewayRpc.personalTranscript.input>|z.infer<typeof WpsGatewayRpc.document.input>;
type Pending = { documents:boolean; challenge:string; code:string; expires:number; next:number; interval:number };
type Client = Pick<OfficialWpsClient,'meetingAuthorization'|'sameHost'|'personalMinutes'> & Partial<Pick<OfficialWpsClient,'personalDocument'|'personalCli'>>;
const secret = z.string().min(1).max(8192).regex(/^[!-~]+$/);
const tokens = z.object({access_token:secret,refresh_token:secret.optional(),expires_in:z.int().positive()});
const device = z.object({verification_uri:z.literal('https://openapi.wps.cn/view/oauth/device/verify'),
  device_code:secret, user_code:z.string().regex(/^[A-Za-z0-9-]{4,32}$/), interval:z.int().positive(), expires_in:z.int().positive()});

type Update={grant?:WpsSealedGrant|null;resume?:true};
type Transcript=z.infer<typeof WpsGatewayRpc.personalTranscript.output>['result'];
// Only the gateway holds keys and plaintext. Its local inbox may be on a temporary volume.
export class MeetingAccess {
  private readonly pending = new Map<string,Pending>();
  private readonly busy = new Set<string>();
  private readonly key: Buffer;
  constructor(private client:Client, private scope:string, appSecret:string) {
    this.key=Buffer.from(hkdfSync('sha256',appSecret,scope,'meeting-oauth-v1',32));
  }

  private owner(input:Pick<Access,'hostId'|'account'>) {
    return requestHash([this.scope,input.hostId,input.account]);
  }

  private seal(owner:string, data:z.infer<typeof tokens>, until:number, documents=false) {
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',this.key,iv);
    cipher.setAAD(Buffer.from(requestHash([owner,until])));
    const body=Buffer.concat([cipher.update(JSON.stringify({documents,access:data.access_token, refresh:data.refresh_token,
      expires:Date.now()+data.expires_in*1000})),cipher.final()]);
    return {blob:Buffer.concat([iv,cipher.getAuthTag(),body]).toString('base64url'),until};
  }

  private load(owner:string, sealed:WpsSealedGrant|undefined) {
    if(!sealed || sealed.until<=Date.now())return;
    try {
      const {until}=sealed;
      const blob=Buffer.from(sealed.blob,'base64url');
      const decipher=createDecipheriv('aes-256-gcm',this.key,blob.subarray(0,12));
      decipher.setAAD(Buffer.from(requestHash([owner,until])));
      decipher.setAuthTag(blob.subarray(12,28));
      const value=JSON.parse(Buffer.concat([decipher.update(blob.subarray(28)),decipher.final()]).toString()) as
        {documents:boolean;access:string;refresh?:string;expires:number};
      if(value.refresh||value.expires>Date.now())return {...value,until};
    } catch { /* Invalid account binding or rotated key. */ }
  }

  async connect(input:Access) {
    const update:Update={};
    const result=await this.authorize(input,update);
    return {result,...update};
  }

  private async authorize(input:Access,update:Update):Promise<WpsConnection> {
    const owner=this.owner(input), {command}=input, now=Date.now();
    for (const [id,p] of this.pending) if (p.expires<=now) this.pending.delete(id);
    if(command.op==='status'){
      const grant=this.load(owner,input.grant);
      if(!grant&&input.grant)update.grant=null;
      return grant?{status:'connected',...(grant.documents?{documents:true}:{})}:{status:'disconnected'};
    }
    if (this.busy.has(owner)) return {status:command.op==='poll'?'pending':'unavailable'};
    this.busy.add(owner);
    try {
      if (command.op==='disconnect') {
        this.pending.delete(owner);
        update.grant=null;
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
      update.grant=this.seal(owner,data,now+365*86400_000,pending.documents);
      return {status:'connected',...(pending.documents?{documents:true}:{})};
    } catch { return {status:'unavailable'}; }
    finally { this.busy.delete(owner); }
  }

  async read(input:Read) {
    const update:Update={};
    const result=await this.readWithGrant(input,update);
    return {result,...update};
  }

  private async readWithGrant(input:Read,update:Update):Promise<Transcript> {
    const owner=this.owner(input);
    if (this.busy.has(owner)) return {status:'unavailable'};
    this.busy.add(owner);
    try {
      const grant=this.load(owner,input.grant);
      if (!grant&&input.grant) update.grant=null;
      if (!grant || (('fileId' in input || ('operation' in input && input.operation.kind==='document')) && !grant.documents)) return {status:'forbidden'};
      let token=grant.access;
      if (grant.expires<Date.now()+60_000 && grant.refresh) {
        const response=await this.client.meetingAuthorization('refresh',grant.refresh);
        if (response.error==='invalid_grant') {
          log.warn('wps_personal_refresh',{outcome:'invalid_grant'});
          update.grant=null;
          return {status:'forbidden'};
        }
        const data=tokens.parse(response);
        // WPS has already retired the previous refresh token. Keep the new envelope
        // on a transient identity lookup failure. Every read still verifies identity.
        update.grant=this.seal(owner,{...data,refresh_token:data.refresh_token??grant.refresh},grant.until,grant.documents);
        // Return the sealed rotation before any identity or resource round trip. The
        // resumed request verifies the user with the newly persisted credential.
        if (input.saveRotation) {
          update.resume=true;
          log.info('wps_personal_refresh',{outcome:'rotated'});
          return {status:'pending'};
        }
        if (!await this.client.sameHost(data.access_token,input.hostId,'meetingId' in input?undefined:input)) {
          update.grant=null;
          log.warn('wps_personal_refresh',{outcome:'identity_mismatch'});
          return {status:'identity'};
        }
        log.info('wps_personal_refresh',{outcome:'rotated'});
        token=data.access_token;
      }
      if('operation' in input) {
        if(!this.client.personalCli)return {status:'unavailable'};
        if(!await this.client.sameHost(token,input.hostId,input)) {
          update.grant=null;
          return {status:'identity'};
        }
        return await this.client.personalCli(token,input.operation);
      }
      if('fileId' in input){
        if(!this.client.personalDocument||!await this.client.sameHost(token,input.hostId,input)){
          update.grant=null;return {status:'identity'};
        }
        return await this.client.personalDocument(token,input.fileId);
      }
      const result=await this.client.personalMinutes(token,input.hostId,input.meetingId,input.endedAt);
      if (result.status==='identity') update.grant=null;
      return result;
    } catch { return {status:'unavailable'}; }
    finally { this.busy.delete(owner); }
  }
}
