import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthService } from '../src/auth';
import { openServer } from '../src/boot';
import { createWritableP1 } from '../src/p1/writable';
import { ezoneEnrollmentActor, RepositoryConnections, repositoryOptionsFromEnv, type RepositoryOptions } from '../src/repositories/connections';
import { GithubConnector } from '../src/repositories/github-connector';
import { setGithubSource } from '../src/repositories/github-source';
import { ensureSeedRepo } from '../src/workspace';
import { removeTestDir } from './helpers';

const release: Array<() => Promise<void>> = [];
const token = 'fixture-only-repository-credential';
const origin = 'http://127.0.0.1:4100';
const header = { authorization: 'Bearer dev-session', origin };
const optionsPath = '/api/repository-connections';
const repoPath = '/repos/acme/widget';

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of release.splice(0).reverse()) await close();
});

it('enrolls a configured Ezone checkout for an existing OIDC owner while keeping browser authorization closed over HTTP', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-ezone-enrollment-'));
  const dataDir = join(dir, 'data');
  const seed = ensureSeedRepo(join(dir, 'fixture'));
  const tokenFile = join(dir, 'credential');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const repository = 'https://ezone.example.test/team/platform/widget.git';
  const owner = { projectId: 'prj_demo', issuer: 'https://identity.example.test', sub: 'owner' };
  const workbenchOrigin = 'http://workbench.example.test';
  const config = repositoryOptionsFromEnv({
    STARMATE_EZONE_ORIGIN: 'https://ezone.example.test',
    STARMATE_EZONE_ENROLLMENT_REPOSITORY: repository,
    STARMATE_EZONE_ENROLLMENT_USERNAME: 'fixture',
    STARMATE_EZONE_ENROLLMENT_TOKEN_FILE: tokenFile,
  }, dataDir, workbenchOrigin, false);
  const checkout = vi.fn<NonNullable<RepositoryOptions['checkout']>>(async input => {
    expect(input).toMatchObject({ remote: repository, username: 'fixture', token });
    execFileSync('git', ['clone', '--quiet', '--bare', seed.path, input.destination]);
    execFileSync('git', ['remote', 'set-url', 'origin', input.remote], { cwd: input.destination });
  });
  const preferences = { ...config, checkout };
  const opened = openServer(dataDir, {
    repositories: preferences,
    ezoneEnrollmentOwner: owner,
    p1: createWritableP1(dataDir, {
      existingProjectOwners: [owner], redirectUri: new URL('/rd-api/api/auth/callback', workbenchOrigin),
      auth: repository => createAuthService({
        repository, publicOrigin: workbenchOrigin, allowHttpStaging: true,
        challengeKeys: { activeId: 'ch', keys: { ch: Buffer.alloc(32, 4) } },
        csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 7) } },
        oidc: { async authorize() { throw new Error('unexpected login'); }, async exchange() { throw new Error('unexpected callback'); } },
      }),
    }),
  });
  release.push(async () => { await opened.release(); removeTestDir(dir); });
  await opened.ready;
  const db = opened.cp.store.database;
  const connections = new RepositoryConnections(db, dataDir, preferences);
  expect(connections.capabilities()).toMatchObject({ secureOrigin: false, ezoneOrigin: null });
  const register = vi.fn<Parameters<RepositoryConnections['provisionEzone']>[0]>();
  await expect(connections.connect('browser', randomUUID(), { source: 'ezone-token', repository, username: 'fixture', token },
    workbenchOrigin, register, () => {})).rejects.toThrow('暂未启用所选授权方式');
  const registered = () => db.get<{ project_id: string; source: string; sealed_token: string | null }>(
    'SELECT project_id,source,sealed_token FROM repository_connections WHERE actor=?', ezoneEnrollmentActor);
  await vi.waitFor(() => expect(registered()).toMatchObject({ source: 'ezone-token', sealed_token: null }));
  const { project_id: projectId } = registered()!;
  expect(opened.cp.store.mustProject(projectId)).toMatchObject({
    name: 'widget · Ezone', base_branch: 'main', display_http_url: 'https://ezone.example.test/code/platform/widget/-/tree',
  });
  expect(db.get(`SELECT m.role,u.sub FROM p1_project_members m JOIN auth_users u ON u.id=m.user_id WHERE m.project_id=?`, projectId))
    .toEqual({ role: 'owner', sub: owner.sub });
  unlinkSync(tokenFile);
  await connections.provisionEzone(register, new AbortController().signal);
  expect(register).not.toHaveBeenCalled();
  expect(checkout).toHaveBeenCalledTimes(1);
});

