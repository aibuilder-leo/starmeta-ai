import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo, Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { KNOWLEDGE_MAX_HITS, KNOWLEDGE_MAX_HIT_CHARS } from '@starmeta-ai/contracts/rd';
import { AgentkitKnowledgeClient, NullKnowledgeClient, knowledgeClientFromEnv } from '../src/knowledge/agentkit';
import { removeTestDir, tempServer } from './helpers';

async function localServer(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const sockets = new Set<Socket>();
  const server = createServer(handler);
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function client(baseUrl: string, path = '/search', timeoutMs = 1_000) {
  return new AgentkitKnowledgeClient({ searchUrl: `${baseUrl}${path}`, token: 'test-token', timeoutMs });
}

describe('AgentKit knowledge adapter configuration', () => {
  it('stays disabled without configuration and fails closed on partial or unsafe configuration', () => {
    expect(knowledgeClientFromEnv({})).toBeInstanceOf(NullKnowledgeClient);
    expect(knowledgeClientFromEnv({}).configured).toBe(false);
    expect(() => knowledgeClientFromEnv({ STARMATE_KNOWLEDGE_SEARCH_URL: 'https://agentkit.example/search' })).toThrow();
    expect(() => knowledgeClientFromEnv({ STARMATE_KNOWLEDGE_TOKEN: 'token' })).toThrow();
    expect(() => new AgentkitKnowledgeClient({ searchUrl: 'http://agentkit.example/search', token: 't' })).toThrow(/HTTPS/);
    expect(() => new AgentkitKnowledgeClient({ searchUrl: 'https://user:token@agentkit.example/search', token: 't' })).toThrow();
    expect(() => knowledgeClientFromEnv({ STARMATE_KNOWLEDGE_SEARCH_URL: 'https://agentkit.example/search',
      STARMATE_KNOWLEDGE_TOKEN: 'token', STARMATE_KNOWLEDGE_TIMEOUT_MS: '0' })).toThrow(/TIMEOUT/);
  });

  it('reports configured transport status without exposing the credential', async () => {
    const token = 'server-only-secret-value';
    const opened = tempServer({ knowledgeClient: new AgentkitKnowledgeClient({
      searchUrl: 'https://agentkit.example/search', token,
    }) });
    try {
      expect(opened.cp.connections().knowledge).toEqual({ provider: 'agentkit', configured: true });
      expect(JSON.stringify(opened.cp.connections())).not.toContain(token);
    } finally {
      await opened.release(); removeTestDir(opened.dir);
    }
  });
});

describe('AgentKit knowledge adapter transport', () => {
  it('sends a bounded server-side query and normalizes hits without leaking local paths', async () => {
    let requestBody: Record<string, unknown> | undefined;
    let authorization = '';
    const longText = `长文档 ${'x'.repeat(2_500)}`;
    const hits = Array.from({ length: 8 }, (_, index) => ({
      documentId: `doc-${index}`, chunkId: `chunk-${index}`, title: index === 0 ? '\u001b[31m发布规范\u001b[0m' : `文档 ${index}`,
      sourceUri: index === 0 ? 'https://docs.example.invalid/release?token=supersecret' : `https://docs.example.invalid/doc-${index}`,
      locator: `§${index}`,
      text: index === 0
        ? `调用 GET /api/users 并设置 token=supersecret；\u001b[31m固定基线\u001b[0m。`
        : index === 1 ? longText : `命中内容 ${index}`,
      score: 0.9 - index / 100,
    }));
    hits.splice(2, 0, { ...hits[0]!, title: '重复片段' });
    const server = await localServer((request, response) => {
      authorization = String(request.headers.authorization ?? '');
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ hits, extra: 'ignored' }));
      });
    });
    try {
      const result = await client(server.url).search({ knowledgeBaseId: 'kb_release', query: '发布说明需要什么？', topK: 99 });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(authorization).toBe('Bearer test-token');
      expect(requestBody).toEqual({ knowledgeBaseId: 'kb_release', query: '发布说明需要什么？', topK: KNOWLEDGE_MAX_HITS });
      expect(result.hits).toHaveLength(KNOWLEDGE_MAX_HITS);
      expect(result.hits[0]).toMatchObject({ documentId: 'doc-0', chunkId: 'chunk-0', title: '发布规范' });
      expect(result.hits[0]!.text).toContain('GET /api/users');
      expect(result.hits[0]!.text).toContain('token=[REDACTED]');
      expect(result.hits[0]!.text).not.toContain('supersecret');
      expect(result.hits[0]!.text).not.toContain('\u001b');
      expect(result.hits[0]!.sourceUri).toContain('token=[REDACTED]');
      expect(result.hits[0]!.sourceUri).not.toContain('supersecret');
      expect(result.hits[1]!.text).toContain('[来源片段已截断]');
      expect(Array.from(result.hits[1]!.text).length).toBeLessThanOrEqual(KNOWLEDGE_MAX_HIT_CHARS);
      expect(new Set(result.hits.map((hit) => `${hit.documentId}/${hit.chunkId}`)).size).toBe(result.hits.length);
      expect(result.hits.every((hit) => hit.text.length > 0 && hit.contentHash.startsWith('sha256:'))).toBe(true);
    } finally { await server.close(); }
  });

  it('maps HTTP, payload and timeout failures to fixed reasons without provider text', async () => {
    const server = await localServer((request, response) => {
      if (request.url === '/timeout') return;
      if (request.url === '/html') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<html>secret</html>'); return; }
      if (request.url === '/oversize') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(`{"hits":[],"padding":"${'x'.repeat(600_000)}"}`); return;
      }
      if (request.url === '/invalid') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}'); return; }
      const status = request.url === '/unauthorized' ? 401 : request.url === '/notfound' ? 404 : request.url === '/timeout-status' ? 408 : 500;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end('{"providerMessage":"must-not-escape"}');
    });
    try {
      const cases = [
        ['/unauthorized', 'unauthorized'], ['/notfound', 'not_found'], ['/timeout-status', 'timeout'],
        ['/upstream', 'upstream'], ['/html', 'invalid_response'], ['/oversize', 'invalid_response'],
        ['/invalid', 'invalid_response'], ['/timeout', 'timeout'],
      ] as const;
      for (const [path, reason] of cases) {
        const timeoutMs = path === '/timeout' ? 100 : undefined;
        const result = await client(server.url, path, timeoutMs).search({ knowledgeBaseId: 'kb', query: 'q', topK: 6 });
        expect(result).toEqual({ ok: false, reason });
        expect(JSON.stringify(result)).not.toContain('providerMessage');
      }
    } finally { await server.close(); }
  });

  it('rejects responses with more than the bounded raw hit count', async () => {
    const server = await localServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ hits: Array.from({ length: 21 }, (_, index) => ({
        documentId: `doc-${index}`, chunkId: `chunk-${index}`, text: '内容',
      })) }));
    });
    try {
      await expect(client(server.url).search({ knowledgeBaseId: 'kb', query: 'q', topK: 6 }))
        .resolves.toEqual({ ok: false, reason: 'invalid_response' });
    } finally { await server.close(); }
  });
});
