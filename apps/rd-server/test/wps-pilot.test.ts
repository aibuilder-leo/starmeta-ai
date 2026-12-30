import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { expect, it, vi } from 'vitest';
import type { WpsPilot, WpsRobotMessage } from '@starmeta-ai/contracts/rd';
import { createAuthService, type AuthRepository } from '../src/auth';
import { openServer } from '../src/boot';
import { openDatabase } from '../src/db';
import { searchMeetingKnowledge } from '../src/knowledge/meetings';
import { OutboxWorker } from '../src/outbox';
import { P1Attention } from '../src/p1/attention';
import { P1AttentionRemind } from '../src/p1/attention-remind';
import { p1AuthConfigFromEnv } from '../src/p1/preview-auth-config';
import { openP1PreviewServer } from '../src/p1/preview-server';
import { prepareP1PreviewSnapshot } from '../src/p1/preview-snapshot';
import { createWritableP1 } from '../src/p1/writable';
import { WpsIntegrationPort } from '../src/p1/wps-integration-port';
import { WpsGroupBridge } from '../src/p1/wps-groups';
import { WpsPilotBridge } from '../src/p1/wps-pilot';
import { WpsConversation } from '../src/p1/wps-conversation';
import { WpsMinutes } from '../src/p1/wps-minutes';
import { ReadOnlyRounds } from '../src/chat/discussion';
import { MeetingNotes } from '../src/chat/meeting-notes';
import type { WpsTransport } from '../src/wps-gateway-client';
import { removeTestDir } from './helpers';
import { issuer } from './p1-pair';
import { cleanup, confirmationCode, openWpsPair } from './wps-fixture';

const companyId = 'pilot-company';
const group = { chatId: 'team', chatType: 'group' as const };
const hash = (name: string) => createHash('sha256').update(name).digest('hex');

async function fixture(sharedApp?: 'primary' | 'secondary', discovery = false) {
  const pair = await openWpsPair();
  // Drive the bridge and outbox explicitly. The ordinary P1 start worker still executes the real task flow.
  await pair.server.scheduler.stop();
  const { alice, bob, projectId, options: { chatDb, store, access } } = pair;
  const db = store.database;
  const pilot: WpsPilot = { projectId, groups: [group.chatId], users: [
    { userId: alice.userId, wpsUserId: 'wps-alice' }, { userId: bob.userId, wpsUserId: 'wps-bob' },
  ] };
  const profiles = new Map<string, Awaited<ReturnType<WpsTransport['user']>>>();
  for (const { userId, wpsUserId } of pilot.users) {
    const email = wpsUserId.slice(4) + '@example.test';
    db.run('INSERT INTO auth_directory_emails(user_id,email) VALUES (?,?)', userId, email);
    profiles.set(wpsUserId, { active: true, email: email.toUpperCase() });
  }
  let message: WpsRobotMessage | null = null;
  const send = vi.fn<WpsTransport['send']>(async () => ({ messageId: randomUUID() }));
  const ack = vi.fn<WpsTransport['ack']>(async () => ({ ok: true as const }));
  const pull = vi.fn<WpsTransport['pull']>(async () => ({ companyId, connected: true, message }));
  const login = vi.fn<WpsTransport['login']>(async () => ({ companyId, wpsUserId: 'wps-bob', expiresIn: 600 }));
  const meetings = vi.fn<WpsTransport['meetings']>(async () => ({ meetings: [] }));
  const gateway: WpsTransport = { send, ack, pull, login, meetings, user: async ({ userId }) => profiles.get(userId)!,
    history: async () => ({ messages: [] }), transcript: async () => ({ text: null, truncated: false }) };
  const port = new WpsIntegrationPort(db, { companyId, pilot, gateway });
  const control = { paused: false };
  const minutes = discovery ? new WpsMinutes({ chatDb, store, access, pilot, gateway, publicOrigin: pair.options.publicOrigin,
    notes: new MeetingNotes(store, new ReadOnlyRounds(store, { run: async () => undefined }, true, () => undefined)) }) : undefined;
  const conversation = minutes ? new WpsConversation({ ...pair.options, minutes }) : pair.conversation;
  const create = () => new WpsPilotBridge({ db, chatDb, companyId, port, conversation, sharedApp, ...(minutes ? { minutes, meetings: true } : {}),
    pilot, gateway, paused: () => control.paused, origin: 'https://rd.example.test' });
  let bridge = create();
  cleanup.push(() => bridge.stop());
  const restart = async () => { await bridge.stop(); bridge = create(); };
  const deliver = async (text: string, override: Partial<WpsRobotMessage> = {}) => {
    message = { companyId, senderId: 'wps-bob', chatType: 'p2p', chatId: 'direct', messageId: randomUUID(),
      sendTime: Math.floor(Date.now() / 1000), text, ...override };
    const offset = send.mock.calls.length;
    expect(await bridge.poll()).toBe(true);
    expect(ack).toHaveBeenLastCalledWith({ chatId: message.chatId, messageId: message.messageId });
    message = null;
    return send.mock.calls.slice(offset).map(([reply]) => reply);
  };
  const binding = () => port.readBinding(db, { kind: 'wps', projectId })?.view.state;
  return { ...pair, minutes, pilot, db, profiles, deliver, binding, send, restart, pull, ack, gateway, login, meetings, port, control, get bridge() { return bridge; } };
}

const entryPath = (projectId: string) => '/rd-api/api/wps/meeting-entry?projectId=' + encodeURIComponent(projectId);
const enterprise = (basePath = '') => ({
  redirectUri: new URL('https://rd.example.test' + basePath + '/rd-api/api/auth/callback'),
  auth: (repository: AuthRepository) => createAuthService({
    repository, basePath, publicOrigin: 'https://rd.example.test',
    challengeKeys: { activeId: 'test', keys: { test: randomBytes(32) } },
    csrfKeys: { activeId: 'test', keys: { test: randomBytes(32) } },
    oidc: {
      async authorize({ state }) { return issuer + '/authorize?' + new URLSearchParams({ state }); },
      async exchange({ url }) {
        const sub = url.searchParams.get('code');
        if (sub !== 'alice' && sub !== 'bob') throw new Error('unknown account');
        return { issuer, sub, displayName: sub, verifiedEmail: sub + '@example.test', expiresAt: Date.now() + 3600_000 };
      },
    },
  }),
});

async function enterpriseSession(app: FastifyInstance, code: 'alice' | 'bob', basePath = '') {
  const login = await app.inject(basePath + '/rd-api/api/auth/login');
  expect(login.statusCode).toBe(303);
  const state = new URL(login.headers.location!).searchParams.get('state')!;
  const callback = await app.inject({ url: enterprise(basePath).redirectUri.pathname + '?' + new URLSearchParams({ state, code }),
    cookies: Object.fromEntries(login.cookies.map(c => [c.name, c.value])) });
  expect(callback.statusCode).toBe(303);
  return Object.fromEntries(callback.cookies.filter(c => c.value).map(c => [c.name, c.value]));
}

