import {DatabaseSync} from 'node:sqlite';
import {afterEach,expect,it,vi} from 'vitest';
import {requestHash} from '@starmeta-ai/contracts/rd';
import {Db} from '../src/db';
import {WpsGrantStore} from '../src/wps-gateway-client';
import {MeetingAccess} from '../src/wps-meeting-access';
import {OfficialWpsClient} from '../src/wps-official';

afterEach(()=>vi.useRealTimers());
const user={hostId:'host',account:requestHash(['alice'])};
const read={...user,meetingId:'one',endedAt:1720000000};
const start={...user,command:{op:'start' as const}};
const device={device_code:'private-challenge',user_code:'ABCD-1234',verification_uri:'https://openapi.wps.cn/view/oauth/device/verify',expires_in:600,interval:5};
const grant={access_token:'private-access',refresh_token:'private-refresh',expires_in:120};
function persistent(db:DatabaseSync,client:ConstructorParameters<typeof MeetingAccess>[0]){
  const store=new WpsGrantStore(new Db(db));
  const gateway=new MeetingAccess(client,'tenant','unit-only');
  return {
    connect:(input:Parameters<MeetingAccess['connect']>[0])=>store.exchange(input,async grant=>gateway.connect({...input,grant})),
    read:(input:Parameters<MeetingAccess['read']>[0])=>store.exchange(input,async grant=>gateway.read({...input,grant,saveRotation:true})),
  };
}
function setup(){
  vi.useFakeTimers();
  const db=new DatabaseSync(':memory:');
  const client={
    meetingAuthorization:vi.fn<OfficialWpsClient['meetingAuthorization']>().mockResolvedValueOnce(device).mockResolvedValue(grant),
    sameHost:vi.fn<OfficialWpsClient['sameHost']>().mockResolvedValue(true),
    personalCli:vi.fn<OfficialWpsClient['personalCli']>().mockResolvedValue({status:'ready',text:'甲',truncated:false}),
    personalMinutes:vi.fn<OfficialWpsClient['personalMinutes']>().mockResolvedValue({status:'ready',text:'纪要',truncated:false}),
  };
  const access=persistent(db,client);
  return {client,access,db};
}
async function challenge(access:ReturnType<typeof persistent>) {
  const result=await access.connect(start);
  expect(JSON.stringify(result)).not.toContain(device.device_code);
  if(result.status!=='challenge')throw Error(result.status);
  return {...user,command:{op:'poll' as const,challenge:result.challenge}};
}
it('recognizes the WPS device polling response envelope without returning debug details',async()=>{
  const client=new OfficialWpsClient({appId:'unit',appSecret:'example',companyId:'test',
    fetch:async()=>Response.json({code:40000999,msg:'authorization_pending',debug:{desc:'private'}},{status:400})});
  expect(await client.meetingAuthorization('poll','local')).toEqual({error:'authorization_pending'});
});
it('isolates a challenge by binding, rejects the wrong account and consumes the challenge',async()=>{
  const {access,client,db}=setup();
  const poll=await challenge(access);
  expect(await access.connect(poll)).toEqual({status:'pending'});
  vi.advanceTimersByTime(5000);
  expect(await access.connect({...poll,account:'b'.repeat(64)})).toEqual({status:'expired'});
  client.sameHost.mockResolvedValueOnce(false);
  expect(await access.connect(poll)).toEqual({status:'identity'});
  expect(await access.connect(poll)).toEqual({status:'expired'});
  expect(await access.read(read)).toEqual({status:'forbidden'});
  expect(client.personalMinutes).not.toHaveBeenCalled();
  db.close();
});
it('keeps tokens encrypted across a restart, refreshes only for the bound host and forgets disconnected access',async()=>{
  const {access,client,db}=setup();
  const poll=await challenge(access);
  vi.advanceTimersByTime(5000);
  expect(await access.connect(poll)).toEqual({status:'connected'});
  const raw=db.prepare('SELECT blob FROM wps_personal_grants').get()!;
  expect(Buffer.from(raw.blob as string,'base64url').toString()).not.toContain('private-');
  const next=persistent(db,client);
  expect(await next.read({...read,hostId:'other'})).toEqual({status:'forbidden'});
  expect(await next.read({...read,account:'b'.repeat(64)})).toEqual({status:'forbidden'});
  vi.advanceTimersByTime(100000);
  client.meetingAuthorization.mockResolvedValueOnce({...grant,access_token:'renewed'});
  expect(await next.read(read)).toMatchObject({status:'ready'});
  expect(client.meetingAuthorization).toHaveBeenLastCalledWith('refresh',grant.refresh_token);
  expect(client.personalMinutes).toHaveBeenCalledWith('renewed',user.hostId,'one',read.endedAt);
  await next.connect({...user,command:{op:'disconnect'}});
  expect(await next.read(read)).toEqual({status:'forbidden'});
  db.close();
});

