import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openChatDatabase } from '../src/chat/service';
import { openDatabase } from '../src/db';
import { dailyBackupName, latestBackup, runDailyBackup, snapshotDatabases, verifyBackup, verifyBackupIn, restoreBackupTo, DAILY_BACKUP_RETENTION } from '../src/backup';
import { bwrapLaunchArgs, minimalChildEnvironment, sandboxPlatform } from '../src/runtime-sandbox';
import { removeTestDir } from './helpers';

/**
 * V14 控制面上云：OS 隔离参数、部署产物与每日备份的回归。
 * 真实集群部署与容器内验证需要用户授权，这里只证明平台边界的实现与拒绝行为。
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const cwd = tmpdir();
const home = tmpdir();

describe('V14 Linux 容器隔离（bubblewrap 参数）', () => {
  it('断网模式新建全部命名空间，只读绑定系统与检出目录，可写只有白名单', () => {
    const { args, policy } = bwrapLaunchArgs({ executable: process.execPath, args: ['--version'], cwd, home,
      readRoots: [repoRoot], writeRoots: [cwd], network: 'none' });
    expect(args).toContain('--unshare-net');
    expect(args).toContain('--unshare-user');
    expect(args).toContain('--unshare-pid');
    expect(args).not.toContain('--proc');
    expect(args).toContain('--die-with-parent');
    expect(args).toContain('--tmpfs');
    expect(args).toContain('--clearenv');
    expect(args.indexOf('--clearenv')).toBeLessThan(args.indexOf('--setenv'));
    expect(args).toContain('--bind');
    expect(args).toContain('--ro-bind');
    expect(JSON.parse(policy)).toMatchObject({ platform: 'linux-bwrap', network: 'none', loopbackSocketPath: null });
    // 最小环境里没有控制面凭证。
    const env = minimalChildEnvironment(home);
    expect(env).not.toHaveProperty('STARMATE_MODEL_API_KEY');
    expect(env).not.toHaveProperty('GITLAB_TOKEN');
    expect(env.DSH_TELEMETRY_DISABLED).toBe('1');
  });

  it('only binds declared roots and executable paths, leaving their ancestors empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-bwrap-mounts-'));
    try {
      const checkout = join(dir, 'workspace', 'repo');
      const scratch = join(dir, 'runtime', 'attempt');
      const depDir = join(dir, 'application', 'deps');
      for (const path of [checkout, scratch, depDir]) mkdirSync(path, { recursive: true });
      const config = join(dirname(depDir), 'worker.json');
      writeFileSync(config, '{}');
      const { args, policy } = bwrapLaunchArgs({ executable: process.execPath, args: [], cwd: checkout, home: scratch,
        readRoots: [depDir, config], writeRoots: [scratch], network: 'none' });
      const read = args.flatMap((arg, index) => arg === '--ro-bind' ? [args[index + 1]] : []);
      const write = args.flatMap((arg, index) => arg === '--bind' ? [args[index + 1]] : []);
      expect(read).toEqual(expect.arrayContaining([checkout, depDir, config, process.execPath].map((path) => realpathSync(path))));
      expect(write).toEqual([realpathSync(scratch)]);
      const root = parse(realpathSync(dir)).root;
      for (const ancestor of [dir, dirname(checkout), dirname(scratch), dirname(depDir)]) {
        expect([...read, ...write]).not.toContain(realpathSync(ancestor));
        expect(JSON.parse(policy).read).not.toContain(realpathSync(ancestor));
      }
      expect([...read, ...write]).not.toContain(root);
      expect(() => bwrapLaunchArgs({ executable: process.execPath, args: [], cwd: checkout, home: scratch,
        readRoots: [root], writeRoots: [scratch], network: 'none' })).toThrow('runtime.invalid_sandbox_path');
    } finally { removeTestDir(dir); }
  });

  it('retains an explicitly requested symlink without binding its host parent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-bwrap-alias-'));
    try {
      const realDir = realpathSync(dir);
      const target = join(realDir, 'store', 'entry');
      const alias = join(realDir, 'runtime', 'plugins');
      mkdirSync(target, { recursive: true });
      mkdirSync(dirname(alias));
      symlinkSync(target, alias, 'junction');
      const { args } = bwrapLaunchArgs({ executable: process.execPath, args: [], cwd: target, home: target,
        readRoots: [alias], writeRoots: [], network: 'none' });
      const symlink = args.indexOf('--symlink');
      expect(args.slice(symlink, symlink + 3)).toEqual(['--symlink', target, alias]);
      expect(args).not.toContain(dirname(alias));
      expect(args).not.toContain(dirname(target));
    } finally { removeTestDir(dir); }
  });

  it('回环代理模式没有 unix socket 时拒绝启动（不降级为全回环）', () => {
    expect(() => bwrapLaunchArgs({ executable: process.execPath, args: [], cwd, home, readRoots: [], writeRoots: [],
      network: 'loopback-proxy' })).toThrow('runtime.linux_loopback_proxy_unsupported');
    const launch = { executable: process.execPath, args: [], cwd, home, readRoots: [], writeRoots: [] };
    const socketPath = join(home, 'model.sock');
    const { args, policy } = bwrapLaunchArgs({ ...launch, network: 'loopback-proxy', proxyPort: 10001, loopbackSocketPath: socketPath });
    expect(args).toContain('--unshare-net');
    const socketBind = args.indexOf('--bind');
    expect(args.slice(socketBind, socketBind + 3)).toEqual(['--bind', socketPath, socketPath]);
    expect(JSON.parse(policy).loopbackSocketPath).toBe(socketPath);
    expect(bwrapLaunchArgs({ ...launch, network: 'none', loopbackSocketPath: socketPath }).args).not.toContain(socketPath);
    expect(() => bwrapLaunchArgs({ ...launch, network: 'loopback-proxy', loopbackSocketPath: parse(home).root }))
      .toThrow('runtime.invalid_sandbox_path');
  });

  it('当前平台隔离实现可识别（macOS Seatbelt 或 Linux bwrap）', () => {
    const supported = process.platform === 'darwin' ||
      (process.platform === 'linux' && ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].some(existsSync));
    expect(sandboxPlatform()).toBe(supported ? (process.platform === 'darwin' ? 'macos-seatbelt' : 'linux-bwrap') : null);
  });
});

describe('V14 部署产物（deploy/）', () => {
  const dockerfile = readFileSync(join(repoRoot, 'deploy/Dockerfile'), 'utf8');
  const entrypoint = readFileSync(join(repoRoot, 'deploy/entrypoint.sh'), 'utf8');
  const envExample = readFileSync(join(repoRoot, 'deploy/env.example'), 'utf8');

  it('镜像以非 root 运行、安装 bubblewrap，且不含任何凭证值', () => {
    expect(dockerfile).toMatch(/USER 10000:10000/);
    expect(dockerfile).toContain('bubblewrap');
    expect(dockerfile).toContain('tini');
    expect(dockerfile).toContain('--frozen-lockfile');
    expect(dockerfile).toContain('HEALTHCHECK');
    // 镜像里出现真实值特征即视为泄漏。
    expect(dockerfile).not.toMatch(/sk-[A-Za-z0-9]{10,}|glpat-[A-Za-z0-9]{10,}/);
    // 清单只列名字：凭证类变量不能带值。
    expect(envExample).not.toMatch(/^\w*(?:TOKEN|KEY|SECRET|PASSWORD)\w*=\S+/m);
  });

  it('入口脚本在缺少隔离或数据目录不可写时失败关闭', () => {
    expect(entrypoint).toContain('set -eu');
    expect(entrypoint).toContain('command -v bwrap');
    expect(entrypoint).toContain('exit 1');
    expect(entrypoint).toContain('exec node');
    expect(entrypoint).toContain('STARMATE_MODEL_BASE_URL');
  });
});

describe('V14 每日备份与恢复', () => {
  it('backs up paired WAL stores, drills a mirrored restore and rejects a damaged chat snapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-backup-pair-'));
    const db = openDatabase(join(dir, 'starmate.sqlite'));
    const chats = openChatDatabase(join(dir, 'starmate-chats.sqlite'));
    try {
      chats.run("INSERT INTO chats VALUES('x','owner','hello','0','0',0)");
      const mirrorDir = join(dir, 'mirror');
      const { manifest } = runDailyBackup(db, { dataDir: dir, mirrorDir, retention: 1, now: () => new Date('2026-12-01') });
      expect(manifest.format).toBe('pair-v2');
      const drill = spawnSync(process.execPath, ['--import', 'tsx', join(repoRoot, 'apps/rd-server/scripts/backup-drill.ts'), '--dir', mirrorDir], { encoding: 'utf8' });
      expect(JSON.parse(drill.stdout)).toMatchObject({ ok: true, chatIntegrity: 'ok', counts: { chats: 1, chat_turns: 0 } });
      mkdirSync(join(dir, 'cold'));
      const dest = join(dir, 'cold', 'starmate.sqlite');
      restoreBackupTo(dir, manifest.file, dest);
      const recovered = openChatDatabase(join(dir, 'cold', 'starmate-chats.sqlite'));
      try { expect(recovered.get('SELECT title FROM chats')).toEqual({ title: 'hello' }); } finally { recovered.raw.close(); }
      expect(() => restoreBackupTo(dir, manifest.file, dest)).toThrow('backup.destination_exists');
      writeFileSync(join(mirrorDir, manifest.chat!.file), 'broken');
      expect(() => verifyBackupIn(mirrorDir, manifest.file)).toThrow('backup.size_mismatch');
      runDailyBackup(db, { dataDir: dir, mirrorDir, retention: 1, now: () => new Date('2026-12-02') });
      for (const folder of [mirrorDir, join(dir, 'backups')]) expect(existsSync(join(folder, manifest.chat!.file))).toBe(false);
    } finally { chats.raw.close(); db.raw.close(); removeTestDir(dir); }
  });

  it('allows explicit paired migration recovery without promoting it to the daily backup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-backup-migration-'));
    const db = openDatabase(join(dir, 'starmate.sqlite'));
    const chats = openChatDatabase(join(dir, 'starmate-chats.sqlite'));
    try {
      const folder = join(dir, 'backups');
      mkdirSync(folder);
      for (const label of ['v16', 'owner-directory']) {
        const file = 'pre-p1-' + label + '-5dc92671-6346-43fd-a5f1-3ed9382c0c9f.sqlite';
        const manifest = snapshotDatabases(db, dir, folder, file);
        expect(verifyBackupIn(folder, file)).toEqual(manifest);
        expect(verifyBackup(dir, file).chat?.integrity).toBe('ok');
        expect(() => verifyBackup(dir, '../' + file)).toThrow('backup.invalid_name');
        expect(() => verifyBackup(dir, manifest.chat!.file)).toThrow('backup.invalid_name');
      }
      expect(latestBackup(folder)).toBeUndefined();
    } finally { chats.raw.close(); db.raw.close(); removeTestDir(dir); }
  });

  it('生成一致快照与清单，做完整性校验，并按保留份数清理', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-backup-'));
    try {
      const db = openDatabase(join(dir, 'starmate.sqlite'));
      try {
        db.run("INSERT INTO settings(key, value_json) VALUES ('probe', '1')");
        const now = new Date('2026-11-16T03:00:00.000Z');
        const first = runDailyBackup(db, { dataDir: dir, now: () => now });
        expect(first.manifest).toMatchObject({ file: dailyBackupName(now), integrity: 'ok' });
        expect(first.manifest.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
        // 恢复前校验：清单、大小与摘要一致。
        expect(verifyBackup(dir, first.manifest.file).sha256).toBe(first.manifest.sha256);
        const restored = join(dir, 'restored.sqlite');
        restoreBackupTo(dir, first.manifest.file, restored);
        expect(existsSync(restored)).toBe(true);
        // 同日重复运行覆盖同一份，不产生第二份。
        runDailyBackup(db, { dataDir: dir, now: () => now });
        expect(readdirSync(join(dir, 'backups')).filter((name) => name.endsWith('.sqlite'))).toHaveLength(1);
        // 超过保留份数时清理最旧的快照与其清单。
        for (let day = 1; day <= DAILY_BACKUP_RETENTION + 1; day += 1) {
          const next = new Date(Date.UTC(2026, 10, 16 + day, 3));
          runDailyBackup(db, { dataDir: dir, now: () => next });
        }
        expect(readdirSync(join(dir, 'backups')).filter((name) => name.endsWith('.sqlite'))).toHaveLength(DAILY_BACKUP_RETENTION);
      } finally { db.raw.close(); }
      // 备份文件名不合法时恢复校验拒绝。
      expect(() => verifyBackup(dir, '../starmate.sqlite')).toThrow('backup.invalid_name');
      mkdirSync(join(dir, 'backups'), { recursive: true });
      writeFileSync(join(dir, 'backups', 'starmate-1999-01-01.sqlite'), 'x');
      expect(() => verifyBackup(dir, 'starmate-1999-01-01.sqlite')).toThrow('backup.not_found');
    } finally { removeTestDir(dir); }
  });

  it('把快照写入异地副本并校验摘要；异地写入失败不影响本机备份，演练脚本可恢复最新副本', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-backup-mirror-'));
    try {
      const db = openDatabase(join(dir, 'starmate.sqlite'));
      const mirrorDir = join(dir, 'mirror');
      try {
        const now = new Date('2026-11-20T03:00:00.000Z');
        const result = runDailyBackup(db, { dataDir: dir, now: () => now, mirrorDir });
        expect(result).toMatchObject({ mirrored: true });
        expect(verifyBackupIn(mirrorDir, result.manifest.file).sha256).toBe(result.manifest.sha256);
        expect(latestBackup(mirrorDir)).toBe(result.manifest.file);
        writeFileSync(join(dir, 'not-a-directory'), 'x');
        const failed = runDailyBackup(db, { dataDir: dir, now: () => new Date('2026-11-21T03:00:00.000Z'), mirrorDir: join(dir, 'not-a-directory', 'mirror') });
        expect(failed).toMatchObject({ mirrored: false, mirrorError: 'backup.mirror_failed' });
        expect(verifyBackup(dir, failed.manifest.file).integrity).toBe('ok');
      } finally { db.raw.close(); }
      const drill = spawnSync(process.execPath, ['--import', 'tsx', join(repoRoot, 'apps/rd-server/scripts/backup-drill.ts'), '--dir', mirrorDir], { encoding: 'utf8' });
      expect(drill.status, drill.stderr).toBe(0);
      expect(JSON.parse(drill.stdout)).toMatchObject({ ok: true, file: 'starmate-2026-11-20.sqlite', integrity: 'ok' });
      const empty = spawnSync(process.execPath, ['--import', 'tsx', join(repoRoot, 'apps/rd-server/scripts/backup-drill.ts'), '--dir', join(dir, 'missing')], { encoding: 'utf8' });
      expect(empty.status).toBe(2);
    } finally { removeTestDir(dir); }
  });
});
