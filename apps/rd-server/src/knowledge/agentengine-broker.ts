import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  KNOWLEDGE_MAX_HITS, KNOWLEDGE_MAX_HIT_CHARS, KNOWLEDGE_MAX_TOTAL_CHARS, makeKnowledgeHit,
  type KnowledgeHit,
} from '@starmeta-ai/contracts/rd';
import type { MemoryRecord } from '@starmeta-ai/contracts/rd';
import { sanitizeEvidenceText } from '../evidence-text';
import { knowledgeRedactor } from './redaction';
import type {
  KnowledgeSearchClient, KnowledgeSearchReason, KnowledgeSearchRequest, KnowledgeSearchResult,
} from './agentkit';
import type { RemoteMemorySyncClient, RemoteMemorySyncResult } from './memory-provider';

type MemorySyncReason = 'unauthorized' | 'not_found' | 'timeout' | 'invalid_response' | 'upstream_error' | 'unsupported';
interface MemorySyncContext { collectionId: string; userId: string }
interface RemoteMemoryRecord { remoteId: string; text: string; revision?: number; score?: number }
type RemoteMemoryRecallResult =
  | { ok: true; items: RemoteMemoryRecord[] }
  | { ok: false; reason: MemorySyncReason };
type RemoteMemoryMutationResult =
  | { ok: true; remoteId: string | null }
  | { ok: false; reason: MemorySyncReason };

const MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SCENE_ID = '_sys_general';
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const MP1_PATTERN = /^mp1-[a-f0-9]{32}(?:[a-f0-9]{28})?$/;

const responseObject = z.record(z.string(), z.unknown());

export interface AgentEngineResourceBrokerOptions {
  resourceUrl: string;
  agentId: string;
  runtimeToken: string;
  versionId: string;
  manifestSha256: string;
  resourcePermit?: string;
  resourcePermitFile?: string;
  memoryBindingSha256?: string;
  memoryCollectionId?: string;
  memoryUserId?: string;
  memorySceneId?: string;
  retrievalModel?: Record<string, unknown>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function cleanString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const sanitized = sanitizeEvidenceText(value, { maxBytes: max * 4, redactLocalPaths: false }).text
    // eslint-disable-next-line no-control-regex -- Retrieved provider text must not carry terminal controls.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ').trim();
  return sanitized ? Array.from(sanitized).slice(0, max).join('') : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function firstValue(value: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) if (value[key] !== undefined && value[key] !== null) return value[key];
  return undefined;
}

function nestedItems(value: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const object = item as Record<string, unknown>;
      for (const key of keys) {
        const candidate = object[key];
        if (Array.isArray(candidate)) return candidate;
        const nested = nestedItems(candidate, keys);
        if (nested.length) return nested;
      }
    }
    return value;
  }
  if (!value || typeof value !== 'object') return [];
  const object = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = object[key];
    if (Array.isArray(candidate)) return candidate;
    const nested = nestedItems(candidate, keys);
    if (nested.length) return nested;
  }
  return [];
}

function brokerData(body: unknown): unknown {
  if (!body || typeof body !== 'object') return undefined;
  const object = body as Record<string, unknown>;
  if (object.Code !== undefined && !['0', '200', 0, 200].includes(object.Code as string | number)) return undefined;
  return object.Data ?? object.data ?? body;
}

function resourceItems(value: unknown): unknown[] {
  return nestedItems(value, ['RetrieveKnowledge', 'QueryMemorySdk', 'Results', 'results', 'Hits', 'hits',
    'Records', 'records', 'Documents', 'documents', 'Items', 'items', 'Memories', 'memories', 'Data', 'data']);
}

function decodePermitClaims(permit: string | undefined): Record<string, unknown> | undefined {
  if (!permit) return undefined;
  const parts = permit.split('.');
  if (parts.length !== 3 || parts[0] !== 'drp1') return undefined;
  try {
    const raw = Buffer.from(parts[1]!, 'base64url').toString('utf8');
    const claims = JSON.parse(raw) as unknown;
    return responseObject.safeParse(claims).success ? claims as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

// Open the projected Secret for each operation. Never cache or retry with the last good permit.
async function readPermit(path: string): Promise<string | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !stat.size || stat.size > 4096) return;
      const token = (await file.readFile('utf8')).trim();
      if (/^drp1\.[\w-]+\.[a-f0-9]{64}$/.test(token)) return token;
    } finally { await file.close(); }
  } catch { return; }
}

