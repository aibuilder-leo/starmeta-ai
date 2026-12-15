import { createHmac, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { P1HttpOptions } from '../src/p1/http';
import { issueApprovalCard } from '../src/p1/wps-cards';
import type { P1IntegrationBindingRecord, ProjectIntegrationPort } from '../src/p1/ports';
import { GithubPublisher } from '../src/publisher';
import { RepositoryConnections } from '../src/repositories/connections';
import { issuer, openGate, openPair } from './p1-pair';
import { removeTestDir } from './helpers';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('binds WPS approvals to the recipient and version, sending only a link for reviews needing manual checks', async () => {
  const secret = randomUUID();
  vi.stubEnv('STARMATE_WPS_CARD_SIGNING_SECRET',secret);
  vi.stubEnv('STARMATE_WPS_CARDS','1');
  vi.stubEnv('STARMATE_WPS_CARD_ADAPTER','https://cards.example.org');
  const bindings = new Map<string,P1IntegrationBindingRecord>();
  const port: ProjectIntegrationPort = { async catalog() { return []; }, async verify() { return null; },
    readBinding: (_db,target) => bindings.get(target.kind === 'wps_member' ? target.userId : target.kind) ?? null, writeBinding: () => 'applied' };
  const pair = openPair(port);
  const { server,dir } = pair;
  try {
    const { alice,bob,path,project,projectId } = await openGate(pair,'wps-approval');
    const checkedAt = new Date().toISOString();
    bindings.set('wps',{ target:{kind:'wps',projectId},view:{state:'ready',version:1,tenantId:'org',connectionRef:'wps',checkedAt} });
    bindings.set(bob.userId,{ target:{kind:'wps_member',projectId,userId:bob.userId},wpsBindingVersion:1,
      view:{ state:'verified',version:1,tenantId:'org',wpsUserId:'bob',userId:bob.userId,checkedAt } });
    const result = await alice.write('POST',path + '/attention/remind',{},'remind');
    expect(result.statusCode,result.body).toBe(200);
    const db = server.cp.store.database;
    const row = db.get<{payload_json:string}>("SELECT payload_json FROM outbox WHERE kind='attention.remind'")!;
    const card = JSON.parse(row.payload_json).approval;
    expect(card.path).toContain('?focus=diff');
    const interact = (user: string,valid = true) => {
      const payload = JSON.stringify({ action:'approve',cardId:card.cardId,tenantId:'org',wpsUserId:user });
      const timestamp = String(Math.floor(Date.now()/1000));
      const mac = createHmac('sha256',valid ? secret : 'bad').update(timestamp + '.').update(payload).digest('hex');
      return server.app.inject({ url:'/hooks/wps/card-action',method:'POST',payload,
        headers:{ 'content-type':'application/json','x-wps-timestamp':timestamp,'x-wps-signature':mac } });
    };
    expect((await interact('bob',false)).statusCode).toBe(401);
    expect((await interact('alice')).statusCode).toBe(403);
    db.run('UPDATE wps_approval_cards SET expires_at=0');
    expect((await interact('bob')).json().state).toBe('expired');
    db.run('UPDATE wps_approval_cards SET expires_at=?',Date.now()+60000);
    const approval = await interact('bob');
    expect(approval.json(),approval.body).toMatchObject({state:'approved'});
    expect((await interact('bob')).json().state).toBe('approved');
    expect(db.all("SELECT id FROM audit_log WHERE action='wps.card_approved'")).toHaveLength(1);

    const taskId = path.split('/').at(-1)!;
    const store = server.cp.store;
    await expect.poll(() => store.mustTask(taskId).state,{timeout:45000,interval:150}).toBe('review');
    const viewer = await pair.signIn('mallory');
    const expectedVersion = (await alice.read(project + '/members')).json().version;
    expect((await alice.write('PUT',project + '/members/' + viewer.userId,{role:'viewer',expectedVersion},'add-viewer')).statusCode).toBe(200);
    const evidence = store.latestEvidence(taskId)!;
    expect(JSON.parse(evidence.checks_json)).toContainEqual(expect.objectContaining({result:'unverified'}));
    // A newer successful verification is not the evidence attached to this delivery.
    const verified = store.insertEvidence({ taskId, deliveryVersion:evidence.delivery_version, planVersionId:evidence.plan_version_id,
      commitSha:evidence.commit_sha, baseSha:evidence.base_sha, tests:[], rangeCheck:'pass', replayCmd:'', passed:true,
      checks:[{text:'自动验证',result:'pass',basis:'test'}] });
    const reminder = await viewer.write('POST',path + '/attention/remind',{},'remind-review');
    expect(reminder.json(),reminder.body).toMatchObject({recipients:1,deduplicated:false});
    const message = db.get<{payload_json:string}>("SELECT payload_json FROM outbox WHERE kind='attention.remind' ORDER BY rowid DESC LIMIT 1")!;
    expect(JSON.parse(message.payload_json)).toEqual({kind:'attention.remind',summary:expect.stringContaining('成果待审阅'),
      path:'/#/v3/w/' + (await alice.read(path)).json().task.publicNumber});
    expect(db.all('SELECT id FROM wps_approval_cards WHERE delivery IS NOT NULL')).toHaveLength(0);

    store.putArtifact({taskId,deliveryVersion:verified.delivery_version,evidenceId:verified.id,kind:'report',path:'report.json',
      sha256:verified.commit_sha,baseSha:verified.base_sha,data:{}});
    expect(issueApprovalCard(db,taskId,'review',bob.userId,1,Date.now())).toMatchObject({action:'approve'});
  } finally { await server.release(); removeTestDir(dir); }
});

it('requires an explicit GitHub opt-in, verified identity, PR, signature and current dispatch grant, deduping by comment id', async () => {
  const secret = randomUUID();
  vi.stubEnv('STARMATE_GITHUB_WEBHOOK_SECRET',secret);
  vi.stubEnv('STARMATE_GITHUB_MENTIONS','1');
  vi.stubEnv('STARMATE_GITHUB_MENTION_REPLY','1');
  vi.stubEnv('STARMATE_P1_PUBLIC_ORIGIN','https://ui.example.org');
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({id:1}));
  const publisher = new GithubPublisher({repo:'Acme/Service',httpRemote:'https://github.com/Acme/Service.git',token:'unit',fetchImpl:send});
  let options!: P1HttpOptions;
  vi.spyOn(RepositoryConnections.prototype,'githubDirectoryUser').mockResolvedValue({account:'75',email:'bob@example.org'});
  const launch = vi.fn();
  const pair = openPair(undefined,{repositories:{origin:'https://rd.example.test',local:false},configure(opts){ options=opts; } });
  let existing = '';
  const { server,dir } = pair;
  try {
    const { alice,bob,projectId,project,path } = await openGate(pair,'mention');
    vi.spyOn(RepositoryConnections.prototype,'githubPublisher').mockReturnValue(publisher);
    vi.spyOn(options.start!,'start').mockImplementation(async (caller,body,_key,guard) => {
      guard?.(); launch(caller,body);
      return { task:{ id:existing,publicNumber:'T-1' },operationId:'test' };
    });
    existing = path.split('/').at(-1)!;
    const db = server.cp.store.database;
    db.run("INSERT INTO repository_connections(project_id,actor,operation_key,request_digest,source,repository,remote,provider_repo_id) VALUES(?,'member','test','test','github-token','Acme/Service','git','123')",projectId);
    db.run("UPDATE projects SET settings_json=json_set(settings_json,'$.codeHostKind','github','$.remoteProjectRef','Acme/Service') WHERE id=?",projectId);
    const settings = project + '/github-mentions';
    const sender = { id:75,login:'reviewer',type:'User' };
    const hook = (valid = true, id=123, text='@星伴 review') => {
      const payload = JSON.stringify({ repository:{id:123,full_name:'Acme/Service'},action:'created',sender,
        issue:{number:5,pull_request:{url:'https://example.org'}},comment:{id,body:text,user:sender,created_at:new Date().toISOString()} });
      return server.app.inject({ method:'POST',url:'/hooks/github',payload,headers:{'content-type':'application/json',
        'x-hub-signature-256':'sha256=' + createHmac('sha256',valid ? secret : 'wrong').update(payload).digest('hex'),
        'x-github-delivery':randomUUID(),'x-github-event':'issue_comment'} });
    };
    expect((await hook(false)).statusCode).toBe(401);
    expect((await hook()).json().received).toBe(0);
    const opt = await alice.write('POST',settings,{ expectedVersion:0,enabled:true },'enable');
    expect(opt.statusCode,opt.body).toBe(200);
    expect((await hook()).json().received).toBe(0);
    const bind = () => alice.write('PUT',settings + '/members/' + bob.userId,{ login:'reviewer' },randomUUID());
    expect((await bind()).statusCode).toBe(403);
    db.run("INSERT INTO auth_directory_emails VALUES(?,'bob@example.org')",bob.userId);
    db.run("UPDATE auth_users SET display_name='小林' WHERE id=?",bob.userId);
    const bound = await bind();
    expect(bound.statusCode).toBe(200);
    expect(bound.json().identities).toContainEqual({ userId:bob.userId, name:'小林', login:'reviewer' });
    expect((await bob.read(settings)).statusCode).toBe(403);
    db.run("UPDATE p1_project_members SET role='viewer' WHERE user_id=?",bob.userId);
    expect((await hook()).json().received).toBe(0);
    db.run("UPDATE p1_project_members SET role='member' WHERE user_id=?",bob.userId);
    expect((await hook(true,125,'转述 @星伴 review')).json().received).toBe(0);
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(options.start!.start).mockImplementationOnce(async (caller,body,_key,guard) => {
      guard?.(); launch(caller,body);
      await slow;
      return { task:{ id:existing,publicNumber:'T-1' },operationId:'test' };
    });
    const first = hook().then(res => res.json().received);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    const duplicate = hook().then(res => res.json().received);
    await new Promise(resolve => setImmediate(resolve));
    release();
    expect(await Promise.all([first,duplicate])).toEqual([1,0]);
    expect((await hook()).json().received).toBe(0);
    expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ subjectId:bob.userId,issuer }),expect.objectContaining({workKind:'review',mergeRequestIid:5}));
    expect(send).toHaveBeenCalledTimes(1);
    const reply = String(send.mock.calls[0]![1]!.body);
    expect(reply).toContain('/#/v3/g/');
    expect(reply).not.toMatch(/reviewer|example\.org\/users|review|comment|bob@/);
    expect((await hook(true,126,'@星伴 修一下这个')).json().received).toBe(1);
    expect(launch.mock.calls.at(-1)![1].workKind).toBe('code');
    const member = project + '/members/' + bob.userId;
    const version = (await alice.read(project + '/members')).json().version;
    expect((await alice.write('DELETE', member, { expectedVersion:version }, 'revoke')).statusCode).toBe(200);
    expect((await alice.write('PUT', member, { expectedVersion:version+1,role:'member' }, 'invite-again')).statusCode).toBe(200);
    expect((await hook(true,127)).json().received).toBe(0);
    expect((await alice.read(settings)).json().identities).toContainEqual({userId:bob.userId,name:'小林',login:null});
  } finally { await server.release(); removeTestDir(dir); }
});