it('binds CLI operations to the connected user, scope and current grant',async()=>{
  const {access,client,db}=setup();
  const poll=await challenge(access);
  vi.advanceTimersByTime(5000);
  await access.connect(poll);
  const operation={kind:'me' as const};
  expect(await access.read({...user,account:requestHash(['bob']),operation})).toEqual({status:'forbidden'});
  expect(await access.read({...user,operation:{kind:'document',fileId:'a'}})).toEqual({status:'forbidden'});
  expect(await access.read({...user,operation})).toMatchObject({text:'甲'});
  expect(client.personalCli).toHaveBeenCalledWith(grant.access_token,operation);
  await access.connect({...user,command:{op:'disconnect'}});
  expect(await access.read({...user,operation})).toEqual({status:'forbidden'});
  expect(client.personalCli).toHaveBeenCalledTimes(1);
  db.close();
});

it('keeps document scope optional and isolates OIDC users',async()=>{
  const {access,client,db}=setup();
  const poll=await challenge(access);
  vi.advanceTimersByTime(5000);
  await access.connect(poll);
  const actor=user;
  expect(await access.connect({...actor,command:{op:'status'}})).toMatchObject({status:'connected'});
  expect(await access.read(read)).toMatchObject({status:'ready'});
  expect(await access.read({...actor,fileId:'file'})).toMatchObject({status:'forbidden'});
  client.meetingAuthorization.mockResolvedValueOnce({error:'invalid_scope'});
  expect(await access.connect({...actor,command:{op:'start',documents:true}})).toMatchObject({status:'scope'});
  expect(await access.connect({...actor,command:{op:'status'}})).toMatchObject({status:'connected'});
  expect(await access.connect({...actor,account:requestHash(['issuer','bob']),command:{op:'status'}})).toMatchObject({status:'disconnected'});
  db.close();
});

it('rejects a modified expiry after gateway replacement and cannot refresh another user',async()=>{
  const {access,client,db}=setup();
  const poll=await challenge(access);
  vi.advanceTimersByTime(5000);
  await access.connect(poll);
  db.exec('UPDATE wps_personal_grants SET until_ms=until_ms+1');
  const next=persistent(db,client);
  expect(await next.read(read)).toEqual({status:'forbidden'});
  expect(client.personalMinutes).not.toHaveBeenCalled();
  expect(db.prepare('SELECT 1 FROM wps_personal_grants').get()).toBeUndefined();
  db.close();
});

it('requests delegated smart document access and previews only text from the selected AirPage',async()=>{
  const body={type:'doc',content:[{type:'heading',content:[{type:'text',text:'标题'}]},
    {type:'paragraph',attrs:{url:'hidden'},content:[{type:'text',text:'第一'},{type:'text',text:'段'}]}]};
  const calls:{url:string;init:RequestInit|undefined}[]=[];
  let content:unknown=body;
  const client=new OfficialWpsClient({appId:'unit',companyId:'test',appSecret:'example',fetch:async(url,init)=>{
    calls.push({url:String(url),init});
    return Response.json({code:0,data:{content,attachment_list:[{text:'hidden'}]}});
  }});
  await client.meetingAuthorization('device','',true);
  const scopes=new URLSearchParams(String(calls[0]?.init?.body)).get('scope')?.split(' ');
  expect(scopes).toContain('kso.meeting.read');
  expect(scopes).toContain('kso.airpage.read');
  expect(scopes).not.toContain('kso.file.read');
  for(const data of [body,JSON.stringify(body),Buffer.from(JSON.stringify(body)).toString('base64')]){
    content=data;
    expect(await client.personalDocument('test-delegated','123')).toEqual({status:'ready',text:'标题\n第一段',truncated:false});
    expect(calls.at(-1)).toMatchObject({url:'https://openapi.wps.cn/v7/airpage/123/export_to_json',init:{method:'POST',headers:{authorization:'Bearer test-delegated'}}});
  }
  expect(calls).toHaveLength(4);
});

it('does not let a stale refresh rejection erase a replacement grant from a different worker',async()=>{
  const db=new DatabaseSync(':memory:');
  const a=new WpsGrantStore(new Db(db)),b=new WpsGrantStore(new Db(db));
  const initial={blob:'old',until:Date.now()+86400000},replacement={...initial,blob:'new'};
  await a.exchange(user,async()=>({result:true,grant:initial}));
  await a.exchange(user,async saved=>{
    expect(saved).toEqual(initial);
    await b.exchange(user,async()=>({result:true,grant:replacement}));
    return {result:false,grant:null};
  });
  expect(await b.exchange(user,async grant=>({result:grant}))).toEqual(replacement);
  db.close();
});