function bindingHash(baseUrl: string, options: AgentEngineResourceBrokerOptions, claims: Record<string, unknown> | undefined) {
  // Keep receipts stable on renewal, but never carry them over to a new principal.
  return createHash('sha256').update(JSON.stringify([baseUrl, options.agentId,
    options.memoryCollectionId, options.memorySceneId ?? DEFAULT_SCENE_ID, options.memoryUserId,
    claims?.account_id, claims?.subject_ref ?? claims?.subject_digest])).digest('hex');
}

function derivedMemoryUserId(options: AgentEngineResourceBrokerOptions, collectionId: string,
  claims: Record<string, unknown> | undefined): string | undefined {
  // A local preflight may only reject a request. The server remains the authority for the signature and scope.
  if (claims && (claims.agent_id !== options.agentId || claims.memory_id !== collectionId ||
      (claims.version_id !== undefined && claims.version_id !== options.versionId) ||
      (claims.manifest_sha256 !== undefined && claims.manifest_sha256 !== options.manifestSha256) ||
      (typeof claims.expires_at === 'number' && claims.expires_at <= Date.now() / 1000))) return;
  const configured = options.memoryUserId?.trim();
  if (configured) return MP1_PATTERN.test(configured) ? configured : undefined;
  if (!claims || claims.memory_id !== collectionId || typeof claims.agent_id !== 'string') return undefined;
  const subjectDigest = typeof claims.subject_digest === 'string' ? claims.subject_digest : '';
  if (claims.format === 'agentengine.dsh-memory-permit/v1' && /^[a-f0-9]{64}$/.test(subjectDigest)) {
    const encoded = JSON.stringify(['memory-partition/v1', collectionId, claims.agent_id, `aeu_${subjectDigest}`]);
    return `mp1-${createHash('sha256').update(encoded).digest('hex').slice(0, 32)}`;
  }
  if (claims.format === 'agentengine.dsh-memory-permit/v2' && typeof claims.subject_ref === 'string' &&
      /^aeu_[a-f0-9]{64}$/.test(claims.subject_ref) && typeof claims.account_id === 'string') {
    const encoded = JSON.stringify(['memory-partition/v2', claims.account_id, collectionId, claims.agent_id, claims.subject_ref]);
    return `mp1-${createHash('sha256').update(encoded).digest('hex').slice(0, 32)}`;
  }
  return undefined;
}

function knowledgeStatusReason(status: number): KnowledgeSearchReason {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 408 || status === 504) return 'timeout';
  return 'upstream';
}

