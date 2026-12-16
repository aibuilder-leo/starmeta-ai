import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openDatabase } from '../src/db';
import type { PublishRequest } from '../src/publisher';
import { RepositoryConnections, repositoryOptionsFromEnv } from '../src/repositories/connections';
import { githubConnectorActor } from '../src/repositories/github-connector';
import { readGithubDeliveryBinding } from '../src/repositories/github-delivery';

const origin = 'https://workbench.example.test';
const projectId = 'prj_delivery';
const repository = 'acme/example';
const remote = 'https://github.com/acme/example.git';
const work: PublishRequest = {
  taskId: 'tsk_example', publicNumber: 'T-1234', branch: 'starmate/T-1234', sha: 'a'.repeat(40),
  title: '订单金额', description: '测试通过', targetBranch: 'main', delivery: 'merge_request',
  repoPath: '/local/managed-checkout', cwd: '/local/private-workspace',
};

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const release of cleanup.splice(0).reverse()) release();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-gh-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\rd-gh-' + randomUUID() : join(dir, 'gh.sock');
  const config = { projectId, repository, socketPath };
  const file = join(dir, 'delivery.json');
  writeFileSync(file, JSON.stringify(config));
  const env = { STARMATE_GITHUB_DELIVERY_FILE: file };
  const db = openDatabase(':memory:');
  cleanup.push(() => db.raw.close());
  const options = repositoryOptionsFromEnv(env, dir, origin, false);
  const connections = new RepositoryConnections(db, dir, options);
  return { file, dir, db, env, options, config, connections, socketPath };
}

it('accepts only an explicit, credential-free operator file in enterprise mode', () => {
  const { config, env, dir, file, options } = fixture();
  expect(options.delivery).toEqual(config);
  expect(repositoryOptionsFromEnv({}, dir, origin, false).delivery).toBeUndefined();
  expect(repositoryOptionsFromEnv(env, dir, origin, true).delivery).toBeUndefined();
  expect(() => readGithubDeliveryBinding('relative.json')).toThrow('绝对路径');
  for (const change of [
    { projectId: ' ' }, { repository: '../outside' }, { repository: 'acme/..' }, { repository: remote },
    { socketPath: 'relative.sock' }, { socketPath: '/tmp/invalid\0name' }, { socketPath: '/' + 'x'.repeat(103) },
    { token: 'not-allowed' }, { headers: { authorization: 'not-allowed' } },
  ]) {
    writeFileSync(file, JSON.stringify({ ...config, ...change }));
    expect(() => repositoryOptionsFromEnv(env, dir, origin, false)).toThrow();
  }
  writeFileSync(file, '{');
  expect(() => readGithubDeliveryBinding(file)).toThrow();
});

it('scopes delivery to one project and checkout without granting lookup or overriding existing connections', () => {
  const { db, dir, options, connections } = fixture();
  const publisher = connections.githubPublisher(projectId)!;
  expect(publisher.mode).toBe('github');
  expect(publisher.matchesRepository(repository, remote)).toBe(true);
  expect(publisher.matchesRepository('acme/second', remote)).toBe(false);
  expect(publisher.matchesRepository(repository, 'https://github.com/acme/second.git')).toBe(false);
  expect(connections.githubPublisher(projectId + '_other')).toBeUndefined();
  expect(connections.githubCodeHost(projectId)).toBeUndefined();
  expect(connections.capabilities()).toMatchObject({ githubToken: false, githubApp: null });
  expect(new RepositoryConnections(db, dir, { ...options, local: true }).githubPublisher(projectId)).toBeUndefined();

  db.run(`INSERT INTO projects (id, name, display_http_url, base_branch, repo_path, test_commands_json, protected_paths_json)
    VALUES (?, 'demo', ?, 'main', ?, '[]', '[]')`, projectId, remote, dir);
  db.run(`INSERT INTO repository_connections (project_id, actor, operation_key, request_digest, source, repository, remote)
    VALUES (?, ?, 'example', 'digest', 'github-token', ?, ?)`, projectId, githubConnectorActor, repository, remote);
  expect(() => connections.githubPublisher(projectId)).toThrow('只接收事件');
  db.run("UPDATE repository_connections SET actor='personal:owner' WHERE project_id=?", projectId);
  expect(() => connections.githubPublisher(projectId)).toThrow('个人检出未授权');
});

