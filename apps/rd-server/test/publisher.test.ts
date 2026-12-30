import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ErrorCodes, RdError, classifyPublish } from '@starmeta-ai/contracts/rd';
import { FakePublisher, GitlabPublisher, type PublishRequest } from '../src/publisher';
import { publishDescription, PUBLISH_DESCRIPTION_MAX_LENGTH } from '../src/publish-description';
import { gitOk } from '../src/git';

const shaA = 'a'.repeat(40), shaB = 'b'.repeat(40);
const request = (delivery: PublishRequest['delivery']): PublishRequest => ({ taskId: 'tsk_1', publicNumber: 'T-1001', branch: 'starmate/T-1001', sha: shaA, title: '修复导出', description: '证据 A', delivery, targetBranch: 'main', repoPath: '/tmp/repo', cwd: '/tmp/repo' });
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true }); });

function gitlabFixture(options: { lostCreate?: boolean; failedCreateStatus?: number; staleSha?: boolean; closed?: boolean; loseUpdate?: boolean; lostPush?: boolean; ignorePush?: boolean } = {}) {
  const calls: string[] = [], pushes: string[] = [];
  let remoteSha: string | null = null;
  let mr: { iid: number; web_url: string; sha: string; state: string; description: string } | null = options.closed ? { iid: 7, web_url: 'https://git.example/mr/7', sha: shaA, state: 'closed', description: '已关闭' } : null;
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url), method = init?.method ?? 'GET'; calls.push(`${method} ${path}`);
    expect(init?.redirect).toBe('error');
    if (path.includes('/repository/branches/')) return new Response(JSON.stringify(remoteSha ? { commit: { id: remoteSha } } : {}), { status: remoteSha ? 200 : 404 });
    if (method === 'GET') return new Response(JSON.stringify(path.includes('?') ? mr ? [mr] : [] : mr), { status: 200 });
    const body = JSON.parse(String(init?.body)) as { description: string };
    if (method === 'POST') {
      mr = { iid: 7, web_url: 'https://git.example/mr/7', sha: options.staleSha ? shaB : remoteSha!, state: 'opened', description: body.description };
      if (options.lostCreate) { options.lostCreate = false; throw new TypeError('synthetic response lost secret-token'); }
      if (options.failedCreateStatus) return new Response('', { status: options.failedCreateStatus });
    }
    if (method === 'PUT' && mr) {
      mr.sha = options.staleSha ? shaA : remoteSha!;
      if (options.loseUpdate) { options.loseUpdate = false; return new Response('', { status: 503 }); }
      mr.description = body.description;
    }
    return new Response(JSON.stringify(mr), { status: method === 'POST' ? 201 : 200 });
  }) as typeof fetch;
  const publisher = new GitlabPublisher({ baseUrl: 'https://git.example', token: 'secret-token', projectId: '9', httpRemote: 'https://git.example/group/proj.git', fetchImpl, pushImpl: async (req) => {
    pushes.push(req.sha);
    if (!options.ignorePush) { remoteSha = req.sha; if (mr) mr.sha = remoteSha; }
    if (options.lostPush) { options.lostPush = false; throw new TypeError('synthetic push response lost'); }
  } });
  return { publisher, calls, pushes, mr: () => mr };
}

function localRepository() {
  const root = mkdtempSync(join(tmpdir(), 'starmate-publisher-test-')); roots.push(root);
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), home = join(root, 'home');
  mkdirSync(repo); mkdirSync(home);
  gitOk(repo, ['init', '-b', 'main'], home); gitOk(root, ['init', '--bare', remote], home);
  writeFileSync(join(repo, 'file.txt'), 'verified\n'); gitOk(repo, ['add', '.'], home); gitOk(repo, ['commit', '-m', 'verified'], home);
  const verified = gitOk(repo, ['rev-parse', 'HEAD'], home);
  writeFileSync(join(repo, 'file.txt'), 'unverified\n'); gitOk(repo, ['add', '.'], home); gitOk(repo, ['commit', '-m', 'later head'], home);
  const moved = gitOk(repo, ['rev-parse', 'HEAD'], home);
  return { root, repo, remote, home, verified, moved };
}

