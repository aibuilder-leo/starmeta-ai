import { expect, test, type Route } from '@playwright/test';
import { build } from 'vite';
import { baseSha, employee, installRoutes, sessionCard, sessionView } from './fixtures/v3';

const deepLink = '/#/v3/w/tsk_1?delivery=1&source=wps';
const loginPath = '/rd-api/api/auth/login';
const workStreamPath = '/rd-api/api/sessions/tsk_1/stream';
const browserSession = 'rd_test_session=mock-same-origin';
const unauthenticated = { status: 401, json: { error: { code: 'auth_required', message: '请先登录' } } };

const validSession = { json: {userId:'viewer',displayName:'审阅人',csrfToken:'synthetic-viewer-csrf'} };
const streamEnded = (route: Route) => route.fulfill({ status: 204 });

test('an OIDC member dispatches only in an allowed project and a retry keeps the original request', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  await context.addCookies([{ name: 'rd_test_session', value: 'dispatcher', url: baseURL, httpOnly: true }]);
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/sessions/*/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: {
    userId: 'dispatcher', displayName: '派活成员', csrfToken: 'synthetic-dispatch-csrf',
  } }));
  const projects = [{ id: 'prj_read', name: '只读项目' }, { id: 'prj_demo', name: '可派项目' }];
  let dispatchableProjectIds: string[] = [];
  await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: {
    projects, dispatchableProjectIds, inbox: [], active: [], recent: [], employees: [], employeesFailed: false,
  } }));
  const writes: Array<{ requestId: string; projectId: string; goal: string }> = [];
  await page.route('**/rd-api/api/sessions', async (route) => {
    const headers = await route.request().allHeaders();
    expect(headers.cookie).toContain('rd_test_session=dispatcher');
    expect(headers.authorization).toBeUndefined();
    expect(headers['x-csrf-token']).toBe('synthetic-dispatch-csrf');
    const body = route.request().postDataJSON();
    expect(headers['idempotency-key']).toBe(body.requestId);
    writes.push(body);
    if (writes.length === 1) return route.abort('failed');
    return route.fulfill({ status: 202, json: { task: { id: 'tsk_1', publicNumber: 'W-214' } } });
  });
  let approvableGateIds: string[] = [];
  await page.route('**/rd-api/api/sessions/W-214', (route) => route.fulfill({ json: sessionView({
    p1Features: { deliveryComments: false, falsePass: false, observations: false, approvableGateIds },
  }) }));

  await page.goto('/#/v3');
  const form = page.getByTestId('ask-box');
  await expect(form).toContainText('当前没有可派活的项目');
  await expect(form.getByRole('textbox')).toBeDisabled();
  dispatchableProjectIds = ['prj_demo'];
  await page.reload();
  await expect(form.getByRole('combobox')).toHaveValue('prj_demo');
  await expect(form.getByRole('option', { name: '只读项目' })).toHaveCount(0);
  await form.getByRole('textbox').fill('为服务补上健康检查');
  await form.getByRole('button', { name: '发送' }).click();
  await expect.poll(() => writes.length).toBe(1);
  await form.getByRole('button', { name: '发送' }).click();
  await expect(page).toHaveURL(/#\/v3\/w\/W-214$/);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0]).toMatchObject({ projectId: 'prj_demo', goal: '为服务补上健康检查' });
  const gate = page.getByTestId('dock');
  await expect(gate).toContainText('等待同项目审批人处理');
  await expect(gate.getByRole('button', { name: '批准', exact: true })).toHaveCount(0);
  await expect(gate.getByRole('button', { name: '拒绝', exact: true })).toHaveCount(0);
  approvableGateIds = ['gate_1'];
  await page.reload();
  await expect(gate.getByRole('button', { name: '批准', exact: true })).toBeEnabled();
  await expect(gate.getByRole('button', { name: '拒绝', exact: true })).toBeEnabled();
});

for (const actor of ['member', 'assignee'] as const) {
  test('OIDC blocking questions respect the signed-in ' + actor, async ({ page, context, baseURL }) => {
    if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
    await context.addCookies([{ name: 'rd_test_session', value: actor, url: baseURL, httpOnly: true }]);
    await page.addInitScript(() => localStorage.setItem('starmate-theme', 'system'));
    await installRoutes(page);
    await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: {
      userId: actor, displayName: actor, csrfToken: 'synthetic-answer-csrf',
    } }));
    await page.route('**/rd-api/api/sessions/stream', streamEnded);
    await page.route('**/rd-api/api/sessions/tsk_1/stream', streamEnded);
    const base = sessionView();
    const questions = ['文件格式', '空结果', '结果顺序'].map((prompt, index) => ({
      id: 'q' + index, prompt, options: [{ id: 'yes', label: '采用' }, { id: 'no', label: '跳过' }],
    }));
    const canAnswer = actor === 'assignee';
    const requests: unknown[] = [];
    await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({ json: sessionView({
      task: { ...base.task, state: requests.length ? 'understanding' : 'waiting', waitReason: requests.length ? null : 'question' },
      session: { ...base.session, gates: [], sandboxes: [] }, questions: requests.length ? [] : questions,
      p1Features: { deliveryComments: false, falsePass: false, observations: false, canAnswer },
    }) }));
    await page.route('**/rd-api/api/sessions/tsk_1/answers', async route => {
      const headers = await route.request().allHeaders();
      expect(headers.cookie).toContain('rd_test_session=assignee');
      expect(headers['x-csrf-token']).toBe('synthetic-answer-csrf');
      expect(headers.authorization).toBeUndefined();
      expect(headers['idempotency-key']).toBeTruthy();
      requests.push(route.request().postDataJSON());
      await route.fulfill({ json: {} });
    });
    await page.goto('/#/v3/w/tsk_1');
    const dock = page.getByRole('form', { name: '阻塞问题' });
    await expect(dock.getByRole('group')).toHaveCount(3);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
    }
    const submit = dock.getByRole('button', { name: '提交回答' });
    if (!canAnswer) {
      await expect(dock).toContainText('等待任务负责人或项目负责人回答');
      for (const group of await dock.getByRole('group').all()) {
        for (const button of await group.getByRole('button').all()) await expect(button).toBeDisabled();
      }
      await expect(submit).toHaveCount(0);
      expect(requests).toEqual([]);
      return;
    }
    await expect(submit).toBeDisabled();
    await dock.getByRole('group', { name: '文件格式' }).getByRole('button', { name: '采用' }).press('Enter');
    await dock.getByRole('group', { name: '空结果' }).getByRole('button', { name: '跳过' }).press('Enter');
    const last = dock.getByRole('group', { name: '结果顺序' });
    const write = last.getByRole('button', { name: '自己写' });
    await write.press('Enter');
    await write.press('Tab');
    const text = last.getByRole('textbox', { name: '你的回答' });
    await expect(text).toBeFocused();
    await expect(submit).toBeDisabled();
    await text.fill('保留原顺序');
    await text.press('Tab');
    await expect(submit).toBeFocused();
    expect(requests).toEqual([]);
    await page.keyboard.press('Enter');
    await expect(dock).toHaveCount(0);
    expect(requests).toEqual([{ expectedVersion: base.task.version, answers: [
      { questionId: 'q0', optionId: 'yes' }, { questionId: 'q1', optionId: 'no' }, { questionId: 'q2', text: '保留原顺序' },
    ] }]);
  });
}

