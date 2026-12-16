import { describe, expect, it, vi } from 'vitest';
import { AgentkitMemory } from '../src/knowledge/agentkit-memory';
import { mem0ClientFromEnv } from '../src/knowledge/mem0';

const instance = '00000000-0000-4000-8000-000000000001';
const env = {
  STARMATE_MEM0_BASE_URL: 'https://memory.example.invalid/',
  STARMATE_MEM0_MEMORY_ID: instance,
  STARMATE_MEM0_API_KEY: 'fixture-account.instance:test-key',
};
const partition = { MemoryCollectionId: instance, AgentUserId: 'project-scope' };
const search = { ...partition, Query: '交付约定', Limit: 5 };
const list = { ...partition, Page: 1, PageSize: 100 };
const deletion = { ...partition, MemoryId: 'record-1' };
const row = { id: 'record-1', user_id: partition.AgentUserId, memory: '核对变更范围' };
const save = { ...partition, Data: { Conversation: [{ Role: 'user', MessageId: 'local-only',
  Content: [{ Type: 'input_text', Text: '确认规则' }] }] } };

describe('mem0 connection policy', () => {
  it('is absent by default and requires a complete server-side configuration', () => {
    expect(mem0ClientFromEnv({})).toBeUndefined();
    expect(() => mem0ClientFromEnv({ ...env, STARMATE_MEM0_MEMORY_ID: '' })).toThrow(/实例 ID/);
    expect(() => mem0ClientFromEnv({ ...env, STARMATE_MEM0_API_KEY: 'bad\r\nheader' })).toThrow(/API Key/);
    expect(JSON.stringify(mem0ClientFromEnv(env))).not.toContain('fixture-account');
    for (const raw of ['https://user:password@memory.example.invalid', 'https://memory.example.invalid/?key=test',
      'https://memory.example.invalid/#fragment', 'https://memory.example.invalid/../', 'file:///memory']) {
      expect(() => mem0ClientFromEnv({ ...env, STARMATE_MEM0_BASE_URL: raw })).toThrow(/HTTPS/);
    }
  });

  it('allows HTTP only on an explicit RFC1918 IPv4 literal with an independent opt-in', () => {
    const connection = (host: string, optIn = '1') => () => mem0ClientFromEnv({
      ...env, STARMATE_MEM0_BASE_URL: `http://${host}:8080`, STARMATE_MEM0_ALLOW_PRIVATE_HTTP: optIn,
    });
    for (const numbers of [[10, 0], [172, 16], [172, 31], [192, 168]]) {
      const host = [...numbers, 0, 1].join('.');
      expect(connection(host, '0')).toThrow(/HTTPS/);
      expect(connection(host)).not.toThrow();
      expect(() => mem0ClientFromEnv({ ...env, STARMATE_MEM0_BASE_URL: 'http://' + host,
        STARMATE_MEM0_ALLOW_PUBSERVICE_HTTP: '1' })).toThrow(/HTTPS/);
    }
    for (const host of ['localhost', 'memory.example.invalid', '127.0.0.1', '[::1]', '10.1', '167772161', '0xa000001',
      '010.0.0.1', '172.15.0.1', '172.32.0.1', '192.169.0.1', [169, 254, 0, 1].join('.')]) {
      expect(connection(host)).toThrow(/HTTPS/);
    }
  });

  it('accepts PubService literals only with the dedicated opt-in and keeps it separate from private HTTP', () => {
    const connection = (host: string, pub = '1', local = '0') => () => mem0ClientFromEnv({
      ...env, STARMATE_MEM0_BASE_URL: 'http://' + host, STARMATE_MEM0_ALLOW_PRIVATE_HTTP: local,
      STARMATE_MEM0_ALLOW_PUBSERVICE_HTTP: pub,
    });
    for (const second of [18, 19]) {
      const host = [198, second, 0, 42].join('.');
      expect(connection(host, '0')).toThrow(/HTTPS/);
      expect(connection(host, '0', '1')).toThrow(/HTTPS/);
      expect(connection(host)).not.toThrow();
    }
    for (const host of ['198.17.255.255', '198.20.0.1', '198.18.1', '198.19.0.012', '198.18.0.256',
      '198.18.0.1.example.invalid', '198.18.0.1@localhost', '127.0.0.1', [169, 254, 0, 1].join('.')]) {
      expect(connection(host)).toThrow(/HTTPS/);
    }
  });

  it('rejects unbound scopes, unsupported operations and cancellation without sending anything', async () => {
    const send = vi.fn<typeof fetch>();
    const client = mem0ClientFromEnv(env, send)!;
    await expect(client.call('QueryMemorySdk', { ...search, MemoryCollectionId: 'other' })).rejects.toMatchObject({ reason: 'unauthorized' });
    await expect(client.call('CreateMemorySdk', { ...save, AgentUserId: '' })).rejects.toMatchObject({ reason: 'unauthorized' });
    await expect(client.call('UpdateMemory', partition)).rejects.toMatchObject({ reason: 'unauthorized' });
    await expect(client.call('QueryMemorySdk', search, AbortSignal.abort())).rejects.toMatchObject({ reason: 'timeout' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('mem0 protocol and receipts', () => {
  it('uses a distinct project and employee partition and never treats a stale or foreign hint as new memory', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ event_id: 'queued' }))
      .mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json({ results: [{ id: 'one', memory: row.memory }] }));
    const service = new AgentkitMemory(mem0ClientFromEnv(env, send)!, {
      demo: { collectionId: instance, namespace: 'test', sendConfirmed: true, sendTaskGoals: true },
    });
    const entry = { id: 'entry', revision: 1, scope: 'employee' as const, scopeRef: 'engineer', text: row.memory, state: 'active' as const };
    await expect(service.synchronize('demo', { ...entry, state: 'proposed' }, entry, () => true)).resolves.toBe('submitted');
    const hints = await service.recall({ projectId: 'demo', employeeId: 'engineer' }, search.Query);
    expect(hints?.matches(entry)).toBe(10);
    expect(hints?.matches({ ...entry, scopeRef: 'other' })).toBe(0);
    expect(hints?.matches({ ...entry, state: 'forgotten' })).toBe(0);
    expect(hints?.matches({ ...entry, scope: 'project', scopeRef: 'demo' })).toBe(0);
    const scopes = send.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).user_id);
    expect(scopes[0]).toBe(scopes[2]);
    expect(scopes[0]).not.toBe(scopes[1]);
    expect(scopes[0]).not.toContain('engineer');
  });

  it('transmits only scoped conversation content and distinguishes accepted writes from recalled records', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ event_id: 'write-1', status: 'PENDING' }))
      .mockResolvedValueOnce(Response.json({ results: [row] }));
    const client = mem0ClientFromEnv(env, send)!;
    await expect(client.call('CreateMemorySdk', save)).resolves.toEqual({ RequestId: 'write-1' });
    await expect(client.call('QueryMemorySdk', search)).resolves.toEqual({ Data: [{ Memories: [
      { MemoryId: row.id, Memory: row.memory, AgentUserId: row.user_id },
    ] }] });
    const [addURL, add] = send.mock.calls[0]!;
    const [searchURL, query] = send.mock.calls[1]!;
    expect(addURL).toBe(env.STARMATE_MEM0_BASE_URL + 'v3/memories/add/');
    expect(searchURL).toBe(env.STARMATE_MEM0_BASE_URL + 'v2/memories/search/');
    for (const input of [add, query]) {
      expect(input).toMatchObject({ method: 'POST', redirect: 'error',
        headers: { authorization: 'Token ' + env.STARMATE_MEM0_API_KEY } });
      expect(input?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(JSON.parse(String(add?.body))).toEqual({ memory_id: instance, user_id: row.user_id, messages: [{ role: 'user', content: '确认规则' }] });
    expect(JSON.parse(String(query?.body))).toEqual({ memory_id: instance, user_id: row.user_id, query: search.Query, top_k: 5 });
  });

  it('accepts plain recall hints but never promotes them or a mismatched record to deletion authority', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ memories: ['测试约定'] }))
      .mockResolvedValueOnce(Response.json([{ ...row, user_id: 'different' }]))
      .mockResolvedValueOnce(Response.json([{ ...row, memory_id: 'other' }]))
      .mockResolvedValueOnce(Response.json([{ ...row, user_id: undefined }]));
    const client = mem0ClientFromEnv(env, send)!;
    const signal = AbortSignal.timeout(3000);
    await expect(client.call('QueryMemorySdk', search, signal)).resolves.toMatchObject({ Data: [{ Memories: [{ Memory: '测试约定' }] }] });
    await expect(client.call('QueryMemorySdk', search, signal)).rejects.toMatchObject({ reason: 'invalid_response' });
    await expect(client.call('QueryMemorySdk', search, signal)).rejects.toMatchObject({ reason: 'invalid_response' });
    await expect(client.call('ListMemories', list, signal)).rejects.toMatchObject({ reason: 'invalid_response' });
    await expect(client.call('DeleteMemory', deletion, signal)).rejects.toMatchObject({ reason: 'unauthorized' });
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('consumes a scoped listing once and requires a positive record-specific deletion response', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [row] }))
      .mockResolvedValueOnce(Response.json({ message: 'Memory deleted successfully!' }))
      .mockResolvedValueOnce(Response.json([row]))
      .mockResolvedValueOnce(Response.json({}));
    const client = mem0ClientFromEnv(env, send)!;
    const signal = AbortSignal.timeout(3000);
    await expect(client.call('ListMemories', list, signal)).resolves.toMatchObject({ MemoryList: [{ MemoryId: row.id }] });
    await expect(client.call('DeleteMemory', deletion, AbortSignal.timeout(3000))).rejects.toMatchObject({ reason: 'unauthorized' });
    await expect(client.call('DeleteMemory', { ...deletion, AgentUserId: 'other' }, signal)).rejects.toMatchObject({ reason: 'unauthorized' });
    await expect(client.call('DeleteMemory', deletion, signal)).resolves.toEqual({ MemoryId: row.id });
    expect(send.mock.calls[1]).toMatchObject([env.STARMATE_MEM0_BASE_URL + 'v1/memories/record-1/', { method: 'DELETE', redirect: 'error' }]);
    await expect(client.call('DeleteMemory', deletion, signal)).rejects.toMatchObject({ reason: 'unauthorized' });
    await client.call('ListMemories', list, signal);
    await expect(client.call('DeleteMemory', deletion, signal)).rejects.toMatchObject({ reason: 'invalid_response' });
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('degrades unsupported listing, ambiguous writes and transport failure without exposing content or retrying', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('fixture-error', { status: 404 }))
      .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ status: 'failed', event_id: 'record' }))
      .mockResolvedValueOnce(Response.json({ code: 500, event_id: 'record' }))
      .mockRejectedValueOnce(new Error('provider error with private content'))
      .mockResolvedValueOnce(Response.json({ results: [], pad: 'x'.repeat(524288) }));
    const client = mem0ClientFromEnv(env, send)!;
    const service = new AgentkitMemory(client, {
      project: { collectionId: instance, namespace: 'test', sendConfirmed: true, sendTaskGoals: true },
    });
    const entry = { id: 'entry', revision: 1, scope: 'project' as const, scopeRef: 'project', text: '测试规则', state: 'active' as const };
    await expect(service.synchronize('project', entry, { ...entry, state: 'forgotten' }, () => true)).resolves.toBe('unverified');
    await expect(service.synchronize('project', { ...entry, state: 'proposed' }, entry, () => true)).resolves.toBe('unverified');
    await expect(client.call('CreateMemorySdk', save)).rejects.toMatchObject({ reason: 'upstream' });
    await expect(client.call('CreateMemorySdk', save)).rejects.toMatchObject({ reason: 'upstream' });
    await expect(client.call('CreateMemorySdk', save)).rejects.toThrow(/^AICP request failed \(upstream\)$/);
    await expect(client.call('QueryMemorySdk', search)).rejects.toThrow(/^AICP request failed \(upstream\)$/);
    expect(send).toHaveBeenCalledTimes(6);
  });
});
