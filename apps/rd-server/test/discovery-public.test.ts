import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestHash } from '@starmeta-ai/contracts/rd';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureDiscovery, publicResearch, type Topic } from '../src/discovery/public';

const discovery = 'STARMATE_DISCOVERY_SNAPSHOT_FILE';
const exploration = 'STARMATE_EXPLORATION_SNAPSHOT_FILE';
const signal = new AbortController().signal;
const created = '2025-03-12T00:00:00Z';
const fetchPublic = vi.fn(async (input:string, _options:RequestInit) => {
  const u = new URL(input);
  if (u.pathname.endsWith('/releases/latest')) {
    return Response.json({tag_name:'v1.3', published_at:created, body:'Fix [startup](https://invalid.test/tracker) issues by @example',
      html_url:'https://invalid.test/redirect'});
  }
  if (u.pathname==='/search/issues') {
    const issue = {number:37, created_at:created, title:'Automations: resume MCP integration on restart', html_url:'https://invalid.test/redirect'};
    return Response.json({items:[issue,issue,{...issue,number:38,title:'Unrelated discussion'}]});
  }
  if (u.hostname==='api.npmjs.org') return Response.json({downloads:123,start:'2025-01-01',end:'2025-01-31'});
  if (u.hostname==='cursor.com') {
    return new Response('<nav>navigation</nav><article><script>injected text</script>Cursor now supports automations for background work.</article><footer>privacy</footer>',{
      headers:{'content-type':'text/html'},
    });
  }
  if (u.hostname==='arxiv.org')return new Response('Abstract: We evaluate this public benchmark on multiple tasks.');
  return new Response(null,{status:308,headers:{location:'https://invalid.test/redirect'}});
});

beforeEach(() => {
  vi.stubEnv(discovery,undefined);
  vi.stubEnv(exploration,undefined);
  vi.stubGlobal('fetch',fetchPublic.mockClear());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('limits outbound requests to distinct fixed topics, strips page noise and deduplicates canonical links', async () => {
  await expect(publicResearch(['secret-project' as Topic],signal)).rejects.toThrow();
  expect(fetchPublic).not.toHaveBeenCalled();
  const {signals,gaps} = await publicResearch(['automation','automation','memory','tooling'],signal);
  const urls = fetchPublic.mock.calls.map(([url])=>url);
  expect(new Set(urls).size).toBe(urls.length);
  for (const [url,options] of fetchPublic.mock.calls) {
    expect(new URL(url).protocol).toBe('https:');
    expect(options).toMatchObject({redirect:'error',credentials:'omit',referrerPolicy:'no-referrer'});
    expect(options.body).toBeUndefined();
    expect([...new Headers(options.headers).keys()].sort()).toEqual(['accept','user-agent']);
    if (url.startsWith('https://api.github.com/search/')) expect(new URL(url).searchParams.get('q')).toContain('in:title');
  }
  expect(signals.find(s=>s.title==='Cursor Automations')?.detail).toBe('Cursor now supports automations for background work.');
  expect(signals.filter(s=>s.kind==='community').map(s=>s.url)).toEqual(['https://github.com/openai/codex/issues/37']);
  expect(signals.find(s=>s.title==='OpenAI Codex')?.url).toBe('https://github.com/openai/codex/releases/tag/v1.3');
  expect(signals.every(s=>s.projectId===null)).toBe(true);
  expect(JSON.stringify(signals)).not.toMatch(/invalid\.test|@example|Unrelated/);
  expect(gaps).toContain('未取得可用公开资料 · Claude Code 定时任务');
});

it('never falls back to the network in offline deployments, even with missing configuration or files', async () => {
  vi.stubEnv(exploration,'legacy-snapshot.json');
  expect((await publicResearch(['desktop'],signal)).gaps.join()).toContain('未启用公网');
  await expect(captureDiscovery(signal)).rejects.toThrow('离线');
  vi.stubEnv(exploration,undefined);
  for (const value of ['', 'missing-discovery.json']) {
    vi.stubEnv(discovery,value);
    expect((await publicResearch(['desktop'],signal)).signals).toEqual([]);
    await expect(captureDiscovery(signal)).rejects.toThrow('离线');
  }
  expect(fetchPublic).not.toHaveBeenCalled();
});

it('replays a validated subset with original collection times and rejects altered evidence and destinations', async () => {
  const dir=await mkdtemp(join(tmpdir(),'discovery-'));
  const path=join(dir,'snapshot.json');
  try {
    const snapshot=await captureDiscovery(signal);
    const entry=snapshot.entries.find(e=>e.source.startsWith('https://cursor.com/'))!;
    entry.at=created;
    snapshot.digest=requestHash(snapshot.entries);
    await writeFile(path,JSON.stringify(snapshot));
    vi.stubEnv(discovery,path);
    vi.stubEnv(exploration,'legacy-snapshot.json');
    fetchPublic.mockClear();
    const {signals,gaps}=await publicResearch(['automation'],signal);
    expect(signals.find(s=>s.title==='Cursor Automations')?.at).toBe(created);
    expect(signals.some(s=>s.title==='Electron')).toBe(false);
    expect(gaps.join()).toContain('7 天');

    entry.items[0]!.detail+=' changed';
    await writeFile(path,JSON.stringify(snapshot));
    expect((await publicResearch(['automation'],signal)).signals).toEqual([]);
    entry.source='https://invalid.test/redirect';
    snapshot.digest=requestHash(snapshot.entries);
    await writeFile(path,JSON.stringify(snapshot));
    expect((await publicResearch(['automation'],signal)).signals).toEqual([]);
    expect(fetchPublic).not.toHaveBeenCalled();
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

it('propagates cancellation before any requests', async () => {
  await expect(publicResearch(['evaluation'],AbortSignal.abort(Error('paused')))).rejects.toThrow('paused');
  expect(fetchPublic).not.toHaveBeenCalled();
});