test('员工成长只读取当前身份可见的项目，无项目权限时不读取记录', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: {
    userId: 'employee-viewer', displayName: '成员', csrfToken: 'test', features: { growth: true },
  } }));
  let projects = [{ id: 'prj_demo', name: '演示项目' }];
  await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: {
    projects, inbox: [], active: [], recent: [], employees: [], employeesFailed: false,
  } }));
  const reads: string[] = [];
  await page.route('**/rd-api/api/employees/emp_1/growth?*', (route) => {
    reads.push(new URL(route.request().url()).searchParams.get('projectId') ?? '');
    return route.fulfill({ json: { items: [], nextBefore: null } });
  });
  await page.route('**/rd-api/api/duties', (route) => route.fulfill({ status: 404, json: { error: { code: 'not_found', message: '未找到' } } }));
  await page.goto('/#/v3/e/emp_1');
  await page.getByRole('tab', { name: '成长' }).click();
  await expect(page.getByText('这个项目还没有成长记录。')).toBeVisible();
  expect([...new Set(reads)]).toEqual(['prj_demo']);
  const authorizedReads = reads.length;
  await page.getByRole('tab', { name: '值守' }).click();
  await expect(page.getByRole('alert')).toContainText('当前无法查看值守职责。');
  projects = [];
  await page.reload();
  await page.getByRole('tab', { name: '成长' }).click();
  await expect(page.getByText('没有可查看成长记录的项目。')).toBeVisible();
  expect(reads).toHaveLength(authorizedReads);
});

test('工作台档案按项目显示记忆，分开待确认、已生效和主工作项选入次数', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('starmate-shell', '3'));
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: {
    userId: 'employee-viewer', displayName: '成员', csrfToken: 'test', features: { growth: true },
  } }));
  const projects = [{ id: 'alpha', name: '甲项目' }, { id: 'beta', name: '乙项目' }, { id: 'other', name: '未任职' }];
  const employees = [{ ...employee('emp_1', '阿程'), projectIds: ['alpha', 'beta', 'hidden'] }];
  await page.route('**/rd-api/api/overview', route => route.fulfill({ json: {
    projects, employees, inbox: [], active: [], recent: [], employeesFailed: false,
  } }));
  await page.route('**/rd-api/api/chats', route => route.fulfill({ json: { chats: [] } }));
  const reads: string[] = [];
  const unscoped: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/api/memories') || request.url().includes('/growth/decision')) unscoped.push(request.method());
  });
  const active = { id: 'used', at: '2026-12-10T03:10:00Z', kind: 'memory.used', memoryId: 'm1', revision: 2,
    state: 'active', version: 3, useCount: 2, selectedRootCount: 2, summary: '处理冲突时核对订单号', taskId: 'tsk_2', taskPublicNumber: 'T-2',
    sourceTaskPublicNumber: 'T-1', lastUsedTaskPublicNumber: 'T-2', canConfirm: false, canForget: false };
  const proposed = { ...active, id: 'pending', memoryId: 'm2', kind: 'lesson.retrospective', state: 'proposed', summary: '建议补充空值验证',
    useCount: 0, selectedRootCount: 0, lastUsedTaskPublicNumber: null, canConfirm: true };
  await page.route('**/rd-api/api/employees/emp_1/growth?*', route => {
    const query = new URL(route.request().url()).searchParams;
    const id = query.get('projectId')!;
    reads.push(id + '/' + (query.get('before') ?? ''));
    if (id === 'beta') return route.fulfill({ status: 403, json: { error: { code: 'forbidden', message: '权限已变更' } } });
    return route.fulfill({ json: query.has('before') ? { items: [
      { ...active, id: 'old', revision: 1, summary: '不应重复显示旧版' },
      { ...active, id: 'dropped', memoryId: 'm3', state: 'purged', summary: null },
    ], nextBefore: null } : { items: [proposed, active], nextBefore: 'earlier' } });
  });
  await page.goto('/#/v3/dm/emp_1');
  const profile = page.getByRole('region', { name: '员工档案' });
  await profile.getByRole('button', { name: '记忆', exact: true }).click();
  const picker = profile.getByRole('combobox', { name: '查看记忆的项目' });
  await expect(picker.locator('option')).toHaveText(['甲项目', '乙项目']);
  await expect(profile.getByRole('article').first()).toContainText(active.summary);
  const used = profile.getByRole('article').filter({ hasText: active.summary });
  await expect(used).toContainText('已生效');
  await expect(used).toContainText('近 30 天，2 项主任务附带了这条经验');
  await expect(used).toContainText('最近提供给 T-2');
  await expect(used.getByRole('link')).toHaveAttribute('href', /\/brief\/tsk_2/);
  const suggestion = profile.getByRole('article').filter({ hasText: proposed.summary });
  await expect(suggestion).toContainText('待确认');
  await expect(suggestion).toContainText('近 30 天，没有主任务附带这条经验');
  await profile.getByRole('button', { name: '查看更早的记忆' }).click();
  await expect(profile.getByRole('button', { name: '查看更早的记忆' })).toHaveCount(0);
  await expect(profile.getByRole('article')).toHaveCount(2);
  await expect(profile).not.toContainText('不应重复显示旧版');
  // StrictMode can start and abort an initial read on mount. Only pagination may send the cursor.
  expect([...new Set(reads)]).toEqual(['alpha/', 'alpha/earlier']);
  expect(reads.filter(read => read === 'alpha/earlier')).toHaveLength(1);
  await picker.selectOption('beta');
  await expect(profile).toContainText('当前无法查看这个项目的记忆');
  await expect(profile.getByRole('article')).toHaveCount(0);
  expect([...new Set(reads)]).toEqual(['alpha/', 'alpha/earlier', 'beta/']);
  expect(unscoped).toEqual([]);
});

