import { afterEach, describe, expect, it, vi } from 'vitest';
import { KNOWLEDGE_MAX_HIT_CHARS, knowledgeQueryHash, verifyKnowledgeSnapshot } from '@starmeta-ai/contracts/rd';
import { knowledgeClientFromEnv } from '../src/knowledge/agentkit';
import { ksyunClientFromEnv, type KsyunAction } from '../src/knowledge/ksyun';
import { retrieveKnowledge } from '../src/knowledge/service';

const env = {
  STARMATE_KSYUN_AICP_ENDPOINT: 'https://aicp.example.invalid',
  STARMATE_KSYUN_ACCESS_KEY_ID: 'fixture-id',
  STARMATE_KSYUN_SECRET_ACCESS_KEY: 'fixture-key',
  STARMATE_KSYUN_SESSION_TOKEN: 'fixture-session',
};
const enabled = { ...env, STARMATE_KSYUN_KNOWLEDGE: '1' };
const request = { knowledgeBaseId: 'ds-one', query: '工程约定', topK: 6 };
const record = { Score: 0.8, Segment: { Id: 'seg-one', DocumentId: 'doc-one', Document: { Name: '测试指南' }, Content: '运行测试' } };

afterEach(() => vi.useRealTimers());

describe('KOP signed resource transport', () => {
  it('routes only pre-online to staging and signs for the underlying resource region', async () => {
    const send = vi.fn<typeof fetch>(async () => Response.json({ Records: [] }));
    for (const region of ['pre-online', undefined, 'cn-shanghai-3']) {
      const client = ksyunClientFromEnv({ ...env, STARMATE_KSYUN_REGION: region }, send)!;
      await client.call('RetrieveKnowledge', { DatasetId: 'ds-one', Query: '项目约定' });
      const init = send.mock.calls.at(-1)![1]!;
      const headers = new Headers(init.headers);
      const expected = region === 'cn-shanghai-3' ? region : 'cn-beijing-6';
      expect(headers.get('x-ksc-custom-source')).toBe(region === 'pre-online' ? 'pre' : null);
      expect(headers.get('x-ksc-region')).toBe(expected);
      expect(headers.get('authorization')).toContain('/' + expected + '/aicp/aws4_request');
      expect(JSON.parse(String(init.body)).Region).toBe(expected);
    }
  });

  it('maps indexed Markdown chunks without Segment.Id and checks the document identity', async () => {
    const indexed = { ...record.Segment, Id: undefined, IndexNodeId: 'idx-1' };
    const search = (Id: string) => knowledgeClientFromEnv(enabled, async () =>
      Response.json({ Records: [{ Segment: { ...indexed, Document: { Name: 'README.md', Id } } }] })).search(request);
    expect(await search('doc-one')).toMatchObject({ ok: true, hits: [{ chunkId: 'idx-1', title: 'README.md' }] });
    expect(await search('doc-other')).toEqual({ ok: false, reason: 'invalid_response' });
  });
  it('requires dedicated credentials and an HTTPS origin without accepting request parameters or echoing unsafe values', () => {
    expect(ksyunClientFromEnv({})).toBeUndefined();
    expect(ksyunClientFromEnv({ ...env, STARMATE_KSYUN_SECRET_ACCESS_KEY: '' })).toBeUndefined();
    expect(JSON.stringify(ksyunClientFromEnv(env))).not.toContain('fixture');
    for (const origin of ['http://aicp.example.invalid', 'https://name:fixture@aicp.example.invalid',
      'https://aicp.example.invalid/path', 'https://aicp.example.invalid?token=fixture', 'https://aicp.example.invalid#fragment',
      'https://aicp.example.invalid:99999']) {
      expect(() => ksyunClientFromEnv({ ...env, STARMATE_KSYUN_AICP_ENDPOINT: origin }))
        .toThrow('STARMATE_KSYUN_AICP_ENDPOINT 必须是 HTTPS 服务根地址');
    }
    for (const key of ['STARMATE_KSYUN_SESSION_TOKEN', 'STARMATE_KSYUN_ACCESS_KEY_ID', 'STARMATE_KSYUN_REGION']) {
      expect(() => ksyunClientFromEnv({ ...env, [key]: 'bad\r\nfixture' })).toThrow('金山云服务凭证或区域配置无效');
    }
  });

  it('matches independent Signature V4 vectors for the UTF-8 POST payload and a sorted RFC 3986 GET query', async () => {
    // Reference values computed offline with @smithy/signature-v4, signing the same three headers.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-02-04T07:09:11Z') });
    const send = vi.fn<typeof fetch>(async () => Response.json({ Code: 0, Data: { ok: true } }));
    const client = ksyunClientFromEnv(env, send)!;
    await expect(client.call('QueryMemorySdk', { Query: '台账' })).resolves.toEqual({ Code: 0, Data: { ok: true } });
    await client.call('GetSkillDownloadUrl', { VersionId: "a+b c!*'()", SkillId: 'docs/v1' });
    const [postURL, post] = send.mock.calls[0]!;
    const [getURL, get] = send.mock.calls[1]!;
    expect(postURL).toBe('https://aicp.example.invalid/?Action=QueryMemorySdk&Version=2025-11-14');
    expect(JSON.parse(String(post?.body))).toMatchObject({ Action: 'QueryMemorySdk', Query: '台账', Accesskey: 'fixture-id' });
    expect(getURL).toBe('https://aicp.example.invalid/?Action=GetSkillDownloadUrl&SkillId=docs%2Fv1&Version=2024-06-12&VersionId=a%2Bb%20c%21%2A%27%28%29');
    expect(get?.body).toBeUndefined();
    const prefix = 'AWS4-HMAC-SHA256 Credential=fixture-id/20260204/cn-beijing-6/aicp/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=';
    const postSignature = '699b62c4687e687298c19542a8030a3691b0df358d31e4550963f282bea0369c';
    const getSignature = '8ec77fdf37331b3d908654ecd073e8b8b4833c329aeb3395eb2692f017989187';
    expect(post).toMatchObject({ method: 'POST', redirect: 'error', headers: {
      authorization: prefix + postSignature, 'x-ksc-security-token': 'fixture-session', 'x-amz-date': '20260204T070911Z',
    } });
    expect(get).toMatchObject({ method: 'GET', redirect: 'error', headers: { authorization: prefix + getSignature } });
    expect(JSON.stringify(send.mock.calls)).not.toContain('fixture-key');
  });

  it('limits signed operations, parameters, payload size and caller cancellation before sending', async () => {
    const send = vi.fn<typeof fetch>();
    const client = ksyunClientFromEnv(env, send)!;
    await expect(client.call('Unregistered' as KsyunAction, {})).rejects.toMatchObject({ reason: 'unauthorized' });
    await expect(client.call('ListSkillSpaces', { Action: 'other' })).rejects.toMatchObject({ reason: 'invalid_response' });
    await expect(client.call('CreateMemorySdk', { Data: 'x'.repeat(524288) })).rejects.toMatchObject({ reason: 'invalid_response' });
    await expect(client.call('QueryMemorySdk', {}, AbortSignal.abort())).rejects.toMatchObject({ reason: 'timeout' });
    expect(send).not.toHaveBeenCalled();
  });

  it('does not retry uncertain writes or expose provider errors', async () => {
    const send = vi.fn<typeof fetch>(async () => { throw new Error('fixture-session'); });
    await expect(ksyunClientFromEnv(env, send)!.call('CreateMemorySdk', {})).rejects.toThrow(/^AICP request failed \(upstream\)$/);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('native AgentKit knowledge', () => {
  it('requires opt-in, keeps the legacy path available, and never switches destinations on an incomplete opt-in', () => {
    const legacy = { STARMATE_KNOWLEDGE_SEARCH_URL: 'https://gateway.example.invalid/search', STARMATE_KNOWLEDGE_TOKEN: 'test' };
    expect(knowledgeClientFromEnv(env).configured).toBe(false);
    expect(knowledgeClientFromEnv({ ...env, ...legacy }).id).toBe('agentkit-http');
    expect(knowledgeClientFromEnv({ ...enabled, ...legacy }).id).toBe('ksyun-aicp');
    expect(() => knowledgeClientFromEnv({ ...legacy, STARMATE_KSYUN_KNOWLEDGE: '1' })).toThrow(/AICP/);
  });

  it('sends one bound lookup and freezes the actual query and bounded, redacted evidence for child reuse', async () => {
    const raw = { ...record, Segment: { ...record.Segment, DatasetId: 'ds-one',
      Content: 'upload_files/private/opaque.md,工程要求 token=fixture-private\n' + '🐾'.repeat(2000) } };
    const send = vi.fn<typeof fetch>(async () => Response.json({ Records: [raw, raw] }));
    const client = knowledgeClientFromEnv(enabled, send);
    const input = {
      client, binding: { provider: 'agentkit' as const, knowledgeBaseId: 'ds-one', enabled: true, externalContentAcknowledged: true },
      query: '🐾'.repeat(300), createdAt: '2026-01-01T12:00:00.000Z',
    };
    const snapshot = await retrieveKnowledge(input);
    const expectedQuery = '🐾'.repeat(250);
    expect(snapshot).toMatchObject({ query: expectedQuery, queryHash: knowledgeQueryHash(expectedQuery), status: 'ready',
      hits: [{ documentId: 'doc-one', chunkId: 'seg-one', title: '测试指南', score: 0.8 }] });
    expect(snapshot.hits[0]!.text.length).toBeLessThanOrEqual(KNOWLEDGE_MAX_HIT_CHARS);
    expect(snapshot.hits[0]!.text).toContain('[来源片段已截断]');
    expect(JSON.stringify(snapshot)).not.toMatch(/upload_files|fixture|opaque/);
    expect(verifyKnowledgeSnapshot(snapshot)).toBe(true);
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body))).toMatchObject({
      Action: 'RetrieveKnowledge', DatasetId: 'ds-one', Query: expectedQuery,
      RetrievalModel: { SearchMethod: 'intelligence_search', TopK: 6, RerankingEnable: false },
    });
    await expect(retrieveKnowledge({ ...input, existing: snapshot })).resolves.toEqual(snapshot);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('distinguishes empty results from failed, mismatched, malformed or oversized replies', async () => {
    const run = (reply: Response) => knowledgeClientFromEnv(enabled, async () => reply).search(request);
    await expect(run(Response.json({ Code: 200, Data: { Records: [] } }))).resolves.toEqual({ ok: true, hits: [] });
    await expect(run(Response.json({ Records: [record] }))).resolves.toMatchObject({ ok: true, hits: [{ text: '运行测试' }] });
    for (const [response, reason] of [
      [new Response('fixture-provider-error', { status: 403 }), 'unauthorized'],
      [new Response(null, { status: 404 }), 'not_found'],
      [new Response(null, { status: 504 }), 'timeout'],
      [Response.json({ Code: 500, Message: 'fixture-provider-error', Records: [] }), 'upstream'],
      [Response.json({ ResponseMetadata: { Error: { Message: 'fixture' } }, Records: [] }), 'upstream'],
      [Response.json({ Data: { Records: [], DatasetId: 'ds-other' } }), 'invalid_response'],
      [Response.json({ Records: [{ Segment: { ...record.Segment, DatasetId: 'ds-other' } }] }), 'invalid_response'],
      [Response.json({ Records: [{ Segment: {} }] }), 'invalid_response'],
      [Response.json({ Records: [], Padding: 'x'.repeat(524288) }), 'invalid_response'],
      [new Response('{"Records":[]}'), 'invalid_response'],
    ] as const) {
      await expect(run(response)).resolves.toEqual({ ok: false, reason });
    }
  });
});
