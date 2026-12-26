import { expect, test } from '@playwright/test';
import type { AnalysisReport, CandidateAnchor, CodingArtifacts } from '@starmeta-ai/contracts/rd';
import { baseSha, commitSha, installRoutes, sessionView } from './fixtures/v3';
import { checkWorkspaceAccess } from './shell-accessibility';

const commentPath = /\/rd-api\/api\/sessions\/tsk_1\/deliveries\/[12]\/comments$/;
const comparePath = '**/rd-api/api/sessions/tsk_1/deliveries/compare?*';
const nextCommitSha = 'd'.repeat(40);
const now = '2026-12-01T10:00:00.000Z';
const file = 'src/service.ts';
const fixtureAnchor: CandidateAnchor = { baseSha, commitSha, path: file, side: 'old', line: 5 };
const frozen: CodingArtifacts = {
  baseSha, commitSha, status: 'available', filesTruncated: false,
  files: [
    { path: 'assets/icon.png', additions: null, deletions: null, binary: true },
    { path: 'src/removed.ts', additions: 0, deletions: 1, binary: false },
    { path: file, additions: 3, deletions: 1, binary: false },
  ],
  totals: { files: 3, additions: 3, deletions: 2, binaryFiles: 1 },
  patch: { status: 'available', truncated: true, redacted: false, text: [
    'diff --git a/assets/icon.png b/assets/icon.png',
    'Binary files a/assets/icon.png and b/assets/icon.png differ',
    'diff --git a/src/removed.ts b/src/removed.ts', 'deleted file mode 100644',
    '--- a/src/removed.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-export const obsolete = true;',
    'diff --git a/src/service.ts b/src/service.ts', '--- a/src/service.ts', '+++ b/src/service.ts',
    '@@ -4,3 +4,3 @@ function service()', ' keep', '-return old;', '+return current;', ' tail',
    '@@ -20,2 +22,4 @@ function service()', ' untouched', '+export const complete = true;', '+incomplete fixture fragment',
  ].join('\n') },
};

function storedComment(id: string, text: string, anchor: CandidateAnchor, reviewId: string | null = null) {
  return { id, projectId: 'prj_demo', taskId: 'tsk_1', deliveryVersion: 1, anchor, text,
    authorUserId: 'synth-reviewer', createdAt: now, reviewId };
}

test('企业任务群的分析报告区分证据和待核实示例，窄屏可读且不激活外部内容', async ({ page }) => {
  const report: AnalysisReport = {
    conclusion: '固定基线只有配置检查。', confidence: 'medium', unreadSystems: ['log'],
    recommendation: '补充输入校验。', notRuledOut: ['其他分支可能已有实现。'],
    claims: [
      { status: 'confirmed', text: '只检查必填项。', evidence: [{ type: 'code', path: file, startLine: 6, endLine: 6, sha: baseSha }] },
      { status: 'unconfirmed', text: '应拒绝 team/repo\\t.git，允许 team/repo.git。', evidence: [] },
      { status: 'confirmed', text: '变更已记录。', evidence: [
        { type: 'change', ref: '[外部说明](https://example.invalid/doc)' },
        { type: 'observation', observationId: 'observation-' + 'x'.repeat(74) },
      ] },
    ],
  };
  const base = sessionView();
  await installRoutes(page);
  let accepted = false;
  await page.route('**/rd-api/api/sessions/tsk_1/stream', route => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/collaboration', route => route.fulfill({ status: 404, json: {} }));
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: { userId: 'owner', displayName: '负责人', csrfToken: 'test-only' } }));
  await page.route('**/rd-api/api/chats', route => route.fulfill({ json: { chats: [] } }));
  await page.route('**/rd-api/api/sessions/tsk_1/team-timeline', route => route.fulfill({ json: { items: [] } }));
  await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({ json: {
    ...base, task: { ...base.task, workKind: 'analysis', deliveryVersion: 1, state: accepted ? 'done' : 'review', waitReason: null },
    session: { ...base.session, gates: [] }, deliveries: [{ version: 1, kind: 'report', status: accepted ? 'accepted' : 'submitted', report }],
  } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/v3/g/tsk_1?shell=3');
  await page.locator('main').getByRole('button', { name: '查看报告' }).click();
  const panel = page.getByRole('region', { name: '交付详情正文' });
  await expect(panel).toContainText('可信度中');
  const claims = panel.getByRole('list', { name: '分析依据' });
  await expect(claims).toContainText('src/service.ts:6');
  await expect(claims).toContainText('应拒绝 team/repo\\t.git，允许 team/repo.git。');
  await expect(claims.getByText('待核实', { exact: true })).toHaveCount(1);
  await expect(claims).toContainText('observation-');
  await expect(claims).toContainText('[外部说明](https://example.invalid/doc)');
  await expect(claims.getByRole('link')).toHaveCount(0);
  expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await checkWorkspaceAccess(page, '企业分析报告');
  accepted = true;
  await page.reload();
  await page.getByRole('button', { name: '查看分析报告' }).click();
  await expect(claims).toContainText('只检查必填项。');
  await expect(page.getByRole('button', { name: '通过', exact: true })).toHaveCount(0);
});

