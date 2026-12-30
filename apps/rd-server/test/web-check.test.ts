import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestHash, WebMap, WebRun, type WebControl, type WebPass, type WebRoute, type WebWalk } from '@starmeta-ai/contracts/rd';
import { gitOk } from '../src/git';
import { exercise, variation } from '../src/web-check/loop';
import { allowedPath, mapPaths, type Ask } from '../src/web-check/model';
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

  it('requires exact plan coverage, separate sessions and independent assertion truth', () => {
    const good = walk(true);
    attest([path], [good]);
    expect(() => attest([path, path], [good, good])).toThrow();
    expect(() => attest([path], [{ ...good, frames: good.frames.slice(1) }])).toThrow();
    expect(() => attest([path], [walk(true, true)])).toThrow();
    good.frames.at(-1)!.observations[0]!.actual = 'wrong';
    expect(() => attest([path], [good])).toThrow();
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
    const before = ['x.slice(0, -1)', 'x.trim()', 'x.trimEnd()'][iteration];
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

  it('exhausts exactly two reworks without resetting the budget', async () => {
    const test = scenario('budget');
    await test.start();
    expect(test.run.status).toBe('failed');
    expect(test.run.candidates.map(c => c.status)).toEqual(['rejected', 'rejected', 'rejected']);
  });
});