it('workbench confirmation keeps the project on this origin and uses only the host grant',async()=>{
  const {app,projectId,send,personalTranscript,hostTranscript,meetings}=await webFixture(true,'',true);
  await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(1),{timeout:10000});
  expect(meetings).toHaveBeenCalledWith({known:[],sinceMs:expect.any(Number),personalConfirmation:true});
  const confirmation=/确认码为 ([A-F0-9]{8})/u.exec(send.mock.calls[0]![0].text)?.[1];
  const bob=await enterpriseSession(app,'bob'),alice=await enterpriseSession(app,'alice');
  const entry=async(cookies:typeof bob)=>(await app.inject({url:entryPath(projectId),cookies})).json();
  expect(await entry(alice)).toEqual({launch:null});
  expect(await entry(bob)).toEqual({launch:null,personal:true});
  const write=async(cookies:typeof bob)=>{
    const csrf=(await app.inject({url:'/rd-api/api/auth/me',cookies})).json().csrfToken;
    return app.inject({method:'POST',url:'/rd-api/api/wps/meeting-import',cookies,payload:{projectId,confirmation},
      headers:{'x-csrf-token':csrf,'idempotency-key':randomUUID(),origin:'https://rd.example.test'}});
  };
  expect((await write(alice)).statusCode).toBe(403);
  expect(personalTranscript).not.toHaveBeenCalled();
  expect((await write(bob)).json()).toMatchObject({saved:true});
  expect(personalTranscript).toHaveBeenCalledWith(expect.objectContaining({hostId:'wps-bob',meetingId:'m1'}));
  expect(hostTranscript).not.toHaveBeenCalled();
  expect(await entry(bob)).toEqual({launch:null});
});

it('lets only the initiating WPS login check a slow import, without replaying the grant', async () => {
  const { app, projectId, send, personalTranscript } = await webFixture(true, '', true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), {timeout:10000});
  const confirmation = /确认码为 ([A-F0-9]{8})/u.exec(send.mock.calls[0]![0].text)?.[1];
  const bob = await enterpriseSession(app, 'bob'), alice = await enterpriseSession(app, 'alice');
  const csrf = (await app.inject({url:'/rd-api/api/auth/me', cookies: bob})).json().csrfToken;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  personalTranscript.mockImplementationOnce(async () => {
    await hold;
    return {status: 'ready', text: '主持人：周五复核账单。', truncated: true};
  });
  const start = await app.inject({method:'POST', url:'/rd-api/api/wps/meeting-import', cookies:bob,
    payload: {projectId, confirmation}, headers: {'x-csrf-token': csrf, prefer:'respond-async',
      'idempotency-key':randomUUID(), origin:'https://rd.example.test'}});
  expect(start.statusCode, start.body).toBe(202);
  expect(start.json()).toEqual({state:'pending',requestId:expect.any(String)});
  const query = new URLSearchParams({projectId, requestId:start.json().requestId});
  const poll = (cookies:typeof bob) => app.inject({url:'/rd-api/api/wps/meeting-status?' + query, cookies});
  try {
    expect((await poll(bob)).json()).toEqual(start.json());
    expect([403,404]).toContain((await poll(alice)).statusCode);
    expect((await poll(await enterpriseSession(app, 'bob'))).statusCode).toBe(404);
  } finally { release(); }
  await vi.waitFor(async () => expect((await poll(bob)).statusCode).toBe(200));
  const result = await poll(bob);
  expect(result.headers['cache-control']).toContain('no-store');
  expect(result.json()).toMatchObject({saved:true, message: expect.stringContaining('只整理了其中一部分')});
  expect(result.body).not.toContain('复核账单');
  expect(personalTranscript).toHaveBeenCalledTimes(1);
});

it('主持人可用本场私信码导入个人转写，拒绝跨人、错场、重复和夹带凭证', async () => {
  const { app, service, projectId, meeting, send, hostTranscript } = await webFixture(true);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: 10000 });
  const confirmation = /确认码为 ([A-F0-9]{8})/u.exec(send.mock.calls[0]![0].text)?.[1];
  const bob = await enterpriseSession(app, 'bob'), alice = await enterpriseSession(app, 'alice');
  const payload = { projectId, confirmation, meetingId: meeting.meetingId, text: '主持人：决定周五复核导出。' };
  const write = async (cookies: typeof bob, changes: object = {}) => {
    const csrf = (await app.inject({ url: '/rd-api/api/auth/me', cookies })).json().csrfToken;
    return app.inject({ method: 'POST', url: '/rd-api/api/wps/meeting-import', cookies, payload: { ...payload, ...changes },
      headers: { 'x-csrf-token': csrf, 'idempotency-key': randomUUID(), origin: 'https://rd.example.test' } });
  };
  expect((await write(alice)).statusCode).toBe(403);
  expect((await write(bob, { token: 'not-allowed' })).statusCode).toBe(400);
  expect((await write(bob, { meetingId: 'another' })).json()).toMatchObject({ saved: false });
  expect((await write(bob)).json()).toMatchObject({ saved: true, message: expect.stringContaining('noteId=') });
  expect((await write(bob)).statusCode).toBe(403);
  const db = service.cp.store.database;
  expect(db.all("SELECT kind FROM meeting_note_sources")).toEqual([{ kind: 'wps_host_import' }]);
  expect(hostTranscript).not.toHaveBeenCalled();
  expect(send.mock.calls.at(-1)![0]).toMatchObject({ target: 'user', id: meeting.hostId, text: expect.stringContaining('noteId=') });
});

async function webFixture(withMeetings = false, basePath = '', workbenchEntry=false) {
  const { server, bridge, pilot, gateway, login, bob, alice, profiles, projectId, meetings, send, pull } = await fixture();
  const headers = { host: 'wps.example.test', 'x-forwarded-proto': 'https', 'x-starmate-wps': '1',
    origin: 'https://wps.example.test', 'content-type': 'application/json' };
  const prefix = '/rd-api/api/auth';
  const start = prefix + '/wps/start';
  expect((await server.app.inject({ method: 'POST', url: start, headers, payload: {} })).statusCode).toBe(401);
  await bridge.poll();
  await bridge.stop();
  await server.release();
  const web = { origin: headers.origin, appId: 'app' };
  const auth = enterprise(basePath);
  const meeting = { meetingId: 'm1', subject: '导出评审', hostId: 'wps-bob', endedAt: Math.floor(Date.now() / 1000) + 5, resource: null };
  const hostTranscript = vi.fn<NonNullable<WpsTransport['hostTranscript']>>(async () =>
    ({ status: 'ready', text: '林岚：需要修复导出超时', truncated: false }));
  if (withMeetings) {
    gateway.hostTranscript = hostTranscript;
    meetings.mockResolvedValue({ meetings: [meeting] });
  }
  const personalTranscript=vi.fn<NonNullable<WpsTransport['personalTranscript']>>(async()=>
    ({status:'ready',text:'主持人：周五复核。',truncated:false}));
  if(workbenchEntry)gateway.personalTranscript=personalTranscript;
  const wps = { companyId, pilot, gateway, ...(workbenchEntry?{}:{web}), meetings: withMeetings,workbenchEntry };
  const service = openServer(server.dataDir, { backgroundTasks: withMeetings,
    p1: createWritableP1(server.dataDir, { ...auth, wps }), wpsPilot: wps });
  cleanup.push(() => service.release());
  await service.ready;
  const { app } = service;
  const post = (url: string, payload: object, overrides: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url, headers: { ...headers, ...overrides }, payload });
  const begin = async (previous = '') => {
    const response = await post(start, {}, { cookie: previous });
    expect(response.statusCode).toBe(200);
    const { challenge, appId } = response.json();
    expect(appId).toBe(web.appId);
    const tx = response.cookies.find(c => c.name === '__Host-rd-wps-tx')!;
    expect(tx).toMatchObject({ secure: true, httpOnly: true, path: '/' });
    return { challenge, cookie: tx.name + '=' + tx.value };
  };
  const redeem = (tx: { challenge: string; cookie: string }, code: string, extra = {}) =>
    post(prefix + '/wps/login', { challenge: tx.challenge, code, ...extra }, { cookie: tx.cookie });
  const signIn = async (previous = '') => {
    const tx = await begin(previous);
    const code = randomUUID();
    const response = await redeem(tx, code);
    expect(response.json()).toEqual({ ok: true });
    const issued = response.cookies.find(c => c.name === '__Host-rd-wps')!;
    expect(issued).toMatchObject({ secure: true, httpOnly: true, path: '/' });
    return { tx, code, cookie: issued.name + '=' + issued.value };
  };
  const me = (cookie: string, override = {}) => app.inject({ url: prefix + '/me', headers: { ...headers, cookie, ...override } });
  return { service, app, headers, auth, start, prefix, post, me, begin, redeem, signIn, login, bob, alice, profiles, projectId,
    meeting, meetings, hostTranscript,personalTranscript, send, pull };
}

