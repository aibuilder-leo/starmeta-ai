import { describe, expect, it } from 'vitest';
import { aggregateChildren, ChildSessionRequest, validateChildSessions } from '../src/rd';

const parent = { allowedPaths: ['src/'], depth: 0, isChild: false };
const child = (childKey: string, path: string, dependsOn: string[] = []) => ChildSessionRequest.parse({ childKey, goal: 'do work', allowedPaths: [path], dependsOn });
describe('session tree', () => {
  it('rejects overlaps, escapes, cycles, unknown dependencies and nested split', () => {
    expect(() => validateChildSessions(parent, [child('a', 'src/a'), child('b', 'src/b', ['a'])])).not.toThrow();
    expect(() => validateChildSessions(parent, [child('a', 'src/a'), child('b', 'src/a/file')])).toThrow();
    expect(() => validateChildSessions(parent, [child('a', 'src2/a')])).toThrow();
    expect(() => validateChildSessions(parent, [child('a', '../src/a')])).toThrow();
    expect(() => validateChildSessions({ ...parent, isChild: true }, [child('a', 'src/a')])).toThrow();
    expect(() => validateChildSessions(parent, [child('a', 'src/a', ['b']), child('b', 'src/b', ['a'])])).toThrow();
    expect(() => validateChildSessions(parent, [child('a', 'src/a', ['missing'])])).toThrow();
    expect(() => validateChildSessions(parent, [])).toThrow();
    expect(() => validateChildSessions(parent, Array.from({ length: 5 }, (_, i) => child(`c${i}`, `src/${i}`)))).toThrow();
  });
  it('aggregates only explicit completion and attention', () => {
    expect(aggregateChildren([{ state: 'done', waitReason: null }, { state: 'cancelled', waitReason: null }])).toEqual({ settled: true, needsAttention: false });
    expect(aggregateChildren([{ state: 'waiting', waitReason: 'gate' }])).toEqual({ settled: false, needsAttention: true });
    expect(aggregateChildren([{ state: 'failed', waitReason: null }])).toEqual({ settled: false, needsAttention: true });
    expect(aggregateChildren([{ state: 'stopped', waitReason: null }])).toEqual({ settled: false, needsAttention: true });
  });
});
