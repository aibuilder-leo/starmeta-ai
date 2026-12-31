import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type ApiOperation, type WebRoute } from '@starmeta-ai/contracts/rd';
import { gitOk } from '../src/git';
import { exportBundle } from '../src/runners/bundle';
import { apiResults, failedRequest, mapApiPaths } from '../src/web-check/api';
import { allowedPath, develop, type Ask } from '../src/web-check/model';
import { hash, now, WebSource } from '../src/web-check/source';
import { variation } from '../src/web-check/loop';
import { attest } from '../src/web-check/probe';
import { removeTestDir } from './helpers';

const roots: string[] = [];
afterEach(() => { while (roots.length) removeTestDir(roots.pop()!); });

function checkout(files: Record<string, string>, protectedPaths: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), 'walk-'));
  roots.push(home);
  const git = (...args: string[]) => gitOk(home, args, home);
  git('init', '-qb', 'main');
  for (const [name, code] of Object.entries(files)) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), code);
  }
  git('add', '.');
  git('commit', '-qm', 'source');
  return new WebSource(home, home, randomUUID(), git('rev-parse', 'HEAD').trim(), protectedPaths);
}

describe('runnable products', () => {
  it('prefers the declared Web surface of a desktop bundle over marketing and static HTML', () => {
    const repo = checkout({
      'package.json': JSON.stringify({ name: 'another-product', dsh: { bundle: {}, client: { platform: 'web' } },
        scripts: { 'build:client': 'node build.js' }, devDependencies: { electron: '*' } }),
      'pnpm-lock.yaml': 'locked', 'dsh-pin.json': '{}', 'landing/index.html': '<p>Home</p>',
      'src/panel.mjs': 'export const title = "Home"', 'tests/panel-ui.test.mjs': "test('opens the stats panel', () => {});",
    });
    expect(repo.discover()).toMatchObject({ preview: 'dsh', entryPath: '/', hints: [{ title: 'opens the stats panel' }] });
    expect(repo.writable).toEqual(['src/panel.mjs']);
  });

  it('selects a shared offline pack by manifest, rejecting changed locks and added patches', async () => {
    const { dependencyInputs, selectPack } = await import(new URL('../../../deploy/web-check/runtime.mjs', import.meta.url).href);
    const repo = checkout({
      'package.json': '{}', 'pnpm-lock.yaml': 'lock', 'dsh-pin.json': '{"patchDirectory":"patches/current"}',
      'patches/current/one.patch': 'data', 'pyproject.toml': 'project', 'uv.lock': 'locked',
    });
    const root = repo.home;
    const store = join(root, 'store');
    const inputs = dependencyInputs('dsh', root);
    const chosen = join(store, 'dsh', 'packs', hash(JSON.stringify(inputs)).slice(7));
    mkdirSync(chosen, { recursive: true });
    writeFileSync(join(chosen, 'inputs.json'), JSON.stringify(inputs));
    expect(selectPack('dsh', root, store)).toBe(chosen);
    writeFileSync(join(root, 'patches/current/extra.patch'), 'new');
    expect(() => selectPack('dsh', root, store)).toThrow();
    const python = join(store, 'python');
    mkdirSync(python);
    writeFileSync(join(python, 'inputs.json'), JSON.stringify(dependencyInputs('asgi', root)));
    expect(selectPack('asgi', root, store)).toBe(python);
    writeFileSync(join(root, 'uv.lock'), 'new');
    expect(() => selectPack('asgi', root, store)).toThrow();
  });

  it('isolates only endpoint edits for a locked ASGI application and respects protected paths', () => {
    const repo = checkout({
      'app/main.py': 'app = FastAPI()', 'pyproject.toml': 'dependencies=["fastapi"]', 'uv.lock': 'locked',
      'app/api/items.py': 'def items(): pass', 'app/api/private.py': '# restricted',
      'app/api/auth.py': '# auth', 'app/core/database.py': '# database', 'docs/index.html': 'docs',
      'tests/test_list.py': 'async def test_list_items(): pass',
    }, ['app/api/private.py']);
    expect(repo.discover()).toMatchObject({ preview: 'asgi', hints: [{ title: 'test_list_items' }] });
    expect(repo.writable).toEqual(['app/api/items.py']);
    expect(() => repo.apply(repo.base, [{ file: 'app/api/auth.py', before: '# auth', after: '# only' }], ['app/api/auth.py'])).toThrow();
  });

  it('exports a shallow checkout without looking for the unavailable parent', () => {
    const repo = checkout({ 'index.html': '<p>one</p>' });
    const home = repo.home;
    writeFileSync(join(home, 'index.html'), '<p>two</p>');
    gitOk(home, ['commit', '-qam', 'child'], home);
    const dest = join(home, 'shallow-copy');
    gitOk(home, ['clone', '--no-local', '--depth=1', '.', dest], home);
    const sha = gitOk(dest, ['rev-parse', 'HEAD'], home).trim();
    const input = new WebSource(dest, home, randomUUID(), sha, []);
    expect(exportBundle(input.path, home, home, sha, sha)).toMatchObject({ shallowBase: sha });
    expect(gitOk(dest, ['rev-list', '--count', 'HEAD'], home).trim()).toBe('1');
  });
});