function memoryStatusReason(status: number): MemorySyncReason {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 408 || status === 504) return 'timeout';
  return 'upstream_error';
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) throw new Error('invalid_response');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('invalid_response');
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('invalid_response');
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function parseKnowledgeHits(body: unknown, knowledgeBaseId: string): KnowledgeHit[] | undefined {
  const data = brokerData(body);
  if (!data || typeof data !== 'object') return;
  if ('DatasetId' in data && data.DatasetId !== knowledgeBaseId) return;
  const items = resourceItems(data);
  if (!items.length) return [];
  const hits: KnowledgeHit[] = [];
  const unique = new Set<string>();
  let totalChars = 0;
  for (let index = 0; index < Math.min(items.length, 20); index += 1) {
    const raw = items[index];
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const segment = item.Segment && typeof item.Segment === 'object'
      ? item.Segment as Record<string, unknown> : item;
    if (segment.DatasetId !== undefined && segment.DatasetId !== knowledgeBaseId) return;
    const document = segment.Document && typeof segment.Document === 'object'
      ? segment.Document as Record<string, unknown> : undefined;
    const documentId = cleanString(firstValue(segment, ['DocumentId', 'documentId', 'DocId', 'doc_id', 'Id', 'id'])
      ?? firstValue(document ?? {}, ['Id', 'id']), 300);
    const text = cleanString(firstValue(segment, ['Content', 'content', 'Text', 'text', 'Snippet', 'snippet', 'Answer', 'answer'])
      ?? firstValue(item, ['Content', 'content', 'Text', 'text', 'Snippet', 'snippet', 'Answer', 'answer']), KNOWLEDGE_MAX_HIT_CHARS);
    if (!documentId || !text) continue;
    const chunkId = cleanString(firstValue(segment, ['ChunkId', 'chunkId', 'ChunkID', 'chunk_id', 'IndexNodeId', 'indexNodeId', 'Id', 'id'])
      ?? firstValue(item, ['ChunkId', 'chunkId', 'ChunkID', 'chunk_id', 'Id', 'id']), 300) ?? `${documentId}:${index}`;
    const key = `${documentId}\u0000${chunkId}`;
    if (unique.has(key) || totalChars + Array.from(text).length > KNOWLEDGE_MAX_TOTAL_CHARS) continue;
    unique.add(key);
    totalChars += Array.from(text).length;
    const title = cleanString(firstValue(segment, ['Title', 'title', 'DocumentTitle', 'documentTitle'])
      ?? firstValue(document ?? {}, ['Name', 'name', 'Title', 'title']), 300) ?? documentId;
    const sourceUri = cleanString(firstValue(segment, ['SourceUri', 'sourceUri', 'SourceURL', 'source_url', 'Url', 'url'])
      ?? firstValue(document ?? {}, ['SourceUri', 'sourceUri', 'Url', 'url']), 2_000);
    const locator = cleanString(firstValue(segment, ['Locator', 'locator', 'Page', 'page', 'Position', 'position']), 300);
    const score = numberValue(firstValue(item, ['Score', 'score', 'Relevance', 'relevance']));
    hits.push(makeKnowledgeHit({ knowledgeBaseId, documentId, chunkId, title,
      ...(sourceUri ? { sourceUri } : {}), ...(locator ? { locator } : {}), text, ...(score !== undefined ? { score } : {}) }));
    if (hits.length >= KNOWLEDGE_MAX_HITS) break;
  }
  return hits;
}

function parseMemoryItems(body: unknown, userId: string): RemoteMemoryRecord[] | undefined {
  const data = brokerData(body);
  if (!data || typeof data !== 'object') return;
  // QueryMemorySdk returns one group per search policy. The first may be empty.
  const items = Array.isArray(data) && data.some(group => Array.isArray(group?.Memories))
    ? data.flatMap(group => Array.isArray(group?.Memories) &&
      (group.AgentUserId === undefined || group.AgentUserId === userId) ? group.Memories as unknown[] : [])
    : resourceItems(data);
  if (!items.length) return [];
  const records: RemoteMemoryRecord[] = [];
  for (const raw of items.slice(0, 20)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (item.AgentUserId !== undefined && item.AgentUserId !== userId) continue;
    const remoteId = cleanString(firstValue(item, ['MemoryId', 'memoryId', 'memory_id', 'Id', 'id']), 500);
    const text = cleanString(firstValue(item, ['Memory', 'memory', 'Text', 'text', 'Content', 'content']), 500);
    if (!remoteId || !text) continue;
    const revision = firstValue(item, ['Revision', 'revision', 'Version', 'version']);
    const score = numberValue(firstValue(item, ['Score', 'score']));
    records.push({ remoteId, text, ...(typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? { revision } : {}),
      ...(score !== undefined ? { score } : {}) });
  }
  return records;
}

export class AgentEngineResourceBroker implements KnowledgeSearchClient, RemoteMemorySyncClient {
  readonly id = 'agentengine-broker' as const;
  readonly configured = true;
  readonly provider = 'agentengine-ksmem' as const;
  readonly memoryConfigured: boolean;
  readonly memoryBindingHash: string;
  readonly redact: (text: string) => string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;

