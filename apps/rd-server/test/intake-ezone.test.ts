import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { EzoneBranches, EzoneConfig } from '../src/intake/ezone';
import { removeTestDir } from './helpers';

it('uses the scoped stdio client, checks business errors, then reauthorizes the exact commit after the challenge',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'rd-ezone-'));
  try {
    const credentials=join(dir,'connection.env');
    const executable=join(dir,'fixture.mjs');
    const trace=join(dir,'calls');
    const sha='a'.repeat(40);
    const origin='https://repo.example.test';
    const config=EzoneConfig.parse({executable,credentialFile:credentials,origin,repository:'team/app',
      company:'org',base:'main',allowCreateBranch:true});
    writeFileSync(credentials,['EZONE_BASE_URL='+origin,'EZONE_COMPANY_NAME=org',
      'EZONE_ACCESS_TOKEN=fixture','UNRELATED=value'].join('\n'),{mode:0o600});
    const plan={state:'preview' as const,repository:config.repository,base:config.base,sha,branch:'starmate-galaxy-5-abcdef123456'};
    // A local MCP peer. Persist only the non-secret identifiers needed by this test.
    writeFileSync(executable,`#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const send=(id,result)=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
for await(const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if(method==='initialize')send(id,{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}});
  if(method!=='tools/call')continue;
  const a=params.arguments, env=process.env;
  const lookup=a.operation_id==='code:v2ListBranchesUsingGET_1';
  if(params.name!=='ezone_call_api'||a.path_params.repoKey!=='team/app'||env.UNRELATED||
    env.EZONE_ACCESS_TOKEN!=='fixture'||env.EZONE_CONFIRM_WRITES!=='all'||env.EZONE_ALLOW_RUNTIME_TOKEN!=='false')process.exit(1);
  if(!lookup && (env.EZONE_READ_ONLY!=='false'||a.operation_id!=='code:v2AddBranchUsingPOST_1'||
    a.body.refName!==a.body.commitId || a.body.refType!=='COMMIT' || !a.idempotency_key))process.exit(1);
  const query=a.query?.query;
  appendFileSync(${JSON.stringify(trace)},[env.EZONE_READ_ONLY,query??a.body.name,lookup?'head':
    a.confirm_token==='test-challenge'?'submit':'challenge'].join(' ')+'\\n');
  const value=lookup ? {status:200,ok:true,code:query==='error'?1:0,
    data:[{name:'main',commit:{id:'a'.repeat(40)}}]}:
    a.confirm_token ? {status:200,ok:true,code:0} : {needs_confirmation:true,confirm_token:'test-challenge'};
  send(id,{content:[{type:'text',text:JSON.stringify(value)}]});
}`,{mode:0o700});
    const gateway=new EzoneBranches(config);
    const authorize=vi.fn();
    await expect(gateway.create({...plan,branch:'main'},authorize)).rejects.toThrow();
    expect(existsSync(trace)).toBe(false);
    expect(await gateway.head('main')).toBe(sha);
    await expect(gateway.head('error')).rejects.toThrow('EzOne');
    await expect(gateway.create({...plan,sha:'b'.repeat(40)},authorize)).rejects.toThrow('基线');
    expect(authorize).not.toHaveBeenCalled();
    await gateway.create(plan,authorize);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(readFileSync(trace,'utf8').trim().split('\n')).toEqual([
      'true main head','true error head','false main head','false main head',
      'false '+plan.branch+' head','false '+plan.branch+' challenge','false '+plan.branch+' submit',
    ]);
    chmodSync(credentials,0o644);
    await expect(gateway.head('main')).rejects.toThrow('EzOne');
  } finally { removeTestDir(dir); }
});
