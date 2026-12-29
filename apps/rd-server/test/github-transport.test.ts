import { afterEach, expect, it } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gitOk } from '../src/git';
import { checkoutGithub, githubRead } from '../src/repositories/github-transport';

const clean: string[] = [];
afterEach(() => {
  for (const p of clean.splice(0)) rmSync(p, { force: true, recursive: true });
});
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'cache-check-'));
  clean.push(home);
  const remote = join(home, 'upstream');
  const root = join(home, 'cache');
  gitOk(home, ['init', '-b', 'main', remote], home);
  function commit(value: string) {
    writeFileSync(join(remote, 'a'), value);
    gitOk(remote, ['add', 'a'], home);
    gitOk(remote, ['commit', '-m', value], home);
    return gitOk(remote, ['rev-parse', 'HEAD'], home);
  }
  commit('one');
  const sha = commit('two');
  return {
    commit,
    opts: {
      home,
      root,
      actor: 'me',
      repositoryId: '12',
      branch: 'main',
      remote,
      destination: join(home, 'source'),
      sha,
      authorization: 'Authorization: Basic fixture',
    },
  };
}
it('copies complete history, reuses only the approved tip and keeps the project independent of cache eviction', async () => {
  const { commit, opts } = fixture();
  const { home, remote, root, destination } = opts;
  expect(await checkoutGithub(opts)).toBe('fetched');
  const second = join(home, 'second');
  renameSync(remote, remote + '-offline');
  expect(await checkoutGithub({ ...opts, destination: second })).toBe('hit');
  await expect(checkoutGithub({ ...opts, actor: 'someone-else', destination: join(home, 'third') })).rejects.toThrow();
  await expect(
    checkoutGithub({
      ...opts,
      destination: join(home, 'revoked'),
      guard() {
        throw Error('revoked');
      },
    })
  ).rejects.toThrow();
  renameSync(remote + '-offline', remote);
  const next = commit('three');
  expect(await checkoutGithub({ ...opts, sha: next, destination: join(home, 'latest') })).toBe('fetched');
  for (const path of readdirSync(root)) {
    const conf = readFileSync(join(root, path, 'config'), 'utf8');
    expect(conf).not.toContain('Authorization');
    expect(conf).not.toContain(remote);
  }
  rmSync(root, { recursive: true });
  for (const dir of [destination, second]) {
    expect(existsSync(join(dir, 'objects/info/alternates'))).toBe(false);
    expect(gitOk(dir, ['rev-list', '--count', 'HEAD'], home)).toBe('2');
    expect(gitOk(dir, ['remote', 'get-url', 'origin'], home)).toBe(remote);
    gitOk(dir, ['fsck', '--full'], home);
  }
});
it('retries a transient Git failure, stops on denial and never publishes an unfinished result', async () => {
  const { opts } = fixture();
  const codes = [503, 403, 200];
  const server = createServer((_req, res) => {
    res.writeHead(codes.shift()!);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('no listener');
    await expect(
      checkoutGithub({ ...opts, remote: 'http://127.0.0.1:' + addr.port + '/repo.git' })
    ).rejects.toMatchObject({ code: 'unauthorized_action' });
    expect(codes).toEqual([200]);
    expect(existsSync(opts.destination)).toBe(false);
  } finally {
    server.close();
  }
});
it('does not fall back to an old commit or a partial cache after a mismatch', async () => {
  const { opts } = fixture();
  await expect(checkoutGithub({ ...opts, sha: 'a'.repeat(40) })).rejects.toMatchObject({ code: 'conflict' });
  expect(existsSync(opts.destination)).toBe(false);
});
it('only retries transient API reads and respects throttling', async () => {
  const codes = [502, 200, 429, 401];
  const get = () =>
    githubRead(async () => new Response('', { status: codes.shift() }), 'https://api.github.com/user', {});
  expect((await get()).status).toBe(200);
  expect((await get()).status).toBe(429);
  expect((await get()).status).toBe(401);
});

it('ranks routes by response time and only reuses recently rotated DNS answers after a fresh check', async () => {
  const { endpoints } = await import(new URL('../../../deploy/github-egress.mjs', import.meta.url).href);
  let now = 1;
  const slow = '192.0.2.1',
    fast = '192.0.2.2';
  let answers = [slow, fast];
  const probes: string[] = [];
  let stalled = false;
  const pool = endpoints(
    'github.com',
    async () => answers.map((address) => ({ address, ttl: 30 })),
    async (_host: string, ip: string) => {
      probes.push(ip);
      return ip === fast ? (stalled ? Infinity : 30) : 550;
    },
    () => now
  );
  expect(await pool.candidates()).toEqual([fast, slow]);
  pool.failed(fast);
  expect(await pool.candidates()).toEqual([slow]);
  now += 21000;
  expect(await pool.candidates()).toEqual([fast, slow]);
  answers = [slow];
  now += 10000;
  probes.length = 0;
  expect(await pool.candidates()).toEqual([fast, slow]);
  expect(probes).toContain(fast);
  stalled = true;
  expect(await pool.candidates()).toEqual([slow]);
  now += 300000;
  probes.length = 0;
  expect(await pool.candidates()).toEqual([slow]);
  expect(probes).not.toContain(fast);
});

it('checks the sole route again when the first probe fails', async () => {
  const { endpoints } = await import(new URL('../../../deploy/github-egress.mjs', import.meta.url).href);
  const costs = [Infinity, 42];
  const pool = endpoints('github.com', async () => [{ address: '192.0.2.1', ttl: 20 }], async () => costs.shift());
  expect(await pool.candidates()).toEqual([]);
  expect(await pool.candidates()).toEqual(['192.0.2.1']);
});

it('waits for Git DNS rotation before giving up, without delaying the API or a closed connection', async () => {
  const { endpoints } = await import(new URL('../../../deploy/github-egress.mjs', import.meta.url).href);
  let now = 1;
  const lookup = async () => [{ address: now >= 12000 ? '192.0.2.2' : '192.0.2.1', ttl: 10 }];
  const measure = async (_host: string, ip: string) => (ip === '192.0.2.1' ? Infinity : 80);
  const pause = async (ms: number) => { now += ms; };
  const git = endpoints('github.com', lookup, measure, () => now);
  const api = endpoints('api.github.com', lookup, measure, () => now);
  expect(await api.ready(() => false, pause)).toEqual([]);
  expect(await git.ready(() => true, pause)).toEqual([]);
  expect(now).toBe(1);
  expect(await git.ready(() => false, pause)).toEqual(['192.0.2.2']);
});