function fixture(fetchImpl: typeof fetch, options?: Partial<RepositoryOptions>) {
  const dir = mkdtempSync(join(tmpdir(), 'rd-repository-connections-'));
  const fixture = ensureSeedRepo(join(dir, 'fixture'));
  const checkout = vi.fn<NonNullable<RepositoryOptions['checkout']>>(async input => {
    expect(input.token).toBe(token);
    execFileSync('git', ['clone', '--quiet', '--bare', fixture.path, input.destination]);
    execFileSync('git', ['remote', 'set-url', 'origin', input.remote], { cwd: input.destination });
  });
  const config = { origin, local: true, key: Buffer.alloc(32, 11), fetchImpl, checkout, ...options };
  const opened = openServer(join(dir, 'data'), { repositories: config, githubConnectorAutoEnroll: false });
  const db = opened.cp.store.database;
  release.push(async () => { await opened.release(); removeTestDir(dir); });
  const post = (url: string, payload: Record<string, unknown>, key = randomUUID()) => opened.app.inject({
    method: 'POST', url, headers: { ...header, 'idempotency-key': key }, payload,
  });
  return { ...opened, db, checkout, config, post, upstream:fixture.path };
}

it('checks a mounted public repository in an enterprise workbench without using a platform credential',async()=>{
  const {cp,db,dataDir}=fixture(vi.fn());
  const project=cp.store.mustProject('prj_demo');
  const git=(...args:string[])=>execFileSync('git',args,{cwd:project.repo_path,encoding:'utf8'}).trim();
  git('remote','add','origin','https://github.com/acme/widget.git');
  const sha=git('rev-parse','HEAD');
  const fetchImpl=vi.fn<typeof fetch>(async input=>Response.json(String(input).endsWith('/branches/main')
    ? {commit:{sha}} : {id:81,private:false,visibility:'public',full_name:'acme/widget',size:1,default_branch:'main'}));
  const connections=new RepositoryConnections(db,dataDir,{origin:'https://workbench.example.test',local:false,fetchImpl});
  const head=await connections.analysisHead(project);
  expect(head.sha).toBe(sha);
  expect(head.repoPath).not.toBe(project.repo_path);
  expect(git('-C',head.repoPath,'rev-parse','refs/starmate/analysis/'+sha)).toBe(sha);
  expect(git('-C',head.repoPath,'remote')).toBe('');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  for(const [,options] of fetchImpl.mock.calls) expect(new Headers(options?.headers).has('authorization')).toBe(false);
});

