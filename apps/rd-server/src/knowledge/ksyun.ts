import { createHash, createHmac, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { z } from 'zod';
import type { KnowledgeUnavailableReason } from '@starmeta-ai/contracts/rd';
import { readBoundedJson } from '../bounded-json';

// Only these server-selected operations are eligible for signing. The two APIs
// use different versions, request methods and parameter encodings.
const ACTIONS = {
  RetrieveKnowledge: 'POST', QueryMemorySdk: 'POST', CreateMemorySdk: 'POST',
  ListMemories: 'POST', ListSessions: 'POST', UpdateMemory: 'POST', DeleteMemory: 'POST',
  ListSkillSpaces: 'GET', ListSkillsBySpaceId: 'GET',
  GetSkillDownloadUrl: 'GET', GetPremadeSkillDownloadUrl: 'GET',
} as const;

export type KsyunAction = keyof typeof ACTIONS;
export interface KsyunClient {
  /** Returns the complete successful KOP envelope for operation-specific validation. */
  call(action: KsyunAction, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export class KsyunError extends Error {
  constructor(readonly reason: KnowledgeUnavailableReason) {
    super(`AICP request failed (${reason})`);
  }
}

const envelope = z.object({
  Code: z.union([z.number(), z.string()]).optional(),
  Error: z.unknown().optional(),
  ResponseMetadata: z.object({ Error: z.unknown().optional() }).optional(),
});

function checkReply(body: unknown): unknown {
  const parsed = envelope.safeParse(body);
  if (!parsed.success) throw new KsyunError('invalid_response');
  const { Code, Error: failed, ResponseMetadata } = parsed.data;
  if (failed || ResponseMetadata?.Error || (Code !== undefined && ![0, 200, '0', '200'].includes(Code))) {
    throw new KsyunError('upstream');
  }
  return body;
}

function encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function queryString(action: KsyunAction, version: string, params: Record<string, unknown>): string {
  const query = new Map([['Action', action], ['Version', version]]);
  for (const [key, value] of Object.entries(params)) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key) || query.has(key) ||
      !(typeof value === 'string' || Number.isSafeInteger(value))) throw new KsyunError('invalid_response');
    query.set(key, String(value));
  }
  return [...query.keys()].sort().map(key => `${key}=${encode(query.get(key)!)}`).join('&');
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function hmac(key: string | Buffer, data: string) {
  return createHmac('sha256', key).update(data).digest();
}

/** KOP uses AWS Signature V4. Sign the exact query and body sent on the wire. */
function signature(host: string, region: string, accessKey: string, secret: string,
  method: string, query: string, body: string): Record<string, string> {
  const timestamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = timestamp.slice(0, 8);
  const hash = digest(body);
  const names = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = [method, '/', query, `host:${host}\nx-amz-content-sha256:${hash}\nx-amz-date:${timestamp}\n`, names, hash].join('\n');
  const scope = `${date}/${region}/aicp/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', timestamp, scope, digest(canonical)].join('\n');
  const dateKey = hmac('AWS4' + secret, date);
  const serviceKey = hmac(hmac(dateKey, region), 'aicp');
  const value = hmac(hmac(serviceKey, 'aws4_request'), toSign).toString('hex');
  return {
    'x-amz-date': timestamp, 'x-amz-content-sha256': hash,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names}, Signature=${value}`,
  };
}

function failure(status: number) {
  return new KsyunError(status === 401 || status === 403 ? 'unauthorized' :
    status === 404 ? 'not_found' : status === 408 || status === 504 ? 'timeout' : 'upstream');
}

type Send = (url: string, options: {
  method: string; signal: AbortSignal; headers: Record<string, string>; body?: string; redirect: 'error';
}) => Promise<Response>;