it('rejects the meeting entry in a read-only preview even with a signed-in enterprise account', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wps-entry-preview-'));
  cleanup.push(async () => { removeTestDir(dir); });
  const sourcePath = join(dir, 'source.sqlite'), shadowDir = join(dir, 'preview');
  const db = openDatabase(sourcePath);
  db.raw.exec('PRAGMA journal_mode=DELETE');
  db.raw.close();
  mkdirSync(shadowDir);
  await prepareP1PreviewSnapshot({ sourcePath, shadowDir, viewers: [] });
  const preview = openP1PreviewServer({ shadowDir, ...enterprise() });
  cleanup.push(() => preview.release());
  const cookies = await enterpriseSession(preview.app, 'bob');
  const me = await preview.app.inject({ url: '/rd-api/api/auth/me', cookies });
  expect(me.json()).toMatchObject({ features: { readOnlyPreview: true } });
  expect((await preview.app.inject({ url: entryPath('pilot'), cookies })).statusCode).toBe(404);
});

it('issues a separate secure session only for the signed-in member and invalidates it on switch or revocation', async () => {
  const { service, auth, start, prefix, post, me, begin, redeem, signIn, login, bob, alice, profiles, projectId } = await webFixture();
  const cookies = await enterpriseSession(service.app, 'bob');
  expect((await service.app.inject({ url: entryPath(projectId), cookies })).json()).toEqual({ launch: null });
  const invalidHeaders: Record<string, string>[] = [{ origin: 'https://other.example.test' }, { host: 'other.example.test' },
    { 'x-forwarded-proto': 'http' }, { 'x-starmate-wps': '' }];
  for (const invalid of invalidHeaders) {
    expect((await post(start, {}, invalid)).statusCode).toBe(403);
  }
  const invalid = await begin();
  expect((await redeem(invalid, 'bad', { userId: alice.userId })).statusCode).toBe(401);
  expect((await redeem({ ...invalid, cookie: '' }, 'bad')).statusCode).toBe(401);
  expect(login).not.toHaveBeenCalled();
  const { tx, code, cookie } = await signIn();
  const user = (await me(cookie)).json();
  expect(user).toMatchObject({ userId: bob.userId, displayName: 'bob', provider: 'wps' });
  expect((await me(cookie, { 'x-forwarded-proto': 'http' })).statusCode).toBe(401);
  expect((await redeem(tx, code)).statusCode).toBe(401);
  expect((await redeem(await begin(), code)).statusCode).toBe(401);
  expect(login).toHaveBeenCalledTimes(1);
  const logout = prefix + '/logout';
  expect((await post(logout, {}, { cookie })).statusCode).toBe(403);
  const csrf = { cookie, 'x-csrf-token': user.csrfToken };
  expect((await post(logout, {}, { ...csrf, origin: auth.redirectUri.origin })).statusCode).toBe(403);
  expect((await post(logout, {}, csrf)).statusCode).toBe(204);
  expect((await me(cookie)).statusCode).toBe(401);
  const old = await begin();
  type Proof = Awaited<ReturnType<WpsTransport['login']>>;
  let release!: (proof: Proof) => void;
  let signal!: () => void;
  const slow = new Promise<Proof>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { signal = resolve; });
  login.mockImplementationOnce(() => { signal(); return slow; });
  const delayed = redeem(old, randomUUID()).then(response => response);
  await started;
  const newer = await signIn(old.cookie);
  release({ companyId, wpsUserId: 'wps-alice', expiresIn: 300 });
  const obsolete = await delayed;
  expect(obsolete.statusCode).toBe(401);
  expect(obsolete.headers['set-cookie']).toBeUndefined();
  expect((await me(newer.cookie)).json().userId).toBe(bob.userId);
  const second = await signIn();
  login.mockResolvedValueOnce({ companyId, wpsUserId: 'wps-alice', expiresIn: 1800 });
  const switched = await signIn(second.cookie);
  expect((await me(second.cookie)).statusCode).toBe(401);
  expect((await me(switched.cookie)).json().userId).toBe(alice.userId);
  for (const fields of [{ companyId: 'other', wpsUserId: 'wps-bob' }, { companyId, wpsUserId: 'unknown' }]) {
    login.mockResolvedValueOnce({ ...fields, expiresIn: 900 });
    expect((await redeem(await begin(switched.cookie), randomUUID())).statusCode).toBe(401);
    expect((await me(switched.cookie)).statusCode).toBe(401);
  }
  const third = await signIn();
  profiles.set('wps-bob', { active: false, email: null });
  expect((await redeem(await begin(), randomUUID())).statusCode).toBe(401);
  const db = service.cp.store.database;
  db.run('UPDATE p1_project_members SET version=version+1 WHERE project_id=? AND user_id=?', projectId, bob.userId);
  expect((await me(third.cookie)).statusCode).toBe(401);
  expect(db.all('SELECT * FROM auth_users')).toHaveLength(2);
}, 60_000);

it('keeps the deployed workbench prefix when the host opens a meeting from company login', async () => {
  const base = '/starmeta';
  const { app, send, projectId } = await webFixture(true, base);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  const cookies = await enterpriseSession(app, 'bob', base);
  const result = await app.inject({ url: base + entryPath(projectId), cookies,
    headers: { 'x-forwarded-prefix': '/untrusted' } });
  expect(result.statusCode).toBe(200);
  const destination = new URL(result.json().launch).searchParams.get('url');
  expect(destination).toBe('https://wps.example.test/starmeta/?wps=1#/v3/meetings/' + projectId + '?shell=3');
});

