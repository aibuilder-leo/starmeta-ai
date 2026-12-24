import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { binding, nextCheck, reconcile, type Transport } from '../scripts/permit-renewer';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const auth = 'Bearer test-runtime';
const plan = binding({
  namespace: 'workbench', secret: 'one-permit', uid: 'uid-one',
  agentId: 'ar-test', accountId: '100', agentHost: 'ar-test.agent.example.com', versionId: 'v1',
  manifestSha256: digest('manifest'), authorizationSha256: digest(auth), memoryId: 'mem-example',
  sceneId: '_sys_general', agentUserId: 'mp1-' + 'a'.repeat(32), subjectDigest: digest('subject'),
});
const start = 2000000000;
function token(until: number, override = {}) {
  const claims = {
    format: 'agentengine.dsh-memory-permit/v1', account_id: plan.accountId, agent_id: plan.agentId,
    version_id: plan.versionId, manifest_sha256: plan.manifestSha256, memory_id: plan.memoryId,
    subject_digest: plan.subjectDigest, issued_at: until - 3600, expires_at: until, ...override,
  };
  return ['drp1', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'b'.repeat(64)].join('.');
}
const annotation = 'starmate.ai/permit-expires-utc';
function fixture(remaining = 900, change = {}) {
  let now = start;
  const api: Parameters<Transport['call']>[0][] = [];
  const keys: string[] = [];
  const encode = (s: string) => Buffer.from(s).toString('base64');
  const doc = {
    metadata: { name: plan.secret, namespace: plan.namespace, uid: plan.uid, resourceVersion: '7',
      annotations: { [annotation]: new Date((start + remaining) * 1000).toISOString() } },
    data: { permit: encode(token(start + remaining, change)) },
  };
  const state = {
    rejectProbe: false, rejectedKey: false, rejectedAccount: false, conflict: false, lostReply: false,
    updated: 0, tamper: {}, auth, api, keys, doc,
    advance(seconds: number) { now += seconds; },
  };
  const io: Transport = {
    clock: () => now,
    async readKey(name) { keys.push(name); return name + '-value'; },
    async call(request) {
      api.push(request);
      const { service, path, method, headers, body } = request;
      if (service === 'kubernetes') {
        expect(path).toBe('/api/v1/namespaces/workbench/secrets/one-permit');
        expect(headers).toBeUndefined();
        if (method === 'PATCH') {
          if (state.conflict) throw new Error('concurrent edit');
          expect(body).toEqual([
            { op: 'test', path: '/metadata/uid', value: plan.uid },
            { op: 'test', path: '/metadata/resourceVersion', value: doc.metadata.resourceVersion },
            { op: 'test', path: '/metadata/annotations/starmate.ai~1permit-expires-utc', value: doc.metadata.annotations[annotation] },
            { op: 'replace', path: '/metadata/annotations/starmate.ai~1permit-expires-utc', value: expect.any(String) },
            { op: 'replace', path: '/data/permit', value: encode(token(now + 3600, state.tamper)) },
          ]);
          state.updated++;
          doc.metadata.resourceVersion = String(Number(doc.metadata.resourceVersion) + 1);
          doc.metadata.annotations[annotation] = (body as { value: string }[])[3]!.value;
          doc.data.permit = (body as { value: string }[])[4]!.value;
          if (state.lostReply) throw new Error('response lost: route-value');
        }
        return { headers: {}, body: structuredClone(doc) };
      }
      if (service === 'gateway') {
        expect(headers).toEqual({ Authorization: 'Bearer agent-value', 'X-Original-Host': plan.agentHost });
        return { headers: { 'x-auth-agent-id': state.rejectedKey ? 'ar-other' : plan.agentId,
          'x-auth-account-id': state.rejectedAccount ? 'other' : plan.accountId }, body: null };
      }
      if (path.endsWith('/dsh-runtime-credentials')) {
        expect(headers).toEqual({ 'X-AgentEngine-Internal-Token': 'route-value' });
        expect(body).toEqual({ AgentId: plan.agentId, Identity: {
          IdentityNamespace: 'kscloud-iam', TenantId: '100', SubjectType: 'account', SubjectId: '100',
        } });
        return { headers: {}, body: { supported: true, targetVersionId: plan.versionId, manifestSha256: plan.manifestSha256,
          authorization: state.auth, resourcePermit: token(now + 3600, state.tamper) } };
      }
      expect(path.endsWith('/agents/ar-test/resources/QueryMemorySdk')).toBe(true);
      expect(body).toMatchObject({ AgentUserId: plan.agentUserId, MemoryCollectionId: plan.memoryId, Limit: 1 });
      expect(headers?.Authorization).toBe(auth);
      expect(headers?.['X-AgentEngine-Resource-Permit']).toBe(token(now + 3600, state.tamper));
      expect(headers).not.toHaveProperty('X-AgentEngine-Internal-Token');
      return { headers: {}, body: state.rejectProbe ? { Code: 403 } : { Code: 0, Data: [] } };
    },
  };
  return { io, state };
}

