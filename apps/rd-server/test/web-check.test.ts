import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestHash, WebMap, WebRun, type WebControl, type WebPass, type WebRoute, type WebWalk } from '@starmeta-ai/contracts/rd';
import { gitOk } from '../src/git';
import { exercise, variation } from '../src/web-check/loop';
import { outlineProduct, productIndex } from '../src/web-check/product';
import { allowedPath, develop, judge, mapPaths, type Ask } from '../src/web-check/model';
import { attest } from '../src/web-check/probe';
import { hash, head, now, WebSource } from '../src/web-check/source';
import { removeTestDir } from './helpers';

// Deterministic regressions. These create no live receipts, model traffic or browser jobs.
const work: string[] = [];
afterEach(() => { while (work.length) removeTestDir(work.pop()!); });
const controls: WebControl[] = [
  { key: 'c1', name: '备注', role: 'textbox', blocked: false },
  { key: 'c2', name: '提交', role: 'button', blocked: true },
  { key: 'c3', name: '结果', role: 'status', readOnly: true, blocked: false },
  { key: 'c4', name: '范围', role: 'combobox', options: ['甲', '乙'], blocked: false },
];
const route: WebRoute = { id: 'w1', title: '输入', goal: '保留备注',
  actions: [['c1', 'fill', 'sample']], expect: [['c1', 'value', 'sample']] };
const at = now();
const image = hash('unit');
const path = { ...route, variant: false };

function source() {
  const dir = mkdtempSync(join(tmpdir(), 'web-check-'));
  work.push(dir);
  const git = (...args: string[]) => gitOk(dir, args, dir);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'index.html'), '<input placeholder="备注">');
  writeFileSync(join(dir, 'format.js'), 'export const format = x => x.slice(0, -1);\n');
  writeFileSync(join(dir, 'private.js'), 'const hidden = true;');
  writeFileSync(join(dir, 'format.test.js'), 'throw Error();');
  git('add', '.');
  git('commit', '-qm', 'base');
  const sha = head(dir, 'main', dir);
  const repo = new WebSource(dir, dir, randomUUID(), sha, ['private.js']);
  const body = { projectId: 'unit', sha, environment: image, at, ...repo.discover(),
    controls, routes: [route], entry: image, discovery: { role: 'map', id: randomUUID(), at, summary: 'test',
      receipt: { model: 'unit', requestId: 'unit', at, request: image, response: image } } };
  const { titles: _, ...plan } = body;
  const map = WebMap.parse({ ...plan, revision: requestHash(plan) });
  const run = WebRun.parse({ id: randomUUID(), requestId: randomUUID(), sha, actor: 'owner', employeeId: 'dev',
    employeeRevision: '1', projectId: 'unit', scope: [route.id], repair: true, environment: map.environment, mapRevision: map.revision,
    startedAt: at, status: 'running', message: '', passes: [], calls: [], candidates: [] });
  return { dir, git, sha, repo, map, run };
}

function walk(ok: boolean, variant = false, value = 'sample'): WebWalk {
  const frames = [{ at, action: '打开', image, observations: [] },
    { at, action: '输入', image, observations: [{ check: '值', expected: value, actual: ok ? value : 'truncated', ok }] }];
  return { route: 'w1', variant, id: randomUUID(), note: '', outcome: ok ? 'pass' : 'fail', frames, denied: 0 };
}

