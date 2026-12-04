import { describe, expect, it } from 'vitest';
import { AuditPage, AuditQuery } from '../src/rd';

describe('audit pagination', () => {
  it('accepts an exclusive date or a page cursor and bounds the page size', () => {
    const until = '2026-12-01T08:00:00+08:00';
    expect(AuditQuery.parse({})).toEqual({ limit: 50 });
    expect(AuditQuery.parse({ action: 'gate.decide', before: until, limit: '200' }))
      .toEqual({ action: 'gate.decide', before: { until }, limit: 200 });
    expect(AuditQuery.parse({ before: JSON.stringify({ id: 7, until }) }).before).toEqual({ id: 7, until });
    for (const bad of [{ limit: 201 }, { limit: '0' }, { before: '2026-02-31' }, { before: '{"id":0}' },
      { before: '{"id":4,"projectId":"foreign"}' }, { since: until, before: until }]) {
      expect(AuditQuery.safeParse(bad).success).toBe(false);
    }
    expect(AuditPage.parse({ items: [] })).toEqual({ items: [], nextBefore: null });
    expect(AuditPage.safeParse({ items: [], nextBefore: until }).success).toBe(false);
  });
});
