import { AuditQuery } from '@starmeta-ai/contracts/rd';
import { expect, it } from 'vitest';
import { readAuditPage } from '../src/audit-page';
import { openDatabase } from '../src/db';

it('paginates local audit rows by stable ID while retaining the date bound and legacy task ordering', () => {
  const db = openDatabase(':memory:');
  try {
    const at = '2026-12-01T10:00:00.000Z';
    const put = (time: string, action: string, task: string, summary: string) =>
      db.run('INSERT INTO audit_log(at,action,task_id,summary) VALUES (?,?,?,?)', time, action, task, summary);
    put('2026-12-02T00:00:00Z', 'project.audit', 'one', 'outside-end');
    for (let i = 0; i < 52; i++) put(at, 'project.audit', 'one', 'entry-' + i);
    put(at, 'another.action', 'two', 'another');
    put('2026-11-30T23:59:59Z', 'project.audit', 'one', 'outside-start');
    const filters = { action: 'project.audit', since: '2026-12-01T08:00:00+08:00', before: '2026-12-02T08:00:00+08:00' };
    const first = readAuditPage(db, AuditQuery.parse(filters));
    expect(first.items).toHaveLength(50);
    expect(first.items[0]).toMatchObject({ summary: 'entry-51', task_id: 'one' });
    const last = readAuditPage(db, AuditQuery.parse({ ...filters, before: first.nextBefore }));
    expect(last.items.map(r => r.summary)).toEqual(['entry-1', 'entry-0']);
    expect(last.nextBefore).toBeNull();
    expect(new Set([...first.items, ...last.items].map(r => r.id)).size).toBe(52);
    const task = { ...filters, taskId: 'one', limit: 1 };
    const page = readAuditPage(db, AuditQuery.parse(task));
    expect(page.items[0]?.summary).toBe('entry-0');
    expect(readAuditPage(db, AuditQuery.parse({ ...task, before: page.nextBefore })).items[0]?.summary).toBe('entry-1');
  } finally { db.raw.close(); }
});
