import { expect, it } from 'vitest';
import { removeTestDir } from './helpers';
import { issuer, openPair } from './p1-pair';

async function arrange(pair: ReturnType<typeof openPair>) {
  const { server, signIn } = pair;
  await server.ready;
  const alice = await signIn('alice'), bob = await signIn('bob'), mallory = await signIn('mallory');
  const projectId = (await alice.write('POST', '/projects', { requestId: 'p', name: '项目讨论', codeHostKind: 'fake',
    repoPath: server.cp.store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'p')).json().project.id;
  const members = '/projects/' + projectId + '/members';
  const invitees = '/groups/invitees?projectId=' + projectId;
  const set = async (userId: string, role?: 'member' | 'viewer') => {
    const { version } = (await alice.read(members)).json();
    const r = await alice.write(role ? 'PUT' : 'DELETE', members + '/' + userId,
      { expectedVersion: version, ...(role ? { role } : {}) }, 'change-' + version);
    expect(r.statusCode, r.body).toBe(200);
  };
  await set(bob.userId, 'member');
  return { alice, bob, mallory, projectId, members, invitees, set };
}

it('lets regular members invite their project colleagues without returning admin, issuer or role fields', async () => {
  const pair = openPair();
  try {
    const { alice, bob, mallory, projectId, members, invitees, set } = await arrange(pair);
    expect((await bob.read(members)).statusCode).toBe(403);
    expect((await mallory.read(invitees)).statusCode).toBe(404);
    expect((await bob.read(invitees + '&role=owner')).statusCode).toBe(400);
    expect((await bob.read(invitees + '&query=%25')).json().members).toEqual([]);
    const options = await bob.read(invitees + '&query=LI');
    expect(options.headers['cache-control']).toBe('private, no-store');
    expect(options.json()).toEqual({ projectId, more: false, members: [{ userId: alice.userId, displayName: 'alice' }] });
    const body = { requestId: 'new', name: '项目讨论组', employeeIds: [], projectId };
    expect((await bob.write('POST', '/groups', { ...body, userIds: [mallory.userId] }, 'out')).statusCode).toBe(404);
    await set(mallory.userId, 'viewer');
    expect((await mallory.read(invitees)).statusCode).toBe(403);
    const result = await bob.write('POST', '/groups', { ...body, userIds: [alice.userId] }, 'new');
    expect(result.statusCode, result.body).toBe(201);
    const path = '/groups/' + result.json().id;
    const seen = await alice.read(path);
    expect(seen.headers['cache-control']).toBe('private, no-store');
    expect(seen.json().people).toEqual([{ userId: bob.userId, displayName: 'bob' }, { userId: alice.userId, displayName: 'alice' }]);
    expect((await mallory.read(path)).statusCode).toBe(404);
    expect((await alice.write('PATCH', path, { name: '改名', expectedVersion: 1 }, 'rename')).statusCode).toBe(403);
    expect((await bob.read(members)).statusCode).toBe(403);
  } finally { await pair.server.release(); removeTestDir(pair.dir); }
});

it('requires a new invitation when a removed user rejoins and invalidates stale group writes', async () => {
  const pair = openPair();
  try {
    const { alice, bob, projectId, invitees, set } = await arrange(pair);
    const body = { requestId: 'join', name: '项目讨论组', employeeIds: [], projectId, userIds: [bob.userId] };
    const group = (await alice.write('POST', '/groups', body, 'join')).json();
    const path = '/groups/' + group.id;
    expect((await bob.read(path)).statusCode).toBe(200);
    await set(bob.userId);
    expect((await bob.read(invitees)).statusCode).toBe(404);
    expect((await alice.read(invitees)).json().members).toEqual([]);
    await set(bob.userId, 'member');
    expect((await bob.read(invitees)).statusCode).toBe(200);
    expect((await bob.read(path)).statusCode).toBe(404);
    expect((await bob.read(path + '/messages')).statusCode).toBe(404);
    const live = (await alice.read(path)).json();
    expect(live.userIds).toEqual([alice.userId]);
    expect(live.version).toBe(group.version + 1);
    const invite = (expectedVersion: number) => alice.write('PATCH', path, { userIds: [bob.userId], expectedVersion }, 'rejoin-' + expectedVersion);
    expect((await invite(group.version)).statusCode).toBe(409);
    expect((await bob.read(path)).statusCode).toBe(404);
    expect((await invite(live.version)).statusCode).toBe(200);
    expect((await bob.read(path)).statusCode).toBe(200);
  } finally { await pair.server.release(); removeTestDir(pair.dir); }
});