test('成长时间线合并可见项目、独立翻页，并在行内处理经验', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: {
    userId: 'reviewer', displayName: '经验审阅人', csrfToken: 'test', features: { growth: true },
  } }));
  const projects = [{ id: 'alpha', name: '甲项目' }, { id: 'beta', name: '乙项目' }];
  await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: {
    projects, active: [], recent: [], inbox: [], employees: [],
  } }));
  await page.route('**/rd-api/api/employees/emp_1', (route) => route.fulfill({ json: {
    employee: { ...employee('emp_1', '阿程'), projectIds: ['alpha', 'beta', 'hidden'] },
  } }));
  const reads: Array<[string, string | null]> = [];
  const writes: unknown[] = [];
  let betaRevoked = false;
  const arrived = new Set<string>();
  let bothReady!: () => void;
  const concurrent = new Promise<void>((resolve) => { bothReady = resolve; });
  const event = (id: string, day: string, summary: string) => ({
    id, at: '2026-12-' + day + 'T09:00:00Z', kind: 'lesson.proposed', memoryId: id, revision: 1, taskId: 'tsk_1',
    summary, state: 'active', version: 2, useCount: 2, selectedRootCount: 2, sourceTaskPublicNumber: 'W-101',
    lastUsedTaskPublicNumber: 'W-202', canConfirm: false, canForget: false,
  });
  const a = { ...event('a', '03', '甲项目的经验正文'), revision: 2, taskPublicNumber: 'W-101' };
  const b = event('b', '04', '乙项目的经验正文');
  await page.route('**/rd-api/api/employees/emp_1/growth?*', async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const id = query.get('projectId')!;
    const before = query.get('before');
    reads.push([id, before]);
    if (id === 'beta' && betaRevoked) return route.fulfill({ status: 404, json: { error: { code: 'not_found' } } });
    if (!before) {
      arrived.add(id);
      if (arrived.has('alpha') && arrived.has('beta')) bothReady();
      await concurrent;
      const item = id === 'alpha' ? { ...a, state: writes.length ? 'active' : 'proposed', canConfirm: !writes.length } : b;
      return route.fulfill({ json: { items: [item], nextBefore: id + '-cursor' } });
    }
    expect(before).toBe(id + '-cursor');
    const older = id === 'alpha'
      ? { ...event('a-old', '01', '甲项目更早的记录'), kind: 'memory.used', memoryId: 'a', taskPublicNumber: 'W-150' }
      : event('b-old', '02', '乙项目更早的记录');
    return route.fulfill({ json: { items: [id === 'alpha' ? { ...a, state: writes.length ? 'active' : 'proposed', canConfirm: !writes.length } : b, older],
      nextBefore: id === 'beta' ? 'beta-final' : null } });
  });
  await page.route('**/rd-api/api/memories/a/growth?*', route => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get('employeeId')).toBe('emp_1');
    const revision = Number(query.get('revision'));
    return route.fulfill({ json: { writebackAvailable: true, memory: {
      id: 'a', revision: 2, text: '修订正文详情', state: 'proposed', scope: 'project', purgePending: false, sourceTaskId: 'tsk_1',
      selectedRevision: { revision, text: revision === 1 ? '历史修订的完整正文' : '修订正文详情' },
      stats: { numerator: 0, denominator: 0, rate: null, revision, windowDays: 30, selected: 2, executed: 1, verified: 0,
        reviewed: 1, unknown: 1, unrelated: 0 }, canRequestWriteback: false, canReviewWriteback: true,
    } } });
  });
  await page.route('**/rd-api/api/memories/a/repository-proposals?*', (route) => route.fulfill({ json: { proposals: [] } }));
  await page.route('**/rd-api/api/memories/a/growth/decision', (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { id: 'a', version: 3, state: 'active' } });
  });
  await page.goto('/#/v3/e/emp_1');
  await page.getByRole('tab', { name: '成长' }).click();
  const list = page.getByRole('list', { name: '成长时间线' });
  const summaries = list.locator('.v3-growth-summary .v3-wrap');
  await expect(summaries).toHaveText([b.summary, a.summary]);
  expect([...new Set(reads.map(([id]) => id))].sort()).toEqual(['alpha', 'beta']);
  const betaReads = () => reads.filter(([id]) => id === 'beta');
  const betaInitialReads = betaReads();
  expect(betaInitialReads.length).toBeGreaterThan(0);
  expect(betaInitialReads.every(([, before]) => before === null)).toBe(true);
  const beta = page.getByRole('checkbox', { name: '乙项目' });
  await beta.focus();
  await beta.press('Space');
  await expect(summaries).toHaveText([a.summary]);
  await page.getByRole('button', { name: '加载更多记录' }).click();
  await expect(summaries).toHaveText([a.summary, '甲项目更早的记录']);
  expect(reads.filter(([, before]) => before)).toEqual([['alpha', 'alpha-cursor']]);
  await beta.check();
  await page.getByRole('button', { name: '加载更多记录' }).click();
  await expect(summaries).toHaveText([b.summary, a.summary, '乙项目更早的记录', '甲项目更早的记录']);
  expect(reads.filter(([, before]) => before)).toEqual([['alpha', 'alpha-cursor'], ['beta', 'beta-cursor']]);
  const historical = list.getByRole('listitem').filter({ hasText: '甲项目更早的记录' });
  await expect(historical.getByRole('link', { name: '关联工作项 W-150' })).toHaveAttribute('href', /\/w\/W-150$/);
  await historical.getByRole('button', { name: /甲项目更早的记录/ }).click();
  await expect(historical.getByText('历史修订的完整正文')).toBeVisible();
  await expect(historical.getByText('修订正文详情', { exact: true })).toHaveCount(0);
  await expect(historical.getByText(/第 1 版经验 · 因相同原因返工/)).toBeVisible();
  await expect(historical.getByText(/已审阅 1 项。退回原因待确认 1 项/)).toBeVisible();
  await expect(historical.getByText('写入仓库时会用最新的第 2 版。')).toBeVisible();
  const row = list.getByRole('listitem').filter({ hasText: a.summary });
  const reader = list.getByRole('listitem').filter({ hasText: b.summary });
  await expect(reader.getByRole('button', { name: '确认生效' })).toHaveCount(0);
  await expect(row.getByText('近 30 天，2 项主任务附带了这条经验')).toBeVisible();
  await expect(row.getByRole('link', { name: '来源工作项 W-101' })).toHaveAttribute('href', /\/w\/W-101$/);
  await expect(row.getByRole('link', { name: /关联工作项/ })).toHaveCount(0);
  await expect(row.getByRole('link', { name: '最近提供给 W-202' })).toHaveAttribute('href', /\/w\/W-202$/);
  const expand = row.getByRole('button', { name: new RegExp(a.summary) });
  await expand.focus();
  await expand.press('Enter');
  await expect(row.getByText('修订正文详情')).toBeVisible();
  await expect(row.getByText('这条经验还没有写回提案。')).toBeVisible();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
  }
  await expand.press('Enter');
  await expect(row.getByText('修订正文详情')).toHaveCount(0);
  await row.getByRole('button', { name: '确认生效' }).press('Enter');
  await expect(row.getByText('已生效')).toBeVisible();
  await expect(row.getByRole('button', { name: '确认生效' })).toHaveCount(0);
  expect(writes).toEqual([{ projectId: 'alpha', action: 'confirm', expectedVersion: 2 }]);
  await expect(list.getByText('乙项目更早的记录')).toBeVisible();
  expect(betaReads()).toEqual([...betaInitialReads, ['beta', 'beta-cursor']]);
  betaRevoked = true;
  await page.getByRole('button', { name: '加载更多记录' }).click();
  await expect(reader).toHaveCount(0);
  await expect(beta).toHaveCount(0);
  expect(betaReads()).toEqual([...betaInitialReads, ['beta', 'beta-cursor'], ['beta', 'beta-final']]);
  await expect(row).toBeVisible();
});

