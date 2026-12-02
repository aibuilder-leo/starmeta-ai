import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { Db } from '../db';
import { migrateMetrics } from '../migrations';
import { migrateP1PreviewA } from './migration-plan';

export const P1_PREVIEW_FILENAME = 'starmate-p1-preview.sqlite';
const JOURNALS = ['-wal', '-shm', '-journal'];
const exact = (max: number) => z.string().min(1).max(max).refine((value) => value === value.trim() &&
  Array.from(value).every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127));
const viewersSchema = z.array(z.strictObject({
  projectId: exact(160),
  issuer: exact(2048).refine((value) => {
    try {
      const issuer = new URL(value);
      return issuer.protocol === 'https:' && !issuer.username && !issuer.password && !issuer.search && !issuer.hash;
    } catch { return false; }
  }),
  sub: exact(255),
})).max(1000);
export type P1PreviewViewer = z.infer<typeof viewersSchema>[number];

export interface P1PreviewOptions {
  sourcePath: string;
  shadowDir: string;
  viewers: readonly P1PreviewViewer[];
}

const marker = z.strictObject({
  formatVersion: z.literal(1),
  sourceSchemaVersion: z.union([z.literal(9), z.literal(10)]),
  sourceSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  sourceBytes: z.number().int().positive(),
  sourceModifiedAt: z.iso.datetime(),
  preparedAt: z.iso.datetime(),
});
export type P1PreviewSnapshotInfo = z.infer<typeof marker>;

function fail(reason: string): never {
  throw new Error('p1_preview_' + reason);
}

function safePath(path: string, kind: 'file' | 'dir'): { path: string; stat: Stats } {
  if (!path) fail('path_required');
  const absolute = resolve(path);
  const stat = lstatSync(absolute);
  if ((kind === 'file' && (!stat.isFile() || stat.nlink !== 1)) ||
      (kind === 'dir' && !stat.isDirectory()) || relative(absolute, realpathSync(absolute)) !== '') fail('unsafe_path');
  return { path: absolute, stat };
}

function checkSidecars(path: string, allowJournal = false): void {
  for (const suffix of JOURNALS) {
    const sidecar = path + suffix;
    if (!lstatSync(sidecar, { throwIfNoEntry: false })) continue;
    if (suffix !== '-journal' || !allowJournal) fail('unexpected_sidecar');
    safePath(sidecar, 'file');
  }
}

