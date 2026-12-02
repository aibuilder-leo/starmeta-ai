import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { AUTH_SESSION_COOKIE, createAuthService, migrateAuth, SqliteAuthRepository } from '../src/auth';
import { gitOk } from '../src/git';
import { buildHttp } from '../src/http';
import { P1DeliveryDecisions } from '../src/p1/delivery-decisions';
import { P1PreviewWorkbench } from '../src/p1/preview-workbench';
import { migrateProjectAccess, ProjectMemberships, recordP1Audit, SqliteProjectAccess } from '../src/p1/project-access';
import { removeTestDir, tempServer } from './helpers';

const at = '2027-01-01T00:00:00.000Z';
const issuer = 'https://id.example.test';
const origin = 'https://rd.example.test';
const token = Buffer.alloc(32, 7).toString('base64url');
const headers = { cookie: AUTH_SESSION_COOKIE + '=' + token };
const tokenHash = createHash('sha256').update(token).digest('hex');
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function fixture(preview = false) {
  const opened = tempServer();
  cleanups.push(async () => { await opened.release(); removeTestDir(opened.dir); });
  const { store } = opened.cp;
  const db = store.database;
  db.tx(() => { migrateAuth(db); migrateProjectAccess(db); });
  const authRepo = new SqliteAuthRepository(db);
  authRepo.issueSession({ issuer, sub: 'viewer', displayName: 'Viewer' }, 'viewer', {
    tokenHash, csrfKeyId: 'csrf', expiresAt: '2027-01-02T00:00:00.000Z',
  }, undefined, at);
  const auth = createAuthService({ repository: authRepo, publicOrigin: origin, now: () => Date.parse(at),
    challengeKeys: { activeId: 'ch', keys: { ch: Buffer.alloc(32, 5) } },
    csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 6) } },
    oidc: { async authorize() { throw new Error('unexpected authorize'); }, async exchange() { throw new Error('unexpected exchange'); } },
  });
  const access = new SqliteProjectAccess(db);
  const app = buildHttp(opened.cp, 'fixture', { p1: {
    auth, access, redirectUri: new URL('/rd-api/api/auth/callback', origin), memberships: new ProjectMemberships(db, access),
    decisions: new P1DeliveryDecisions(db, access, { audit: recordP1Audit }),
    ...(preview && { preview: { preparedAt: at, sourceModifiedAt: at, workbench: new P1PreviewWorkbench(db) } }),
  } });
  cleanups.push(() => app.close());
  db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_demo','viewer','viewer')");
  db.run("INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json) VALUES ('other','Other','local://other','main','fixture','[]','[]')");
  const repo = store.mustProject('prj_demo').repo_path;
  for (const [id, project] of [['visible', 'prj_demo'], ['hidden', 'other']] as const) {
    db.run('INSERT INTO tasks(id, public_number, title, goal, employee_id, project_id, state, branch, trace_id, budget_json, workspace_path, home_path, base_sha, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, 'W-' + id, id, id, 'employee', project, 'running', 'fixture', id, '{}', repo, opened.dir, gitOk(repo, ['rev-parse','HEAD'], opened.dir).trim(), at, at);
  }
  const sandbox = (taskId: string) => store.v3.insertSandbox({ taskId, employeeId: 'employee', purpose: 'work', provider: 'fake', state: 'ready' }).id;
  const visible = sandbox('visible');
  const hidden = sandbox('hidden');
  const append = (text: string) => store.v3.appendSandboxOutput({ sandboxId: visible, stream: 'stdout', text });
  append('first visible line');
  return { app, db, authRepo, visible, hidden, append };
}

function urls(task: string, sandboxId: string) {
  const base = '/rd-api/api/sessions/' + task;
  const sandbox = base + '/sandboxes/' + sandboxId;
  return [base + '/team', sandbox + '/output', sandbox + '/diff', sandbox + '/stream?replay=1'];
}

it('authorizes team and sandbox reads for project roles and rejects mismatched resources', async () => {
  const { app, db, visible, hidden } = fixture();
  for (const role of ['viewer', 'member', 'approver', 'owner']) {
    db.run('UPDATE p1_project_members SET role=? WHERE user_id=?', role, 'viewer');
    for (const url of urls('W-visible', visible)) {
      const response = await app.inject({ url, headers });
      expect(response.statusCode, url + ' ' + role).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
    }
  }
  for (const url of [...urls('hidden', hidden), ...urls('visible', hidden).slice(1)]) {
    expect((await app.inject({ url, headers })).statusCode, url).toBe(404);
  }
  db.run("UPDATE tasks SET root_task_id='hidden' WHERE id='visible'");
  expect((await app.inject({ url: '/api/sessions/visible/team', headers })).statusCode).toBe(404);
});

it('keeps team, output, diff and stream outside the read-only preview', async () => {
  const { app, visible } = fixture(true);
  for (const url of urls('visible', visible)) {
    expect((await app.inject({ url, headers })).statusCode, url).toBe(404);
  }
});

it.each(['membership', 'session'] as const)('deduplicates the live sandbox stream and closes it on %s revocation', async (revocation) => {
  const { app, db, visible, authRepo, append } = fixture();
  const streamUrl = '/api/sessions/visible/sandboxes/' + visible + '/stream';
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const response = await fetch(address + streamUrl, { headers, signal: AbortSignal.timeout(8_000) });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let body = '';
  async function read() {
    const part = await reader.read();
    body += decoder.decode(part.value, { stream: !part.done });
    return part.done;
  }
  try {
    while (!body.includes('first visible line')) expect(await read()).toBe(false);
    append('second visible line');
    while (!body.includes('second visible line')) expect(await read()).toBe(false);
    expect(body.match(/^id: \d+$/gm)).toEqual(['id: 1', 'id: 2']);
    const replay = await app.inject({ url: streamUrl + '?replay=1', headers: { ...headers, 'last-event-id': '1' } });
    expect(replay.body.match(/^id: \d+$/gm)).toEqual(['id: 2']);
    if (revocation === 'membership') db.run("DELETE FROM p1_project_members WHERE user_id='viewer'");
    else authRepo.revokeSession(tokenHash, at);
    append('after revocation');
    while (!(await read())) { /* drain through server EOF */ }
    expect(body).not.toContain('after revocation');
    const reconnect = await app.inject({ url: streamUrl + '?replay=1', headers: { ...headers, 'last-event-id': '2' } });
    expect(reconnect.statusCode).toBe(revocation === 'membership' ? 404 : 401);
  } finally { await reader.cancel(); }
});