test('the sign-in link follows hash navigation while logged out of the workspace', async ({ page }) => {
  const requests:string[] = [];
  await page.route('**/rd-api/api/**', route => {
    requests.push(new URL(route.request().url()).pathname);
    return route.fulfill(unauthenticated);
  });
  await page.goto('/#/v3/brief/tsk_1?shell=3');
  const signIn = page.getByRole('link', { name:'使用公司账号登录' });
  const href = (path:string) => loginPath + '?' + new URLSearchParams({returnTo:path}).toString();
  await expect(signIn).toHaveAttribute('href',href('/#/v3/brief/tsk_1'));
  await page.goto('/#/v3/chat/c_1');
  await expect(signIn).toHaveAttribute('href',href('/#/v3/chat/c_1'));
  await page.goBack();
  await expect(signIn).toHaveAttribute('href',href('/#/v3/brief/tsk_1'));
  expect(requests).toEqual(['/rd-api/api/auth/me']);
});

test('身份服务暂不可用时保留原链接，重试收到 401 才显示登录按钮', async ({page}) => {
  let attempts = 0;
  await page.route('**/rd-api/api/auth/me', route => route.fulfill(++attempts === 1 ? { status:503 } : unauthenticated));
  await page.goto(deepLink);
  await expect(page.getByRole('alert')).toContainText('暂时无法确认登录状态');
  const signIn = page.getByRole('link',{name:'使用公司账号登录'});
  await expect(signIn).toHaveCount(0);
  await page.getByRole('button',{name:'重新连接'}).click();
  await expect(signIn).toHaveAttribute('href',loginPath+'?'+new URLSearchParams({returnTo:deepLink}).toString());
});

test('a 401 preserves the full delivery link and signing in requires an explicit click', async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  const target = new URL(deepLink, baseURL).href;
  const receivedAuth: (string | undefined)[] = [];
  const loginRequests: string[] = [];
  let authorizedReads = 0;

  await page.clock.install();
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', async route =>
    route.fulfill((await route.request().allHeaders()).cookie?.includes(browserSession) ? validSession : unauthenticated));
  await page.route(`**${workStreamPath}`, streamEnded);
  await page.route('**/rd-api/api/sessions/tsk_1', async (route) => {
    const headers = await route.request().allHeaders();
    receivedAuth.push(headers.authorization);
    if (!headers.cookie?.includes(browserSession)) return route.fulfill(unauthenticated);
    authorizedReads++;
    const base = sessionView();
    return route.fulfill({ json: sessionView({
      task: { ...base.task, state: 'done', waitReason: null, deliveryVersion: 2 },
      session: { ...base.session, gates: [], sandboxes: [] },
      deliveries: [
        { version: 1, kind: 'coding', status: 'accepted', baseSha, commitSha: '1'.repeat(40), submittedAt: null, reworkComment: null },
        { version: 2, kind: 'coding', status: 'accepted', baseSha, commitSha: '2'.repeat(40), submittedAt: null, reworkComment: null },
      ],
    }) });
  });
  await page.route(`**${loginPath}?*`, (route) => {
    const original = new URL(route.request().url()).searchParams.get('returnTo');
    expect(original).toBe(deepLink);
    loginRequests.push(route.request().url());
    return route.fulfill({ status: 303, headers: {
      Location: deepLink, 'Set-Cookie': `${browserSession}; Path=/; HttpOnly; SameSite=Lax`,
    } });
  });

  await page.goto(deepLink);
  const signIn = page.getByRole('link', { name: '使用公司账号登录' });
  await expect(signIn).toBeVisible();
  await expect(page).toHaveURL(target);
  expect(new URL(await signIn.getAttribute('href') ?? '', baseURL).searchParams.get('returnTo')).toBe(deepLink);
  await page.clock.fastForward(12_000);
  await expect(page).toHaveURL(target);
  expect(loginRequests).toHaveLength(0);
  expect(authorizedReads).toBe(0);

  await signIn.click();
  const results = page.getByTestId('result');
  await expect(results.getByRole('heading', { name: '开发成果 v1', exact: true })).toBeVisible();
  await expect(results.getByRole('heading', { name: '开发成果 v2', exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(target);
  expect(loginRequests).toHaveLength(1);
  expect(authorizedReads).toBeGreaterThan(0);
  expect(receivedAuth.every((header) => header === undefined)).toBe(true);
  expect(await page.evaluate(() => document.cookie)).not.toContain(browserSession);
});

test('a session stream 401 stops background requests and keeps the login action on the current page', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  const target = new URL(deepLink, baseURL).href;
  await context.addCookies([{ name: 'rd_test_session', value: 'mock-same-origin', url: baseURL, httpOnly: true }]);
  await page.clock.install();
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);

  await page.route('**/rd-api/api/auth/me', route => route.fulfill(validSession));
  let workStreamRequests = 0;
  const backgroundRequests: string[] = [];
  let rejectStreams!: () => void;
  const expired = new Promise<void>((resolve) => { rejectStreams = resolve; });
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/rd-api/api/')) backgroundRequests.push(pathname);
  });
  await page.route(`**${workStreamPath}`, async (route) => {
    const headers = await route.request().allHeaders();
    expect(headers.cookie).toContain(browserSession);
    expect(headers.authorization).toBeUndefined();
    expect(headers.accept).toBe('text/event-stream');
    workStreamRequests++;
    await expired;
    return route.fulfill(unauthenticated);
  });

  try {
    await page.goto(deepLink);
    await expect(page.getByRole('heading', { name: '实现健康检查接口', exact: true })).toBeVisible();
    await expect.poll(() => workStreamRequests).toBeGreaterThan(0);
  } finally { rejectStreams(); }
  await expect(page.getByRole('link', { name: '使用公司账号登录' })).toBeVisible();
  const before = backgroundRequests.slice();
  await page.clock.fastForward(12_000);
  await expect(page).toHaveURL(target);
  await expect(page.getByRole('heading', { name: '登录 SkyCoder' })).toBeVisible();
  expect(backgroundRequests).toEqual(before);
  expect(backgroundRequests).not.toContain(loginPath);
});

