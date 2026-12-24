import { describe, expect, it } from 'vitest';
import { AgentkitMemoryBindings, ProjectMemorySuggestion, ProjectMemoryReceipt, GrowthDecisionReceipt, GrowthMemoryReview, ProjectMemoryTrail, ConfirmMemoryBody, CreateMemoryBody, GrowthMemoryQuery, GrowthRevisionContent, GrowthTimelinePage, MemoryExport, initialMemoryState, memorySetHash, memoryToMarkdown, selectMemories, transitionMemory } from '../src/rd';
import type { MemoryRecord } from '../src/rd';

const memory = (id: string, scope: MemoryRecord['scope'], scopeRef: string | null, text: string, useCount = 0): MemoryRecord => ({
  id, scope, scopeRef, text, useCount, state: 'active', revision: 1, source: { kind: 'manual' },
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', lastUsedAt: null,
});
describe('memories', () => {
  it('accepts only pending project suggestions and never trusts a client-supplied state or cloud status', () => {
    const body = { projectId: 'p', text: '核对版本' };
    expect(ProjectMemorySuggestion.parse(body)).toEqual(body);
    for (const invalid of [{ state: 'active' }, { scope: 'global' }, { text: '   ' }, { text: '字'.repeat(501) }]) {
      expect(ProjectMemorySuggestion.safeParse({ ...body, ...invalid }).success).toBe(false);
    }
    const receipt = { id: 'm', version: 1, revision: 1, state: 'proposed' };
    expect(ProjectMemoryReceipt.parse(receipt)).toEqual(receipt);
    expect(ProjectMemoryReceipt.safeParse({ ...receipt, agentkit: 'submitted' }).success).toBe(false);
  });

  it('requires explicit approval for both data flows and distinguishes submission from retrieval', () => {
    const target = { collectionId: '155e8739-8e94-4db6-a20b-a4ad01d246e5', namespace: 'uat',
      sendConfirmed: true, sendTaskGoals: true };
    expect(AgentkitMemoryBindings.parse({ p: target })).toEqual({ p: target });
    expect(AgentkitMemoryBindings.parse({ p: { ...target, collectionId: 'mem-4d89eb17-dddd-4fbf-98dd-a8a4233289ed' } })).toMatchObject({
      p: { collectionId: 'mem-4d89eb17-dddd-4fbf-98dd-a8a4233289ed' },
    });
    for (const bad of [{ sendConfirmed: false }, { sendTaskGoals: undefined }, { collectionId: '' }, { namespace: '' }, { extra: true }]) {
      expect(AgentkitMemoryBindings.safeParse({ p: { ...target, ...bad } }).success).toBe(false);
    }
    const receipt = { id: 'm', revision: 1, version: 2, state: 'active' };
    expect(GrowthDecisionReceipt.parse(receipt)).toEqual(receipt);
    expect(GrowthDecisionReceipt.safeParse({ ...receipt, agentkit: 'submitted' }).success).toBe(true);
    expect(GrowthDecisionReceipt.safeParse({ ...receipt, agentkit: 'deleted' }).success).toBe(false);
  });
  it('requires current authority and conflict information for review and excludes historical text', () => {
    const record = { id: 'm', revision: 2, version: 4, text: '当前约定', scope: 'project', state: 'proposed', purgePending: false,
      sourceTaskId: 'task', currentActorId: 'owner', canConfirm: true, canForget: true, requiresConflictReview: false };
    expect(GrowthMemoryReview.parse({ ...record, selectedRevision: { text: '旧约定' } })).toEqual(record);
    const cloudSync = { status: 'recalled', at: '2026-01-01T00:00:00.000Z', canVerify: false };
    expect(GrowthMemoryReview.parse({ ...record, cloudSync }).cloudSync).toEqual(cloudSync);
    for (const extra of [{ status: 'deleted' }, { remoteId: 'private' }, { at: 'untrusted' }]) {
      expect(GrowthMemoryReview.safeParse({ ...record, cloudSync: { ...cloudSync, ...extra } }).success).toBe(false);
    }
    for (const key of ['version', 'currentActorId', 'canConfirm', 'canForget', 'requiresConflictReview']) {
      expect(GrowthMemoryReview.safeParse({ ...record, [key]: undefined }).success).toBe(false);
    }
  });

  it('bounds growth summaries by Unicode character and omits purged text', () => {
    const item = { id: 'event', at: '2026-12-01T00:00:00Z', kind: 'lesson.proposed', memoryId: 'm', revision: 1,
      taskId: null, summary: '🌟'.repeat(200), state: 'proposed', useCount: 0, sourceTaskPublicNumber: null,
      lastUsedTaskPublicNumber: null, version: 1, canConfirm: false, canForget: false };
    const valid = (entry: unknown) =>
      GrowthTimelinePage.safeParse({ items: [entry], nextBefore: null }).success;
    expect(valid(item)).toBe(true);
    expect(valid({ ...item, taskPublicNumber: 'W-123' })).toBe(true);
    expect(valid({ ...item, taskPublicNumber: '' })).toBe(false);
    expect(valid({ ...item, summary: item.summary + '字' })).toBe(false);
    expect(valid({ ...item, useCount: -1 })).toBe(false);
    expect(valid({ ...item, state: 'purged' })).toBe(false);
    expect(valid({ ...item, state: 'purged', summary: null })).toBe(true);
  });
  it('accepts historical growth selections with or without an employee and permits withheld revision text', () => {
    expect(GrowthMemoryQuery.parse({ projectId: 'p', revision: '1' })).toEqual({ projectId: 'p', revision: 1 });
    expect(GrowthMemoryQuery.parse({ projectId: 'p', employeeId: 'e' })).toEqual({ projectId: 'p', employeeId: 'e' });
    expect(GrowthMemoryQuery.safeParse({ projectId: 'p', revision: '0' }).success).toBe(false);
    expect(GrowthRevisionContent.parse({ revision: 2, text: null }).text).toBeNull();
    expect(GrowthRevisionContent.safeParse({ revision: 1, text: '甲'.repeat(501) }).success).toBe(false);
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

it('keeps project memory receipts small, distinct, and free from raw task or project contents', () => {
  const source = { taskId:'s', publicNumber:'T-10', employeeId:'e1', title:'订单金额' };
  const used = { ...source, taskId:'t', employeeId:'e2', publicNumber:'T-12' };
  const row = { memoryId:'m', revision:1, source, recent:[used] };
  expect(ProjectMemoryTrail.parse(row)).toEqual(row);
  for (const recent of [[source],[used,used],[{...used,goal:'不得泄露原文'}],Array.from({length:6},(_,i)=>({...used,taskId:String(i)}))])
    expect(ProjectMemoryTrail.safeParse({...row,recent}).success).toBe(false);
});
