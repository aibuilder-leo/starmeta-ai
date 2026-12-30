import { expect, it, vi } from 'vitest';
import { replyStyle } from '../src/plain-language';
import { meetingContext, meetingRequest } from '../src/chat/meeting-query';
import { OfficialWpsClient } from '../src/wps-official';

const question = '查我上周的WPS会议纪要，有哪些决定？';
const time = Date.parse('2026-01-04T16:00:00Z'); // Monday 00:00 in Beijing
const lastWeek = {kind:'meetings',days:7,through:'2026-01-04'};
const inquiry = meetingRequest(question,time)!;
const start = Date.parse('2025-12-29T00:00:00+08:00') / 1000;
const end = start + 7*86400 - 1;
const row = (id:string, at:number) => ({id,title:'评审'+id,start:at,end:at+1});
const ready = (text:string) => ({status:'ready',text,truncated:false});
const signal = new AbortController().signal;

it('requires a bounded first-person request for content, including across a Beijing week boundary', () => {
  expect(inquiry).toEqual({list:lastWeek, extract:true});
  expect(meetingRequest(question,time-1)?.list.through).toBe('2025-12-28');
  expect(meetingRequest('帮我总结上周的会议纪要',time)).toEqual(inquiry);
  expect(meetingRequest('归纳2025-12-29 至 2026-01-04 的 WPS 会议',time)).toEqual(inquiry);
  expect(meetingRequest('我上周有哪些会议',time)).toEqual({list:lastWeek,extract:false});
  expect(meetingRequest('帮我汇总上周有哪些会议',time)?.extract).toBe(false);
  expect(meetingRequest('我上周有哪些WPS会议纪要',time)?.extract).toBe(false);
  for (const text of ['查同事上周的会议纪要，有哪些决定','我最近的会议有哪些决定','上周的飞书会议有哪些决定',
    '不要总结我上周的WPS会议纪要','总结上周的会议并发到群里','解释“'+question+'”','查我上周保存的WPS会议纪要',
    '总结2025-02-29的会议','总结2025-01-01至2026-01-01的会议','查我所在群上周有哪些决定'])
    expect(meetingRequest(text,time),text).toBeUndefined();
});

it('only reads five unique in-range meetings from this user’s list and labels partial results', async () => {
  const page = [row('earlier',start-1),row('later',end+1),row('6',end),...Array.from({length:6},(_,i)=>row(String(i),start+i))];
  const read = vi.fn().mockResolvedValueOnce({...ready(JSON.stringify([...page,row('6',end)])), truncated:true})
    .mockResolvedValueOnce(ready('决定复核。Bearer abcdefghijklmnop'))
    .mockResolvedValueOnce({status:'forbidden'}).mockResolvedValueOnce({status:'pending'})
    .mockRejectedValueOnce(new Error('do not expose this')).mockResolvedValue({status:'empty'});
  const progress = vi.fn();
  const result = await meetingContext(question,inquiry,read,signal,progress);
  expect(progress.mock.calls.map(([value])=>value)).toEqual([
    ...[0,1,2,3,4].map(checked=>({stage:'reading',found:7,target:5,checked,read:checked ? 1 : 0})),
    {stage:'writing',found:7,target:5,checked:5,read:1},
  ]);
  expect(result[0]).toMatchObject({role:'system',content:expect.stringContaining(replyStyle)});
  expect(read.mock.calls.map(([op])=>op)).toEqual([lastWeek,...['6','5','4','3','2'].map(meetingId=>({kind:'transcript',meetingId}))]);
  const data = result.at(-1)!.content;
  for (const value of ['2025-12-29 00:00','2026-01-04 23:59','决定复核','权限','尚未生成','暂时无法读取','没有可用转写','最多读取 5 场','"truncated":true'])
    expect(data).toContain(value);
  expect(data).not.toMatch(/abcdefghijklmnop|earlier|later|do not expose/);
  read.mockClear().mockResolvedValueOnce(ready(JSON.stringify(page)));
  await meetingContext('我上周有哪些会议',{...inquiry,extract:false},read,signal);
  expect(read).toHaveBeenCalledExactlyOnceWith(lastWeek);
});