it('reads a public tip without cloning and fetches the matching commit only for the authorized job', async () => {
  const connector = new GithubConnector('another/installation', 'https://connector.invalid', 'fixture-only');
  const checkout = vi.fn<NonNullable<RepositoryOptions['anonymousCheckout']>>(async (_home, dir) => {
    execFileSync('git', ['clone', '-q', '--bare', upstream, dir]);
  });
  const { cp, upstream, db, dataDir, config } = fixture(vi.fn(), { connector, local: false, anonymousCheckout: checkout });
  const project = cp.store.mustProject('prj_demo');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(project.repo_path, 'remote', 'add', 'origin', 'https://github.com/acme/widget.git');
  const original = git(project.repo_path, 'show-ref');
  git(upstream, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'missing');
  const sha = git(upstream, 'rev-parse', 'main');
  const live = { repository: 'acme/widget', providerId: 51, branch: 'main', sha };
  const inspect = vi.spyOn(connector, 'publicInfo').mockResolvedValue(live);
  const connections = new RepositoryConnections(db, dataDir, config);
  const found = await connections.analysisHead(project, { deferPublicCheckout: true });
  expect(found.sha).toBe(sha);
  await expect(found.prepare!(AbortSignal.abort())).rejects.toThrow();
  expect(checkout).not.toHaveBeenCalled();
  const signal = new AbortController().signal;
  inspect.mockResolvedValueOnce({ ...live, sha: '0'.repeat(40) });
  await expect(found.prepare!(signal)).rejects.toThrow(/变化/);
  await found.prepare!(signal);
  expect(git(found.repoPath, 'rev-parse', 'refs/starmate/analysis/' + sha)).toBe(sha);
  expect(git(project.repo_path, 'show-ref')).toBe(original);
});

it('pins a missing public head for the analysis and rejects stale, private or unrelated lookups', async () => {
  const connector = new GithubConnector('another/installation', 'https://connector.invalid', 'fixture-only');
  const inspect = vi.spyOn(connector, 'publicInfo');
  const installed = vi.spyOn(connector, 'repositoryInfo');
  const checkout = vi.fn<NonNullable<RepositoryOptions['anonymousCheckout']>>(async (_home, dir) => {
    execFileSync('git', ['clone', '-q', '--bare', upstream, dir]);
  });
  const { cp, post, upstream, db, dataDir, config } = fixture(vi.fn(), { connector, local: false, anonymousCheckout: checkout });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const project = cp.store.mustProject('prj_demo');
  git(project.repo_path, 'remote', 'add', 'origin', 'https://github.com/acme/widget.git');
  const before = git(project.repo_path, 'show-ref');
  writeFileSync(join(upstream, 'new-file'), 'current');
  git(upstream, 'add', 'new-file');
  git(upstream, '-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false', 'commit', '-m', 'advance');
  const sha = git(upstream, 'rev-parse', 'main');
  const live = { repository: 'acme/widget', providerId: 51, branch: 'main', sha };
  const connections = new RepositoryConnections(db, dataDir, config);
  inspect.mockResolvedValueOnce({ ...live, branch: 'other' }).mockResolvedValueOnce({ ...live, repository: 'another/installation' })
    .mockResolvedValueOnce(live).mockResolvedValueOnce({ ...live, providerId: 52 }).mockResolvedValue(live);
  for (let i = 0; i < 3; i++) await expect(connections.analysisHead(project)).rejects.toThrow('未使用旧版本');
  expect(checkout).toHaveBeenCalledTimes(1);
  cp.store.updateProject(project.id, project.version, {settings:{...JSON.parse(project.settings_json), cloudAllowed:true, cloudFirstApproved:true}});
  await cp.createEmployee({ requestId:'read', name:'项目分析员', skills:['observe'], templateId:'architect',
    responsibility:'只读分析', projectIds:[project.id] }, 'read');
  const chat = (await post('/api/chats', {projectId:project.id})).json();
  const path = '/api/chats/' + chat.id + '/task-card';
  const card = (await post(path, {requestId:'question', text:'只读核对 GitHub 最新主分支', repositoryAnalysis:true})).json();
  expect(card.latestBranch).toBe(true);
  const started = await post(path + '/' + card.id + '/start', {requestId:'start', expectedVersion:card.version});
  expect(started.statusCode, started.body).toBe(200);
  const task = cp.store.mustTask(started.json().taskId);
  expect(task).toMatchObject({base_sha:sha, work_kind:'analysis'});
  const snapshot = JSON.parse(task.project_snapshot_json!);
  expect(snapshot.repo_path).not.toBe(project.repo_path);
  expect(git(snapshot.repo_path, 'show', sha + ':new-file')).toBe('current');
  expect(git(project.repo_path, 'show-ref')).toBe(before);
  expect(() => execFileSync('git',['cat-file','-e',sha+'^{commit}'],{cwd:project.repo_path,stdio:'ignore'})).toThrow();
  const report = cp.store.artifacts(task.id).find(a=>a.kind==='report')!;
  await cp.decide(task.id,task.delivery_version,{expectedVersion:task.version,decision:'accept'},'approve');
  const check = (await post(path,{requestId:'verify', text:'继续只读核实证据', repositoryAnalysis:true,
    report:{taskId:task.id, deliveryVersion:task.delivery_version, reportHash:report.sha256, action:'verify'}})).json();
  expect(check.latestBranch).toBe(true);
  expect(await connections.analysisHead(project)).toEqual({sha, repoPath:snapshot.repo_path});
  inspect.mockRejectedValueOnce(new Error('no longer public'));
  await expect(connections.analysisHead(project)).rejects.toThrow('未使用旧版本');
  await expect(connections.analysisHead({...project, gitlab_id:'another/installation'})).rejects.toThrow('未使用旧版本');
  expect(installed).not.toHaveBeenCalled();
  const continued = await post(path + '/' + check.id + '/start', {requestId:'continue', expectedVersion:check.version});
  expect(continued.statusCode,continued.body).toBe(200);
  expect(cp.store.mustTask(continued.json().taskId).base_sha).toBe(sha);
  expect(checkout).toHaveBeenCalledTimes(2);
});

