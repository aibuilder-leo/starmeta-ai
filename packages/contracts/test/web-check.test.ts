import { describe, expect, it } from 'vitest';
import { WebFrame, WebSurvey, ProductOutline, WebRun, ancillaryIndex, webMapReadiness, WebScene, WebSite, WebControl, WebCheckCommand, WebPath, WebWalk } from '../src/rd';

const hash = 'sha256:' + '1'.repeat(64);
const run = { action: 'run', employeeId: 'member', requestId: crypto.randomUUID(), confirmed: true, sha: 'a'.repeat(40), revision: hash, scope: ['w1'], repair: false };
describe('Web 项目走查', () => {
  it('keeps blocked previews for inspection and distinguishes a mismatch from an inaccessible route', () => {
    const blocked = { route: 'w1', outcome: 'blocked' as const, denied: 1 };
    const all = webMapReadiness([blocked]);
    expect(all.status).toBe('blocked');
    expect(all.message).toContain('写请求');
    expect(all.message).not.toContain('选出');
    const mixed = webMapReadiness([blocked, { route: 'w2', outcome: 'fail', denied: 0 }]);
    expect(mixed.status).toBe('draft');
    expect([...mixed.blocked]).toEqual(['w1']);
    expect(mixed.message).toContain('1 条受阻');
    expect(mixed.message).toContain('预期不符');
    expect(webMapReadiness([{ ...blocked, denied: 0 }]).message).not.toContain('写请求');
    expect(webMapReadiness(undefined).blocked.size).toBe(0);
  });

  it('binds API discovery to a live schema, with typed per-step receipts and no arbitrary requests', () => {
    const http = { method: 'GET', path: '/openapi.json', status: 200, bytes: 300, elapsedMs: 6, fields: [], digest: hash, operations: 9 };
    const api = { method: 'POST', path: '/api/CreateNote', kind: 'create', resource: 'Note', parent: 'Folder' };
    const control = { role: 'operation', name: 'CreateNote', key: 'c1', blocked: false, api };
    const survey = { preview: 'asgi', entryPath: '/', entry: hash, sources: ['app/main.py'], controls: [control], http };
    expect(WebSurvey.parse(survey)).toEqual(survey);
    for (const patch of [{ http: undefined }, { preview: 'dsh' }, { entry: 'sha256:' + '2'.repeat(64) }, { http: { ...http, status: 403 } }])
      expect(WebSurvey.safeParse({ ...survey, ...patch }).success).toBe(false);
    for (const path of ['https://external/api/CreateNote', '//internal/api/CreateNote', '/../CreateNote', '/api/CreateNote?q=1', '/api/DeleteNote'])
      expect(WebControl.safeParse({ ...control, api: { ...api, path } }).success).toBe(false);
    const frame = { http, at: new Date().toISOString(), action: '接口声明', observations: [] };
    expect(WebFrame.parse(frame)).toEqual(frame);
    const coverage = { selected: 2, restricted: 3, inputs: 3, other: 1 };
    expect(WebFrame.safeParse({ ...frame, http: { ...http, coverage } }).success).toBe(true);
    expect(WebFrame.safeParse({ ...frame, http: { ...http, operations: 10, coverage } }).success).toBe(false);
    expect(WebFrame.safeParse({ ...frame, http: { ...http, requested: { page: 1, pageSize: 20 } } }).success).toBe(false);
    for (const patch of [{ image: hash }, { http: undefined }, { http: { ...http, body: 'raw' } }])
      expect(WebFrame.safeParse({ ...frame, ...patch }).success).toBe(false);
    expect(WebControl.safeParse({ ...control, api: { ...api, crossPage: true } }).success).toBe(false);
    const page = { ...http, method: 'POST', path: '/api/ListNotes', requested: { page: 2, pageSize: 1 }, matchesSecond: true };
    expect(WebFrame.safeParse({ ...frame, http: page }).success).toBe(true);
    for (const requested of [{ page: 3, pageSize: 1 }, { page: 2, pageSize: 20 }, { page: 1, pageSize: 100 }])
      expect(WebFrame.safeParse({ ...frame, http: { ...page, requested } }).success).toBe(false);
    const p = { title: '创建', goal: '返回相同标识', actions: [['c1', 'request', '']], expect: [['c1', 'http', '创建标识一致']] };
    expect(WebPath.parse(p)).toEqual(p);
    expect(WebPath.safeParse({ ...p, actions: [['c1', 'request', '{}']] }).success).toBe(false);
    expect(WebPath.safeParse({ ...p, expect: [['c1', 'http', '200']] }).success).toBe(false);
  });

  it('preserves the actual parent when retrying from the same source', () => {
    const candidate = { sha: 'b'.repeat(40), from: run.sha, at: new Date().toISOString(), patch: hash,
      status: 'rejected', attempt: 1, files: ['index.html'] };
    const retry = { ...candidate, sha: 'c'.repeat(40), patch: 'sha256:' + '2'.repeat(64),
      files: ['format.js'], attempt: 2, status: 'accepted' };
    const parsed = WebRun.parse({ id: crypto.randomUUID(), requestId: run.requestId, projectId: 'x', actor: 'user',
      employeeId: run.employeeId, employeeRevision: 'v1', sha: run.sha, mapRevision: hash, startedAt: candidate.at,
      environment: hash, scope: run.scope, repair: true, passes: [], candidates: [candidate, retry], calls: [],
      message: '', status: 'review' });
    expect(parsed.candidates).toEqual([candidate, retry]);
  });

  it('keeps service and desktop source paths separate from executable maps and runtime verdicts', () => {
    const at = new Date().toISOString();
    const step = { file: 'api/sessions.py', line: 11, title: 'POST /sessions' };
    const path = { title: '会话', goal: '创建后查找相同的会话', steps: [step] };
    const outline = { kind: 'service', excluded: ['docs-site/landing/index.html'], paths: [path] };
    const record = { ...run, id: crypto.randomUUID(), projectId: 'x', actor: 'user', employeeRevision: 'v1',
      startedAt: at, environment: hash, scope: [], passes: [], candidates: [], calls: [], message: '', status: 'outline', outline };
    const { action: _a, revision: _r, confirmed: _c, ...body } = record;
    expect(WebRun.parse(body).outline).toEqual(outline);
    const reference = (basis?: string) => ProductOutline.safeParse({ ...outline, paths: [{ ...path,
      steps: [{ ...step, test: { file: 'tests/items.py', line: 2, title: 'test_items', ...(basis && { basis }) } }],
    }] });
    expect(reference().success).toBe(true);
    for (const basis of ['route', 'symbol', 'helper']) expect(reference(basis).success).toBe(true);
    expect(reference('passed').success).toBe(false);
    for (const patch of [{ repair: true }, { status: 'passed' }, { scope: ['w1'] }, { mapRevision: hash }, { outline: undefined }])
      expect(WebRun.safeParse({ ...body, ...patch }).success).toBe(false);
    for (const patch of [{ file: '../admin' }, { file: '/etc/a' }, { image: hash }, { line: 0 }])
      expect(ProductOutline.safeParse({ ...outline, paths: [{ ...path, steps: [{ ...step, ...patch }] }] }).success).toBe(false);
    expect(ancillaryIndex(outline.excluded[0]!)).toBe(true);
    expect(ancillaryIndex('apps/config-docs/index.html')).toBe(false);
  });
  it('binds confirmation to a scope, a map and an exact head without runtime overrides', () => {
    expect(WebCheckCommand.parse(run)).toEqual(run);
    expect(WebCheckCommand.parse({ ...run, follow: true })).toMatchObject({ follow: true });
    expect(WebCheckCommand.parse({ action: 'unfollow', requestId: run.requestId, runId: crypto.randomUUID() })).toBeTruthy();
    for (const patch of [{ employeeId: undefined }, { scope: [] }, { scope: ['w2', 'w2'] }, { confirmed: false }, { sha: 'main' },
      { follow: 1 }, { scope: ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'] }, { revision: 'current' }, { url: 'https://example.org' }, { worker: hash }, { model: 'fake' }, { cookie: 'x' }, { repair: undefined }])
      expect(WebCheckCommand.safeParse({ ...run, ...patch }).success).toBe(false);
  });
  it('separates captured navigation and follow-up frames from verified results', () => {
    const frame = { at: new Date().toISOString(), action: '导航', image: hash, observations: [] };
    const scene = { via: 'c1', title: '目录', labels: ['项目'], frame, aliases: ['c2'], next: [{ key: 'c3', frame }] };
    expect(WebScene.parse(scene)).toEqual(scene);
    const verdict = { ...frame, observations: [{ check: '目录', expected: '是', actual: '是', ok: true }] };
    for (const patch of [{ frame: verdict }, { next: [{ key: 'c3', frame: verdict }] }, { aliases: ['#link'] }])
      expect(WebScene.safeParse({ ...scene, ...patch }).success).toBe(false);
  });
  it('only accepts named disclosure buttons and page-level result comparisons', () => {
    const button = { key: 'c1', role: 'button', name: '类别', disclosure: true, blocked: false };
    expect(WebControl.parse(button)).toEqual(button);
    for (const patch of [{ role: 'link' }, { unnamed: true }, { byValue: true }, { pressed: false }, { disclosure: 'selector' }])
      expect(WebControl.safeParse({ ...button, ...patch }).success).toBe(false);
    const p = { title: '按地区筛选', goal: '筛选后只显示部分条目', actions: [['c2', 'click', '']] };
    expect(WebPath.safeParse({ ...p, expect: [['page', 'results', '减少且非空']] }).success).toBe(true);
    for (const condition of [['c2', 'results', '减少且非空'], ['page', 'results', '自行猜测']])
      expect(WebPath.safeParse({ ...p, expect: [condition] }).success).toBe(false);
  });

  it('accepts bounded text limits, never a caller-supplied validation program', () => {
    const control = { key: 'c1', role: 'textbox', name: '标题', blocked: false, maxLength: 120 };
    expect(WebControl.parse(control)).toEqual(control);
    for (const patch of [{ maxLength: 241 }, { maxLength: -1 }, { maxLength: '2' }, { role: 'button' }])
      expect(WebControl.safeParse({ ...control, ...patch }).success).toBe(false);
  });
  it('keeps observed live region identifiers read-only and distinct from actions', () => {
    const control = { key: 'c1', role: 'status', name: '实时结果', blocked: false, liveId: 'outputTotal', readOnly: true };
    expect(WebControl.parse(control)).toEqual(control);
    for (const patch of [{ role: 'button' }, { readOnly: undefined }, { byValue: true }, { liveId: '#other' }])
      expect(WebControl.safeParse({ ...control, ...patch }).success).toBe(false);
  });
  it('pins a structural list tab to its observed id without accepting locators or inferred state', () => {
    const tab = { key: 'c2', role: 'tab', name: '概览', listTab: 'overview', blocked: false };
    expect(WebControl.parse(tab)).toEqual(tab);
    for (const change of [{ role: 'link' }, { listTab: 'li[data-tab]' }, { listTab: '#home' },
      { listTab: 'overview" i],button' }, { pressed: true }, { unnamed: true }])
      expect(WebControl.safeParse({ ...tab, ...change }).success).toBe(false);
  });
  it('accepts bounded nested HTML entries and observed sections only', () => {
    const site = { entry: 'public/portal/index.html', unbuilt: ['app/index.html'] };
    expect(WebSite.parse(site)).toEqual(site);
    for (const entry of ['../index.html', 'root/../../index.html', '/index.html', '.git/index.html', 'docs\\index.html',
      'a//index.html', 'app/index.html#x', 'https://example.org/index.html', 'a/b/c/d/e/f/g/index.html'])
      expect(WebSite.safeParse({ ...site, entry }).success).toBe(false);
    const link = { key: 'c1', role: 'link', name: '功能', blocked: false, section: { id: 'intro', title: '功能一览' } };
    expect(WebControl.parse(link)).toEqual(link);
    for (const change of [{ role: 'textbox' }, { blocked: true }, { section: { id: 'a b', title: '文字' } }])
      expect(WebControl.safeParse({ ...link, ...change }).success).toBe(false);
  });
  it('admits semantic operations only and requires an expected result', () => {
    const path = { title: '编辑', goal: '保留输入', actions: [['c2', 'fill', 'draft']], expect: [['c2', 'value', 'draft']] };
    expect(WebPath.parse(path)).toEqual(path);
    for (const patch of [{ actions: [['#save', 'click', '']] }, { actions: [['c2', 'script', '']] }, { expect: [] }])
      expect(WebPath.safeParse({ ...path, ...patch }).success).toBe(false);
  });
  it('does not count missing or contradictory evidence, or write attempts, as passes', () => {
    const frame = { at: new Date().toISOString(), action: '查看', image: hash, observations: [{ check: '显示', expected: '1', actual: '1', ok: true }] };
    const walk = { id: crypto.randomUUID(), variant: false, route: 'w1', outcome: 'pass', frames: [frame], denied: 0, note: '' };
    expect(WebWalk.parse(walk)).toEqual(walk);
    for (const patch of [{ denied: 1 }, { frames: [] }, { frames: [{ ...frame, observations: [] }] }, { outcome: 'fail' }])
      expect(WebWalk.safeParse({ ...walk, ...patch }).success).toBe(false);
  });
});
