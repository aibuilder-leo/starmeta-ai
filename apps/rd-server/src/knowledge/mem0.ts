import { createHash } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { z } from 'zod';
import { readBoundedJson } from '../bounded-json';
import { KsyunError, type KsyunClient } from './ksyun';

const key = /^[a-zA-Z0-9_-]{1,128}$/;
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
const text = z.string().min(1).max(4096);
const conversation = z.object({
  Conversation: z.array(z.object({
    Role: z.enum(['user', 'assistant']),
    Content: z.array(z.object({ Type: z.literal('input_text'), Text: text })).length(1),
  })).min(1).max(20),
});
const hit = z.object({
  id: id.optional(), user_id: z.string().optional(), memory_id: z.string().optional(),
  memory: text.optional(), text: text.optional(),
});
const hits = z.array(z.union([hit, text])).max(100);
const result = z.union([hits, z.object({ results: hits }), z.object({ memories: hits })]);
const receipt = z.object({
  event_id: id.optional(), request_id: id.optional(), status: z.string().optional(),
  results: z.array(z.object({ id })).max(100).optional(),
});

const acceptedCodes = new Set<unknown>([0, 200, 201, 202, '0', '200', '201', '202']);
function checkStatus(data: unknown) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const response = data as Record<string, unknown>;
  const code = response.code ?? response.Code;
  if (response.error || response.Error || response.success === false ||
    (code !== undefined && !acceptedCodes.has(code)) ||
    (typeof response.status === 'string' && /^(?:fail(?:ed|ure)?|error|rejected|denied)$/i.test(response.status))) {
    throw new KsyunError('upstream');
  }
}

function privateIPv4(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 10 || (first === 172 && second! >= 16 && second! <= 31) || (first === 192 && second === 168);
}

function endpoint(raw: string, allowPrivate: boolean, allowPubService: boolean) {
  // Check the literal authority before URL normalization can expand hex or shortened IP forms.
  const match = /^(https?):\/\/([a-zA-Z0-9.-]+)(?::[0-9]+)?(?:\/[\w-]+)*\/?$/.exec(raw);
  const host = match?.[2] ?? '';
  const internal = (allowPrivate && privateIPv4(host)) ||
    (allowPubService && isIPv4(host) && /^198\.(18|19)\./.test(host));
  if (!match || !URL.canParse(raw) || (match[1] === 'http' && !internal)) {
    throw new Error('STARMATE_MEM0_BASE_URL 需要 HTTPS，专用内网 HTTP 仅接受显式允许的内网 IPv4 地址');
  }
  return raw.replace(/\/$/, '');
}

function records(data: unknown, memory: string, user: string, listing: boolean) {
  const parsed = result.parse(data);
  const rows = Array.isArray(parsed) ? parsed : 'results' in parsed ? parsed.results : parsed.memories;
  return rows.map(raw => {
    const item = typeof raw === 'string' ? { memory: raw } : raw;
    const content = item.memory ?? item.text;
    if (!content || (item.user_id !== undefined && item.user_id !== user) ||
      (item.memory_id !== undefined && item.memory_id !== memory)) throw new KsyunError('invalid_response');
    if (listing && (!item.id || item.user_id !== user)) throw new KsyunError('invalid_response');
    // Some gateway versions return plain strings for recall. A local hint key
    // can rank those strings but never grants permission to remove a record.
    const recordId = item.id ?? 'hint-' + createHash('sha256').update(content).digest('hex');
    return { MemoryId: recordId, Memory: content, AgentUserId: user };
  });
}

