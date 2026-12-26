import { describe, expect, it } from 'vitest';
import { GrowthDecisionReceipt, GrowthTimelineItem, GrowthMemoryDecision } from '../src/rd';

describe('project memory decisions', () => {
  const scope = { projectId: 'prj', expectedVersion: 2 };
  const replace = { ...scope, action: 'resolve_conflict', choice: 'replace', previousMemoryId: 'old', previousVersion: 5 };
  it('requires both versions and an explicit choice without changing the single-memory API', () => {
    expect(GrowthMemoryDecision.parse(replace)).toEqual(replace);
    expect(GrowthMemoryDecision.parse({ ...replace, choice: 'keep' })).toMatchObject({ choice: 'keep' });
    for (const invalid of [{ previousVersion: undefined }, { previousVersion: 0 }, { previousMemoryId: '' },
      { choice: 'merge' }, { action: 'confirm' }, { expectedVersion: -2 }, { text: 'extra' }]) {
      expect(GrowthMemoryDecision.safeParse({ ...replace, ...invalid }).success).toBe(false);
    }
    for (const value of [{ action: 'confirm' }, { action: 'forget' }, { action: 'correct', text: '新内容' }]) {
      expect(GrowthMemoryDecision.parse({ ...scope, ...value })).toEqual({ ...scope, ...value });
    }
    expect(GrowthMemoryDecision.safeParse({ ...scope, action: 'correct', text: ' ' }).success).toBe(false);
  });
  it('limits conflict previews to actionable proposals, without a direct confirmation bypass', () => {
    const item = { id: 'log1', at: '2026-12-26T00:00:00.000Z', kind: 'lesson.retrospective', memoryId: 'new',
      revision: 1, taskId: 'task', summary: '新', state: 'proposed', useCount: 0, sourceTaskPublicNumber: 'T1',
      lastUsedTaskPublicNumber: null, version: 2, canConfirm: false, canForget: true,
      conflict: { id: 'old', version: 3, text: '旧', candidateText: '新', canReplace: true } };
    expect(GrowthTimelineItem.parse(item)).toEqual(item);
    for (const invalid of [{ canConfirm: true }, { canForget: false }, { state: 'active' },
      { state: 'purged', summary: null }, { memoryId: 'old' }]) {
      expect(GrowthTimelineItem.safeParse({ ...item, ...invalid }).success).toBe(false);
    }
  });
  it('keeps separate local state and remote sync receipts for each memory', () => {
    const receipt = { id: 'new', version: 3, revision: 1, state: 'active', agentkit: 'submitted',
      replaced: { id: 'old', version: 6, revision: 2, state: 'forgotten', agentkit: 'unverified' } };
    expect(GrowthDecisionReceipt.parse(receipt)).toEqual(receipt);
    for (const invalid of [{ state: 'active' }, { agentkit: 'deleted' }, { version: null }]) {
      expect(GrowthDecisionReceipt.safeParse({ ...receipt, replaced: { ...receipt.replaced, ...invalid } }).success).toBe(false);
    }
  });
});
