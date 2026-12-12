import { expect, it } from 'vitest';
import { issuer, openPair } from './p1-pair';
import { removeTestDir } from './helpers';

it('denies outsiders and prevents a viewer from dispatching a generated card or using the legacy derive route', async () => {
  const { server, dir, signIn } = openPair();
  try {
    await server.ready;
    const owner = await signIn('alice'), viewer = await signIn('bob'), other = await signIn('mallory');
    const project = await owner.write('POST', '/projects', { requestId: 'p', name: '只读项目', codeHostKind: 'fake',
      repoPath: server.cp.store.mustProject('prj_demo').repo_path, firstOwner: { issuer, sub: 'alice' } }, 'p');
    const projectId = project.json().project.id;
    const url = '/projects/' + projectId + '/members';
    const version = (await owner.read(url)).json().version;
    expect((await owner.write('PUT', url + '/' + viewer.userId, { role: 'viewer', expectedVersion: version }, 'add')).statusCode).toBe(200);
    expect((await other.write('POST', '/chats', { projectId }, 'not-member')).statusCode).toBe(404);
    const chat = await viewer.write('POST', '/chats', { projectId }, 'chat');
    const path = '/chats/' + chat.json().id + '/task-card';
    const body = { text: '修复页面', requestId: 'request' };
    const generated = await viewer.write('POST', path, body, 'generate');
    expect(generated.statusCode, generated.body).toBe(202);
    expect((await viewer.read(path)).json().id).toBe(generated.json().id);
    expect((await other.read(path)).statusCode).toBe(404);
    expect((await other.write('POST', path, body, 'other')).statusCode).toBe(404);
    const edit = path + '/' + generated.json().id + '/adjust';
    const change = { expectedVersion: 1, acceptance: ['退款 500 分'], diffOnly: true };
    expect((await owner.write('POST', edit, change, 'edit-owner')).statusCode).toBe(404);
    expect((await other.write('POST', edit, change, 'edit-other')).statusCode).toBe(404);
    expect((await viewer.write('POST', edit, change, 'edit')).json()).toMatchObject({ acceptance: change.acceptance, diffOnly: true, version: 2 });
    expect((await viewer.write('POST', path + '/' + generated.json().id + '/start', { requestId: 'x', expectedVersion: 2 }, 'launch')).statusCode).toBe(403);
    expect((await owner.write('POST', '/sessions/any/derive', {}, 'derive')).statusCode).toBe(404);
    expect(server.cp.store.database.all('SELECT id FROM tasks WHERE project_id=?', projectId)).toHaveLength(0);
    expect((await viewer.read('/chats')).json().chats).toMatchObject([{title: generated.json().title}]);
    expect((await other.read('/chats')).json().chats).toEqual([]);
    const rev = (await owner.read(url)).json().version;
    expect((await owner.write('DELETE',url+'/'+viewer.userId,{expectedVersion:rev},'remove')).statusCode).toBe(200);
    expect((await viewer.read('/chats')).json().chats).toMatchObject([{title:'新对话'}]);
    expect((await viewer.write('POST', edit, { ...change, expectedVersion: 2 }, 'revoked')).statusCode).toBe(404);
  } finally { await server.release(); removeTestDir(dir); }
});