it('stops on a revoked binding and discards the previous transcript before the model sees it', async () => {
  const read = vi.fn().mockResolvedValueOnce(ready(JSON.stringify([row('x',start),row('y',end),row('z',end-2)])))
    .mockResolvedValueOnce(ready('private draft')).mockResolvedValueOnce(undefined);
  const data = (await meetingContext(question,inquiry,read,signal)).at(-1)!.content;
  expect(read).toHaveBeenCalledTimes(3);
  expect(data).not.toContain('private draft');
  for(const [status, hint] of [['primary_only','线上工作台'],['forbidden','我的连接器'],['empty','没有返回会议'],['unavailable','暂时无法读取']]) {
    read.mockClear().mockResolvedValueOnce({status});
    expect((await meetingContext(question,inquiry,read,signal)).at(-1)!.content).toContain(hint);
    expect(read).toHaveBeenCalledExactlyOnceWith(lastWeek);
  }
});

it.runIf(process.env.WPS_CLI_TEST_BINARY)('fills a full page of brief meetings using the same delegated identity without dropping busy rows', async () => {
  const items = Array.from({length:20},(_,i)=>({id:String(i),subject:'例会'}));
  const auth:string[] = [];
  const client = new OfficialWpsClient({cliPath:process.env.WPS_CLI_TEST_BINARY,appId:'test',appSecret:'unit',companyId:'test',
    now:()=>new Date(time),fetch:async(url,init)=>{
      auth.push(new Headers(init?.headers).get('authorization') ?? '');
      const path=new URL(String(url)).pathname;
      return Response.json({code:0,data:path==='/v7/meetings'?{items}:{id:path.split('/').at(-1),start_time:start}});
    }});
  const result=await client.personalCli('private',inquiry.list);
  expect(auth).toEqual(Array(21).fill('Bearer private'));
  expect(result).toEqual(ready(JSON.stringify(items.map(m=>({id:m.id,title:m.subject,start,end:null})))));
});

it.runIf(process.env.WPS_CLI_TEST_BINARY)('passes the exact calendar interval to the installed delegated CLI and filters unexpected dates', async () => {
  const requests:URL[] = [];
  const client = new OfficialWpsClient({cliPath:process.env.WPS_CLI_TEST_BINARY,appId:'test',appSecret:'unit',companyId:'test',
    now:()=>new Date(time), fetch:async(url,init)=>{
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer private');
      requests.push(new URL(String(url)));
      if (requests.at(-1)?.pathname === '/v7/meetings/a')
        return Response.json({code:0,data:{id:'a',start_time:String(start),end_time:end}});
      return Response.json({code:0,data:{items:[{id:'a',subject:'上周'},
        {id:'b',subject:'本周',start_time:end+1}],has_more:true}});
    }});
  const result=await client.personalCli('private',inquiry.list);
  expect(requests.map(url=>url.pathname)).toEqual(['/v7/meetings','/v7/meetings/a']);
  expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({start_time:String(start),end_time:String(end),page_size:'20'});
  expect(result).toEqual({...ready(JSON.stringify([{id:'a',title:'上周',start,end}])),truncated:true});
});

it('uses only the delegated user for each transcript part, without a process per part', async () => {
  const auth:string[]=[];
  const client = new OfficialWpsClient({appId:'test',appSecret:'unit',companyId:'test',
    fetch:async(url,init)=>{
      auth.push(new Headers(init?.headers).get('authorization') ?? '');
      const path=new URL(String(url)).pathname;
      if(path==='/v7/meetings/m/minutes') return Response.json({data:{items:[{id:'a'},{id:'b'}]}});
      return Response.json({data:{paragraphs:[{sentenses:[{text:path.endsWith('/a/transcript')?'一':'二'}]}]}});
    }});
  expect(await client.personalCli('owner',{kind:'transcript',meetingId:'m'})).toEqual(ready('一\n二'));
  expect(auth).toEqual(Array(3).fill('Bearer owner'));
});

it('does not read another transcript after cancellation during a read', async () => {
  const ac=new AbortController();
  const read=vi.fn().mockResolvedValueOnce(ready(JSON.stringify([row('a',start),row('b',end)])))
    .mockImplementationOnce(async()=>{ac.abort();return ready('私有内容');});
  await expect(meetingContext(question,inquiry,read,ac.signal)).rejects.toMatchObject({name:'AbortError'});
  expect(read).toHaveBeenCalledTimes(2);
});
