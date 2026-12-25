import { readFile, stat } from 'node:fs/promises';
import { requestHash, type DiscoverySignal } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import { cleanText, excerpt } from '../exploration/feeds';

export const Topic = z.enum(['automation','desktop','evaluation','collaboration','memory','tooling']);
export type Topic = z.infer<typeof Topic>;
type Feed = { title:string; url:string } & (
  | { kind:'community'; repo:string; term:string }
  | { kind:'release'; repo:string }
  | { kind:'market' }
  | { kind:'technology'|'research'|'competitor'; anchor:string; link?:string }
);
const release = (title:string, repo:string): Feed => ({ title, kind:'release', repo,
  url:'https://api.github.com/repos/'+repo+'/releases/latest' });
const issues = (repo:string, term:string): Feed => ({
  title:repo+' · '+term, kind:'community', repo, term,
  url:'https://api.github.com/search/issues?'+new URLSearchParams({
    q:'repo:'+repo+' is:issue is:open in:title "'+term+'"',sort:'updated',per_page:'3',
  }),
});
const usage = (pkg:string): Feed => ({ title:pkg+' 近一个月公开下载量', kind:'market',
  url:'https://api.npmjs.org/downloads/point/last-month/'+pkg });
const paper = (title:string, id:string): Feed => ({
  kind:'research', title, url:'https://arxiv.org/abs/'+id, anchor:'Abstract:',
});
const feeds: Record<Topic, Feed[]> = {
  automation: [
    {kind:'competitor',title:'Cursor Automations',url:'https://cursor.com/changelog/03-05-26',anchor:'Cursor now supports automations'},
    {kind:'competitor',title:'Claude Code 定时任务',url:'https://code.claude.com/docs/en/scheduled-tasks',anchor:'Session-scoped scheduled tasks'},
    {kind:'research',title:'DSH SuperAgent 原型',url:'https://raw.githubusercontent.com/deepseek-ai/dsh-superagent-prototype/main/README.md',
      link:'https://github.com/deepseek-ai/dsh-superagent-prototype',anchor:'dsh-superagent is a proactive'},
    issues('openai/codex','automations'),
  ],
  desktop: [
    release('Electron','electron/electron'), issues('microsoft/vscode','startup'),
    {kind:'technology',title:'Electron 应用升级',url:'https://www.electronjs.org/docs/latest/tutorial/updates',anchor:'There are several ways'},
    {kind:'technology',title:'Electron 进程沙盒',url:'https://www.electronjs.org/docs/latest/tutorial/sandbox',anchor:'One key security feature'},
  ],
  evaluation: [
    paper('SWE-bench','2310.06770'), paper('SWE-agent · 编程智能体交互设计','2405.15793'),
    release('Playwright','microsoft/playwright'), issues('microsoft/playwright','trace'),
  ],
  collaboration: [
    paper('AutoGen 多智能体协作','2308.08155'), paper('多智能体辩论与事实核查','2305.14325'),
    {kind:'competitor',title:'Claude Code 团队协作',url:'https://code.claude.com/docs/en/agent-teams',anchor:'Agent teams let you'},
    issues('anthropics/claude-code','agent teams'),
  ],
  memory: [
    paper('长期记忆评测 LongMemEval','2410.10813'), paper('长上下文信息利用 Lost in the Middle','2307.03172'),
    issues('openai/codex','resume'),release('Mem0','mem0ai/mem0'),
  ],
  tooling: [
    {kind:'technology',title:'MCP 生命周期',url:'https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle',anchor:'The Model Context Protocol'},
    {kind:'technology',title:'MCP 工具调用',url:'https://modelcontextprotocol.io/specification/2025-11-25/server/tools',anchor:'The Model Context Protocol'},
    release('MCP TypeScript SDK','modelcontextprotocol/typescript-sdk'),issues('openai/codex','MCP'),
  ],
};
const baseline = [release('OpenAI Codex','openai/codex'),release('Claude Code','anthropics/claude-code'),
  usage('@openai/codex'),usage('@anthropic-ai/claude-code')];
