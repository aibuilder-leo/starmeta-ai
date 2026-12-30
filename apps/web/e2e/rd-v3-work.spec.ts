import { expect, test, type Page } from '@playwright/test';
import { parseV3Route } from '../src/v3/router';
import { baseSha, dutyView, installRoutes, sessionView } from './fixtures/v3';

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

test('enterprise clarification sends selected and written answers together', async ({ page }) => {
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
  const dock = page.getByRole('form', { name: '阻塞问题' });
  const submit = dock.getByRole('button', { name: '提交回答' });
  for (const question of questions.slice(0, 2)) {
    await expect(submit).toBeDisabled();
    await dock.getByRole('group', { name: question.prompt }).getByRole('button', { name: '采用' }).click();
  }
  const last = dock.getByRole('group', { name: '结果顺序' });
  await last.getByRole('button', { name: '自己写' }).click();
  await expect(submit).toBeDisabled();
  await last.getByRole('textbox', { name: '你的回答' }).fill('按原顺序');
  expect(requests).toHaveLength(0);
  await submit.click();
  await expect.poll(() => requests).toEqual([{ expectedVersion: base.task.version, answers: [
    { questionId: 'q0', optionId: 'yes' }, { questionId: 'q1', optionId: 'yes' }, { questionId: 'q2', text: '按原顺序' },
  ] }]);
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

test.describe('工作项时间', () => {
  test.use({ timezoneId: 'Asia/Shanghai' });

  test('时间每分钟更新，较早的记录按本地日期显示', async ({ page }) => {
    const now = '2026-01-14T16:15:00.000Z';
    await page.clock.install({ time: new Date(now) });
    await installRoutes(page);
    const dates = [now, '2026-01-13T16:15:00.000Z', '2026-01-07T16:15:30.000Z',
      '2026-01-05T16:15:00.000Z', '2025-12-30T16:15:00.000Z'];
    await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({
      p1Features: { readOnlyPreview: true },
      timeline: dates.map((at, eventId) => ({ eventId, at, type: 'human.message', summary: '进度记录' })),
    }) }));
    // 保持工作台数据静止，只有共享时钟能触发相对时间更新。
    await page.route('**/rd-api/api/sessions/stream', (route) => route.fulfill({ status: 204 }));
    await page.route('**/rd-api/api/overview', (route) => route.abort());
    await page.goto('/#/v3/w/tsk_1');
    const times = page.getByTestId('timeline').locator('time');
    await expect(times).toHaveText(['刚刚', '1 天前', '6 天前', '1 月 6 日', '2025 年 12 月 31 日']);
    const localTitle = new Intl.DateTimeFormat('zh-CN', {
      dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Shanghai',
    }).format(new Date(now));
    await expect(times.first()).toHaveAttribute('title', localTitle);
    await expect(times.first()).toHaveAttribute('datetime', now);
    await page.clock.fastForward(60_000);
    await expect(times.first()).toHaveText('1 分钟前');
    await expect(times.nth(2)).toHaveText('1 月 8 日');
  });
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
  await page.goto('/#/v3/p/prj_demo/run');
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

for (const count of [1, 3]) {
  test(`阻塞区完整回答 ${count} 道题后显式提交`, async ({ page }) => {
    await installRoutes(page);
    const base = sessionView();
    const questions = Array.from({ length: count }, (_, index) => ({
      id: `q${index}`, prompt: `需要确认第 ${index + 1} 项`, options: [{ id: 'yes', label: '继续', recommended: true }],
    }));
    await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({
      task: { ...base.task, waitReason: 'question' }, session: { ...base.session, gates: [], sandboxes: [] }, questions,
    }) }));
    await page.route(/\/rd-api\/api\/sessions\/tsk_1\/stream/, (route) => route.fulfill({ status: 204 }));
    const submitted: unknown[] = [];
    await page.route('**/rd-api/api/sessions/tsk_1/answers', (route) => {
      submitted.push(route.request().postDataJSON());
      return route.fulfill({ json: {} });
    });
    await page.goto('/#/v3/w/tsk_1');
    const dock = page.getByTestId('dock');
    const groups = dock.getByRole('group');
    const submit = dock.getByRole('button', { name: '提交回答' });
    await expect(groups).toHaveCount(count);
    await expect(submit).toBeDisabled();
    const firstChoice = groups.first().getByRole('button', { name: '继续（推荐）' });
    await expect(firstChoice).toHaveAttribute('aria-pressed', 'false');
    await firstChoice.click();
    await expect(firstChoice).toHaveAttribute('aria-pressed', 'true');
    if (count === 3) {
      await expect(submit).toBeDisabled();
      const middle = groups.nth(1);
      await middle.getByRole('button', { name: '继续（推荐）' }).click();
      await middle.getByRole('button', { name: '自己写' }).click();
      await expect(middle.getByRole('button', { name: '继续（推荐）' })).toHaveAttribute('aria-pressed', 'false');
      await groups.last().getByRole('button', { name: '继续（推荐）' }).click();
      const text = middle.getByRole('textbox', { name: '你的回答' });
      await text.fill('  ');
      await expect(submit).toBeDisabled();
      await text.fill('  先出分析报告  ');
    }
    await expect(submit).toBeEnabled();
    expect(submitted).toEqual([]);
    await submit.click();
    await expect.poll(() => submitted).toEqual([{ expectedVersion: base.task.version, answers: questions.map(({ id }, index) =>
      index === 1 ? { questionId: id, text: '先出分析报告' } : { questionId: id, optionId: 'yes' }) }]);
  });
}

