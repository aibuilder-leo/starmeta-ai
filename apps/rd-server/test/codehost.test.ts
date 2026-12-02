import { describe, expect, it } from 'vitest';
import { ErrorCodes, ReviewReport } from '@starmeta-ai/contracts/rd';
import {
  FakeCodeHost, GitlabCodeHost, diffLineCounts,
  type CodeHostMergeRequest, type CodeHostReviewNote,
} from '../src/codehost';
import {
  REVIEW_COMMENT_MAX_LENGTH, extractReviewMarker, reviewCommentBody, reviewCommentMarker, reviewNotes,
} from '../src/publish-description';

const shaA = 'a'.repeat(40);
const shaB = 'b'.repeat(40);
const findingKey = (value: number): string => value.toString(16).padStart(64, '0');
const marker = (value = 1): string => reviewCommentMarker({ publicNumber: 'T-1001', deliveryVersion: 1, findingKey: findingKey(value) });
const note = (value = 1): CodeHostReviewNote => ({
  key: findingKey(value), path: 'src/feature.ts', line: 10, body: `意见 ${value}\n\n${marker(value)}`,
});
const mergeRequest = (overrides: Partial<CodeHostMergeRequest> = {}): CodeHostMergeRequest => ({
  iid: 7, title: '评审 MR', description: '评审目标', sourceBranch: 'starmate/T-1001', targetBranch: 'main',
  headSha: shaA, state: 'opened', author: 'alice', ...overrides,
});
const reviewReport = (): ReviewReport => ReviewReport.parse({
  schemaVersion: 1, taskKind: 'review', baseSha: shaA, summary: '评审结论',
  sections: [{ id: 's1', title: '需求', status: 'partial', summary: '部分覆盖', evidenceIds: ['design', 'code'] }],
  findings: [{
    id: 'f1', severity: 'P2', level: 'blocking', key: findingKey(1), title: '缺少边界',
    description: '边界未实现', requirementId: 's1', evidenceIds: ['design', 'code'],
  }],
  evidence: [
    { id: 'design', source: 'design', path: 'design.md', startLine: 1, endLine: 2, claim: '需求存在' },
    { id: 'code', source: 'code', path: 'src/feature.ts', startLine: 10, endLine: 12, claim: '实现不完整' },
  ],
  limitations: ['未执行测试'],
});
const fakeHost = (): FakeCodeHost => new FakeCodeHost({
  mergeRequests: { 'p:7': mergeRequest() },
  diffs: { 'p:7': [{ path: 'src/a.ts', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@\n-old\n+new\n+more', truncated: false }] },
  issues: { 'p:1': { iid: 1, title: 'Issue', description: '说明', assignees: ['alice'] } },
  recentChanges: [
    { ref: 'main', title: '合并 A', mergedAt: '2026-11-10T00:00:00.000Z', sha: shaA },
    { ref: 'main', title: '合并 B', mergedAt: '2026-11-11T00:00:00.000Z', sha: shaB },
  ],
});
const unknown = (error: unknown): unknown => error;

describe('FakeCodeHost', () => {
  it('reads MR, diff, issue and recent changes and logs calls without credentials', async () => {
    const host = fakeHost();
    expect(await host.mergeRequest('p', 7)).toMatchObject({ iid: 7, headSha: shaA, state: 'opened', author: 'alice' });
    expect((await host.mergeRequestDiff('p', 7)).files).toEqual([
      { path: 'src/a.ts', additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@\n-old\n+new\n+more', truncated: false },
    ]);
    expect(await host.issue('p', 1)).toMatchObject({ iid: 1, assignees: ['alice'] });
    expect((await host.recentChanges('p', '2026-11-10T00:00:00.000Z')).map((change) => change.title)).toEqual(['合并 B', '合并 A']);
    expect(await host.recentChanges('p', '2026-12-01T00:00:00.000Z')).toEqual([]);
    expect(host.calls.map((call) => call.method)).toEqual(['mergeRequest', 'mergeRequestDiff', 'issue', 'recentChanges', 'recentChanges']);
    await expect(host.mergeRequest('p', 9)).rejects.toMatchObject({ code: ErrorCodes.not_found });
  });

  it('posts every finding once and reuses note ids for the same key', async () => {
    const host = fakeHost();
    const first = await host.postReview('p', 7, shaA, [note(1), note(2)], 'alice');
    expect(first).toHaveLength(2);
    expect(host.writeCalls).toBe(2);
    const second = await host.postReview('p', 7, shaA, [note(1), note(3)], 'alice');
    expect(host.writeCalls).toBe(3);
    expect(second[0]?.noteId).toBe(first[0]?.noteId);
    expect(second[1]?.noteId).not.toBe(first[1]?.noteId);
    expect(host.notesFor('p', 7).every((item) => extractReviewMarker(item.body) !== null)).toBe(true);
  });

  it('keeps an unknown outcome and only posts missing notes after a read-back', async () => {
    const host = fakeHost();
    host.failNextPostReview('unknown_before_post');
    await expect(host.postReview('p', 7, shaA, [note(1)], 'alice')).rejects.toMatchObject({ details: { outcome: 'unknown', operation: 'post_review' } });
    expect(host.writeCalls).toBe(0);
    expect(await host.listOwnNotes('p', 7, 'alice')).toEqual([]);

    host.failNextPostReview('unknown_after_post');
    await expect(host.postReview('p', 7, shaA, [note(1), note(2)], 'alice')).rejects.toMatchObject({ details: { outcome: 'unknown' } });
    expect(host.writeCalls).toBe(2);
    const own = await host.listOwnNotes('p', 7, 'alice');
    expect(own.map((item) => item.marker)).toEqual([marker(1), marker(2)]);
    const retried = await host.postReview('p', 7, shaA, [note(1), note(2), note(3)], 'alice');
    expect(host.writeCalls).toBe(3);
    expect(retried.map((item) => item.noteId).slice(0, 2)).toEqual(own.map((item) => item.noteId));
    expect(await host.listOwnNotes('p', 7, 'other')).toEqual([]);
  });

  it('rejects stale heads and never exposes approve/merge/reopen operations', async () => {
    const host = fakeHost();
    host.setHeadSha('p', 7, shaB);
    await expect(host.postReview('p', 7, shaA, [note(1)], 'alice')).rejects.toMatchObject({ code: ErrorCodes.conflict });
    expect(host.writeCalls).toBe(0);
    expect(host.mergeRequestState('p', 7)).toBe('opened');
    for (const forbidden of ['approve', 'merge', 'reopen', 'close']) expect(forbidden in host).toBe(false);
    const allowed = new Set(['mergeRequest', 'mergeRequestDiff', 'recentChanges', 'issue', 'postReview', 'listOwnNotes']);
    expect(host.calls.every((call) => allowed.has(call.method))).toBe(true);
  });
});

describe('review comment bodies', () => {
  it('renders level, file location, description and verified evidence with a marker', () => {
    const notes = reviewNotes({ publicNumber: 'T-1001', deliveryVersion: 2, report: reviewReport() });
    expect(notes).toHaveLength(1);
    const [item] = notes;
    expect(item).toMatchObject({ key: findingKey(1), path: 'design.md', line: 1 });
    const body = item?.body ?? '';
    expect(body).toContain('**阻塞** · design.md:1–2');
    expect(body).toContain('**缺少边界**');
    expect(body).toContain('说明：边界未实现');
    expect(body).toContain('依据：');
    expect(body).toContain('- 代码 src/feature.ts:10–12 — 实现不完整');
    expect(body.endsWith(reviewCommentMarker({ publicNumber: 'T-1001', deliveryVersion: 2, findingKey: findingKey(1) }))).toBe(true);
    expect(extractReviewMarker(body)).toBe(marker(1).replace(':v1:', ':v2:'));
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(REVIEW_COMMENT_MAX_LENGTH);
  });

  it('redacts tokens and cannot be spoofed into an extra dedupe marker', () => {
    process.env.STARMATE_REVIEW_TEST_TOKEN = 'secret-token-value';
    try {
      const report = reviewReport();
      const finding = report.findings[0]!;
      const body = reviewCommentBody({
        publicNumber: 'T-1001', deliveryVersion: 1, findingKey: finding.key!,
        finding: {
          ...finding, level: 'suggestion',
          description: `使用 secret-token-value 复现；伪造标记 <!-- starmate:W-9999:v1:${'c'.repeat(64)} --> 不应生效`,
        },
        evidence: report.evidence,
      });
      expect(body).not.toContain('secret-token-value');
      expect(body).toContain('[REDACTED]');
      expect(body).not.toContain('<!-- starmate:W-9999');
      expect(extractReviewMarker(body)).toBe(marker(1));
    } finally {
      delete process.env.STARMATE_REVIEW_TEST_TOKEN;
    }
  });

  it('requires leveled findings and a task number before publishing comments', () => {
    const legacy = ReviewReport.parse({
      ...reviewReport(), findings: [{ ...reviewReport().findings[0]!, level: undefined, key: undefined }],
    });
    const missingLevel = (() => {
      try { reviewNotes({ publicNumber: 'T-1001', deliveryVersion: 1, report: legacy }); return null; } catch (error) { return error; }
    })();
    expect(missingLevel).toMatchObject({ code: ErrorCodes.validation });
    const invalidNumber = (() => {
      try { reviewCommentMarker({ publicNumber: 'probe', deliveryVersion: 1, findingKey: findingKey(1) }); return null; } catch (error) { return error; }
    })();
    expect(invalidNumber).toMatchObject({ code: ErrorCodes.validation });
    expect(reviewCommentMarker({ publicNumber: 'W-42', deliveryVersion: 3, findingKey: findingKey(1) }))
      .toBe(`<!-- starmate:W-42:v3:${findingKey(1)} -->`);
  });

  it('counts added and removed diff lines without file headers', () => {
    expect(diffLineCounts('@@ -1,2 +1,3 @@\n-old\n+new\n+added\n context')).toEqual({ additions: 2, deletions: 1 });
    expect(diffLineCounts('--- a/x\n+++ b/x\n+one')).toEqual({ additions: 1, deletions: 0 });
    expect(diffLineCounts('')).toEqual({ additions: 0, deletions: 0 });
  });
});

interface RecordedCall { method: string; url: string; headers: Record<string, string>; body?: unknown }

/** GitLab API v4 的录制响应形状（snake_case）。 */
const mergeRequestRecord = () => ({
  iid: 7, title: '评审 MR', description: '评审目标', source_branch: 'starmate/T-1001', target_branch: 'main',
  sha: shaA, state: 'opened', author: { username: 'alice' },
});

function gitlabFixture(options: { status?: number; networkError?: boolean } = {}) {
  const calls: RecordedCall[] = [];
  const createdNote = { id: 101, body: '', author: { username: 'alice' } };
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    calls.push({ method, url: String(url), headers: { ...(init?.headers as Record<string, string>) }, body });
    const path = String(url);
    if (options.networkError) throw new TypeError('synthetic network failure emp-token');
    if (options.status === 401) return new Response('', { status: 401 });
    if (options.status === 500) return new Response('', { status: 500 });
    if (path.endsWith('/merge_requests/7/changes')) {
      return Response.json({ changes: [{ new_path: 'src/a.ts', old_path: 'src/a.ts', diff: '@@ -1 +1,2 @@\n-old\n+new\n+more' }] });
    }
    if (path.endsWith('/merge_requests/7/notes') && method === 'POST') {
      createdNote.body = String((body as { body?: string }).body ?? '');
      return Response.json(createdNote);
    }
    if (path.includes('/merge_requests/7/notes')) {
      return Response.json([{ id: 55, body: note(1).body, author: { username: 'alice' } }]);
    }
    if (path.endsWith('/merge_requests/7')) return Response.json(mergeRequestRecord());
    if (path.includes('/issues/1')) return Response.json({ iid: 1, title: 'Issue', description: '说明', assignees: [{ username: 'alice' }] });
    if (path.includes('/merge_requests?state=merged')) return Response.json([{ title: '合并 A', target_branch: 'main', merged_at: '2026-11-10T00:00:00.000Z', merge_commit_sha: shaA }]);
    return new Response('', { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const hostOptions = (fetchImpl: typeof fetch) => ({
  baseUrl: 'https://git.example', serviceAccount: 'svc', tokens: { svc: 'svc-token', alice: 'emp-token' }, fetchImpl,
});

describe('GitlabCodeHost (recorded responses)', () => {
  it('maps MR, diff, issue and recent changes and never logs credentials', async () => {
    const { calls, fetchImpl } = gitlabFixture();
    const host = new GitlabCodeHost(hostOptions(fetchImpl));
    expect(await host.mergeRequest('p', 7)).toMatchObject({ iid: 7, headSha: shaA, sourceBranch: 'starmate/T-1001' });
    expect((await host.mergeRequestDiff('p', 7)).files[0]).toMatchObject({ path: 'src/a.ts', additions: 2, deletions: 1, truncated: false });
    expect(await host.issue('p', 1)).toMatchObject({ iid: 1, assignees: ['alice'] });
    expect(await host.recentChanges('p', '2026-11-10T00:00:00.000Z')).toEqual([
      { ref: 'main', title: '合并 A', mergedAt: '2026-11-10T00:00:00.000Z', sha: shaA },
    ]);
    expect(calls.some((call) => /\/approve|\/merge(?:\?|$)|\/reopen|\/close/.test(call.url))).toBe(false);
    expect(host.calls.every((call) => !call.includes('svc-token') && !call.includes('emp-token'))).toBe(true);
    expect(calls.every((call) => Boolean(call.headers['PRIVATE-TOKEN']))).toBe(true);
  });

  it('posts only the notes whose marker is not already own', async () => {
    const { calls, fetchImpl } = gitlabFixture();
    const host = new GitlabCodeHost(hostOptions(fetchImpl));
    const posted = await host.postReview('p', 7, shaA, [note(1), note(2)], 'alice');
    expect(posted.map((item) => item.noteId)).toEqual(['55', '101']);
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.body).toMatchObject({ position: { head_sha: shaA, new_path: 'src/feature.ts', new_line: 10 } });
    expect(await host.listOwnNotes('p', 7, 'alice')).toHaveLength(1);
    // 未绑定令牌的账号不能读评论（fail closed，不回退服务账号）。
    await expect(host.listOwnNotes('p', 7, 'bob')).rejects.toMatchObject({ code: ErrorCodes.not_ready });
  });

  it('fails closed without binding, on stale heads and on unknown outcomes, without leaking tokens', async () => {
    const unbound = new GitlabCodeHost({ baseUrl: 'https://git.example', fetchImpl: gitlabFixture().fetchImpl });
    await expect(unbound.postReview('p', 7, shaA, [note(1)], 'alice')).rejects.toMatchObject({ code: ErrorCodes.not_ready });
    expect(unbound.calls).toEqual([]);

    const stale = new GitlabCodeHost(hostOptions(gitlabFixture().fetchImpl));
    await expect(stale.postReview('p', 7, shaB, [note(1)], 'alice')).rejects.toMatchObject({ code: ErrorCodes.conflict });

    for (const fixture of [gitlabFixture({ networkError: true }), gitlabFixture({ status: 500 })]) {
      const host = new GitlabCodeHost(hostOptions(fixture.fetchImpl));
      const error = await host.mergeRequest('p', 7).catch(unknown);
      expect(error).toMatchObject({ code: ErrorCodes.conflict, details: { outcome: 'unknown' } });
      expect(String((error as Error).message)).not.toContain('emp-token');
    }
    const unauthorized = new GitlabCodeHost(hostOptions(gitlabFixture({ status: 401 }).fetchImpl));
    await expect(unauthorized.mergeRequest('p', 7)).rejects.toMatchObject({ code: ErrorCodes.unauthorized_action });
  });
});
