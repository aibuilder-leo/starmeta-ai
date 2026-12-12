import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { AUTH_SESSION_COOKIE, createAuthService, SqliteAuthRepository } from '../src/auth';
import { openServer, type OpenedServer } from '../src/boot';
import { existingProjectOwnersFromEnv } from '../src/p1/project-admin';
import { createWritableP1 } from '../src/p1/writable';
import { removeTestDir, tempServer } from './helpers';

const issuer = 'https://identity.example.test';
const currentClaim = { projectId: 'prj_demo', issuer, sub: 'initial-owner' };
const envClaims = (claims: unknown) => existingProjectOwnersFromEnv({
  STARMATE_P1_OIDC_ISSUER: issuer, STARMATE_P1_PROJECT_OWNERS: JSON.stringify(claims),
});

it('rejects malformed, ambiguous or foreign-issuer owner mappings without echoing their values', () => {
  expect(existingProjectOwnersFromEnv({})).toEqual([]);
  expect(envClaims([currentClaim])).toEqual([currentClaim]);
  for (const claims of [{}, [{ ...currentClaim, issuer: 'https://foreign.example.test' }],
    [currentClaim, { ...currentClaim, sub: 'other-owner' }], [{ ...currentClaim, sub: '' }]]) {
    expect(() => envClaims(claims)).toThrow(/^p1_project_owner_config_invalid$/);
  }
  expect(() => existingProjectOwnersFromEnv({ STARMATE_P1_PROJECT_OWNERS: 'private malformed value' }))
    .toThrow(/^p1_project_owner_config_invalid$/);
});

it('bootstraps a v10 owner before their first login and preserves membership across writable restarts', async () => {
  const legacy = tempServer();
  let active: OpenedServer | undefined = legacy;
  const origin = 'https://workbench.example.test';
  const at = '2026-12-01T00:00:00.000Z';
  const token = Buffer.alloc(32, 15).toString('base64url');
  const headers = { cookie: AUTH_SESSION_COOKIE + '=' + token };
  const reopen = (sub: string) => openServer(legacy.dir, { p1: createWritableP1(legacy.dir, {
    existingProjectOwners: envClaims([{ ...currentClaim, sub }]), redirectUri: new URL('/rd-api/api/auth/callback', origin),
    auth: repository => createAuthService({ repository, publicOrigin: origin, now: () => Date.parse(at),
      challengeKeys: { activeId: 'ch', keys: { ch: Buffer.alloc(32, 4) } },
      csrfKeys: { activeId: 'csrf', keys: { csrf: Buffer.alloc(32, 7) } },
      oidc: { async authorize() { throw new Error('unexpected login'); }, async exchange() { throw new Error('unexpected callback'); } },
    }),
  }) });
  try {
    await legacy.release();
    active = undefined;
    const first = active = reopen(currentClaim.sub);
    const db = first.cp.store.database;
    expect(db.get('SELECT MAX(version) AS version FROM schema_migrations')).toEqual({ version: 16 });
    const owner = db.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', issuer, currentClaim.sub)!;
    new SqliteAuthRepository(db).issueSession({ issuer, sub: currentClaim.sub, displayName: 'Owner' }, 'fallback-id', {
      tokenHash: createHash('sha256').update(token).digest('hex'), csrfKeyId: 'csrf', expiresAt: '2026-12-02T00:00:00.000Z',
    }, undefined, at);
    const members = (server: OpenedServer) => server.app.inject({ url: '/rd-api/api/projects/prj_demo/members', headers });
    const initial = await members(first);
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ version: 1, members: [{ userId: owner.id, displayName: 'Owner', role: 'owner', version: 1 }] });
    // Reopen a writable growth database created before the account directory was added.
    db.exec('DROP TABLE auth_directory_emails');
    await first.release();
    active = undefined;

    const next = active = reopen('another-sub');
    expect((await members(next)).json()).toEqual(initial.json());
    const nextDb = next.cp.store.database;
    expect(nextDb.get("SELECT COUNT(*) AS n FROM audit_log WHERE action='member.claim'")).toEqual({ n: 1 });
    expect(nextDb.get('SELECT id FROM auth_users WHERE sub=?', 'another-sub')).toBeUndefined();
    const snapshots = join(legacy.dir, 'backups');
    const directoryBackups = readdirSync(snapshots).filter(file => file.startsWith('pre-p1-owner-directory-'));
    const core = directoryBackups.filter(name => name.endsWith('.sqlite') && !name.endsWith('.chats.sqlite'));
    expect(core).toHaveLength(1);
    expect(directoryBackups.sort()).toEqual([core[0]!, core[0] + '.json', core[0]!.replace('.sqlite','.chats.sqlite')].sort());
    const saved = new DatabaseSync(join(snapshots, core[0]!), { readOnly: true });
    try {
      expect(saved.prepare("SELECT name FROM sqlite_master WHERE name='auth_directory_emails'").get()).toBeUndefined();
      expect(saved.prepare("SELECT name FROM sqlite_master WHERE name='p1_growth_review_cursor'").get()).toEqual({ name: 'p1_growth_review_cursor' });
      expect(saved.prepare('SELECT id FROM auth_users WHERE sub=?').get(currentClaim.sub)).toMatchObject({ id: owner.id });
    } finally { saved.close(); }
    expect(nextDb.get('SELECT COUNT(*) AS n FROM auth_directory_emails')).toEqual({ n: 0 });
  } finally {
    await active?.release();
    removeTestDir(legacy.dir);
  }
});
