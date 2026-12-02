import {
  KnowledgeSnapshot, knowledgeQueryHash, makeKnowledgeSnapshot,
  type KnowledgeBinding, type KnowledgeSnapshot as Snapshot, type KnowledgeUnavailableReason, type TaskKind,
} from '@starmeta-ai/contracts/rd';
import type { KnowledgeSearchClient } from './agentkit';

const MAX_QUERY_CHARS = 4_000;

/** Server-generated query: user goal plus task context; no repository contents or absolute paths. */
export function knowledgeQuery(goal: string, taskKind: TaskKind, projectName: string): string {
  const header = `项目：${projectName}\n任务类型：${taskKind === 'review' ? '只读评审' : '编码'}\n目标：\n`;
  const remaining = Math.max(0, MAX_QUERY_CHARS - Array.from(header).length);
  return `${header}${Array.from(goal).slice(0, remaining).join('')}`;
}

function snapshot(input: {
  status: Snapshot['status'];
  provider: Snapshot['provider'];
  knowledgeBaseId: string | null;
  query: string;
  hits: Snapshot['hits'];
  reason?: KnowledgeUnavailableReason;
  createdAt: string;
}): KnowledgeSnapshot {
  return makeKnowledgeSnapshot({
    ...input, queryHash: knowledgeQueryHash(input.query),
  });
}

/** A ready snapshot may be injected only while the same project destination is still enabled. */
export function knowledgeBindingAllowsSnapshot(snapshot: Snapshot, binding: KnowledgeBinding | null): boolean {
  if (snapshot.status !== 'ready') return true;
  return Boolean(binding?.enabled && binding.knowledgeBaseId === snapshot.knowledgeBaseId);
}

export interface RetrieveKnowledgeInput {
  binding: KnowledgeBinding | null;
  client: KnowledgeSearchClient;
  query: string;
  createdAt: string;
  /** A child session must reuse the root snapshot instead of querying a changed knowledge base. */
  existing?: Snapshot;
}

/** Perform the single read-only retrieval for a session and return an immutable snapshot. */
export async function retrieveKnowledge(input: RetrieveKnowledgeInput): Promise<KnowledgeSnapshot> {
  if (input.existing) return KnowledgeSnapshot.parse(input.existing);
  const { binding, client, createdAt } = input;
  if (!binding) {
    return snapshot({ status: 'not_configured', provider: null, knowledgeBaseId: null, query: '',
      hits: [], createdAt });
  }
  if (!binding.enabled) {
    return snapshot({ status: 'disabled', provider: binding.provider, knowledgeBaseId: binding.knowledgeBaseId,
      query: '', hits: [], createdAt });
  }
  if (!client.configured) {
    return snapshot({ status: 'unavailable', provider: binding.provider, knowledgeBaseId: binding.knowledgeBaseId,
      query: input.query, hits: [], reason: 'not_configured', createdAt });
  }
  let result: Awaited<ReturnType<KnowledgeSearchClient['search']>>;
  try {
    result = await client.search({ knowledgeBaseId: binding.knowledgeBaseId, query: input.query, topK: 6 });
  } catch {
    result = { ok: false, reason: 'upstream' };
  }
  if (!result.ok || result.hits.some((hit) => hit.knowledgeBaseId !== binding.knowledgeBaseId)) {
    return snapshot({ status: 'unavailable', provider: binding.provider, knowledgeBaseId: binding.knowledgeBaseId,
      query: input.query, hits: [], reason: result.ok ? 'invalid_response' : result.reason, createdAt });
  }
  return snapshot({ status: result.hits.length ? 'ready' : 'empty', provider: binding.provider,
    knowledgeBaseId: binding.knowledgeBaseId, query: input.query, hits: result.hits, createdAt });
}
