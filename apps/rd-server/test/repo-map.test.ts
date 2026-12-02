import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { buildRepoMap } from '../src/repo-map';
import { makeExecutionInput } from '../src/runners/input';
import type { AttemptContext } from '../src/runtime';
import { localWorkspaceBackend } from '../src/runtime-files';
import { removeTestDir } from './helpers';

it('uses bounded guarded paths and parses raw package scripts without exposing commands', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-map-'));
  try {
    const context: AttemptContext = { taskId: 'map', runId: 'run', attemptId: 'attempt', nodeType: 'understand', epoch: 1,
      cwd: root, home: root, fence: () => undefined,
      snapshot: { goal: '合成仓库地图', baseSha: 'a'.repeat(40), planHash: null, planConfirmed: false, allowedPaths: [], answers: [],
        delivery: 'report', publicNumber: 'T-map', taskKind: 'review', protectedPaths: ['private/**'] } };
    for (const folder of ['.git', 'docs', 'src/nested', 'vendor/node_modules', 'private']) mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, '.env'), 'synthetic guarded setting');
    writeFileSync(join(root, 'README.md'), '# README');
    writeFileSync(join(root, 'src/file.ts'), 'export const n = 1;');
    writeFileSync(join(root, 'src/nested/module.ts'), 'export const m = 2;');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'untrusted-package-command' } }));
    writeFileSync(join(root, 'vendor/node_modules/ignored.rs'), '');
    writeFileSync(join(root, 'private/ignored.rs'), '');
    const map = await buildRepoMap(localWorkspaceBackend(context));
    expect(map).toMatchObject({ tree: ['docs', 'src', 'src/nested'], manifests: ['package.json'], scripts: ['test'], docs: ['docs', 'README.md'] });
    expect(map.languages).toContainEqual({ extension: 'ts', count: 2 });
    expect(map.languages).not.toContainEqual(expect.objectContaining({ extension: 'rs' }));
    expect(JSON.stringify(map)).not.toMatch(/\.env|\.git|untrusted-package-command|private/);
    context.snapshot.repoMap = map;
    expect(makeExecutionInput(context, root)).not.toHaveProperty('repoMap');
    writeFileSync(join(root, 'package.json'), '{');
    expect(await buildRepoMap(localWorkspaceBackend(context))).toMatchObject({ truncated: true, scripts: [] });
  } finally { removeTestDir(root); }
});

it('caps the serialized UTF-8 map size and signals partial data', async () => {
  const entries = Array.from({ length: 200 }, (_, index) => ({ path: '目录'.repeat(39) + index, kind: 'directory' as const }));
  const map = await buildRepoMap({ list: async () => ({ entries, truncated: false }), readText: async () => '{}' });
  expect(map.truncated).toBe(true);
  expect(map.topLevel.length).toBeLessThanOrEqual(60);
  expect(map.tree.length).toBeLessThanOrEqual(150);
  expect(Buffer.byteLength(JSON.stringify(map), 'utf8')).toBeLessThanOrEqual(6 * 1024);
});