it('grants one host-only transcript after a private reminder, then indexes a single searchable personal note', async () => {
  const { app, service, headers, projectId, signIn, me, login, meeting, meetings, send, pull, hostTranscript, bob: hostUser, alice: otherUser } = await webFixture(true);
  const db = service.cp.store.database;
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(meetings).toHaveBeenCalledWith({ known: [], sinceMs: expect.any(Number) });
  const [notice] = send.mock.calls[0]!;
  expect(notice).toMatchObject({ target: 'user', id: meeting.hostId, text: expect.stringContaining('你主持的会议「导出评审」') });
  expect(notice.text).toContain('仅供你本人检索');
  const confirmation = /确认码为 ([A-F0-9]{8})/u.exec(notice.text)?.[1];
  expect(confirmation).toBeDefined();
  const entry = entryPath(projectId);
  const bob = await enterpriseSession(app, 'bob'), alice = await enterpriseSession(app, 'alice');
  expect((await app.inject(entry)).statusCode).toBe(401);
  expect((await app.inject({ url: entry, cookies: alice })).json()).toEqual({ launch: null });
  expect((await app.inject({ url: entryPath('other'), cookies: bob })).json()).toEqual({ launch: null });
  expect((await app.inject({ url: entry + '&code=ignored', cookies: bob })).statusCode).toBe(400);
  const launch = 'ksoxz://xz.wps.cn/webapp?app_id=app&mode=window&url=' +
    encodeURIComponent('https://wps.example.test/?wps=1#/v3/meetings/' + projectId + '?shell=3');
  for (let read = 0; read < 2; read++) {
    const response = await app.inject({ url: entry, cookies: bob });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.json()).toEqual({ launch });
    expect(response.body).not.toContain(confirmation!);
  }
  expect(login).not.toHaveBeenCalled();
  expect(hostTranscript).not.toHaveBeenCalled();
  const grant = '/rd-api/api/wps/meeting-grant';
  const read = (cookie: string, project = projectId) => app.inject({ url: grant + '?projectId=' + project,
    headers: { host: headers.host, 'x-forwarded-proto': 'https', cookie } });
  const { cookie, code: loginCode } = await signIn();
  expect((await app.inject({ url: entry, headers: { ...headers, cookie } })).json()).toEqual({ launch: null });
  const csrf = (await me(cookie)).json().csrfToken as string;
  const write = (payload: object, overrides: Record<string, string> = {}) => app.inject({ method: 'POST', url: grant, payload,
    headers: { host: headers.host, origin: headers.origin, 'x-forwarded-proto': 'https', cookie, 'x-csrf-token': csrf, ...overrides } });
  const form = { projectId, confirmation, kind: 'minutes', code: randomUUID() };
  expect((await read('')).statusCode).toBe(401);
  const pending = await read(cookie);
  expect(pending.json()).toEqual({ appId: 'app', pending: 1 });
  expect(pending.headers['cache-control']).toContain('no-store');
  expect((await read(cookie, 'other')).json()).toEqual({ appId: 'app', pending: 0 });
  expect((await write(form, { cookie: '' })).statusCode).toBe(401);
  expect((await write(form, { 'x-csrf-token': '' })).statusCode).toBe(403);
  expect((await write(form, { origin: 'https://rd.example.test' })).statusCode).toBe(403);
  expect((await write({ ...form, meetingId: 'other' })).statusCode).toBe(400);
  expect((await write({ ...form, projectId: 'other', code: randomUUID() })).statusCode).toBe(403);
  expect((await write({ ...form, code: loginCode })).statusCode).toBe(401);
  login.mockResolvedValueOnce({ companyId, wpsUserId: 'wps-alice', expiresIn: 600 });
  const other = await signIn();
  expect((await read(other.cookie)).json()).toEqual({ appId: 'app', pending: 0 });
  const otherCsrf = (await me(other.cookie)).json().csrfToken as string;
  expect((await write({ ...form, code: randomUUID() }, { cookie: other.cookie, 'x-csrf-token': otherCsrf })).json()).toMatchObject({ saved: false });
  expect(hostTranscript).not.toHaveBeenCalled();
  expect(searchMeetingKnowledge(db, projectId, '导出超时', hostUser.userId)).toEqual([]);

  hostTranscript.mockResolvedValueOnce({ status: 'pending' });
  const first = await write(form);
  expect(first.json()).toMatchObject({ saved: false, message: expect.stringContaining('同一确认码') });
  expect(first.body).not.toContain(form.code);
  expect((await write(form)).statusCode).toBe(401);
  expect(hostTranscript).toHaveBeenCalledTimes(1);
  expect((await read(cookie)).json().pending).toBe(1);
  const retry = { ...form, kind: 'recordings', code: randomUUID() };
  const done = await write(retry);
  expect(done.json()).toMatchObject({ saved: true, message: expect.stringContaining('已收录到个人纪要') });
  expect(done.headers['cache-control']).toContain('no-store');
  expect(done.body).not.toContain(retry.code);
  expect(hostTranscript).toHaveBeenLastCalledWith({ meetingId: meeting.meetingId, hostId: meeting.hostId,
    endedAt: meeting.endedAt, code: retry.code, kind: 'recordings' });
  expect((await read(cookie)).json().pending).toBe(0);
  expect((await app.inject({ url: entry, cookies: bob })).json()).toEqual({ launch: null });
  expect((await write({ ...form, code: randomUUID() })).json()).toMatchObject({ saved: false });
  expect(hostTranscript).toHaveBeenCalledTimes(2);
  const list = await app.inject({ url: '/rd-api/api/meetings?projectId=' + projectId, headers: { ...headers, cookie } });
  const hidden = await app.inject({ url: '/rd-api/api/meetings?projectId=' + projectId, headers: { ...headers, cookie: other.cookie } });
  expect(hidden.json().notes).toEqual([]);
  expect(searchMeetingKnowledge(db, projectId, '导出超时', otherUser.userId)).toEqual([]);
  const { notes } = list.json();
  expect(notes).toMatchObject([{ projectId, title: meeting.subject, source: 'wps_meeting', knowledgeIndexed: true }]);
  expect(list.body).not.toContain(retry.code);
  expect(searchMeetingKnowledge(db, projectId, '导出超时怎么解决？', hostUser.userId)[0]).toMatchObject({
    documentId: notes[0].id, title: meeting.subject, text: '林岚：需要修复导出超时',
  });
  expect(searchMeetingKnowledge(db, 'other', '导出超时', hostUser.userId)).toEqual([]);
  pull.mockResolvedValueOnce({ companyId, connected: true, message: {
    ...group, companyId, senderId: 'wps-bob', messageId: randomUUID(), sendTime: Math.floor(Date.now() / 1000), text: '导出超时怎么解决？',
  } });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3), { timeout: 10_000 });
  const [answer] = send.mock.calls[1]!;
  expect(answer).toMatchObject({ target: 'user', id: 'wps-bob', text: expect.stringContaining('[纪要1] 导出评审') });
  expect(answer.text).toContain('noteId=' + notes[0].id);
  expect(answer.text).not.toContain(retry.code);
  expect(send.mock.calls[2]![0]).toMatchObject({ target: 'chat', id: group.chatId, text: '已在私聊中回复你的问题。' });
}, 60_000);

it('opens the existing writable databases with pilot workers and does not reply again after process restart', async () => {
  const { server, bridge, pilot, gateway, pull, ack, send } = await fixture();
  const dir = server.dataDir;
  await bridge.stop();
  await server.release();
  const auth = p1AuthConfigFromEnv({
    STARMATE_P1_PUBLIC_ORIGIN: 'https://rd.example.test', STARMATE_P1_OIDC_ISSUER: 'https://id.example.test',
    STARMATE_P1_OIDC_CLIENT_ID: 'test', STARMATE_P1_OIDC_CLIENT_SECRET: randomUUID(),
    STARMATE_P1_CHALLENGE_KEY: randomBytes(32).toString('base64url'), STARMATE_P1_CSRF_KEY: randomBytes(32).toString('base64url'),
  }, 'writable');
  const wps = { companyId, pilot, gateway };
  const message: WpsRobotMessage = { companyId, senderId: 'wps-bob', chatId: 'direct', chatType: 'p2p',
    messageId: 'replayed', sendTime: Math.floor(Date.now() / 1000), text: '启动测试' };
  for (const attempt of [1, 2]) {
    pull.mockResolvedValueOnce({ companyId, connected: true, message });
    const service = openServer(dir, { backgroundTasks: true, p1: createWritableP1(dir, { ...auth, wps }), wpsPilot: wps });
    try {
      await service.ready;
      await expect.poll(() => ack.mock.calls.length, { timeout: 10_000 }).toBe(attempt);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({ target: 'user', id: 'wps-bob', text: expect.stringContaining('启动测试') });
    } finally { await service.release(); }
  }
}, 60_000);