const schema = (required: string[], ...fields: string[]) => ({ post: { requestBody: { content: {
  'application/json': { schema: { type: 'object', required, properties: Object.fromEntries(fields.map(f => [f, {}])) } },
} } } });
const contract = { openapi: '3.1.0', paths: {
  '/v1/CreateNote': schema(['FolderId'], 'NoteId', 'FolderId'), '/v1/GetNote': schema([], 'NoteId'),
  '/v1/ListNotes': schema(['FolderId'], 'Page', 'PageSize', 'FolderId'), '/v1/DeleteNote': schema([], 'NoteId'),
  '/v1/ListFolders': schema([], 'Page', 'PageSize'), '/v1/ListPresets': schema([]),
  '/v1/ListKeys': schema([]), '/v1/SendNote': schema([]), '/v1/DeleteFolder': schema([], 'FolderId'),
  '/docs': { get: {} }, '//remote/ListTypes': schema([]), '/v1/../ListTypes': schema([]),
} };
const at = now();
const base = { at, http: { path: '/openapi.json', method: 'GET', status: 200, digest: hash('schema'), fields: [], operations: 11, bytes: 400, elapsedMs: 17 } };
const entry = (path: string, facts: object) => ({ at, http: { path: '/v1/' + path, method: 'POST', status: 200,
  digest: hash(path), fields: ['Data'], code: 0, bytes: 42, elapsedMs: 5, ...facts } });
