import { z } from 'zod';
import {
  KNOWLEDGE_MAX_HITS, KNOWLEDGE_MAX_HIT_CHARS, KNOWLEDGE_MAX_TOTAL_CHARS, makeKnowledgeHit,
  type KnowledgeHit, type KnowledgeUnavailableReason,
} from '@starmeta-ai/contracts/rd';
import { sanitizeEvidenceText } from '../evidence-text';

const MAX_RESPONSE_BYTES = 512 * 1024;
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
  readonly id: 'null' | 'agentkit-http';
  readonly configured: boolean;
  search(request: KnowledgeSearchRequest): Promise<KnowledgeSearchResult>;
}

export class NullKnowledgeClient implements KnowledgeSearchClient {
  readonly id = 'null' as const;
  readonly configured = false;
  async search(): Promise<KnowledgeSearchResult> { return { ok: false, reason: 'not_configured' }; }
}

const ExternalHit = z.object({
  documentId: z.string().min(1).max(10_000),
  chunkId: z.string().min(1).max(10_000),
  title: z.string().max(10_000).optional(),
  sourceUri: z.string().max(10_000).optional(),
  locator: z.string().max(10_000).optional(),
  text: z.string().min(1).max(200_000),
  score: z.number().optional(),
}).passthrough();
const ExternalResponse = z.object({ hits: z.array(ExternalHit).max(MAX_RAW_HITS) }).passthrough();

function stripControls(value: string): string {
  // eslint-disable-next-line no-control-regex -- Remove untrusted terminal and control characters.
  return value.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    // eslint-disable-next-line no-control-regex -- Remove untrusted ANSI CSI sequences.
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex -- Keep no nonprinting controls from retrieved text.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

function display(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  const clean = stripControls(value).replace(/\s+/g, ' ').trim();
  return clean && clean.length <= max ? clean : undefined;
}

/** Titles and source URIs may contain signed query tokens; redact before persistence/display. */
function redactedDisplay(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  return display(sanitizeEvidenceText(value, { maxBytes: max * 4, redactLocalPaths: false }).text, max);
}

function boundedHitText(raw: string): string | undefined {
  const sanitized = sanitizeEvidenceText(raw, { maxBytes: 16_000, redactLocalPaths: false }).text.trim();
  if (!sanitized) return undefined;
  const chars = Array.from(stripControls(sanitized));
  if (chars.length <= KNOWLEDGE_MAX_HIT_CHARS) return chars.join('').trim() || undefined;
  const content = Array.from(TRUNCATED_MARKER).length;
  return `${chars.slice(0, KNOWLEDGE_MAX_HIT_CHARS - content).join('').trimEnd()}${TRUNCATED_MARKER}`;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) throw new Error('invalid_content_type');
  const reader = response.body?.getReader();
  if (!reader) throw new Error('missing_body');
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('response_too_large');
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export interface AgentkitKnowledgeOptions {
  searchUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Adapter for the server-side AgentKit retrieval API. The concrete company endpoint contract is
 * still pending external confirmation, so this transport is disabled unless both URL and token
 * are explicitly configured. It never forwards response text or provider errors.
 */
export class AgentkitKnowledgeClient implements KnowledgeSearchClient {
  readonly id = 'agentkit-http' as const;
  readonly configured = true;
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
    const parsed = ExternalResponse.safeParse(body);
    if (!parsed.success) return { ok: false, reason: 'invalid_response' };
    const unique = new Set<string>();
    const hits: KnowledgeHit[] = [];
    let totalChars = 0;
    for (const item of parsed.data.hits) {
      const documentId = display(item.documentId, 300);
      const chunkId = display(item.chunkId, 300);
      const text = boundedHitText(item.text);
      if (!documentId || !chunkId || !text) continue;
      const key = `${documentId}\u0000${chunkId}`;
      if (unique.has(key) || totalChars + Array.from(text).length > KNOWLEDGE_MAX_TOTAL_CHARS) continue;
      unique.add(key);
      totalChars += Array.from(text).length;
      const title = redactedDisplay(item.title, 300) ?? documentId;
      const sourceUri = redactedDisplay(item.sourceUri, 2_000);
      const locator = redactedDisplay(item.locator, 300);
      hits.push(makeKnowledgeHit({
        knowledgeBaseId: request.knowledgeBaseId, documentId, chunkId, title,
        ...(sourceUri ? { sourceUri } : {}), ...(locator ? { locator } : {}), text,
        ...(item.score !== undefined && Number.isFinite(item.score) && item.score >= 0 ? { score: item.score } : {}),
      }));
      if (hits.length >= KNOWLEDGE_MAX_HITS) break;
    }
    return { ok: true, hits };
  }
}

function parseTimeout(raw: string | undefined): number {
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 100 || value > 30_000) throw new Error('STARMATE_KNOWLEDGE_TIMEOUT_MS 配置无效');
  return value;
}

/** Empty configuration keeps K1 disabled; partial or malformed configuration fails startup closed. */
export function knowledgeClientFromEnv(env: NodeJS.ProcessEnv): KnowledgeSearchClient {
  const searchUrl = env.STARMATE_KNOWLEDGE_SEARCH_URL?.trim() ?? '';
  const token = env.STARMATE_KNOWLEDGE_TOKEN?.trim() ?? '';
  if (!searchUrl && !token) return new NullKnowledgeClient();
  if (!searchUrl || !token) throw new Error('知识库检索需要同时配置 STARMATE_KNOWLEDGE_SEARCH_URL 和 STARMATE_KNOWLEDGE_TOKEN');
  return new AgentkitKnowledgeClient({ searchUrl, token, timeoutMs: parseTimeout(env.STARMATE_KNOWLEDGE_TIMEOUT_MS) });
}
