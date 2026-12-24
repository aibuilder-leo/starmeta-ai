/**
 * Project-scoped Chrome companion, built locally. Does not install or register anything.
 * Browser messages are data only. The private launcher fixes the profile, project and destination.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { endianness } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capture } from '../src/intake/capture';
import { captureList } from '../src/intake/issue-list';
import { bindingId, readProfiles, type IntakeProfile } from '../src/intake/galaxy';

const [mode, file, projectId, directory, extensionId, caller] = process.argv.slice(2);
function write(path: string, value: object|string, mode = 0o600) {
  writeFileSync(path,typeof value === 'string' ? value : JSON.stringify(value,null,2)+'\n',{ flag:'wx', mode });
}

function chromeFiles(dir: string, galaxy: IntakeProfile['galaxy'], host: string) {
  const {origin,project,watch,requirement} = galaxy;
  const extension = join(dir,'extension');
  mkdirSync(extension,{mode:0o700});
  const root = origin+'/projectInfo/issue/'+project;
  if (watch) {
    write(join(extension,'manifest.json'),{
      manifest_version:3,version:'1.1.0',name:'StarMate · Galaxy #'+project,
      description:'定期在后台读取本项目的问题列表，限已配置需求。登录过期时停止。',permissions:['nativeMessaging','alarms'],
      background:{service_worker:'worker.js'},action:{default_title:'立即核对项目列表'},
      content_scripts:[{matches:[root],js:['relay.js'],run_at:'document_start'},
        {matches:[root],js:['project.js'],world:'MAIN',run_at:'document_start'}],
    });
    for (const script of ['project','relay','worker']) {
      const code = readFileSync(new URL('./galaxy-watch/'+script+'.mjs',import.meta.url),'utf8');
      const scope = {root,project,requirement,processorId:watch.processorId,...(script==='worker' ? {host} : {})};
      write(join(extension,script+'.js'),'((scope)=>{\n'+code+'\n})('+JSON.stringify(scope)+');\n');
    }
    return;
  }
  write(join(extension,'manifest.json'),{
    manifest_version:3,version:'1.0.0',name:'StarMate · Galaxy #'+project,
    description:'读取已打开的指定项目问题详情，将字段交给本机星伴。',permissions:['nativeMessaging'],
    background:{service_worker:'worker.js'},
    content_scripts:[{ matches:[root,root+'/*',root+'?*'],js:['visible.js'],run_at:'document_idle' }],
  });
  // Observe only visible issue details. No cookies, navigation, polling, network calls or form interaction.
  write(join(extension,'visible.js'),[
    'const root = '+JSON.stringify(root)+';',
    'let last = "", timer;',
    'function inspect() {',
    '  const url = location.origin + location.pathname;',
    '  if (document.hidden || !(url === root || url.startsWith(root + "/"))) return;',
    '  const rendered = document.body.innerText;',
    '  const start = rendered.search(/#\\d+\\n复制链接\\n/);',
    '  if (start < 0) { last = ""; return; }',
    '  const text = rendered.slice(start);',
    '  if (text.length > 120000 || !text.includes("问题动态") || !text.includes("解决人")) return;',
    '  const key = url + text.replace(/(\\d{2}:\\d{2}:\\d{2})[^\\n]*更新。/,"$1");',
    '  if (last === key) return;',
    '  last = key;',
    '  chrome.runtime.sendMessage({text,offset:new Date().getTimezoneOffset()}).then(ok=>{',
    '    if (!ok && last === key) last = "";',
    '  }).catch(()=>{ last = ""; });',
    '}',
    'function schedule() { clearTimeout(timer); timer = setTimeout(inspect,700); }',
    'new MutationObserver(schedule).observe(document.body,{childList:true,subtree:true,characterData:true});',
    'document.addEventListener("visibilitychange",schedule); schedule();',
  ].join('\n'));
  write(join(extension,'worker.js'),[
    'const prefix = '+JSON.stringify(root)+';',
    'let queue = Promise.resolve();',
    'chrome.runtime.onMessage.addListener((data,sender,reply)=>{',
    '  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.url) return;',
    '  const page = new URL(sender.url), url = page.origin + page.pathname;',
    '  if (url !== prefix && !url.startsWith(prefix + "/")) return;',
    '  queue = queue.then(()=>chrome.runtime.sendNativeMessage('+JSON.stringify(host)+',',
    '    {url,text:data.text,offset:data.offset})).then(v=>reply(v?.ok === true),()=>reply(false));',
    '  return true;',
    '});',
  ].join('\n'));
}

const little = endianness() === 'LE';
async function receive() {
  let data = Buffer.alloc(0);
  for await (const bytes of process.stdin) {
    data = Buffer.concat([data,bytes]);
    if (data.length < 4) continue;
    const size = little ? data.readUInt32LE() : data.readUInt32BE();
    if (!size || size>600000 || data.length>size+4) break;
    if (data.length===size+4) return JSON.parse(data.subarray(4).toString('utf8')) as unknown;
  }
  throw new Error('invalid_native_message');
}
function reply(ok: boolean) {
  const result = Buffer.from(JSON.stringify({ok}));
  const length = Buffer.alloc(4);
  if (little) length.writeUInt32LE(result.length); else length.writeUInt32BE(result.length);
  process.stdout.write(Buffer.concat([length,result]));
}
const quote = (s: string) => "'"+s.replaceAll("'","'\\''")+"'";

async function main() {
  if (!file || !projectId || !directory || !isAbsolute(file) || !isAbsolute(directory)) throw new Error('usage');
  const profile = readProfiles(file).find(p=>p.projectId===projectId);
  if (!profile || profile.galaxy.watch?.api) throw new Error('browser_source_required');
  const host = 'com.starmate.galaxy.p'+bindingId(profile).slice(-16);
  if (mode==='build') {
    mkdirSync(directory,{mode:0o700});
    chromeFiles(directory,profile.galaxy,host);
    return;
  }
  if (!extensionId || !/^[a-p]{32}$/.test(extensionId)) throw new Error('invalid_extension');
  const allowed = 'chrome-extension://'+extensionId+'/';
  if (mode==='manifest') {
    const path = join(directory,'galaxy-host');
    const argv = [process.execPath,'--import',import.meta.resolve('tsx'),fileURLToPath(import.meta.url),
      'receive',file,projectId,directory,extensionId];
    write(path,'#!/bin/sh\nexec '+argv.map(quote).join(' ')+' "$@"\n',0o700);
    write(join(directory,host+'.json'),{name:host,description:'StarMate Galaxy collector',path,type:'stdio',allowed_origins:[allowed]});
    return;
  }
  if (mode!=='receive' || caller!==allowed) throw new Error('invalid_caller');
  const message = await receive();
  if (profile.galaxy.watch) {
    captureList(profile.galaxy,message);
    reply(true);
  } else reply(capture(profile.galaxy,[message]).length===1);
}
main().catch(()=>{
  if (mode==='receive') return reply(false);
  console.error('请检查配置、扩展 ID 及输出路径。用法：pnpm galaxy:collector build|manifest <配置绝对路径> <星伴项目 ID> <输出绝对路径> [扩展 ID]');
  process.exitCode=1;
});