it('fails closed when the configured socket is offline and never reports a simulated delivery', async () => {
  const { connections } = fixture();
  const publisher = connections.githubPublisher(projectId)!;
  await expect(publisher.inspect(work)).rejects.toMatchObject({ details: { outcome: 'unknown', operation: 'inspect' } });
  await expect(publisher.publish(work)).rejects.toThrow('查询已有 PR 失败');
  await expect(publisher.publish({ ...work, delivery: 'push' })).rejects.toMatchObject({
    details: { outcome: 'unknown', operation: 'read_branch' },
  });
  expect(connections.githubPublisher(projectId)?.mode).toBe('github');
});

it('uses the local broker for branch reads, verified push, PR creation, inspection and revision only', async () => {
  const { socketPath, connections } = fixture();
  const publisher = connections.githubPublisher(projectId)!;
  const { branch, taskId, title, targetBranch: base, description, sha } = work;
  const url = 'https://github.com/acme/example/pull/7';
  const pr = { number: 7, html_url: url, state: 'open', body: description, head: { ref: branch, sha }, base: { ref: base } };
  const ref = { object: { sha } };
  const responses: [number, unknown][] = [
    [200, []], [404, {}], [204, null], [200, ref], [201, pr],
    [200, ref], [200, [pr]],
    [200, [pr]], [200, ref], [200, { ...pr, body: '修订' }],
  ];
  const packets: unknown[] = [];
  const requests: { method?: string; path?: string; headerNames: string[] }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
      requests.push({ method: req.method, path: req.url, headerNames: Object.keys(req.headers) });
      packets.push(JSON.parse(body));
      const [status, reply] = responses.shift() ?? [400, {}];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(reply === null ? undefined : JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socketPath, resolve));
  try {
    vi.stubEnv('STARMATE_GITHUB_MENTION_REPLY', '1');
    vi.stubEnv('STARMATE_P1_PUBLIC_ORIGIN', origin);
    await expect(publisher.acknowledgeMention(7, repository, taskId, () => {})).rejects.toThrow('不支持');
    await expect(publisher.publish({ ...work, branch: 'main' })).rejects.toThrow();
    await expect(publisher.publish({ ...work, signal: AbortSignal.abort() })).rejects.toThrow('发布已停止');
    expect(packets).toEqual([]);
    const result = { simulated: false, pushed: true, iid: 7, url, sha };
    await expect(publisher.publish(work)).resolves.toEqual(result);
    await expect(publisher.inspect(work)).resolves.toMatchObject({ branchSha: sha, mr: { iid: 7, sha, state: 'opened' } });
    await expect(publisher.publish({ ...work, description: '修订', previousReview: { iid: 7, url, sha } })).resolves.toEqual(result);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  for (const request of requests) {
    expect(request).toMatchObject({ method: 'POST', path: '/github' });
    expect(request.headerNames.filter(name => !['content-type', 'connection', 'host', 'content-length', 'transfer-encoding'].includes(name))).toEqual([]);
  }
  const api = { projectId, repository, operation: 'api' };
  const list = { ...api, method: 'GET', path: 'pulls?state=all&head=acme%3Astarmate%2FT-1234&base=main' };
  const read = { ...api, method: 'GET', path: 'git/ref/heads/' + branch };
  expect(packets).toEqual([
    list, read, { projectId, repository, operation: 'push', taskId, branch, sha }, read,
    { ...api, method: 'POST', path: 'pulls', body: { title, head: branch, base, body: description } },
    read, list, list, read,
    { ...api, method: 'PATCH', path: 'pulls/7', body: { body: '修订' } },
  ]);
});