test('the authenticated V3 preview renders a read-only snapshot with empty results and unknown metrics', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  const preview = { preparedAt: '2026-12-01T10:45:00.000Z', sourceModifiedAt: '2026-12-01T08:30:00.000Z', recentResults: [] };
  let overviewReads = 0;
  const writes: string[] = [];
  await context.addCookies([{ name: 'rd_test_session', value: 'mock-same-origin', url: baseURL, httpOnly: true }]);
  await page.clock.install();
  page.on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  await page.route('**/rd-api/**', (route) => route.abort('blockedbyclient'));
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', (route) => route.fulfill({ status: 404, json: { error: { code: 'not_found' } } }));
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: {
    userId: 'preview-user', displayName: '预览用户', csrfToken: 'synthetic-preview-csrf', features: { readOnlyPreview: true },
  } }));
  await page.route('**/rd-api/api/metrics*', (route) => route.fulfill({ json: {
    windowDays: 7, generatedAt: preview.preparedAt, sampleSize: { reviewed: 0, accepted: 0 }, acceptedCount: 0,
    firstPassRate: null, averageReworkRounds: null, noInterventionRate: null, weeklyWallMs: null,
    weeklyWallLimitMs: null, modelCostMilli: null,
  } }));
  await page.route('**/rd-api/api/overview', async (route) => {
    if (route.request().method() !== 'GET') return route.fulfill({ status: 403 });
    const headers = await route.request().allHeaders();
    if (!headers.cookie?.includes(browserSession)) return route.fulfill(unauthenticated);
    expect(headers.authorization).toBeUndefined();
    overviewReads++;
    return route.fulfill({ json: {
      preview,
      sessions: { inbox: [], active: [], recent: [] },
      pending: { count: 0, items: [] },
      projects: [{ id: 'prj_preview', name: '预发项目快照' }],
      employees: [{ id: 'emp_preview', name: '预发员工快照', state: 'ready', skillLabel: '开发' }],
    } });
  });

  await page.goto('/#/v3');
  await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
  await expect(page.getByTestId('simulated-badge')).toHaveText('预发只读预览');
  const timestamp = page.getByRole('status').filter({ hasText: '源快照文件时间' }).locator('time');
  await expect(timestamp).toHaveAttribute('datetime', preview.sourceModifiedAt);
  const navigation = page.getByRole('navigation', { name: '研发工作台' });
  await expect(navigation.getByRole('link', { name: '预发项目快照' })).toBeVisible();
  await expect(page.getByTestId('employee-card-emp_preview').getByRole('link', { name: '预发员工快照' })).toBeVisible();
  await expect(page.getByTestId('desk-inbox-empty')).toHaveText('没有需要你处理的事');
  await expect(page.getByTestId('desk-recent-empty')).toBeVisible();
  const metrics = page.getByTestId('desk-metrics');
  await expect(metrics.getByText('费用未知', { exact: true })).toBeVisible();
  await expect(metrics.getByText('样本不足', { exact: true })).toHaveCount(2);
  await expect(metrics.getByText('数据未提供', { exact: true })).toBeVisible();
  await expect(page.getByTestId('ask-box')).toHaveCount(0);
  await expect(navigation.getByRole('button', { name: /接入项目|新建员工/ })).toHaveCount(0);

  const readsAtReady = overviewReads;
  await page.clock.fastForward(6000);
  await expect.poll(() => overviewReads).toBeGreaterThan(readsAtReady);
  expect(writes).toEqual([]);
});

test('recent preview results open the exact published version and never inherit another version’s evidence', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  const preparedAt = '2026-12-01T10:45:00.000Z';
  const firstCommit = '1'.repeat(40);
  const secondCommit = '2'.repeat(40);
  const title = '补齐只读验收记录';
  const base = sessionView();
  const published = { publicNumber: base.task.publicNumber, title, projectId: 'prj_preview', kind: 'coding', submittedAt: preparedAt };
  const requests: string[] = [];
  await context.addCookies([{ name: 'rd_test_session', value: 'mock-same-origin', url: baseURL, httpOnly: true }]);
  await page.clock.install();
  page.on('request', (request) => requests.push(`${request.method()} ${new URL(request.url()).pathname}`));
  await page.route('**/rd-api/**', (route) => route.abort('blockedbyclient'));
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/sessions/*/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: {
    userId: 'preview-user', displayName: '预览用户', csrfToken: 'synthetic-preview-csrf', features: { readOnlyPreview: true },
  } }));
  await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: {
    preview: { preparedAt, sourceModifiedAt: preparedAt, recentResults: [
      { ...published, version: 2, status: 'submitted' }, { ...published, version: 1, status: 'rejected' },
    ] },
    sessions: { inbox: [], active: [], recent: [
      sessionCard('tsk_failed', 'W-215', '无交付的失败工作项', 'failed', null, { projectId: 'prj_preview' }),
    ] },
    pending: { count: 0, items: [] }, projects: [{ id: 'prj_preview', name: '预发项目快照' }], employees: [],
  } }));
  await page.route('**/rd-api/api/metrics*', (route) => route.fulfill({ json: {
    windowDays: 7, generatedAt: preparedAt, sampleSize: { reviewed: 1, accepted: 0 }, acceptedCount: 0,
    firstPassRate: null, averageReworkRounds: null, noInterventionRate: null, weeklyWallMs: null,
    weeklyWallLimitMs: null, modelCostMilli: 12,
  } }));
  await page.route(`**/rd-api/api/sessions/${base.task.publicNumber}`, (route) => route.fulfill({ json: sessionView({
    task: { ...base.task, title, state: 'review', waitReason: null, deliveryVersion: 2 },
    session: { ...base.session, gates: [], sandboxes: [] },
    p1Features: { readOnlyPreview: true, deliveryComments: false, falsePass: false, observations: false },
    evidence: { passed: true, checks: [{ text: '最新工作项证据不能充当旧版证据', result: 'pass' }] },
    deliveries: [
      { version: 2, kind: 'coding', status: 'submitted', baseSha, submittedAt: null, reworkComment: null,
        previewVerification: { status: 'unverified', commitSha: secondCommit, checks: [] } },
      { version: 1, kind: 'coding', status: 'rejected', baseSha, submittedAt: preparedAt, reworkComment: '需要补充验收说明',
        codingArtifacts: {
          baseSha, commitSha: firstCommit, status: 'available', filesTruncated: false,
          files: [{ path: 'src/health.ts', additions: 1, deletions: 1, binary: false }],
          totals: { files: 1, additions: 1, deletions: 1, binaryFiles: 0 },
          patch: { status: 'available', truncated: false, redacted: false, text: [
            'diff --git a/src/health.ts b/src/health.ts', '--- a/src/health.ts', '+++ b/src/health.ts',
            '@@ -1 +1 @@', '-return false;', '+return true;',
          ].join('\n') },
        },
        previewVerification: { status: 'passed', commitSha: firstCommit, checks: [{ text: '第一版检查记录', result: 'pass' }] } },
    ],
  }) }));

  await page.goto('/#/v3/desk');
  await expect(page.getByTestId('desk-metrics').getByText('12 毫', { exact: true })).toBeVisible();
  await expect(page.getByText('无交付的失败工作项', { exact: true })).toHaveCount(0);
  const deskLink = page.locator(`a[href="#/v3/w/${base.task.publicNumber}?delivery=1"]`);
  await expect(deskLink).toContainText(title);
  await deskLink.click();
  const result = page.getByTestId('result');
  await expect(result.getByRole('heading', { name: '开发成果 v1', exact: true })).toBeVisible();
  await expect(result.getByText('第一版检查记录', { exact: true })).toBeVisible();
  await expect(result.getByText('最新工作项证据不能充当旧版证据', { exact: true })).toHaveCount(0);
  await expect(result.getByRole('heading', { name: '开发成果 v2', exact: true })).toHaveCount(0);
  await result.getByText('展开文本差异', { exact: true }).click();
  await expect(result.getByLabel('版本差异').getByText('+return true;', { exact: true })).toBeVisible();
  await expect(result.getByRole('button', { name: /批注/ })).toHaveCount(0);
  await result.getByRole('link', { name: 'v2', exact: true }).click();
  await expect(result.getByRole('heading', { name: '开发成果 v2', exact: true })).toBeVisible();
  await expect(result.getByText(/未验证/)).toBeVisible();
  await expect(result.getByText('第一版检查记录', { exact: true })).toHaveCount(0);
  expect(requests.filter((request) => !request.startsWith('GET ') || /\/deliveries\/(compare|\d+\/comments)\b|\/sandboxes\//.test(request))).toEqual([]);
});

