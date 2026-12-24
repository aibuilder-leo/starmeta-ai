import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { buildRepoMap } from '../src/repo-map';
import { issueLocations } from '../src/intake/locations';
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

it('locates literal labels within the repair scope and returns only bounded navigation data', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-locations-'));
  try {
    const context: AttemptContext = { taskId: 'map', runId: 'run', attemptId: 'attempt', nodeType: 'understand', epoch: 1,
      cwd: root, home: root, fence: () => undefined,
      snapshot: { goal: '定位回归', baseSha: 'a'.repeat(40), planHash: null, planConfirmed: false, allowedPaths: [], answers: [],
        delivery: 'diff', publicNumber: 'T-map', taskKind: 'coding', intakeRepair: true, protectedPaths: ['src/internal/**'] } };
    for (const folder of ['src/internal','tests','unrelated']) mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, 'src/menu.ts'), '// example\nconst label = "修改头像"\n' + 'example\n'.repeat(150));
    writeFileSync(join(root, 'tests/menu.test.ts'), 'import "../src/menu.ts"; // example');
    writeFileSync(join(root, 'src/internal/private.ts'), '修改头像 example');
    writeFileSync(join(root, 'unrelated/other.ts'), '修改头像 example');
    const files = localWorkspaceBackend(context);
    const hits = await issueLocations(files, ['src/**','tests/**'], 'example 点击修改头像无响应 (.*)+ ../unrelated/');
    expect(hits).toEqual([{path:'src/menu.ts',line:2}, {path:'tests/menu.test.ts',line:1}]);
    expect(JSON.stringify(hits)).not.toContain('修改头像');
    expect((await files.readFile('src/menu.ts')).truncated).toBe(true);
    const first = await files.readFile('src/menu.ts',1,160);
    expect(first).toMatchObject({endLine:120,truncated:true,totalLines:152});
    const rest = await files.readFile('src/menu.ts',first.endLine+1,160);
    expect(rest).toMatchObject({startLine:121,endLine:152,truncated:false,sha256:first.sha256});
    expect(rest.text).toContain('152: example');
    expect(await issueLocations(files, ['src/**'], '(.*)+')).toEqual([]);
    expect((await buildRepoMap(files, hits)).issueLocations).toEqual(hits);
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
