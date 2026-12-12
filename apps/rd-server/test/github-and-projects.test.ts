import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openServer, publisherFromEnv } from '../src/boot';
import { GithubCodeHost, codeHostFromEnv } from '../src/codehost';
import { verifyGithubSignature } from '../src/github-inbound';
import { GithubPublisher, type PublishRequest } from '../src/publisher';
import { ensureSeedRepo } from '../src/workspace';
import { removeTestDir } from './helpers';

const SHA_A = '1'.repeat(40);
const SHA_B = '2'.repeat(40);

function basePublishReq(overrides: Partial<PublishRequest> = {}): PublishRequest {
  return {
    taskId: 'tsk_gh_1',
    publicNumber: 'T-2001',
    branch: 'starmate/T-2001',
    sha: SHA_A,
    title: 'fix: tighten url policy',
    description: 'Verified SHA 1111111',
    delivery: 'merge_request',
    targetBranch: 'main',
    repoPath: '/tmp/repo',
    cwd: '/tmp/repo',
    ...overrides,
  };
}

describe('GitHub Publisher, GithubCodeHost, Webhook & Multi-Project Management', () => {
  it('GithubPublisher enforces starmate/* branch fence, creates/updates PR, reconciles lost POST, and never calls merge', async () => {
    const calls: string[] = [];
    let pushedSha: string | null = null;
    let prRecord: { number: number; html_url: string; state: 'open' | 'closed'; body: string; head: { sha: string; ref: string }; base: { ref: string } } | null = null;
    let dropCreateResponseOnce = false;

    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : String(input);
      const method = init.method ?? 'GET';
      calls.push(`${method} ${new URL(url).pathname}`);
      if (url.includes('/git/ref/heads/')) {
        if (!pushedSha) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify({ object: { sha: pushedSha } }), { status: 200 });
      }
      if (url.includes('/pulls?state=all')) {
        return new Response(JSON.stringify(prRecord ? [prRecord] : []), { status: 200 });
      }
      if (method === 'POST' && url.endsWith('/pulls')) {
        const body = JSON.parse(String(init.body)) as { head: string; base: string; title: string; body: string };
        prRecord = {
          number: 18,
          html_url: 'https://github.com/acme/demo/pull/18',
          state: 'open',
          body: body.body,
          head: { sha: pushedSha!, ref: body.head },
          base: { ref: body.base },
        };
        if (dropCreateResponseOnce) {
          dropCreateResponseOnce = false;
          throw new Error('network_timeout_after_server_create');
        }
        return new Response(JSON.stringify(prRecord), { status: 201 });
      }
      if (method === 'PATCH' && url.endsWith('/pulls/18')) {
        const body = JSON.parse(String(init.body)) as { body: string };
        prRecord = { ...prRecord!, body: body.body, head: { ...prRecord!.head, sha: pushedSha! } };
        return new Response(JSON.stringify(prRecord), { status: 200 });
      }
      if (method === 'GET' && url.endsWith('/pulls/18')) {
        return new Response(JSON.stringify(prRecord), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const publisher = new GithubPublisher({
      token: 'ghp_synthetic_secret_token_123456',
      repo: 'acme/demo',
      httpRemote: 'https://github.com/acme/demo.git',
      fetchImpl,
      pushImpl: async (req) => { pushedSha = req.sha; },
    });

    await expect(publisher.publish(basePublishReq({ branch: 'main' }))).rejects.toThrow();

    dropCreateResponseOnce = true;
    const v1 = await publisher.publish(basePublishReq());
    expect(v1).toEqual({ simulated: false, pushed: true, iid: 18, url: 'https://github.com/acme/demo/pull/18', sha: SHA_A });

    const observed = await publisher.inspect(basePublishReq());
    expect(observed).toMatchObject({ branchSha: SHA_A, mr: { iid: 18, sha: SHA_A, state: 'opened' }, multipleOpenMrs: false });

    const previousReview = { iid: v1.iid!, url: v1.url!, sha: v1.sha };
    await expect(publisher.publish(basePublishReq({ sha: SHA_B, previousReview: { ...previousReview, iid: 19 } }))).rejects.toThrow();
    expect(pushedSha).toBe(SHA_A);
    const v2 = await publisher.publish(basePublishReq({ sha: SHA_B, description: 'Rework v2 SHA 2222222', previousReview }));
    expect(v2).toEqual({ simulated: false, pushed: true, iid: 18, url: 'https://github.com/acme/demo/pull/18', sha: SHA_B });
    expect(calls.some((c) => c.includes('/merge'))).toBe(false);
  });

  it('GithubCodeHost reads PR/diff/issues, posts idempotent line comments without duplicate notes, and checks commit reachability', async () => {
    const notes: Array<{ id: number; body: string; user: { login: string } }> = [];
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : String(input);
      const method = init.method ?? 'GET';
      if (method === 'GET' && url.endsWith('/pulls/9')) {
        return new Response(JSON.stringify({
          number: 9, title: 'Add reader policy', body: 'desc', state: 'open',
          head: { sha: SHA_A, ref: 'feat/policy' }, base: { ref: 'main' }, user: { login: 'alice' },
        }), { status: 200 });
      }
      if (method === 'GET' && url.includes('/pulls/9/files')) {
        return new Response(JSON.stringify([{ filename: 'src/a.ts', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@\n-old\n+new1\n+new2' }]), { status: 200 });
      }
      if (method === 'GET' && url.includes('/pulls/9/comments')) {
        return new Response(JSON.stringify(notes), { status: 200 });
      }
      if (method === 'POST' && url.endsWith('/pulls/9/comments')) {
        const body = JSON.parse(String(init.body)) as { body: string };
        const created = { id: notes.length + 101, body: body.body, user: { login: 'bot' } };
        notes.push(created);
        return new Response(JSON.stringify(created), { status: 201 });
      }
      if (method === 'GET' && url.includes('/compare/')) {
        return new Response(JSON.stringify({ status: 'ahead' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const host = new GithubCodeHost({ tokens: { bot: 'ghp_bot_token' }, serviceAccount: 'bot', fetchImpl });
    const pr = await host.mergeRequest('acme/demo', 9);
    expect(pr.headSha).toBe(SHA_A);
    const diff = await host.mergeRequestDiff('acme/demo', 9);
    expect(diff.files[0]).toMatchObject({ path: 'src/a.ts', additions: 2, deletions: 1 });

    const key64 = 'a'.repeat(64);
    const reviewNotes = [{ key: key64, path: 'src/a.ts', line: 2, body: `Blocking SSRF issue\n<!-- starmate:W-1:v1:${key64} -->` }];
    const invalid = { key:'b'.repeat(64), path:'README.md', line:7, body:'Outside the diff\n<!-- starmate:W-1:v1:' + 'b'.repeat(64) + ' -->' };
    await expect(host.postReview('acme/demo', 9, SHA_A, [...reviewNotes, invalid], 'bot')).rejects.toMatchObject({
      code:'validation', details:{ reason:'review_line_outside_diff' },
    });
    expect(notes).toHaveLength(0);
    const first = await host.postReview('acme/demo', 9, SHA_A, reviewNotes, 'bot');
    const second = await host.postReview('acme/demo', 9, SHA_A, reviewNotes, 'bot');
    expect(first).toEqual([{ key: key64, noteId: '101' }]);
    expect(second).toEqual([{ key: key64, noteId: '101' }]);
    expect(notes).toHaveLength(1);
    expect(await host.commitReachable('acme/demo', 'main', SHA_A)).toBe(true);
  });

  it('supports dynamic multi-project creation, conventionsText editing, env wiring, and GitHub webhook HMAC ingestion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rd-multi-prj-'));
    const extraRepo = ensureSeedRepo(join(dir, 'second-repo'));
    process.env.STARMATE_GITHUB_WEBHOOK_SECRET = 'gh-hook-secret-test';
    const opened = openServer(join(dir, 'data'), { presetEmployee: true });
    try {
      await opened.ready;
      const wired = publisherFromEnv({
        STARMATE_PUBLISHER: 'github',
        GITHUB_TOKEN: 'ghp_test',
        GITHUB_REPO: 'acme/second',
        GITHUB_HTTP_REMOTE: 'https://github.com/acme/second.git',
      });
      expect(wired.publisher.mode).toBe('github');
      expect(codeHostFromEnv({ STARMATE_PUBLISHER: 'github', GITHUB_TOKEN: 'ghp_test' })?.mode).toBe('github');

      const headers = { authorization: 'Bearer dev-session', 'content-type': 'application/json' };
      const created = await opened.app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: {
          requestId: 'req-create-prj-2',
          name: '第二业务仓库',
          repoPath: extraRepo.path,
          baseBranch: 'main',
          conventionsText: '必须保持零外部依赖单测。',
          codeHostKind: 'github',
          remoteProjectRef: 'acme/second',
        },
      });
      expect(created.statusCode).toBe(201);
      const createdBody = created.json() as { project: { id: string; version: number; conventionsText: string; remoteProjectRef: string } };
      expect(createdBody.project.conventionsText).toBe('必须保持零外部依赖单测。');
      expect(createdBody.project.remoteProjectRef).toBe('acme/second');

      // Update conventionsText with CAS
      const updated = await opened.app.inject({
        method: 'POST',
        url: `/api/projects/${createdBody.project.id}/config`,
        headers: { ...headers, 'idempotency-key': 'idem-upd-prj-2' },
        payload: { expectedVersion: createdBody.project.version, conventionsText: '更新后的团队代码约定。' },
      });
      expect(updated.statusCode).toBe(200);
      const list = (updated.json() as { projects: Array<{ id: string; conventionsText: string }> }).projects;
      expect(list.find((p) => p.id === createdBody.project.id)?.conventionsText).toBe('更新后的团队代码约定。');

      // Preset employee was automatically bound to the newly added project, so dispatching a session succeeds
      const sessionRes = await opened.app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers: { ...headers, 'idempotency-key': 'idem-s-prj2' },
        payload: { requestId: 'req-s-prj2', projectId: createdBody.project.id, taskKind: 'review', goal: '评审第二仓库 README' },
      });
      expect(sessionRes.statusCode).toBe(201);

      // GitHub webhook HMAC-SHA256 verification
      opened.cp.store.setSetting('inbound.github.enabled', true);
      const payload = { action: 'opened', number: 5, repository: { full_name: 'acme/second' }, pull_request: { number: 5, title: 'Demo PR', body: 'test', head: { ref: 'feat/x' } }, sender: { login: 'dev1' } };
      const raw = JSON.stringify(payload);
      const badRes = await opened.app.inject({
        method: 'POST', url: '/hooks/github',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef', 'x-github-delivery': 'deliv-1', 'x-github-event': 'pull_request' },
        payload: raw,
      });
      expect(badRes.statusCode).toBe(401);

      const sig = `sha256=${createHmac('sha256', 'gh-hook-secret-test').update(raw).digest('hex')}`;
      expect(verifyGithubSignature(raw, sig, 'gh-hook-secret-test')).toBe(true);
      const okRes = await opened.app.inject({
        method: 'POST', url: '/hooks/github',
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig, 'x-github-delivery': 'deliv-1', 'x-github-event': 'pull_request' },
        payload: raw,
      });
      expect(okRes.statusCode).toBe(200);
    } finally {
      delete process.env.STARMATE_GITHUB_WEBHOOK_SECRET;
      await opened.release();
      removeTestDir(dir);
    }
  });
});