describe('Web 项目走查边界', () => {
  it('links a page to the case exercising it, not the first test in the importing file', () => {
    const { dir, git } = source();
    const files = {
      'package.json': '{"devDependencies":{"electron":"*"}}',
      'src/pages/reports.ts': "export const VIEW_CHANGED = 'view-changed';\nexport function Reports() {}",
      'src/pages/billing.ts': 'export function Billing() {}',
      'src/pages/history.ts': 'export function History() {}',
      'tests/views.test.ts': [
        "import { Reports as View } from '../src/pages/reports.js';",
        "import { Billing } from '../src/pages/billing.js';",
        "test('opens the log', () => showLog('Billing()')); // View()",
        "test('renders a stub', () => { const View = stub(); View(); });",
        "test('shows reports', () => View());",
        "const { History: Log } = require('../src/pages/history');",
        "function history() { return Log(); }",
        "test('uses a helper', () => history());",
      ].join('\n'),
    };
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), content);
      git('add', file);
    }
    git('commit', '-qm', 'independent views');
    const result = productIndex(new WebSource(dir, dir, randomUUID(), head(dir, 'main', dir), []));
    expect(result?.facts.find(f => f.title === 'Billing')?.test).toBeUndefined();
    expect(result?.facts.find(f => f.title === 'History')?.test).toMatchObject({
      line: 8, title: 'uses a helper', basis: 'helper',
    });
    expect(result?.facts.find(f => f.title === 'Reports')?.test).toEqual({
      file: 'tests/views.test.ts', line: 5, title: 'shows reports', basis: 'symbol',
    });
  });

  it('excludes auxiliary sites even when a desktop renderer still needs building', async () => {
    const { dir, git } = source();
    git('rm', 'index.html');
    const files = {
      'package.json': '{"devDependencies":{"electron":"*"}}',
      'docs-site/landing/index.html': '<main><a href="#about">介绍</a></main>',
      'src/pages/todo.mjs': '\nexport function TodoPage() {}',
      'src/pages/private.mjs': 'export const Hidden = 5',
      'src/pages/leak.mjs': 'export const Leak = 1; const password = "dont-read";',
      'tests/list.test.mjs': "import { TodoPage } from '../src/pages/todo.mjs';\ntest('returns to list', () => TodoPage());",
    };
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), content);
      git('add', file);
    }
    git('commit', '-qm', 'desktop');
    const repo = new WebSource(dir, dir, randomUUID(), head(dir, 'main', dir), ['src/pages/private.mjs']);
    const result = productIndex(repo)!;
    expect(result).toEqual({ kind: 'desktop', excluded: ['docs-site/landing/index.html'], facts: [
      { file: 'src/pages/todo.mjs', line: 2, title: 'TodoPage', test: { file: 'tests/list.test.mjs', line: 2, title: 'returns to list', basis: 'symbol' } },
    ] });
    expect(() => repo.discover()).toThrow(/已排除/);
    const ask = (n: number): Ask => async (_role, _prompt, _input, schema) => schema.parse({
      summary: '源码路径', paths: [{ title: '打开待办', goal: '核实列表', steps: [n] }],
    });
    expect((await outlineProduct(result, ask(1))).paths[0]!.steps).toEqual(result.facts);
    await expect(outlineProduct(result, ask(2))).rejects.toThrow();
  });

  it('maps declared service routes and their tests without running code or reading a dirty checkout', () => {
    const { dir, git } = source();
    git('rm', 'index.html');
    mkdirSync(join(dir, 'api'));
    mkdirSync(join(dir, 'tests'));
    writeFileSync(join(dir, 'api/routes.py'), '# notes\n@router.post("/CreateItem")\nasync def create(): pass\n');
    writeFileSync(join(dir, 'tests/test_create.py'), 'def test_create():\n    client.call_action("CreateItem", {})');
    git('add', 'api', 'tests'); git('commit', '-qm', 'api');
    writeFileSync(join(dir, 'api/routes.py'), '@router.delete("/remove")');
    const result = productIndex(new WebSource(dir, dir, randomUUID(), head(dir, 'main', dir), []));
    expect(result).toMatchObject({ kind: 'service', facts: [{ file: 'api/routes.py', line: 2, title: 'POST /CreateItem',
      test: { file: 'tests/test_create.py', title: 'test_create', line: 2 } }] });
  });

  it('keeps a real Web app ahead of an accompanying API and ignores a shallower promotional page', () => {
    const { dir, git, repo } = source();
    expect(productIndex(repo)).toBeUndefined();
    git('rm', 'index.html');
    for (const target of ['app/web', 'docs', 'landing']) {
      mkdirSync(join(dir, target), { recursive: true });
      writeFileSync(join(dir, target, 'index.html'), '<main><button>open</button></main>');
      git('add', target);
    }
    git('commit', '-qm', 'multisite');
    expect(new WebSource(dir, dir, randomUUID(), head(dir, 'main', dir), []).discover().site?.entry).toBe('app/web/index.html');
  });

  it('chooses a self-contained nested page without implying an unbuilt app was exercised', () => {
    const { dir, git } = source();
    git('rm', 'index.html');
    for (const folder of ['app', 'pages/intro', 'test', 'private']) mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, 'app/index.html'), '<main></main><script type="module" src="/missing.js"></script>');
    writeFileSync(join(dir, 'private/index.html'), '<button>private</button>');
    writeFileSync(join(dir, 'test/index.html'), '<button>fixture</button>');
    writeFileSync(join(dir, 'pages/intro/index.html'), '<a href="#news">动态</a><script src="./index.js?v=1"></script>');
    writeFileSync(join(dir, 'pages/intro/index.js'), 'export {};');
    git('add', 'app', 'test', 'private', 'pages');
    git('commit', '-qm', 'nested');
    const read = () => new WebSource(dir, dir, randomUUID(), head(dir, 'main', dir), ['private/index.html']).discover();
    expect(read()).toMatchObject({ entryPath: '/', preview: 'static', sources: ['pages/intro/index.html'],
      site: { entry: 'pages/intro/index.html', unbuilt: ['app/index.html'] } });
    git('rm', 'pages/intro/index.js');
    git('commit', '-qm', 'incomplete');
    expect(read).toThrow(/构建/);
  });

  it('requires positive evidence pinned to the original target of a section link', () => {
    const links: WebControl[] = [{ key: 'c1', role: 'link', name: '功能', blocked: false, section: { id: 'intro', title: '主要功能' } }];
    const action: WebRoute = { ...route, actions: [['c1', 'click', '']], expect: [['c1', 'section', '主要功能']] };
    expect(allowedPath(action, links)).toBe(true);
    expect(allowedPath({ ...action, expect: [['page', 'text', '主要功能']] }, links)).toBe(false);
    expect(allowedPath({ ...action, expect: [['c1', 'section', '无关内容']] }, links)).toBe(false);
    expect(allowedPath({ ...route, expect: [['page', 'absent', '上一页提示语']] }, controls)).toBe(false);
  });

  it('does not infer independent drafts from mode buttons without switching contexts', () => {
    const modes: WebControl[] = [...controls, { key: 'c5', role: 'button', pressed: false, name: '分析', blocked: false },
      { key: 'c6', role: 'button', pressed: false, name: '开发', blocked: false }];
    const draft: WebRoute = { ...route, actions: [['c5', 'click', ''], ['c1', 'fill', 'sample'],
      ['c6', 'click', ''], ['c1', 'fill', 'other'], ['c5', 'click', '']] };
    expect(allowedPath(draft, modes)).toBe(false);
    expect(allowedPath({ ...draft, expect: [['c1', 'value', 'other']] }, modes)).toBe(true);
    expect(allowedPath({ ...draft, actions: [['c4', 'select', '甲'], ['c1', 'fill', 'sample'], ['c4', 'select', '乙'],
      ['c1', 'fill', 'other'], ['c4', 'select', '甲']] }, modes)).toBe(true);
  });

  it('keeps unique semantic actions with reachable controls and non-trivial checks', async () => {
    const invalid: WebRoute[] = [
      { ...route, actions: [['c2', 'click', '']] }, { ...route, actions: [['c3', 'click', '']] },
      { ...route, actions: [['c4', 'select', '丙']] }, { ...route, actions: [['c1', 'fill', 'https://example.invalid']] },
      { ...route, expect: [['c1', 'pressed', 'true']] }, { ...route, expect: [['c1', 'checked', 'false']] },
    ];
    for (const r of invalid) expect(allowedPath(r, controls)).toBe(false);
    const { id: _, ...program } = route;
    const ask: Ask = async (_r, _p, _d, schema) => schema.parse({ summary: 'unit', routes: [
      { ...program, actions: [['c2', 'click', '']] }, { ...program, expect: [['page', 'text', '已可见']] }, program, program] });
    expect(await mapPaths(ask, controls, '已可见', '')).toEqual([route]);
    const empty: Ask = async (_r, _p, _d, schema) => schema.parse({ summary: '没有只读路径', routes: [] });
    await expect(mapPaths(empty, controls, '', '')).rejects.toThrow('当前页面没有能安全验证的模型路径');
    expect(variation({ ...route, expect: [['c3', 'content', '5']] }, 'nonce')).toBeUndefined();
  });

  it('can recover a same-page action without navigation, but never adopts an unobserved control', async () => {
    const local: WebControl[] = [
      { key: 'c1', name: '原文', role: 'textbox', blocked: false },
      { key: 'c2', name: '转为大写', role: 'button', blocked: false },
      { key: 'c3', name: '转换结果', role: 'status', readOnly: true, blocked: false },
      { key: 'c4', name: '发布', role: 'button', blocked: true },
    ];
    const preview = { title: '转换为大写', goal: '确认转换结果完整', actions: [['c1', 'fill', 'Hello'], ['c2', 'click', '']],
      expect: [['c3', 'content', 'HELLO']] };
    const inputs: object[] = [];
    const retry: Ask = async (_role, _prompt, data, schema) => {
      inputs.push(data);
      return schema.parse({ summary: '未发现跳转', routes: inputs.length === 1 ? [] : [
        { ...preview, actions: [['c4', 'click', '']] }, { ...preview, actions: [['c5', 'click', '']] }, preview] });
    };
    expect(await mapPaths(retry, local, '输入', '转换')).toEqual([{ ...preview, id: 'w1' }]);
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toMatchObject({ controls: local.slice(0, 3) });
    expect(inputs[1]).toEqual(inputs[0]);
  });

  it('bounds a second opinion to one empty same-page plan and preserves safety and service failures', async () => {
    const input: WebControl = { key: 'c1', role: 'textbox', name: '显示', unnamed: true, blocked: false };
    const button: WebControl = { key: 'c2', role: 'button', name: '转换', blocked: false };
    const decisions: object[] = [];
    const empty: Ask = async (_role, _prompt, data, schema) => {
      decisions.push(data);
      return schema.parse({ summary: '无法核实', routes: [] });
    };
    for (const local of [[input], [button], [input, { ...button, blocked: true }], [input, button]]) {
      decisions.length = 0;
      await expect(mapPaths(empty, local, '', '')).rejects.toThrow('没有能安全验证');
      expect(decisions).toHaveLength(local.includes(input) && local.includes(button) ? 2 : 1);
    }
    decisions.length = 0;
    await expect(mapPaths(empty, [input, button], '', '', [{ via: 'c2', title: '另一页', labels: [],
      frame: { at, action: '点击', image, observations: [] } }])).rejects.toThrow('没有能安全验证');
    expect(decisions).toHaveLength(1);
    const fail = vi.fn(async () => { throw new Error('预算已满'); });
    await expect(mapPaths(fail, [input, button], '', '')).rejects.toThrow('预算已满');
    expect(fail).toHaveBeenCalledOnce();
  });

  it('binds both child actions and observations to the observed parent navigation', () => {
    const links: WebControl[] = [
      { key: 'c1', role: 'link', name: '内容', blocked: false },
      { key: 'c2', role: 'link', name: '我的', blocked: false },
      { key: 'c3', after: 'c1', role: 'combobox', name: '筛选', options: ['全部', '公开'], blocked: false },
    ];
    const select: WebRoute = { ...route, area: '内容', actions: [['c1', 'click', ''], ['c3', 'select', '公开']],
      expect: [['c3', 'selected', '公开']] };
    expect(allowedPath(select, links)).toBe(true);
    expect(allowedPath({ ...select, actions: [['c2', 'click', ''], select.actions[1]!] }, links)).toBe(false);
    expect(allowedPath({ ...select, actions: [['c2', 'click', '']] }, links)).toBe(false);
    expect(allowedPath({ ...select, actions: [...select.actions].reverse() }, links)).toBe(false);
  });

  it('accepts a visible count change only with a reachable filter and the same total', () => {
    const filters: WebControl[] = [
      { key: 'c1', role: 'button', name: '规格', disclosure: true, blocked: false },
      { key: 'c2', role: 'checkbox', name: '小号', after: 'c1', blocked: false },
    ];
    const filtered: WebRoute = { ...route, actions: [['c1', 'click', ''], ['c2', 'click', '']],
      expect: [['c2', 'checked', 'true'], ['page', 'results', '减少且非空']] };
    expect(allowedPath(filtered, filters)).toBe(true);
    expect(allowedPath({ ...filtered, expect: [...filtered.expect, ['page', 'results', '无匹配项']] }, filters)).toBe(false);
    expect(allowedPath({ ...filtered, actions: [filtered.actions[0]!] }, filters)).toBe(false);
    expect(allowedPath({ ...filtered, actions: [filtered.actions[1]!] }, filters)).toBe(false);
    expect(allowedPath({ ...filtered, expect: [['page', 'results', '减少且非空']] }, filters)).toBe(false);
    const program = { ...path, expect: [...path.expect, filtered.expect[1]!] };
    const good = walk(true);
    const comparison = { check: '结果数', expected: '减少且非空', actual: '12/12 → 4/12', ok: true };
    good.frames.at(-1)!.observations.push(comparison);
    attest([program], [good]);
    for (const actual of ['12/12 → 12/12', '12/12 → 0/12', '12/12 → 2/9', '13/12 → 1/12', '减少且非空']) {
      comparison.actual = actual;
      expect(() => attest([program], [good])).toThrow();
    }
    comparison.actual = '12/12 → 0/12';
    comparison.expected = '无匹配项';
    attest([{ ...path, expect: [...path.expect, ['page', 'results', '无匹配项']] }], [good]);
    const restored: WebRoute = { ...filtered, actions: [...filtered.actions, ['c2', 'click', '']],
      expect: [['c2', 'checked', 'false'], ['page', 'results', '恢复初始数量']] };
    expect(allowedPath(restored, filters)).toBe(true);
    expect(allowedPath({ ...restored, actions: filtered.actions }, filters)).toBe(false);
    expect(allowedPath(restored, [filters[0]!, { ...filters[1]!, role: 'radio' }])).toBe(false);
    comparison.expected = '恢复初始数量';
    const replay = () => attest([{ ...path, expect: [...path.expect, restored.expect[1]!] }], [good]);
    for (const actual of ['12/12 → 12/12', '12/12 → 12/12 → 12/12', '12/12 → 3/11 → 12/12', '12/12 → 3/12 → 11/12']) {
      comparison.actual = actual;
      expect(replay).toThrow();
    }
    comparison.actual = '12/12 → 3/12 → 12/12';
    replay();
    expect(variation(program, 'other', controls)).toBeUndefined();
  });

  it('requires exact plan coverage, separate sessions and independent assertion truth', () => {
    const good = walk(true);
    attest([path], [good]);
    expect(() => attest([path, path], [good, good])).toThrow();
    expect(() => attest([path], [{ ...good, frames: good.frames.slice(1) }])).toThrow();
    expect(() => attest([path], [walk(true, true)])).toThrow();
    good.frames.at(-1)!.observations[0]!.actual = 'wrong';
    expect(() => attest([path], [good])).toThrow();
  });

  it('distinguishes committed changes from attempts, including when a control also matches another page', async () => {
    const { dir, git, sha } = source();
    writeFileSync(join(dir, 'format.js'), 'export const format = x => x.slice(0, 1);\n');
    writeFileSync(join(dir, 'private.js'), 'const hidden = false;');
    writeFileSync(join(dir, 'format.test.js'), 'throw Error("test");');
    git('commit', '-qam', 'regression');
    const base = head(dir, 'main', dir);
    const repo = new WebSource(dir, dir, randomUUID(), base, ['private.js']);
    const attempt = repo.apply(base, [{ file: 'index.html', before: '<input', after: '<input size="10"' }], ['index.html']);
    const asked: object[] = [];
    const ask: Ask = async (role, _prompt, input, schema) => {
      asked.push(input);
      return schema.parse(role === 'locate' ? { summary: 'unit', files: ['format.js'] } :
        { summary: 'unit', changes: [{ file: 'format.js', before: 'x.slice(0, 1)', after: 'x' }] });
    };
    await develop(ask, repo, attempt.sha, sha, controls, route, walk(false), []);
    expect(asked[0]).toMatchObject({ changed: ['format.js'], symptom: { goal: route.goal } });
    expect(JSON.stringify(asked)).not.toMatch(/private\.js|format\.test\.js|slice\(0, -1\)/);
    expect(asked[1]).toMatchObject({ sources: [{ file: 'format.js', changed: true,
      recentEdit: { text: '', line: 1, right: '1);\n' } }] });
  });

  it('rechecks moving existing state messages and permits undoing a genuine label swap', async () => {
    const { dir, git } = source();
    const file = 'format.js';
    const healthy = "export const status = (item, ready) => !item ? 'Nothing here' : !ready ? 'Unavailable' : 'Loading';";
    const error = healthy.replace('!item', 'item');
    const swap = (s: string) => s.replace('Nothing here', 'TEMP').replace('Loading', 'Nothing here').replace('TEMP', 'Loading');
    const commit = (body: string) => {
      writeFileSync(join(dir, file), body);
      git('commit', '-qam', 'status');
      return head(dir, 'main', dir);
    };
    const reference = commit(healthy);
    const target: WebRoute = { ...route, expect: [['page', 'text', 'Nothing here']] };
    const issue = walk(false);
    issue.frames.at(-1)!.observations = [{ check: 'text', expected: 'Nothing here', actual: 'missing', ok: false }];
    for (const [original, repeat] of [[error, false], [swap(healthy), false], [error, true]] as const) {
      const bad = commit(original);
      const repo = new WebSource(dir, dir, randomUUID(), bad, []);
      let requests = 0;
      const ask: Ask = async (role, _prompt, input, schema) => {
        if (role === 'locate') return schema.parse({ summary: 'unit', files: [file] });
        if (original === error) {
          expect(JSON.stringify(input)).not.toContain('!item');
          expect(input).toMatchObject({ sources: [{ recentEdit: { text: '', right: expect.stringMatching(/^item \?/) } }] });
        }
        const after = ++requests === 1 || repeat ? swap(original) : original.replace('item ?', '!item ?');
        return schema.parse({ summary: 'unit', changes: [{ file, before: original, after }] });
      };
      const result = develop(ask, repo, bad, reference, controls, target, issue, []);
      if (repeat) await expect(result).rejects.toThrow('调换了原有的状态提示');
      else expect(repo.read((await result).sha, file)).toBe(healthy);
      expect(requests).toBe(original === error ? 2 : 1);
    }
  });

  it('isolates the source and excludes protected files, checks and ambiguous substitutions', () => {
    const { repo, sha, map } = source();
    expect(map.preview).toBe('static');
    expect(() => repo.read(sha, 'private.js')).toThrow();
    for (const file of ['private.js', 'format.test.js', '../index.html'])
      expect(() => repo.apply(sha, [{ file, before: 'true', after: 'false' }], [file])).toThrow();
    expect(() => repo.apply(sha, [{ file: 'format.js', before: 'x', after: '1' }], ['format.js'])).toThrow();
  });
});