async function productionAssets(mode: 'oidc' | 'local', sentinel: string) {
  const priorMode = process.env.VITE_RD_AUTH_MODE;
  const priorToken = process.env.VITE_STARMATE_DEV_SESSION;
  process.env.VITE_RD_AUTH_MODE = mode;
  process.env.VITE_STARMATE_DEV_SESSION = sentinel;
  try {
    const built = await build({ mode: 'production', logLevel: 'silent', build: { write: false } });
    const bundles = Array.isArray(built) ? built : [built];
    return bundles.flatMap((bundle) => {
      if (!('output' in bundle)) throw new Error('Expected a production build with emitted assets');
      return bundle.output.map((item) => ({
        name: item.fileName,
        text: item.type === 'chunk' ? item.code : Buffer.from(item.source).toString('utf8'),
      }));
    });
  } finally {
    if (priorMode === undefined) delete process.env.VITE_RD_AUTH_MODE;
    else process.env.VITE_RD_AUTH_MODE = priorMode;
    if (priorToken === undefined) delete process.env.VITE_STARMATE_DEV_SESSION;
    else process.env.VITE_STARMATE_DEV_SESSION = priorToken;
  }
}

test('the production OIDC HTML and all emitted assets exclude the local session token', async () => {
  const sentinel = `starmeta-test-only-local-session-${crypto.randomUUID()}`;
  const local = await productionAssets('local', sentinel);
  expect(local.some(({ name, text }) => name.endsWith('.js') && text.includes(sentinel))).toBe(true);
  const oidc = await productionAssets('oidc', sentinel);
  expect(oidc.some(({ name }) => name === 'index.html')).toBe(true);
  expect(oidc.some(({ name }) => name.endsWith('.js'))).toBe(true);
  expect(oidc.filter(({ text }) => text.includes(sentinel) || text.includes('dev-session')).map(({ name }) => name)).toEqual([]);
});

test('企业工作项与只读快照都不请求全局提议清单或提供未授权的决定入口', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: {
    userId: 'member', displayName: '成员', csrfToken: 'test',
  } }));
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/sessions/*/stream', streamEnded);
  const proposalReads: string[] = [];
  page.on('request', (request) => { if (new URL(request.url()).pathname === '/rd-api/api/proposals') proposalReads.push(request.url()); });
  for (const preview of [false, true]) {
    await page.route('**/rd-api/api/sessions/W-300', (route) => route.fulfill({ json: sessionView({
      task: { ...sessionView().task, workKind: 'proposal', state: 'review', title: '项目内的提议' },
      session: { gates: [], sandboxes: [] },
      p1Features: { readOnlyPreview: preview, canDecideDelivery: true },
    }) }));
    await page.goto('/#/v3/w/W-300');
    await expect(page.getByRole('heading', { name: '项目内的提议' })).toBeVisible();
    await expect(page.getByRole('button', { name: '同意，开工' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '不做' })).toHaveCount(0);
    await page.goto('/#/v3/w');
    await expect(page.getByRole('heading', { name: '工作项', exact: true })).toBeVisible();
  }
  expect(proposalReads).toEqual([]);
});

test('企业审计按当前项目显示，撤权后旧记录移除，预发快照不读取审计', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: { userId: 'owner', displayName: '项目主管', csrfToken: 'test' } }));
  let accessible = true;
  let preview = false;
  let reads = 0;
  await page.route('**/rd-api/api/overview', route => route.fulfill({ json: {
    projects: accessible ? [{ id: 'one', name: '甲项目' }] : [], employees: [],
    ...(preview ? { preview: { preparedAt: '2026-12-02T00:00:00Z', sourceModifiedAt: '2026-12-01T00:00:00Z', recentResults: [] } } : {}),
  } }));
  await page.route('**/rd-api/api/audit*', route => {
    reads++;
    return route.fulfill({ json: { items: accessible ? [{ id: 1, at: '2026-12-01T12:00:00Z', action: 'member.claim', summary: '甲项目授权记录' }] : [], nextBefore: null } });
  });
  await page.goto('/#/v3/settings');
  await expect(page.getByRole('tabpanel').getByText('项目主管', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '审计' }).click();
  await expect(page.getByText('甲项目授权记录')).toBeVisible();
  accessible = false;
  await expect(page.getByText('还没有审计记录。')).toBeVisible({ timeout: 12000 });
  await expect(page.getByText('甲项目授权记录')).toHaveCount(0);
  const allowedReads = reads;
  preview = true;
  await page.reload();
  await expect(page.getByText(/预发只读数据/)).toBeVisible();
  await page.getByRole('tab', { name: '审计' }).click();
  await expect(page.getByText('预发快照不提供审计记录。')).toBeVisible();
  expect(reads).toBe(allowedReads);
});

test('三栏在第二个项目撤权后清空旧审计与翻页游标，预览不读取审计', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: { userId:'owner', displayName:'项目主管', csrfToken:'test' } }));
  let narrow = false, preview = false, reads = 0;
  await page.route('**/rd-api/api/overview', route => route.fulfill({ json: {
    projects: [{ id:'one', name:'甲项目' }, ...narrow ? [] : [{ id:'two', name:'乙项目' }]], employees:[],
    ...(preview ? { preview:{ preparedAt:'2026-12-02T00:00:00Z', sourceModifiedAt:'2026-12-01T00:00:00Z', recentResults:[] } } : {}),
  } }));
  await page.route('**/rd-api/api/audit*', route => {
    reads++;
    return route.fulfill({ json:{
      items:narrow ? [] : [{id:1,at:'2026-12-01T12:00:00Z',action:'member.claim',summary:'乙项目授权记录'}],
      nextBefore:narrow ? null : JSON.stringify({id:1}),
    } });
  });
  await page.goto('/#/v3/admin/settings/audit?shell=3');
  await expect(page.getByText('乙项目授权记录')).toBeVisible();
  await expect(page.getByRole('button',{name:'加载更多'})).toBeVisible();
  narrow = true;
  await expect(page.getByText('还没有审计记录。')).toBeVisible({timeout:12000});
  await expect(page.getByText('乙项目授权记录')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'加载更多'})).toHaveCount(0);
  const allowedReads = reads;
  preview = true;
  await expect(page.getByText('预览不提供审计记录。')).toBeVisible({timeout:12000});
  expect(reads).toBe(allowedReads);
});

