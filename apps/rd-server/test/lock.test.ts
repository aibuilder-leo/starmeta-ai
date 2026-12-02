import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { ErrorCodes } from '@starmeta-ai/contracts/rd';
import { acquireDataDirLock } from '../src/lock';

describe('数据目录锁', () => {
  it('第二个句柄拿不到同一目录的锁', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-lock-'));
    const release = acquireDataDirLock(dir);
    expect(() => acquireDataDirLock(dir)).toThrow(expect.objectContaining({ code: ErrorCodes.lock_held }));
    release();
    const again = acquireDataDirLock(dir);
    again();
  });

  it('另一个进程占用时启动失败', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-lock-proc-'));
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      import { mkdirSync } from 'node:fs';
      import { join } from 'node:path';
      const dir = process.argv[1];
      mkdirSync(dir, { recursive: true });
      const raw = new DatabaseSync(join(dir, '.server.lock.sqlite'));
      raw.exec('PRAGMA busy_timeout = 200');
      raw.exec('BEGIN EXCLUSIVE');
      process.stdout.write('locked\\n');
      setInterval(() => {}, 1000);
    `, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let held = '';
    child.stdout?.on('data', (chunk) => { held += String(chunk); });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child did not lock: ${held}`)), 4000);
      child.stdout?.on('data', () => {
        if (held.includes('locked')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    expect(() => acquireDataDirLock(dir)).toThrow(expect.objectContaining({ code: ErrorCodes.lock_held }));
    child.kill('SIGTERM');
    await once(child, 'exit');
  });
});