describe('permit renewer', () => {
  it('checks every five minutes, wakes exactly at the lead time and rotates twice without a resource write', async () => {
    const { io, state } = fixture(3600);
    expect(nextCheck(3600)).toBe(300);
    expect(nextCheck(917)).toBe(17);
    for (let i = 0; i < 2; i++) {
      for (let j = 0; j < 9; j++) {
        const r = await reconcile(plan, io);
        expect(r.event).toBe('current');
        state.advance(nextCheck(r.expires - io.clock()));
      }
      expect(state.keys.length).toBe(i * 2);
      expect(await reconcile(plan, io)).toEqual({ event: 'renewed', previous: io.clock() + 900, expires: io.clock() + 3600 });
    }
    expect(state.updated).toBe(2);
    expect(state.api.filter(c => c.path.endsWith('/QueryMemorySdk'))).toHaveLength(2);
  });
  it('recovers after expiry while retaining the same v2 identity', async () => {
    const subjectRef = 'aeu_' + digest('subject-ref');
    const change = { format: 'agentengine.dsh-memory-permit/v2', partition_version: 'v2',
      resource_account_id: plan.accountId, subject_ref: subjectRef };
    const { io, state } = fixture(-60, change);
    state.tamper = change;
    expect((await reconcile({ ...plan, subjectRef }, io)).event).toBe('renewed');
  });
  it.each(['rejectedAccount', 'rejectedKey'] as const)('refuses %s before reading the platform credential', async field => {
    const { io, state } = fixture();
    state[field] = true;
    await expect(reconcile(plan, io)).rejects.toMatchObject({ stage: 'verify-agent' });
    expect(state.keys).toEqual(['agent']);
    expect(state.updated).toBe(0);
  });
  it.each(['subject_digest','agent_id','version_id','manifest_sha256','account_id','memory_id','subject_ref','format'])(
    'keeps the working permit on changed %s', async key => {
      const { io, state } = fixture();
      state.tamper = { [key]: 'changed' };
      await expect(reconcile(plan, io)).rejects.toMatchObject({ stage: 'scope' });
      expect(state.updated).toBe(0);
    });
  it('rejects runtime drift, stale issuance and a denied Broker read, retaining the same Secret', async () => {
    const { io, state } = fixture();
    state.auth = 'Bearer other';
    await expect(reconcile(plan, io)).rejects.toMatchObject({ stage: 'exchange' });
    state.auth = auth;
    state.tamper = { expires_at: start + 900 };
    await expect(reconcile(plan, io)).rejects.toMatchObject({ stage: 'exchange' });
    state.tamper = {};
    state.rejectProbe = true;
    await expect(reconcile(plan, io)).rejects.toMatchObject({ stage: 'probe' });
    expect(state.updated).toBe(0);
  });
  it('refuses to follow a re-created Secret, wrong expiry metadata or a shared data map', async () => {
    const { io, state } = fixture();
    state.doc.metadata.uid = 'different';
    await expect(reconcile(plan, io)).rejects.toMatchObject({ stage: 'read' });
    state.doc.metadata.uid = plan.uid;
    const old = state.doc.metadata.annotations[annotation];
    state.doc.metadata.annotations[annotation] = new Date(0).toISOString();
    await expect(reconcile(plan, io)).rejects.toMatchObject({ stage: 'read' });
    state.doc.metadata.annotations[annotation] = old;
    Object.assign(state.doc.data, { extra: 'unexpected' });
    await expect(reconcile(plan, io)).rejects.toMatchObject({ stage: 'read' });
    expect(state.keys).toHaveLength(0);
  });
  it('does not replay a conflicting patch or disclose an uncertain response and recovers by reading', async () => {
    const { io, state } = fixture();
    state.conflict = true;
    await expect(reconcile(plan, io)).rejects.toMatchObject({ stage: 'publish' });
    expect(state.api.filter(c => c.method === 'PATCH')).toHaveLength(1);
    state.conflict = false;
    state.lostReply = true;
    await expect(reconcile(plan, io)).rejects.toThrow(/^publish$/);
    expect((await reconcile(plan, io)).event).toBe('current');
    expect(state.updated).toBe(1);
  });
  it('rejects a foreign host or a non-scalar Kubernetes target', () => {
    for (const mod of [{ secret: '../other' }, { agentHost: 'ar-foreign.agent.example.com' }, { namespace: ['workbench'] }]) {
      expect(() => binding({ ...plan, ...mod })).toThrow(/^config$/);
    }
  });
});
