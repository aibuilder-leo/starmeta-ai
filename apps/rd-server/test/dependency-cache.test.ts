import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectCommand } from '@starmeta-ai/contracts/rd';
import { dependencyCacheKey, restoreDependencyCache, saveDependencyCache } from '../src/dependency-cache';
import { removeTestDir } from './helpers';
import { gitOk } from '../src/git';

let root: string;
let repoPath: string;
let cacheRoot: string;
const command: ProjectCommand = { id: 'prepare', kind: 'prepare', command: 'pnpm install --offline --frozen-lockfile', required: true, cwd: '.', timeoutMs: 30_000, resultFormat: 'exit_code' };
const input = () => ({ repoPath, cacheRoot, commands: [command], environmentVersion: 'test-v1' });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rd-dependency-cache-'));
  repoPath = join(root, 'repo'); cacheRoot = join(root, 'cache');
  mkdirSync(repoPath);
  writeFileSync(join(repoPath, 'package.json'), '{"name":"synthetic-fixture","version":"1.0.0"}\n');
  writeFileSync(join(repoPath, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  gitOk(repoPath, ['init', '-q'], root);
  gitOk(repoPath, ['add', '.'], root);
  gitOk(repoPath, ['commit', '-qm', 'cache fixture'], root);
});
afterEach(() => { removeTestDir(root); });

function modules() {
  const path = join(repoPath, 'node_modules');
  mkdirSync(join(path, '.pnpm/example@1.0.0/node_modules/example'), { recursive: true });
  mkdirSync(join(path, '.bin'));
  writeFileSync(join(path, '.pnpm/example@1.0.0/node_modules/example/index.js'), 'export const value = 1;\n');
  writeFileSync(join(path, '.pnpm/example@1.0.0/node_modules/example/cli.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
  symlinkSync('.pnpm/example@1.0.0/node_modules/example', join(path, 'example'));
  symlinkSync(join(path, '.pnpm/example@1.0.0/node_modules/example/cli.js'), join(path, '.bin/example'));
  return path;
}

describe('controlled node_modules dependency cache', () => {
  it('keys package/lock/workspace inputs, approved commands and environment, never node_modules', async () => {
    const first = await dependencyCacheKey(input());
    modules();
    expect(await dependencyCacheKey(input())).toBe(first);
    expect(await dependencyCacheKey({ ...input(), environmentVersion: 'test-v2' })).not.toBe(first);
    expect(await dependencyCacheKey({ ...input(), commands: [{ ...command, command: 'npm ci --offline' }] })).not.toBe(first);
    writeFileSync(join(repoPath, 'pnpm-lock.yaml'), 'lockfileVersion: 9\nchanged: true\n');
    expect(await dependencyCacheKey(input())).not.toBe(first);
    const changedLock = await dependencyCacheKey(input());
    mkdirSync(join(repoPath, 'packages/a'), { recursive: true });
    writeFileSync(join(repoPath, 'packages/a/package.json'), '{"name":"a"}');
    gitOk(repoPath, ['add', 'packages/a/package.json'], root);
    expect(await dependencyCacheKey(input())).not.toBe(changedLock);
  });

  it('does not reuse dependencies when prepare source changes despite identical locks and command text', async () => {
    mkdirSync(join(repoPath, 'scripts'));
    writeFileSync(join(repoPath, 'scripts/prepare.js'), 'export const dependencyPatch = 1;\n');
    gitOk(repoPath, ['add', 'scripts/prepare.js'], root);
    gitOk(repoPath, ['commit', '-qm', 'prepare source'], root);
    modules();
    const cached = await saveDependencyCache(input());
    expect(cached.status).toBe('saved');
    rmSync(join(repoPath, 'node_modules'), { recursive: true });
    writeFileSync(join(repoPath, 'scripts/prepare.js'), 'export const dependencyPatch = 2;\n');
    gitOk(repoPath, ['commit', '-qam', 'different prepare source'], root);
    expect(await dependencyCacheKey(input())).not.toBe(cached.key);
    expect((await restoreDependencyCache(input())).status).toBe('miss');
  });

  it('restores an independently hashed pnpm-style tree with internal links and executable mode', async () => {
    const path = modules();
    const saved = await saveDependencyCache(input());
    expect(saved).toMatchObject({ status: 'saved' });
    rmSync(path, { recursive: true });
    const restored = await restoreDependencyCache(input());
    expect(restored.status).toBe('hit');
    expect(readFileSync(join(path, 'example/index.js'), 'utf8')).toBe('export const value = 1;\n');
    expect(readlinkSync(join(path, '.bin/example'))).toBe('../.pnpm/example@1.0.0/node_modules/example/cli.js');
    expect(statSync(join(path, '.bin/example')).mode & 0o111).not.toBe(0);
    expect((await saveDependencyCache(input())).status).toBe('saved');
  });

  it('returns a cache miss on input changes and never overwrites existing dependencies', async () => {
    const path = modules();
    await saveDependencyCache(input());
    expect((await restoreDependencyCache(input())).status).toBe('skipped');
    rmSync(path, { recursive: true });
    writeFileSync(join(repoPath, 'package.json'), '{"name":"changed"}');
    expect((await restoreDependencyCache(input())).status).toBe('miss');
  });

  it('rejects external, dangling and cyclic symlinks without exposing their targets', async () => {
    const path = join(repoPath, 'node_modules');
    mkdirSync(path);
    writeFileSync(join(root, 'outside.txt'), 'synthetic private data');
    symlinkSync(join(root, 'outside.txt'), join(path, 'escape'));
    expect(await saveDependencyCache(input())).toMatchObject({ status: 'rejected', reason: 'symlink_escape' });
    rmSync(join(path, 'escape'));
    symlinkSync('missing', join(path, 'dangling'));
    expect(await saveDependencyCache(input())).toMatchObject({ status: 'rejected', reason: 'unresolved_symlink' });
    rmSync(join(path, 'dangling'));
    symlinkSync('cycle', join(path, 'cycle'));
    expect(await saveDependencyCache(input())).toMatchObject({ status: 'rejected', reason: 'unresolved_symlink' });
  });

  it('rejects modified payloads or unknown metadata rather than trusting a directory name', async () => {
    const path = modules();
    const saved = await saveDependencyCache(input());
    const target = join(cacheRoot, saved.key.slice(7));
    const cachedFile = join(target, 'node_modules/.pnpm/example@1.0.0/node_modules/example/index.js');
    chmodSync(cachedFile, 0o600);
    writeFileSync(cachedFile, 'modified cache payload');
    rmSync(path, { recursive: true });
    expect(await restoreDependencyCache(input())).toMatchObject({ status: 'rejected', reason: 'cache_content_mismatch' });
    const manifestPath = join(target, 'manifest.json');
    chmodSync(manifestPath, 0o600);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.unknownHook = 'must not execute';
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect((await restoreDependencyCache(input())).status).toBe('rejected');
  });

  it('atomically publishes a matching cache under concurrent saves', async () => {
    modules();
    const saved = await Promise.all([saveDependencyCache(input()), saveDependencyCache(input())]);
    expect(saved.map((result) => result.status)).toEqual(['saved', 'saved']);
    expect(saved[0]?.key).toBe(saved[1]?.key);
    rmSync(join(repoPath, 'node_modules'), { recursive: true });
    expect((await restoreDependencyCache(input())).status).toBe('hit');
  });
});
