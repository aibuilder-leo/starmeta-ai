import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listRepository, readRepositoryFile, writeRepositoryFile } from '../src/runtime-files';
import type { AttemptContext } from '../src/runtime';
import { removeTestDir } from './helpers';

function fixture(taskKind: 'coding' | 'review' = 'coding', nodeType = 'understand') {
  const dir = mkdtempSync(join(tmpdir(), 'starmate-path-guard-'));
  const repo = join(dir, 'repo');
  const home = join(dir, 'home');
  mkdirSync(repo); mkdirSync(home); mkdirSync(join(repo, 'src')); mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, 'README.md'), '# synthetic\n');
  writeFileSync(join(repo, 'src/ok.txt'), 'ok\n');
  writeFileSync(join(repo, '.git/config'), '[core]\n');
  writeFileSync(join(repo, '.env'), 'SYNTHETIC=1\n');
  const ctx: AttemptContext = {
    attemptId: 'a', taskId: 't', runId: 'r', epoch: 1, nodeType, cwd: repo, home, fence: () => undefined,
    snapshot: { goal: 'x', planHash: null, planConfirmed: nodeType === 'execute', allowedPaths: ['src/**'], answers: [],
      delivery: taskKind === 'review' ? 'report' : 'diff', publicNumber: 'T-1', taskKind,
      ...(nodeType === 'execute' ? { autonomyPolicy: 'v1_confirm' as const } : {}) },
  };
  return { dir, repo, home, ctx };
}

describe('R3 path guard: absolute, traversal and protected paths are rejected with no side effect', () => {
  it.each([
    '/', '/etc/passwd', '../outside.txt', 'src/../../outside.txt', '.git/config', '.env', '.env.production',
  ])('rejects read/list path %s', (path) => {
    const f = fixture();
    try {
      expect(() => readRepositoryFile(f.ctx, path, 1)).toThrow();
      expect(() => listRepository(f.ctx, path, false)).toThrow();
      // nothing was written outside the workspace
      expect(existsSync(join(f.dir, 'outside.txt'))).toBe(false);
    } finally { removeTestDir(f.dir); }
  });

  it('rejects writes to absolute, traversal and protected paths before touching the filesystem', () => {
    const f = fixture('coding', 'execute');
    try {
      for (const path of ['/tmp/starmate-guard.txt', '../outside.txt', 'src/../../outside.txt', '.git/config', '.env']) {
        expect(() => writeRepositoryFile(f.ctx, path, 'x')).toThrow();
      }
      expect(existsSync(join(f.dir, 'outside.txt'))).toBe(false);
      expect(readFileSync(join(f.repo, '.git/config'), 'utf8')).toBe('[core]\n');
      expect(readFileSync(join(f.repo, '.env'), 'utf8')).toBe('SYNTHETIC=1\n');
    } finally { removeTestDir(f.dir); }
  });

  it('keeps review tasks read-only even for in-repository paths', () => {
    const f = fixture('review', 'execute');
    try {
      expect(() => writeRepositoryFile(f.ctx, 'src/ok.txt', 'changed')).toThrow();
      expect(readFileSync(join(f.repo, 'src/ok.txt'), 'utf8')).toBe('ok\n');
    } finally { removeTestDir(f.dir); }
  });

  it('allows an in-scope file for a confirmed coding task', () => {
    const f = fixture('coding', 'execute');
    try {
      writeRepositoryFile(f.ctx, 'src/note.txt', 'written\n');
      expect(readFileSync(join(f.repo, 'src/note.txt'), 'utf8')).toBe('written\n');
    } finally { removeTestDir(f.dir); }
  });
});
