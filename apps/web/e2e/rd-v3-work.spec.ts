import { expect, test } from '@playwright/test';
import { parseV3Route } from '../src/v3/router';
import { installRoutes, sessionView } from './fixtures/v3';

const loginRoute = '**/rd-api/api/projects/prj_demo/systems/sys_1/login';
const exampleAddress = 'https://workstation.example.invalid/login/test-only';

test('navigates to a blocked child and back to its parent work item', async ({ page }) => {
  await installRoutes(page);
  const base = sessionView();
  const child = { id: 'tsk_child', publicNumber: 'RD-0002', childKey: 'tests', goal: '补充测试',
    state: 'queued', waitReason: null, queueReason: '等待前置子任务 backend 完成交付' };
  await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({ json: sessionView({
    session: { ...base.session, sandboxes: [], children: [child] },
  }) }));
  await page.route('**/rd-api/api/sessions/tsk_child', route => route.fulfill({ json: sessionView({
    task: { ...base.task, id: child.id, publicNumber: child.publicNumber, title: child.goal },
    session: { ...base.session, sandboxes: [], children: [], parent: { id: 'tsk_1', publicNumber: base.task.publicNumber } },
  }) }));
  await page.route(/\/rd-api\/api\/sessions\/[^/]+\/stream/, route => route.fulfill({ status: 204 }));
  await page.goto('/#/v3/w/tsk_1');
  await expect(page.getByText(child.queueReason)).toBeVisible();
  await page.getByRole('link', { name: child.publicNumber + ' · ' + child.goal }).click();
  await expect(page.getByRole('heading', { name: child.goal })).toBeVisible();
  await page.getByRole('link', { name: '父任务 ' + base.task.publicNumber }).click();
  await expect(page.getByText(child.queueReason)).toBeVisible();
});

test('enterprise clarification sends all three selected answers together', async ({ page }) => {
  await installRoutes(page);
  const base = sessionView();
  const questions = ['文件格式', '空结果', '结果顺序'].map((prompt, index) => ({
    id: 'q' + index, prompt, options: [{ id: 'yes', label: '采用' }, { id: 'no', label: '跳过' }],
  }));
  await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({ json: sessionView({
    task: { ...base.task, state: 'waiting', waitReason: 'question' }, questions,
    session: { ...base.session, gates: [], sandboxes: [] },
    p1Features: { deliveryComments: false, falsePass: false, observations: false, canAnswer: true },
  }) }));
  await page.route(/\/rd-api\/api\/sessions\/tsk_1\/stream/, route => route.fulfill({ status: 204 }));
  const requests: unknown[] = [];
  await page.route('**/rd-api/api/sessions/tsk_1/answers', route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  await page.goto('/#/v3/w/tsk_1');
  const dock = page.getByRole('region', { name: '阻塞问题' });
  const submit = dock.getByRole('button', { name: '提交回答' });
  for (const question of questions) {
    await expect(submit).toBeDisabled();
    await dock.getByRole('group', { name: question.prompt }).getByRole('radio', { name: '采用' }).check();
  }
  expect(requests).toHaveLength(0);
  await submit.click();
  await expect.poll(() => requests).toEqual([{ expectedVersion: base.task.version, answers: questions.map(q => ({ questionId: q.id, optionId: 'yes' })) }]);
});

test('enterprise publish reconciliation follows the permission returned for the work item', async ({ page }) => {
  await installRoutes(page);
  const base = sessionView();
  let canReconcilePublish = false;
  await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({ json: sessionView({
    task: { ...base.task, state: 'waiting', waitReason: 'publish' }, session: { ...base.session, gates: [], sandboxes: [] },
    p1Features: { deliveryComments: false, falsePass: false, observations: false, canReconcilePublish },
  }) }));
  await page.route(/\/rd-api\/api\/sessions\/tsk_1\/stream/, route => route.fulfill({ status: 204 }));
  const requests: unknown[] = [];
  await page.route('**/rd-api/api/sessions/tsk_1/publish/reconcile', route => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  await page.goto('/#/v3/w/tsk_1');
  await expect(page.getByRole('region', { name: '发布结果待核对' })).toBeVisible();
  const reconcile = page.getByRole('button', { name: '核对发布结果' });
  await expect(reconcile).toHaveCount(0);
  canReconcilePublish = true;
  await page.reload();
  await reconcile.click();
  await expect.poll(() => requests).toEqual([{ expectedVersion: base.task.version }]);
});

test('A5 v3 notification routes keep only an unambiguous positive delivery version', () => {
  expect(parseV3Route('#/v3/w/W%2D214?delivery=2&source=wps')).toEqual({ name: 'work-item', id: 'W-214', requestedDeliveryVersion: 2 });
  for (const query of ['', '?delivery=0', '?delivery=2&delivery=3', '?delivery=1e2', '?delivery=9007199254740992']) {
    expect(parseV3Route(`#/v3/w/W-214${query}`)).toEqual({ name: 'work-item', id: 'W-214' });
  }
  expect(parseV3Route('#/v3/p/project?delivery=3')).toEqual({ name: 'project', id: 'project' });
});

