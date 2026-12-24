import { describe, expect, it, vi } from 'vitest';
import { AgentkitMemory, agentkitMemoryFromEnv } from '../src/knowledge/agentkit-memory';

const binding = {
  collectionId: '155e8739-8e94-4db6-a20b-a4ad01d246e5', namespace: 'test',
  sendTaskGoals: true, sendConfirmed: true,
} as const;
const bindings = { alpha: binding };
const item = { id: 'm1', scope: 'project', scopeRef: 'alpha', state: 'active', text: '核对基线和版本', revision: 1, purgePending: false } as const;
const changed = { ...item, revision: 2, text: '核对基线和验证结果' };
const allowed = () => true;

describe('AgentKit memory trust boundary', () => {
  it.each([binding.collectionId, 'mem-' + binding.collectionId])('limits Broker %s to the bound project, partition and revision', async collectionId => {
    const env = {
      STARMATE_KSYUN_MEMORY_PROVIDER: 'ksmem', STARMATE_KSYUN_MEMORY_BINDINGS: JSON.stringify(bindings),
      STARMATE_AGENTENGINE_RESOURCE_URL: 'https://broker.example.test', STARMATE_AGENTENGINE_AGENT_ID: 'agent-1',
      STARMATE_AGENTENGINE_VERSION_ID: 'v1', STARMATE_AGENTENGINE_MANIFEST_SHA256: 'f'.repeat(64),
      STARMATE_AGENTENGINE_RUNTIME_TOKEN: 'synthetic-token', STARMATE_AGENTENGINE_RESOURCE_PERMIT: 'synthetic-permit',
      STARMATE_AGENTENGINE_MEMORY_USER_ID: 'mp1-' + 'a'.repeat(32), STARMATE_AGENTENGINE_MEMORY_PROJECT_ID: 'alpha',
      STARMATE_AGENTENGINE_MEMORY_COLLECTION_ID: collectionId,
    };
    const calls: string[] = [];
    let saved = '';
    let variant = 'text';
    const fetchImpl: typeof fetch = async (url, init) => {
      const action = String(url).split('/').at(-1)!;
      calls.push(action);
      expect(new Headers(init?.headers).get('x-agentengine-resource-permit')).toBe('synthetic-permit');
      const body = JSON.parse(String(init?.body));
      expect(body.AgentUserId).toBe(env.STARMATE_AGENTENGINE_MEMORY_USER_ID);
      expect(body.MemoryCollectionId).toBe(collectionId);
      if (action === 'CreateMemorySdk') {
        saved = body.Data.Conversation[0].Content[0].Text;
        return Response.json({ Data: { TaskId: 'queue-1' } });
      }
      if (variant === 'expired') return new Response(null, { status: 403 });
      return Response.json({ Data: [{ Memories: [{ MemoryId: 'remote', Memory: variant === 'text' ? item.text : saved,
        AgentUserId: variant === 'foreign' ? 'another-partition' : body.AgentUserId }] }] });
    };
    for (const field of ['STARMATE_AGENTENGINE_RESOURCE_PERMIT', 'STARMATE_AGENTENGINE_MEMORY_COLLECTION_ID',
      'STARMATE_AGENTENGINE_MEMORY_PROJECT_ID']) {
      expect(() => agentkitMemoryFromEnv({ ...env, [field]: '' }, fetchImpl)).toThrow();
    }
    for (const wrong of ['mem-255e8739-8e94-4db6-a20b-a4ad01d246e5', 'mem-mem-' + binding.collectionId]) {
      expect(() => agentkitMemoryFromEnv({ ...env, STARMATE_AGENTENGINE_MEMORY_COLLECTION_ID: wrong }, fetchImpl)).toThrow();
    }
    const cloud = agentkitMemoryFromEnv(env, fetchImpl)!;
    const proposed = { ...item, state: 'proposed' as const };
    expect(await cloud.synchronize('alpha', proposed, item, () => false)).toBe('unverified');
    expect(await cloud.synchronize('alpha', proposed, { ...item, text: 'synthetic-permit' }, allowed)).toBe('unverified');
    await cloud.recall({ projectId: 'beta' }, '其他项目');
    const employee = { ...item, scope: 'employee' as const, scopeRef: 'emp_1' };
    await cloud.synchronize('alpha', { ...employee, state: 'proposed' }, employee, allowed);
    expect(calls).toEqual([]);
    expect(await cloud.synchronize('alpha', proposed, item, allowed)).toBe('submitted');
    expect(saved).toContain(item.text);
    expect(await cloud.verify('alpha', item)).toBe('not_found');
    variant = 'foreign';
    expect(await cloud.verify('alpha', item)).toBe('not_found');
    variant = 'expired';
    expect(await cloud.verify('alpha', item)).toBe('unavailable');
    variant = 'own';
    expect(await cloud.verify('alpha', item)).toBe('recalled');
    const hints = await cloud.recall({ projectId: 'alpha', employeeId: 'emp_1' }, '核对基线');
    expect(hints?.matches(item)).toBeGreaterThan(0);
    for (const other of [employee, changed, proposed, { ...item, scopeRef: 'beta' }]) expect(hints?.matches(other)).toBe(0);
    expect(await cloud.synchronize('alpha', item, { ...item, state: 'forgotten' }, allowed)).toBe('unverified');
    expect(calls.filter(x => x !== 'QueryMemorySdk')).toEqual(['CreateMemorySdk']);
  });

  it('requires a valid provider, two explicit grants and the exact mem0 instance', () => {
    const env = { STARMATE_KSYUN_MEMORY_PROVIDER: 'mem0', STARMATE_KSYUN_MEMORY_BINDINGS: JSON.stringify(bindings),
      STARMATE_MEM0_BASE_URL: 'https://memory.example.test', STARMATE_MEM0_API_KEY: 'synthetic',
      STARMATE_MEM0_MEMORY_ID: binding.collectionId };
    expect(agentkitMemoryFromEnv({})).toBeUndefined();
    expect(agentkitMemoryFromEnv(env)?.enabled('alpha')).toBe(true);
    expect(agentkitMemoryFromEnv(env)?.enabled('beta')).toBe(false);
    expect(() => agentkitMemoryFromEnv({ ...env, STARMATE_KSYUN_MEMORY_PROVIDER: 'auto' })).toThrow();
    expect(() => agentkitMemoryFromEnv({ ...env, STARMATE_MEM0_MEMORY_ID: 'other' })).toThrow();
    expect(() => agentkitMemoryFromEnv({ ...env, STARMATE_MEM0_API_KEY: '' })).toThrow();
    for (const field of ['sendTaskGoals', 'sendConfirmed']) {
      const raw = JSON.stringify({ alpha: { ...binding, [field]: false } });
      expect(() => agentkitMemoryFromEnv({ ...env, STARMATE_KSYUN_MEMORY_BINDINGS: raw })).toThrow();
    }
  });

  it('skips unbound scopes, unsafe text, overlong inputs and purging records', async () => {
    const call = vi.fn(async () => ({}));
    const index = new AgentkitMemory({ call }, bindings);
    await index.recall({ projectId: 'beta' }, '新任务');
    for (const text of ['https://example.test/?token=secret-test-value', 'https://example.test/?X-Amz-Signature=hidden', 'x'.repeat(5000)]) {
      await index.recall({ projectId: 'alpha' }, text);
      await index.synchronize('alpha', { ...item, state: 'proposed' }, { ...item, text }, allowed);
    }
    await index.synchronize('alpha', item, { ...changed, purgePending: true }, allowed);
    await index.synchronize('alpha', item, { ...changed, scopeRef: 'beta' }, allowed);
    expect(call).not.toHaveBeenCalled();
  });

  it('submits the revised text if listing is unsupported but does not attest to the removal', async () => {
    const call = vi.fn(async (action: string) => {
      if (action === 'ListMemories') throw new Error('unsupported');
      return { RequestId: 'submitted' };
    });
    const index = new AgentkitMemory({ call }, bindings);
    expect(await index.synchronize('alpha', item, changed, allowed)).toBe('unverified');
    expect(call.mock.calls.map(c => c[0])).toEqual(['ListMemories', 'CreateMemorySdk']);
    call.mockClear();
    expect(await index.synchronize('alpha', item, changed, () => false)).toBe('unverified');
    expect(call.mock.calls.map(c => c[0])).toEqual(['ListMemories']);
  });

  it('only deletes by exact revision marker with matching partition and current permission', async () => {
    let marker = '';
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      if (action === 'CreateMemorySdk') { marker = String(params.SessionId); return { RequestId: 'ack' }; }
      if (action === 'ListMemories') return { MemoryList: [
        { MemoryId: 'other', Memory: marker, AgentUserId: 'wrong-user' },
        { MemoryId: 'missing', Memory: marker },
        { MemoryId: 'similar', Memory: item.text, AgentUserId: params.AgentUserId },
        { MemoryId: 'mine', Memory: marker, AgentUserId: params.AgentUserId },
      ] };
      return {};
    });
    const index = new AgentkitMemory({ call }, bindings);
    await index.synchronize('alpha', { ...item, state: 'proposed' }, item, allowed);
    const forgotten = { ...item, state: 'forgotten' as const };
    expect(await index.synchronize('alpha', item, forgotten, () => false)).toBe('unverified');
    expect(await index.synchronize('alpha', item, forgotten, allowed)).toBe('removal_requested');
    expect(call.mock.calls.filter(c => c[0] === 'DeleteMemory').map(c => c[1].MemoryId)).toEqual(['mine']);
  });
});
