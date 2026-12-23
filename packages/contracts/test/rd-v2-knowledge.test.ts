import { describe, expect, it } from 'vitest';
import {
  KnowledgeBinding, KnowledgeHit, KnowledgeSnapshot, ProjectKnowledgeAccess, ProjectKnowledgeBindings, UpdateProjectKnowledgeBody,
  knowledgeHitHash, knowledgeQueryHash, knowledgeSnapshotHash, makeKnowledgeHit, makeKnowledgeSnapshot,
} from '../src/rd';
import type { KnowledgeSnapshot as Snapshot } from '../src/rd';

const query = '项目如何生成发布说明？';
const hit = makeKnowledgeHit({
  knowledgeBaseId: 'kb_release',
  documentId: 'doc-1',
  chunkId: 'chunk-2',
  title: '发布说明规范',
  sourceUri: 'https://docs.example.invalid/release',
  locator: '§3',
  text: '发布说明必须列出固定基线、候选 SHA 与未验证项。',
  score: 0.91,
});

function readySnapshot(): Snapshot {
  return makeKnowledgeSnapshot({
    status: 'ready',
    provider: 'agentkit',
    knowledgeBaseId: 'kb_release',
    query,
    queryHash: knowledgeQueryHash(query),
    hits: [hit],
    createdAt: '2026-11-12T00:00:00.000Z',
  });
}

describe('knowledge bindings', () => {
  it('limits enterprise bindings to project and knowledge base IDs and exposes no service details', () => {
    expect(ProjectKnowledgeBindings.safeParse({ prj_demo: 'kb.demo:1' }).success).toBe(true);
    expect(ProjectKnowledgeBindings.safeParse({ '*': 'kb' }).success).toBe(false);
    expect(ProjectKnowledgeBindings.safeParse({ demo: 'https://example.test/' }).success).toBe(false);
    expect(ProjectKnowledgeBindings.safeParse({ demo: ['kb'] }).success).toBe(false);
    const access = { configured: true, knowledgeBaseId: null, revoked: true };
    expect(ProjectKnowledgeAccess.safeParse(access).success).toBe(true);
    expect(ProjectKnowledgeAccess.safeParse({ ...access, token: 'fixture' }).success).toBe(false);
  });

  it('requires explicit external-content acknowledgement before enabling', () => {
    const binding = { provider: 'agentkit', knowledgeBaseId: 'kb_release', enabled: true, externalContentAcknowledged: true };
    expect(KnowledgeBinding.safeParse(binding).success).toBe(true);
    expect(KnowledgeBinding.safeParse({ ...binding, externalContentAcknowledged: false }).success).toBe(false);
    expect(KnowledgeBinding.safeParse({ ...binding, enabled: false, externalContentAcknowledged: false }).success).toBe(true);
    expect(KnowledgeBinding.safeParse({ ...binding, knowledgeBaseId: '../secret' }).success).toBe(false);
    expect(UpdateProjectKnowledgeBody.safeParse({ expectedVersion: 1, knowledgeBaseId: 'kb_release', enabled: true }).success).toBe(true);
    expect(UpdateProjectKnowledgeBody.safeParse({ expectedVersion: 1, knowledgeBaseId: null, enabled: false }).success).toBe(true);
    expect(UpdateProjectKnowledgeBody.safeParse({ expectedVersion: 1, knowledgeBaseId: null, enabled: true }).success).toBe(false);
  });
});

describe('knowledge snapshots', () => {
  it('freezes project meeting references separately and shares the budget with external hits', () => {
    const local = makeKnowledgeHit({ ...hit, knowledgeBaseId: 'project-meetings', documentId: 'cabdb5ce-fb73-4be6-ad1b-908e5b111680' });
    const meetings = { queryHash: knowledgeQueryHash(query), hits: [local] };
    const frozen = makeKnowledgeSnapshot({ ...readySnapshot(), meetings });
    expect(frozen.snapshotHash).not.toBe(readySnapshot().snapshotHash);
    expect(KnowledgeSnapshot.safeParse({ ...frozen, meetings: { ...meetings, hits: [{ ...local, text: 'changed' }] } }).success).toBe(false);
    expect(() => makeKnowledgeSnapshot({ ...frozen, hits: Array.from({ length: 6 }, (_, i) => ({ ...hit, chunkId: String(i) })) })).toThrow();
  });
  it('hashes hit text on the server and produces a stable snapshot hash', () => {
    expect(hit.contentHash).toBe(knowledgeHitHash(hit.text));
    const first = readySnapshot();
    const second = readySnapshot();
    expect(first.snapshotHash).toBe(second.snapshotHash);
    expect(KnowledgeSnapshot.safeParse(first).success).toBe(true);
  });

  it('rejects changed content, impossible states and oversized retrieval', () => {
    const snapshot = readySnapshot();
    expect(KnowledgeSnapshot.safeParse({ ...snapshot, query: '被篡改的查询' }).success).toBe(false);
    expect(KnowledgeSnapshot.safeParse({ ...snapshot, hits: [{ ...hit, text: '被替换' }] }).success).toBe(false);
    expect(KnowledgeSnapshot.safeParse({ ...snapshot, status: 'empty' }).success).toBe(false);
    const missingReason = {
      status: 'unavailable' as const, provider: 'agentkit' as const, knowledgeBaseId: 'kb_release', query,
      queryHash: knowledgeQueryHash(query), hits: [], createdAt: '2026-11-12T00:00:00.000Z',
    };
    expect(KnowledgeSnapshot.safeParse({ ...missingReason, snapshotHash: knowledgeSnapshotHash(missingReason) }).success).toBe(false);
    const tooLarge = Array.from({ length: 5 }, (_, index) => makeKnowledgeHit({
      ...hit, documentId: `doc-${index}`, chunkId: `chunk-${index}`, text: 'x'.repeat(2_000),
    }));
    expect(KnowledgeHit.safeParse(tooLarge[0]).success).toBe(true);
    expect(KnowledgeSnapshot.safeParse({ ...snapshot, hits: tooLarge }).success).toBe(false);
  });

  it('represents an honest unconfigured or unavailable retrieval without fake hits', () => {
    const unconfigured = makeKnowledgeSnapshot({
      status: 'not_configured', provider: null, knowledgeBaseId: null, query: '',
      queryHash: knowledgeQueryHash(''), hits: [], createdAt: '2026-11-12T00:00:00.000Z',
    });
    expect(unconfigured.status).toBe('not_configured');
    const unavailable = makeKnowledgeSnapshot({
      status: 'unavailable', provider: 'agentkit', knowledgeBaseId: 'kb_release', query,
      queryHash: knowledgeQueryHash(query), hits: [], reason: 'timeout', createdAt: '2026-11-12T00:00:00.000Z',
    });
    expect(unavailable.reason).toBe('timeout');
  });
});