for (const [kind, term, goal, displayId] of [
  ['github', 'PR', 'https://code.example.test/prj/demo/pull/42', '#42'],
  ['gitlab', 'MR', '请评审 https://code.example.test/prj/demo/-/merge_requests/42', '!42'],
  ['fake', '合并请求', '评审合并请求 42', '42（模拟）'],
] as const) {
  test(`按工作项所属项目使用 ${kind} 术语并识别评审目标`, async ({ page }) => {
    await installRoutes(page, { codeHostKind: kind });
    const base = sessionView();
    await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({
      task: { ...base.task, projectId: 'prj_demo', workKind: 'review', state: 'done', waitReason: null, deliveryVersion: 1 },
      session: { ...base.session, gates: [], sandboxes: [] },
      mr: { iid: 42, sha: 'c'.repeat(40), simulated: kind === 'fake', url: null },
      report: { taskKind: 'review', summary: '需要处理空订单。',
        findings: [{ id:'f1', level:'blocking', title:'空订单', evidenceIds:['c1'], description:'请检查空列表。' }] },
      deliveries: [{ version: 1, kind: 'report', status: 'accepted' }],
      timeline: [{ ...base.timeline[0], type: 'review.published', deliveryVersion: 1, summary: '已发布' }],
    }) }));
    await page.route('**/rd-api/api/sessions/tsk_1/stream', (route) => route.fulfill({ status: 204 }));
    await page.route('**/rd-api/api/sessions', (route) => route.fulfill({ status: 201, json: { task: { id: 'tsk_1' } } }));

    await page.goto('/#/v3/e/emp_1');
    await expect(page.getByRole('switch', { name: term === '合并请求' ? '评审合并请求' : `评审 ${term}`, exact: true })).toBeVisible();
    if (kind !== 'fake') {
      await page.route('**/rd-api/api/duties', (route) => route.fulfill({ json: { duties: [
        dutyView({ kind: 'gitlab_event', spec: { kind: 'gitlab_event', provider: kind, event: 'mr_opened' } }),
      ] } }));
      await page.getByRole('tab', { name: '值守', exact: true }).click();
      await expect(page.getByTestId('duty-trg_1')).toContainText(`${term} 创建`);
    }
    await page.getByTestId('nav-desk').click();
    const ask = page.getByTestId('ask-box');
    if (kind === 'github') {
      await ask.getByRole('textbox').fill('评审 https://code.example.test/prj/demo/issues/42');
      await expect(ask.getByRole('button', { name: '发送' })).toBeDisabled();
      await ask.getByRole('textbox').fill('评审 https://code.example.test/prj/other/pull/42');
      await expect(ask.getByRole('status')).toHaveText('请使用所选项目的 PR 链接。');
      await expect(ask.getByRole('button', { name: '发送' })).toBeDisabled();
    }
    await ask.getByRole('textbox').fill(goal);
    await expect(ask.getByRole('status')).toHaveText(term === '合并请求' ? '已识别合并请求编号 42' : `已识别 ${term} 编号 42`);
    const posted = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/api/sessions'));
    await ask.getByRole('button', { name: '发送' }).click();
    const payload = (await posted).postDataJSON();
    expect(payload).toMatchObject({ projectId: 'prj_demo', workKind: 'review', mergeRequestIid: 42 });
    if (kind === 'fake') expect(payload).not.toHaveProperty('reviewTarget');
    else expect(payload.reviewTarget).toEqual({ provider: kind, repository: 'prj/demo', iid: 42 });

    await expect(page.getByTestId('timeline')).toContainText(term === '合并请求' ? '评审意见已发到合并请求' : `评审意见已发到 ${term}`);
    await page.getByTestId('work-tab-result').click();
    const result = page.getByTestId('result');
    await expect(result.getByRole('heading', { name: term, exact: true })).toBeVisible();
    await expect(result.getByText(displayId, { exact: true })).toBeVisible();
    await expect(result).toContainText('需要处理空订单');
    if (kind === 'fake') await expect(result).not.toContainText('员工已将评审意见发到');
    else await expect(result).toContainText('员工已将评审意见发到 ' + term);
  });
}

