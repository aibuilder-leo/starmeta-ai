import { DatabaseSync } from 'node:sqlite';
import { SCHEMA } from './schema';
import { migrateP1Batches } from './p1/migrations';
import type { P1MigrationPlan } from './p1/migration-plan';
import { migrateRdConfiguration, migrateV2Sessions, migrateV3Triggers, migrateV4Runners, migrateV5Knowledge, migrateV6KnowledgeSnapshots, migrateV7Resident, migrateV8Duties, migrateMetrics, migrateTaskLifecycle, migrateQuestionAnswers, migrateLocalEmployeeAssignments } from './migrations';

export class Db {
  constructor(readonly raw: DatabaseSync) {}

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  run(sql: string, ...params: Array<string | number | bigint | null>): { changes: number; lastInsertRowid: number } {
    const result = this.raw.prepare(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  get<T>(sql: string, ...params: Array<string | number | bigint | null>): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: Array<string | number | bigint | null>): T[] {
    return this.raw.prepare(sql).all(...params) as unknown as T[];
  }

  tx<T>(fn: () => T): T {
    this.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.exec('ROLLBACK'); } catch { /* 事务已结束 */ }
      throw error;
    }
  }
}

export function openDatabase(path: string, options: { p1?: P1MigrationPlan } = {}): Db {
  const raw = new DatabaseSync(path);
  const db = new Db(raw);
  try {
    if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_preview_snapshot'")) {
      throw new Error('P1 preview snapshot requires the read-only preview server');
    }
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec('PRAGMA foreign_keys = ON');
    raw.exec('PRAGMA busy_timeout = 3000');
    const migrations = db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
    const maxVersion = options.p1?.batches.at(-1)?.version ?? 10;
    if (migrations && (db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM schema_migrations')?.version ?? 0) > maxVersion) {
      throw new Error('Database schema version is newer than this server');
    }
    db.exec(SCHEMA);
    const version = db.get<{ version: number }>('SELECT version FROM schema_migrations WHERE version = 1');
    if (!version) db.run('INSERT INTO schema_migrations(version) VALUES (1)');
    migrateRdConfiguration(db);
    migrateV2Sessions(db);
    migrateV3Triggers(db);
    db.exec('CREATE INDEX IF NOT EXISTS outbox_session_channel ON outbox(channel,session_id)');
    migrateV4Runners(db);
    migrateV5Knowledge(db);
    migrateV6KnowledgeSnapshots(db);
    migrateV7Resident(db);
    migrateV8Duties(db);
    migrateMetrics(db);
    migrateTaskLifecycle(db);
    if (options.p1) migrateP1Batches(db, options.p1.batches, options.p1.beforeBatch);
    else migrateLocalEmployeeAssignments(db, Boolean(migrations));
    migrateQuestionAnswers(db);
    return db;
  } catch (error) {
    raw.close();
    throw error;
  }
}
