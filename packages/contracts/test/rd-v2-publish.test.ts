import { describe, expect, it } from 'vitest';
import { classifyPublish, PublishObservation, ReconcilePublishBody } from '../src/rd';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const DESCRIPTION = '实现导出修复';

type MrState = 'opened' | 'closed' | 'merged' | 'locked';
interface ObservationInput {
  branchSha?: string | null;
  mr?: { iid: number; sha: string | null; description: string | null; state: MrState } | null;
  multipleOpenMrs?: boolean;
}

function classify(overrides: {
  delivery?: 'push' | 'merge_request';
  expectedSha?: string;
  expectedDescription?: string;
  priorShas?: string[];
  observed?: ObservationInput;
} = {}) {
  return classifyPublish({
    delivery: overrides.delivery ?? 'push',
    expectedSha: overrides.expectedSha ?? SHA,
    expectedDescription: overrides.expectedDescription ?? DESCRIPTION,
    priorShas: overrides.priorShas ?? [],
    observed: PublishObservation.parse({ branchSha: SHA, mr: null, ...overrides.observed }),
  });
}

function openedMr(overrides: Partial<{ iid: number; sha: string | null; description: string | null; state: MrState }> = {}) {
  return { iid: 12, sha: SHA, description: DESCRIPTION, state: 'opened' as const, ...overrides };
}

describe('v2 publish observation schema', () => {
  it('accepts strict, complete observations and defaults multipleOpenMrs', () => {
    const parsed = PublishObservation.parse({ branchSha: SHA, mr: null });
    expect(parsed.multipleOpenMrs).toBe(false);
    expect(PublishObservation.parse({ branchSha: null, mr: null, multipleOpenMrs: true })).toEqual({ branchSha: null, mr: null, multipleOpenMrs: true });
    expect(PublishObservation.safeParse({ branchSha: OTHER, mr: null, multipleOpenMrs: false }).success).toBe(true);
    expect(PublishObservation.safeParse({
      branchSha: SHA, multipleOpenMrs: false,
      mr: { iid: 1, sha: SHA, description: 'x', state: 'opened' },
    }).success).toBe(true);
  });
  it('rejects unknown fields at both levels', () => {
    expect(PublishObservation.safeParse({ branchSha: SHA, mr: null, extra: 1 }).success).toBe(false);
    expect(PublishObservation.safeParse({ branchSha: SHA, mr: { iid: 1, sha: SHA, description: 'x', state: 'opened', extra: 1 } }).success).toBe(false);
    expect(PublishObservation.safeParse({ branchSha: SHA, mr: { iid: 1, sha: SHA, description: 'x' } }).success).toBe(false);
  });
  it('validates branch SHA length and hex alphabet', () => {
    for (const sha of ['0'.repeat(40), 'f'.repeat(64), '9'.repeat(41), 'a'.repeat(63)]) expect(PublishObservation.safeParse({ branchSha: sha, mr: null }).success).toBe(true);
    for (const sha of ['a'.repeat(39), 'a'.repeat(65), 'A'.repeat(40), `${'a'.repeat(39)}g`, '', 'refs/heads/main']) {
      expect(PublishObservation.safeParse({ branchSha: sha, mr: null }).success).toBe(false);
    }
    expect(PublishObservation.safeParse({ branchSha: null, mr: null }).success).toBe(true);
  });
  it('validates MR iid, state and nullable fields', () => {
    expect(PublishObservation.safeParse({ branchSha: SHA, mr: { iid: 0, sha: null, description: null, state: 'opened' } }).success).toBe(false);
    expect(PublishObservation.safeParse({ branchSha: SHA, mr: { iid: -1, sha: null, description: null, state: 'opened' } }).success).toBe(false);
    expect(PublishObservation.safeParse({ branchSha: SHA, mr: { iid: 1.5, sha: null, description: null, state: 'opened' } }).success).toBe(false);
    expect(PublishObservation.safeParse({ branchSha: SHA, mr: { iid: 1, sha: null, description: null, state: 'draft' } }).success).toBe(false);
    expect(PublishObservation.safeParse({ branchSha: SHA, mr: { iid: 1, sha: null, description: null, state: 'merged' } }).success).toBe(true);
  });
  it('accepts only an expectedVersion in the reconcile body', () => {
    expect(ReconcilePublishBody.safeParse({ expectedVersion: 1 }).success).toBe(true);
    for (const expectedVersion of [0, -1, 1.5, '1', null]) expect(ReconcilePublishBody.safeParse({ expectedVersion }).success).toBe(false);
    expect(ReconcilePublishBody.safeParse({ expectedVersion: 1, extra: true }).success).toBe(false);
    expect(ReconcilePublishBody.safeParse({}).success).toBe(false);
  });
});

