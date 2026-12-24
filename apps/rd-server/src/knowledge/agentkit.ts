import { z } from 'zod';
import {
  KNOWLEDGE_MAX_HITS, KNOWLEDGE_MAX_HIT_CHARS, KNOWLEDGE_MAX_TOTAL_CHARS, makeKnowledgeHit,
  type KnowledgeHit, type KnowledgeUnavailableReason,
} from '@starmeta-ai/contracts/rd';
import { readBoundedJson } from '../bounded-json';
import { KsyunError, ksyunClientFromEnv, type KsyunClient } from './ksyun';
import { knowledgeRedactor } from './redaction';
import { agentEngineBrokerFromEnv } from './agentengine-broker';

const MAX_RAW_HITS = 20;
const DEFAULT_TIMEOUT_MS = 3_000;
const TRUNCATED_MARKER = '\n[来源片段已截断]';

export type KnowledgeSearchReason = KnowledgeUnavailableReason | 'not_configured';
export type KnowledgeSearchResult =
  | { ok: true; hits: KnowledgeHit[] }
  | { ok: false; reason: KnowledgeSearchReason };

export interface KnowledgeSearchRequest {
  knowledgeBaseId: string;
  query: string;
  topK: number;
}

/** Server-only knowledge retrieval port. External failure is returned as a fixed reason, never text. */
export interface KnowledgeSearchClient {
  readonly id: 'null' | 'agentkit-http' | 'ksyun-aicp' | 'agentengine-broker';
  readonly configured: boolean;
  readonly maxQueryChars?: number;
  readonly redact?: (raw: string) => string;
  search(request: KnowledgeSearchRequest): Promise<KnowledgeSearchResult>;
}

export class NullKnowledgeClient implements KnowledgeSearchClient {
  readonly id = 'null' as const;
  readonly configured = false;
  async search(): Promise<KnowledgeSearchResult> { return { ok: false, reason: 'not_configured' }; }
}

const ExternalHit = z.object({
  knowledgeBaseId: z.string().optional(),
  documentId: z.string().min(1).max(10_000),
  chunkId: z.string().min(1).max(10_000),
  title: z.string().max(10_000).optional(),
  sourceUri: z.string().max(10_000).optional(),
  locator: z.string().max(10_000).optional(),
  text: z.string().min(1).max(200_000),
  score: z.number().optional(),
}).passthrough();
const ExternalResponse = z.object({ knowledgeBaseId: z.string().optional(), hits: z.array(ExternalHit).max(MAX_RAW_HITS) });

function display(value: string | undefined, max: number, redact: (raw: string) => string): string | undefined {
  if (!value) return undefined;
  const clean = redact(value).replace(/\s+/g, ' ').trim();
  return clean && clean.length <= max ? clean : undefined;
}

function boundedHitText(raw: string): string | undefined {
  const text = raw.trim();
  if (text.length <= KNOWLEDGE_MAX_HIT_CHARS) return text || undefined;
  // Match the contract's UTF-16 bound without cutting a surrogate pair.
  const prefix = text.slice(0, KNOWLEDGE_MAX_HIT_CHARS - TRUNCATED_MARKER.length);
  return prefix.replace(/[\uD800-\uDBFF]$/, '').trimEnd() + TRUNCATED_MARKER;
}

export interface AgentkitKnowledgeOptions {
  searchUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Compatibility adapter for deployments using the bearer-authenticated retrieval gateway. */
export class AgentkitKnowledgeClient implements KnowledgeSearchClient {
  readonly id = 'agentkit-http' as const;
  readonly configured = true;
  readonly redact: (raw: string) => string;
  private readonly searchUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AgentkitKnowledgeOptions) {
    const url = new URL(options.searchUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
      throw new Error('知识库检索 URL 配置无效');
    }
    if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Error('知识库检索必须使用 HTTPS');
    }
    if (!options.token.trim() || /[\r\n]/.test(options.token)) throw new Error('知识库访问令牌配置无效');
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error('知识库超时配置无效');
    this.searchUrl = url.toString();
    this.token = options.token;
    this.redact = knowledgeRedactor(options.token);
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async search(request: KnowledgeSearchRequest): Promise<KnowledgeSearchResult> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.searchUrl, {
        method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ knowledgeBaseId: request.knowledgeBaseId, query: request.query,
          topK: Math.max(1, Math.min(KNOWLEDGE_MAX_HITS, request.topK)) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      return { ok: false, reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'upstream' };
    }
    if (!response.ok) {
      const reason: KnowledgeSearchReason = response.status === 401 || response.status === 403 ? 'unauthorized'
        : response.status === 404 ? 'not_found' : response.status === 408 ? 'timeout' : 'upstream';
      return { ok: false, reason };
    }
    let body: unknown;
    try { body = await readBoundedJson(response); }
    catch (error) {
      const name = error instanceof Error ? error.name : '';
      return { ok: false, reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'invalid_response' };
    }
    return normalizeHits(request.knowledgeBaseId, body, this.redact);
  }
}