function privateRoute(connectHost: string): Send {
  const labels = connectHost.split('.');
  if (connectHost.length > 253 || labels.length < 2 ||
    labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
    !/^[a-z]/i.test(labels.at(-1)!) || !URL.canParse('https://' + connectHost) || isIP(new URL('https://' + connectHost).hostname)) {
    throw new Error('STARMATE_KSYUN_AICP_CONNECT_HOST 仅接受内网 DNS 名称');
  }
  // Only the DNS answer changes. Do not reuse sockets from another route or
  // let the alternate DNS name replace the signed Host, SNI or certificate name.
  return (url, { method, signal, headers, body }) => new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request(target, {
      agent: false, signal, method, headers: { ...headers, host: target.host },
      servername: target.hostname, rejectUnauthorized: true,
      lookup: (_name, options, callback) => lookup(connectHost, options, callback),
    }, incoming => {
      const status = incoming.statusCode ?? 0;
      if (status < 200 || status >= 300 || status === 204 || status === 205) {
        incoming.destroy();
        reject(status >= 300 ? failure(status) : new KsyunError('invalid_response'));
        return;
      }
      try {
        // IncomingMessage has no text encoding here, so every chunk is a Buffer.
        // Keep the byte stream type shared by Node and the browser BFF test build.
        const bytes = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        resolve(new Response(bytes, {
          status, headers: {
            'content-type': incoming.headers['content-type'] ?? '',
            'content-length': incoming.headers['content-length'] ?? '',
          },
        }));
      } catch {
        incoming.destroy();
        reject(new KsyunError('invalid_response'));
      }
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** The operator supplies a dedicated HTTPS origin. No request, project or model may change it. */
export function ksyunClientFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): KsyunClient | undefined {
  const endpoint = env.STARMATE_KSYUN_AICP_ENDPOINT?.trim();
  const accessKey = env.STARMATE_KSYUN_ACCESS_KEY_ID?.trim();
  const secret = env.STARMATE_KSYUN_SECRET_ACCESS_KEY?.trim();
  const token = env.STARMATE_KSYUN_SESSION_TOKEN?.trim();
  // Like AgentKit Studio, sign pre-online requests with the real resource region.
  const configuredRegion = env.STARMATE_KSYUN_REGION?.trim() || 'cn-beijing-6';
  const pre = configuredRegion === 'pre-online';
  const region = pre ? 'cn-beijing-6' : configuredRegion;
  if (!endpoint || !accessKey || !secret) return undefined;
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?\/?$/i.test(endpoint) || !URL.canParse(endpoint)) {
    throw new Error('STARMATE_KSYUN_AICP_ENDPOINT 必须是 HTTPS 服务根地址');
  }
  if (!/^[a-z0-9_-]{1,128}$/i.test(accessKey) || !/^[!-~]{1,512}$/.test(secret) ||
    (token && !/^[!-~]{1,16384}$/.test(token)) || !/^[a-z0-9-]{1,64}$/.test(region)) {
    throw new Error('金山云服务凭证或区域配置无效');
  }
  const { origin, host, hostname } = new URL(endpoint);
  const connectHost = env.STARMATE_KSYUN_AICP_CONNECT_HOST?.trim();
  if (connectHost && isIP(hostname)) throw new Error('启用内网 DNS 时 AICP 服务地址必须使用域名');
  const route = connectHost ? privateRoute(connectHost) : undefined;
  const send: Send = fetchImpl ?? route ?? fetch;
  return {
    async call(action, params, signal) {
      if (!Object.hasOwn(ACTIONS, action)) throw new KsyunError('unauthorized');
      const method = ACTIONS[action];
      const version = method === 'GET' ? '2024-06-12' : '2025-11-14';
      const timeout = AbortSignal.timeout(10_000);
      const cancel = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response | undefined;
      try {
        cancel.throwIfAborted();
        const query = queryString(action, version, method === 'GET' ? params : {});
        // KOP's JSON API also expects the common parameters in the signed body.
        const body = method === 'GET' ? undefined : JSON.stringify({
          ...params, Service: 'aicp', Action: action, Version: version, Region: region,
          Accesskey: accessKey, SdkVersion: 'starmate',
        });
        if (query.length > 8192 || (body && Buffer.byteLength(body) > 512 * 1024)) throw new KsyunError('invalid_response');
        const headers = signature(host, region, accessKey, secret, method, query, body ?? '');
        response = await send(`${origin}/?${query}`, {
          method, signal: cancel, redirect: 'error', body,
          headers: {
            ...headers, accept: 'application/json', 'x-action': action, 'x-version': version,
            'x-ksc-region': region, 'x-ksc-request-id': randomUUID(), 'x-traffic-source': 'agentkit',
            ...(pre ? { 'x-ksc-custom-source': 'pre' } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
            // KOP STS tokens are sent separately from the signed headers.
            ...(token ? { 'x-ksc-security-token': token } : {}),
          },
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw failure(response.status);
        }
        return checkReply(await readBoundedJson(response));
      } catch (error) {
        if (cancel.aborted || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name))) {
          throw new KsyunError('timeout');
        }
        if (error instanceof KsyunError) throw error;
        // Upstream messages can contain signed URLs, request bodies or private credentials.
        throw new KsyunError(response ? 'invalid_response' : 'upstream');
      }
    },
  };
}
