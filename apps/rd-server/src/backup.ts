import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Db } from './db';

/**
 * 每日备份（技术方案 9.1 / 开发计划 V14）：`VACUUM INTO` 生成一致的数据库快照，
 * 写清单（大小 + 摘要）并做一次 `PRAGMA integrity_check`，再按保留天数清理旧备份。
 *
 * 备份只写数据目录下的 `backups/`（Git 忽略的部署目录），**不含凭证**：清单里只有
 * 文件名、大小、摘要与时间。恢复步骤见 `deploy/README.md`（需要停机，不在本模块执行）。
 */
export interface BackupManifest {
  file: string;
  bytes: number;
  sha256: string;
  createdAt: string;
  integrity: string;
}

export interface BackupOptions {
  dataDir: string;
  /** 保留最近多少份每日备份（默认 7 份）。 */
  retention?: number;
  now?: () => Date;
  /** 异地副本目录（另一块卷或同步到对象存储的目录）；复制后校验摘要并按同样的保留数清理。 */
  mirrorDir?: string;
}

export const DAILY_BACKUP_RETENTION = 7;

function sha256File(path: string): string {
  return `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

/** 备份文件名按 UTC 日期，同一天重复运行为幂等覆盖。 */
export function dailyBackupName(now: Date): string {
  return `starmate-${now.toISOString().slice(0, 10)}.sqlite`;
}

/**
 * 执行一次每日备份。返回本次清单与清理掉的旧文件。
 * 失败即抛出（由调度器记录），不静默跳过。
 */
export function runDailyBackup(db: Db, options: BackupOptions): { manifest: BackupManifest; removed: string[]; mirrored: boolean; mirrorError?: string } {
  const now = options.now?.() ?? new Date();
  const retention = Math.max(1, Math.trunc(options.retention ?? DAILY_BACKUP_RETENTION));
  const directory = join(options.dataDir, 'backups');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = dailyBackupName(now);
  const target = join(directory, file);
  if (existsSync(target)) rmSync(target, { force: true });
  // `VACUUM INTO` 生成一致快照（WAL 下的在线备份），不复制正在写入的文件。
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  const integrity = snapshotIntegrity(target);
  if (integrity !== 'ok') {
    rmSync(target, { force: true });
    throw new Error('backup.integrity_check_failed');
  }
  const manifest: BackupManifest = { file, bytes: statSync(target).size, sha256: sha256File(target), createdAt: now.toISOString(), integrity };
  writeFileSync(join(directory, `${file}.json`), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  // 只保留最近 N 份每日快照（含其清单）。
  const removed = pruneSnapshots(directory, retention);
  if (!options.mirrorDir) return { manifest, removed, mirrored: false };
  try {
    mirrorBackup(directory, options.mirrorDir, manifest, retention);
    return { manifest, removed, mirrored: true };
  } catch (error) {
    return { manifest, removed, mirrored: false, mirrorError: error instanceof Error ? error.message : 'backup.mirror_failed' };
  }
}

/** 对快照文件本身做完整性检查（只读打开，不影响在线数据库）。 */
export function snapshotIntegrity(path: string): string {
  const snapshot = new DatabaseSync(path, { readOnly: true });
  try {
    return (snapshot.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined)?.integrity_check ?? 'unknown';
  } finally {
    snapshot.close();
  }
}

function pruneSnapshots(directory: string, retention: number): string[] {
  const snapshots = readdirSync(directory).filter((name) => /^starmate-\d{4}-\d{2}-\d{2}\.sqlite$/.test(name)).sort();
  const removed = snapshots.slice(0, Math.max(0, snapshots.length - retention));
  for (const name of removed) {
    rmSync(join(directory, name), { force: true });
    rmSync(join(directory, `${name}.json`), { force: true });
  }
  return removed;
}

/** 把本次快照复制到异地目录：先写临时文件、校验摘要再改名，避免留下半份文件。 */
export function mirrorBackup(sourceDir: string, mirrorDir: string, manifest: BackupManifest, retention = DAILY_BACKUP_RETENTION): void {
  const partial = join(mirrorDir, `.${manifest.file}.partial`);
  try {
    mkdirSync(mirrorDir, { recursive: true, mode: 0o700 });
    copyFileSync(join(sourceDir, manifest.file), partial);
    if (sha256File(partial) !== manifest.sha256) throw new Error('backup.mirror_digest_mismatch');
    renameSync(partial, join(mirrorDir, manifest.file));
    writeFileSync(join(mirrorDir, `${manifest.file}.json`), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  } catch (error) {
    try { rmSync(partial, { force: true }); } catch { /* The mirror directory itself may be unavailable. */ }
    throw error instanceof Error && error.message.startsWith('backup.') ? error : new Error('backup.mirror_failed');
  }
  pruneSnapshots(mirrorDir, Math.max(1, Math.trunc(retention)));
}

/** 最新的一份备份文件名；目录为空时返回 undefined。 */
export function latestBackup(directory: string): string | undefined {
  if (!existsSync(directory)) return undefined;
  return readdirSync(directory).filter((name) => /^starmate-\d{4}-\d{2}-\d{2}\.sqlite$/.test(name)).sort().at(-1);
}

/** 校验任意目录中的备份（本机 backups/ 或异地副本）。 */
export function verifyBackupIn(directory: string, file: string): BackupManifest {
  if (!/^starmate-\d{4}-\d{2}-\d{2}\.sqlite$/.test(file)) throw new Error('backup.invalid_name');
  const path = join(directory, file);
  const manifestPath = `${path}.json`;
  if (!existsSync(path) || !existsSync(manifestPath)) throw new Error('backup.not_found');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
  if (manifest.bytes !== statSync(path).size) throw new Error('backup.size_mismatch');
  if (manifest.sha256 !== sha256File(path)) throw new Error('backup.digest_mismatch');
  return manifest;
}

/** 恢复前的校验：清单存在、摘要与大小一致、`integrity_check` 通过。 */
export function verifyBackup(dataDir: string, file: string): BackupManifest {
  return verifyBackupIn(join(dataDir, 'backups'), file);
}

/** 复制备份到目标路径（恢复时由运维执行，需要停机；本模块不替换在线数据库）。 */
export function restoreBackupTo(dataDir: string, file: string, destination: string): void {
  const manifest = verifyBackup(dataDir, file);
  copyFileSync(join(dataDir, 'backups', manifest.file), destination);
}