function scenario(mode: 'normal' | 'readonly' | 'unstable' | 'missing' | 'budget' | 'retry' | 'stale' | 'reuse') {
  const { map, run, repo, git, dir, sha } = source();
  if (mode === 'readonly') run.repair = false;
  let iteration = 0;
  const attempts: string[] = [];
  const roles: string[] = [];
  const ask: Ask = async (role, _prompt, input, schema) => {
    roles.push(role);
    if (role === 'judge') {
      expect(Object.keys(input)).toEqual(['evidence']);
      // Even an overly optimistic judge cannot approve failed checks.
      return schema.parse({ summary: 'unit', verdict: mode === 'normal' || iteration > 0 ? 'pass' : 'fail' });
    }
    if (role === 'locate') return schema.parse({ summary: 'unit', files: ['format.js'] });
    const before = mode === 'budget' ? 'x.slice(0, -1)' : ['x.slice(0, -1)', 'x.trim()', 'x.trimEnd()'][iteration];
    const after = ['x.trim()', 'x.trimEnd()', 'String(x)'][iteration++];
    return schema.parse({ summary: 'unit', changes: [{ file: 'format.js', before, after }] });
  };
  const runner: Parameters<typeof exercise>[4] = async (phase, commit, paths) => {
    const pass: WebPass = { id: randomUUID(), phase, sha: mode === 'stale' && iteration ? sha : commit,
      startedAt: at, endedAt: at, sandbox: mode === 'reuse' ? 'same' : randomUUID(), browser: 'unit', snapshot: image, entry: image,
      walks: paths.map(p => walk(mode === 'normal' || mode === 'unstable' && phase === 'replay' ||
        (mode === 'retry' && (iteration === 2 || iteration === 1 && !p.variant)), p.variant, p.expect[0]![2])) };
    if (mode === 'missing') Object.assign(pass.walks[0]!, { outcome: 'blocked', note: '缺少测试身份' });
    attest(paths, pass.walks);
    run.passes.push(pass);
    return pass;
  };
  const start = () => exercise(run, map, repo, ask, runner, vi.fn(), diff => { attempts.push(diff); return hash(diff); });
  return { start, run, roles, attempts, git, dir, sha };
}