describe('repository onboarding', () => {
  it('checks the registered remote at analysis start, imports missing objects and never advances the checkout', async () => {
    let sha = '';
    let repoId = 72;
    const fetch = vi.fn<typeof globalThis.fetch>(async input => {
      const path = new URL(String(input)).pathname;
      if (path === '/user') return Response.json({login:'fixture-account'});
      if (path === repoPath+'/branches/main') return Response.json({commit:{sha}});
      expect(path).toBe(repoPath);
      return Response.json({id:repoId, full_name:'acme/widget', default_branch:'main'});
    });
    const {cp,post,upstream,checkout,config,db,dataDir}=fixture(fetch);
    const linked=await post(optionsPath, {source:'github-token', repository:'acme/widget',token});
    const id=linked.json().project.id;
    const project=cp.store.mustProject(id);
    cp.store.updateProject(id,project.version,{settings:{...JSON.parse(project.settings_json),cloudAllowed:true,cloudFirstApproved:true}});
    await cp.createEmployee({requestId:'read',name:'项目分析员',skills:['observe'],templateId:'architect',
      responsibility:'只读分析',projectIds:[id]}, 'read');
    const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
    const original=git(project.repo_path,'rev-parse','main');
    const chat=(await post('/api/chats',{projectId:id})).json();
    const path='/api/chats/'+chat.id+'/task-card';
    const card=(await post(path,{requestId:'question',text:'要看最新版本的GitHub主分支代码',repositoryAnalysis:true})).json();
    expect(card.latestBranch).toBe(true);
    writeFileSync(join(upstream,'current.txt'),'new default branch');
    git(upstream,'add','current.txt');
    git(upstream,'-c','user.email=fixture@example.invalid','-c','user.name=Fixture','-c','commit.gpgsign=false','commit','-m','advance');
    sha=git(upstream,'rev-parse','main');
    expect(sha).not.toBe(original);
    const start=()=>post(path+'/'+card.id+'/start',{requestId:'start',expectedVersion:card.version});
    repoId=73;
    const failed=await start();
    expect(failed.body).toContain('未使用旧版本');
    expect(db.all('SELECT * FROM tasks')).toHaveLength(0);
    repoId=72;
    const started=await start();
    expect(started.statusCode,started.body).toBe(200);
    const task=cp.store.mustTask(started.json().taskId);
    expect(task).toMatchObject({base_sha:sha,work_kind:'analysis'});
    expect(git(project.repo_path,'rev-parse','main')).toBe(original);
    expect(git(project.repo_path,'show',sha+':current.txt')).toBe('new default branch');
    const connections=new RepositoryConnections(db,dataDir,config);
    expect(await connections.analysisHead(cp.store.mustProject(id))).toEqual({sha, repoPath:project.repo_path});
    expect(checkout).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(project.repo_path,'config'),'utf8')).not.toContain(token);
  });

  it('validates a GitHub Token, registers an actual managed checkout and keeps the secret out of responses and git config', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token);
      if (new URL(String(input)).pathname === '/user') return Response.json({ login: 'fixture-account' });
      expect(new URL(String(input)).pathname).toBe(repoPath);
      return Response.json({ id: 72, full_name: 'acme/widget', default_branch: 'main' });
    });
    const { app, cp, db, post, checkout } = fixture(fetch);
    const input = { source: 'github-token', repository: 'https://github.com/acme/widget' };
    const key = randomUUID();
    const linked = await post(optionsPath, { ...input, token }, key);
    expect(linked.statusCode, linked.body).toBe(201);
    const { id } = linked.json().project;
    expect(checkout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ remote: 'https://github.com/acme/widget.git', branch: 'main', username: 'x-access-token' }));
    expect(readFileSync(join(cp.store.mustProject(id).repo_path, 'config'), 'utf8')).not.toContain(token);
    expect(db.get<{ sealed_token: string }>('SELECT sealed_token FROM repository_connections WHERE project_id=?', id)?.sealed_token)
      .toEqual(expect.not.stringContaining(token));
    const status = await app.inject({ url: '/api/projects/' + id + '/repository-connection', headers: header });
    expect(status.json().connection).toMatchObject({
      source: 'github-token', repository: 'acme/widget', url: 'https://github.com/acme/widget', github: { enabled: false },
    });
    expect(status.body).not.toContain(token);
    expect((await post(optionsPath, { ...input, token }, key)).json()).toEqual(linked.json());
    expect(fetch).toHaveBeenCalledTimes(2);
    const foreign = await post(optionsPath, { ...input, repository: 'https://example.test/acme/widget', token });
    expect(foreign.statusCode).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('accepts an Ezone Git token and discovers the branch from the authenticated checkout', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ code: 403 }));
    const { app, db, post, checkout, cp } = fixture(fetch, { ezoneOrigin: 'https://ezone.example.test' });
    const linked = await post(optionsPath, { source: 'ezone-token', repository: 'https://ezone.example.test/team/platform/widget.git', username: 'fixture', token });
    expect(linked.statusCode, linked.body).toBe(201);
    const { id } = linked.json().project;
    const treeUrl = 'https://ezone.example.test/code/platform/widget/-/tree';
    expect(cp.store.mustProject(id).base_branch).toBe('main');
    expect(cp.store.mustProject(id).display_http_url).toBe(treeUrl);
    expect(fetch).not.toHaveBeenCalled();
    expect(checkout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      username: 'fixture', token, remote: 'https://ezone.example.test/team/platform/widget.git',
    }));
    expect(db.get('SELECT sealed_token FROM repository_connections WHERE project_id=?', id)).toEqual({ sealed_token: null });
    db.run('UPDATE projects SET display_http_url=? WHERE id=?', 'https://ezone.example.test/team/platform/widget', id);
    const status = await app.inject({ url: '/api/projects/' + id + '/repository-connection', headers: header });
    expect(status.json().connection.url).toBe(treeUrl);
    expect(cp.listProjects([id]).projects[0]?.displayHttpUrl).toBe(treeUrl);
  });

  it('binds the GitHub authorization to its original request and checks the user installation grant', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/login/oauth/access_token') return Response.json({ access_token: 'fixture-github-user-access' });
      if (path === '/user/installations/27/repositories') return Response.json({ repositories: [{ full_name: 'acme/widget', permissions: { push: true } }] });
      expect(path).toBe(repoPath);
      return Response.json({ id: 72, full_name: 'acme/widget', default_branch: 'main' });
    });
    const { app, post, db } = fixture(fetch, { authorization: {
      slug: 'star-fixture', clientId: 'fixture-app-client', clientSecret: 'fixture-client-secret',
      app: { repo: 'acme/widget', installationId: async () => 27, token: async () => token, intakeToken: async () => token },
    } });
    const started = await post(optionsPath + '/github/start', { source: 'github-app', repository: 'acme/widget' });
    expect(started.statusCode, started.body).toBe(200);
    const target = new URL(started.json().url);
    expect(target.origin + target.pathname).toBe('https://github.com/login/oauth/authorize');
    const path = optionsPath + '/github/callback?state=' + target.searchParams.get('state') + '&code=fixture&installation_id=999';
    const finished = await app.inject({ url: path });
    expect(finished.statusCode, finished.body).toBe(303);
    expect(finished.headers.location).toMatch(/^\/#\/v3\/p\/prj_[^/]+\/run$/);
    expect(db.get('SELECT installation_id, sealed_token FROM repository_connections')).toEqual({ installation_id: 27, sealed_token: null });
    expect((await app.inject({ url: path })).headers.location).toContain('repository-connection=denied');
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

it('receives and deduplicates real webhook wire shapes and polled issues and PRs without starting a task', async () => {
  vi.stubEnv('STARMATE_GITHUB_WEBHOOK_SECRET', 'fixture-secret');
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/user') return Response.json({ login: 'fixture-account' });
    if (url.pathname === repoPath) return Response.json({ id: 72, full_name: 'acme/widget', default_branch: 'main' });
    expect(url.pathname).toBe(repoPath + '/issues');
    return Response.json([
      { number: 1, title: '新问题', created_at: '2026-12-08T08:01:00Z', updated_at: '2026-12-08T08:01:00Z', user: { type: 'User', login: 'author' } },
      { number: 2, title: '新评审', created_at: '2026-12-08T08:02:00Z', updated_at: '2026-12-08T08:02:00Z', user: { type: 'User', login: 'author' }, pull_request: {} },
      { number: 3, title: '旧问题', created_at: '2026-12-08T07:59:00Z', updated_at: '2026-12-08T08:03:00Z', user: { type: 'User', login: 'author' } },
    ]);
  });
  const { db, app, post, config, dataDir } = fixture(fetch);
  const connected = await post(optionsPath, { source: 'github-token', repository: 'acme/widget', token });
  const projectId = connected.json().project.id;
  setGithubSource(db, projectId, true, '2026-12-08T08:00:00.000Z');
  const notify = async (id: number, signature?: string) => {
    const payload = JSON.stringify({ action: 'opened', repository: { id, full_name: 'acme/widget' },
      sender: { type: 'User', login: 'author' }, issue: { number: 1, title: '新问题', created_at: '2026-12-08T08:01:00Z' } }, null, 2);
    return app.inject({ method: 'POST', url: '/rd-api/hooks/github', payload, headers: { 'content-type': 'application/json',
      'x-github-event': 'issues', 'x-github-delivery': randomUUID(),
      'x-hub-signature-256': signature ?? 'sha256=' + createHmac('sha256', 'fixture-secret').update(payload).digest('hex') } });
  };
  expect((await notify(71)).json()).toEqual({ received: 0 });
  expect((await notify(72, 'sha256=bad')).statusCode).toBe(401);
  expect((await notify(72)).json()).toEqual({ received: 1 });
  expect((await notify(72)).json()).toEqual({ received: 0 });
  await new RepositoryConnections(db, dataDir, config).pollGithubSources(new AbortController().signal);
  expect(db.all('SELECT number,kind FROM github_source_events ORDER BY number')).toEqual([
    { number: 1, kind: 'issue' }, { number: 2, kind: 'pull_request' },
  ]);
  expect(db.all('SELECT id FROM tasks')).toEqual([]);
});
