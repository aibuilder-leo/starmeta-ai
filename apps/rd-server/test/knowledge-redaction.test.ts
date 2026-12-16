import { describe, expect, it, vi } from 'vitest';
import { knowledgeQueryHash, verifyKnowledgeSnapshot } from '@starmeta-ai/contracts/rd';
import { knowledgeClientFromEnv, NullKnowledgeClient } from '../src/knowledge/agentkit';
import { knowledgeQuery, retrieveKnowledge } from '../src/knowledge/service';

const binding = { provider: 'agentkit', knowledgeBaseId: 'kb-one', enabled: true, externalContentAcknowledged: true } as const;
const createdAt = '2026-12-16T00:00:00.000Z';
const proxy = {
  STARMATE_KNOWLEDGE_SEARCH_URL: 'https://gateway.example.invalid/search',
  STARMATE_KNOWLEDGE_TOKEN: 'fixture+proxy/value',
};
const native = {
  STARMATE_KSYUN_KNOWLEDGE: '1',
  STARMATE_KSYUN_AICP_ENDPOINT: 'https://aicp.example.invalid',
  STARMATE_KSYUN_ACCESS_KEY_ID: 'fixture-id',
  STARMATE_KSYUN_SECRET_ACCESS_KEY: 'fixture-key',
  STARMATE_KSYUN_SESSION_TOKEN: 'fixture-session',
};
const hit = { documentId: 'guide', chunkId: 'step', text: '操作步骤' };

describe('knowledge data boundaries', () => {
  it('redacts task and project content for both the request and all new snapshots', async () => {
    const query = knowledgeQuery(
      '分析 /home/private/path 并核对 Authorization: Bearer opaque-value https://example.invalid/?token=opaque-value',
      'review', '研发 password=opaque-value',
    );
    const send = vi.fn<typeof fetch>(async () => Response.json({ hits: [] }));
    for (const client of [knowledgeClientFromEnv(proxy, send), new NullKnowledgeClient()]) {
      const snapshot = await retrieveKnowledge({ client, binding, createdAt, query });
      expect(snapshot.query).toContain('任务类型：只读评审');
      expect(snapshot.query).toContain('[LOCAL_PATH]');
      expect(snapshot.query).toContain('[REDACTED]');
      expect(snapshot.query).not.toMatch(/opaque-value|private/);
      expect(snapshot.queryHash).toBe(knowledgeQueryHash(snapshot.query));
      expect(JSON.parse(String(send.mock.calls[0]![1]?.body)).query).toBe(snapshot.query);
    }
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    { env: proxy, limit: 4_000, sensitive: proxy.STARMATE_KNOWLEDGE_TOKEN, key: 'query' },
    { env: native, limit: 250, sensitive: native.STARMATE_KSYUN_SESSION_TOKEN, key: 'Query' },
  ])('masks credentials spanning the $limit-character boundary before truncation', async ({ env, limit, sensitive, key }) => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ hits: [], Records: [] }));
    const client = knowledgeClientFromEnv(env, send);
    const prefix = knowledgeQuery('', 'coding', '工程');
    const query = knowledgeQuery('文'.repeat(limit - prefix.length - 7) + sensitive, 'coding', '工程');
    const snapshot = await retrieveKnowledge({ client, binding, createdAt, query });
    const actual = JSON.parse(String(send.mock.calls[0]![1]?.body))[key];
    expect(actual).toBe(snapshot.query);
    expect(actual).toHaveLength(limit);
    expect(actual).not.toContain('fixture');
    expect(verifyKnowledgeSnapshot(snapshot)).toBe(true);
  });

  it('rejects changed source identifiers and masks echoed KOP credentials in accepted hits', async () => {
    const record = { Id: 'segment', DocumentId: 'guide', Document: { Name: native.STARMATE_KSYUN_ACCESS_KEY_ID },
      Content: '操作步骤 ' + native.STARMATE_KSYUN_SESSION_TOKEN + ' ' + native.STARMATE_KSYUN_SECRET_ACCESS_KEY };
    const send = vi.fn<typeof fetch>(async () => Response.json({ Data: { Records: [
      { Segment: { ...record, DocumentId: native.STARMATE_KSYUN_ACCESS_KEY_ID } },
      { Segment: { ...record, Id: 'Bearer opaque-value' } },
      { Segment: { ...record, Id: undefined, IndexNodeId: native.STARMATE_KSYUN_SESSION_TOKEN } },
      { Segment: record },
    ] } }));
    const snapshot = await retrieveKnowledge({ client: knowledgeClientFromEnv(native, send), binding, query: '核对', createdAt });
    expect(snapshot.hits).toHaveLength(1);
    expect(snapshot.hits[0]).toMatchObject({ documentId: 'guide', chunkId: 'segment', title: '[REDACTED]' });
    expect(JSON.stringify(snapshot)).not.toMatch(/fixture|opaque-value/);
    expect(verifyKnowledgeSnapshot(snapshot)).toBe(true);
  });

  it('keeps the gateway token, signed source links and unsafe fallback titles out of evidence', async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ hits: [
      { ...hit, documentId: 'password=opaque-value' },
      { ...hit, chunkId: proxy.STARMATE_KNOWLEDGE_TOKEN },
      { ...hit, locator: encodeURIComponent(proxy.STARMATE_KNOWLEDGE_TOKEN),
        sourceUri: 'https://files.example.invalid/guide?X-Amz-Signature=opaque-value&KSSAccessKeyId=opaque-value',
        text: '文'.repeat(1980) + proxy.STARMATE_KNOWLEDGE_TOKEN + '文'.repeat(100) },
    ] }));
    const snapshot = await retrieveKnowledge({ client: knowledgeClientFromEnv(proxy, send), binding, query: '核对', createdAt });
    expect(snapshot.hits).toHaveLength(1);
    expect(snapshot.hits[0]).toMatchObject({ title: 'guide', locator: '[REDACTED]' });
    expect(JSON.stringify(snapshot)).not.toMatch(/fixture|opaque-value/);
    expect(verifyKnowledgeSnapshot(snapshot)).toBe(true);
  });

  it('rejects mismatched gateway dataset identifiers before normalizing them to the requested binding', async () => {
    for (const body of [{ knowledgeBaseId: 'kb-other', hits: [hit] }, { hits: [{ ...hit, knowledgeBaseId: 'kb-other' }] }]) {
      const client = knowledgeClientFromEnv(proxy, async () => Response.json(body));
      const snapshot = await retrieveKnowledge({ client, binding, query: '核对', createdAt });
      expect(snapshot).toMatchObject({ status: 'unavailable', reason: 'invalid_response', hits: [] });
    }
  });
});