test('A5 v3 opens a historical notification delivery and keeps its hash on the work page', async ({ page }) => {
  await installRoutes(page);
  const base = sessionView();
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({
    task: { ...base.task, state: 'done', waitReason: null, deliveryVersion: 2 },
    session: { ...base.session, gates: [], sandboxes: [] },
    deliveries: [
      { version: 1, kind: 'coding', status: 'accepted', baseSha: 'a'.repeat(40), commitSha: 'b'.repeat(40), submittedAt: null, reworkComment: null },
      { version: 2, kind: 'coding', status: 'accepted', baseSha: 'a'.repeat(40), commitSha: 'c'.repeat(40), submittedAt: null, reworkComment: null },
    ],
  }) }));
  await page.route(/\/rd-api\/api\/sessions\/tsk_1\/stream/, (route) => route.fulfill({ status: 204 }));
  const results = page.getByTestId('result');
  const fragment = '/#/v3/w/tsk_1?delivery=1&source=wps';
  await page.goto(fragment);
  await expect(page.getByTestId('work-tab-result')).toHaveAttribute('aria-selected', 'true');
  await expect(results.getByRole('heading', { name: '开发成果 v1', exact: true })).toBeVisible();
  await expect(results.getByRole('heading', { name: '开发成果 v2', exact: true })).toHaveCount(0);
  await expect(results).toContainText('bbbbbbbbbbbb');
  await expect(page).toHaveURL(/\/#\/v3\/w\/tsk_1\?delivery=1&source=wps$/);

  await page.evaluate(() => { location.hash = '#/v3/w/tsk_1?delivery=99'; });
  await expect(results).toContainText('指定的成果版本不可用。');
  await page.evaluate(() => { location.hash = '#/v3/w/tsk_1'; });
  await expect(page.getByTestId('work-tab-sandbox')).toHaveAttribute('aria-selected', 'true');
});

