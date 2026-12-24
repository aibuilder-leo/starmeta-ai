import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo, Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRecord } from '@starmeta-ai/contracts/rd';
import { AgentEngineResourceBroker, agentEngineBrokerFromEnv } from '../src/knowledge/agentengine-broker';
import { agentkitMemoryFromEnv } from '../src/knowledge/agentkit-memory';
import { issuer, openPair } from './p1-pair';
import { removeTestDir } from './helpers';

async function brokerServer(handler: (request: IncomingMessage, response: ServerResponse, body: unknown) => void) {
  const sockets = new Set<Socket>();
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
    const text = Buffer.concat(chunks).toString('utf8');
    handler(request, response, text ? JSON.parse(text) as unknown : undefined);
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/agentengine/internal/v1/dsh`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function options(resourceUrl: string) {
  return {
    resourceUrl, agentId: 'agent-1', runtimeToken: 'runtime-secret', versionId: 'version-1',
    manifestSha256: 'a'.repeat(64), resourcePermit: 'drp1.permit.signature', memoryUserId: 'mp1-' + 'b'.repeat(32),
  } as const;
}

describe('AgentEngine Resource Broker adapter', () => {
  it('follows a projected permit replacement without changing the confirmed project partition or re-submitting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starmate-permit-'));
    const path = join(dir, 'permit');
    function replace(value: string) {
      writeFileSync(path + '.next', value + '\n', { mode: 0o600 });
      renameSync(path + '.next', path);
    }
    const collectionId = 'mem-155e8739-8e94-4db6-a20b-a4ad01d246e5';
    const opts = options('https://broker.example.test');
    const token = (changes: Record<string, unknown>) => 'drp1.' + Buffer.from(JSON.stringify({
      format: 'agentengine.dsh-memory-permit/v1', subject_digest: 'b'.repeat(64), account_id: 'tenant',
      agent_id: opts.agentId, memory_id: collectionId, version_id: opts.versionId, manifest_sha256: opts.manifestSha256,
      expires_at: Math.floor(Date.now() / 1000) + 3600, ...changes,
    })).toString('base64url') + '.' + 'c'.repeat(64);
    const first = token({ nonce: 'one' });
    const second = token({ nonce: 'two' });
    const env = {
      STARMATE_AGENTENGINE_RESOURCE_URL: opts.resourceUrl, STARMATE_AGENTENGINE_AGENT_ID: opts.agentId,
      STARMATE_AGENTENGINE_VERSION_ID: opts.versionId, STARMATE_AGENTENGINE_MANIFEST_SHA256: opts.manifestSha256,
      STARMATE_AGENTENGINE_RUNTIME_TOKEN: opts.runtimeToken, STARMATE_AGENTENGINE_MEMORY_PROJECT_ID: 'alpha',
      STARMATE_AGENTENGINE_MEMORY_COLLECTION_ID: collectionId, STARMATE_KSYUN_MEMORY_PROVIDER: 'ksmem',
      STARMATE_KSYUN_MEMORY_BINDINGS: JSON.stringify({ alpha: { collectionId, namespace: 'test', sendTaskGoals: true, sendConfirmed: true } }),
    };
    const legacy = { ...env, STARMATE_AGENTENGINE_RESOURCE_PERMIT: first };
    const mounted = { ...env, STARMATE_AGENTENGINE_RESOURCE_PERMIT_FILE: path,
      STARMATE_AGENTENGINE_MEMORY_BINDING_SHA256: agentEngineBrokerFromEnv(legacy)!.memoryBindingHash };
    const context = { collectionId, userId: 'local' };
    const entry = { id: 'note', revision: 1, text: '核对版本' };
    const calls: Array<{ permit: string | null; user: string; action: string }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const action = String(url).split('/').at(-1)!;
      const permit = new Headers(init?.headers).get('x-agentengine-resource-permit');
      calls.push({ permit, user: JSON.parse(String(init?.body)).AgentUserId, action });
      return Response.json({ Data: action === 'CreateMemorySdk' ? { TaskId: 'one' } : [] });
    };
    try {
      const client = agentEngineBrokerFromEnv(mounted, fetchImpl)!;
      const original = agentkitMemoryFromEnv(legacy)!.bindingHash('alpha');
      expect(agentkitMemoryFromEnv(mounted)!.bindingHash('alpha')).toBe(original);
      const query = () => client.recall({ ...context, query: '版本', topK: 1 });
      const denied = { ok: false, reason: 'unauthorized' };
      expect(await query()).toEqual(denied);
      replace(first);
      expect(await client.upsertMemory(entry, context)).toEqual({ ok: true, remoteId: 'task:one' });
      replace(second);
      expect(await query()).toEqual({ ok: true, items: [] });
      expect(calls.map(c => [c.action, c.permit])).toEqual([['CreateMemorySdk', first], ['QueryMemorySdk', second]]);
      expect(calls[0]!.user).toMatch(/^mp1-[a-f0-9]{32}$/);
      expect(calls[1]!.user).toBe(calls[0]!.user);
      expect(client.redact(second)).not.toContain(second);
      expect(await client.upsertMemory({ ...entry, text: first }, context)).toMatchObject({ ok: false });
      for (const invalid of ['partial', 'x'.repeat(4097), token({ expires_at: 1 }), token({ expires_at: null }),
        token({ account_id: 'other' }), token({ subject_digest: 'e'.repeat(64) }), token({ memory_id: 'other' }),
        token({ agent_id: 'other' }), token({ version_id: 'other' }), token({ manifest_sha256: 'f'.repeat(64) })]) {
        replace(invalid);
        expect(await query()).toEqual(denied);
        expect(await client.upsertMemory(entry, context)).toEqual(denied);
      }
      unlinkSync(path);
      expect(await query()).toEqual(denied);
      expect(calls).toHaveLength(2);
      expect(await client.search({ knowledgeBaseId: 'kb', query: '文档', topK: 1 })).toEqual({ ok: true, hits: [] });
      expect(calls[2]).toMatchObject({ action: 'RetrieveKnowledge', permit: null });
      replace(second);
      expect(await query()).toEqual({ ok: true, items: [] });
      expect(agentkitMemoryFromEnv(mounted)!.bindingHash('alpha')).toBe(original);
      expect(() => agentEngineBrokerFromEnv({ ...mounted, ...legacy })).toThrow();
      expect(() => agentEngineBrokerFromEnv({ ...mounted, STARMATE_AGENTENGINE_MEMORY_USER_ID: opts.memoryUserId })).toThrow();
      expect(() => agentEngineBrokerFromEnv({ ...mounted, STARMATE_AGENTENGINE_MEMORY_BINDING_SHA256: '' })).toThrow();
      expect(() => agentEngineBrokerFromEnv({ ...mounted, STARMATE_AGENTENGINE_RESOURCE_PERMIT_FILE: 'permit' })).toThrow();
    } finally { removeTestDir(dir); }
  });

  it('uses the signed-in decision route once, then verifies the same revision without returning remote text', async () => {
    let stored = '';
    let submittedText = '';
    let submits = 0;
    let reads = 0;
    const server = await brokerServer((request, response, body) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      if (request.url?.endsWith('/CreateMemorySdk')) {
        submits++;
        const message = (body as { Data: { Conversation: { MessageId: string; Content: { Text: string }[] }[] } }).Data.Conversation[0]!;
        stored = message.MessageId;
        submittedText = message.Content[0]!.Text;
        response.end(JSON.stringify({ Data: { TaskId: 'extract-1' } }));
      } else {
        const query = (body as { Query: string }).Query;
        // KSMEM echoes Query even when the extracted fact drops the parenthetical note.
        const fact = submittedText.replace(/（[^）]*）/gu, '');
        const memory = ++reads === 1 ? '当前用户要求变更后检查版本' : 'remote-only: ' + fact;
        const memories = query === stored ? [
          { MemoryId: 'other', Query: query, Memory: stored + 'a' },
          { MemoryId: 'index', Query: query, Memory: memory },
        ] : [];
        response.end(JSON.stringify({ Data: [{ Memories: memories }] }));
      }
    });
    const collectionId = 'mem-155e8739-8e94-4db6-a20b-a4ad01d246e5';
    let pair: ReturnType<typeof openPair> | undefined;
    try {
      const config = options(server.url);
      for (const [key, value] of Object.entries({
        RESOURCE_URL: server.url, AGENT_ID: config.agentId, RUNTIME_TOKEN: config.runtimeToken,
        VERSION_ID: config.versionId, MANIFEST_SHA256: config.manifestSha256, RESOURCE_PERMIT: config.resourcePermit,
        MEMORY_COLLECTION_ID: collectionId, MEMORY_USER_ID: config.memoryUserId,
      })) vi.stubEnv('STARMATE_AGENTENGINE_' + key, value);
      pair = openPair();
      const alice = await pair.signIn('alice');
      const outsider = await pair.signIn('mallory');
      const created = await alice.write('POST', '/projects', { requestId: 'broker-project', name: '记忆验收',
        repoPath: pair.server.cp.store.mustProject('prj_demo').repo_path, codeHostKind: 'fake',
        firstOwner: { issuer, sub: 'alice' } }, 'broker-project');
      const projectId = created.json().project.id as string;
      vi.stubEnv('STARMATE_AGENTENGINE_MEMORY_PROJECT_ID', projectId);
      const configured = await alice.write('PUT', '/settings/integrations', {
        knowledge: { bindings: {}, timeoutMs: 5000 },
        memory: { provider: 'ksmem', bindings: { [projectId]: { collectionId, namespace: 'ci', sendConfirmed: true, sendTaskGoals: true } } },
        sandbox: { namespace: 'starmeta-sandbox', image: 'registry.example/runner@sha256:' + 'a'.repeat(64),
          serviceAccount: 'rd-sandbox', nodeSelector: {}, projectLimit: 1 },
      }, 'configure');
      expect(configured.json().memory).toMatchObject({ configured: true, credentialsPresent: true });
      const hired = await alice.write('POST', '/employees', { requestId: 'dev', name: '研发员工', responsibility: '开发',
        skills: ['code'], templateId: 'fullstack-engineer', projectIds: [projectId] }, 'hire');
      expect(hired.statusCode, hired.body).toBe(201);
      const employeeId = hired.json().employee.id;
      const route = '/employees/' + employeeId + '/growth/suggestions';
      const body = { projectId, text: '变更后检查版本' };
      expect((await outsider.write('POST', route, body, 'suggest')).statusCode).toBe(404);
      expect((await alice.write('POST', route, { ...body, state: 'active' }, 'untrusted')).statusCode).toBe(400);
      const suggestion = await alice.write('POST', route, body, 'suggest');
      expect(suggestion.statusCode, suggestion.body).toBe(200);
      const proposed = suggestion.json();
      expect(proposed).toMatchObject({ state: 'proposed', version: 1 });
      expect((await alice.write('POST', route, body, 'suggest')).json()).toEqual(proposed);
      expect(submits).toBe(0);
      const path = '/memories/' + proposed.id + '/growth';
      const decision = { projectId, action: 'confirm', expectedVersion: 1 };
      const receipt = await alice.write('POST', path + '/decision', decision, 'confirm');
      expect(receipt.json()).toMatchObject({ state: 'active', agentkit: 'submitted', version: 2 });
      expect(stored).toMatch(/^SMR[0-9a-f]{32}$/);
      expect(submittedText).toContain(body.text);
      expect((await alice.write('POST', path + '/decision', decision, 'confirm')).json()).toEqual(receipt.json());
      const check = { projectId, expectedVersion: 2 };
      expect((await outsider.write('POST', path + '/verify', check, 'foreign')).statusCode).toBe(404);
      expect(reads).toBe(0);
      expect((await alice.write('POST', path + '/verify', check, 'first')).json().result).toBe('not_found');
      expect((await alice.read(path + '?projectId=' + projectId)).json().memory.cloudSync).toMatchObject({ status: 'submitted', canVerify: true });
      expect((await alice.write('POST', path + '/verify', check, 'second')).json().result).toBe('recalled');
      const detail = await alice.read(path + '?projectId=' + projectId);
      expect(detail.json().memory.cloudSync).toMatchObject({ status: 'recalled', canVerify: false });
      expect(detail.body).not.toContain('remote-only');
      expect(submits).toBe(1);
      const forgotten = await alice.write('POST', path + '/decision', { ...check, action: 'forget' }, 'forget');
      expect(forgotten.json()).toMatchObject({ state: 'forgotten', agentkit: 'unverified' });
      expect((await alice.write('POST', path + '/verify', check, 'stale')).statusCode).toBe(409);
    } finally {
      vi.unstubAllEnvs();
      if (pair) { await pair.server.release(); removeTestDir(pair.dir); }
      await server.close();
    }
  }, 20_000);

  it('selects the broker configuration and sends resource-bound knowledge requests', async () => {
    const seen: { path: string; headers: Record<string, string | string[] | undefined>; body: unknown }[] = [];
    const server = await brokerServer((request, response, body) => {
      seen.push({ path: request.url ?? '', headers: request.headers, body });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ Code: 0, Data: { Results: [{
        DocumentId: 'doc-1', ChunkId: 'chunk-1', Title: '发布规范', Content: '固定基线必须先核对。', Score: 0.91,
      }] }, RequestId: 'req-kb' }));
    });
    try {
      const env = {
        STARMATE_AGENTENGINE_RESOURCE_URL: server.url,
        STARMATE_AGENTENGINE_AGENT_ID: 'agent-1', STARMATE_AGENTENGINE_RUNTIME_TOKEN: 'runtime-secret',
        STARMATE_AGENTENGINE_VERSION_ID: 'version-1', STARMATE_AGENTENGINE_MANIFEST_SHA256: 'a'.repeat(64),
      };
      const selected = agentEngineBrokerFromEnv(env);
      expect(selected).toBeInstanceOf(AgentEngineResourceBroker);
      const result = await selected!.search({ knowledgeBaseId: 'kb-1', query: '发布前检查什么？', topK: 6 });
      expect(result).toMatchObject({ ok: true });
      expect(seen[0]).toMatchObject({ path: '/agentengine/internal/v1/dsh/agents/agent-1/resources/RetrieveKnowledge' });
      expect(seen[0]!.headers.authorization).toBe('Bearer runtime-secret');
      expect(seen[0]!.headers['x-agentengine-target-version-id']).toBe('version-1');
      expect(seen[0]!.headers['x-agentengine-manifest-sha256']).toBe('a'.repeat(64));
      expect(seen[0]!.body).toEqual({ DatasetId: 'kb-1', Query: '发布前检查什么？',
        RetrievalModel: { SearchMethod: 'semantic', TopK: 6, RerankingEnable: true } });
      if (result.ok) expect(result.hits[0]).toMatchObject({ documentId: 'doc-1', chunkId: 'chunk-1', text: '固定基线必须先核对。' });
    } finally { await server.close(); }
  });

  it('uses KSMEM QueryMemorySdk and CreateMemorySdk with the signed permit', async () => {
    const seen: { action: string; headers: Record<string, string | string[] | undefined>; body: unknown }[] = [];
    const server = await brokerServer((request, response, body) => {
      const action = request.url?.split('/').at(-1) ?? '';
      seen.push({ action, headers: request.headers, body });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(action === 'QueryMemorySdk'
        ? { Code: 0, Data: [{ MemoryId: 'remote-memory-1', Memory: '远端固定基线。', Score: 0.88 }] }
        : { Code: 0, Data: { TaskId: 'task-1' } }));
    });
    try {
      const client = new AgentEngineResourceBroker(options(server.url));
      const recalled = await client.recall({ collectionId: 'mem-1', userId: 'local-user', query: '固定基线', topK: 20 });
      expect(recalled).toEqual({ ok: true, items: [{ remoteId: 'remote-memory-1', text: '远端固定基线。', score: 0.88 }] });
      expect(seen[0]!.action).toBe('QueryMemorySdk');
      expect(seen[0]!.headers['x-agentengine-resource-permit']).toBe('drp1.permit.signature');
      expect(seen[0]!.body).toEqual({ MemoryCollectionId: 'mem-1', AgentUserId: 'mp1-' + 'b'.repeat(32), Query: '固定基线', Limit: 20, SceneId: '_sys_general' });

      const memory = MemoryRecord.parse({ id: 'mem-local-1', scope: 'project', scopeRef: 'prj-1', text: '本地固定基线。', state: 'active', revision: 1, version: 1,
        source: { kind: 'manual' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), useCount: 0, lastUsedAt: null });
      const written = await client.upsertMemory(memory, { collectionId: 'mem-1', userId: 'local-user' });
      expect(written).toEqual({ ok: true, remoteId: 'task:task-1' });
      expect(seen[1]!.action).toBe('CreateMemorySdk');
      expect(seen[1]!.body).toMatchObject({ MemoryCollectionId: 'mem-1', AgentUserId: 'mp1-' + 'b'.repeat(32), AgentId: 'agent-1', DataType: 'conversation', Flush: true });
      expect((seen[1]!.body as { Data: { Conversation: Array<{ Content: Array<{ Type: string; Text: string }> }> } }).Data.Conversation[0]!.Content[0]).toEqual({ Type: 'input_text', Text: '本地固定基线。' });
      await expect(client.upsertMemory(memory, { collectionId: 'mem-1', userId: 'local-user' }, 'task:task-1')).resolves.toEqual({ ok: false, reason: 'unsupported' });
      await expect(client.deleteMemory(memory.id, { collectionId: 'mem-1', userId: 'local-user' }, 'task:task-1')).resolves.toEqual({ ok: false, reason: 'unsupported' });
    } finally { await server.close(); }
  });

  it('normalizes the nested AICP Segment knowledge response', async () => {
    const server = await brokerServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ Code: 0, Data: { Records: [{ Score: 0.93, Segment: {
        DocumentId: 'doc-nested', Content: '真实知识片段。', IndexNodeId: 'chunk-nested',
        Document: { Id: 'doc-nested', Name: '预发资料' },
      } }] } }));
    });
    try {
      const client = new AgentEngineResourceBroker({ ...options(server.url), resourcePermit: undefined });
      await expect(client.search({ knowledgeBaseId: 'kb-1', query: '真实', topK: 3 })).resolves.toMatchObject({
        ok: true, hits: [{ documentId: 'doc-nested', chunkId: 'chunk-nested', title: '预发资料', text: '真实知识片段。' }],
      });
    } finally { await server.close(); }
  });

  it('unwraps the AICP memory envelope before parsing records', async () => {
    const server = await brokerServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ Code: 0, Data: [{ SearchPolicy: {}, Memories: [] },
        { AgentUserId: 'foreign', Memories: [{ MemoryId: 'other', Memory: 'other' }] },
        { SearchPolicy: {}, Memories: [{
        MemoryId: 'remote-memory-nested', Memory: '真实远端记忆。', Revision: 2, Score: 0.87,
      }] }] }));
    });
    try {
      const client = new AgentEngineResourceBroker(options(server.url));
      await expect(client.recall({ collectionId: 'mem-1', userId: 'local-user', query: '真实', topK: 5 })).resolves.toEqual({
        ok: true, items: [{ remoteId: 'remote-memory-nested', text: '真实远端记忆。', revision: 2, score: 0.87 }],
      });
    } finally { await server.close(); }
  });

  it('rejects a dataset mismatch and failed requests wrapped in HTTP 200', async () => {
    const client = new AgentEngineResourceBroker({
      ...options('https://broker.example.test'),
      fetchImpl: async url => Response.json(String(url).endsWith('/RetrieveKnowledge') ? {
        Code: 0, Data: { Records: [{ Segment: { DatasetId: 'other', DocumentId: 'doc', Content: 'private' } }] },
      } : { Code: 403, Data: [] }),
    });
    expect(await client.search({ knowledgeBaseId: 'allowed', query: 'test', topK: 5 })).toEqual({ ok: false, reason: 'invalid_response' });
    expect(await client.recall({ collectionId: 'mem-1', userId: 'local', query: 'test', topK: 5 }))
      .toEqual({ ok: false, reason: 'invalid_response' });
  });

  it('fails closed when KSMEM credentials lack the permit or memory partition', async () => {
    const server = await brokerServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ Code: 0, Data: { Memories: [] } }));
    });
    try {
      const client = new AgentEngineResourceBroker({ ...options(server.url), resourcePermit: undefined, memoryUserId: undefined });
      await expect(client.recall({ collectionId: 'mem-1', userId: 'local-user', query: 'q', topK: 1 })).resolves.toEqual({ ok: false, reason: 'unauthorized' });
    } finally { await server.close(); }
  });

  it('does not submit to a stale permit or leak credentials into a knowledge query', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const opts = options('https://broker.example.test');
    const claims = { agent_id: opts.agentId, memory_id: 'mem-1', version_id: opts.versionId, expires_at: 1 };
    const client = new AgentEngineResourceBroker({ ...opts, fetchImpl,
      resourcePermit: 'drp1.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.test' });
    const context = { collectionId: 'mem-1', userId: 'local' };
    expect(await client.upsertMemory({ id: 'a', revision: 1, text: 'text' }, context)).toEqual({ ok: false, reason: 'unauthorized' });
    expect(await client.search({ knowledgeBaseId: 'kb', query: opts.runtimeToken, topK: 1 })).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
