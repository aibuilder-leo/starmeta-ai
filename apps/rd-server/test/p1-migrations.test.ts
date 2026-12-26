import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { migrateAuth } from '../src/auth/repository';
import { Db, openDatabase } from '../src/db';
import { migrateP1Batches, type P1BatchVersion, type P1MigrationBatch } from '../src/p1/migrations';
import { createWritableP1 } from '../src/p1/writable';
import { removeTestDir } from './helpers';

function version(db: Db): number | undefined {
  return db.get<{ version: number }>('SELECT MAX(version) AS version FROM schema_migrations')?.version;
}

function tableExists(db: Db, table: string): boolean {
  return db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table) !== undefined;
}

describe('P1 combined SQLite migrations', () => {
  it('upgrades v19 with an independently restorable backup and rolls back a partial trial schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-p1-v20-'));
    const path = join(dir, 'workbench.sqlite');
    const { migrationPlan } = createWritableP1(dir, {
      auth: () => { throw new Error('unexpected auth'); }, redirectUri: new URL('https://fixture.invalid/callback'),
    });
    const previous = { ...migrationPlan, batches: migrationPlan.batches.filter(batch => batch.version <= 19) };
    try {
      const old = openDatabase(path, { p1: previous });
      try {
        const broken = migrationPlan.batches.map(batch => batch.version === 20 ?
          { ...batch, b() { throw new Error('injected'); } } : batch);
        expect(() => migrateP1Batches(old, broken, () => undefined)).toThrow('injected');
        expect(version(old)).toBe(19);
        expect(tableExists(old, 'p1_practice_checks')).toBe(true);
        expect(tableExists(old, 'p1_trial_runs')).toBe(false);
      } finally { old.raw.close(); }
      for (let i = 0; i < 2; i++) {
        const db = openDatabase(path, { p1: migrationPlan });
        try {
          expect(version(db)).toBe(20);
          for (const name of ['runs', 'inputs', 'actions', 'receipts', 'leases']) {
            expect(db.all('SELECT * FROM p1_trial_' + name)).toEqual([]);
          }
          expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
        } finally { db.raw.close(); }
      }
      const snapshots = readdirSync(join(dir, 'backups')).filter(name => /^pre-p1-v20-[\da-f-]+\.sqlite$/.test(name));
      expect(snapshots).toHaveLength(1);
      const copy = new Db(new DatabaseSync(join(dir, 'backups', snapshots[0]!), { readOnly: true }));
      try {
        expect(version(copy)).toBe(19);
        expect(tableExists(copy, 'p1_trial_inputs')).toBe(false);
        expect(tableExists(copy, 'p1_practice_checks')).toBe(true);
      } finally { copy.raw.close(); }
      expect(() => openDatabase(path, { p1: previous })).toThrow('newer');
    } finally { removeTestDir(dir); }
  });

  it('backs up v18 and atomically installs feedback and learning before recording v19', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-p1-v19-'));
    const path = join(dir, 'workbench.sqlite');
    const { migrationPlan } = createWritableP1(dir, {
      auth: () => { throw new Error('migration does not use OIDC'); },
      redirectUri: new URL('https://fixture.invalid/callback'),
    });
    const previous = { ...migrationPlan, batches: migrationPlan.batches.filter(batch => batch.version <= 18) };
    const hasOutcomes = (db: Db) => !!db.get("SELECT 1 FROM pragma_table_info('memory_recurrences') WHERE name='outcome'");
    try {
      const old = openDatabase(path, { p1: previous });
      try {
        expect(version(old)).toBe(18);
        expect(hasOutcomes(old)).toBe(false);
        const broken = migrationPlan.batches.map(batch => batch.version !== 19 ? batch :
          { ...batch, b() { throw new Error('stop_after_fragment'); } });
        expect(() => migrateP1Batches(old, broken, () => undefined)).toThrow('stop_after_fragment');
        expect(version(old)).toBe(18);
        expect(tableExists(old, 'p1_learning_reviews')).toBe(false);
        expect(tableExists(old, 'p1_practice_checks')).toBe(false);
        expect(hasOutcomes(old)).toBe(false);
      } finally { old.raw.close(); }
      for (let launch = 0; launch < 2; launch++) {
        const db = openDatabase(path, { p1: migrationPlan });
        try {
          expect(version(db)).toBe(20);
          expect(hasOutcomes(db)).toBe(true);
          expect(db.all('SELECT * FROM p1_learning_reviews')).toEqual([]);
          expect(db.all('SELECT * FROM p1_practice_checks')).toEqual([]);
          expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
        } finally { db.raw.close(); }
      }
      const backups = readdirSync(join(dir, 'backups')).filter(file => /^pre-p1-v19-[\da-f-]+\.sqlite$/.test(file));
      expect(backups).toHaveLength(1);
      const snapshot = new Db(new DatabaseSync(join(dir, 'backups', backups[0]!), { readOnly: true }));
      try {
        expect(version(snapshot)).toBe(18);
        expect(hasOutcomes(snapshot)).toBe(false);
        expect(tableExists(snapshot, 'p1_learning_reviews')).toBe(false);
        expect(tableExists(snapshot, 'p1_practice_checks')).toBe(false);
      } finally { snapshot.raw.close(); }
      expect(() => openDatabase(path, { p1: previous })).toThrow('newer');
    } finally { removeTestDir(dir); }
  });

  it('preserves v16 employees without inventing owners, with one restorable snapshot before v17', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-p1-employees-'));
    const path = join(dir, 'starmate.sqlite');
    const { migrationPlan } = createWritableP1(dir, {
      auth: () => { throw new Error('migration does not use OIDC'); },
      redirectUri: new URL('https://fixture.invalid/callback'),
    });
    const old = { ...migrationPlan, batches: migrationPlan.batches.filter(batch => batch.version < 17) };
    try {
      const v16 = openDatabase(path, { p1: old });
      try {
        v16.exec(`INSERT INTO employees(id,name,template_id,state,project_id,caps_json,created_at,updated_at)
            VALUES ('employee','研发','fullstack-engineer','ready','existing','{}','then','then');
          INSERT INTO employee_projects VALUES ('employee','existing','then'),('employee','another','later');`);
      } finally { v16.raw.close(); }
      for (let i = 0; i < 2; i++) {
        const upgraded = openDatabase(path, { p1: migrationPlan });
        try {
          expect(version(upgraded)).toBe(20);
          expect(upgraded.get("SELECT owner_user_id,project_id FROM employees WHERE id='employee'"))
            .toEqual({ owner_user_id: null, project_id: 'existing' });
          expect(upgraded.all("SELECT project_id,status,message FROM employee_projects WHERE employee_id='employee' ORDER BY rowid"))
            .toEqual([{ project_id: 'existing', status: 'ready', message: '' }, { project_id: 'another', status: 'ready', message: '' }]);
          expect(() => upgraded.exec("UPDATE employee_projects SET status='unexpected'")).toThrow();
        } finally { upgraded.raw.close(); }
      }
      expect(() => openDatabase(path, { p1: old })).toThrow('newer');
      const files = readdirSync(join(dir, 'backups')).filter(name => /^pre-p1-v17-[\da-f-]+\.sqlite$/.test(name));
      expect(files).toHaveLength(1);
      const backup = new Db(new DatabaseSync(join(dir, 'backups', files[0]!), { readOnly: true }));
      try {
        expect(version(backup)).toBe(16);
        expect(backup.get("SELECT 1 FROM pragma_table_info('employees') WHERE name='owner_user_id'")).toBeUndefined();
        expect(backup.get('SELECT COUNT(*) AS n FROM employee_projects')).toEqual({ n: 2 });
      } finally { backup.raw.close(); }
    } finally { removeTestDir(dir); }
  });

  it('upgrades a writable v12 database once and preserves the pre-upgrade snapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-p1-v12-upgrade-'));
    const path = join(dir, 'workbench.sqlite');
    const { migrationPlan } = createWritableP1(dir, {
      auth: () => { throw new Error('migration does not use OIDC'); },
      redirectUri: new URL('https://fixture.invalid/callback'),
    });
    try {
      const original = openDatabase(path, { p1: { ...migrationPlan, batches: migrationPlan.batches.slice(0, 2) } });
      try {
        expect(version(original)).toBe(12);
        expect(tableExists(original, 'p1_growth_activity')).toBe(false);
        original.run("INSERT INTO auth_users(id,issuer,sub,display_name) VALUES('existing','https://fixture.invalid','existing','Existing')");
      } finally { original.raw.close(); }
      for (let launch = 0; launch < 2; launch++) {
        const upgraded = openDatabase(path, { p1: migrationPlan });
        try {
          expect(version(upgraded)).toBe(20);
          expect(tableExists(upgraded, 'p1_work_handoffs')).toBe(true);
          expect(tableExists(upgraded, 'p1_child_executions')).toBe(true);
          expect(tableExists(upgraded, 'p1_task_actions')).toBe(true);
          expect(tableExists(upgraded, 'p1_growth_activity')).toBe(true);
          expect(tableExists(upgraded, 'p1_retrospectives')).toBe(true);
          expect(tableExists(upgraded, 'p1_retrospective_sources')).toBe(true);
          expect(upgraded.get("SELECT id FROM auth_users WHERE id='existing'")).toEqual({ id: 'existing' });
        } finally { upgraded.raw.close(); }
      }
      const backups = readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v13-') && name.endsWith('.sqlite') && !name.endsWith('.chats.sqlite'));
      expect(backups).toHaveLength(1);
      expect(readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v13-'))).toEqual(expect.arrayContaining([backups[0], backups[0] + '.json']));
      expect(readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v13-'))).toHaveLength(2);
      const snapshot = new Db(new DatabaseSync(join(dir, 'backups', backups[0]!), { readOnly: true }));
      try {
        expect(version(snapshot)).toBe(12);
        expect(tableExists(snapshot, 'p1_task_actions')).toBe(true);
        expect(tableExists(snapshot, 'p1_growth_activity')).toBe(false);
      } finally { snapshot.raw.close(); }
    } finally { removeTestDir(dir); }
  });
  it('upgrades v14 to v15 with retrospective tables and rebuilt triggers, and keeps legacy search rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-p1-v15-upgrade-'));
    const path = join(dir, 'workbench.sqlite');
    const { migrationPlan } = createWritableP1(dir, {
      auth: () => { throw new Error('migration does not use OIDC'); },
      redirectUri: new URL('https://fixture.invalid/callback'),
    });
    try {
      const v14 = openDatabase(path, { p1: { ...migrationPlan, batches: migrationPlan.batches.slice(0, 4) } });
      try {
        expect(version(v14)).toBe(14);
        v14.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
          VALUES('prj_demo','Demo','https://fixture.invalid/demo','main','/tmp/demo','[]','[]')`);
        v14.run(`INSERT INTO memories(id,scope,scope_ref,text,state,revision,version,source_kind,created_at,updated_at,origin_project_id)
          VALUES('mem-legacy','project','prj_demo','保留既有约定','active',1,1,'manual',
            '2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z','prj_demo')`);
        expect(v14.get('SELECT COUNT(*) AS n FROM p1_memory_search')).toEqual({ n: 1 });
      } finally { v14.raw.close(); }
      const upgraded = openDatabase(path, { p1: migrationPlan });
      try {
        expect(version(upgraded)).toBe(20);
        expect(tableExists(upgraded, 'p1_retrospectives')).toBe(true);
        expect(tableExists(upgraded, 'p1_retrospective_sources')).toBe(true);
        expect(upgraded.get('SELECT COUNT(*) AS n FROM p1_memory_search')).toEqual({ n: 1 });
        const trigger = upgraded.get<{ sql: string | null }>(
          "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='p1_growth_index_insert'");
        expect(trigger?.sql).toContain('p1_retrospective_sources');
        expect(upgraded.get("SELECT name FROM sqlite_master WHERE type='trigger' AND name='p1_growth_index_retrospective_source'"))
          .toEqual({ name: 'p1_growth_index_retrospective_source' });
      } finally { upgraded.raw.close(); }
      const backups = readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v15-') && name.endsWith('.sqlite') && !name.endsWith('.chats.sqlite'));
      expect(backups).toHaveLength(1);
      expect(readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v15-'))).toEqual(expect.arrayContaining([backups[0], backups[0] + '.json']));
      expect(readdirSync(join(dir, 'backups')).filter(name => name.startsWith('pre-p1-v15-'))).toHaveLength(2);
    } finally { removeTestDir(dir); }
  });

  it.each(['a', 'b'] as const)('rolls back the entire batch when the %s fragment fails', (failed) => {
    const db = openDatabase(':memory:');
    const order: string[] = [];
    try {
      const batch: P1MigrationBatch = {
        version: 11,
        a(database) {
          order.push('a');
          expect(version(database)).toBe(10);
          migrateAuth(database);
          if (failed === 'a') throw new Error('synthetic_a_failure');
        },
        b(database) {
          order.push('b');
          expect(version(database)).toBe(10);
          expect(tableExists(database, 'auth_users')).toBe(true);
          database.exec('CREATE TABLE runtime_fixture (id TEXT PRIMARY KEY)');
          throw new Error('synthetic_b_failure');
        },
      };
      expect(() => migrateP1Batches(db, [batch], (database, batchVersion) => {
        order.push('backup');
        expect(batchVersion).toBe(11);
        expect(database.tx(() => version(database))).toBe(10);
      })).toThrow(`synthetic_${failed}_failure`);
      expect(order).toEqual(failed === 'a' ? ['backup', 'a'] : ['backup', 'a', 'b']);
      expect(version(db)).toBe(10);
      expect(tableExists(db, 'auth_users')).toBe(false);
      expect(tableExists(db, 'runtime_fixture')).toBe(false);
    } finally { db.raw.close(); }
  });

  it('backs up a v10 disk database before v11, applies v12 and v13 in order, and restarts without reapplying', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-p1-migrations-'));
    const path = join(dir, 'workbench.sqlite');
    const backup = join(dir, 'pre-v11.sqlite');
    try {
      const db = openDatabase(path);
      const snapshots: number[] = [];
      try {
        db.exec("CREATE TABLE old_data_fixture (label TEXT); INSERT INTO old_data_fixture VALUES ('v10 seed')");
        migrateP1Batches(db, [{
          version: 11,
          a: migrateAuth,
          b(database) { database.exec('CREATE TABLE runtime_fixture (id TEXT PRIMARY KEY)'); },
        }], (database, batchVersion) => {
          expect(batchVersion).toBe(11);
          expect(version(database)).toBe(10);
          database.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
        });
        expect(version(db)).toBe(11);
        const later: P1MigrationBatch[] = ([12, 13] as const).map((batchVersion: P1BatchVersion) => ({
          version: batchVersion,
          a(database) { database.exec('CREATE TABLE a_fixture_' + batchVersion + ' (id TEXT PRIMARY KEY)'); },
          b(database) {
            expect(version(database)).toBe(batchVersion - 1);
            expect(tableExists(database, 'a_fixture_' + batchVersion)).toBe(true);
            database.exec('CREATE TABLE b_fixture_' + batchVersion + ' (id TEXT PRIMARY KEY)');
          },
        }));
        migrateP1Batches(db, later, (database) => { snapshots.push(version(database)!); });
        expect(snapshots).toEqual([11, 12]);
        expect(db.all<{ version: number }>('SELECT version FROM schema_migrations WHERE version > 10 ORDER BY version').map((item) => item.version)).toEqual([11, 12, 13]);
        expect(db.get('SELECT label FROM old_data_fixture')).toEqual({ label: 'v10 seed' });
      } finally { db.raw.close(); }
      const restored = new Db(new DatabaseSync(backup, { readOnly: true }));
      try {
        expect(version(restored)).toBe(10);
        expect(restored.get('SELECT label FROM old_data_fixture')).toEqual({ label: 'v10 seed' });
        expect(tableExists(restored, 'auth_users')).toBe(false);
      } finally { restored.raw.close(); }

      const reopened = new Db(new DatabaseSync(path));
      try {
        const forbidden = () => { throw new Error('applied phase reran'); };
        migrateP1Batches(reopened, [{ version: 13, a: forbidden, b: forbidden }], forbidden);
        expect(version(reopened)).toBe(13);
        expect(tableExists(reopened, 'b_fixture_13')).toBe(true);
      } finally { reopened.raw.close(); }
    } finally { removeTestDir(dir); }
  });

  it('refuses incomplete or out-of-order plans before backup and aborts when backup is unavailable', () => {
    const db = openDatabase(':memory:');
    const noop = () => undefined;
    const good = { version: 11, a: migrateAuth, b: noop } as const;
    const missing = { version: 12, a: noop } as unknown as P1MigrationBatch;
    const refuse = () => { throw new Error('backup_unavailable'); };
    try {
      expect(() => migrateP1Batches(db, [good, missing], refuse)).toThrow('p1_migration_fragment_missing');
      expect(() => migrateP1Batches(db, [{ version: 12, a: noop, b: noop }], refuse)).toThrow('p1_migration_gap');
      expect(() => migrateP1Batches(db, [good, good], refuse)).toThrow('p1_migration_order_invalid');
      expect(() => migrateP1Batches(db, [good], refuse)).toThrow('backup_unavailable');
      expect(version(db)).toBe(10);
      expect(tableExists(db, 'auth_users')).toBe(false);
    } finally { db.raw.close(); }
  });

  it('retains the completed batch when a later batch fails and retries only the failed batch', () => {
    const db = openDatabase(':memory:');
    let firstExecutions = 0;
    let failSecond = true;
    try {
      const batches: P1MigrationBatch[] = [{
        version: 11,
        a(database) { firstExecutions += 1; migrateAuth(database); },
        b() {},
      }, {
        version: 12,
        a(database) { database.exec('CREATE TABLE second_fixture (id TEXT)'); },
        b() { if (failSecond) throw new Error('synthetic_later_failure'); },
      }];
      expect(() => migrateP1Batches(db, batches, () => undefined)).toThrow('synthetic_later_failure');
      expect(version(db)).toBe(11);
      expect(tableExists(db, 'auth_users')).toBe(true);
      expect(tableExists(db, 'second_fixture')).toBe(false);
      failSecond = false;
      migrateP1Batches(db, batches, () => undefined);
      expect(firstExecutions).toBe(1);
      expect(version(db)).toBe(12);
    } finally { db.raw.close(); }
  });
});