test('the sidebar shows the signed-in account and signs out through the CSRF-protected endpoint', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  await context.addCookies([{ name: 'rd_test_session', value: 'admin', url: baseURL, httpOnly: true }]);
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  let signedIn = true;
  await page.route('**/rd-api/api/auth/me', (route) => signedIn
    ? route.fulfill({ json: { userId: 'admin', displayName: '平台值班', csrfToken: 'synthetic-logout-csrf', platformAdmin: true,
      features: { growth: false, projectMembers: true, projectIntegrations: false, employeeRoles: false, killSwitch: true, employeeState: true } } })
    : route.fulfill(unauthenticated));
  await page.route('**/rd-api/api/overview', (route) => signedIn
    ? route.fulfill({ json: { projects: [], inbox: [], active: [], recent: [], employees: [], employeesFailed: false, killSwitch: false } })
    : route.fulfill(unauthenticated));
  const logouts: string[] = [];
  await page.route('**/rd-api/api/auth/logout', async (route) => {
    logouts.push((await route.request().allHeaders())['x-csrf-token'] ?? '');
    signedIn = false;
    return route.fulfill({ status: 204 });
  });

  await page.goto('/#/v3/settings');
  const account = page.getByTestId('account-card');
  await expect(account).toContainText('平台值班');
  await expect(account).toContainText('平台管理员');
  await page.getByRole('tab', { name: '紧急停用' }).click();
  await expect(page.getByRole('switch', { name: '紧急停用' })).toBeVisible();
  await account.getByRole('button', { name: '退出登录' }).click();
  await expect(page.getByRole('link', { name: '使用公司账号登录' })).toBeVisible();
  expect(logouts).toEqual(['synthetic-logout-csrf']);
});

test('a member who cannot approve sees who can, why, how long it has waited, and can remind them once (T14)', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  await context.addCookies([{ name: 'rd_test_session', value: 'dispatcher', url: baseURL, httpOnly: true }]);
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/sessions/*/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: { userId: 'dispatcher', displayName: '派活成员', csrfToken: 'synthetic-remind-csrf' } }));
  const since = new Date(Date.now() - 3 * 3600_000).toISOString();
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: { ...sessionView({
    p1Features: { deliveryComments: false, falsePass: false, observations: false, approvableGateIds: [], canRemind: true },
  }), handling: { kind: 'gate', since, actionableByMe: false, reason: 'initiator_cannot_approve',
    handlers: [{ userId: 'u-li', displayName: '李四', role: 'approver' }, { userId: 'u-wang', displayName: '王五', role: 'owner' }] } } }));
  const reminders: string[] = [];
  await page.route('**/rd-api/api/sessions/tsk_1/attention/remind', async (route) => {
    reminders.push((await route.request().allHeaders())['x-csrf-token'] ?? '');
    return route.fulfill({ json: { recipients: 2, deduplicated: false, remindedAt: new Date().toISOString(), nextAllowedAt: new Date().toISOString() } });
  });

  await page.goto('/#/v3/w/tsk_1');
  const notice = page.getByTestId('dock').getByTestId('handler-notice');
  await expect(notice).toContainText('等李四（审批人）、王五（负责人）处理');
  await expect(notice).toContainText('发起人不能批准自己的高风险操作');
  await expect(notice).toContainText('已等 3 小时');
  await expect(page.getByTestId('dock').getByRole('button', { name: '批准' })).toHaveCount(0);
  await notice.getByRole('button', { name: '提醒他们' }).click();
  await expect(page.getByText('已提醒 2 人')).toBeVisible();
  expect(reminders).toEqual(['synthetic-remind-csrf']);
});

test('the desk splits waiting work into mine and others, sorted by wait with a long-wait mark (T12)', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  await context.addCookies([{ name: 'rd_test_session', value: 'dispatcher', url: baseURL, httpOnly: true }]);
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: { userId: 'dispatcher', displayName: '派活成员', csrfToken: 'synthetic-desk-csrf' } }));
  const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
  const handling = (hours: number, actionableByMe: boolean) => ({ kind: 'gate', since: ago(hours), actionableByMe,
    handlers: actionableByMe ? [{ userId: 'dispatcher', displayName: '派活成员', role: 'approver' }] : [{ userId: 'u-li', displayName: '李四', role: 'approver' }],
    ...(actionableByMe ? {} : { reason: 'initiator_cannot_approve' }) });
  const inbox = [
    sessionCard('tsk_a', 'W-301', '短等待', 'waiting', 'gate', { handling: handling(0.5, true) }),
    sessionCard('tsk_b', 'W-302', '长等待', 'waiting', 'gate', { handling: handling(5, true) }),
    sessionCard('tsk_c', 'W-303', '等审批人', 'waiting', 'gate', { handling: handling(2, false) }),
  ];
  await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: {
    projects: [], dispatchableProjectIds: [], sessions: { inbox, active: [], recent: [] }, employees: [], employeesFailed: false,
  } }));

  await page.goto('/#/v3/desk');
  const mine = page.getByTestId('desk-inbox-mine');
  await expect(page.getByRole('heading', { name: '等我' })).toBeVisible();
  await expect(mine.locator('a.v3-row')).toHaveCount(2);
  await expect(mine.locator('a.v3-row').first()).toHaveAttribute('data-testid', 'inbox-W-302');
  await expect(page.getByTestId('inbox-wait-W-302')).toHaveText('已等 5 小时');
  await expect(page.getByTestId('inbox-wait-W-302')).toHaveClass(/v3-wait-long/);
  await expect(page.getByTestId('inbox-wait-W-301')).not.toHaveClass(/v3-wait-long/);
  const others = page.getByTestId('desk-inbox-others');
  const toggle = others.getByRole('button', { name: /等别人/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('inbox-W-303')).toHaveCount(0);
  await toggle.click();
  await expect(page.getByTestId('inbox-W-303')).toContainText('等 李四');
});

test('a viewer without review rights sees who can review and the enterprise workbench without comments', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  await context.addCookies([{ name: 'rd_test_session', value: 'viewer', url: baseURL, httpOnly: true }]);
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', streamEnded);
  await page.route('**/rd-api/api/sessions/*/stream', streamEnded);
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: { userId: 'viewer', displayName: '只读成员', csrfToken: 'synthetic-viewer-csrf' } }));
  const base = sessionView();
  const commitSha = 'c'.repeat(40);
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ json: { ...sessionView({
    task: { ...base.task, state: 'review', waitReason: 'review', deliveryVersion: 1 },
    session: { ...base.session, gates: [] },
    p1Features: { deliveryComments: false, falsePass: false, observations: false, canDecideDelivery: false },
    deliveries: [{ version: 1, kind: 'coding', status: 'submitted', baseSha, commitSha, submittedAt: '2026-12-01T00:00:00.000Z', reworkComment: null,
      codingArtifacts: { baseSha, commitSha, status: 'available', filesTruncated: false,
        files: [{ path: 'src/a.ts', additions: 1, deletions: 0, binary: false }], totals: { files: 1, additions: 1, deletions: 0, binaryFiles: 0 },
        patch: { status: 'available', truncated: false, redacted: false, text: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+ok\n' } } }],
  }), handling: { kind: 'review', since: new Date(Date.now() - 2 * 3600_000).toISOString(), actionableByMe: false, reason: 'role_required',
    handlers: [{ userId: 'u-li', displayName: '李四', role: 'approver' }] } } }));
  await page.goto('/#/v3/w/tsk_1');
  const dock = page.getByTestId('dock');
  await expect(dock.getByTestId('handler-notice')).toContainText('等李四（审批人）处理');
  await expect(dock.getByRole('button', { name: '通过', exact: true })).toHaveCount(0);
  await page.getByTestId('work-tab-result').click();
  await expect(page.getByTestId('review-workbench')).toBeVisible();
  await expect(page.getByTestId('review-workbench').getByRole('button', { name: /^批注 / })).toHaveCount(0);
});

