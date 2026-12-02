import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { migrateAuth } from '../src/auth/repository';
import { Db, openDatabase } from '../src/db';
import { migrateP1Batches, type P1BatchVersion, type P1MigrationBatch } from '../src/p1/migrations';
import { removeTestDir } from './helpers';

function version(db: Db): number | undefined {
  return db.get<{ version: number }>('SELECT MAX(version) AS version FROM schema_migrations')?.version;
}

function tableExists(db: Db, table: string): boolean {
  return db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table) !== undefined;
}

describe('P1 combined SQLite migrations', () => {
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
