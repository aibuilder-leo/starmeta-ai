import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Db, openDatabase } from '../src/db';
import {
  openP1PreviewSnapshot, P1_PREVIEW_FILENAME, prepareP1PreviewSnapshot, readP1PreviewSnapshotInfo,
} from '../src/p1/preview-snapshot';
import { SqliteProjectAccess } from '../src/p1/project-access';

const viewer = { projectId: 'preview_allowed', issuer: 'https://identity.example.test', sub: 'company-user-1' };

function fixture(onTestFinished: (callback: () => void) => void, version: 9 | 10 = 10) {
  const temporary = realpathSync(tmpdir());
  const directory = mkdtempSync(join(temporary, 'rd-p1-preview-'));
  onTestFinished(() => {
    if (realpathSync(directory) === directory) rmSync(directory, { recursive: true });
  });
  const seedPath = join(directory, 'seed.sqlite');
  const sourcePath = join(directory, 'captured.sqlite');
  const shadowDir = join(directory, 'shadow');
  mkdirSync(shadowDir);
  const seed = openDatabase(seedPath);
  try {
    for (const id of [viewer.projectId, 'preview_outside']) {
      seed.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
        VALUES (?,?,'local://fixture','main','fixture','[]','[]')`, id, id);
    }
    if (version === 9) {
      seed.exec(`
        DELETE FROM schema_migrations WHERE version=10;
        DROP INDEX reviews_decided_at;
        DROP INDEX reviews_task_id;
        DROP INDEX tasks_employee_history;
        DROP INDEX tasks_team_root;
        DROP INDEX human_requests_task_type;
        INSERT INTO employees(id,name,template_id,state,caps_json,created_at,updated_at)
        VALUES ('preview_employee','预发员工','fullstack-engineer','ready','{}','2026-12-01','2026-12-01');
      `);
    }
    seed.run('VACUUM INTO ?', sourcePath);
  } finally { seed.raw.close(); }
  return { directory, seedPath, sourcePath, shadowDir, viewers: [viewer] };
}

describe('P1 standalone shadow snapshot', () => {
  it('copies the sealed v10 backup, preserves source bytes and grants only exact viewers', async ({ onTestFinished }) => {
    const config = fixture(onTestFinished);
    const sourceBytes = readFileSync(config.sourcePath);
    const info = await prepareP1PreviewSnapshot(config);
    expect(info).toMatchObject({ sourceSchemaVersion: 10, sourceBytes: sourceBytes.length,
      sourceSha256: 'sha256:' + createHash('sha256').update(sourceBytes).digest('hex') });
    expect(readFileSync(config.sourcePath).equals(sourceBytes)).toBe(true);
    const source = new Db(new DatabaseSync(config.sourcePath, { readOnly: true }));
    try {
      expect(source.get("SELECT name FROM sqlite_master WHERE name IN ('auth_users','p1_preview_snapshot')")).toBeUndefined();
    } finally { source.raw.close(); }

    const shadow = openP1PreviewSnapshot(config.shadowDir, { readOnly: true });
    try {
      expect(readP1PreviewSnapshotInfo(shadow)).toEqual(info);
      const identity = shadow.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', viewer.issuer, viewer.sub)!;
      const access = new SqliteProjectAccess(shadow);
      const subject = { kind: 'user' as const, issuer: viewer.issuer, subjectId: identity.id, traceId: 'fixture' };
      expect(access.visibleProjectIds(subject)).toEqual([viewer.projectId]);
      expect(access.visibleProjectIds({ ...subject, issuer: 'https://different.example.test' })).toEqual([]);
      expect(access.require(subject, 'read', { kind: 'project', projectId: viewer.projectId }).role).toBe('viewer');
      expect(() => shadow.run("UPDATE projects SET name='change'")).toThrow(/readonly/i);
    } finally { shadow.raw.close(); }
    expect(() => openDatabase(join(config.shadowDir, P1_PREVIEW_FILENAME))).toThrow(/preview/i);
  });

  it('upgrades only the unpublished v9 shadow and preserves the original employee', async ({ onTestFinished }) => {
    const config = fixture(onTestFinished, 9);
    const prior = readFileSync(config.sourcePath);
    expect(await prepareP1PreviewSnapshot(config)).toMatchObject({ sourceSchemaVersion: 9 });
    expect(readFileSync(config.sourcePath).equals(prior)).toBe(true);
    expect(readdirSync(config.shadowDir)).toEqual([P1_PREVIEW_FILENAME]);
    const shadow = openP1PreviewSnapshot(config.shadowDir, { readOnly: true });
    try {
      expect(shadow.get('SELECT MAX(version) AS version FROM schema_migrations')).toMatchObject({ version: 10 });
      expect(shadow.get("SELECT id FROM employees WHERE id='preview_employee'")).toBeDefined();
      expect(shadow.get('SELECT COUNT(*) AS count FROM tasks')).toMatchObject({ count: 0 });
      expect(shadow.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name='reviews_decided_at'")).toBeDefined();
    } finally { shadow.raw.close(); }
  });

  it('rejects SQLite WAL files and path aliases', async ({ onTestFinished }) => {
    const config = fixture(onTestFinished);
    await expect(prepareP1PreviewSnapshot({ ...config, sourcePath: config.seedPath })).rejects.toThrow('p1_preview_source_not_standalone');
    const alias = join(config.directory, 'linked.sqlite');
    linkSync(config.sourcePath, alias);
    await expect(prepareP1PreviewSnapshot({ ...config, sourcePath: alias })).rejects.toThrow('p1_preview_unsafe_path');
    rmSync(alias);
    const shadowAlias = join(config.directory, 'shadow-alias');
    symlinkSync(config.shadowDir, shadowAlias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(prepareP1PreviewSnapshot({ ...config, shadowDir: shadowAlias })).rejects.toThrow('p1_preview_unsafe_path');
    expect(readdirSync(config.shadowDir)).toEqual([]);
  });

  it('publishes once across concurrent prepares and leaves no file after a failed migration', async ({ onTestFinished }) => {
    const config = fixture(onTestFinished);
    await expect(prepareP1PreviewSnapshot({ ...config, viewers: [{ ...viewer, projectId: 'nonexistent' }] }))
      .rejects.toThrow('p1_preview_project_not_found');
    expect(readdirSync(config.shadowDir)).toEqual([]);
    const results = await Promise.allSettled([prepareP1PreviewSnapshot(config), prepareP1PreviewSnapshot(config)]);
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(readdirSync(config.shadowDir)).toEqual([P1_PREVIEW_FILENAME]);
    await expect(prepareP1PreviewSnapshot(config)).rejects.toThrow('p1_preview_destination_exists');
  });
});
