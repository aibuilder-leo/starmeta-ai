import { expect, it } from 'vitest';
import { openPair } from './p1-pair';
import { removeTestDir } from './helpers';
it('resumes an enterprise work item stopped by the kill switch once it is lifted, only for its operators', async () => {
  const pair = openPair(); const { server, signIn, dir } = pair;
  try {
  await server.ready;
  const alice = await signIn('alice');
  const reg = await alice.write('POST', '/projects', { requestId: 'k-repo', name: 'p', repoPath: server.cp.store.mustProject('prj_demo').repo_path, codeHostKind: 'fake', firstOwner: { issuer: 'https://id.example.test', sub: 'alice' } }, 'k-reg');
  const projectId = reg.json().project.id; const project = '/projects/' + projectId;
  await alice.write('POST', '/employees', { name: 'e', requestId: 'k-e', responsibility: 'r', skills: ['code'], projectIds: [projectId], templateId: 'fullstack-engineer' }, 'k-h');
  const v = () => alice.read('/projects').then(r => r.json().projects[0].version);
  await alice.write('POST', project + '/config', { expectedVersion: await v(), commands: [{ id: 'test-1', kind: 'test', command: 'node test/check.mjs', cwd: '.', required: true, resultFormat: 'starmate' }] }, 'k-c');
  await alice.write('POST', project + '/cloud', { expectedVersion: await v(), allowed: true, acknowledgeUpload: true }, 'k-cl');
  const created = await alice.write('POST', '/sessions', { requestId: 'k-t', goal: '慢任务【慢】', projectId, workKind: 'code', runnerPref: 'auto' }, 'k-t');
  const path = '/sessions/' + created.json().task.id;
  await expect.poll(async () => (await alice.read(path)).json().task.state, { timeout: 40000 }).toMatch(/running|waiting/);
  let view = (await alice.read(path)).json();
  await new Promise(r => setTimeout(r, 1500));
  const id = created.json().task.id; const db = server.cp.store.database;
  expect(db.get<{ state: string }>('SELECT state FROM tasks WHERE id=?', id)?.state).toBe('running');
  await server.cp.setKillSwitch(true, 'k1');
  await new Promise(r => setTimeout(r, 1500));
  expect(db.get<{ state: string }>('SELECT state FROM tasks WHERE id=?', id)?.state).toBe('stopped');
  await server.cp.setKillSwitch(false, 'k2');
  view = (await alice.read(path)).json();
  expect(view.task.state).toBe('stopped');
  const bob = await signIn('bob');
  expect((await bob.write('POST', path + '/resume', { expectedVersion: view.task.version }, 'k-bob')).statusCode).toBe(404);
  const resumed = await alice.write('POST', path + '/resume', { expectedVersion: view.task.version }, 'k-resume');
  expect(resumed.statusCode, resumed.body).toBe(200);
  expect(resumed.json().p1Features).toBeDefined();
  await expect.poll(async () => (await alice.read(path)).json().task.state, { timeout: 20000 }).toBe('running');
  } finally { await server.release(); removeTestDir(dir); }
});