test('A5 requires explicit false-pass evidence, reuses the retry key, and refreshes a stale revoke version', async ({ page }) => {
  await installRoutes(page);
  const base = sessionView();
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({
    task: { ...base.task, state: 'done', waitReason: null, deliveryVersion: 2 },
    session: { ...base.session, gates: [], sandboxes: [] },
    p1Features: { falsePass: true, deliveryComments: false, observations: false },
    deliveries: [
      { version: 1, kind: 'coding', status: 'rejected', baseSha: 'a'.repeat(40), commitSha: 'b'.repeat(40), submittedAt: null, reworkComment: '历史返工' },
      { version: 2, kind: 'coding', status: 'accepted', baseSha: 'a'.repeat(40), commitSha: 'c'.repeat(40), submittedAt: null, reworkComment: null },
    ],
  }) }));
  await page.route(/\/rd-api\/api\/sessions\/tsk_1\/stream/, (route) => route.fulfill({ status: 204 }));
  type Change = { expectedVersion: number; reason: string; evidence?: string };
  const reads: string[] = [];
  const writes: Array<{ method: string; key: string | undefined; body: Change }> = [];
  const entry = (version: number, active: boolean, reason: string, evidence: string | null) => ({ version, active, reason, evidence,
    actor: { kind: 'user', subjectId: 'synthetic-reviewer' }, at: '2026-12-01T00:00:00.000Z' });
  let history: ReturnType<typeof entry>[] = [];
  await page.route(/\/rd-api\/api\/sessions\/tsk_1\/deliveries\/[12]\/false-pass$/, async (route) => {
    const request = route.request();
    const method = request.method();
    if (method === 'GET') {
      reads.push(new URL(request.url()).pathname);
      await route.fulfill({ json: history });
      return;
    }
    const body = request.postDataJSON() as Change;
    writes.push({ method, key: request.headers()['idempotency-key'], body });
    if (method === 'PUT') {
      if (history.length === 0) {
        history = [entry(1, true, body.reason, body.evidence ?? null)];
        await route.abort('failed');
      } else await route.fulfill({ json: history[0] });
      return;
    }
    if (body.expectedVersion === 1) {
      history = [entry(3, true, '另一人重新登记', '合成证据'), entry(2, false, '另一人撤销', null), ...history];
      await route.fulfill({ status: 409, json: { error: { code: 'version_conflict', message: '标记版本已更新' } } });
      return;
    }
    const changed = entry(4, false, body.reason, null);
    history = [changed, ...history];
    await route.fulfill({ json: changed });
  });

  await page.goto('/#/v3/w/tsk_1?delivery=2');
  const panel = page.getByTestId('false-pass-panel');
  const dialog = page.getByTestId('false-pass-dialog');
  await panel.getByRole('button', { name: '登记假通过' }).click();
  await dialog.getByLabel('登记原因').fill('漏掉边界条件');
  await expect(dialog.getByRole('button', { name: '确认登记' })).toBeDisabled();
  await dialog.getByLabel('证据说明').fill('合成测试偏差');
  expect(writes).toHaveLength(0);
  await dialog.getByRole('button', { name: '确认登记' }).click();
  await expect(dialog.getByRole('alert')).toContainText('请重试原请求');
  await dialog.getByRole('button', { name: '确认登记' }).click();
  await expect(panel.getByRole('button', { name: '撤销假通过' })).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[0]).toMatchObject({ method: 'PUT', key: expect.any(String),
    body: { expectedVersion: 0, reason: '漏掉边界条件', evidence: '合成测试偏差' } });
  expect(writes[1]).toEqual(writes[0]);

  await panel.getByRole('button', { name: '撤销假通过' }).click();
  await expect(dialog.getByRole('button', { name: '确认撤销' })).toBeDisabled();
  await dialog.getByLabel('撤销原因').fill('复核完成');
  await dialog.getByRole('button', { name: '确认撤销' }).click();
  await expect(panel.getByRole('alert')).toContainText('标记已更新');
  await panel.getByRole('button', { name: '撤销假通过' }).click();
  await dialog.getByLabel('撤销原因').fill('再次确认撤销');
  await dialog.getByRole('button', { name: '确认撤销' }).click();
  await expect(panel.getByRole('button', { name: '登记假通过' })).toBeVisible();
  expect(writes[2]).toMatchObject({ method: 'DELETE', body: { expectedVersion: 1, reason: '复核完成' } });
  expect(writes[3]).toMatchObject({ method: 'DELETE', body: { expectedVersion: 3, reason: '再次确认撤销' } });
  expect(writes[3]?.key).not.toBe(writes[2]?.key);
  await panel.getByText('标记变更记录', { exact: true }).click();
  await expect(panel.getByText('再次确认撤销', { exact: true })).toBeVisible();

  await page.evaluate(() => { location.hash = '#/v3/w/tsk_1?delivery=1'; });
  await expect(page.getByTestId('result').getByRole('heading', { name: '开发成果 v1', exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  expect(reads.every((path) => path.includes('/deliveries/2/'))).toBe(true);
});

test('未完成的登录请求可取消，旧响应不覆盖重新申请的地址', async ({ page }) => {
  await installRoutes(page);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let issued = 0;
  await page.route(loginRoute, async (route) => {
    const attempt = ++issued;
    if (attempt === 1) await hold;
    await route.fulfill({ json: { url: `${exampleAddress}-${attempt}`, expiresAt: new Date(Date.now() + 60_000).toISOString() } });
  });
  await page.goto('/#/v3/p/prj_demo');
  const trigger = page.getByTestId('system-card-sys_1').getByRole('button', { name: '重新登录' });
  const dialog = page.getByTestId('login-session-dialog');
  await trigger.press('Enter');
  await expect(dialog).toContainText('正在获取登录地址');
  await expect.poll(() => issued).toBe(1);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await trigger.press('Enter');
  await expect(dialog.getByRole('textbox')).toHaveValue(`${exampleAddress}-2`);
  const lateResponse = page.waitForResponse(loginRoute);
  release();
  await lateResponse;
  await expect(dialog.getByRole('textbox')).toHaveValue(`${exampleAddress}-2`);
  await dialog.getByRole('button', { name: '完成' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.content()).not.toContain(exampleAddress);
});

test('分析报告的一次性地址按接口返回的时间过期，失效后清除并禁用复制', async ({ page }) => {
  await installRoutes(page);
  const now = new Date('2026-04-18T12:00:00Z');
  const expiresAt = new Date(now.getTime() + 60_000).toISOString();
  await page.clock.install({ time: now });
  const base = sessionView();
  const report = { conclusion: '需要重新授权监控', confidence: 'medium', claims: [], notRuledOut: [], recommendation: '', unreadSystems: ['sys_1'] };
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({
    task: { ...base.task, projectId: 'prj_demo', workKind: 'analysis', state: 'review', waitReason: 'review' },
    session: { ...base.session, gates: [], sandboxes: [] }, report,
    deliveries: [{ version: 1, kind: 'report', status: 'submitted', baseSha: 'b'.repeat(40), submittedAt: null, reworkComment: null, report }],
  }) }));
  await page.route(/\/rd-api\/api\/sessions\/tsk_1\/stream/, (route) => route.fulfill({ status: 204 }));
  await page.route(loginRoute, (route) => route.fulfill({ json: { url: exampleAddress, expiresAt } }));
  await page.goto('/#/v3/w/tsk_1');
  const trigger = page.getByTestId('dock').getByRole('button', { name: '重新登录' });
  await trigger.press('Enter');
  const dialog = page.getByTestId('login-session-dialog');
  await expect(dialog.getByRole('textbox')).toHaveValue(exampleAddress);
  await expect(dialog.locator('time')).toHaveAttribute('datetime', expiresAt);
  await page.clock.fastForward(61_000);
  await expect(dialog.getByRole('status')).toHaveText('地址已失效，请重新申请。');
  await expect(dialog.getByRole('button', { name: '复制地址' })).toBeDisabled();
  expect(await page.content()).not.toContain(exampleAddress);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});