it('enrolls the pair atomically only for verified, unique, matching corporate emails and active WPS identities', async () => {
  const { alice, bob, db, pilot, binding, restart, deliver, profiles, port, run } = await fixture();
  const blocked = async () => {
    await restart();
    expect(await deliver('测试')).toEqual([]);
    expect(binding()).toBeUndefined();
    expect(db.all('SELECT * FROM p1_wps_bindings')).toHaveLength(0);
  };
  db.run('DELETE FROM auth_directory_emails WHERE user_id=?', bob.userId);
  await blocked();
  db.run('INSERT INTO auth_directory_emails VALUES (?,?)', bob.userId, 'bob@example.test');
  db.run('UPDATE auth_directory_emails SET email=? WHERE user_id=?', 'BOB@example.test', alice.userId);
  profiles.get('wps-alice')!.email = 'bob@example.test';
  await blocked();
  profiles.get('wps-alice')!.email = 'alice@example.test';
  db.run('UPDATE auth_directory_emails SET email=? WHERE user_id=?', 'alice@example.test', alice.userId);
  const profile = profiles.get('wps-bob')!;
  profile.active = false;
  await blocked();
  profile.active = true;
  profile.email = 'bob@other.example.test';
  await blocked();
  profile.email = 'BOB@EXAMPLE.TEST';
  await restart();
  expect(await deliver('你好')).toEqual([{ id: 'wps-bob', target: 'user', text: '回复 你好' }]);
  expect(binding()).toBe('ready');
  expect(db.all('SELECT * FROM p1_wps_bindings')).toHaveLength(3);
  expect(await port.catalog('prj_demo')).toEqual([]);
  expect(await port.verify({ kind: 'wps', connectionRef: 'wps-official', projectId: 'prj_demo' },
    new AbortController().signal)).toBeNull();
  expect(port.readBinding(db, { kind: 'wps_member', projectId: pilot.projectId, userId: bob.userId })?.view)
    .toMatchObject({ state: 'verified', wpsUserId: 'wps-bob', tenantId: companyId });
  run.mockImplementationOnce(async ({ emit }) => { profile.active = false; emit('离职后不得发送'); });
  expect(await deliver('回复前离职')).toEqual([]);
  expect(await deliver('离职')).toEqual([]);
  profile.active = true;
  db.run('DELETE FROM auth_directory_emails WHERE user_id=?', bob.userId);
  expect(await deliver('未核验')).toEqual([]);
});

it('expands an existing pilot atomically to four then six without widening the original group', async () => {
  const f = await fixture();
  const { db, pilot, projectId, restart, deliver, profiles, port } = f;
  await f.bridge.poll();
  const original = db.all("SELECT * FROM p1_wps_bindings ORDER BY rowid");
  expect(original).toHaveLength(3);
  pilot.groupMembers = { team: pilot.users.map(user => user.userId) };
  pilot.groups.push('expanded');
  const add = (i: number) => {
    const userId = 'member-' + i, wpsUserId = 'wps-' + i, email = userId + '@example.test';
    db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', userId, 'https://id.example.test', userId, userId);
    db.run('INSERT INTO auth_directory_emails VALUES (?,?)', userId, email);
    profiles.set(wpsUserId, { email, active: true });
    pilot.users.push({ userId, wpsUserId });
  };
  const join = (i: number) => db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,'member')", projectId, 'member-' + i);
  for (const n of [4, 6]) {
    add(n - 1); add(n); join(n - 1);
    const event = { ...group, chatId: 'expanded', senderId: 'wps-' + n };
    await restart();
    expect(await deliver('可以导出吗？', event)).toEqual([]);
    expect(db.all('SELECT * FROM p1_wps_bindings')).toHaveLength(n - 1);
    expect(await deliver('原群仍可用吗？', group)).toHaveLength(2);
    join(n);
    vi.spyOn(f.gateway, 'user').mockRejectedValueOnce(new Error('unavailable'));
    await restart();
    expect(await deliver('原群仍可用吗？', group)).toHaveLength(2);
    expect(db.all('SELECT * FROM p1_wps_bindings')).toHaveLength(n - 1);
    profiles.get(event.senderId)!.active = false;
    await restart();
    expect(await deliver('可以导出吗？', event)).toEqual([]);
    expect(db.all('SELECT * FROM p1_wps_bindings')).toHaveLength(n - 1);
    profiles.get(event.senderId)!.active = true;
    await restart();
    expect(await deliver('可以导出吗？', event)).toHaveLength(2);
    expect(await deliver('可以导出吗？', { ...group, senderId: event.senderId })).toEqual([]);
    expect(db.all('SELECT * FROM p1_wps_bindings')).toHaveLength(n + 1);
  }
  expect(db.all('SELECT * FROM p1_wps_bindings ORDER BY rowid LIMIT 3')).toEqual(original);
  const target = { kind: 'wps_member' as const, projectId, userId: 'member-5' };
  expect(port.writeBinding(db, { target, view: { state: 'disabled', version: 2 } }, 1)).toBe('applied');
  await restart();
  expect(await deliver('可以导出吗？', { ...group, chatId: 'expanded' })).toEqual([]);
  expect(port.readBinding(db, target)?.view.state).toBe('disabled');
  expect(await deliver('原群仍可用吗？', group)).toHaveLength(2);
});

it('requires explicit matching domain and exact external ID when WPS has no email, never overriding a conflicting address', async () => {
  const { pilot, profiles, binding, deliver, restart } = await fixture();
  const profile = profiles.get('wps-bob')!;
  profile.email = null;
  profile.externalIdHash = hash('bob');
  expect(await deliver('未启用外部标识')).toEqual([]);
  pilot.externalIdEmailDomain = 'other.example.test';
  await restart();
  expect(await deliver('域名不匹配')).toEqual([]);
  pilot.externalIdEmailDomain = 'EXAMPLE.TEST';
  profile.externalIdHash = hash('bob2');
  await restart();
  expect(await deliver('用户名不匹配')).toEqual([]);
  expect(binding()).toBeUndefined();
  profile.externalIdHash = hash('bob');
  await restart();
  expect(await deliver('继续')).toEqual([{ id: 'wps-bob', target: 'user', text: '回复 继续' }]);
  profile.email = 'other@example.test';
  expect(await deliver('邮箱冲突')).toEqual([]);
});

it('filters tenant, sender, group and clock, and persists replay protection through restart and uncertain delivery', async () => {
  const f = await fixture();
  const { pull, deliver, restart, send, run, control, options: { chatDb } } = f;
  pull.mockResolvedValueOnce({ connected: true, companyId: 'other', message: null });
  await expect(f.bridge.poll()).rejects.toThrow('wps_tenant_mismatch');
  const now = Math.floor(Date.now() / 1000);
  for (const override of [{ companyId: 'other' }, { senderId: 'outsider' }, { ...group, chatId: 'unlisted' },
    { sendTime: now - 301 }, { sendTime: now + 120 }]) expect(await deliver('忽略', override)).toEqual([]);
  control.paused = true;
  expect(await deliver('已暂停')).toEqual([]);
  control.paused = false;
  expect(run).not.toHaveBeenCalled();
  const event = { messageId: 'msg-1' };
  expect(await deliver('私聊', event)).toHaveLength(1);
  await restart();
  expect(await deliver('私聊', event)).toEqual([]);
  send.mockRejectedValueOnce(new Error('unconfirmed'));
  await deliver('勿重复发送', { messageId: 'msg-2' });
  expect(await deliver('勿重复发送', { messageId: 'msg-2' })).toEqual([]);
  expect(send).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledTimes(2);
  expect(chatDb.all('SELECT status FROM wps_receipts ORDER BY rowid')).toEqual([{ status: 'completed' }, { status: 'delivery_unconfirmed' }]);
  expect(JSON.stringify(chatDb.all('SELECT * FROM wps_receipts'))).not.toMatch(/私聊|勿重复发送|msg-1/u);
});