function sameObject(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameBackup(left: Stats, right: Stats): boolean {
  return sameObject(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function backupDigest(path: string, stat: Stats): string {
  const fd = openSync(path, 'r');
  try {
    if (!sameBackup(stat, fstatSync(fd))) fail('source_changed');
    const header = Buffer.alloc(100);
    // Opening even read-only in WAL mode may create sidecars. A captured standalone backup uses rollback format.
    if (readSync(fd, header) !== header.length || header.subarray(0, 16).toString() !== 'SQLite format 3\0' ||
        header[18] !== 1 || header[19] !== 1) fail('source_not_standalone');
    const sha = createHash('sha256').update(header);
    const chunk = Buffer.alloc(64 * 1024);
    let bytes: number;
    while ((bytes = readSync(fd, chunk)) !== 0) sha.update(chunk.subarray(0, bytes));
    return 'sha256:' + sha.digest('hex');
  } finally { closeSync(fd); }
}

function schemaVersion(db: Db): number | null | undefined {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")) return undefined;
  return db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM schema_migrations')?.version;
}

function verifyDatabase(db: Db): void {
  const results = db.all<{ quick_check: string }>('PRAGMA quick_check');
  if (results.length !== 1 || results[0]?.quick_check !== 'ok') fail('database_check_failed');
}

export function readP1PreviewSnapshotInfo(db: Db): P1PreviewSnapshotInfo {
  if (schemaVersion(db) !== 10 || !db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_preview_snapshot'")) {
    fail('marker_missing');
  }
  const result = marker.safeParse(db.get(`
    SELECT format_version AS formatVersion,source_schema_version AS sourceSchemaVersion,source_sha256 AS sourceSha256,
      source_bytes AS sourceBytes,source_modified_at AS sourceModifiedAt,prepared_at AS preparedAt
    FROM p1_preview_snapshot WHERE singleton=1 AND source_kind='sqlite_backup'`));
  if (!result.success) fail('marker_invalid');
  return result.data;
}

function installViewers(db: Db, viewers: readonly P1PreviewViewer[]): void {
  for (const { projectId, issuer, sub } of viewers) {
    if (!db.get('SELECT id FROM projects WHERE id=?', projectId)) fail('project_not_found');
    db.run(`INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,'预发试点用户')
      ON CONFLICT(issuer,sub) DO NOTHING`, randomUUID(), issuer, sub);
    db.run(`INSERT INTO p1_project_members(project_id,user_id,role)
      SELECT ?,id,'viewer' FROM auth_users WHERE issuer=? AND sub=?`, projectId, issuer, sub);
  }
}

function prepareShadow(path: string, info: P1PreviewSnapshotInfo, viewers: readonly P1PreviewViewer[]): void {
  chmodSync(path, 0o600);
  const db = new Db(new DatabaseSync(path));
  try {
    db.exec('PRAGMA foreign_keys=ON');
    if (info.sourceSchemaVersion === 9) migrateMetrics(db);
    db.tx(() => {
      db.exec(`CREATE TABLE p1_preview_snapshot (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        format_version INTEGER NOT NULL CHECK(format_version=1),
        source_kind TEXT NOT NULL CHECK(source_kind='sqlite_backup'),
        source_schema_version INTEGER NOT NULL CHECK(source_schema_version IN (9,10)),
        source_sha256 TEXT NOT NULL, source_bytes INTEGER NOT NULL CHECK(source_bytes>0),
        source_modified_at TEXT NOT NULL, prepared_at TEXT NOT NULL
      ) STRICT`);
      db.run(`INSERT INTO p1_preview_snapshot VALUES (1,1,'sqlite_backup',?,?,?,?,?)`,
        info.sourceSchemaVersion, info.sourceSha256, info.sourceBytes, info.sourceModifiedAt, info.preparedAt);
      migrateP1PreviewA(db);
      installViewers(db, viewers);
    });
    readP1PreviewSnapshotInfo(db);
    verifyDatabase(db);
  } finally { db.raw.close(); }
}

/** Prepare from a separate, captured v9 or v10 SQLite backup and atomically publish a fresh shadow copy. */
export async function prepareP1PreviewSnapshot(options: P1PreviewOptions): Promise<P1PreviewSnapshotInfo> {
  const parsed = viewersSchema.safeParse(options.viewers);
  if (!parsed.success) fail('viewers_invalid');
  const viewers = parsed.data;
  const scopes = new Set(viewers.map(({ projectId, issuer, sub }) => JSON.stringify([projectId, issuer, sub])));
  if (scopes.size !== viewers.length) fail('viewers_duplicate');

  const directory = safePath(options.shadowDir, 'dir');
  const source = safePath(options.sourcePath, 'file');
  const sourceRelative = relative(directory.path, source.path);
  if (!isAbsolute(sourceRelative) && !sourceRelative.startsWith('..' + sep)) fail('source_inside_shadow');
  const destination = join(directory.path, P1_PREVIEW_FILENAME);
  if (lstatSync(destination, { throwIfNoEntry: false })) fail('destination_exists');
  checkSidecars(destination);
  checkSidecars(source.path);
  const sha = backupDigest(source.path, source.stat);
  if (!sameBackup(source.stat, safePath(source.path, 'file').stat)) fail('source_changed');

  const staging = safePath(mkdtempSync(join(directory.path, '.p1-preview-')), 'dir');
  const copy = join(staging.path, 'copy.sqlite');
  try {
    const original = new Db(new DatabaseSync(source.path, { readOnly: true }));
    let sourceSchemaVersion: 9 | 10;
    try {
      const version = schemaVersion(original);
      if ((version !== 9 && version !== 10) || original.get("SELECT 1 FROM sqlite_master WHERE name='p1_preview_snapshot'")) {
        fail('source_schema_invalid');
      }
      sourceSchemaVersion = version;
      verifyDatabase(original);
      await backup(original.raw, copy);
    } finally { original.raw.close(); }
    if (!sameBackup(source.stat, safePath(source.path, 'file').stat) || sha !== backupDigest(source.path, source.stat)) fail('source_changed');
    checkSidecars(source.path);
    const info = marker.parse({
      formatVersion: 1, sourceSchemaVersion, sourceSha256: sha, sourceBytes: source.stat.size,
      sourceModifiedAt: source.stat.mtime.toISOString(), preparedAt: new Date().toISOString(),
    });
    prepareShadow(copy, info, viewers);
    if (!sameObject(directory.stat, safePath(directory.path, 'dir').stat)) fail('shadow_changed');
    // Same-volume link creation is atomic and refuses to replace any existing destination, including symlinks.
    checkSidecars(destination);
    linkSync(copy, destination);
    return info;
  } finally {
    const current = safePath(staging.path, 'dir');
    if (!sameObject(staging.stat, current.stat) || dirname(current.path) !== directory.path) fail('shadow_changed');
    rmSync(current.path, { recursive: true });
  }
}

/** The business connection is read-only. The auth connection can write login and logout state. */
export function openP1PreviewSnapshot(shadowDir: string, options: { readOnly?: boolean } = {}): Db {
  const directory = safePath(shadowDir, 'dir');
  const { path } = safePath(join(directory.path, P1_PREVIEW_FILENAME), 'file');
  checkSidecars(path, true);
  const db = new Db(new DatabaseSync(path, { readOnly: options.readOnly ?? false }));
  try {
    readP1PreviewSnapshotInfo(db);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF');
    return db;
  } catch (error) {
    db.raw.close();
    throw error;
  }
}