test('项目接入按平台登记权限展示说明，窄屏保留草稿、不调用管理接口', async ({page})=>{
  await page.setViewportSize({width:360,height:740});
  await installRoutes(page,{projectRegistration:{allowed:false,issuer:'https://id.example.test'},manageableProjectIds:['prj_demo']});
  await page.route('**/rd-api/api/auth/me',route=>route.fulfill({json:{userId:'user1',displayName:'项目负责人',csrfToken:'synthetic-test'}}));
  const calls:string[]=[];
  page.on('request',r=>{
    const path=new URL(r.url()).pathname;
    if(path.includes('repository-connections')||path.includes('owner-directory')||r.method()==='POST')calls.push(path);
  });
  await page.goto('/#/v3?shell=3');
  await page.getByLabel('输入消息',{exact:true}).fill('未发送的草稿');
  const nav=page.getByRole('button',{name:'打开导航'});
  await nav.click();
  await expect(page.getByRole('button',{name:'接入项目',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'项目接入说明'}).click();
  const guide=page.getByRole('dialog',{name:'怎样接入新项目'});
  await expect(guide).toContainText('平台管理员');
  await expect(guide).toContainText('基线分支');
  await expect(guide.locator('input,select')).toHaveCount(0);
  await expect(guide.getByRole('button',{name:'验证并接入'})).toHaveCount(0);
  expect(await guide.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press('Escape');
  await expect(guide).toBeHidden();
  await expect(nav).toBeFocused();
  await expect(page.getByLabel('输入消息',{exact:true})).toHaveValue('未发送的草稿');
  expect(calls).toEqual([]);
});

test('项目接入复用企业授权失败回调，HTTP 不显示令牌，撤权后收起表单',async ({page})=>{
  await installRoutes(page);
  await page.route('**/rd-api/api/auth/me',route=>route.fulfill({json:{userId:'u1',displayName:'登记员',csrfToken:'test-only'}}));
  let allowed=true;
  await page.route('**/rd-api/api/overview',route=>route.fulfill({json:{projects:[],employees:[],
    projectRegistration:{allowed,issuer:'https://id.example.test'}}}));
  await page.route('**/rd-api/api/repository-connections/options',route=>route.fulfill({json:{
    secureOrigin:false,githubToken:false,githubApp:null,ezoneOrigin:null,
  }}));
  const writes:string[]=[];
  page.on('request',r=>{if(r.method()==='POST')writes.push(r.url());});
  await page.goto('/?ref=work&repository-connection=denied#/v3?shell=3');
  const dialog=page.getByRole('dialog',{name:'接入项目仓库'});
  await expect(dialog).toContainText('GitHub 授权未完成');
  await expect(page).toHaveURL(/\/\?ref=work#\/v3$/);
  await dialog.getByRole('button',{name:'Ezone'}).click();
  await expect(dialog).toContainText('HTTPS');
  await expect(dialog).toContainText('已选负责人 登记员');
  await expect(dialog.locator('input[type=password]')).toHaveCount(0);
  await expect(dialog.getByRole('button',{name:'验证并接入'})).toBeDisabled();
  allowed=false;
  await expect(dialog).toBeHidden({timeout:11000});
  await expect(page.getByRole('button',{name:'项目接入说明'})).toBeVisible();
  expect(writes).toEqual([]);
});

test('项目接入在企业只读预览中关闭，显式回调不能越权', async ({page})=>{
  await installRoutes(page);
  await page.route('**/rd-api/api/auth/me',route=>route.fulfill({json:{userId:'v1',displayName:'预览',csrfToken:'test-only'}}));
  await page.route('**/rd-api/api/overview',route=>route.fulfill({json:{projects:[],employees:[],preview:{readOnly:true},
    projectRegistration:{allowed:true,issuer:'https://id.example.test'}}}));
  await page.goto('/?repository-connection=failed#/v3?shell=3');
  await expect(page.getByRole('heading',{name:'今天要做什么？'})).toBeVisible();
  await expect(page.getByRole('button',{name:'接入项目',exact:true})).toHaveCount(0);
  await expect(page.getByRole('dialog',{name:'接入项目仓库'})).toHaveCount(0);
});

test('项目接入在已有检出时指定首任负责人，通过会话防护提交，项目不可见时留在工作台', async ({page})=>{
  await installRoutes(page,{projectRegistration:{allowed:true,issuer:'https://id.example.test'}});
  await page.route('**/rd-api/api/auth/me',route=>route.fulfill({json:{userId:'reg1',displayName:'登记员',csrfToken:'session-csrf'}}));
  await page.route('**/rd-api/api/repository-connections/options',route=>route.fulfill({json:{
    secureOrigin:false,githubToken:false,githubApp:null,ezoneOrigin:null,
  }}));
  const created:unknown[]=[];
  await page.route('**/rd-api/api/projects',route=>{
    if (route.request().method() !== 'POST') return route.fallback();
    expect(route.request().headers()['x-csrf-token']).toBe('session-csrf');
    expect(route.request().headers().authorization).toBeUndefined();
    created.push(route.request().postDataJSON());
    return route.fulfill({status:201,json:{project:{id:'prj_new',name:'订单检查'}}});
  });
  await page.goto('/#/v3?shell=3');
  await page.getByRole('button',{name:'接入项目',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'接入项目仓库'});
  await expect(dialog).toContainText('已选负责人 登记员');
  await dialog.getByRole('button',{name:'已有检出'}).click();
  await dialog.getByText('高级选项（手填 OIDC sub）').click();
  await dialog.getByLabel('首任负责人 OIDC sub').fill('owner-2');
  await dialog.getByLabel('项目名称').fill('订单检查');
  await dialog.getByLabel('本地 Git 仓库路径').fill('/source/orders');
  await dialog.getByRole('button',{name:'接入',exact:true}).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status').filter({hasText:'已接入项目 订单检查'})).toBeVisible();
  expect(created).toHaveLength(1);
  expect(created[0]).toMatchObject({firstOwner:{issuer:'https://id.example.test',sub:'owner-2'},name:'订单检查',repoPath:'/source/orders'});
  await expect(page).toHaveURL(/#\/v3$/);
  await expect(page.getByRole('button',{name:'订单检查',exact:true})).toHaveCount(0);
});