test.describe('派活框的评审目标核对', () => {
  const sessionsRoute = async (page: Page) => {
    await page.route('**/rd-api/api/sessions', (route) => route.fulfill({ status: 201, json: { task: { id: 'tsk_1' } } }));
  };

  test('链接后紧跟英文句号或逗号时仍识别编号', async ({ page }) => {
    await installRoutes(page, { codeHostKind: 'github' });
    await sessionsRoute(page);
    await page.goto('/#/v3/desk');
    const ask = page.getByTestId('ask-box');
    for (const goal of ['Please review https://code.example.test/prj/demo/pull/42.', '评审 https://code.example.test/prj/demo/pull/42, 谢谢']) {
      await ask.getByRole('textbox').fill(goal);
      await expect(ask.getByRole('status')).toHaveText('已识别 PR 编号 42');
      await expect(ask.getByRole('button', { name: '发送' })).toBeEnabled();
    }
  });

  test('同时出现不同的评审编号与链接时不发送', async ({ page }) => {
    await installRoutes(page, { codeHostKind: 'gitlab' });
    await sessionsRoute(page);
    await page.goto('/#/v3/desk');
    const ask = page.getByTestId('ask-box');
    await ask.getByRole('textbox').fill('评审 MR!42，对照 https://code.example.test/prj/demo/-/merge_requests/41');
    await expect(ask.getByRole('status')).toHaveText('识别到多个评审目标（41、42），请只保留一个。');
    await expect(ask.getByRole('button', { name: '发送' })).toBeDisabled();
    await ask.getByRole('textbox').fill('评审 MR!42，对照 https://code.example.test/prj/demo/-/merge_requests/42');
    await expect(ask.getByRole('status')).toHaveText('已识别 MR 编号 42');
  });

  test('展示地址为本地路径时按远端仓库标识核对链接', async ({ page }) => {
    await installRoutes(page, { codeHostKind: 'github', projectOverrides: { displayHttpUrl: '/srv/repos/service', remoteProjectRef: 'Acme/Service' } });
    await sessionsRoute(page);
    await page.goto('/#/v3/desk');
    const ask = page.getByTestId('ask-box');
    const send = ask.getByRole('button', { name: '发送' });
    await ask.getByRole('textbox').fill('评审 https://github.com/acme/tools/pull/42');
    await expect(ask.getByRole('status')).toHaveText('请使用所选项目的 PR 链接。');
    await expect(send).toBeDisabled();
    await ask.getByRole('textbox').fill('评审 https://github.com/acme/service/pull/42');
    await expect(ask.getByRole('status')).toHaveText('已识别 PR 编号 42');
    const posted = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/api/sessions'));
    await send.click();
    expect((await posted).postDataJSON()).toMatchObject({ workKind: 'review', mergeRequestIid: 42,
      reviewTarget: { provider: 'github', repository: 'acme/service', iid: 42 } });
  });

  test('按链接平台和 GitLab 子组完整路径核对，键盘可提交匹配的目标', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('starmate-theme', 'system'));
    await installRoutes(page, { codeHostKind: 'gitlab', projectOverrides: {
      displayHttpUrl: 'https://code.example.test/Group/Sub/Service.git', remoteProjectRef: '42' } });
    await sessionsRoute(page);
    await page.goto('/#/v3/desk');
    const ask = page.getByTestId('ask-box');
    const input = ask.getByRole('textbox');
    const send = ask.getByRole('button', { name: '发送' });
    for (const path of ['Group/Sub/Service/pull/7', 'group/Sub/Service/-/merge_requests/7']) {
      await input.fill('评审 https://code.example.test/' + path);
      await expect(send).toBeDisabled();
    }
    await input.fill('评审 MR !7，https://code.example.test/Group/Sub/Service/-/merge_requests/7');
    await expect(send).toBeEnabled();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
    }
    const posted = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/sessions'));
    await input.press('Control+Enter');
    expect((await posted).postDataJSON().reviewTarget).toEqual({ provider: 'gitlab', repository: 'Group/Sub/Service', iid: 7 });
  });

  test('无法核对链接所属仓库时要求改用编号', async ({ page }) => {
    await installRoutes(page, { codeHostKind: 'github', projectOverrides: { displayHttpUrl: '/srv/repos/service', remoteProjectRef: null } });
    await sessionsRoute(page);
    await page.goto('/#/v3/desk');
    const ask = page.getByTestId('ask-box');
    await ask.getByRole('textbox').fill('评审 https://github.com/acme/tools/pull/42');
    await expect(ask.getByRole('status')).toHaveText('无法核对链接所属仓库，请改用编号写法，例如 PR 42。');
    await expect(ask.getByRole('button', { name: '发送' })).toBeDisabled();
    await ask.getByRole('textbox').fill('评审 PR 42');
    await expect(ask.getByRole('status')).toHaveText('已识别 PR 编号 42');
    await expect(ask.getByRole('button', { name: '发送' })).toBeEnabled();
  });
});