describe('复现与独立验收', () => {
  it('checks the measured input boundary and keeps held-out text separate from the original goal', async () => {
    const original = { ...path, goal: '保存 sample 文字' };
    const held = variation(original, 'abc123', [{ ...controls[0]!, maxLength: 120 }])!;
    const value = held.actions[0]![2];
    expect(value).toHaveLength(120);
    expect(held.expect[0]![2]).toEqual(value);
    const proof = [walk(true), walk(true, true, value)];
    const ask: Ask = async (_role, _prompt, data, schema) => {
      expect(data).toMatchObject({ evidence: [{ goal: original.goal, inputs: ['sample'] },
        { variant: true, inputs: [value], goal: expect.not.stringContaining('sample') }] });
      return schema.parse({ summary: 'unit', verdict: 'pass' });
    };
    await judge(ask, [original, held], proof);
    expect(() => judge(ask, [original], proof)).toThrow(/缺少/);
  });

  it('does not dispatch for a healthy observation or without write authorization', async () => {
    for (const mode of ['normal', 'readonly'] as const) {
      const test = scenario(mode);
      await test.start();
      expect(test.run.status).toBe(mode === 'normal' ? 'passed' : 'reproduced');
      expect(test.roles).toEqual(['judge']);
      expect(test.run.candidates).toHaveLength(0);
    }
  });

  it.each(['unstable', 'missing', 'reuse'] as const)('blocks %s before calling a developer', async mode => {
    const test = scenario(mode);
    await expect(test.start()).rejects.toThrow();
    expect(test.roles).toEqual([]);
    expect(test.run.candidates).toHaveLength(0);
  });

  it('rejects stale candidate proof even when the baseline matches', async () => {
    const test = scenario('stale');
    await expect(test.start()).rejects.toThrow(/版本/);
    expect(test.run.candidates.some(c => c.status === 'accepted')).toBe(false);
  });

  it('rechecks the original and held-out input, then returns an aggregate patch for review', async () => {
    const { start, run, roles, attempts, dir, git, sha } = scenario('retry');
    await start();
    expect(run.status).toBe('review');
    expect(run.candidates.map(c => c.status)).toEqual(['rejected', 'accepted']);
    expect(roles).toEqual(['judge', 'locate', 'repair', 'judge', 'locate', 'repair', 'judge']);
    expect(run.passes.map(p => p.walks.map(w => w.outcome))).toEqual([['fail'], ['fail'], ['pass', 'fail'], ['pass', 'pass']]);
    expect(run.candidates[1]!.from).toBe(run.candidates[0]!.sha);
    expect(attempts[1]).toContain('x.slice(0, -1)');
    expect(attempts[1]).toContain('x.trimEnd()');
    expect(git('rev-parse', 'HEAD')).toBe(sha);
    expect(readFileSync(join(dir, 'format.js'), 'utf8')).toContain('x.slice(0, -1)');
  });

  it.each(['truncated', 'still wrong'])('discards an ineffective edit without losing the evidence (%s)', async wrong => {
    const { repo, map, run, sha } = source();
    const attempts: string[] = [];
    let trial = 0;
    const ask: Ask = async (role, _prompt, data, schema) => {
      if (role === 'judge') return schema.parse({ summary: 'unit', verdict: trial === 2 ? 'pass' : 'fail' });
      if (role === 'locate') {
        if (trial) expect(data).toMatchObject({ previous: [{ files: ['index.html'], retained: false }] });
        return schema.parse({ summary: 'unit', files: [trial ? 'format.js' : 'index.html'] });
      }
      const change = trial++ ? { file: 'format.js', before: 'x.slice(0, -1)', after: 'x' } :
        { file: 'index.html', before: '<input', after: '<input size="5"' };
      return schema.parse({ summary: 'unit', changes: [change] });
    };
    const runner: Parameters<typeof exercise>[4] = async (phase, commit, paths) => {
      const fixed = repo.read(commit, 'format.js').includes('=> x;');
      const pass: WebPass = { id: randomUUID(), phase, sha: commit, startedAt: at, endedAt: at, sandbox: randomUUID(),
        browser: 'unit', snapshot: image, entry: image, walks: paths.map(p => walk(fixed, p.variant, p.expect[0]![2])) };
      if (trial === 1) pass.walks[0]!.frames.at(-1)!.observations[0]!.actual = wrong;
      attest(paths, pass.walks);
      run.passes.push(pass);
      return pass;
    };
    await exercise(run, map, repo, ask, runner, vi.fn(), diff => { attempts.push(diff); return hash(diff); });
    expect(run.status).toBe('review');
    expect(run.candidates.map(c => [c.from, c.status])).toEqual([[sha, 'rejected'], [sha, 'accepted']]);
    expect(attempts[0]).toContain('index.html');
    expect(attempts[1]).toContain('format.js');
    expect(attempts[1]).not.toContain('index.html');
  });

  it('exhausts exactly two reworks without resetting the budget', async () => {
    const test = scenario('budget');
    await test.start();
    expect(test.run.status).toBe('failed');
    expect(test.run.candidates.map(c => c.status)).toEqual(['rejected', 'rejected', 'rejected']);
  });
});
