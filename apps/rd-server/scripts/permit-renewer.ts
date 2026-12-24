/**
 * Operator-only process. Never import this entry point into the workbench.
 * One deployment, one account principal, one existing mutable permit Secret.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { request as http, type IncomingHttpHeaders } from 'node:http';
import { request as https } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

const dir = '/run/renewer';
const accountDir = '/run/renewal-api';
const expiryKey = 'starmate.ai/permit-expires-utc';
const lead = 15 * 60;
const poll = 5 * 60;
const now = () => Math.floor(Date.now() / 1000);
const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', '+00:00');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

export interface Binding {
  namespace: string;
  secret: string;
  uid: string;
  agentId: string;
  agentHost: string;
  accountId: string;
  versionId: string;
  manifestSha256: string;
  memoryId: string;
  sceneId: string;
  agentUserId: string;
  subjectDigest: string;
  subjectRef?: string;
  authorizationSha256: string;
}

type Stage = 'config' | 'read' | 'scope' | 'verify-agent' | 'exchange' | 'probe' | 'publish' | 'confirm' | 'health';
type Call = {
  service: 'gateway' | 'server' | 'kubernetes';
  path: string;
  method: 'GET' | 'POST' | 'PATCH';
  headers?: Record<string, string>;
  body?: unknown;
};
type Response = { headers: IncomingHttpHeaders; body: unknown };
export interface Transport {
  call: (request: Call) => Promise<Response>;
  readKey: (name: 'agent' | 'route') => Promise<string>;
  clock: () => number;
}

export class RenewalError extends Error {
  declare stage: Stage;
  constructor(stage: Stage) {
    super(stage);
    this.stage = stage;
  }
}

function check(condition: unknown, stage: Stage): asserts condition {
  if (!condition) throw new RenewalError(stage);
}

function object(value: unknown, stage: Stage): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), stage);
  return value as Record<string, unknown>;
}

export function binding(value: unknown): Binding {
  const b = object(value, 'config');
  const label = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
  const id = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
  const hex = /^[a-f0-9]{64}$/;
  for (const key of ['namespace', 'secret', 'agentId']) check(typeof b[key] === 'string' && label.test(b[key]), 'config');
  for (const key of ['uid', 'accountId', 'versionId', 'memoryId']) check(typeof b[key] === 'string' && id.test(b[key]), 'config');
  for (const key of ['manifestSha256', 'subjectDigest', 'authorizationSha256']) check(typeof b[key] === 'string' && hex.test(b[key]), 'config');
  check(typeof b.agentHost === 'string' && b.agentHost.startsWith(b.agentId + '.') &&
    /^[a-z0-9-]+\.agent(?:-pre)?\.[a-z0-9.-]+$/.test(b.agentHost), 'config');
  check(typeof b.sceneId === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(b.sceneId), 'config');
  check(typeof b.agentUserId === 'string' && /^mp1-[a-f0-9]{32}$/.test(b.agentUserId), 'config');
  check(b.subjectRef === undefined || (typeof b.subjectRef === 'string' && /^aeu_[a-f0-9]{64}$/.test(b.subjectRef)), 'config');
  return b as unknown as Binding;
}

// This is a consistency check only. The Broker must authenticate the new permit before publication.
function expires(token: string, b: Binding, at: number) {
  check(token.length <= 4096 && /^drp1\.[\w-]+\.[a-f0-9]{64}$/.test(token), 'scope');
  const c = object(JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')), 'scope');
  const v2 = b.subjectRef !== undefined;
  check(c.format === 'agentengine.dsh-memory-permit/' + (v2 ? 'v2' : 'v1') &&
    c.account_id === b.accountId && c.agent_id === b.agentId && c.memory_id === b.memoryId &&
    c.version_id === b.versionId && c.manifest_sha256 === b.manifestSha256 &&
    c.subject_digest === b.subjectDigest && c.subject_ref === b.subjectRef &&
    (!v2 || (c.resource_account_id === b.accountId && c.partition_version === 'v2')), 'scope');
  const issued = c.issued_at, until = c.expires_at;
  check(typeof issued === 'number' && Number.isSafeInteger(issued) && issued <= at + 30 &&
    typeof until === 'number' && Number.isSafeInteger(until) && until > issued && until - issued <= 3600, 'scope');
  return until;
}

function snapshot(data: unknown, b: Binding, at: number) {
  const doc = object(data, 'read');
  const meta = object(doc.metadata, 'read');
  const keys = object(doc.data, 'read');
  const rv = meta.resourceVersion;
  check(meta.uid === b.uid && meta.name === b.secret && meta.namespace === b.namespace &&
    typeof rv === 'string' && rv && !meta.deletionTimestamp && !doc.immutable &&
    typeof keys.permit === 'string' && Object.keys(keys).length === 1, 'read');
  const token = Buffer.from(keys.permit, 'base64').toString('utf8').trim();
  const until = expires(token, b, at);
  const stamp = object(meta.annotations, 'read')[expiryKey];
  check(typeof stamp === 'string' && Date.parse(stamp) === until * 1000, 'read');
  return { rv, token, until, stamp };
}

export async function reconcile(b: Binding, io: Transport) {
  const path = '/api/v1/namespaces/' + b.namespace + '/secrets/' + b.secret;
  let stage: Stage = 'read';
  try {
    const read = async () => snapshot((await io.call({ service: 'kubernetes', path, method: 'GET' })).body, b, io.clock());
    const old = await read();
    if (old.until - io.clock() > lead) return { event: 'current', expires: old.until };

    stage = 'verify-agent';
    const { headers } = await io.call({
      service: 'gateway', method: 'GET', path: '/agentengine/internal/gateway/verify-header',
      headers: { Authorization: 'Bearer ' + await io.readKey('agent'), 'X-Original-Host': b.agentHost },
    });
    const account = headers['x-auth-account-id'];
    check(headers['x-auth-agent-id'] === b.agentId && account === b.accountId, stage);

    stage = 'exchange';
    const result = await io.call({
      service: 'server', method: 'POST', path: '/agentengine/internal/gateway/dsh-runtime-credentials',
      headers: { 'X-AgentEngine-Internal-Token': await io.readKey('route') },
      body: { AgentId: b.agentId, Identity: {
        IdentityNamespace: 'kscloud-iam', TenantId: account, SubjectType: 'account', SubjectId: account,
      } },
    });
    const credentials = object(result.body, stage);
    const { authorization, resourcePermit: permit } = credentials;
    check(credentials.supported === true && credentials.targetVersionId === b.versionId &&
      credentials.manifestSha256 === b.manifestSha256 && typeof authorization === 'string' &&
      sha(authorization) === b.authorizationSha256 && typeof permit === 'string', stage);
    const until = expires(permit, b, io.clock());
    check(until > old.until && until - io.clock() > lead + poll, stage);

    stage = 'probe';
    const proof = await io.call({
      service: 'server', method: 'POST',
      path: '/agentengine/internal/v1/dsh/agents/' + b.agentId + '/resources/QueryMemorySdk',
      headers: {
        Authorization: authorization, 'X-AgentEngine-Target-Version-Id': b.versionId,
        'X-AgentEngine-Manifest-Sha256': b.manifestSha256, 'X-AgentEngine-Resource-Permit': permit,
      },
      body: { MemoryCollectionId: b.memoryId, AgentUserId: b.agentUserId,
        Query: 'starmate permit check', Limit: 1, SceneId: b.sceneId },
    });
    const envelope = object(proof.body, stage);
    check(envelope.Code === 0 && envelope.Data != null, stage);

    // No blind retries. After any inconclusive response, start the next check from a fresh GET.
    stage = 'publish';
    const annotation = '/metadata/annotations/starmate.ai~1permit-expires-utc';
    await io.call({ service: 'kubernetes', path, method: 'PATCH', body: [
      { op: 'test', path: '/metadata/uid', value: b.uid },
      { op: 'test', path: '/metadata/resourceVersion', value: old.rv },
      { op: 'test', path: annotation, value: old.stamp },
      { op: 'replace', path: annotation, value: iso(until) },
      { op: 'replace', path: '/data/permit', value: Buffer.from(permit).toString('base64') },
    ] });
    stage = 'confirm';
    const current = await read();
    check(current.rv !== old.rv && current.token === permit && current.until === until, stage);
    return { event: 'renewed', expires: until, previous: old.until };
  } catch (error) {
    throw error instanceof RenewalError ? error : new RenewalError(stage);
  }
}

async function secretFile(file: string) {
  const value = (await readFile(file, 'utf8')).trim();
  if (!value || /[\r\n]/.test(value)) throw new Error('invalid mounted value');
  return value;
}

// Built-in transports use fixed services, do not follow redirects and do not forward proxy credentials.
async function call(input: Call): Promise<Response> {
  const { service, method, path } = input;
  const kube = service === 'kubernetes';
  const headers: Record<string, string> = { ...input.headers };
  const payload = input.body === undefined ? undefined : JSON.stringify(input.body);
  if (payload) headers['Content-Type'] = method === 'PATCH' ? 'application/json-patch+json' : 'application/json';
  if (kube) headers.Authorization = 'Bearer ' + await secretFile(accountDir + '/token');
  const options = kube
    ? { hostname: 'kubernetes.default.svc', port: 443, ca: await readFile(accountDir + '/ca.crt') }
    : { hostname: service === 'gateway' ? 'agentengine-gateway-api' : 'agentengine', port: 8081 };
  return new Promise<Response>((resolve, reject) => {
    const req = (kube ? https : http)({
      ...options, method, path, headers, agent: false, signal: AbortSignal.timeout(12_000),
    }, res => {
      res.on('error', reject);
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new Error('request rejected'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 512 * 1024) res.destroy(new Error('response too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const body = service === 'gateway' || method === 'PATCH' ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve({ headers: res.headers, body });
        } catch { reject(new Error('invalid response')); }
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

export function nextCheck(remaining: number) {
  return Math.max(1, Math.min(poll, remaining - lead));
}

const heartbeat = '/run/health/next-check';
async function run() {
  const b = binding(JSON.parse(await readFile(dir + '/binding.json', 'utf8')));
  const io: Transport = { call, readKey: name => secretFile(dir + '/' + name), clock: now };
  let failures = 0;
  for (;;) {
    let delay: number;
    try {
      const result = await reconcile(b, io);
      delay = nextCheck(result.expires - now());
      await writeFile(heartbeat, String(now() + delay + 75));
      failures = 0;
      process.stdout.write(JSON.stringify({ at: now(), ...result, nextCheckSeconds: delay }) + '\n');
    } catch (error) {
      delay = Math.min(60, 15 * 2 ** Math.min(failures++, 2));
      const stage = error instanceof RenewalError ? error.stage : 'health';
      console.error(JSON.stringify({ at: now(), level: 'error', event: 'renewal_failed', stage, failures, retrySeconds: delay }));
    }
    await sleep(delay * 1000);
  }
}

if (import.meta.main) {
  if (process.argv[2] === '--ready') {
    const deadline = Number(await readFile(heartbeat, 'utf8').catch(() => '0'));
    process.exitCode = Number.isSafeInteger(deadline) && deadline > now() ? 0 : 1;
  } else {
    await run().catch(() => {
      console.error(JSON.stringify({ level: 'error', event: 'renewal_failed', stage: 'config' }));
      process.exitCode = 1;
    });
  }
}
