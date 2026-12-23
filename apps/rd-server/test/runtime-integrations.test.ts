import { expect, it } from 'vitest';
import { openPair } from './p1-pair';
import { removeTestDir } from './helpers';

it('platform admins can persist non-secret knowledge, memory and sandbox configuration', async () => {
  const pair = openPair();
  try {
    const alice = await pair.signIn('alice');
    const initial = await alice.read('/settings/integrations');
    expect(initial.statusCode).toBe(200);
    expect(initial.json().knowledge).toMatchObject({ provider: 'null', configured: false, bindings: {} });
    const saved = await alice.write('PUT', '/settings/integrations', {
      knowledge: { bindings: { prj_demo: 'kb.demo' }, timeoutMs: 5000 },
      memory: { provider: 'local', bindings: {} },
      sandbox: { namespace: 'starmeta-sandbox', image: 'registry.example/sandbox@sha256:' + 'a'.repeat(64),
        serviceAccount: 'starmeta-rd-sandbox', nodeSelector: { 'kubernetes.io/arch': 'amd64' }, projectLimit: 4 },
    }, 'runtime-integrations-save');
    expect(saved.statusCode).toBe(200);
    expect(saved.json().knowledge.bindings).toEqual({ prj_demo: 'kb.demo' });
    expect(pair.server.cp.projectKnowledgeAccess('prj_demo')).toMatchObject({ knowledgeBaseId: 'kb.demo' });
  } finally {
    await pair.server.release();
    removeTestDir(pair.dir);
  }
});

it('non-admin users cannot read platform integration settings', async () => {
  const pair = openPair();
  try {
    const bob = await pair.signIn('bob');
    expect((await bob.read('/settings/integrations')).statusCode).toBe(403);
  } finally {
    await pair.server.release();
    removeTestDir(pair.dir);
  }
});
