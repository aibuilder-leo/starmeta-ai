import { afterEach, expect, it, vi } from 'vitest';
import { makeKnowledgeHit } from '@starmeta-ai/contracts/rd';
import type { KnowledgeSearchClient } from '../src/knowledge/agentkit';
import { removeTestDir } from './helpers';
import { issuer, openPair } from './p1-pair';

const envName = 'STARMATE_KNOWLEDGE_BINDINGS';
afterEach(() => { vi.unstubAllEnvs(); });

async function prepare(knowledgeClient?: KnowledgeSearchClient) {
  const { server, dir, signIn } = openPair(undefined, knowledgeClient ? { knowledgeClient } : undefined);
  const close = async () => { await server.release(); removeTestDir(dir); };
  try {
    await server.ready;
    const owner = await signIn('alice');
    const registered = await owner.write('POST', '/projects', { requestId: 'knowledge-project', name: '知识项目',
      repoPath: server.cp.store.mustProject('prj_demo').repo_path, codeHostKind: 'fake', firstOwner: { issuer, sub: 'alice' } }, 'register');
    expect(registered.statusCode).toBe(201);
    const id = registered.json().project.id as string;
    const project = '/projects/' + id;
    const url = project + '/knowledge';
    const binding = { expectedVersion: (await owner.read('/projects')).json().projects[0].version, knowledgeBaseId: 'kb.demo', enabled: true, acknowledgeExternalContent: true };
    return { close, server, signIn, owner, id, project, url, binding };
  } catch (error) { await close(); throw error; }
}

it('denies enterprise knowledge activation when a project lacks a grant or the server has no search provider', async () => {
  const { close, owner, id, url, binding } = await prepare();
  try {
    for (const raw of ['', 'malformed', '{"*":"kb.demo"}', '{"prj_demo":"kb.demo"}']) {
      vi.stubEnv(envName, raw);
      expect((await owner.write('POST', url, binding, 'enable')).statusCode).toBe(403);
    }
    vi.stubEnv(envName, JSON.stringify({ [id]: binding.knowledgeBaseId }));
    expect((await owner.read('/overview')).json().projects[0].knowledgeAccess).toEqual({
      knowledgeBaseId: binding.knowledgeBaseId, configured: false, revoked: false,
    });
    expect((await owner.write('POST', url, binding, 'enable')).statusCode).toBe(409);
  } finally { await close(); }
});

it('scopes knowledge grants to a project owner and checks revocation on requests, snapshots and new tasks', async () => {
  const hit = makeKnowledgeHit({ knowledgeBaseId: 'kb.demo', documentId: 'doc', chunkId: 'chunk', title: '规范', text: '示例约定' });
  const search = vi.fn(async () => ({ ok: true as const, hits: [hit] }));
  const { close, server, signIn, owner, id, project, url, binding } = await prepare({ id: 'agentkit-http', configured: true, search });
  try {
    const member = await signIn('bob');
    const stranger = await signIn('mallory');
    const roster = (await owner.read(project + '/members')).json();
    expect((await owner.write('PUT', project + '/members/' + member.userId,
      { role: 'approver', expectedVersion: roster.version }, 'add-reviewer')).statusCode).toBe(200);
    const grants = JSON.stringify({ [id]: binding.knowledgeBaseId, prj_demo: 'kb.other' });
    vi.stubEnv(envName, grants);
    const overview = await owner.read('/overview');
    expect(overview.json().projects[0].knowledgeAccess).toEqual({ configured: true, knowledgeBaseId: 'kb.demo', revoked: false });
    expect(overview.body).not.toContain('kb.other');
    expect((await member.read('/overview')).json().projects[0]).not.toHaveProperty('knowledgeAccess');
    expect((await member.write('POST', url, binding, 'enable')).statusCode).toBe(403);
    expect((await stranger.write('POST', url, binding, 'enable')).statusCode).toBe(404);
    expect((await owner.write('POST', url, { ...binding, knowledgeBaseId: 'kb.other' }, 'enable')).statusCode).toBe(403);
    expect((await owner.write('POST', url, { ...binding, acknowledgeExternalContent: undefined }, 'enable')).statusCode).toBe(409);
    expect(search).not.toHaveBeenCalled();
    const enabled = await owner.write('POST', url, binding, 'enable');
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(enabled.json().project.knowledge.enabled).toBe(true);
    expect((await owner.write('POST', url, binding, 'enable')).json()).toEqual(enabled.json());
    expect((await owner.write('POST', url, binding, 'stale')).statusCode).toBe(409);
    expect(server.cp.store.database.get("SELECT COUNT(*) AS n FROM audit_log WHERE action='project.knowledge' AND actor_subject_id=? AND project_id=?",
      owner.userId, id)).toEqual({ n: 1 });
    const hire = await owner.write('POST', '/employees', { name: '研发同事', requestId: 'hire-knowledge', responsibility: '修复',
      skills: ['code'], projectIds: [id], templateId: 'fullstack-engineer' }, 'hire');
    expect(hire.statusCode).toBe(201);
    const config = await owner.write('POST', project + '/config', { expectedVersion: enabled.json().project.version,
      commands: [{ id: 'test-1', kind: 'test', command: 'node test/check.mjs', cwd: '.', required: true, resultFormat: 'starmate' }] }, 'config');
    expect(config.statusCode).toBe(200);
    const cloud = await owner.write('POST', project + '/cloud', { expectedVersion: config.json().projects[0].version, allowed: true, acknowledgeUpload: true }, 'cloud');
    expect(cloud.statusCode).toBe(200);
    const start = (requestId: string) => owner.write('POST', '/sessions', { requestId, goal: '修复健康检查【需要澄清】',
      projectId: id, workKind: 'code', runnerPref: 'auto' }, requestId);
    const task = await start('with-knowledge');
    expect(task.statusCode, task.body).toBe(202);
    const path = '/sessions/' + task.json().task.id;
    expect(search).toHaveBeenCalledOnce();
    expect((await owner.read(path)).json().session.knowledge).toMatchObject({ status: 'ready', hits: [hit] });
    vi.stubEnv(envName, '{}');
    const revoked = (await owner.read('/overview')).json().projects[0];
    expect(revoked.knowledge).toBeNull();
    expect(revoked.knowledgeAccess.revoked).toBe(true);
    expect((await owner.read(path)).json().session.knowledge).toBeNull();
    expect((await owner.write('POST', url, binding, 'enable')).statusCode).toBe(403);
    const next = await start('after-revocation');
    expect(next.statusCode, next.body).toBe(202);
    expect(server.cp.store.knowledgeSnapshots.forTask(next.json().task.id)?.snapshot.status).toBe('not_configured');
    expect(search).toHaveBeenCalledOnce();
    const unbind = await owner.write('POST', url, { expectedVersion: revoked.version, knowledgeBaseId: null, enabled: false }, 'unbind');
    expect(unbind.statusCode).toBe(200);
    vi.stubEnv(envName, grants);
    expect((await owner.read('/overview')).json().projects[0].knowledge).toBeNull();
  } finally { await close(); }
}, 60_000);
