/**
 * 备份恢复演练：校验最新（或指定）的备份，恢复到临时文件，只读打开并核对完整性与关键表行数。
 * 不触碰在线数据库。用法：
 *   pnpm exec tsx apps/rd-server/scripts/backup-drill.ts --dir <backups 或异地副本目录> [--file starmate-YYYY-MM-DD.sqlite]
 * 退出码：0 演练通过；2 参数或备份缺失；3 校验失败。
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { latestBackup, snapshotIntegrity, verifyBackupIn } from '../src/backup';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const dirArg = arg('--dir');
if (!dirArg) {
  process.stderr.write('用法：backup-drill.ts --dir <备份目录> [--file <文件名>]\n');
  process.exit(2);
}
const directory = resolve(dirArg);
const file = arg('--file') ?? latestBackup(directory);
if (!file) {
  process.stderr.write(JSON.stringify({ ok: false, reason: 'no_backup', directory }) + '\n');
  process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), 'starmate-drill-'));
let exitCode = 3;
try {
  const started = Date.now();
  const manifest = verifyBackupIn(directory, file);
  const restored = join(work, 'restored.sqlite');
  copyFileSync(join(directory, file), restored);
  const integrity = snapshotIntegrity(restored);
  const db = new DatabaseSync(restored, { readOnly: true });
  const counts: Record<string, number> = {};
  try {
    for (const table of ['projects', 'employees', 'tasks', 'audit_log', 'schema_migrations']) {
      const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
      counts[table] = exists ? Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n) : -1;
    }
  } finally { db.close(); }
  let chatIntegrity: string | undefined;
  if (manifest.chat) {
    const second = join(work, 'starmate-chats.sqlite');
    copyFileSync(join(directory, manifest.chat.file), second);
    chatIntegrity = snapshotIntegrity(second);
    const chat = new DatabaseSync(second, { readOnly: true });
    try {
      for (const table of ['chats', 'chat_turns']) {
        counts[table] = Number((chat.prepare('SELECT COUNT(*) AS n FROM ' + table).get() as { n: number }).n);
      }
    } finally { chat.close(); }
  }
  const ok = (!manifest.chat || chatIntegrity === 'ok') && integrity === 'ok' && counts.schema_migrations !== -1 && counts.projects !== -1;
  process.stdout.write(JSON.stringify({ ok, file, createdAt: manifest.createdAt, bytes: manifest.bytes, chatIntegrity, chatBytes: manifest.chat?.bytes, integrity, counts,
    ageHours: Math.round((Date.now() - Date.parse(manifest.createdAt)) / 36e5), elapsedMs: Date.now() - started }) + '\n');
  exitCode = ok ? 0 : 3;
} catch (error) {
  process.stderr.write(JSON.stringify({ ok: false, file, reason: error instanceof Error ? error.message : 'drill_failed' }) + '\n');
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(exitCode);
