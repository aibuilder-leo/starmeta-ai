import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openChatDatabase, FakeChatRuntime } from '../src/chat/service';
import { ReadOnlyRounds } from '../src/chat/discussion';
import { ProjectExplorations } from '../src/exploration/agent';
import { explorationFeeds, excerpt, snapshotSources } from '../src/exploration/feeds';
import { ProjectReader } from '../src/exploration/project';
import { lineEvidence, verifiedReview } from '../src/exploration/review';
import { SqliteProjectAccess } from '../src/p1/project-access';
import { git } from '../src/git';
import { issuer, openPair } from './p1-pair';
import { removeTestDir } from './helpers';
import type { ExplorationReport } from '@starmeta-ai/contracts/rd';

const feeds = ['competitor','research','market'].map(kind => ({
  kind, title:kind, url:'https://example.org/' + kind, anchor:'Project',
}));
const config = (sources = feeds) => explorationFeeds(JSON.stringify({ project:sources }));

it('only accepts explicit, distinct HTTPS sources for all three categories', () => {
  expect(explorationFeeds(undefined).size).toBe(0);
  expect(config().size).toBe(1);
  for (const url of ['http://example.org/', 'https://127.0.0.1/', 'https://example.invalid/', feeds[1]!.url])
    expect(() => config([{ ...feeds[0]!, url }, ...feeds.slice(1)])).toThrow();
  expect(() => config(feeds.map(feed => ({ ...feed, kind:'market' })))).toThrow();
  expect(excerpt('<script>Project fake</script><p>Project result</p>', 'Project')).toBe('Project result');
});

it('matches a capture against each project source and rejects tampered or missing material', async () => {
  const dir = mkdtempSync(join(tmpdir(),'rd-sources-'));
  try {
    const file = join(dir,'public.json');
    const now = new Date().toISOString();
    const source = 'Project field notes and figures for the period';
    const digest = createHash('sha256').update(source).digest('hex');
    const items = feeds.map(({ title, url, kind }, i) => ({ title, url, kind, fetchedAt:now, digest, excerpt:source, id:'S'+(i+1) }));
    const read = (id='project') => snapshotSources(file,id,config().get('project')!,new AbortController().signal);
    await expect(read()).rejects.toThrow('快照');
    writeFileSync(file,JSON.stringify({ project:items }));
    expect((await read())[0]).toEqual({ ...items[0],fromSnapshot:true });
    await expect(read('unrelated')).rejects.toThrow('快照');
    for (const patch of [{ excerpt:source+' changed' }, { url:'https://example.org/other' }, { fetchedAt:'2999-01-01T00:00:00.000Z' }]) {
      writeFileSync(file,JSON.stringify({ project:[{ ...items[0], ...patch }, ...items.slice(1)] }));
      await expect(read()).rejects.toThrow('快照');
    }
  } finally { removeTestDir(dir); }
});

it('pins project evidence to committed blobs, ignores protected files and rejects fabricated review citations', async () => {
  const { server, dir } = openPair();
  try {
    await server.ready;
    const project = server.cp.store.mustProject('prj_demo');
    const cwd = project.repo_path;
    const commit = (...args:string[]) => expect(git(cwd,args,dir).status).toBe(0);
    const filename = 'visible.ts';
    writeFileSync(join(cwd,filename),'export function validate() {\n  return true;\n}\n');
    writeFileSync(join(cwd,'restricted.ts'),'export const restricted = true;\n');
    commit('add','--',filename,'restricted.ts');
    commit('commit','-m','check public entry');
    const reader = new ProjectReader(project,dir,['restricted.ts'],new AbortController().signal);
    const base = await reader.baseline();
    const inventory = await reader.inventory(base,'local');
    const file = inventory.files.find(f => f.path === filename)!;
    expect(inventory.files.some(f => f.path === 'restricted.ts')).toBe(false);
    writeFileSync(join(cwd,filename),'unexpected local edit');
    const inspected = await reader.inspect(inventory.files,[{file:file.id,terms:['validate']}]);
    const line = file.id + ':2';
    const proof = lineEvidence(inspected,line);
    expect(proof).toMatchObject({path:filename,line:2,text:'return true;'});
    const files = await reader.context(inspected,[proof]);
    const draft = { ideas:[{id:'candidate',title:'missing check',proof:[proof]}] } as ExplorationReport;
    const review = (key:string) => verifiedReview(draft, files, {summary:'checked', reviews:[
      {id:'I1',reason:'covered by an existing guard',keep:false,lines:[key]},
    ]});
    expect(review(line).ideas).toEqual([]);
    expect(review(line).review[0]?.context).toEqual([proof]);
    expect(() => review(file.id+':99')).toThrow('unknown_line');
  } finally { await server.release(); removeTestDir(dir); }
});

it('only the current project owner can read the project mandate, never an expired session, viewer or other issuer', async () => {
  const { server, dir, signIn } = openPair();
  const db = openChatDatabase(':memory:');
  try {
    await server.ready;
    const alice = await signIn('alice'), bob = await signIn('bob');
    const created = await alice.write('POST','/projects',{requestId:'scope',name:'个人授权检查',codeHostKind:'fake',
      repoPath:server.cp.store.mustProject('prj_demo').repo_path,firstOwner:{issuer,sub:'alice'}},'owner');
    const projectId = created.json().project.id as string;
    const path = '/projects/'+projectId+'/members';
    const version = (await alice.read(path)).json().version;
    expect((await alice.write('PUT',path+'/'+bob.userId,{role:'viewer',expectedVersion:version},'invite')).statusCode).toBe(200);
    const {cp} = server;
    const rounds = new ReadOnlyRounds(cp.store,new FakeChatRuntime(),true,()=>undefined);
    const agent = new ProjectExplorations(db,cp,rounds,dir,new Map([[projectId,config().get('project')!]]),
      new SqliteProjectAccess(cp.store.database));
    const owner = { issuer, projectId,user:alice.userId,active:()=>true };
    expect(agent.view(owner).phase).toBe('idle');
    expect(() => agent.command(owner,{action:'check',expectedVersion:9})).toThrow();
    for (const patch of [{user:bob.userId},{issuer:issuer+'/other'},{active:()=>false},{projectId:'other'}])
      expect(() => agent.view({ ...owner,...patch })).toThrow();
    await agent.close();
    await rounds.close();
  } finally { db.raw.close(); await server.release(); removeTestDir(dir); }
});
