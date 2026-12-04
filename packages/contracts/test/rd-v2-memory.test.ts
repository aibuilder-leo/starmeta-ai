import { describe, expect, it } from 'vitest';
import { ConfirmMemoryBody, CreateMemoryBody, GrowthTimelinePage, MemoryExport, initialMemoryState, memorySetHash, memoryToMarkdown, selectMemories, transitionMemory } from '../src/rd';
import type { MemoryRecord } from '../src/rd';

const memory = (id: string, scope: MemoryRecord['scope'], scopeRef: string | null, text: string, useCount = 0): MemoryRecord => ({
  id, scope, scopeRef, text, useCount, state: 'active', revision: 1, source: { kind: 'manual' },
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', lastUsedAt: null,
});
describe('memories', () => {
  it('bounds growth summaries by Unicode character and omits purged text', () => {
    const item = { id: 'event', at: '2026-12-01T00:00:00Z', kind: 'lesson.proposed', memoryId: 'm', revision: 1,
      taskId: null, summary: '🌟'.repeat(200), state: 'proposed', useCount: 0, sourceTaskPublicNumber: null,
      lastUsedTaskPublicNumber: null, version: 1, canConfirm: false, canForget: false };
    const valid = (entry: unknown) =>
      GrowthTimelinePage.safeParse({ items: [entry], nextBefore: null }).success;
    expect(valid(item)).toBe(true);
    expect(valid({ ...item, summary: item.summary + '字' })).toBe(false);
    expect(valid({ ...item, useCount: -1 })).toBe(false);
    expect(valid({ ...item, state: 'purged' })).toBe(false);
    expect(valid({ ...item, state: 'purged', summary: null })).toBe(true);
  });
  it('transitions without restoring purged content', () => {
    expect(transitionMemory('active', 'forget')).toBe('forgotten');
    expect(transitionMemory('forgotten', 'restore')).toBe('active');
    expect(transitionMemory('forgotten', 'purge')).toBe('purged');
    expect(() => transitionMemory('purged', 'restore')).toThrow();
    expect(transitionMemory('proposed', 'confirm')).toBe('active');
    expect(transitionMemory('proposed', 'forget')).toBe('forgotten');
    expect(transitionMemory('proposed', 'purge')).toBe('purged');
    expect(CreateMemoryBody.safeParse({ requestId: 'r', scope: 'project', text: 'x' }).success).toBe(false);
    expect(CreateMemoryBody.safeParse({ requestId: 'r', scope: 'global', text: 'x' }).success).toBe(true);
    expect(ConfirmMemoryBody.safeParse({ expectedVersion: 1 }).success).toBe(true);
  });
  it('selects scope, priority and greedy budget deterministically', () => {
    const entries = [memory('g', 'global', null, 'g', 100), memory('p', 'project', 'p', 'project'), memory('e', 'employee', 'e', 'e'), memory('other', 'employee', 'x', 'x')];
    const chosen = selectMemories(entries, { projectId: 'p', employeeId: 'e' }, { maxCount: 3, maxChars: 2 });
    expect(chosen.map((m) => m.id)).toEqual(['e', 'g']);
    expect(selectMemories([{ ...entries[0]!, state: 'proposed' }], { projectId: 'p', employeeId: 'e' })).toEqual([]);
    expect(memorySetHash(chosen)).toBe(memorySetHash([...chosen].reverse()));
    expect(memoryToMarkdown(chosen)).toContain('(manual)');
    const purged = { ...entries[0]!, state: 'purged' };
    expect(MemoryExport.safeParse({ schemaVersion: 1, exportedAt: '2026-01-01T00:00:00Z', items: [purged] }).success).toBe(false);
  });
  it('defaults new memories to proposed unless confirmation is explicitly disabled', () => {
    // 未设置（含整个 settings 缺失、memory 缺失、requireConfirm 缺失）→ 确认后生效
    expect(initialMemoryState(undefined)).toBe('proposed');
    expect(initialMemoryState({})).toBe('proposed');
    expect(initialMemoryState({ memory: {} })).toBe('proposed');
    expect(initialMemoryState({ memory: { requireConfirm: true } })).toBe('proposed');
    // 只有显式 false 才直接生效
    expect(initialMemoryState({ memory: { requireConfirm: false } })).toBe('active');
  });
});
