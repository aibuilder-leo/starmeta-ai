import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';

/**
 * 同一数据目录只允许一个 starmate-server。
 * 用独立的 SQLite 文件持有 EXCLUSIVE 事务，直到进程释放。
 * 这只保证单主机单调度进程，不能把外部副作用变成恰好一次。
 */
export function acquireDataDirLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const raw = new DatabaseSync(join(dataDir, '.server.lock.sqlite'));
  raw.exec('PRAGMA busy_timeout = 200');
  try {
    raw.exec('BEGIN EXCLUSIVE');
  } catch {
    raw.close();
    throw new RdError(ErrorCodes.lock_held, '同一数据目录已有 starmate-server 在运行');
  }
  return () => {
    try { raw.close(); } catch { /* 已关闭 */ }
  };
}