describe('classifyPublish', () => {
  it('reports conflict when multiple MRs are open, even before other rules', () => {
    expect(classify({ observed: { branchSha: SHA, multipleOpenMrs: true } })).toBe('conflict');
    expect(classify({ observed: { branchSha: null, multipleOpenMrs: true } })).toBe('conflict');
    expect(classify({ observed: { branchSha: SHA, mr: openedMr(), multipleOpenMrs: true } })).toBe('conflict');
  });
  it('reports conflict for a closed, merged or locked task MR', () => {
    for (const state of ['closed', 'merged', 'locked'] as const) {
      expect(classify({ delivery: 'merge_request', observed: { branchSha: SHA, mr: openedMr({ state }) } })).toBe('conflict');
      expect(classify({ delivery: 'push', observed: { branchSha: SHA, mr: openedMr({ state }) } })).toBe('conflict');
    }
    expect(classify({ delivery: 'merge_request', observed: { branchSha: null, mr: openedMr({ state: 'opened' }) } })).toBe('absent');
  });
  it('reports absent when the remote branch is missing or only at a prior session SHA', () => {
    expect(classify({ observed: { branchSha: null } })).toBe('absent');
    expect(classify({ delivery: 'merge_request', observed: { branchSha: null, mr: null } })).toBe('absent');
    expect(classify({ observed: { branchSha: OTHER }, priorShas: [OTHER] })).toBe('absent');
    expect(classify({ delivery: 'merge_request', observed: { branchSha: OTHER, mr: null }, priorShas: [OTHER] })).toBe('absent');
    expect(classify({ observed: { branchSha: OTHER }, priorShas: [SHA, OTHER] })).toBe('absent');
  });
  it('reports conflict when the remote branch was changed by someone else', () => {
    expect(classify({ observed: { branchSha: OTHER } })).toBe('conflict');
    expect(classify({ delivery: 'merge_request', observed: { branchSha: OTHER, mr: openedMr({ sha: OTHER }) } })).toBe('conflict');
    expect(classify({ observed: { branchSha: OTHER }, priorShas: [SHA] })).toBe('conflict');
    // 上一版是 open MR 但远端已被他人改写：仍按 SHA 判定 conflict，不覆盖。
    expect(classify({ observed: { branchSha: OTHER, mr: openedMr({ sha: OTHER, description: DESCRIPTION }) }, priorShas: [] })).toBe('conflict');
  });
  it('reports published for a push when the expected SHA is on the branch', () => {
    expect(classify({ observed: { branchSha: SHA } })).toBe('published');
    expect(classify({ observed: { branchSha: SHA, mr: openedMr({ sha: OTHER }) } })).toBe('published');
    expect(classify({ expectedSha: 'c'.repeat(64), observed: { branchSha: 'c'.repeat(64) } })).toBe('published');
  });
  it('reports published for a merge request only when SHA and description match', () => {
    expect(classify({ delivery: 'merge_request', observed: { branchSha: SHA, mr: openedMr() } })).toBe('published');
    expect(classify({ delivery: 'merge_request', observed: { branchSha: SHA, mr: openedMr({ sha: OTHER }) } })).toBe('partial');
    expect(classify({ delivery: 'merge_request', observed: { branchSha: SHA, mr: openedMr({ description: '旧描述' }) } })).toBe('partial');
    expect(classify({ delivery: 'merge_request', observed: { branchSha: SHA, mr: openedMr({ description: null }) } })).toBe('partial');
    expect(classify({ delivery: 'merge_request', observed: { branchSha: SHA, mr: openedMr({ sha: null }) } })).toBe('partial');
    expect(classify({ delivery: 'merge_request', observed: { branchSha: SHA, mr: null } })).toBe('partial');
  });
  it('treats a priorShas hit as absent before judging the MR payload', () => {
    // 返工场景：远端仍是本会话上一版 SHA，可安全补发新版（即使旧 MR 描述不同）。
    expect(classify({ delivery: 'merge_request', observed: { branchSha: OTHER, mr: openedMr({ sha: OTHER, description: '旧描述' }) }, priorShas: [OTHER] })).toBe('absent');
  });
});