it('invalidates the previous thread and draft after project removal and readmission, and respects a disabled connection', async () => {
  const { alice, bob, port, db, deliver, path, projectId, run, setRole, restart, tasks, configure } = await fixture();
  await configure();
  await deliver('原对话');
  const token = confirmationCode(await deliver('派活 修复首页'));
  const expectedVersion = (await alice.read(path + '/members')).json().version;
  expect((await alice.write('DELETE', path + '/members/' + bob.userId, { expectedVersion }, 'remove')).statusCode).toBe(200);
  expect(await deliver('移除后')).toEqual([]);
  await setRole('member');
  const reply = await deliver('确认 ' + token);
  expect(tasks()).toHaveLength(0);
  expect(reply[0]?.text).toContain('确认码无效');
  await deliver('重新加入');
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[0]![0].chatId).not.toEqual(run.mock.calls[1]![0].chatId);
  expect(port.writeBinding(db, { target: { kind: 'wps', projectId }, view: { state: 'disabled', version: 2 } }, 1)).toBe('applied');
  await restart();
  expect(await deliver('已停用')).toEqual([]);
});

it('routes shared-app DMs to the owning installation without a second invalid-code reply', async () => {
  const primary = await fixture('primary');
  const secondary = await fixture('secondary');
  expect(await secondary.deliver('普通讨论')).toEqual([]);
  expect(secondary.run).not.toHaveBeenCalled();
  const code = confirmationCode(await primary.deliver('派活 修复按钮'));
  expect(await secondary.deliver('确认 ' + code)).toEqual([]);
  const other = confirmationCode(await secondary.deliver('修复审批卡', group));
  expect(await primary.deliver('取消 ' + other)).toEqual([]);
  expect((await secondary.deliver('取消 ' + other))[0]?.text).toContain('已取消');
  expect((await primary.deliver('取消 ' + code))[0]?.text).toContain('已取消');
  expect(primary.tasks()).toHaveLength(0);
  expect(secondary.tasks()).toHaveLength(0);
});

it('expires without a click, retries only the same message after a failed update, and ignores a late decision', async () => {
  const test = await fixture();
  const code = confirmationCode(await test.deliver('派活 验收自然过期'));
  const id = (await test.send.mock.results[0]!.value).messageId;
  test.options.chatDb.run('UPDATE wps_proposals SET expires_at=0 WHERE code=?', code);
  test.send.mockRejectedValueOnce(new Error('delivery temporarily unavailable'));
  await test.restart();
  await test.bridge.poll();
  await test.restart();
  await test.bridge.poll();
  const updates = test.send.mock.calls.slice(1).map(([body]) => body);
  expect(updates).toHaveLength(2);
  for (const update of updates) {
    expect(update.card).toMatchObject({ updateMessageId: id, actions: [] });
    expect(update.text).toContain('已过期');
    expect(JSON.stringify(update.card?.native)).not.toContain('button');
  }
  await test.restart();
  await test.bridge.poll();
  expect(test.send).toHaveBeenCalledTimes(3);
  const late = await test.deliver('确认 ' + code);
  expect(late[0]?.text).toContain('已过期');
  expect(late[0]?.card).toBeUndefined();
  expect(test.tasks()).toHaveLength(0);
});

it('routes a group draft only to the requester, starts once on private confirmation and notifies the other approver', async () => {
  const { configure, bridge, deliver, send, tasks, options, db, actor, bob, port, projectId } = await fixture();
  await configure();
  const draft = await deliver('修复敏感页面【依赖】', group);
  expect(draft[0]).toMatchObject({ id: 'wps-bob', target: 'user', text: expect.stringContaining('验收条件') });
  expect(draft[1]).toMatchObject({ id: 'team', target: 'chat', text: '请在与星伴的私聊中查看处理结果。' });
  expect(draft[1]?.replyTo).toBeTypeOf('string');
  const firstCardSend = send.mock.calls.find(call => call[0]?.card?.kind === 'approval');
  expect(firstCardSend).toBeDefined();
  const firstCardIndex = send.mock.calls.indexOf(firstCardSend!);
  const firstCardResult = await send.mock.results[firstCardIndex]!.value as { messageId: string };
  const text = '确认 ' + confirmationCode(draft);
  expect((await deliver(text, { senderId: 'wps-alice', chatId: 'other' }))[0]?.text).toContain('确认码无效');
  expect(tasks()).toHaveLength(0);
  expect((await deliver(text, { messageId: 'start' }))[0]?.text).toContain('已创建');
  const update = send.mock.calls.find(call => call[0]?.card?.updateMessageId === firstCardResult.messageId);
  expect(update?.[0]?.card?.native.i18n_items[0]?.value).toMatchObject({ header: { template: 'green' } });
  expect(await deliver(text, { messageId: 'start' })).toEqual([]);
  expect(tasks()).toHaveLength(1);
  const id = tasks()[0]!.id;
  expect(options.store.mustTask(id)).toMatchObject({ project_id: projectId, created_by_user_id: bob.userId });
  await expect.poll(async () => (await bob.read('/sessions/' + id)).json().handling?.kind, { timeout: 45_000 }).toBe('gate');
  const worker = new OutboxWorker(options.store.automation, [bridge.notifications, bridge.reminders]);
  send.mockClear();
  for (let attempt = 0; attempt < 2; attempt++) {
    bridge.notifications.poll();
    await worker.tick(new Date());
  }
  const number = options.store.mustTask(id).public_number;
  expect(send.mock.calls).toEqual([[{ target: 'user', id: 'wps-alice',
    text: number + ' 请审批这项操作\nhttps://rd.example.test/#/v3/w/' + number }]]);
  const manual = new P1AttentionRemind(db, options.access, port, () => new P1Attention(db, options.access));
  expect(manual.remind(actor(bob.userId), id).recipients).toBe(1);
  db.run('DELETE FROM auth_directory_emails WHERE email=?', 'alice@example.test');
  await worker.tick(new Date());
  expect(send).toHaveBeenCalledTimes(1);
  expect(db.get("SELECT state FROM outbox WHERE kind='attention.remind'")).toMatchObject({ state: 'failed_final' });
}, 90_000);

it('syncs an existing group on an idle poll and keeps polling while a single name lookup is in flight', async () => {
  const { db, port, pilot, gateway, conversation, send, options, alice, projectId, control } = await fixture();
  const rounds = new ReadOnlyRounds(options.store, { run: async () => undefined }, true, () => undefined);
  const groups = new WpsGroupBridge({ ...options, db, rounds, pilot, companyId });
  const at = new Date().toISOString(), users = pilot.users.map(u => u.userId);
  db.run('INSERT INTO chat_groups(id,project_id,name,created_by,created_at,updated_at,request_id,input_hash) VALUES(?,?,?,?,?,?,?,?)',
    'bound', projectId, '原群名', alice.userId, at, at, 'seed', hash('seed'));
  for (const id of users) db.run("INSERT INTO chat_group_members VALUES('bound','user',?)", id);
  db.run('INSERT INTO wps_group_bindings(chat_id,company_id,project_id,group_id,users_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
    group.chatId, companyId, projectId, 'bound', JSON.stringify(users), at, at);
  let finish!: (title: { name: string }) => void;
  const pending = new Promise<{ name: string }>(resolve => { finish = resolve; });
  const groupName = vi.fn(() => pending);
  const enabled = new WpsPilotBridge({ db, chatDb: options.chatDb, companyId, port, conversation, groups, pilot,
    gateway: { ...gateway, groupName }, paused: () => control.paused, origin: 'https://rd.example.test' });
  cleanup.push(() => enabled.stop());
  control.paused = true;
  await enabled.poll();
  expect(groupName).not.toHaveBeenCalled();
  control.paused = false;
  await enabled.poll();
  await enabled.poll();
  expect(groupName).toHaveBeenCalledWith({ chatId: group.chatId });
  finish({ name: '新版体验组' });
  await vi.waitFor(() => expect(db.get('SELECT name FROM chat_groups')).toEqual({ name: '新版体验组' }));
  await enabled.poll();
  expect(groupName).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
});

