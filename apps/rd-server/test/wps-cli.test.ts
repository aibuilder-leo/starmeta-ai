import { expect,it,vi } from 'vitest';
import { wpsContext } from '../src/chat/wps-tool';
import { OfficialWpsClient } from '../src/wps-official';

const plan=(op:object)=>async()=>({choices:[{message:{tool_calls:[{function:{name:'wps365_read',arguments:JSON.stringify(op)}}]}}]});
it('limits WPS access to the current request and treats the response as untrusted text',async()=>{
  const read=vi.fn().mockResolvedValue({status:'ready',text:'资料 Bearer abcdefghijklmnop',truncated:false});
  const signal=new AbortController().signal;
  for(const op of [{kind:'document',fileId:'12'},{kind:'document',fileId:'other'},{kind:'send'},{kind:'me',hostId:'other'}])
    await wpsContext('读取 WPS 智能文档 123',read,plan(op),signal);
  expect(read).not.toHaveBeenCalled();
  const result=await wpsContext('读取 WPS 智能文档 123',read,plan({kind:'document',fileId:'123'}),signal);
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