it('does not restore access after disconnect while another worker refreshes',async()=>{
  const db=new DatabaseSync(':memory:');
  const a=new WpsGrantStore(new Db(db)),b=new WpsGrantStore(new Db(db));
  const grant={blob:'old',until:Date.now()+86400000};
  await a.exchange(user,async()=>({result:true,grant}));
  await expect(a.exchange(user,async()=>{
    await b.exchange(user,async()=>({result:true,grant:null}));
    return {result:true,grant:{...grant,blob:'new'}};
  })).rejects.toThrow();
  expect(await b.exchange(user,async saved=>({result:saved}))).toBeUndefined();
  db.close();
});

it('withholds an in-flight result after another workbench disconnects the grant',async()=>{
  const db=new DatabaseSync(':memory:');
  const a=new WpsGrantStore(new Db(db)),b=new WpsGrantStore(new Db(db));
  await a.exchange(user,async()=>({result:true,grant:{blob:'old',until:Date.now()+86400000}}));
  await expect(a.exchange(user,async()=>{
    await b.exchange(user,async()=>({result:true,grant:null}));
    return {result:'private'};
  })).rejects.toThrow('wps_grant_changed');
  db.close();
});

it('reads the exported AirPage title and body without including attachments and metadata',async()=>{
  const data={title:[{type:'text',content:'会议回顾'}],mainBody:[
    {type:'paragraph',content:[{type:'text',content:'第一'},{type:'text',content:'段'}],attrs:{link:'private'}},
    {type:'paragraph',content:[{type:'text',content:'第二段'}]},
  ],comments:[{text:'private'}]};
  const content=Buffer.from(JSON.stringify({data})).toString('base64');
  const client=new OfficialWpsClient({appId:'unit',companyId:'test',appSecret:'unit-only',
    fetch:async()=>Response.json({data:{content,attachment_list:[{text:'private'}]}})});
  expect(await client.personalDocument('test-delegated','123')).toEqual({
    status:'ready',text:'会议回顾\n第一段\n第二段',truncated:false,
  });
});

it('persists a rotated token before starting the resource read even if the gateway response is lost',async()=>{
  const {access,client,db}=setup();
  const poll=await challenge(access);
  vi.advanceTimersByTime(5000);
  await access.connect(poll);
  vi.advanceTimersByTime(100000);
  const input={...user,operation:{kind:'meetings' as const,days:7}};
  const fresh={...grant,access_token:'next',refresh_token:'one-use'};
  client.meetingAuthorization.mockResolvedValueOnce(fresh).mockResolvedValue({error:'invalid_grant'});
  const before=db.prepare('SELECT until_ms FROM wps_personal_grants').get();
  const gateway=new MeetingAccess(client,'tenant','unit-only');
  const store=new WpsGrantStore(new Db(db));
  await expect(store.exchange(user,async saved=>{
    const reply=await gateway.read({...input,grant:saved,saveRotation:true});
    if(client.personalCli.mock.calls.length)throw Error('gateway closed');
    return reply;
  })).rejects.toThrow('gateway closed');
  expect(client.personalCli).toHaveBeenCalledTimes(1);
  const restarted=persistent(db,client);
  expect(await restarted.read(input)).toMatchObject({status:'ready'});
  expect(client.personalCli).toHaveBeenLastCalledWith('next',input.operation);
  expect(client.meetingAuthorization).toHaveBeenCalledTimes(3);
  expect(db.prepare('SELECT until_ms FROM wps_personal_grants').get()).toEqual(before);
  db.close();
});

it('keeps the rotated envelope across an identity lookup outage without releasing user data',async()=>{
  const {access,client,db}=setup();
  const poll=await challenge(access);
  vi.advanceTimersByTime(5000);
  await access.connect(poll);
  vi.advanceTimersByTime(100000);
  const op={...user,operation:{kind:'me' as const}};
  client.meetingAuthorization.mockResolvedValueOnce({...grant,access_token:'second',refresh_token:'replacement'});
  client.sameHost.mockRejectedValueOnce(new Error('upstream unavailable'));
  expect(await access.read(op)).toEqual({status:'unavailable'});
  expect(client.personalCli).not.toHaveBeenCalled();
  const next=persistent(db,client);
  expect(await next.read(op)).toMatchObject({status:'ready'});
  expect(client.personalCli).toHaveBeenCalledWith('second',op.operation);
  vi.advanceTimersByTime(100000);
  client.meetingAuthorization.mockResolvedValueOnce({error:'invalid_grant'});
  expect(await next.read(op)).toEqual({status:'forbidden'});
  expect(client.meetingAuthorization).toHaveBeenLastCalledWith('refresh','replacement');
  expect(await next.connect({...user,command:{op:'status'}})).toEqual({status:'disconnected'});
  db.close();
});