it('discovers on both workbenches, sends a single host prompt and routes recovery to the requested installation', async () => {
  const primary = await fixture('primary', true), secondary = await fixture('secondary', true);
  for (const app of [primary, secondary]) {
    app.meetings.mockResolvedValue({ meetings: [{ meetingId: 'm1', hostId: 'wps-bob', subject: '导出评审',
      endedAt: Math.floor(Date.now() / 1000) + 5, resource: { kind: 'minutes', id: 'r' } }] });
    await app.bridge.poll();
    await vi.waitFor(() => expect(app.minutes!.knownMeetings()).toEqual(['m1']));
  }
  expect(primary.send).toHaveBeenCalledTimes(1);
  expect(secondary.send).not.toHaveBeenCalled();
  expect(await secondary.deliver('待确认会议')).toEqual([]);
  expect(await primary.deliver('预发待确认会议')).toEqual([]);
  const saved = await secondary.deliver('预发待确认会议');
  expect(saved[0]?.text).toContain('/#/v3/meetings/' + secondary.projectId);
  expect(await primary.deliver('取消 ' + confirmationCode(saved))).toEqual([]);
  expect((await primary.deliver('待确认会议'))[0]?.text).toContain('/#/v3/meetings/' + primary.projectId);
});

it('privately tells only the verified host about a finished meeting, and only when meetings are enabled', async () => {
  const { bridge, db, port, pilot, gateway, conversation, meetings, send, options: { chatDb, store, access }, profiles } = await fixture();
  await bridge.poll();
  await bridge.stop();
  expect(meetings).not.toHaveBeenCalled();
  const notes = new MeetingNotes(store, new ReadOnlyRounds(store, { run: async () => undefined }, true, () => undefined));
  const minutes = new WpsMinutes({ chatDb, store, notes, access, gateway, pilot });
  const base = { subject: '导出评审', endedAt: Math.floor(Date.now() / 1000) + 5, resource: { kind: 'minutes' as const, id: 'r' } };
  meetings.mockResolvedValue({ meetings: [{ ...base, meetingId: 'm1', hostId: 'wps-bob' }, { ...base, meetingId: 'm2', hostId: 'wps-alice' }] });
  profiles.set('wps-alice', { active: false, email: null });
  const enabled = new WpsPilotBridge({ db, chatDb, companyId, port, conversation, pilot, gateway, minutes, meetings: true,
    paused: () => false, origin: 'https://rd.example.test' });
  cleanup.push(() => enabled.stop());
  await enabled.poll();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenCalledWith({ target: 'user', id: 'wps-bob', text: expect.stringContaining('你主持的会议「导出评审」'),
    meetingCard:expect.objectContaining({state:'pending',subject:base.subject,endedAt:base.endedAt*1000,code:expect.stringMatching(/^[A-F0-9]{8}$/)}) });
  expect(minutes.knownMeetings()).toEqual(['m1']);
  // 没有人再操作时，轮询也会清除过期草稿，网关不可用时同样清除。
  chatDb.run('UPDATE wps_minutes SET expires_at=?', Date.now() - 1000);
  vi.mocked(gateway.pull).mockRejectedValueOnce(new Error('offline'));
  await expect(enabled.poll()).rejects.toThrow('offline');
  expect(chatDb.get('SELECT body,preview,state FROM wps_minutes')).toEqual({ body: null, preview: '', state: 'expired' });
  const original=(await send.mock.results[0]!.value).messageId;
  const clock=vi.spyOn(Date,'now');
  const now=Date.now();
  try {
    send.mockRejectedValueOnce(new Error('offline'));
    for(const offset of [31000,62000,93000]) {
      clock.mockReturnValue(now+offset);
      await enabled.poll();
    }
    const retry={id:'wps-bob',target:'user',meetingCard:{state:'expired',messageId:original}};
    expect(send.mock.calls.slice(1).map(([item])=>item)).toMatchObject([retry,retry]);
    expect(minutes.cardUpdates()).toEqual([]);
  } finally { clock.mockRestore(); }
  expect(meetings).toHaveBeenCalledTimes(1);
});

it('delivers only an assigned action, reminds once per deadline and requires host acceptance', async () => {
  const { app, service, headers, projectId, signIn, login, me, alice, send, profiles } = await webFixture();
  const host = (await signIn()).cookie;
  login.mockResolvedValueOnce({ companyId, wpsUserId: 'wps-alice', expiresIn: 600 });
  const owner = (await signIn()).cookie;
  const execute = async (cookie: string, path: string, payload: object) => app.inject({
    method: 'POST', url: '/rd-api/api/meetings' + path, payload,
    headers: { ...headers, cookie, 'x-csrf-token': (await me(cookie)).json().csrfToken, 'idempotency-key': randomUUID() },
  });
  const list = async (cookie: string) => (await app.inject({ url: '/rd-api/api/meetings?projectId=' + projectId, headers: { ...headers, cookie } })).json();
  const note = await execute(host, '', { projectId, title: '私人标题', text: '仅主持人可见的背景。需要检查导出。', requestId: randomUUID() });
  expect(note.statusCode, note.body).toBe(201);
  const action = note.json().actions[0];
  const edit = (cookie: string, expectedVersion: number, follow: object) => execute(cookie, '/actions/' + action.id, { expectedVersion, follow });
  const tick = async (offset = 0) => service.scheduler.tick(new Date(Date.now() + offset));
  const deadline = new Date(Date.now() + 120_000).toISOString();
  const assignment = { op: 'assign', userId: alice.userId, deadline };
  expect((await edit(host, 1, { ...assignment, userId: 'unknown' })).statusCode).toBe(403);
  expect((await edit(host, 1, assignment)).json()).toMatchObject({ tracking: { phase: 'offered' } });
  const inbox = await list(owner);
  expect(inbox.notes).toEqual([]);
  expect(inbox.assigned).toMatchObject([{ id: action.id, text: '需要检查导出' }]);
  expect(JSON.stringify(inbox)).not.toMatch(/私人标题|仅主持人可见/);
  await tick();
  expect(send.mock.calls[0]?.[0]).toMatchObject({ target: 'user', id: 'wps-alice', text: expect.stringContaining('请认领') });
  expect(send.mock.calls[0]?.[0].text).not.toMatch(/私人标题|仅主持人可见|noteId/);
  expect((await edit(host, 2, { op: 'claim' })).statusCode).toBe(403);
  expect((await edit(owner, 2, { op: 'claim' })).statusCode).toBe(200);
  expect((await edit(owner, 2, { op: 'claim' })).statusCode).toBe(409);
  await tick();
  expect(send.mock.calls.at(-1)?.[0].id).toBe('wps-bob');
  await tick(70_000);
  await tick(80_000);
  await tick(160_000);
  await tick(90_000_000);
  const output = () => send.mock.calls.map(([m]) => m.text);
  for (const label of ['即将到期','已逾期','逾期未完成']) expect(output().filter(t => t.includes(label))).toHaveLength(1);
  expect((await edit(owner, 3, { op: 'reschedule', deadline: new Date(Date.now() + 300_000).toISOString() })).statusCode).toBe(200);
  await tick(400_000);
  expect(output().filter(t => t.includes('已逾期'))).toHaveLength(2);
  expect((await edit(owner, 4, { op: 'submit', evidence: '验收编号 99' })).statusCode).toBe(200);
  expect((await edit(owner, 5, { op: 'accept' })).statusCode).toBe(403);
  expect((await edit(host, 5, { op: 'return', reason: '请补日志' })).statusCode).toBe(200);
  await tick(500_000);
  expect(output().filter(t => t.includes('已逾期'))).toHaveLength(2);
  expect((await edit(owner, 6, { op: 'submit', evidence: '补充日志 99' })).statusCode).toBe(200);
  expect((await edit(host, 7, { op: 'accept' })).json()).toMatchObject({ state: 'done', tracking: { phase: 'accepted' } });
  profiles.delete('wps-alice');
  const before = output().length;
  await tick(100_000_000);
  expect(output()).toHaveLength(before);
  expect((await list(host)).notes[0].actions[0].tracking.delivery).toBe('pending');
  profiles.set('wps-alice', { active: false, email: null });
  await tick(200_000_000);
  expect(output()).toHaveLength(before);
  expect((await list(host)).notes[0].actions[0].tracking.delivery).toBe('failed');
}, 60_000);