const select = (topics:Topic[]) => [...baseline,...Array.from(new Set(z.array(Topic).parse(topics))).flatMap(t=>feeds[t])];
const catalog = select(Topic.options);

function atom(value:string) {
  const text = cleanText(value,1600)
    .replace(/\[([^\]]{1,150})\]\([^)]*\)/g,'$1')
    .replace(/(?:https?|ssh|file):\/\/\S+|[\w.+-]*@[\w.-]+|\bglx_[\w-]{10,}/gi,'')
    .replace(/\*\*|\u200b/g,'').replace(/\s+/g,' ').trim();
  return text.includes('[REDACTED') ? '' : text.slice(0,480).trim();
}
const Item = z.strictObject({ detail:z.string().min(19).max(480), key:z.string().max(128).optional() });
type Item = z.infer<typeof Item>;
const Entry = z.strictObject({ source:z.string(), at:z.iso.datetime(), items:z.array(Item).max(3) });
type Entry = z.infer<typeof Entry>;

// Click targets are derived from the fixed repository and validated identifiers, never from a response URL.
function link(feed:Feed, {key,detail}:Item) {
  if (feed.kind==='community') {
    if (!key || !/^[1-9]\d{0,14}$/.test(key) || !detail.startsWith('#'+key+' · ') ||
      !detail.toLowerCase().includes(feed.term.toLowerCase())) throw Error('invalid_issue');
    return 'https://github.com/'+feed.repo+'/issues/'+key;
  }
  if (feed.kind==='release') {
    if (!key || !/^[\w][\w.+-]{0,127}$/.test(key) || !detail.startsWith(key+' · ')) throw Error('invalid_release');
    return 'https://github.com/'+feed.repo+'/releases/tag/'+encodeURIComponent(key);
  }
  if (key!==undefined || ('anchor' in feed && !detail.startsWith(feed.anchor))) throw Error('invalid_excerpt');
  return 'link' in feed && feed.link ? feed.link : feed.url;
}

function extract(feed:Feed, raw:string):Item[] {
  if (feed.kind==='release') {
    const r=z.object({tag_name:z.string(),body:z.string(),published_at:z.iso.datetime()}).parse(JSON.parse(raw));
    return [{key:r.tag_name,detail:atom(r.tag_name+' · '+r.published_at+' '+r.body)}];
  }
  if (feed.kind==='community') {
    const {items}=z.object({items:z.array(z.object({number:z.int().positive(),title:z.string(),created_at:z.iso.datetime()}))}).parse(JSON.parse(raw));
    return items.filter(x=>x.title.toLowerCase().includes(feed.term.toLowerCase())).slice(0,3)
      .map(x=>({key:String(x.number),detail:atom('#'+x.number+' · '+x.created_at.slice(0,10)+' '+x.title)}));
  }
  if (feed.kind==='market') {
    const r=z.object({downloads:z.int().nonnegative(),start:z.iso.date(),end:z.iso.date()}).parse(JSON.parse(raw));
    return [{detail:r.start+' 至 '+r.end+' 下载 '+r.downloads+' 次。含重复安装，不能推断用户数或市场份额。'}];
  }
  const body=raw.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ?? raw;
  return [{detail:atom(excerpt(body,feed.anchor).split('```')[0]!)}];
}

// A team chooses topics, never free-form requests. No project data, identities or model-generated URLs leave the service.
async function read(feed:Feed,signal:AbortSignal):Promise<Item[]> {
  const res=await fetch(feed.url,{signal:AbortSignal.any([signal,AbortSignal.timeout(12000)]),redirect:'error',
    credentials:'omit',referrerPolicy:'no-referrer',headers:{accept:'application/json, text/plain, text/html, text/markdown','user-agent':'StarMate-Discovery'}});
  if(!res.ok || !res.body || !/^(?:text\/(?:plain|html|markdown)|application\/json)\b/i.test(res.headers.get('content-type')??'')){
    await res.body?.cancel();
    throw Error('source_unavailable');
  }
  const reader=res.body.getReader(), chunks: Uint8Array[]=[];
  let size=0;
  try {
    while(true){
      const v=await reader.read();if(v.done)break;
      if((size+=v.value.length)>2_500_000)throw Error('source_large');
      chunks.push(v.value);
    }
  } finally {await reader.cancel();}
  const items=extract(feed,Buffer.concat(chunks).toString('utf8')).filter(v=>v.detail.length>=19);
  for(const item of items)link(feed,item);
  return items;
}

