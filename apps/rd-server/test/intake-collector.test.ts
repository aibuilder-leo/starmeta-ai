import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { captureList } from '../src/intake/issue-list';
import { capture } from '../src/intake/capture';
import { readGalaxy, readProfiles } from '../src/intake/galaxy';
import { removeTestDir } from './helpers';

it('generates a scoped companion and accepts exactly one authenticated native message without a browser credential',()=>{
  const dir=mkdtempSync(join(tmpdir(),'rd-native-'));
  try {
    const origin='https://galaxy.example.test';
    const file=join(dir,'profile.json'),snapshotFile=join(dir,'issues.json'),out=join(dir,'companion');
    const ext='abcdefghijklmnopabcdefghijklmnop';
    writeFileSync(file,JSON.stringify([{projectId:'north',owner:{kind:'local'},
      galaxy:{origin,project:'7',requirement:'8',assignee:'reader',snapshotFile}}]),{mode:0o600});
    const run=(mode:string)=>execFileSync(process.execPath,['--import',import.meta.resolve('tsx'),
      fileURLToPath(new URL('../scripts/galaxy-collector.ts',import.meta.url)),mode,file,'north',out,ext]);
    run('build');
    run('manifest');
    const manifest=JSON.parse(readFileSync(join(out,'extension','manifest.json'),'utf8'));
    expect(manifest.permissions).toEqual(['nativeMessaging']);
    expect(manifest.content_scripts[0].matches.every((p:string)=>p.startsWith(origin+'/projectInfo/issue/7'))).toBe(true);
    const host=JSON.parse(readFileSync(join(out,readdirSync(out).find(n=>n.endsWith('.json'))!),'utf8'));
    const caller='chrome-extension://'+ext+'/';
    expect(host.allowed_origins).toEqual([caller]);
    const body = ['#12','复制链接','目录问题','状态: 新建解决结果: 未修复','创建于 2020-02-01 12:00:00','关联需求:',
      '8-应用','描述：','目录重复。Bearer sample_value_to_redact','附件：','问题动态','2020-02-02 12:00:00','发布','发现方式 : 手工',
      '优先级 : ','P1','经办人 : ','负责人 · reader','解决人 : ','无'].join('\n');
    function send(id:string,url:string) {
      const payload=Buffer.from(JSON.stringify({url,text:body,offset:-480}));
      const length=Buffer.alloc(4);
      if (endianness()==='LE') length.writeUInt32LE(payload.length); else length.writeUInt32BE(payload.length);
      const result=execFileSync(host.path,[id],{input:Buffer.concat([length,payload]),cwd:'/',timeout:10000});
      return JSON.parse(result.subarray(4).toString('utf8')).ok;
    }
    const url=origin+'/projectInfo/issue/7/12';
    expect(send('chrome-extension://'+'a'.repeat(32)+'/',url)).toBe(false);
    expect(send(caller,origin+'/projectInfo/issue/77/12')).toBe(false);
    expect(existsSync(snapshotFile)).toBe(false);
    expect(send(caller,url)).toBe(true);
    expect(statSync(snapshotFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(snapshotFile,'utf8')).not.toContain('sample_value_to_redact');
    expect(readGalaxy(readProfiles(file)[0]!.galaxy).issues).toMatchObject([{issue:'12',assigned:true,title:'目录问题',
      updatedAt:'2020-02-02T04:00:00.000Z'}]);
  } finally { removeTestDir(dir); }
});
it('replaces only complete lists, matches v2 processor IDs and expires missing assignments',()=>{
  const dir=mkdtempSync(join(tmpdir(),'intake-list-'));
  try {
    const file=join(dir,'snapshot.json'), origin='https://galaxy.example.test';
    const scope={origin,project:'7',requirement:'8',assignee:'reader',watch:{processorId:123},maxAgeMinutes:5,snapshotFile:file};
    const stamp=Date.parse('2026-01-10T08:00:00Z');
    const row={id:7,projectId:7,requirementId:8,processorId:123,title:'目录问题',description:'详情 Bearer private_value_123456',
      created:'2026-01-09 10:20:15',updated:'2026-01-10 13:00:00',priority:'P1',status:'新建',resolution:'未修复'};
    const list={url:origin+'/projectInfo/issue/7',offset:-480,processorId:123,count:3,scanned:3,
      rows:[row,{...row,id:9,processorId:321,description:'do-not-retain'}]};
    expect(captureList(scope,list,stamp)).toEqual(['7','9']);
    const original=readFileSync(file,'utf8');
    expect(original).not.toMatch(/private_value|do-not-retain/);
    expect(readGalaxy(scope,stamp).issues).toMatchObject([
      {issue:'7',assigned:true,updatedAt:'2026-01-10T05:00:00.000Z'}, {issue:'9',assigned:false,description:''}]);
    for (const bad of [{url:origin+'/projectInfo/issue/77'}, {processorId:321}, {scanned:2}, {rows:[row,row]},
      {rows:[{...row,requirementId:9}]},{rows:[{...row,projectId:77}]},{rows:[{...row,updated:'2026-01-11 00:00:00'}]}]) {
      expect(()=>captureList(scope,{...list,...bad},stamp)).toThrow();
      expect(readFileSync(file,'utf8')).toBe(original);
    }
    expect(()=>readGalaxy({...scope,watch:{processorId:321}},stamp)).toThrow();
    expect(()=>readGalaxy(scope,stamp+300001)).toThrow();
    expect(()=>capture(scope,[],stamp)).toThrow();
    expect(captureList(scope,{...list,rows:[],count:0,scanned:0},stamp+500)).toEqual([]);
    expect(readGalaxy(scope,stamp+510).issues).toEqual([]);
  } finally { removeTestDir(dir); }
});