test('较矮桌面窗口中三道长问题全部自己写后停靠区仍完整可用', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await installRoutes(page);
  const base = sessionView();
  const long = '这是一个很长的选项说明，用来让按钮在停靠区里换行并占用更多高度';
  const questions = Array.from({ length: 3 }, (_, index) => ({
    id: `q${index}`, prompt: `需要确认第 ${index + 1} 项`,
    options: Array.from({ length: 6 }, (_, option) => ({ id: `o${option}`, label: `${long} ${option + 1}` })),
  }));
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({
    task: { ...base.task, waitReason: 'question' }, session: { ...base.session, gates: [], sandboxes: [] }, questions,
  }) }));
  await page.route(/\/rd-api\/api\/sessions\/tsk_1\/stream/, (route) => route.fulfill({ status: 204 }));
  const submitted: unknown[] = [];
  await page.route('**/rd-api/api/sessions/tsk_1/answers', (route) => { submitted.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
  await page.goto('/#/v3/w/tsk_1');
  const dock = page.getByTestId('dock');
  const groups = dock.getByRole('group');
  for (let index = 0; index < 3; index += 1) {
    await groups.nth(index).getByRole('button', { name: '自己写' }).click();
    await groups.nth(index).getByRole('textbox', { name: '你的回答' }).fill(`回答 ${index + 1}`);
  }
  // 停靠区整体留在窗口内（不会把第一道题推出顶部），超出部分在停靠区内部滚动。
  const box = await dock.boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(720);
  await expect(groups.first().locator('legend')).toBeVisible();
  const submit = dock.getByRole('button', { name: '提交回答' });
  await expect(submit).toBeInViewport();
  await submit.click();
  await expect.poll(() => submitted.length).toBe(1);
});

test('员工能力使用绑定项目共有的术语，混合或未知平台回退到合并请求', async ({ page }) => {
  await installRoutes(page);
  const first = { id: 'prj_a', name: '项目 A', codeHostKind: 'github' };
  let second: { id: string; name: string; codeHostKind?: string } | undefined;
  await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: {
    projects: second ? [first, second] : [first], publisher: 'github', employees: [],
  } }));
  await page.route('**/rd-api/api/employees/emp_1', (route) => route.fulfill({ json: { employee: {
    id: 'emp_1', name: '阿程', state: 'ready', skills: ['code', 'review'], projectIds: ['prj_a', 'prj_b'],
  } } }));

  for (const [platform, term] of [['github', 'PR'], ['gitlab', '合并请求'], ['unknown', '合并请求'], ['hidden', '合并请求']] as const) {
    second = platform === 'hidden' ? undefined : { id: 'prj_b', name: '项目 B',
      ...(platform === 'unknown' ? {} : { codeHostKind: platform }) };
    await page.goto(`/?platform=${platform}#/v3/e/emp_1`);
    await expect(page.getByRole('link', { name: '项目 A', exact: true })).toBeVisible();
    await expect(page.getByRole('switch', { name: term === '合并请求' ? '评审合并请求' : `评审 ${term}`, exact: true })).toBeVisible();
  }
});

