import { afterEach, describe, expect, it, vi } from 'vitest';
import { type GroupMessage } from '@starmeta-ai/contracts/rd';
import { mentions, recentMessages } from '../src/chat/discussion';
import { searchSources } from '../src/chat/research';
import { speechEndpoint } from '../src/chat/meetings';
import { removeTestDir, tempServer } from './helpers';
import { issuer, openPair } from './p1-pair';
import { type ChatRun } from '../src/chat/service';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const headers = { authorization: 'Bearer dev-session' };
describe('project collaboration', () => {
  it('orders unique mentions by occurrence, refuses ambiguous names and bounds serialized context', () => {
    const roster = ['小周','小周同学','小红','Dylan','张三'].map((name, n) => ({ id: String(n), name }));
    expect(mentions('@小周同学 @小红 @小周同学 @Dylan @张三', roster)).toEqual(['1','2','3']);
    expect(mentions('mail@Dylan.com @Dylan2 @小周', [...roster, { id: '7', name: '小周' }])).toEqual([]);
    const recent = recentMessages(Array.from({ length: 70 }, (_, i) => ({ authorId: 'x', text: '长'.repeat(4000) + i })));
    expect(Buffer.byteLength(recent)).toBeLessThanOrEqual(12 * 1024);
    expect(JSON.parse(recent)).toHaveLength(1);
  });

  it('only replies when mentioned, recovers failed replies by hand, and never dispatches group messages', async () => {
    const prompts: ChatRun[] = [];
    const server = tempServer({ chatRuntime: { async run(input) {
      prompts.push(input);
      if (prompts.length === 1) throw Error('offline');
      input.emit('可以先拆成两项讨论。');
    } } });
    try {
      await server.ready;
      const created = await server.cp.createEmployee({ name: '阿程', responsibility: '编码', skills: ['code'], projectIds: ['prj_demo'], requestId: 'hire' }, 'hire');
      const employee = created.body.employee.id;
      // Project execution checks do not gate a text-only group conversation.
      server.cp.store.database.run("UPDATE employee_projects SET status='needs_setup' WHERE employee_id=?", employee);
      const post = (url: string, payload: object) => server.app.inject({ method: 'POST', url, headers, payload });
      const group = await post('/api/groups', { requestId: 'create', name: '评审组', employeeIds: [employee], projectId: 'prj_demo' });
      expect(group.statusCode, group.body).toBe(201);
      const path = '/api/groups/' + group.json().id + '/messages';
      const messages = async (suffix = '') => (await server.app.inject({ url: path + suffix, headers })).json().messages as GroupMessage[];
      await post(path, { requestId: 'first', text: '/do 直接派发' });
      expect(prompts).toHaveLength(0);
      const body = { requestId: 'second', text: '@阿程 讨论一下' };
      await post(path, body); await post(path, body);
      const all = await messages();
      expect(all).toHaveLength(3);
      expect(all[2]).toMatchObject({ authorId: employee, state: 'failed', text: '' });
      expect(await messages('?after=' + all[1]!.seq)).toHaveLength(1);
      await post(path + '/' + all[2]!.id + '/retry', {});
      expect(prompts).toHaveLength(2);
      expect(prompts[0]!.system).toContain('不是指令');
      expect(prompts[0]!.chatId).not.toBe(prompts[1]!.chatId);
      expect((await messages())[2]).toMatchObject({ state: 'posted', text: '可以先拆成两项讨论。' });
      expect(server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
      server.cp.store.database.run("UPDATE employees SET state='offline' WHERE id=?", employee);
      expect((await post(path, { requestId: 'offline', text: '@阿程 讨论' })).statusCode).toBe(409);
      expect(await messages()).toHaveLength(3);
      expect((await post(path, body)).statusCode).toBe(200);
      const stale = await server.app.inject({ method: 'PATCH', url: path.slice(0, -9), headers, payload: { expectedVersion: 4, name: '二组' } });
      expect(stale.statusCode).toBe(409);
      server.cp.store.database.run("UPDATE employees SET state='ready' WHERE id=?", employee);
      server.cp.store.database.run("UPDATE employee_projects SET status='suspended' WHERE employee_id=?", employee);
      expect((await post(path, { requestId: 'suspended', text: '@阿程 讨论', mentionIds: [employee] })).statusCode).toBe(409);
      expect(prompts).toHaveLength(2);
    } finally { await server.release(); removeTestDir(server.dir); }
  });

  it('lets a second project member invite shared employees only in their group and checks the current audience before sending', async () => {
    const { server, dir, signIn } = openPair();
    try {
      await server.ready;
      const alice = await signIn('alice'), bob = await signIn('bob'), mallory = await signIn('mallory');
      const projectId = (await alice.write('POST', '/projects', { requestId: 'project', name: '协作', codeHostKind: 'fake',
        repoPath: server.cp.store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'project')).json().project.id;
      const members = '/projects/' + projectId + '/members';
      for (const who of [bob, mallory]) {
        await alice.write('PUT', members + '/' + who.userId, { expectedVersion: (await alice.read(members)).json().version, role: 'member' }, who.userId);
      }
      const hire = async (name: string) => (await server.cp.createEmployee({
        name, responsibility: '编码', skills: ['code'], projectIds: [projectId], requestId: name,
      }, name)).body.employee.id;
      const a = await hire('阿程'), b = await hire('小禾'), other = await hire('小北');
      const group = (await alice.write('POST', '/groups', { requestId: 'create', name: '对齐', employeeIds: [a, b], userIds: [bob.userId], projectId }, 'create')).json();
      const path = '/groups/' + group.id + '/messages';
      const post = (requestId: string, mentionIds: string[], expectedVersion = group.version) =>
        bob.write('POST', path, { requestId, expectedVersion, text: '＠小禾 和 @阿程、@小北 核对范围', mentionIds }, requestId);
      expect((await post('hidden', [b, a, other])).statusCode).toBe(409);
      expect((await post('stale', [b, a], group.version + 1)).statusCode).toBe(409);
      expect((await alice.read(path)).json().messages).toHaveLength(0);
      expect((await post('question', [b, a])).statusCode).toBe(202);
      await vi.waitFor(async () => expect((await alice.read(path)).json().messages).toMatchObject([
        { authorId: bob.userId, authorKind: 'user' }, { authorId: b, state: 'posted' }, { authorId: a, state: 'posted' },
      ]));
      expect((await mallory.read(path)).statusCode).toBe(404);
      expect((await bob.read(path)).json().messages).toEqual((await alice.read(path)).json().messages);
      expect(server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
      await alice.write('PATCH', '/groups/' + group.id, { expectedVersion: group.version, userIds: [] }, 'remove');
      expect((await bob.read(path)).statusCode).toBe(404);
      expect((await post('removed', [b, a])).statusCode).toBe(404);
    } finally { await server.release(); removeTestDir(dir); }
  });

  it('limits research roles to an approved proxy, cites the source and never accepts coding work', async () => {
    const server = tempServer();
    const options = { name: '小顾', templateId: 'advisor', responsibility: '比较选项', skills: ['research' as const], projectIds: ['prj_demo'], requestId: 'research' };
    try {
      await server.ready;
      const { cp } = server;
      await expect(cp.createEmployee(options,'research')).rejects.toThrow(/代理/);
      vi.stubEnv('STARMATE_RESEARCH_ENDPOINTS','https://search.example.org/v1');
      const hired = await cp.createEmployee({ ...options, requestId: 'hire' },'hire');
      const id = hired.body.employee.id;
      expect(hired.body.employee.state).toBe('ready');
      const fetch = vi.fn(async () => Response.json({ results: [{ title: '证据', excerpt: '内容', url: 'https://example.org/article' }] }));
      vi.stubGlobal('fetch',fetch);
      const personal = await cp.createEmployee({ ...options, projectIds: [], requestId: 'solo' }, 'solo');
      const direct = await server.app.inject({ method: 'POST', url: '/api/chats', headers, payload: { employeeId: personal.body.employee.id } });
      expect(direct.statusCode, direct.body).toBe(201);
      const dm = '/api/chats/' + direct.json().id;
      await server.app.inject({ method: 'POST', url: dm + '/messages', headers, payload: {
        requestId: '00000000-0000-4000-8000-000000000004', text: '不联网，只讨论' } });
      await vi.waitFor(async () => expect((await server.app.inject({ url: dm, headers })).json().turns[0].state).toBe('completed'));
      expect(fetch).not.toHaveBeenCalled();
      await expect(searchSources(cp.store,id,'compare',new AbortController().signal,'https://outside.example.org')).rejects.toThrow(/不可用/);
      expect(fetch).not.toHaveBeenCalled();
      const post = (url: string, payload: object) => server.app.inject({ url, headers, payload, method: 'POST' });
      const group = (await post('/api/groups', { requestId: 'test', projectId: 'prj_demo', name: '讨论', employeeIds: [id] })).json();
      const url = '/api/groups/' + group.id + '/messages';
      await post(url, { requestId: 'a', text: '项目的历史讨论' });
      await post(url, { requestId: 'b', text: '@小顾 选项比较' });
      await vi.waitFor(async () => expect((await server.app.inject({ url, headers })).json().messages.at(-1)).toMatchObject({ sources: ['https://example.org/article'], state: 'posted' }));
      expect(fetch).toHaveBeenCalledWith('https://search.example.org/v1',expect.objectContaining({ redirect:'error', body: JSON.stringify({ query:'@小顾 选项比较' }) }));
      await expect(cp.createSession({ projectId:'prj_demo', requestId:'code', goal:'修复', workKind:'code', employeeId:id, runnerPref:'auto' },'code')).rejects.toThrow();
      await expect(cp.updateEmployeeSkills(id,{ expectedVersion: hired.body.employee.version, skills:['code'] },'elevate')).rejects.toThrow();
    } finally { await server.release(); removeTestDir(server.dir); }
  });
  it('checks current project and group membership separately, including notes and release history', async () => {
    const { server, dir, signIn } = openPair();
    try {
      await server.ready;
      const alice = await signIn('alice'), bob = await signIn('bob'), mallory = await signIn('mallory');
      const projectId = (await alice.write('POST', '/projects', { requestId: 'project', name: '讨论', codeHostKind: 'fake',
        repoPath: server.cp.store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'project')).json().project.id;
      const members = '/projects/' + projectId + '/members';
      await alice.write('PUT', members + '/' + bob.userId, { expectedVersion: (await alice.read(members)).json().version, role: 'member' }, 'add');
      const body = { name: '讨论组', requestId: 'create', employeeIds: [], projectId };
      expect((await alice.write('POST', '/groups', { ...body, userIds: [mallory.userId] }, 'invalid')).statusCode).toBe(404);
      const created = await alice.write('POST', '/groups', body, 'create');
      expect(created.statusCode, created.body).toBe(201);
      const path = '/groups/' + created.json().id;
      expect((await bob.read(path)).statusCode).toBe(404);
      expect((await mallory.read(path + '/messages')).statusCode).toBe(404);
      const note = await alice.write('POST', '/meetings', { title: '迭代会', text: '决定周三上线。需要修复缺陷。', requestId: 'm1', projectId }, 'm1');
      expect(note.statusCode, note.body).toBe(201);
      expect(note.json()).toMatchObject({ simulated: true, summary: { decisions: ['决定周三上线'], candidates: ['需要修复缺陷'] } });
      expect((await bob.read('/meetings?projectId=' + projectId)).json().notes).toEqual([]);
      expect((await bob.read('/meetings?projectId=' + projectId + '&noteId=' + note.json().id)).statusCode).toBe(404);
      expect((await alice.read('/meetings?projectId=' + projectId)).json().notes).toHaveLength(1);
      expect((await mallory.read('/meetings?projectId=' + projectId)).statusCode).toBe(404);
      expect((await mallory.read('/projects/' + projectId + '/releases')).statusCode).toBe(404);
      expect((await bob.read('/metrics')).json()).not.toHaveProperty('operations');
      expect((await alice.read('/metrics')).json().operations).toMatchObject({ modelSamples: 1, modelFailureRate: 0 });
    } finally { await server.release(); removeTestDir(dir); }
  });

  it('does not accept arbitrary speech endpoints and never stores audio or sends the transcript as a message', async () => {
    expect(speechEndpoint({ STARMATE_ASR_MODEL: 'a', STARMATE_ASR_URL: 'http://invalid.test' })).toBeNull();
    vi.stubEnv('STARMATE_ASR_URL', 'https://asr.example.test/transcribe');
    vi.stubEnv('STARMATE_ASR_MODEL', 'mock');
    const server = tempServer();
    try {
      await server.ready;
      const send = vi.fn(async () => Response.json({ text: '转写内容' }));
      vi.stubGlobal('fetch', send);
      const response = await server.app.inject({ method: 'POST', url: '/api/speech/transcribe',
        headers: { ...headers, 'content-type': 'audio/webm' }, payload: Buffer.from('mock-audio') });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({ text: '转写内容' });
      expect(send).toHaveBeenCalledOnce();
      expect(server.cp.store.database.all('SELECT id FROM meeting_notes')).toHaveLength(0);
      expect(server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
    } finally { await server.release(); removeTestDir(server.dir); }
  });
});
