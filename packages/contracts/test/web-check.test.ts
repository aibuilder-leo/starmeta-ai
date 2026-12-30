import { describe, expect, it } from 'vitest';
import { WebScene, WebSite, WebControl, WebCheckCommand, WebPath, WebWalk } from '../src/rd';

const hash = 'sha256:' + '1'.repeat(64);
const run = { action: 'run', employeeId: 'member', requestId: crypto.randomUUID(), confirmed: true, sha: 'a'.repeat(40), revision: hash, scope: ['w1'], repair: false };
describe('Web 项目走查', () => {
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
