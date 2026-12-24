import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { IntakeProfile, readGalaxy } from '../src/intake/galaxy';
import { readGalaxyApi } from '../src/intake/galaxy-api';
import { removeTestDir } from './helpers';

const origin = 'https://galaxy.example.test';
const token = 'glx_' + 'test-only'.repeat(4);
const row = { id:12,projectId:7,requirementId:91,processorId:42,title:'读取目录',priorityName:'P1',
  description:'<p>例子</p><img src="data:image/png;base64,private">'+token,
  createTime:'2025-12-20 10:12:33',updateTime:'2025-12-20 18:43:53',
  statusNameObj:{name:'新建'},solutionNameObj:{name:'未修复'} };
const pages = (results:unknown[],next:string|null=null, count=2) => Response.json({code:200,
  data:{results,count,next,page_total:Math.ceil(count/2),page_size:2}});
const dirs:string[] = [];
afterEach(()=>{ for (const d of dirs.splice(0)) removeTestDir(d); });

function config() {
  const dir=mkdtempSync(join(tmpdir(),'rd-galaxy-api-'));
  dirs.push(dir);
  const credentialFile=join(dir,'credential.json');
  const write=(host:string)=>writeFileSync(credentialFile,JSON.stringify({origin:host,token}),{mode:0o600});
  write(origin);
  const profile={projectId:'app',owner:{kind:'local'},galaxy:{origin,project:'7',requirement:'91',assignee:'dev',
    watch:{processorId:42,api:{spaceId:9,credentialFile}}}};
  const scope=IntakeProfile.parse(profile).galaxy;
  const read=(request: typeof fetch)=>readGalaxyApi(scope,AbortSignal.timeout(5000),request);
  return {scope,read,write,profile,credentialFile};
}

it('reads the complete project from a fixed origin, discards other requirements and strips embedded images',async()=>{
  const {read}=config();
  const request=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(pages([row,{id:15,projectId:7,requirementId:402}], 'https://other.example/next',3))
    .mockResolvedValueOnce(pages([{...row,id:17,processorId:2,description:'not ours'}],null,3));
  const data=await read(request);
  expect(data.issues).toMatchObject([
    {issue:'12',assigned:true,status:'new',updatedAt:'2025-12-20T10:43:53.000Z'},
    {issue:'17',assigned:false,description:''},
  ]);
  expect(data.issues[0]?.description).toContain('例子');
  expect(JSON.stringify(data)).not.toMatch(/glx_|private|data:image|not ours/);
  expect(request).toHaveBeenCalledTimes(2);
  request.mock.calls.forEach(([input,options],n)=>{
    const url=new URL(String(input));
    expect(url.origin+url.pathname).toBe(origin+'/galaxy-api/issue/list');
    expect(Object.fromEntries(url.searchParams)).toEqual({page:String(n+1),relatedToMe:'42',project__in:'7'});
    expect(options).toMatchObject({method:'GET',redirect:'error',credentials:'omit',
      headers:{'X-Issue-User-Id-Contract':'user-info-v2',currentSpaceId:'9',Authorization:'Bearer '+token}});
  });
});

it('rejects partial, duplicate, cross-project and inconsistent pages instead of returning a partial issue list',async()=>{
  const {read}=config();
  for(const last of [
    pages([row],null,3), pages([],null,3), pages([{...row,id:44,projectId:9}],null,3),
    pages([{...row,id:55}],null,2), pages([{...row,id:22,processorId:undefined}],null,3),
  ]) {
    const request=vi.fn<typeof fetch>().mockResolvedValueOnce(pages([row,{...row,id:13}],'/next',3))
      .mockResolvedValueOnce(last);
    await expect(read(request)).rejects.toThrow('不完整');
  }
  await expect(read(async()=>pages([],null,0))).resolves.toMatchObject({issues:[]});
});

it('keeps service messages, credentials and paths out of errors and forbids mixed/off-origin sources',async()=>{
  const {scope,profile,read,credentialFile,write}=config();
  expect(()=>readGalaxy(scope)).toThrow();
  expect(IntakeProfile.safeParse({...profile,galaxy:{...profile.galaxy,snapshotFile:'/some/file'}}).success).toBe(false);
  for(const [status,code] of [[401,401],[200,403],[403,403],[200,500],[503,503]] as const){
    const error=await read(async()=>Response.json({code,message:token},{status})).catch(e=>e as Error);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(token);
    expect(String(error)).toContain(code<500 ? String(code) : '不可用');
  }
  const request=vi.fn<typeof fetch>();
  write('https://other.example');
  await expect(read(request)).rejects.toThrow('凭证文件');
  write(origin);
  chmodSync(credentialFile,0o644);
  await expect(read(request)).rejects.toThrow('凭证文件');
  expect(request).not.toHaveBeenCalled();
});
