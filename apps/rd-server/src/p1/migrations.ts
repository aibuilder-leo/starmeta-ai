import type { Db } from '../db';

export type P1BatchVersion = 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20;
export const P1_SCHEMA_VERSION = 20;
export type P1MigrationFragment = (db: Db) => void;

export interface P1MigrationBatch {
  version: P1BatchVersion;
  a: P1MigrationFragment;
  b: P1MigrationFragment;
}

function currentVersion(db: Db): number {
  return db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM schema_migrations')?.version ?? 0;
}

function requireSync(result: unknown): void {
  if (result instanceof Promise) {
    void result.catch(() => undefined);
    throw new Error('p1_migration_must_be_synchronous');
  }
}

/** Apply only complete A/B batches. The caller takes a durable backup before each pending batch. */
export function migrateP1Batches(db: Db, batches: readonly P1MigrationBatch[], beforeBatch: (db: Db, version: P1BatchVersion) => void): void {
  const applied = currentVersion(db);
  if (applied < 10 || applied > P1_SCHEMA_VERSION) throw new Error('p1_migration_unsupported_schema');
  let previous = 10;
  let next = applied + 1;
  const pending: P1MigrationBatch[] = [];
  for (const batch of batches) {
    if (!Number.isInteger(batch.version) || batch.version <= previous || batch.version > P1_SCHEMA_VERSION) throw new Error('p1_migration_order_invalid');
    if (typeof batch.a !== 'function' || typeof batch.b !== 'function') throw new Error('p1_migration_fragment_missing');
    previous = batch.version;
    if (batch.version <= applied) continue;
    if (batch.version !== next) throw new Error('p1_migration_gap');
    pending.push(batch);
    next += 1;
  }
  if (pending.length && typeof beforeBatch !== 'function') throw new Error('p1_migration_backup_required');
  for (const { version, a, b } of pending) {
    requireSync(beforeBatch(db, version));
    db.tx(() => {
      if (currentVersion(db) !== version - 1) throw new Error('p1_migration_schema_changed');
      requireSync(a(db));
      requireSync(b(db));
      if (currentVersion(db) !== version - 1) throw new Error('p1_migration_fragment_changed_version');
      db.run('INSERT INTO schema_migrations(version) VALUES (?)', version);
    });
  }
}