test('T17 过程记录合并查看与平台步骤，写入可跳到文件改动，终端按命令分块', async ({ page }) => {
  await installRoutes(page);
  const at = '2026-11-12T01:00:00.000Z';
  const event = (eventId: number, type: string, summary: string, extra: Record<string, unknown> = {}) => ({ eventId, type, summary, at, ...extra });
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({ timeline: [
    event(1, 'session.assigned', '已指派员工'), event(2, 'run.opened', '开始理解'), event(3, 'session.dispatched', '已派往本地'),
    event(4, 'agent.action', '查看 README.md', { activity: { tool: 'read', path: 'README.md' } }),
    event(5, 'agent.action', '查看 src/health.ts', { activity: { tool: 'read', path: 'src/health.ts' } }),
    event(6, 'agent.action', '搜索 src', { activity: { tool: 'search', path: 'src' } }),
    event(7, 'agent.action', '写入 src/health.ts', { activity: { tool: 'write', path: 'src/health.ts' } }),
    event(8, 'agent.action', '运行命令 test-1（退出码 1）', { activity: { tool: 'command', exitCode: 1 } }),
    event(9, 'gate.opened', '需要人工确认', { ruleIds: ['dependency_change'] }),
    event(10, 'request.opened', '需要人工确认'), event(11, 'task.updated', '等待人工确认'),
  ] }) }));
  await page.route('**/rd-api/api/sessions/*/sandboxes/*/output*', (route) => route.fulfill({ json: {
    sandbox: sessionView().session.sandboxes[0], stats: { bytes: 80, chunks: 4, lastSeq: 4, truncated: false }, chunks: [
      { sandboxId: 'sbx_1', seq: 1, stream: 'cmd', text: '$ git status\n', at },
      { sandboxId: 'sbx_1', seq: 2, stream: 'stdout', text: 'clean\n', at },
      { sandboxId: 'sbx_1', seq: 3, stream: 'cmd', text: '$ npm test\n', at },
      { sandboxId: 'sbx_1', seq: 4, stream: 'stdout', text: 'STARMATE_RESULT passed=0 failed=1\n', at },
    ] } }));
  await page.route('**/rd-api/api/sessions/*/sandboxes/*/diff', (route) => route.fulfill({ json: { sandbox: sessionView().session.sandboxes[0], baseSha,
    files: [{ path: 'src/health.ts', additions: 1, deletions: 1, binary: false }], redacted: false, truncated: false,
    patch: 'diff --git a/src/health.ts b/src/health.ts\n--- a/src/health.ts\n+++ b/src/health.ts\n@@ -1,2 +1,2 @@\n-export const health = 0;\n+export const health = 1;\n export default health;\n' } }));
  await page.goto('/#/v3/w/tsk_1');
  const timeline = page.getByTestId('timeline');
  await expect(timeline.getByTestId('timeline-quiet').first()).toContainText('平台处理 3 步');
  const reads = timeline.getByTestId('timeline-reads');
  await expect(reads).toContainText('查看了 3 个文件');
  await reads.getByRole('button').click();
  await expect(reads).toContainText('src/health.ts');
  await expect(timeline).toContainText('需要人工确认：变更依赖');
  await expect(timeline.getByText('等待人工确认')).toHaveCount(0);
  const failedCommand = timeline.getByTestId('timeline-tool').filter({ hasText: '退出码 1' });
  await expect(failedCommand).toHaveClass(/v3-tl-tool-failed/);

  const blocks = page.getByTestId('terminal-block');
  await expect(blocks).toHaveCount(2);
  await expect(blocks.nth(0).getByRole('button', { name: /git status/ })).toHaveAttribute('aria-expanded', 'false');
  await expect(blocks.nth(1).getByRole('button', { name: /npm test/ })).toHaveAttribute('aria-expanded', 'true');
  await expect(blocks.nth(1)).toHaveClass(/v3-term-block-failed/);

  await timeline.getByRole('button', { name: '写入 src/health.ts' }).click();
  await expect(page.getByTestId('sandbox-view-files')).toHaveAttribute('aria-pressed', 'true');
  const file = page.getByTestId('diff').getByRole('region', { name: 'src/health.ts' });
  await expect(file).toHaveClass(/v3-review-file-active/);
  await expect(file.locator('.v3-review-row[data-kind="add"]')).toContainText('export const health = 1;');
  await expect(file.locator('.v3-review-row[data-kind="del"]')).toContainText('export const health = 0;');
  await expect(file.locator('.v3-review-row[data-kind="ctx"] .v3-review-no').nth(1)).toHaveText('2');
});