function pagedNotes(minimum = 1) {
  const spec = structuredClone(contract);
  const body = spec.paths['/v1/ListNotes'].post.requestBody.content['application/json'].schema;
  Object.assign(body.properties, { Page: { type: 'integer', minimum: 1 }, PageSize: { type: 'integer', minimum, maximum: 100 } });
  return spec;
}
async function prepare(spec = contract) {
  const { discoverOperations, resolveCalls } = await import(new URL('../../../deploy/web-check/api.mjs', import.meta.url).href);
  const operations: ApiOperation[] = discoverOperations(spec);
  const { controls } = apiResults({ operations, entry: base, traces: [] }, [], []);
  const ask: Ask = async (_, __, ___, validator) => validator.parse({ summary: '从测试核对约定', routes: [
    { index: 2, area: '笔记', title: '分页', goal: '能列出新建的笔记' },
    { index: 3, area: '笔记', title: '删除', goal: '删除后无法按原标识访问' },
  ] });
  const routes = await mapApiPaths(ask, controls, 'test_list_notes');
  const replay = (p: WebRoute, rows: ReturnType<typeof entry>[], variant = false) => {
    const paths = [{ ...p, variant }];
    const { walks } = apiResults({ operations, entry: base, traces: [rows] }, controls, paths);
    attest(paths, walks, controls);
    return walks[0]!;
  };
  return { operations, resolveCalls, controls, list: routes[0]!, del: routes[1]!, replay };
}
describe('isolated API verification', () => {
  it('uses only complete declared operation groups and cannot follow a new or substituted endpoint', async () => {
    const { list, del, operations, controls, resolveCalls, replay } = await prepare();
    expect(operations.map(op => op.path.split('/').at(-1))).toEqual(['CreateNote', 'GetNote', 'ListNotes', 'DeleteNote', 'ListFolders', 'ListPresets']);
    expect(allowedPath(list, controls)).toBe(true);
    expect(allowedPath({ ...del, actions: del.actions.slice(1) }, controls)).toBe(false);
    expect(allowedPath({ ...list, expect: [['c1', 'http', '读取成功']] }, controls)).toBe(false);
    expect(resolveCalls(del, controls, operations).map((op: ApiOperation) => op.kind)).toEqual(['create', 'delete', 'get']);
    expect(() => resolveCalls(del, controls, operations.slice(1))).toThrow();
    expect(() => resolveCalls({ actions: [['c4', 'request', '']] }, controls, operations)).toThrow();
    expect(() => replay(list, [entry('GetNote', {})])).toThrow();
    expect(() => replay(list, [entry('CreateNote', { verdict: 'pass' })])).toThrow();
  });

  it('excludes inherited security, required parameters and operations with unsafe names from generic reads', async () => {
    const { discoverOperations, coverage } = await import(new URL('../../../deploy/web-check/api.mjs', import.meta.url).href);
    const get = { responses: { 200: { content: { 'application/json': {} } } } };
    const spec = { openapi: '3.0.3', paths: {
      '/books': { get }, '/teams': { get, parameters: [{ required: true }] },
      '/v1/deleteAll': { get }, '/shutdown': { get }, '/users': { get: { ...get, security: [{ bearer: [] }] } },
    } };
    expect(discoverOperations(spec)).toEqual([{ method: 'GET', kind: 'read', path: '/books' }]);
    expect(discoverOperations({ ...spec, security: [{ bearer: [] }] })).toEqual([]);
    expect(coverage(spec, discoverOperations(spec))).toEqual({ selected: 1, restricted: 2, inputs: 1, other: 1 });
  });

  it('requires business identity and pagination, including a fresh verifier variant', async () => {
    const { replay, list } = await prepare();
    const create = entry('CreateNote', { sameId: true });
    const result = (facts: object, variant = false) => replay(list,
      [create, entry('ListNotes', { sameId: true, count: 1, total: 1, page: 1, pageSize: 100,
        requested: { page: 1, pageSize: variant ? 20 : 100 }, ...facts })], variant).outcome;
    expect(result({})).toBe('pass');
    for (const wrong of [{ pageSize: 1 }, { page: 0 }, { total: 0 }, { sameId: false }, { code: 412 }]) expect(result(wrong)).toBe('fail');
    expect(result({ code: 403 })).toBe('blocked');
    expect(variation(list, 'new')?.variant).toBe(true);
    expect(result({}, true)).toBe('fail');
    expect(result({ pageSize: 20 }, true)).toBe('pass');
    expect(() => result({ requested: { page: 1, pageSize: 100 } }, true)).toThrow('分页输入');
  });

  it('checks the second identifier and total even when both first-page sizes pass', async () => {
    const { controls, list, replay } = await prepare(pagedNotes());
    const create = entry('CreateNote', { sameId: true });
    const first = entry('ListNotes', { sameId: true, page: 1, pageSize: 20, count: 2, total: 2,
      requested: { page: 1, pageSize: 20 } });
    const second = (facts: object) => entry('ListNotes', { page: 2, pageSize: 1, count: 1, total: 2,
      requested: { page: 2, pageSize: 1 }, matchesSecond: true, ...facts });
    const verify = (facts: object) => replay(list, [create, first, second(facts)], true);
    expect(verify({}).outcome).toBe('pass');
    for (const bad of [{ count: 0 }, { count: 2 }, { page: 1 }, { pageSize: 20 }, { total: 3 }, { matchesSecond: false }])
      expect(verify(bad).outcome).toBe('fail');
    const failure = verify({ count: 0, matchesSecond: false });
    const paths = [{ ...list, variant: true }];
    expect(() => attest(paths, [failure])).toThrow();
    expect(() => attest(paths, [{ ...failure, frames: failure.frames.slice(0, -1) }], controls)).toThrow();
    const request = failedRequest(list, failure, controls);
    expect(request).toMatchObject({ path: '/v1/ListNotes', response: { count: 0, matchesSecond: false } });
    expect(request?.contract).toContain('第二条');
    expect(request?.response).not.toHaveProperty('requested');
    expect(replay(list, [create, first], true).outcome).toBe('blocked');
    expect(verify({ status: 403 }).outcome).toBe('blocked');
    expect(() => verify({ requested: { page: 1, pageSize: 20 } })).toThrow('跨页');
    expect(() => verify({ matchesSecond: undefined })).toThrow();
  });

  it('pins the extra read to compatible, approved resource lists and only runs it on variants', async () => {
    const { controls, list, replay, resolveCalls } = await prepare(pagedNotes());
    const narrower = await prepare(pagedNotes(10));
    const create = entry('CreateNote', { sameId: true });
    const first = entry('ListNotes', { sameId: true, page: 1, pageSize: 100, count: 1, total: 1,
      requested: { page: 1, pageSize: 100 } });
    expect(replay(list, [create, first]).outcome).toBe('pass');
    expect(() => replay(list, [create, first, first])).toThrow('未确认');
    expect(narrower.operations.some(op => op.crossPage)).toBe(false);
    expect(() => resolveCalls(list, controls, narrower.operations)).toThrow('changed');
    expect(() => narrower.replay(list, [create, first, first], true)).toThrow('未确认');
  });

  it('exposes the mismatched response shape, scopes repairs to one handler and protects unrelated routes', async () => {
    const { controls, replay, list } = await prepare();
    const failure = replay(list, [entry('CreateNote', { sameId: true }),
      entry('ListNotes', { sameId: true, count: 1, page: 1, pageSize: 1, requested: { page: 1, pageSize: 100 }, total: 1, fields: ['Notes', 'Page', 'PageSize'] })]);
    const file = 'app/api/notes.py';
    const repo = checkout({
      'app/main.py': 'app = FastAPI()', 'pyproject.toml': 'dependencies=["fastapi"]', 'uv.lock': 'locked',
      [file]: '@router.post("/ListNotes", tags=["Notes"])\nasync def listing(\n    request: Query,\n):\n    return {"PageSize": request.Page, "Notes": rows}\n\n@router.post("/GetNote")\ndef other():\n    return note\n',
    });
    const askWith = (before: string, after: string): Ask => async (role, _, data, schema) => {
      if (role === 'locate') return schema.parse({ summary: '定位', files: [file] });
      expect(data).toMatchObject({ symptom: { request: { path: '/v1/ListNotes', response: { pageSize: 1, fields: ['Notes', 'Page', 'PageSize'] } } } });
      expect(JSON.stringify(data)).not.toContain('return note');
      return schema.parse({ summary: '修正', changes: [{ file, before, after }] });
    };
    const run = (ask: Ask) => develop(ask, repo, repo.base, repo.base, controls, list, failure, []);
    await expect(run(askWith('return note', 'return other'))).rejects.toThrow('超出');
    await expect(run(askWith('request.Page', 'request.PageSize\nimport os'))).rejects.toThrow('超出');
    const fixed = await run(askWith('request.Page', 'request.PageSize'));
    expect(fixed.diff).toContain('+    return {"PageSize": request.PageSize, "Notes": rows}');
  });

  it('does not mistake HTTP success, deferred deletion, or a changed ID for verified deletion', async () => {
    const { replay, del } = await prepare();
    const go = (deleteFacts: object, getFacts: object) => replay(del, [
      entry('CreateNote', { sameId: true }), entry('DeleteNote', { deleted: true, ...deleteFacts }),
      entry('GetNote', { code: 404, sameId: false, ...getFacts }),
    ]);
    expect(go({}, {}).outcome).toBe('pass');
    expect(go({ sync: 'pending' }, {}).outcome).toBe('fail');
    expect(go({}, { code: 0 }).outcome).toBe('fail');
    expect(go({}, { sameId: true }).outcome).toBe('fail');
    expect(replay(del, [entry('CreateNote', { sameId: false })]).outcome).toBe('blocked');
  });
});