test('A4 reviewer sends a frozen line anchor and selects only that version’s saved comment for rework', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  const sessionCookie = 'rd_test_session=a4-reviewer';
  const csrfToken = 'synthetic-a4-csrf';
  await context.addCookies([{ name: 'rd_test_session', value: 'a4-reviewer', url: baseURL, httpOnly: true }]);
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', (route) => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/sessions/*/stream', (route) => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/auth/me', async (route) => {
    const headers = await route.request().allHeaders();
    expect(headers.cookie).toContain(sessionCookie);
    expect(headers.authorization).toBeUndefined();
    return route.fulfill({ json: { userId: 'synth-reviewer', displayName: '合成评审员', csrfToken } });
  });

  const rejectedWith = '请用固定输入回归两种边界。';
  const kept = storedComment('comment_kept', '暂不纳入返工的意见', fixtureAnchor);
  const notes = [kept];
  const writes: Array<{ path: string; body: unknown; key: string }> = [];
  let oldReads = 0;
  let allowOldReads!: () => void;
  const waitForSubmission = new Promise<void>((resolve) => { allowOldReads = resolve; });
  let reworked = false;
  let accepted = false;
  let canDecideDelivery = true;
  await page.route(/\/rd-api\/api\/sessions\/(?:tsk_1|W-214)$/, (route) => {
    const base = sessionView();
    return route.fulfill({ json: sessionView({
      task: { ...base.task, state: accepted ? 'done' : 'review', waitReason: accepted ? null : 'review', version: reworked ? 9 : 7, deliveryVersion: reworked ? 2 : 1 },
      session: { ...base.session, gates: [], sandboxes: [], memories: [
        { id: 'm-boundary', revision: 3, scope: 'project', text: '固定输入覆盖边界值' },
        { id: 'm-other', revision: 1, scope: 'employee', text: '输出格式规范' },
      ] },
      p1Features: { deliveryComments: true, falsePass: false, observations: false, growth: true, canDecideDelivery },
      deliveries: [
        { version: 1, kind: 'coding', status: reworked ? 'rejected' : 'submitted', baseSha, commitSha, submittedAt: now,
          reworkComment: reworked ? rejectedWith : null, codingArtifacts: frozen },
        ...(reworked ? [{ version: 2, kind: 'coding', status: accepted ? 'accepted' : 'submitted', baseSha, commitSha: nextCommitSha,
          submittedAt: now, reworkComment: null }] : []),
      ],
    }) });
  });
  await page.route(comparePath, (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect([query.get('from'), query.get('to')]).toEqual(['1', '2']);
    return route.fulfill({ json: { status: 'available', fromVersion: 1, toVersion: 2, fromSha: commitSha, toSha: nextCommitSha,
      files: [{ path: file, additions: 1, deletions: 0, binary: false }], filesTruncated: false,
      patch: { status: 'available', text: '+export const regressionChecked = true;\n', truncated: false, redacted: false } } });
  });
  await page.route(commentPath, async (route) => {
    const request = route.request();
    const headers = await request.allHeaders();
    expect(headers.cookie).toContain(sessionCookie);
    expect(headers.authorization).toBeUndefined();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET') {
      if (!path.includes('/1/')) return route.fulfill({ json: { comments: [] } });
      const snapshot = [...notes];
      if (snapshot.length === 1) {
        oldReads++;
        await waitForSubmission;
      }
      return route.fulfill({ json: { comments: snapshot } });
    }
    expect(request.method()).toBe('POST');
    expect(headers.origin).toBe(baseURL);
    expect(headers['x-csrf-token']).toBe(csrfToken);
    expect(headers['idempotency-key']).toEqual(expect.any(String));
    const body = request.postDataJSON() as { anchor: CandidateAnchor; text: string };
    writes.push({ path, body, key: headers['idempotency-key']! });
    const saved = storedComment('comment_selected', body.text, body.anchor);
    notes.push(saved);
    return route.fulfill({ json: saved });
  });
  await page.route(/\/rd-api\/api\/sessions\/tsk_1\/deliveries\/[12]\/decision$/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const headers = await request.allHeaders();
    expect(request.method()).toBe('POST');
    expect(headers.cookie).toContain(sessionCookie);
    expect(headers.origin).toBe(baseURL);
    expect(headers.authorization).toBeUndefined();
    expect(headers['x-csrf-token']).toBe(csrfToken);
    expect(headers['idempotency-key']).toEqual(expect.any(String));
    const body = request.postDataJSON() as { commentIds?: string[] };
    writes.push({ path, body, key: headers['idempotency-key']! });
    for (const note of notes) if (body.commentIds?.includes(note.id)) note.reviewId = 'review_v1';
    if (path.includes('/2/')) accepted = true;
    else reworked = true;
    return route.fulfill({ json: { task: { id: 'tsk_1' } } });
  });

  await page.goto('/#/v3/w/tsk_1?delivery=1');
  const results = page.getByTestId('result');
  const commentText = '保留旧行语义，并补回归用例。';
  const savedRow = results.getByRole('listitem').filter({ hasText: commentText });
  try {
    await expect.poll(() => oldReads).toBeGreaterThan(0);
    await expect(results.getByText('二进制文件', { exact: true })).toBeVisible();
    await expect(results.getByText('差异已截断，只显示已记录的部分。')).toBeVisible();
    await expect(results.getByRole('button', { name: '批注 src/removed.ts 旧行 1', exact: true })).toBeVisible();
    await expect(results.getByRole('button', { name: '批注 src/service.ts 新行 5', exact: true })).toBeVisible();
    await expect(results.getByRole('button', { name: '批注 src/service.ts 新行 23', exact: true })).toBeVisible();
    await expect(results.getByRole('button', { name: /批注 (assets\/icon\.png|src\/removed\.ts 新行|src\/service\.ts 新行 24)/ })).toHaveCount(0);
    await expect(results.getByText('incomplete fixture fragment', { exact: false })).toHaveCount(0);

    await results.getByRole('button', { name: '批注 src/service.ts 旧行 5', exact: true }).press('Enter');
    await results.getByRole('textbox', { name: '行内批注 · src/service.ts · 旧行 5' }).fill(commentText);
    expect(writes).toHaveLength(0);
    await results.getByRole('button', { name: '保存批注' }).press('Enter');
    await expect(savedRow).toBeVisible();
    await expect(results.getByRole('list', { name: '行评' }).getByText(kept.text, { exact: true })).toBeVisible();
  } finally { allowOldReads(); }
  await savedRow.getByRole('checkbox', { name: '纳入本次返工' }).check();
  await expect(results.getByRole('listitem').filter({ hasText: kept.text }).getByRole('checkbox')).not.toBeChecked();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ path: '/rd-api/api/sessions/tsk_1/deliveries/1/comments',
    body: { anchor: fixtureAnchor, text: commentText } });

  const dock = page.getByTestId('dock');
  await expect(dock).toContainText('将一并提交 1 条行评');
  await dock.getByRole('button', { name: '退回返工' }).click();
  await expect(dock.getByRole('button', { name: '确认退回' })).toBeDisabled();
  await dock.getByRole('textbox', { name: '返工理由' }).fill(rejectedWith);
  await dock.getByRole('textbox', { name: /本次人工补救/ }).fill('15');
  await dock.getByRole('combobox', { name: /固定输入覆盖边界值/ }).selectOption('same_cause');
  await expect(dock.getByRole('combobox', { name: /输出格式规范/ })).toHaveValue('unknown');
  await dock.getByRole('button', { name: '确认退回' }).click();
  const versions = results.getByRole('navigation', { name: '成果版本' });
  await expect(versions.getByRole('link', { name: 'v2' })).toBeVisible();
  await expect(results.getByText(rejectedWith, { exact: false })).toBeVisible();
  await expect(savedRow.getByText('已提交返工', { exact: true })).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toMatchObject({ path: '/rd-api/api/sessions/tsk_1/deliveries/1/decision',
    body: { expectedVersion: 7, decision: 'reject', comment: rejectedWith, remediationMinutes: 15, commentIds: ['comment_selected'],
      memoryFeedback: [{ memoryId: 'm-boundary', revision: 3, outcome: 'same_cause' },
        { memoryId: 'm-other', revision: 1, outcome: 'unknown' }] } });
  expect(writes[1]?.key).not.toBe(writes[0]?.key);

  await versions.getByRole('link', { name: 'v2' }).click();
  await expect(results.getByRole('heading', { name: '开发成果 v2', exact: true })).toBeVisible();
  await expect(results.getByText('v1 → v2', { exact: true })).toBeVisible();
  await expect(results.getByText('该版本没有可核验的冻结差异，可以提交整版意见。')).toBeVisible();
  await expect(results.getByRole('button', { name: /批注 src\/service\.ts/ })).toHaveCount(0);
  await versions.getByRole('link', { name: 'v1' }).click();
  await expect(savedRow.getByText('已提交返工', { exact: true })).toBeVisible();
  await expect(results.getByRole('listitem').filter({ hasText: kept.text }).getByText('已提交返工', { exact: true })).toHaveCount(0);
  await expect(savedRow.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '通过', exact: true })).toHaveCount(0);
  expect(writes).toHaveLength(2);
  await versions.getByRole('link', { name: 'v2' }).click();
  canDecideDelivery = false;
  await page.reload();
  await expect(results.getByRole('heading', { name: '开发成果 v2', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '通过', exact: true })).toHaveCount(0);
  canDecideDelivery = true;
  await page.reload();
  await page.getByTestId('dock').getByRole('button', { name: '通过', exact: true }).click();
  await expect(results.getByText('已通过', { exact: true })).toBeVisible();
  expect(writes[2]).toMatchObject({ path: '/rd-api/api/sessions/tsk_1/deliveries/2/decision', body: { decision: 'accept', expectedVersion: 9 } });
});