test('3-C 窄屏工作项页把面板收为底部按钮，点开为全屏层并可返回', async ({ page }) => {
  await installRoutes(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/v3/w/tsk_1');
  const panel = page.getByRole('region', { name: '工作项面板' });
  await expect(panel).toBeHidden();
  const bar = page.getByRole('navigation', { name: '工作项面板入口' });
  await bar.getByRole('button', { name: '计划' }).click();
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: '返回过程记录' }).click();
  await expect(panel).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(panel).toBeVisible();
  await expect(bar).toBeHidden();
});

test('本地模式的成果页也有只读审阅工作台，没有行内批注入口', async ({ page }) => {
  await installRoutes(page);
  const base = sessionView();
  const commitSha = 'c'.repeat(40);
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({
    task: { ...base.task, state: 'done', waitReason: null, deliveryVersion: 1 },
    session: { ...base.session, gates: [] },
    deliveries: [{ version: 1, kind: 'coding', status: 'accepted', baseSha, commitSha, submittedAt: '2026-12-01T00:00:00.000Z', reworkComment: null,
      codingArtifacts: { baseSha, commitSha, status: 'available', filesTruncated: false,
        files: [{ path: 'src/health.ts', additions: 1, deletions: 1, binary: false }], totals: { files: 1, additions: 1, deletions: 1, binaryFiles: 0 },
        patch: { status: 'available', truncated: false, redacted: false, text: 'diff --git a/src/health.ts b/src/health.ts\n--- a/src/health.ts\n+++ b/src/health.ts\n@@ -1 +1 @@\n-old\n+new\n' } } }],
  }) }));
  await page.goto('/#/v3/w/tsk_1?delivery=1');
  const workbench = page.getByTestId('review-workbench');
  await expect(workbench.locator('.v3-review-row[data-kind="add"]')).toContainText('new');
  await expect(workbench.getByRole('button', { name: /^批注 / })).toHaveCount(0);
  await workbench.getByRole('checkbox', { name: '已看' }).check();
  await expect(page.getByTestId('review-summary')).toContainText('已看 1');
});

test('升级前的 v1 任务在 v3 停靠区确认计划后才开始，不自动批准', async ({ page }) => {
  await installRoutes(page);
  const base = sessionView();
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: sessionView({
    task: { ...base.task, state: 'waiting', waitReason: 'plan', version: 4 },
    session: { ...base.session, gates: [], autonomyPolicy: 'v1_confirm' },
    plan: { ...base.plan!, status: 'draft', authorization: null, allowedPaths: ['src/**'], acceptance: ['健康检查返回 200', ...Array.from({ length: 40 }, (_, index) => `补充验收条件 ${index + 1}`)], delivery: 'merge_request' },
  }) }));
  const starts: unknown[] = [];
  await page.route('**/rd-api/api/tasks/tsk_1/start', (route) => { starts.push(route.request().postDataJSON()); return route.fulfill({ json: { task: { id: 'tsk_1' } } }); });
  await page.goto('/#/v3/w/tsk_1');
  const dock = page.getByTestId('dock');
  await expect(dock).toContainText('计划待确认');
  // 确认前就能看到要锁定的写入范围、验收条件和交付方式。
  await expect(dock).toContainText('src/**');
  await expect(dock).toContainText('健康检查返回 200');
  await expect(dock).toContainText('推送并创建合并请求');
  expect(starts).toEqual([]);
  // 计划很长时按钮仍可见、可用鼠标点击。
  await expect(dock.getByTestId('confirm-plan')).toBeInViewport();
  await dock.getByTestId('confirm-plan').click();
  await expect.poll(() => starts).toEqual([{ expectedVersion: 4, planVersionId: base.plan!.id }]);
});