  constructor(private readonly options: AgentEngineResourceBrokerOptions) {
    let url: URL;
    try { url = new URL(options.resourceUrl); } catch { throw new Error('AgentEngine Resource Broker 地址无效'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('AgentEngine Resource Broker 地址配置无效');
    }
    if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Error('AgentEngine Resource Broker 必须使用 HTTPS');
    }
    if (!ID_PATTERN.test(options.agentId) || !ID_PATTERN.test(options.versionId) || !/^[a-f0-9]{64}$/.test(options.manifestSha256)) {
      throw new Error('AgentEngine Resource Broker 资源身份配置无效');
    }
    if (!options.runtimeToken.trim() || /[\r\n]/.test(options.runtimeToken)) throw new Error('AgentEngine Resource Broker runtime token 无效');
    if (options.resourcePermit && /[\r\n]/.test(options.resourcePermit)) throw new Error('AgentEngine Resource Broker resource permit 无效');
    if (options.resourcePermitFile || options.memoryBindingSha256) {
      if (!options.resourcePermitFile || !isAbsolute(options.resourcePermitFile) || !options.memoryCollectionId ||
          !/^[a-f0-9]{64}$/.test(options.memoryBindingSha256 ?? '') || options.resourcePermit || options.memoryUserId) {
        throw new Error('AgentEngine 文件许可需要绝对路径、记忆集合和固定的绑定摘要，不能同时指定静态许可或用户分区');
      }
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error('AgentEngine Resource Broker 超时配置无效');
    this.baseUrl = url.toString().replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = timeoutMs;
    this.memoryConfigured = Boolean(options.resourcePermit || options.resourcePermitFile);
    this.memoryBindingHash = options.memoryBindingSha256 || bindingHash(this.baseUrl, options, decodePermitClaims(options.resourcePermit));
    this.redact = knowledgeRedactor(options.runtimeToken, options.resourcePermit);
  }

  private async credentials(collectionId = this.options.memoryCollectionId) {
    const { resourcePermitFile, resourcePermit, versionId, manifestSha256 } = this.options;
    const permit = resourcePermitFile ? await readPermit(resourcePermitFile) : resourcePermit;
    if (!permit) return;
    const claims = decodePermitClaims(permit);
    const agentUserId = collectionId && derivedMemoryUserId(this.options, collectionId, claims);
    if (resourcePermitFile && (!claims || !agentUserId || collectionId !== this.options.memoryCollectionId ||
        typeof claims.account_id !== 'string' || !claims.account_id || !Number.isSafeInteger(claims.expires_at) ||
        claims.version_id !== versionId || claims.manifest_sha256 !== manifestSha256 ||
        bindingHash(this.baseUrl, this.options, claims) !== this.memoryBindingHash)) return;
    return { permit, agentUserId };
  }

  private async request(action: 'RetrieveKnowledge' | 'QueryMemorySdk' | 'CreateMemorySdk', payload: unknown,
    permit: string | undefined): Promise<{ status: number; body?: unknown }> {
    if (action !== 'RetrieveKnowledge' && !permit) return { status: 403 };
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/agents/${encodeURIComponent(this.options.agentId)}/resources/${action}`, {
        method: 'POST', redirect: 'error',
        headers: {
          authorization: `Bearer ${this.options.runtimeToken}`,
          'x-agentengine-target-version-id': this.options.versionId,
          'x-agentengine-manifest-sha256': this.options.manifestSha256,
          ...(permit ? { 'x-agentengine-resource-permit': permit } : {}),
          'content-type': 'application/json', accept: 'application/json',
        },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) return { status: response.status };
      const body = await readBoundedJson(response);
      if (permit && JSON.stringify(body)?.includes(permit)) return { status: response.status };
      return { status: response.status, body };
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      return { status: name === 'TimeoutError' || name === 'AbortError' ? 408 : 599 };
    }
  }

  async search(request: KnowledgeSearchRequest): Promise<KnowledgeSearchResult> {
    if (this.redact(request.query) !== request.query) return { ok: false, reason: 'invalid_response' };
    const retrievalModel = this.options.retrievalModel
      ? { ...this.options.retrievalModel }
      : {
        SearchMethod: 'semantic',
        TopK: Math.max(1, Math.min(20, request.topK)),
        RerankingEnable: true,
      };
    const response = await this.request('RetrieveKnowledge', {
      DatasetId: request.knowledgeBaseId, Query: request.query,
      RetrievalModel: retrievalModel,
    }, (await this.credentials())?.permit);
    if (response.status !== 200) return { ok: false, reason: knowledgeStatusReason(response.status) };
    const hits = parseKnowledgeHits(response.body, request.knowledgeBaseId);
    if (hits?.some(hit => this.redact(JSON.stringify(hit)) !== JSON.stringify(hit))) return { ok: false, reason: 'invalid_response' };
    return hits ? { ok: true, hits } : { ok: false, reason: 'invalid_response' };
  }

  async recall(input: MemorySyncContext & { query: string; topK: number }): Promise<RemoteMemoryRecallResult> {
    const auth = await this.credentials(input.collectionId);
    if (!auth?.agentUserId) return { ok: false, reason: 'unauthorized' };
    if (this.redact(input.query) !== input.query) return { ok: false, reason: 'invalid_response' };
    const response = await this.request('QueryMemorySdk', {
      MemoryCollectionId: input.collectionId, AgentUserId: auth.agentUserId, Query: input.query,
      Limit: Math.max(1, Math.min(20, input.topK)), SceneId: this.options.memorySceneId ?? DEFAULT_SCENE_ID,
    }, auth.permit);
    if (response.status !== 200) return { ok: false, reason: memoryStatusReason(response.status) };
    const items = parseMemoryItems(response.body, auth.agentUserId);
    return items ? { ok: true, items } : { ok: false, reason: 'invalid_response' };
  }

  async upsertMemory(memory: Pick<MemoryRecord, 'id' | 'text' | 'revision'>, context: MemorySyncContext, remoteId?: string | null): Promise<RemoteMemoryMutationResult> {
    if (remoteId) return { ok: false, reason: 'unsupported' };
    const auth = await this.credentials(context.collectionId);
    if (!auth?.agentUserId) return { ok: false, reason: 'unauthorized' };
    if (this.redact(memory.text) !== memory.text) return { ok: false, reason: 'invalid_response' };
    const response = await this.request('CreateMemorySdk', {
      MemoryCollectionId: context.collectionId, AgentUserId: auth.agentUserId,
      AgentId: this.options.agentId, SessionId: `starmate-${memory.id}-${memory.revision}`,
      SceneId: this.options.memorySceneId ?? DEFAULT_SCENE_ID, DataType: 'conversation', Flush: true,
      Data: { Conversation: [{ Role: 'user', CreatedAt: Date.now(), MessageId: memory.id,
        Content: [{ Type: 'input_text', Text: memory.text }] }] },
    }, auth.permit);
    if (response.status !== 200) return { ok: false, reason: memoryStatusReason(response.status) };
    const data = brokerData(response.body);
    if (!data || typeof data !== 'object') return { ok: false, reason: 'invalid_response' };
    const object = data as Record<string, unknown>;
    const taskId = firstValue(object, ['TaskId', 'taskId', 'RequestId', 'requestId']);
    if (typeof taskId !== 'string' || !ID_PATTERN.test(taskId)) return { ok: false, reason: 'invalid_response' };
    return { ok: true, remoteId: `task:${taskId}` };
  }

  async deleteMemoryRemote(_memoryId: string, _context: MemorySyncContext, remoteId?: string | null): Promise<RemoteMemoryMutationResult> {
    if (!remoteId) return { ok: true, remoteId: null };
    return { ok: false, reason: 'unsupported' };
  }

  async saveConfirmed(memory: MemoryRecord): Promise<RemoteMemorySyncResult> {
    const collectionId = this.options.memoryCollectionId?.trim();
    if (!collectionId) return { synced: false, provider: 'agentengine-ksmem', reason: 'not_configured' };
    const result = await this.upsertMemory(memory, { collectionId, userId: memory.scopeRef ?? 'global' });
    return result.ok
      ? { synced: true, provider: 'agentengine-ksmem' }
      : { synced: false, provider: 'agentengine-ksmem', reason: 'upstream_error' };
  }

  async deleteMemory(_memoryId: string, context: MemorySyncContext, remoteId?: string | null): Promise<RemoteMemoryMutationResult>;
  async deleteMemory(_memoryId: string, scope: string, scopeRef: string | null): Promise<RemoteMemorySyncResult>;
  async deleteMemory(_memoryId: string, contextOrScope: MemorySyncContext | string, remoteIdOrScopeRef?: string | null): Promise<RemoteMemoryMutationResult | RemoteMemorySyncResult> {
    if (typeof contextOrScope === 'object') {
      if (!remoteIdOrScopeRef) return { ok: true, remoteId: null };
      return { ok: false, reason: 'unsupported' };
    }
    return { synced: false, provider: 'agentengine-ksmem', reason: 'not_guaranteed_delete' };
  }
}

function parseTimeout(raw: string | undefined): number {
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 100 || value > 30_000) throw new Error('STARMATE_AGENTENGINE_TIMEOUT_MS 配置无效');
  return value;
}

function parseRetrievalModel(raw: string | undefined): Record<string, unknown> | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (value === 'semantic' || value === 'default') {
    return { SearchMethod: 'semantic', RerankingEnable: true };
  }
  if (value === 'intelligence_search') {
    return { SearchMethod: 'intelligence_search', RerankingEnable: false };
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not_object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error('STARMATE_AGENTENGINE_RETRIEVAL_MODEL 配置无效，应为 semantic、intelligence_search 或 JSON 对象');
  }
}

export function agentEngineBrokerFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): AgentEngineResourceBroker | null {
  const resourceUrl = env.STARMATE_AGENTENGINE_RESOURCE_URL?.trim() ?? '';
  const fields = {
    agentId: env.STARMATE_AGENTENGINE_AGENT_ID?.trim() ?? '',
    runtimeToken: env.STARMATE_AGENTENGINE_RUNTIME_TOKEN?.trim() ?? '',
    versionId: env.STARMATE_AGENTENGINE_VERSION_ID?.trim() ?? '',
    manifestSha256: env.STARMATE_AGENTENGINE_MANIFEST_SHA256?.trim() ?? '',
  };
  if (!resourceUrl && Object.values(fields).every((value) => !value)) return null;
  if (!resourceUrl || Object.values(fields).some((value) => !value)) {
    throw new Error('AgentEngine Resource Broker 需要同时配置 URL、AgentId、runtime token、VersionId 和 manifest hash');
  }
  const retrievalModel = parseRetrievalModel(env.STARMATE_AGENTENGINE_RETRIEVAL_MODEL);
  return new AgentEngineResourceBroker({ resourceUrl, ...fields,
    ...(env.STARMATE_AGENTENGINE_RESOURCE_PERMIT ? { resourcePermit: env.STARMATE_AGENTENGINE_RESOURCE_PERMIT.trim() } : {}),
    ...(env.STARMATE_AGENTENGINE_RESOURCE_PERMIT_FILE ? { resourcePermitFile: env.STARMATE_AGENTENGINE_RESOURCE_PERMIT_FILE.trim() } : {}),
    ...(env.STARMATE_AGENTENGINE_MEMORY_BINDING_SHA256 ? { memoryBindingSha256: env.STARMATE_AGENTENGINE_MEMORY_BINDING_SHA256.trim() } : {}),
    ...(env.STARMATE_AGENTENGINE_MEMORY_COLLECTION_ID ? { memoryCollectionId: env.STARMATE_AGENTENGINE_MEMORY_COLLECTION_ID.trim() } : {}),
    ...(env.STARMATE_AGENTENGINE_MEMORY_USER_ID ? { memoryUserId: env.STARMATE_AGENTENGINE_MEMORY_USER_ID.trim() } : {}),
    ...(env.STARMATE_AGENTENGINE_MEMORY_SCENE_ID ? { memorySceneId: env.STARMATE_AGENTENGINE_MEMORY_SCENE_ID.trim() } : {}),
    ...(retrievalModel ? { retrievalModel } : {}),
    timeoutMs: parseTimeout(env.STARMATE_AGENTENGINE_TIMEOUT_MS), ...(fetchImpl ? { fetchImpl } : {}) });
}