function normalizeHits(knowledgeBaseId: string, body: unknown, redact: (raw: string) => string): KnowledgeSearchResult {
  const parsed = ExternalResponse.safeParse(body);
  if (!parsed.success || (parsed.data.knowledgeBaseId !== undefined && parsed.data.knowledgeBaseId !== knowledgeBaseId) ||
    parsed.data.hits.some(hit => hit.knowledgeBaseId !== undefined && hit.knowledgeBaseId !== knowledgeBaseId)) {
    return { ok: false, reason: 'invalid_response' };
  }
  const unique = new Set<string>();
  const hits: KnowledgeHit[] = [];
  let totalChars = 0;
  for (const item of parsed.data.hits) {
    // A redacted identifier no longer identifies an unambiguous source. Never
    // substitute it into the title or merge distinct hits under a placeholder.
    const documentId = display(item.documentId, 300, redact);
    const chunkId = display(item.chunkId, 300, redact);
    if (documentId !== item.documentId || chunkId !== item.chunkId) continue;
    const text = boundedHitText(redact(item.text));
    if (!text) continue;
    const key = `${documentId}\u0000${chunkId}`;
    if (unique.has(key) || totalChars + text.length > KNOWLEDGE_MAX_TOTAL_CHARS) continue;
    unique.add(key);
    totalChars += text.length;
    const title = display(item.title, 300, redact) ?? documentId;
    const sourceUri = display(item.sourceUri, 2_000, redact);
    const locator = display(item.locator, 300, redact);
    hits.push(makeKnowledgeHit({
      knowledgeBaseId, documentId, chunkId, title,
      ...(sourceUri ? { sourceUri } : {}), ...(locator ? { locator } : {}), text,
      ...(item.score !== undefined && Number.isFinite(item.score) && item.score >= 0 ? { score: item.score } : {}),
    }));
    if (hits.length >= KNOWLEDGE_MAX_HITS) break;
  }
  return { ok: true, hits };
}

const KsyunRecords = z.object({
  DatasetId: z.string().optional(),
  Records: z.array(z.object({
    Score: z.number().optional(),
    Segment: z.object({
      Id: z.string().optional(), IndexNodeId: z.string().optional(),
      DocumentId: z.string(), DatasetId: z.string().optional(), Content: z.string(),
      Document: z.object({ Id: z.string().optional(), Name: z.string().optional() }).optional(),
    }).refine(s => Boolean(s.Id?.trim() || s.IndexNodeId?.trim()) &&
      (s.Document?.Id === undefined || s.Document.Id === s.DocumentId)),
  })).max(MAX_RAW_HITS),
});

class KsyunKnowledgeClient implements KnowledgeSearchClient {
  readonly id = 'ksyun-aicp';
  readonly configured = true;
  readonly maxQueryChars = 250;
  constructor(private readonly client: KsyunClient, private readonly timeoutMs: number, readonly redact: (raw: string) => string) {}

  async search({ knowledgeBaseId, query, topK }: KnowledgeSearchRequest): Promise<KnowledgeSearchResult> {
    try {
      const reply = await this.client.call('RetrieveKnowledge', {
        DatasetId: knowledgeBaseId, Query: Array.from(query).slice(0, this.maxQueryChars).join(''),
        RetrievalModel: { SearchMethod: 'intelligence_search', TopK: Math.max(1, Math.min(KNOWLEDGE_MAX_HITS, topK)), RerankingEnable: false },
      }, AbortSignal.timeout(this.timeoutMs));
      const parsed = KsyunRecords.safeParse(reply && typeof reply === 'object' && 'Data' in reply ? reply.Data : reply);
      if (!parsed.success || (parsed.data.DatasetId !== undefined && parsed.data.DatasetId !== knowledgeBaseId) ||
        parsed.data.Records.some(({ Segment }) => Segment.DatasetId !== undefined && Segment.DatasetId !== knowledgeBaseId)) {
        return { ok: false, reason: 'invalid_response' };
      }
      return normalizeHits(knowledgeBaseId, { hits: parsed.data.Records.map(({ Segment, Score }) => ({
        documentId: Segment.DocumentId, chunkId: Segment.Id?.trim() || Segment.IndexNodeId, title: Segment.Document?.Name, score: Score,
        // Some datasets prepend the private object key to each authored segment.
        text: Segment.Content.replace(/^upload_files\/[^,\r\n]+,/, ''),
      })) }, this.redact);
    } catch (error) {
      return { ok: false, reason: error instanceof KsyunError ? error.reason : 'invalid_response' };
    }
  }
}

function parseTimeout(raw: string | undefined): number {
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 100 || value > 30_000) throw new Error('STARMATE_KNOWLEDGE_TIMEOUT_MS 配置无效');
  return value;
}

/** Empty configuration keeps K1 disabled; partial or malformed configuration fails startup closed. */
export function knowledgeClientFromEnv(env: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): KnowledgeSearchClient {
  const broker = agentEngineBrokerFromEnv(env, fetchImpl);
  if (broker) return broker;
  if (env.STARMATE_KSYUN_KNOWLEDGE === '1') {
    const client = ksyunClientFromEnv(env, fetchImpl);
    if (!client) throw new Error('金山云知识库需要配置 AICP 服务地址与签名凭证');
    return new KsyunKnowledgeClient(client, parseTimeout(env.STARMATE_KNOWLEDGE_TIMEOUT_MS),
      knowledgeRedactor(env.STARMATE_KSYUN_ACCESS_KEY_ID, env.STARMATE_KSYUN_SECRET_ACCESS_KEY, env.STARMATE_KSYUN_SESSION_TOKEN));
  }
  const searchUrl = env.STARMATE_KNOWLEDGE_SEARCH_URL?.trim() ?? '';
  const token = env.STARMATE_KNOWLEDGE_TOKEN?.trim() ?? '';
  if (!searchUrl && !token) return new NullKnowledgeClient();
  if (!searchUrl || !token) throw new Error('知识库检索需要同时配置 STARMATE_KNOWLEDGE_SEARCH_URL 和 STARMATE_KNOWLEDGE_TOKEN');
  return new AgentkitKnowledgeClient({ searchUrl, token, fetchImpl, timeoutMs: parseTimeout(env.STARMATE_KNOWLEDGE_TIMEOUT_MS) });
}
