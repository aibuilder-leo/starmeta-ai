import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo, Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { MemoryRecord } from '@starmeta-ai/contracts/rd';
import { AgentEngineResourceBroker, agentEngineBrokerFromEnv } from '../src/knowledge/agentengine-broker';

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
      response.end(JSON.stringify({ Code: 0, Data: [{ SearchPolicy: {}, Memories: [{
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

  it('fails closed when KSMEM credentials lack the permit or memory partition', async () => {
    const server = await brokerServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ Code: 0, Data: { Memories: [] } }));
    });
    try {
      const client = new AgentEngineResourceBroker({ ...options(server.url), resourcePermit: undefined, memoryUserId: undefined });
      await expect(client.recall({ collectionId: 'mem-1', userId: 'local-user', query: 'q', topK: 1 })).resolves.toEqual({ ok: false, reason: 'unauthorized' });
    } finally { await server.close(); }
  });
});
