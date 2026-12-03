import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { E2bCompatibleSandboxProvider } from '../src/providers/e2b-sandbox';
import { FakeSandboxProvider } from '../src/providers/fake-sandbox';
import { SANDBOX_LIMITS } from '../src/providers/sandbox';
import { portableSearchRegex } from '../src/portable-search-regex';
import type { AttemptContext } from '../src/runtime';
import { localWorkspaceBackend, sandboxWorkspaceBackend } from '../src/runtime-files';
import { removeTestDir } from './helpers';

it.each([false, true])('filters scope, case and limits for literal searches (sandbox=%s)', async (sandbox) => {
  const root = mkdtempSync(join(tmpdir(), 'rd-search-'));
  try {
    const context: AttemptContext = { taskId: 'search', runId: 'run', attemptId: 'attempt', nodeType: 'understand', epoch: 1,
      cwd: root, home: root, fence: () => undefined,
      snapshot: { goal: '合成检索', planHash: null, planConfirmed: false, allowedPaths: [], answers: [],
        delivery: 'report', publicNumber: 'T-search', taskKind: 'review', protectedPaths: ['private/**'] } };
    const provider = new FakeSandboxProvider({ dataDir: join(root, 'fake') });
    const { sandboxId } = await provider.acquire({ taskId: 'search', employeeId: 'employee', purpose: 'work', epoch: 1,
      egress: [], limits: SANDBOX_LIMITS });
    const workspace = sandbox ? provider.workspacePath(sandboxId) : root;
    const backend = sandbox ? sandboxWorkspaceBackend(context, provider, sandboxId) : localWorkspaceBackend(context);
    mkdirSync(join(workspace, 'src/nested'), { recursive: true });
    mkdirSync(join(workspace, 'private'));
    writeFileSync(join(workspace, 'src/main.ts'), 'ALPHA 1\nalpha 2\n'.padEnd(2019, 'x'));
    writeFileSync(join(workspace, 'src/nested/two.ts'), 'alpha 3\n');
    writeFileSync(join(workspace, 'src/nested/readme.md'), 'alpha docs\n');
    writeFileSync(join(workspace, 'private/data.ts'), 'alpha private\n');
    writeFileSync(join(workspace, '.env'), 'alpha config\n');

    expect((await backend.search('ALPHA', 'src/main.ts')).matches).toEqual([{ path: 'src/main.ts', text: 'ALPHA 1', line: 1 }]);
    expect(await backend.search('alpha', 'src', { glob: 'src/**/*.ts', ignoreCase: true, maxResults: 1 })).toMatchObject({
      truncated: true, matches: [{ path: 'src/main.ts', line: 1 }],
    });
    expect((await backend.search('alpha', '.', { glob: '**/*.ts' })).matches.map((match) => match.text)).toEqual(['alpha 2', 'alpha 3']);
    if (sandbox) {
      expect(await backend.search('^alpha +[0-9]$', '.', { regex: true, ignoreCase: true, glob: 'src/**/*.ts' })).toMatchObject({
        matches: [{ path: 'src/main.ts', line: 1 }, { path: 'src/main.ts', line: 2 }, { path: 'src/nested/two.ts', line: 1 }],
      });
      await expect(backend.search('(', '.', { regex: true })).rejects.toThrow('search_regex_unsupported');
      await expect(backend.search('\\d+', '.', { regex: true })).rejects.toThrow('search_regex_unsupported');
      writeFileSync(join(workspace, 'src/anchors.ts'), 'anchor 1\r\nanchor 2\n🙂\nＫ\nk\n');
      expect((await backend.search('^anchor [0-9]$', 'src/anchors.ts', { regex: true })).matches.map((match) => match.line)).toEqual([2]);
      expect((await backend.search('^.$', 'src/anchors.ts', { regex: true })).matches.map((match) => match.line)).toEqual([3, 4, 5]);
      expect((await backend.search('^K$', 'src/anchors.ts', { regex: true, ignoreCase: true })).matches.map((match) => match.line)).toEqual([5]);
      expect((await backend.search('^$', 'src/anchors.ts', { regex: true })).matches).toEqual([]);
    } else {
      await expect(backend.search('alpha.*', '.', { regex: true })).rejects.toThrow('正则搜索只在云端沙箱可用');
    }
  } finally { removeTestDir(root); }
});

it('E2B sends ordinary metacharacters as data and preserves requested search semantics', async () => {
  const scripts: string[] = [];
  const provider = new E2bCompatibleSandboxProvider({ apiUrl: 'https://api.invalid', apiKey: 'synthetic', templateId: 'tmpl',
    envdUrlTemplate: 'https://{sandboxId}.invalid', fetchImpl: (async (input, init) => {
      if (String(input).endsWith('/sandboxes')) return Response.json({ sandboxID: 'fake', envdAccessToken: 'instance-only' });
      const { cmd, args } = JSON.parse(String(init?.body)) as { cmd: string; args: string[] };
      expect(cmd).toBe('/bin/sh');
      expect(args[0]).toBe('-c');
      const script = args[1]!;
      scripts.push(script);
      if (script.includes('find -P')) return Response.json({ exitCode: 0, stdout: 'f ./src/main.ts\0f ./src/readme.md\0' });
      return Response.json({ exitCode: 0, stdout: './src/main.ts\0' + '2:value literal\r\n' });
    }) as typeof fetch,
  });
  provider.setAdmission({ available: true });
  await provider.acquire({ taskId: 'search', employeeId: 'employee', purpose: 'work', epoch: 1, egress: [],
    limits: SANDBOX_LIMITS });
  const data = "cost: '$value [a-z]";
  expect(await provider.search('fake', data, ['.'], { regex: true, ignoreCase: true, glob: 'src/**/*.ts', maxResults: 9 }))
    .toEqual([{ path: 'src/main.ts', line: 2, text: 'value literal\r' }]);
  expect(scripts[1]).toContain("'cost: '\\''$value [a-z]'");
  expect(scripts[1]).toContain('LC_ALL=C.UTF-8 grep -Eq');
  expect(scripts[1]).toContain("grep -E -i -HnIZ -m 10");
  expect(scripts[1]).not.toContain('readme.md');
});

it('normalizes only ASCII case for portable ranges and preserves escaped punctuation', () => {
  const pattern = portableSearchRegex('^(Ref|Item)\\.([A-Z0-9][0-9]){1,2}$', true);
  expect(pattern).toBe('^([Rr][eE][fF]|[Ii][tT][eE][mM])\\.([A-Za-z0-9][0-9]){1,2}$');
  const expression = new RegExp(pattern, 'su');
  expect(expression.test('item.a1B3')).toBe(true);
  expect(expression.test('ref.K١')).toBe(false);
  expect(expression.test('ref.K1\r')).toBe(false);
  expect(new RegExp(portableSearchRegex('^K$', true), 'su').test('K')).toBe(false);
  expect(new RegExp(portableSearchRegex('^字.$'), 'su').test('字🙂')).toBe(true);
});

it.each(['\\d+', '\\bitem', '(?=next)next', '(?:group)', 'a+?', 'x{2,1}', '[[:digit:]]', '[A-z]', 'a||b',
  '[a-]', '()', 'word|', '(word', '^*',
])('rejects dialect-specific or ambiguous syntax: %s', (query) => {
  expect(() => portableSearchRegex(query)).toThrow('search_regex_unsupported');
});