async function collect(queue:Feed[],signal:AbortSignal) {
  const entries:Entry[]=[];
  for(let i=0;i<queue.length;i+=5) {
    signal.throwIfAborted();
    const batch=queue.slice(i,i+5);
    const results=await Promise.allSettled(batch.map(f=>read(f,signal)));
    for(const [n,v] of results.entries()){
      entries.push({source:batch[n]!.url,at:new Date().toISOString(),items:v.status==='fulfilled'?v.value:[]});
    }
  }
  signal.throwIfAborted();
  return entries;
}

const Snapshot = z.strictObject({version:z.literal(1),entries:z.array(Entry).length(catalog.length),digest:z.string()});
const offline = () => process.env.STARMATE_DISCOVERY_SNAPSHOT_FILE!==undefined || process.env.STARMATE_EXPLORATION_SNAPSHOT_FILE!==undefined;

export async function captureDiscovery(signal:AbortSignal) {
  if (offline()) throw Error('离线环境禁止采集公网资料。');
  const entries=await collect(catalog,signal);
  if (!entries.some(e=>e.items.length)) throw Error('未取得任何公开资料，请检查采集机连接。');
  return Snapshot.parse({version:1,entries,digest:requestHash(entries)});
}

// An operator-mounted snapshot supplies excerpts only. The catalog owns their attribution and destination.
async function snapshot(path:string,signal:AbortSignal) {
  const info=await stat(path);
  if(!info.isFile() || info.size>1024*1024)throw Error('invalid_file');
  const {entries,digest}=Snapshot.parse(JSON.parse(await readFile(path,{encoding:'utf8',signal})));
  if(requestHash(entries)!==digest)throw Error('invalid_digest');
  for(const [i,e] of entries.entries()){
    const feed=catalog[i]!;
    if(e.source!==feed.url || Date.parse(e.at)>Date.now() ||
      (feed.kind!=='community' && e.items.length>1))throw Error('invalid_source');
    for(const item of e.items){
      if(atom(item.detail)!==item.detail)throw Error('invalid_content');
      link(feed,item);
    }
  }
  return entries;
}

export async function publicResearch(topics:Topic[],signal:AbortSignal) {
  signal.throwIfAborted();
  const queue=select(topics);
  const signals: Omit<DiscoverySignal,'id'>[]=[], gaps:string[]=[];
  const path=process.env.STARMATE_DISCOVERY_SNAPSHOT_FILE?.trim();
  let entries:Entry[];
  if(path){
    try {
      entries=await snapshot(path,signal);
    } catch {
      signal.throwIfAborted();
      return {signals,gaps:['全局探索公开资料快照不可用，请重新采集并检查挂载。未访问公网。']};
    }
  }else if(offline()){
    return {signals,gaps:['全局探索未配置公开资料快照，未启用公网采集。']};
  }else{
    entries=await collect(queue,signal);
  }
  signal.throwIfAborted();
  const seen=new Set<string>();
  for(const feed of queue){
    const entry=entries.find(e=>e.source===feed.url);
    if(!entry?.items.length){
      gaps.push('未取得可用公开资料 · '+feed.title);
      continue;
    }
    for(const item of entry.items){
      const url=link(feed,item);
      if(seen.has(url))continue;
      seen.add(url);
      signals.push({kind:feed.kind,title:feed.title,detail:item.detail,ref:new URL(url).hostname,url,at:entry.at,projectId:null});
    }
  }
  if(path && signals.some(s=>Date.parse(s.at!)<Date.now()-7*86400000))gaps.push('部分公开资料快照采集已超过 7 天，请核对最新进展。');
  return {signals,gaps};
}
