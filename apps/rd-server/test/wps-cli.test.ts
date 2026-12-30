import { randomUUID } from 'node:crypto';
import { ChatService, openChatDatabase } from '../src/chat/service';
import { expect,it,vi } from 'vitest';
import { replyStyle } from '../src/plain-language';
import { wpsContext } from '../src/chat/wps-tool';
import { OfficialWpsClient } from '../src/wps-official';

const plan=(op:object)=>async()=>({choices:[{message:{tool_calls:[{function:{name:'wps365_read',arguments:JSON.stringify(op)}}]}}]});
it('limits WPS access to the current request and treats the response as untrusted text',async()=>{
  const read=vi.fn().mockResolvedValue({status:'ready',text:'资料 Bearer abcdefghijklmnop',truncated:false});
  const signal=new AbortController().signal;
  for(const op of [{kind:'document',fileId:'12'},{kind:'document',fileId:'other'},{kind:'send'},{kind:'me',hostId:'other'}])
    await wpsContext('读取 WPS 智能文档 123',read,plan(op),signal);
  expect(read).not.toHaveBeenCalled();
  const decide = vi.fn(plan({kind:'document',fileId:'123'}));
  const result=await wpsContext('读取 WPS 智能文档 123',read,decide,signal);
  expect(decide.mock.calls.flat()).not.toContainEqual(expect.objectContaining({
    messages: expect.arrayContaining([expect.objectContaining({content:expect.stringContaining(replyStyle)})]),
  }));
  expect(result[0]).toMatchObject({role:'system',content:expect.stringContaining(replyStyle)});
  expect(read).toHaveBeenCalledOnce();
  expect(result.at(-1)?.content).toContain('资料');
  expect(result.at(-1)?.content).not.toContain('abcdefghijklmnop');
});

it.runIf(process.env.WPS_CLI_TEST_BINARY)('exercises the installed CLI against a signed test transport without exposing credentials',async()=>{
  const client=new OfficialWpsClient({cliPath:process.env.WPS_CLI_TEST_BINARY,appId:'test',appSecret:'unit',companyId:'unit',
    fetch:async(url,init)=>{
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-user');
      const path=new URL(String(url)).pathname;
      const data=path==='/v7/users/current'?{user_name:'Test',email:'private'}:path==='/v7/meetings'?{items:[{id:'m',subject:'Example'}]}:
        path==='/v7/airpage/123/export_to_json'?{content:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'资料'}]}]}}:
        path==='/v7/meetings/m/minutes'?{items:[{id:'part'}]}:
        path==='/v7/meetings/m/minutes/part/transcript'?{paragraphs:[{sentenses:[{text:'会议'}]}]}:{};
      return Response.json({code:0,data});
    }});
  expect(await client.personalCli('test-user',{kind:'me'})).toEqual({status:'ready',text:'Test',truncated:false});
  expect(await client.personalCli('test-user',{kind:'meetings',days:7})).toMatchObject({text:expect.stringContaining('Example')});
  expect(await client.personalCli('test-user',{kind:'document',fileId:'123'})).toMatchObject({text:'资料'});
  expect(await client.personalCli('test-user',{kind:'transcript',meetingId:'m'})).toMatchObject({text:'会议'});
});

it('routes recent meeting questions without a provider name to the signed-in owner, never to another tool', async () => {
  const db = openChatDatabase(':memory:');
  const read = vi.fn().mockResolvedValue({status:'ready', text:JSON.stringify([{id:'m',title:'例会',end:Math.floor(Date.now()/1000)-60}]), truncated:false});
  const history = vi.fn();
  const decide = vi.fn(plan({kind:'me'}));
  const chat = new ChatService(db, {run:async ({text,wps,history:notes,meetings,emit,signal}) => {
    if (notes) { emit('saved'); return; }
    if (!wps) { emit('plain'); return; }
    emit(JSON.stringify(await wpsContext(text,wps,decide,signal,meetings)));
  }}, () => false);
  async function ask(text:string, employeeId:string|null=null, web=true) {
    const {id} = chat.create('owner','studio',employeeId);
    chat.send('owner',id,{text,requestId:randomUUID()},()=>true,undefined,undefined,undefined,
      {wps:read, ...(web ? {history} : {})});
    await new Promise<void>(done => setImmediate(done));
    const turn=chat.get('owner',id).turns[0]!;
    expect(turn.state).toBe('completed');
    return turn.reply;
  }
  try {
    for (const [question,days] of [['我最近有哪些会议',7],['最近我开了哪些会？',7],['帮我看看我最近的会议',7],
      ['我最近参加了什么会议',7],['列出我近 30 天的会议',30],['最近一周我有哪些会议？',7]] as const) {
      read.mockClear();
      const answer=await ask(question);
      expect(read,question).toHaveBeenCalledExactlyOnceWith({kind:'meetings',days});
      expect(answer).toContain('例会');
    }
    expect(decide).not.toHaveBeenCalled();
    read.mockClear();
    read.mockResolvedValueOnce({status:'empty'});
    expect(await ask('查我上周的WPS会议纪要，有哪些决定？')).toContain('WPS');
    expect(read).toHaveBeenCalledExactlyOnceWith({kind:'meetings',days:7,through:expect.any(String)});
    expect(await ask('查我上周保存的WPS会议纪要，有哪些决定？')).toBe('saved');
    expect(await ask('我上周的 WPS 会议纪要有哪些决定', 'employee')).toBe('plain');
    read.mockClear();
    expect(await ask('我最近有哪些会议纪要')).toBe('saved');
    expect(await ask('我最近有哪些会议','employee')).toBe('plain');
    expect(await ask('我最近有哪些会议',null,false)).toBe('plain');
    for(const text of ['明天有哪些会议','同事最近有哪些会议','安排我最近的会议','如何组织会议','我最近有哪些会议室',
      '我最近有哪些飞书会议','我最近有哪些会议？把内容发给同事','我最近有哪些会议的转写','近90天有哪些会议'])
      expect(await ask(text), text).toBe('plain');
    expect(read).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
  } finally { await chat.close(); db.raw.close(); }
});

it('shows private live progress on reconnect and never saves it as a reply', async () => {
  const db=openChatDatabase(':memory:');
  const chat = new ChatService(db,{run:async ({progress,emit})=>{
    progress?.({stage:'reading',found:4,target:3,checked:1,read:1});
    await gate;
    emit('已确认一项决定');
  }},()=>false);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const {id}=chat.create('owner');
  try {
    const events:string[]=[];
    const stop=chat.watch('owner',id,e=>{ if(e.type==='turn')events.push(e.data.meetingProgress?.stage ?? e.data.state); });
    chat.send('owner',id,{text:'查我上周的WPS会议纪要，有哪些决定？',requestId:randomUUID()},()=>true,
      undefined,undefined,undefined,{wps:vi.fn(),history:vi.fn()});
    await new Promise<void>(resolve=>setImmediate(resolve));
    expect(events).toContain('list');
    expect(chat.get('owner',id).turns[0]).toMatchObject({reply:'',meetingProgress:{stage:'reading',read:1}});
    expect(()=>chat.watch('other',id,vi.fn())).toThrow();
    release();
    await new Promise<void>(resolve=>setImmediate(resolve));
    expect(chat.get('owner',id).turns[0]).toMatchObject({reply:'已确认一项决定',state:'completed'});
    expect(chat.get('owner',id).turns[0]).not.toHaveProperty('meetingProgress');
    stop();
  } finally { release(); await chat.close();db.raw.close(); }
});
