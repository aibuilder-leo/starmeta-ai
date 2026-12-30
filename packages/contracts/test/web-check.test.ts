import { describe, expect, it } from 'vitest';
import { WebControl, WebCheckCommand, WebPath, WebWalk } from '../src/rd';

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
  it('keeps observed live region identifiers read-only and distinct from actions', () => {
    const control = { key: 'c1', role: 'status', name: '实时结果', blocked: false, liveId: 'outputTotal', readOnly: true };
    expect(WebControl.parse(control)).toEqual(control);
    for (const patch of [{ role: 'button' }, { readOnly: undefined }, { byValue: true }, { liveId: '#other' }])
      expect(WebControl.safeParse({ ...control, ...patch }).success).toBe(false);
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