test('A4 labels a missing compare object and leaves redacted text without an inline anchor', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({
    json: { userId:'synth-reviewer', displayName:'合成评审员', csrfToken:'synthetic-a4-csrf' },
  }));
  await page.route('**/rd-api/api/sessions/stream', (route) => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/sessions/*/stream', (route) => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => {
    const base = sessionView();
    return route.fulfill({ json: sessionView({
      task: { ...base.task, state: 'done', waitReason: null, deliveryVersion: 2 },
      session: { ...base.session, gates: [], sandboxes: [] },
      p1Features: { deliveryComments: true, falsePass: false, observations: false },
      deliveries: [
        { version: 1, kind: 'coding', status: 'accepted', baseSha, commitSha, submittedAt: now, reworkComment: null,
          codingArtifacts: { ...frozen, patch: { ...frozen.patch, redacted: true } } },
        { version: 2, kind: 'coding', status: 'accepted', baseSha, commitSha: nextCommitSha, submittedAt: now, reworkComment: null },
      ],
    }) });
  });
  await page.route(commentPath, (route) => route.fulfill({ json: { comments: [] } }));
  await page.route(comparePath, (route) => route.fulfill({ json: { status: 'unavailable', reason: 'missing_object' } }));
  await page.goto('/#/v3/w/tsk_1?delivery=1');
  const results = page.getByTestId('result');
  await expect(results.getByRole('status').filter({ hasText: '相关 Git 对象已不可用。' })).toBeVisible();
  await expect(results.locator('.v3-review-row[data-kind="add"]').getByText('return current;', { exact: true })).toBeVisible();
  await expect(results.getByRole('button', { name: /^批注 / })).toHaveCount(0);
});

test('T10 review workbench opens diffs by default, keeps reviewed files and supports j/k/n/p/c keys', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({
    json: { userId:'synth-reviewer', displayName:'合成评审员', csrfToken:'synthetic-a4-csrf' },
  }));
  await page.route('**/rd-api/api/sessions/stream', (route) => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/sessions/*/stream', (route) => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => {
    const base = sessionView();
    return route.fulfill({ json: sessionView({
      task: { ...base.task, state: 'done', waitReason: null, deliveryVersion: 1 },
      session: { ...base.session, gates: [], sandboxes: [] },
      p1Features: { deliveryComments: true, falsePass: false, observations: false },
      deliveries: [{ version: 1, kind: 'coding', status: 'accepted', baseSha, commitSha, submittedAt: now, reworkComment: null, codingArtifacts: frozen }],
    }) });
  });
  await page.route(commentPath, (route) => route.fulfill({ json: { comments: [] } }));
  await page.goto('/#/v3/w/tsk_1?delivery=1');
  const workbench = page.getByTestId('review-workbench');
  await expect(page.getByTestId('review-summary')).toContainText('3 个文件');
  await expect(workbench.locator('.v3-review-row[data-kind="add"]').getByText('return current;', { exact: true })).toBeVisible();
  const service = workbench.getByRole('region', { name: file });
  await service.getByRole('checkbox', { name: '已看' }).check();
  await expect(page.getByTestId('review-summary')).toContainText('已看 1');
  await page.reload();
  await expect(workbench.getByRole('region', { name: file }).getByRole('checkbox', { name: '已看' })).toBeChecked();

  await workbench.getByRole('button', { name: 'assets/icon.png' }).first().click();
  await page.keyboard.press('j');
  await expect(workbench.getByRole('region', { name: 'src/removed.ts' })).toHaveClass(/v3-review-file-active/);
  await page.keyboard.press('n');
  await expect(page.locator(':focus')).toHaveAttribute('data-kind', 'del');
  await page.keyboard.press('n');
  await page.keyboard.press('c');
  await expect(workbench.getByRole('textbox', { name: /^行内批注 · src\/service\.ts/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(workbench.getByRole('textbox', { name: /^行内批注/ })).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('navigation', { name: '工作项面板入口' }).getByRole('button', { name: '成果' }).click();
  await expect(workbench.getByRole('combobox', { name: '切换文件' })).toBeVisible();
});