/** Translate the control plane's scoped memory operations into KSADK's mem0 protocol. */
export function mem0ClientFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): KsyunClient | undefined {
  const address = env.STARMATE_MEM0_BASE_URL?.trim();
  const token = env.STARMATE_MEM0_API_KEY?.trim();
  const memory = env.STARMATE_MEM0_MEMORY_ID?.trim();
  if (!address && !token && !memory) return undefined;
  if (!address || !memory || !key.test(memory) || !token || !/^[!-~]{1,16384}$/.test(token)) {
    throw new Error('mem0 需要有效的服务地址、实例 ID 和专用 API Key');
  }
  const base = endpoint(address, env.STARMATE_MEM0_ALLOW_PRIVATE_HTTP === '1',
    env.STARMATE_MEM0_ALLOW_PUBSERVICE_HTTP === '1');
  // Synchronize shares one short-lived signal between listing and deletion.
  // Only real IDs observed in that operation and partition may be consumed.
  const listed = new WeakMap<AbortSignal, { user: string; ids: Set<string> }>();

  return {
    async call(action, params, signal) {
      const user = params.AgentUserId;
      if (params.MemoryCollectionId !== memory || typeof user !== 'string' || !key.test(user)) {
        throw new KsyunError('unauthorized');
      }
      const scope = { memory_id: memory, user_id: user };
      const deadline = AbortSignal.timeout(6000);
      const cancel = signal ? AbortSignal.any([deadline, signal]) : deadline;
      async function send(path: string, payload?: object) {
        const body = payload ? JSON.stringify(payload) : undefined;
        if (body && Buffer.byteLength(body) > 128 * 1024) throw new KsyunError('invalid_response');
        const response = await fetchImpl(base + path, {
          method: body ? 'POST' : 'DELETE', redirect: 'error', signal: cancel, body,
          headers: { authorization: `Token ${token}`, 'content-type': 'application/json', accept: 'application/json', 'x-traffic-source': 'agentkit' },
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw new KsyunError(response.status === 401 || response.status === 403 ? 'unauthorized' : 'upstream');
        }
        const data = await readBoundedJson(response);
        cancel.throwIfAborted();
        checkStatus(data);
        return { data, requestId: response.headers.get('x-request-id') };
      }
      try {
        cancel.throwIfAborted();
        if (action === 'CreateMemorySdk') {
          const messages = conversation.parse(params.Data).Conversation.map(message => ({
            role: message.Role, content: message.Content[0]!.Text,
          }));
          const reply = await send('/v3/memories/add/', { ...scope, messages });
          const ack = receipt.parse(reply.data);
          if (ack.status && !['pending', 'accepted', 'queued', 'processing', 'completed', 'success', 'succeeded'].includes(ack.status.toLowerCase())) {
            throw new KsyunError('upstream');
          }
          const requestId = ack.event_id ?? ack.request_id ?? ack.results?.[0]?.id ?? (ack.status ? reply.requestId : null);
          return { RequestId: id.parse(requestId) };
        }
        if (action === 'QueryMemorySdk') {
          const query = z.string().min(1).max(1024).parse(params.Query);
          const top_k = z.int().min(1).max(50).parse(params.Limit);
          const { data } = await send('/v2/memories/search/', { ...scope, query, top_k });
          return { Data: [{ Memories: records(data, memory, user, false).slice(0, top_k) }] };
        }
        // Listing and deletion are optional mem0 extensions. Unsupported or
        // ambiguous replies must leave the control plane's receipt unverified.
        if (action === 'ListMemories') {
          const page = z.int().min(1).max(10000).parse(params.Page);
          const size = z.int().min(1).max(100).parse(params.PageSize);
          if (signal) listed.delete(signal);
          const { data } = await send(`/v2/memories/?page=${page}&page_size=${size}`, { ...scope, filters: { user_id: user } });
          const rows = records(data, memory, user, true);
          if (signal) listed.set(signal, { user, ids: new Set(rows.map(row => row.MemoryId)) });
          return { MemoryList: rows };
        }
        if (action === 'DeleteMemory') {
          const recordId = id.parse(params.MemoryId);
          const grant = signal && listed.get(signal);
          if (!grant || grant.user !== user || !grant.ids.delete(recordId)) throw new KsyunError('unauthorized');
          const { data } = await send(`/v1/memories/${recordId}/`);
          const ack = z.object({ id: id.optional(), deleted: z.boolean().optional(), message: z.string().optional() }).parse(data);
          if ((ack.id && ack.id !== recordId) || !(ack.deleted ?? /^memory deleted successfully[.!]?$/i.test(ack.message ?? ''))) {
            throw new KsyunError('invalid_response');
          }
          return { MemoryId: recordId };
        }
        throw new KsyunError('unauthorized');
      } catch (error) {
        if (cancel.aborted || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) throw new KsyunError('timeout');
        if (error instanceof KsyunError) throw error;
        throw new KsyunError(error instanceof z.ZodError || error instanceof SyntaxError ? 'invalid_response' : 'upstream');
      }
    },
  };
}