function bareRemoteReader(setup: ReturnType<typeof localRepository>) {
  return async (req: PublishRequest): Promise<string | null> => {
    const output = gitOk(setup.root, ['ls-remote', setup.remote, `refs/heads/${req.branch}`], setup.home);
    return output ? output.split(/\s+/)[0] ?? null : null;
  };
}

describe('publisher reliable delivery (AC-RD-A23/A25/A26/A33)', () => {
  it('fake stores v2 SHA on the same MR and can upgrade a pushed branch to an MR', async () => {
    const publisher = new FakePublisher();
    await publisher.publish(request('push'));
    const first = await publisher.publish(request('merge_request'));
    const second = await publisher.publish({ ...request('merge_request'), sha: shaB });
    expect(second.iid).toBe(first.iid); expect(second.iid).not.toBeNull(); expect(second.url).toBe(first.url);
    expect(publisher.get(request('push').branch)?.sha).toBe(shaB); expect(publisher.size).toBe(1); expect(first.sha).toBe(shaA);
  });

  it('updates the existing MR to v2 and never uses merge/approve/reopen operations', async () => {
    const { publisher, calls, pushes, mr } = gitlabFixture();
    const first = await publisher.publish(request('merge_request'));
    const previousReview = { iid: first.iid!, url: first.url!, sha: first.sha };
    for (const changed of [{ ...previousReview, iid: 80 }, { ...previousReview, url: 'https://other.example/mr/7' },
      { ...previousReview, sha: 'e'.repeat(40) }]) {
      await expect(publisher.publish({ ...request('merge_request'), sha: shaB, previousReview: changed })).rejects.toThrow();
    }
    expect(pushes).toEqual([shaA]);
    const second = await publisher.publish({ ...request('merge_request'), sha: shaB, description: '证据 B', previousReview });
    expect(first.iid).toBe(7); expect(second).toMatchObject({ iid: 7, sha: shaB, simulated: false });
    expect(mr()?.description).toBe('证据 B'); expect(pushes).toEqual([shaA, shaB]);
    expect(calls.filter((url) => url.startsWith('POST '))).toHaveLength(1);
    expect(calls.some((url) => /\/merge(?:\?|$)|approve|reopen/.test(url))).toBe(false);
    expect(JSON.stringify(second)).not.toContain('secret-token');
  });

  it.each(['diff', 'report'] as const)('rejects %s delivery at the publisher before any external call', async (delivery) => {
    const { publisher, calls, pushes } = gitlabFixture();
    await expect(publisher.publish(request(delivery))).rejects.toMatchObject({ code: ErrorCodes.unauthorized_action });
    expect(calls).toEqual([]); expect(pushes).toEqual([]);
  });

  it('rejects non-task branches, another task branch, short SHA, and an already aborted publication', async () => {
    const { publisher, calls, pushes } = gitlabFixture();
    for (const branch of ['main', 'starmate/T-1002']) await expect(publisher.publish({ ...request('merge_request'), branch })).rejects.toMatchObject({ code: ErrorCodes.unauthorized_action });
    await expect(publisher.publish({ ...request('push'), sha: 'HEAD' })).rejects.toMatchObject({ code: ErrorCodes.validation });
    await expect(publisher.publish({ ...request('push'), signal: AbortSignal.abort() })).rejects.toMatchObject({ code: ErrorCodes.fenced });
    expect(calls).toEqual([]); expect(pushes).toEqual([]);
  });

  it('checks the live fence again after push before any MR mutation', async () => {
    let killed = false, pushed = 0;
    const calls: string[] = [];
    const publisher = new GitlabPublisher({ baseUrl: 'https://git.example', projectId: '9', token: 'secret-token', httpRemote: 'https://git.example/repo.git', pushImpl: async () => { pushed++; killed = true; }, readRemoteSha: async () => pushed ? shaA : null, fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => { calls.push(init?.method ?? 'GET'); return new Response('[]'); }) as typeof fetch });
    await expect(publisher.publish({ ...request('merge_request'), guard: () => { if (killed) throw new RdError(ErrorCodes.fenced, 'synthetic stop'); } })).rejects.toMatchObject({ code: ErrorCodes.fenced });
    expect(pushed).toBe(1); expect(calls).toEqual(['GET']);
  });

  it.each([{ lostCreate: true }, { failedCreateStatus: 503 }])('reconciles a lost/unknown POST response without creating a duplicate MR (%j)', async (options) => {
    const { publisher, calls } = gitlabFixture(options);
    const result = await publisher.publish(request('merge_request'));
    expect(result).toMatchObject({ iid: 7, sha: shaA });
    expect(calls.filter((call) => call.startsWith('POST '))).toHaveLength(1);
    expect(calls.filter((call) => call.startsWith('GET ') && call.includes('/merge_requests?'))).toHaveLength(2);
  });

  it('keeps an unknown result when remote SHA or delivery description cannot be confirmed', async () => {
    const stale = gitlabFixture({ staleSha: true });
    await expect(stale.publisher.publish(request('merge_request'))).rejects.toMatchObject({ details: { outcome: 'unknown' } });
    const update = gitlabFixture({ loseUpdate: true });
    await update.publisher.publish(request('merge_request'));
    await expect(update.publisher.publish({ ...request('merge_request'), sha: shaB, description: '证据 B' })).rejects.toMatchObject({ details: { outcome: 'unknown', operation: 'update_mr' } });
    expect(update.mr()?.description).toBe('证据 A');
  });

  it('reads back an unknown push before retrying and skips a second push when the exact SHA is already remote', async () => {
    const { publisher, pushes, calls } = gitlabFixture({ lostPush: true });
    await expect(publisher.publish(request('merge_request'))).rejects.toMatchObject({ details: { outcome: 'unknown', operation: 'push' } });
    const result = await publisher.publish(request('merge_request'));
    expect(result).toMatchObject({ sha: shaA, iid: 7 });
    expect(pushes).toEqual([shaA]);
    expect(calls.filter((call) => call.includes('/repository/branches/'))).toHaveLength(2);
  });

  it('requires branch readback to match after a nominally successful push', async () => {
    const { publisher, calls } = gitlabFixture({ ignorePush: true });
    await expect(publisher.publish(request('merge_request'))).rejects.toMatchObject({ details: { outcome: 'unknown', operation: 'verify_push' } });
    expect(calls.filter((call) => call.startsWith('POST '))).toHaveLength(0);
  });

  it('does not push or reopen a manually closed MR', async () => {
    const { publisher, pushes, calls } = gitlabFixture({ closed: true });
    await expect(publisher.publish(request('merge_request'))).rejects.toThrow('已关闭或合并');
    expect(pushes).toEqual([]); expect(calls.every((call) => call.startsWith('GET '))).toBe(true);
  });

  it('pushes the exact verified SHA to a local bare remote even when HEAD moved, without executing source hooks', async () => {
    const setup = localRepository();
    const marker = join(setup.root, 'hook-ran');
    writeFileSync(join(setup.repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch '${marker.replaceAll("'", "'\\''")}'\nexit 1\n`, { mode: 0o700 });
    const publisher = new GitlabPublisher({ baseUrl: 'https://unused.invalid', token: 'synthetic-token', projectId: '9', httpRemote: setup.remote, readRemoteSha: bareRemoteReader(setup) });
    const result = await publisher.publish({ ...request('push'), sha: setup.verified, cwd: setup.repo, repoPath: setup.repo });
    expect(result.sha).toBe(setup.verified);
    expect(gitOk(setup.root, ['--git-dir', setup.remote, 'rev-parse', 'refs/heads/starmate/T-1001'], setup.home)).toBe(setup.verified);
    expect(gitOk(setup.repo, ['rev-parse', 'HEAD'], setup.home)).toBe(setup.moved);
    expect(existsSync(marker)).toBe(false);
  });

  it('cancels a running git process group and retains an unknown push outcome', async () => {
    const setup = localRepository(), marker = join(setup.root, 'receive-started');
    writeFileSync(join(setup.remote, 'hooks', 'pre-receive'), `#!/bin/sh\ntouch '${marker.replaceAll("'", "'\\''")}'\nsleep 10\n`, { mode: 0o700 });
    const controller = new AbortController();
    const publisher = new GitlabPublisher({ baseUrl: 'https://unused.invalid', token: 'synthetic-token', projectId: '9', httpRemote: setup.remote, pushTimeoutMs: 3_000, readRemoteSha: bareRemoteReader(setup) });
    const promise = publisher.publish({ ...request('push'), sha: setup.verified, cwd: setup.repo, repoPath: setup.repo, signal: controller.signal });
    const assertion = expect(promise).rejects.toMatchObject({ code: ErrorCodes.fenced, details: { outcome: 'unknown', operation: 'push' } });
    const deadline = Date.now() + 2_000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(existsSync(marker)).toBe(true);
    controller.abort(); await assertion;
  });
});

interface ReadRemoteMr { iid: number; web_url: string; sha?: string; state?: string; description?: string; source_branch?: string; target_branch?: string }

const readMr = (overrides: Partial<ReadRemoteMr> & { iid: number }): ReadRemoteMr => ({ web_url: `https://git.example/mr/${overrides.iid}`, ...overrides });

/** Read-only GitLab fixture: serves the branch SHA endpoint and the MR list, and records every request. */
function readFixture(options: { remoteSha?: string | null; mrs?: ReadRemoteMr[]; branchStatus?: number; listStatus?: number; listBody?: string; throwOnList?: boolean } = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${String(url)}`);
    expect(method).toBe('GET'); expect(init?.redirect).toBe('error');
    if (String(url).includes('/repository/branches/')) {
      const status = options.branchStatus ?? (options.remoteSha ? 200 : 404);
      return new Response(JSON.stringify(options.remoteSha ? { commit: { id: options.remoteSha } } : {}), { status });
    }
    if (options.throwOnList) throw new TypeError('synthetic network failure');
    const status = options.listStatus ?? 200;
    return status === 200
      ? new Response(options.listBody ?? JSON.stringify(options.mrs ?? []), { status })
      : new Response('', { status });
  }) as typeof fetch;
  const publisher = new GitlabPublisher({ baseUrl: 'https://git.example', token: 'secret-token', projectId: '9', httpRemote: 'https://git.example/group/proj.git', fetchImpl });
  return { publisher, calls };
}

describe('publisher R2 inspection and fake fault injection', () => {
  it('inspect reports an absent branch and MR using GET only', async () => {
    const { publisher, calls } = readFixture();
    await expect(publisher.inspect(request('merge_request'))).resolves.toEqual({ branchSha: null, mr: null, multipleOpenMrs: false });
    expect(calls.every((call) => call.startsWith('GET '))).toBe(true);
    expect(calls.some((call) => call.includes('/merge_requests?state=all'))).toBe(true);
    expect(calls.some((call) => call.includes('/repository/branches/'))).toBe(true);
  });

  it('inspect maps the pushed branch and the task MR after a real publish', async () => {
    const { publisher, calls } = gitlabFixture();
    await publisher.publish(request('push'));
    const beforePublishCalls = calls.length;
    await expect(publisher.inspect(request('merge_request'))).resolves.toEqual({ branchSha: shaA, mr: null, multipleOpenMrs: false });
    expect(calls.slice(beforePublishCalls).every((call) => call.startsWith('GET '))).toBe(true);
    await publisher.publish(request('merge_request'));
    const beforeMrCalls = calls.length;
    await expect(publisher.inspect(request('merge_request'))).resolves.toEqual({
      branchSha: shaA, multipleOpenMrs: false,
      mr: { iid: 7, url: 'https://git.example/mr/7', sha: shaA, description: '证据 A', state: 'opened' },
    });
    expect(calls.slice(beforeMrCalls).every((call) => call.startsWith('GET '))).toBe(true);
  });

  it('inspect maps a closed task MR instead of throwing like publish does', async () => {
    const { publisher, calls } = gitlabFixture({ closed: true });
    await expect(publisher.inspect(request('merge_request'))).resolves.toEqual({
      branchSha: null, multipleOpenMrs: false,
      mr: { iid: 7, url: 'https://git.example/mr/7', sha: shaA, description: '已关闭', state: 'closed' },
    });
    expect(calls.every((call) => call.startsWith('GET '))).toBe(true);
  });

  it('inspect reports multiple open MRs and prefers an open MR over a closed one', async () => {
    const mixed = readFixture({ remoteSha: shaB, mrs: [readMr({ iid: 7, state: 'closed', sha: shaA, description: 'old' }), readMr({ iid: 8, state: 'opened', sha: shaB, description: 'new' })] });
    await expect(mixed.publisher.inspect(request('merge_request'))).resolves.toEqual({
      branchSha: shaB, multipleOpenMrs: false,
      mr: { iid: 8, url: 'https://git.example/mr/8', sha: shaB, description: 'new', state: 'opened' },
    });
    const multiple = readFixture({ remoteSha: shaB, mrs: [readMr({ iid: 8, state: 'opened', sha: shaB }), readMr({ iid: 9, state: 'opened', sha: shaB })] });
    await expect(multiple.publisher.inspect(request('merge_request'))).resolves.toMatchObject({ multipleOpenMrs: true, mr: { iid: 8 } });
  });

  it('inspect defaults an omitted GitLab MR state to opened and nulls absent MR fields', async () => {
    const { publisher } = readFixture({ remoteSha: shaA, mrs: [readMr({ iid: 5, description: 'x' })] });
    await expect(publisher.inspect(request('merge_request'))).resolves.toEqual({
      branchSha: shaA, multipleOpenMrs: false,
      mr: { iid: 5, url: 'https://git.example/mr/5', sha: null, description: 'x', state: 'opened' },
    });
  });

  it.each([
    { case: 'branch read 500', options: { branchStatus: 500 } },
    { case: 'MR list 500', options: { listStatus: 500 } },
    { case: 'invalid MR list payload', options: { listBody: '{"not":"a list"}' } },
    { case: 'invalid MR entry', options: { listBody: JSON.stringify([{ iid: 0, web_url: 'https://git.example/mr/0' }]) } },
    { case: 'network failure', options: { throwOnList: true } },
  ])('inspect throws an unknown inspect outcome on $case', async ({ options }) => {
    const { publisher, calls } = readFixture(options);
    await expect(publisher.inspect(request('merge_request'))).rejects.toMatchObject({ code: ErrorCodes.conflict, details: { outcome: 'unknown', operation: 'inspect' } });
    expect(calls.every((call) => call.startsWith('GET '))).toBe(true);
  });

  it('fake inspect reflects the absent, pushed, and MR states it records', async () => {
    const publisher = new FakePublisher();
    await expect(publisher.inspect(request('push'))).resolves.toEqual({ branchSha: null, mr: null, multipleOpenMrs: false });
    await publisher.publish(request('push'));
    await expect(publisher.inspect(request('merge_request'))).resolves.toEqual({ branchSha: shaA, mr: null, multipleOpenMrs: false });
    const result = await publisher.publish(request('merge_request'));
    const observed = await publisher.inspect(request('merge_request'));
    expect(observed).toMatchObject({ branchSha: shaA, multipleOpenMrs: false });
    expect(observed.mr).toEqual({ iid: result.iid, url: result.url, sha: shaA, description: '证据 A', state: 'opened' });
  });

  it('failNext unknown_before_push mutates nothing and lets the retry publish normally', async () => {
    const publisher = new FakePublisher();
    publisher.failNext('unknown_before_push');
    await expect(publisher.publish(request('push'))).rejects.toMatchObject({ details: { outcome: 'unknown', operation: 'push' } });
    expect(publisher.writeCalls).toBe(0);
    await expect(publisher.inspect(request('push'))).resolves.toEqual({ branchSha: null, mr: null, multipleOpenMrs: false });
    await expect(publisher.publish(request('push'))).resolves.toMatchObject({ sha: shaA, pushed: true });
    expect(publisher.writeCalls).toBe(1);
    await expect(publisher.inspect(request('push'))).resolves.toMatchObject({ branchSha: shaA });
  });

  it('failNext unknown_after_push keeps the branch write and is one-shot', async () => {
    const publisher = new FakePublisher();
    publisher.failNext('unknown_after_push');
    await expect(publisher.publish(request('push'))).rejects.toMatchObject({ details: { outcome: 'unknown', operation: 'push' } });
    expect(publisher.writeCalls).toBe(1);
    await expect(publisher.inspect(request('push'))).resolves.toEqual({ branchSha: shaA, mr: null, multipleOpenMrs: false });
    // The retried SHA is already remote, so the fake must not count another push.
    await expect(publisher.publish(request('push'))).resolves.toMatchObject({ sha: shaA });
    expect(publisher.writeCalls).toBe(1);
  });

  it('failNext unknown_after_mr leaves the description unapplied so reconcile observes a partial publish', async () => {
    const publisher = new FakePublisher();
    publisher.failNext('unknown_after_mr');
    await expect(publisher.publish(request('merge_request'))).rejects.toMatchObject({ details: { outcome: 'unknown', operation: 'create_mr' } });
    expect(publisher.writeCalls).toBe(2);
    const observed = await publisher.inspect(request('merge_request'));
    expect(observed).toMatchObject({ branchSha: shaA, mr: { sha: shaA, description: null, state: 'opened' } });
    expect(classifyPublish({ delivery: 'merge_request', expectedSha: shaA, expectedDescription: '证据 A', priorShas: [], observed })).toBe('partial');
    // The retry only updates the MR; the branch SHA already matches.
    await expect(publisher.publish(request('merge_request'))).resolves.toMatchObject({ sha: shaA });
    expect(publisher.writeCalls).toBe(3);
    const confirmed = await publisher.inspect(request('merge_request'));
    expect(confirmed.mr?.description).toBe('证据 A');
    expect(classifyPublish({ delivery: 'merge_request', expectedSha: shaA, expectedDescription: '证据 A', priorShas: [], observed: confirmed })).toBe('published');
  });

  it('failNext unknown_after_mr keeps the previous description across a rework', async () => {
    const publisher = new FakePublisher();
    await publisher.publish(request('merge_request'));
    expect(publisher.writeCalls).toBe(2);
    publisher.failNext('unknown_after_mr');
    await expect(publisher.publish({ ...request('merge_request'), sha: shaB, description: '证据 B' })).rejects.toMatchObject({ details: { outcome: 'unknown', operation: 'update_mr' } });
    const observed = await publisher.inspect(request('merge_request'));
    expect(observed).toMatchObject({ branchSha: shaB, mr: { sha: shaB, description: '证据 A', state: 'opened' } });
    expect(classifyPublish({ delivery: 'merge_request', expectedSha: shaB, expectedDescription: '证据 B', priorShas: [shaA], observed })).toBe('partial');
    await publisher.publish({ ...request('merge_request'), sha: shaB, description: '证据 B' });
    expect(publisher.writeCalls).toBe(5);
    await expect(publisher.inspect(request('merge_request'))).resolves.toMatchObject({ mr: { sha: shaB, description: '证据 B' } });
  });

  it('does not consume an injected failure on a request rejected before publishing', async () => {
    const publisher = new FakePublisher();
    publisher.failNext('unknown_before_push');
    await expect(publisher.publish(request('diff'))).rejects.toMatchObject({ code: ErrorCodes.unauthorized_action });
    await expect(publisher.publish(request('push'))).rejects.toMatchObject({ details: { outcome: 'unknown' } });
    expect(publisher.writeCalls).toBe(0);
  });

  it('setRemoteBranch simulates another writer without counting a local write', async () => {
    const publisher = new FakePublisher();
    publisher.setRemoteBranch(request('push').branch, shaB);
    expect(publisher.writeCalls).toBe(0);
    const observed = await publisher.inspect(request('push'));
    expect(observed).toEqual({ branchSha: shaB, mr: null, multipleOpenMrs: false });
    expect(classifyPublish({ delivery: 'push', expectedSha: shaA, expectedDescription: '证据 A', priorShas: [], observed })).toBe('conflict');
  });

  it('writeCalls counts only actual remote mutations', async () => {
    const publisher = new FakePublisher();
    await expect(publisher.publish(request('diff'))).rejects.toMatchObject({ code: ErrorCodes.unauthorized_action });
    expect(publisher.writeCalls).toBe(0);
    await publisher.publish(request('push'));
    expect(publisher.writeCalls).toBe(1);
    await publisher.publish(request('push'));
    expect(publisher.writeCalls).toBe(1);
    await publisher.publish(request('merge_request'));
    expect(publisher.writeCalls).toBe(2);
    await publisher.publish(request('merge_request'));
    expect(publisher.writeCalls).toBe(2);
    await publisher.publish({ ...request('merge_request'), sha: shaB, description: '证据 B' });
    expect(publisher.writeCalls).toBe(4);
  });
});

describe('platform-generated MR description (v2-lite §7 / §9.2)', () => {
  const evidence = {
    publicNumber: 'T-1001',
    planHash: 'f'.repeat(64),
    baseSha: shaA,
    commitSha: shaB,
    rangeCheck: 'pass',
    passed: true,
    testsJson: JSON.stringify([
      { commandId: 'test-1', cmd: 'node test/check.mjs', status: 'pass', exitCode: 0, passed: 12, failed: 0, unknown: 0, log: { text: 'SYNTHETIC_LOG_TEXT' } },
      { commandId: 'test-2', cmd: 'node test/other.mjs', status: 'unknown', exitCode: null, passed: 0, failed: 0, unknown: 1 },
    ]),
    checksJson: JSON.stringify([
      { text: '改动不超出允许路径', result: 'pass', basis: 'range' },
      { text: '需要人工核对的验收项', result: 'unverified', basis: 'no mapping' },
    ]),
    evidenceId: 'evd_synthetic_1',
  };

  it('includes session, plan, base/commit SHA, range check, command results and unverified items', () => {
    const description = publishDescription(evidence);
    expect(description.split('\n')[0]).toMatch(/平台检查通过.*1 项.*人工核对/);
    expect(description.indexOf('需要人工核对的验收项')).toBeLessThan(description.indexOf('node test/check.mjs'));
    expect(description.indexOf('node test/check.mjs')).toBeLessThan(description.indexOf(evidence.planHash));
    expect(description).toContain('会话：T-1001');
    expect(description).toContain(`计划：${evidence.planHash}`);
    expect(description).toContain(`基线：${evidence.baseSha}`);
    expect(description).toContain(`候选：${evidence.commitSha}`);
    expect(description).toContain('验证：通过（范围检查=pass）');
    expect(description).toContain('- 检查 1：node test/check.mjs → pass（exit 0）');
    expect(description).toContain('- 检查 2：node test/other.mjs → unknown（exit n/a）');
    expect(description).toContain('未验证：需要人工核对的验收项');
    expect(description).toContain('证据：evd_synthetic_1');
  });

  it('does not present simulated results as completed checks or bury omitted manual work', () => {
    const checks = Array.from({length:14}, (_, i) => ({ text:'检查事项 ' + i, result: 'unverified' }));
    const text = publishDescription({ ...evidence, checksJson: JSON.stringify(checks),
      testsJson: JSON.stringify([{cmd:'npm test', status:'pass', exitCode:0, simulated:true}]) });
    expect(text.split('\n')[0]).toMatch(/模拟.*14 项/);
    expect(text).not.toContain('平台检查通过');
    expect(text).toContain('其余待核对项');
    expect(text).toContain('检查事项 0');
    expect(text).toContain(evidence.evidenceId);
  });

  it('never includes evidence log text, model-like free text or control characters', () => {
    const description = publishDescription(evidence);
    expect(description).not.toContain('SYNTHETIC_LOG_TEXT');
    expect(description).not.toContain('SYNTHETIC_CANARY');
    const injected = publishDescription({
      ...evidence,
      testsJson: JSON.stringify([{ cmd: 'node test.mjs\u0000\u001b[31mred\nsecond line', status: 'pass', exitCode: 0 }]),
    });
    expect(injected).not.toContain('\u0000');
    expect(injected).not.toContain('\u001b');
    expect(injected).not.toMatch(/检查 1：.*\n.*second line/);
  });

  it('is deterministic for the same evidence so R2 reconciliation can compare descriptions', () => {
    expect(publishDescription(evidence)).toBe(publishDescription({ ...evidence }));
    expect(publishDescription({ ...evidence, commitSha: shaA })).not.toBe(publishDescription(evidence));
  });

  it('degrades safely on malformed evidence JSON and still publishes identifiers', () => {
    const description = publishDescription({ ...evidence, testsJson: '{"not":"a list"}', checksJson: 'not json' });
    expect(description).toContain(`候选：${evidence.commitSha}`);
    expect(description).toContain('证据：evd_synthetic_1');
    expect(description).not.toContain('检查 1');
  });

  it(`caps the description at ${PUBLISH_DESCRIPTION_MAX_LENGTH} characters and keeps the footer`, () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ cmd: `node test/${index}.mjs`, status: 'pass', exitCode: 0 }));
    const long = publishDescription({ ...evidence, testsJson: JSON.stringify(many) });
    expect(long.length).toBeLessThanOrEqual(PUBLISH_DESCRIPTION_MAX_LENGTH);
    expect(long).toContain(`候选：${shaB}`);
    expect(long).toContain('证据：evd_synthetic_1');
    expect(long.split('\n').filter((line) => line.startsWith('- 检查 ')).length).toBeLessThan(40);
  });
});