it('uses a verified group, not personal OAuth or project membership alone, and rechecks access after history', async () => {
  const {bridge,db,bob,alice,pilot,gateway,actor,profiles,projectId,control,send} = await fixture('secondary');
  db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)','third',issuer,'third','third');
  db.run('INSERT INTO auth_directory_emails VALUES (?,?)','third','third@example.test');
  db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,'member')",projectId,'third');
  profiles.set('wps-third',{email:'third@example.test', active:true});
  pilot.users.push({userId:'third',wpsUserId:'wps-third'});
  pilot.groupMembers = {team:[bob.userId,alice.userId], hidden:[alice.userId,'third']};
  pilot.groups.push('hidden');
  await bridge.poll();
  const name = gateway.groupName = vi.fn<NonNullable<WpsTransport['groupName']>>(async ({chatId}) =>
    ({name:chatId === 'team' ? '联调群' : '保密群'}));
  const history = gateway.history = vi.fn<WpsTransport['history']>(async ({since}) => ({messages:[
    {text:'自己消息',senderId:'wps-bob',at:since+1}, {text:'其他成员',senderId:'wps-alice',at:since+2},
    {text:'不属于本群',senderId:'wps-third',at:since+3},
  ]}));
  const caller=actor(bob.userId);
  const ok = () => true;
  const q = {kind:'messages' as const, group:'联调群',from:'2025-01-01',to:'2025-01-01'};
  const list = await bridge.groupHistory(caller,{kind:'groups'},ok);
  expect(list?.data).toMatchObject({groups:[{name:'联调群'}]});
  expect(name).toHaveBeenCalledExactlyOnceWith({chatId:'team'});
  const other = await bridge.groupHistory(actor(alice.userId),{kind:'groups'},ok);
  const key = (other?.data as {groups:{key:string}[]}).groups[0]!.key;
  for (const group of ['保密群','team','联调',key]) expect(await bridge.groupHistory(caller,{...q,group},ok)).toBeUndefined();
  expect(await bridge.groupHistory({...caller,issuer:'wrong'},q,ok)).toBeUndefined();
  expect(await bridge.groupHistory(caller,q,()=>false)).toBeUndefined();
  profiles.get('wps-bob')!.active = false;
  expect(await bridge.groupHistory(caller,q,ok)).toBeUndefined();
  profiles.get('wps-bob')!.active = true;
  expect(history).not.toHaveBeenCalled();
  const result = await bridge.groupHistory(caller,q,ok);
  expect(history).toHaveBeenCalledExactlyOnceWith({chatId:'team',since:1735660800,until:1735747199});
  expect(result?.data).toMatchObject({returned:2,mine:1,messages:[{text:'自己消息'},{text:'其他成员'}]});
  expect(JSON.stringify(result)).not.toMatch(/wps-bob|不属于本群|保密群/);
  name.mockResolvedValueOnce({name:'联调群'}).mockResolvedValueOnce({name:'联调群'});
  expect(await bridge.groupHistory(actor(alice.userId),q,ok)).toBeUndefined();
  expect(history).toHaveBeenCalledTimes(1);
  history.mockImplementationOnce(async () => { control.paused=true; return {messages:[{senderId:'wps-bob',at:1735660900,text:'已撤权'}]}; });
  expect(await bridge.groupHistory(caller,q,ok)).toBeUndefined();
  expect(result?.active()).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

async function slowMeeting() {
  const app = await fixture('primary', true);
  app.meetings.mockResolvedValue({ meetings: [{ meetingId: 'slow', hostId: 'wps-bob', subject: '导出评审',
    endedAt: Math.floor(Date.now() / 1000) + 5, resource: { kind: 'minutes', id: 'r' } }] });
  await app.bridge.poll();
  await vi.waitFor(() => expect(app.send).toHaveBeenCalledTimes(1));
  const card = app.send.mock.calls[0]![0].meetingCard;
  if (card?.state !== 'pending') throw new Error('missing meeting prompt');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const transcript = app.gateway.transcript = vi.fn<WpsTransport['transcript']>(async () => {
    await gate;
    return { text: '决定保留导出记录。', truncated: false };
  });
  const confirm = () => app.deliver('确认 ' + card.code, { messageId: 'slow-confirm' });
  const received = confirm();
  try {
    await vi.waitFor(() => expect(app.ack).toHaveBeenCalledWith({ chatId: 'direct', messageId: 'slow-confirm' }));
    expect(await received).toEqual([]);
    expect(transcript).toHaveBeenCalledTimes(1);
  } catch (error) {
    release();
    await received;
    throw error;
  }
  return { app, confirm, release, transcript };
}

it('acknowledges a private meeting confirmation before transcription and handles other messages exactly once', async () => {
  const { app, confirm, release, transcript } = await slowMeeting();
  const { options: { chatDb } } = app;
  try {
    expect(chatDb.get('SELECT status FROM wps_receipts')).toEqual({ status: 'processing' });
    expect(await confirm()).toEqual([]);
    expect(await app.deliver('你好', { senderId: 'wps-alice', chatId: 'other' }))
      .toEqual([{ id: 'wps-alice', target: 'user', text: '回复 你好' }]);
    expect(app.db.get('SELECT 1 FROM meeting_notes')).toBeUndefined();
  } finally { release(); }
  await vi.waitFor(() => expect(app.send).toHaveBeenCalledTimes(3));
  expect(app.send.mock.calls[2]![0]).toMatchObject({ id: 'wps-bob', target: 'user', text: expect.stringContaining('导出评审') });
  expect(await confirm()).toEqual([]);
  expect(transcript).toHaveBeenCalledTimes(1);
  expect(app.db.all('SELECT title FROM meeting_notes')).toEqual([{ title: '导出评审' }]);
  expect(chatDb.all('SELECT status FROM wps_receipts')).toEqual([{ status: 'completed' }, { status: 'completed' }]);
});

it.each(['revoke', 'stop'])('does not save or send a pending private summary after %s', async action => {
  const { app, release } = await slowMeeting();
  let stopping: Promise<void> | undefined;
  try {
    if (action === 'revoke') await app.setRole('viewer');
    else {
      let stopped = false;
      stopping = app.bridge.stop().then(() => { stopped = true; });
      await new Promise(resolve => setImmediate(resolve));
      expect(stopped).toBe(false);
    }
  } finally { release(); }
  await stopping;
  await vi.waitFor(() => expect(app.options.chatDb.get('SELECT status FROM wps_receipts')).toEqual({ status: 'revoked' }));
  expect(app.send).toHaveBeenCalledTimes(1);
  expect(app.db.get('SELECT 1 FROM meeting_notes')).toBeUndefined();
});
