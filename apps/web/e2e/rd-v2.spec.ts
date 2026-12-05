import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { InstallSkillBody } from '@starmeta-ai/contracts/rd';
import type { GatePolicy } from '@starmeta-ai/contracts/rd';
import type { SessionBudgetView, SessionCard, SessionView } from '../src/v2/types';
import { baseSha, commitSha, employee, fixture, hash, review, session } from './fixtures/session';

// Hidden v2 entry regression: every case enters through `#/v2`, assertions stay as before.
const screens = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.local/v2-web-screens');
mkdirSync(screens, { recursive: true });

test('home dispatch uses requestId, auto kind and runner; shows reassignment', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.goto('/#/v2/');
  await expect(page.getByRole('heading', { name: '要做什么？' })).toBeVisible();
  await page.screenshot({ path: resolve(screens, 'home-light.png') });
  await page.getByRole('button', { name: '切换深色主题' }).click();
  await expect(page.locator('.v2')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ path: resolve(screens, 'home-dark.png') });
  await page.getByLabel('目标').fill('@阿审 修复导出');
  await page.getByRole('button', { name: '发送任务' }).click();
  await expect(page.getByText('阿审 未绑定该项目，已改派给 阿程')).toBeVisible();
  await expect(page).toHaveURL(/#\/v2\/s\/T-2001/);
  const call = calls.find((item) => item.path === '/api/sessions')!;
  expect(call.body).toMatchObject({ goal: '@阿审 修复导出', runnerPref: 'auto' });
  expect(call.body.taskKind).toBeUndefined(); expect(call.body.requestId).toEqual(call.key); expect(call.key).toBeTruthy();
});

test('WPS settings save mappings and session source shows only structured thread data', async ({ page }) => {
  await fixture(page, { customize: (view) => { view.session.sourceKind = 'im_wps'; view.session.sourceRef = { chatId: 'chat-1', messageId: 'm1' }; } });
  const calls: Array<Record<string, unknown>> = [];
  const settings = { enabled: false, secretConfigured: true, ownerUserIds: ['owner-1'], botName: '星伴', chatProjects: {} };
  await page.route('**/rd-api/api/settings/inbound', async (route) => route.fulfill({ json: { wps: settings, gitlab: { enabled: false, secretConfigured: false } } }));
  await page.route('**/rd-api/api/settings/inbound/wps', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>; calls.push(body);
    return route.fulfill({ json: { wps: { ...body, secretConfigured: true } } });
  });
  await page.route('**/rd-api/api/sessions/session_1/source', async (route) => route.fulfill({ json: {
    source: { chatId: 'chat-1', messageId: 'm1', sentAt: '2026-11-09T10:00:00.000Z', goal: '整理任务' },
    cards: [{ kind: 'session.created', summary: '会话已创建', state: 'sent', at: '2026-11-09T10:00:00.000Z' }],
  } }));
  await page.goto('/#/v2/settings/connections');
  await page.getByLabel('启用模拟 WPS').check();
  await page.getByLabel('所有者用户 ID').fill('owner-1\nowner-2');
  await page.getByRole('button', { name: '添加映射' }).click();
  await page.getByLabel('会话 ID 1').fill('chat-1');
  await page.getByLabel('映射项目 1').selectOption('project_1');
  await page.getByRole('button', { name: '保存 WPS 设置' }).click();
  await expect.poll(() => calls[0]).toEqual({ enabled: true, ownerUserIds: ['owner-1', 'owner-2'], botName: '星伴', chatProjects: { 'chat-1': 'project_1' } });
  await expect(page.getByText('已配置（模拟）', { exact: false })).toBeVisible();
  await page.goto('/#/v2/s/T-2001');
  await expect(page.getByText('WPS · chat-1')).toBeVisible();
  await page.getByRole('button', { name: '查看来源线程' }).click();
  const dialog = page.getByRole('dialog', { name: 'WPS 来源线程' });
  await expect(dialog).toContainText('消息 ID：m1');
  await expect(dialog).toContainText('整理任务');
  await expect(dialog).toContainText('会话已创建');
});

test('gate approve sends the current version; rejection requires a note', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.goto('/#/v2/s/T-2001');
  await expect(page.locator('.v2-nav a.on')).toHaveCount(1);
  await expect(page.locator('.v2-nav a.on')).toHaveAttribute('href', '#/v2/sessions');
  const dock = page.getByRole('region', { name: '处理会话' });
  await expect(dock).toContainText('变更依赖');
  await expect(page.locator('.v2-panel-body .v2-kv')).toContainText('尚未提供');
  await expect(dock.getByRole('button', { name: '拒绝' })).toBeDisabled();
  await page.screenshot({ path: resolve(screens, 'session-gate.png') });
  await dock.getByLabel('修改或拒绝说明').fill('改用替代方案');
  await dock.getByRole('button', { name: '拒绝' }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]).toMatchObject({ path: '/api/sessions/session_1/gates/gate_1/decision', body: { expectedVersion: 5, decision: 'reject', note: '改用替代方案' } });
  await dock.getByRole('button', { name: '批准', exact: true }).click();
  await expect.poll(() => calls.length).toBe(2);
  expect(calls[1]?.body).toEqual({ expectedVersion: 5, decision: 'approve' });
});

test('conflict refreshes state and reports the conflict', async ({ page }) => {
  let reads = 0;
  await fixture(page, { onMutation: async (route, call, view) => {
    if (call.path.endsWith('/decision')) { view.task.version = 6; reads++; await route.fulfill({ status: 409, json: { error: { message: '版本冲突' } } }); return true; }
    return false;
  } });
  await page.goto('/#/v2/s/T-2001');
  await page.getByRole('button', { name: '批准', exact: true }).click();
  await expect(page.getByText('状态已变化，已刷新')).toBeVisible();
  expect(reads).toBe(1);
});

test('scope-changing messages remain visible and are not presented as accepted', async ({ page }) => {
  const { calls } = await fixture(page, { onMutation: async (route, call, view) => {
    if (!call.path.endsWith('/messages')) return false;
    view.notes = [{ id: 1, kind: 'pending_scope', text: String(call.body.text), createdAt: '2026-11-09T10:01:00.000Z' }];
    await route.fulfill({ status: 200, json: { ...view, requires: 'plan_upgrade' } }); return true;
  } });
  await page.goto('/#/v2/s/T-2001');
  await page.getByLabel('补充要求', { exact: true }).fill('顺便新增一个导出接口');
  await page.getByRole('button', { name: '发送补充要求' }).click();
  await expect(page.getByText('顺便新增一个导出接口')).toBeVisible();
  await expect(page.getByText('补充涉及计划外范围，尚未纳入执行；请另建会话或等待计划调整流程。')).toBeVisible();
  expect(calls[0]?.body).toEqual({ expectedVersion: 5, text: '顺便新增一个导出接口' });
});

test('question options and answer body', async ({ page }) => {
  const { calls } = await fixture(page, { customize: (view) => {
    view.task.waitReason = 'question'; view.allowedActions = ['answer']; view.session.gates = [];
    view.questions = [{ id: 'q1', prompt: '如何交付？', options: [{ id: 'diff', label: '只保留差异', recommended: true }, { id: 'push', label: '推送分支' }] }];
  } });
  await page.goto('/#/v2/s/T-2001');
  await expect(page.getByText('推荐', { exact: true })).toBeVisible();
  await page.getByRole('radio', { name: /只保留差异/ }).check();
  await page.getByRole('button', { name: '提交回答' }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]?.body).toEqual({ expectedVersion: 5, answers: [{ questionId: 'q1', optionId: 'diff' }] });
});

test('review accepts or requests rework and keeps unverified evidence honest', async ({ page }) => {
  const { calls } = await fixture(page, { customize: review });
  await page.goto('/#/v2/s/T-2001');
  await page.getByRole('tab', { name: '验证' }).click();
  const check = page.locator('.v2-check-row').filter({ hasText: '人工核对依赖语义' });
  await expect(check).toContainText('未验证'); await expect(check).not.toContainText('通过');
  await page.getByRole('tab', { name: '变更' }).click();
  await expect(page.getByRole('list', { name: '改动文件' })).toContainText('package.json');
  await page.screenshot({ path: resolve(screens, 'session-review-diff.png') });
  await page.getByLabel('返工意见').fill('请补充回归用例');
  await page.getByRole('button', { name: '返工' }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]?.body).toEqual({ expectedVersion: 5, decision: 'reject', comment: '请补充回归用例' });
  await page.getByRole('button', { name: '标记完成' }).click();
  await expect.poll(() => calls.length).toBe(2);
  expect(calls[1]?.body).toEqual({ expectedVersion: 5, decision: 'accept' });
});

test('read-only report displays findings, evidence and limitations', async ({ page }) => {
  await fixture(page, { customize: (view) => {
    review(view); view.task.kind = 'review'; view.task.title = '评审代码';
    view.deliveries = [{ version: 1, kind: 'report', status: 'submitted', report: {
      schemaVersion: 1, taskKind: 'review', baseSha, summary: '仅检查代码入口。',
      sections: [{ id: 'scope', title: '错误恢复', status: 'partial', summary: '缺少恢复入口', evidenceIds: ['e1'] }],
      findings: [{ id: 'f1', severity: 'P2', title: '缺少重试', description: '当前无法重试失败任务。', evidenceIds: ['e1'] }],
      evidence: [{ id: 'e1', source: 'code', path: 'src/example.ts', startLine: 3, endLine: 4, claim: '未找到重试分支。' }],
      limitations: ['未运行项目测试'],
    } }];
  } });
  await page.goto('/#/v2/s/T-2001'); await page.getByRole('tab', { name: '变更' }).click();
  const report = page.getByRole('region', { name: '只读评审报告' });
  await expect(report).toContainText('P2 · 缺少重试');
  await expect(report).toContainText('src/example.ts:3–4');
  await expect(report).toContainText('未运行项目测试');
});

test('failed retry and read failure do not invent content', async ({ page }) => {
  const { calls } = await fixture(page, { customize: (view) => { view.task.state = 'failed'; view.task.waitReason = null; view.allowedActions = ['retry']; view.failure = { code: 'failed', message: '执行失败' }; } });
  await page.goto('/#/v2/s/T-2001'); await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]).toMatchObject({ path: '/api/sessions/session_1/retry', body: { expectedVersion: 5 } });
});
test('500 session read shows an error without synthetic session data', async ({ page }) => {
  await fixture(page, { detailFailure: true }); await page.goto('/#/v2/s/T-2001');
  await expect(page.getByRole('alert').filter({ hasText: '服务器不可用' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '升级依赖并补充说明' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '处理会话' })).toHaveCount(0);
});

test('session stream resumes from the last event and falls back to polling', async ({ page }) => {
  await fixture(page);
  let reads = 0;
  const cursors: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/sessions\/T-2001$/.test(request.url()) && request.method() === 'GET') reads++;
  });
  await page.route('**/rd-api/api/sessions/*/stream', async (route) => {
    cursors.push(route.request().headers()['last-event-id'] ?? '');
    if (cursors.at(-1) === '0') return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'id: 42\r\nevent: task.updated\r\ndata: {}\r\n\r\n' });
    return route.fulfill({ status: 500, json: { error: { message: 'stream offline' } } });
  });
  await page.goto('/#/v2/s/T-2001');
  await expect(page.getByRole('heading', { name: '升级依赖并补充说明' })).toBeVisible();
  await expect.poll(() => cursors.includes('42'), { timeout: 8000 }).toBe(true);
  expect(cursors[0]).toBe('0');
  const beforePolling = reads;
  await expect.poll(() => reads, { timeout: 8000 }).toBeGreaterThan(beforePolling);
});

test('event replay coalesces refreshes instead of issuing one read per event', async ({ page }) => {
  await fixture(page);
  let reads = 0;
  page.on('request', (request) => {
    if (/\/api\/sessions\/T-2001$/.test(request.url()) && request.method() === 'GET') reads++;
  });
  await page.route('**/rd-api/api/sessions/*/stream', (route) => route.fulfill({
    status: 200, contentType: 'text/event-stream',
    body: Array.from({ length: 30 }, (_, index) => `id: ${index + 1}\nevent: task.updated\ndata: {}\n\n`).join(''),
  }));
  await page.goto('/#/v2/s/T-2001');
  await expect(page.getByRole('heading', { name: '升级依赖并补充说明' })).toBeVisible();
  await page.waitForTimeout(250);
  expect(reads).toBeLessThanOrEqual(4);
});

test('sidebar does not overlap slow polls', async ({ page }) => {
  await fixture(page);
  let release: (() => void) | undefined;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  await page.route('**/rd-api/api/sessions?view=inbox', async (route) => {
    reads++; await hold;
    await route.fulfill({ status: 200, json: { view: 'inbox', tasks: [] } }).catch(() => undefined);
  });
  try {
    await page.goto('/#/v2/');
    await expect.poll(() => reads).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    const initial = reads;
    await page.waitForTimeout(4200);
    expect(reads).toBe(initial);
  } finally { release?.(); }
});

test('create employee sends projectIds', async ({ page }) => {
  const { calls } = await fixture(page); await page.goto('/#/v2/employees');
  await expect(page.getByRole('heading', { name: '员工', exact: true })).toBeVisible();
  await page.screenshot({ path: resolve(screens, 'employees.png') });
  await page.getByRole('button', { name: '新建员工' }).click();
  await page.getByLabel('姓名').fill('小林'); await page.getByRole('checkbox', { name: '示例项目' }).check();
  await page.getByRole('button', { name: '创建员工' }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]?.body).toMatchObject({ name: '小林', templateId: 'backend-engineer', projectIds: ['project_1'], color: '#7185b8' });
  expect(calls[0]?.body.requestId).toBe(calls[0]?.key);
});

test('policy offers only safe levels and saves the updated policy', async ({ page }) => {
  const { calls } = await fixture(page); await page.goto('/#/v2/settings/gates');
  const select = page.getByLabel('变更依赖级别'); await expect(select.locator('option')).toHaveCount(2);
  expect(await select.locator('option').allTextContents()).toEqual(['确认', '禁止']);
  await select.selectOption('forbid'); await page.getByRole('button', { name: '保存规则' }).click();
  await expect(page.getByText('已保存高风险规则')).toBeVisible();
  expect(calls[0]?.method).toBe('PUT');
  expect((calls[0]?.body.rules as GatePolicy['rules']).find((rule) => rule.id === 'dependency_change')?.level).toBe('forbid');
});

test('T18 keeps the latest 100 safety audit entries before and after toggling the kill switch', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.route('**/rd-api/api/audit*', route => {
    const newest = calls.some(call => call.path === '/api/settings/kill-switch') ? 103 : 102;
    const limit = Number(new URL(route.request().url()).searchParams.get('limit') ?? 50);
    const items = Array.from({ length: Math.min(limit, newest) }, (_, index) => ({
      id: newest - index, at: '2026-11-09T02:00:00.000Z', action: 'config', summary: `审计记录 ${newest - index}`,
    }));
    return route.fulfill({ json: { items } });
  });
  await page.goto('/#/v2/settings/safety');
  const rows = page.locator('.v2-settings .v2-check-row');
  await expect(rows).toHaveCount(100);
  await expect(rows.first()).toContainText('审计记录 102');
  await expect(rows.last()).toContainText('审计记录 3');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '紧急停用', exact: true }).click();
  await expect(rows.first()).toContainText('审计记录 103');
  await expect(rows).toHaveCount(100);
  await expect(rows.last()).toContainText('审计记录 4');
});

test('wiki remains an honest future empty state', async ({ page }) => {
  await fixture(page);
  await page.goto('/#/v2/knowledge/wiki'); await expect(page.getByText('将在后续版本开放', { exact: false })).toBeVisible();
  await expect(page.locator('.v2-list-row')).toHaveCount(0);
});

test('automatic rules create schedules and show disconnected GitLab honestly', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.goto('/#/v2/auto');
  await expect(page.getByText('暂无自动规则')).toBeVisible();
  await page.getByRole('button', { name: '新建规则' }).click();
  const dialog = page.getByRole('dialog', { name: '新建规则' });
  await dialog.getByLabel('类型').selectOption('gitlab_event');
  await expect(dialog.getByText('GitLab 回调未连接')).toBeVisible();
  await dialog.getByLabel('类型').selectOption('schedule');
  await dialog.getByLabel('名称').fill('工作日检查');
  await dialog.getByLabel('Cron 表达式').fill('0 9 * * 1-5');
  await dialog.getByLabel('时区').selectOption('UTC');
  await expect(dialog.getByText('下次运行：', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: '创建规则' }).click();
  await expect(page.getByRole('dialog', { name: '规则详情' })).toBeVisible();
  const created = calls.find((call) => call.path === '/api/triggers')!;
  expect(created.body).toMatchObject({ name: '工作日检查', spec: { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: 'UTC' },
    taskKind: 'review', employeeId: 'emp_1', projectId: 'project_1', dailyLimit: 10, maxConcurrency: 2 });
  expect(created.body.requestId).toBe(created.key);
});

test('API token is shown once and coding enable explicitly acknowledges autonomy', async ({ page }) => {
  const { calls, triggers } = await fixture(page);
  await page.goto('/#/v2/auto');
  await page.getByRole('button', { name: '新建规则' }).click();
  const form = page.getByRole('dialog', { name: '新建规则' });
  await form.getByLabel('类型').selectOption('api');
  await form.getByLabel('名称').fill('接口编码');
  await form.getByLabel('模式').selectOption('coding');
  await form.getByRole('button', { name: '创建规则' }).click();
  const token = page.getByRole('dialog', { name: 'API 令牌' });
  await expect(token).toContainText('synthetic-once-token');
  await expect(token).toContainText('只显示一次');
  await token.getByRole('button', { name: '已保存' }).click();
  await expect(token).toHaveCount(0);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('dialog', { name: '规则详情' }).getByRole('button', { name: '启用' }).click();
  await expect.poll(() => calls.find((call) => call.path.endsWith('/state'))?.body).toMatchObject({ expectedVersion: 1, event: 'enable', acknowledgeCodingAutonomy: true });
  triggers[0]!.state = 'paused'; triggers[0]!.stateReason = 'policy_forbidden';
  await page.getByRole('button', { name: '关闭详情' }).click();
  await page.getByRole('button', { name: /接口编码/ }).click();
  await expect(page.getByRole('dialog', { name: '规则详情' })).toContainText('闸门策略禁止自动改代码');
  await expect(page.getByRole('dialog', { name: 'API 令牌' })).toHaveCount(0);
});

test('review uses an amber dot, Chinese timestamps and delivery labels', async ({ page }) => {
  await fixture(page, { customize: (view) => {
    review(view);
    const first = view.deliveries![0]!;
    first.abandonedChildren = [{ childKey: 'backend', goal: '实现后端子任务' }];
    view.deliveries = [first, { ...first, version: 2, status: 'accepted' }, { ...first, version: 3, status: 'rejected' }];
  } });
  await page.goto('/#/v2/s/T-2001');
  await expect(page.locator('.v2-session-header .v2-dot.warn')).toBeVisible();
  await expect(page.locator('.v2-checkpoint time').first()).toHaveText(/\d+月\d+日 \d{2}:\d{2}/);
  await page.getByRole('tab', { name: '变更' }).click();
  await expect(page.getByRole('note')).toContainText('backend · 实现后端子任务');
  await expect(page.getByLabel('交付版本').locator('option')).toHaveText(['v1 · 待审阅', 'v2 · 已完成', 'v3 · 已返工']);
});

test('home and sidebar refresh immediately after an action', async ({ page }) => {
  await fixture(page, { customize: review, onMutation: async (route, call, view) => {
    if (!call.path.endsWith('/decision')) return false;
    view.task.state = 'done'; view.task.waitReason = null; view.task.version++;
    view.allowedActions = [];
    await route.fulfill({ status: 200, json: view }); return true;
  } });
  await page.goto('/#/v2/');
  await page.getByRole('region', { name: '处理会话' }).getByRole('button', { name: '标记完成' }).click();
  const sidebar = page.getByRole('complementary', { name: '主导航' });
  await expect(sidebar.locator('section').filter({ hasText: '最近' })).toContainText('升级依赖并补充说明', { timeout: 3000 });
  await expect(sidebar.locator('section').filter({ hasText: '需要你处理' })).not.toContainText('升级依赖并补充说明');
});

test('sidebar moves an active session immediately on an overview SSE event with many sessions', async ({ page }) => {
  const extras: SessionCard[] = Array.from({ length: 5 }, (_, index) => ({
    ...session().task, id: `session_extra_${index}`, publicNumber: `T-210${index}`, title: `额外会话 ${index}`,
    state: 'running', waitReason: null, autonomyPolicy: 'v2_publish', sourceKind: 'web', runnerPref: 'auto',
    employee: { id: employee.id, name: employee.name, color: employee.color },
  }));
  const { view } = await fixture(page, { extraCards: extras, customize: (item) => { item.task.state = 'running'; item.task.waitReason = null; } });
  await page.route('**/rd-api/api/sessions/stream', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    view.task.state = 'review'; view.task.waitReason = 'review'; view.task.version++;
    await route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'id: 10\nevent: sessions.updated\ndata: {}\n\n' }).catch(() => undefined);
  });
  await page.goto('/#/v2/');
  const sidebar = page.getByRole('complementary', { name: '主导航' });
  await expect(sidebar.getByText('升级依赖并补充说明')).toBeVisible();
  await expect(sidebar.locator('section').filter({ hasText: '需要你处理' })).toContainText('升级依赖并补充说明', { timeout: 3000 });
  await expect(sidebar.locator('section').filter({ hasText: '运行中' })).not.toContainText('升级依赖并补充说明');
});

test('mobile layout, dark theme and narrow workspace overlay', async ({ page }) => {
  await fixture(page); await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/#/v2/');
  await expect(page.getByLabel('目标')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: resolve(screens, 'home-mobile-390.png') });
  await page.goto('/#/v2/s/T-2001'); await expect(page.getByRole('button', { name: '打开工作面板' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: '打开工作面板' }).click();
  await expect(page.getByRole('complementary', { name: '工作面板' })).toBeVisible();
  expect(await page.locator('.v2-panel').evaluate((element) => getComputedStyle(element).position)).toBe('fixed');
  await page.keyboard.press('Escape'); await expect(page.getByRole('complementary', { name: '工作面板' })).toHaveCount(0);
  await page.setViewportSize({ width: 1000, height: 800 }); await page.getByRole('button', { name: '打开工作面板' }).click();
  expect(await page.locator('.v2-panel').evaluate((element) => getComputedStyle(element).position)).toBe('fixed');
});

test('project cloud confirmation and runner settings show the synthetic boundary', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.goto('/#/v2/projects');
  await page.getByRole('switch', { name: '示例项目 允许云端运行' }).click();
  const dialog = page.getByRole('dialog', { name: '确认首次上传' });
  await expect(dialog).toContainText('24 小时');
  await expect(dialog).toContainText('模拟云端：仅复制到本机 cloud-sim 目录');
  await dialog.getByRole('button', { name: '确认上传' }).click();
  await expect.poll(() => calls.find((item) => item.path === '/api/projects/project_1/cloud')?.body)
    .toEqual({ expectedVersion: 1, allowed: true, acknowledgeUpload: true });
  await page.goto('/#/v2/settings/runners');
  await expect(page.getByText('容量 3 · 运行中 1')).toBeVisible();
  await expect(page.getByText('模拟云端（开发）')).toBeVisible();
});

test('memory actions use CAS bodies, preserve the purge warning and download exports', async ({ page }) => {
  await fixture(page);
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const memories = [
    { id: 'mem_1', text: '原始记忆', scope: 'project', scopeRef: 'project_1', state: 'active', revision: 1, version: 1, purgePending: false,
      source: { kind: 'review_comment', sessionId: 'session_1' }, createdAt: '2026-11-09T10:00:00.000Z', useCount: 1, lastUsedAt: null },
    { id: 'mem_2', text: '待确认记忆', scope: 'global', scopeRef: null, state: 'proposed', revision: 1, version: 1, purgePending: false,
      source: { kind: 'manual' }, createdAt: '2026-11-09T10:00:00.000Z', useCount: 0, lastUsedAt: null },
  ];
  await page.route('**/rd-api/api/memories**', async (route) => {
    const request = route.request(); const url = new URL(request.url()); const path = url.pathname.replace('/rd-api', '');
    if (path === '/api/memories/export') return route.fulfill({ status: 200, contentType: 'text/markdown', body: '# export' });
    if (path === '/api/memories') return route.fulfill({ status: 200, json: { memories } });
    const id = path.split('/')[3]; const item = memories.find((memory) => memory.id === id)!;
    if (request.method() !== 'GET') {
      const body = request.postDataJSON() as Record<string, unknown>; calls.push({ path, body });
      if (path.endsWith('/correct')) { item.text = String(body.text); item.scope = String(body.scope); item.scopeRef = body.scopeRef as string | null; item.revision++; }
      if (path.endsWith('/confirm') || path.endsWith('/restore')) item.state = 'active';
      if (path.endsWith('/forget')) { item.state = body.purge ? 'purged' : 'forgotten'; if (body.purge) item.text = ''; }
      item.version++;
    }
    return route.fulfill({ status: 200, json: { memory: item, revisions: [{ revision: 1, text: item.text, reason: 'created', at: item.createdAt }], uses: [], events: [] } });
  });
  await page.goto('/#/v2/knowledge/memory');
  await expect(page.locator('.v2-list-row').filter({ hasText: '原始记忆' }).getByRole('link', { name: '来源会话' })).toHaveAttribute('href', '#/v2/s/session_1');
  await page.getByRole('button', { name: /原始记忆/ }).click();
  const detail = page.getByRole('dialog', { name: '记忆详情' });
  await detail.getByRole('button', { name: '纠正' }).click();
  const editor = page.getByRole('dialog', { name: '纠正记忆' });
  await editor.getByLabel('记忆内容').fill('纠正后的记忆');
  await editor.getByRole('button', { name: '保存' }).click();
  await expect.poll(() => calls.at(-1)?.body).toMatchObject({ expectedVersion: 1, text: '纠正后的记忆', scope: 'project', scopeRef: 'project_1' });
  await detail.getByRole('button', { name: '遗忘' }).click();
  await expect.poll(() => calls.at(-1)?.body).toEqual({ expectedVersion: 2, purge: false });
  await detail.getByRole('button', { name: '恢复' }).click();
  await expect.poll(() => calls.at(-1)?.body).toEqual({ expectedVersion: 3 });
  await detail.getByLabel('同时清除原文').check();
  await detail.getByRole('button', { name: '关闭详情' }).click();
  await page.getByRole('button', { name: /纠正后的记忆/ }).click();
  await expect(detail.getByLabel('同时清除原文')).not.toBeChecked();
  await detail.getByLabel('同时清除原文').check();
  await expect(detail).toContainText('将清除这条记忆的内容、修改历史和各会话中冻结的副本；来源会话里的原始评论仍保留在会话记录中。');
  await detail.getByRole('button', { name: '遗忘' }).click();
  await expect.poll(() => calls.at(-1)?.body).toEqual({ expectedVersion: 4, purge: true });
  await detail.getByRole('button', { name: '关闭详情' }).click();
  await page.getByRole('button', { name: /待确认记忆/ }).click();
  await detail.getByRole('button', { name: '确认' }).click();
  await expect.poll(() => calls.at(-1)?.body).toEqual({ expectedVersion: 1 });
  await detail.getByRole('button', { name: '关闭详情' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 Markdown' }).click();
  expect((await download).suggestedFilename()).toBe('memories.md');
});

test('knowledge memory tab keeps the hidden v2 route prefix', async ({ page }) => {
  await fixture(page);
  await page.route('**/rd-api/api/memories**', async (route) => route.fulfill({ json: { memories: [] } }));
  await page.route('**/rd-api/api/skills/**', async (route) => route.fulfill({ json: { skills: [] } }));
  await page.goto('/#/v2/knowledge/skills');
  await expect(page.getByRole('tab', { name: '已安装' })).toBeVisible();
  await page.getByRole('link', { name: '记忆', exact: true }).click();
  await expect(page).toHaveURL(/#\/v2\/knowledge\/memory$/);
  await expect(page.getByRole('button', { name: '新建记忆' })).toBeVisible();
});

test('skill marketplace disables invalid entries, installs scoped packages, and navigates packaged drafts', async ({ page }) => {
  const { view } = await fixture(page, { customize: (value) => {
    review(value); value.session.memories = [{ id: 'm', revision: 1, scope: 'project', text: '冻结记忆' }];
    value.session.skills = [{ skillId: 'bug-fix', version: '1.0.0', contentHash: hash, source: 'catalog' }];
  } });
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const draft = { id: 'draft_1', skillId: 'local-1', version: '1.0.0', title: '本地草稿', summary: '工作方法', content: '# 方法', state: 'draft', versionNo: 1 };
  const active = { ...draft, id: 'active_1', skillId: 'local-2', title: '本地已启用', state: 'active' };
  await page.route('**/rd-api/api/skills/**', async (route) => {
    const request = route.request(); const path = new URL(request.url()).pathname.replace('/rd-api', '');
    if (request.method() !== 'GET') {
      const body = request.postDataJSON() as Record<string, unknown>; calls.push({ path, body });
      if (path === '/api/skills/install' && !InstallSkillBody.safeParse(body).success) return route.fulfill({ status: 400, json: { error: { message: '安装请求无效' } } });
      return route.fulfill({ status: 201, json: { install: { id: 'i1' } } });
    }
    if (path === '/api/skills/catalog') return route.fulfill({ status: 200, json: { skills: [
      { skillId: 'bug-fix', version: '1.0.0', category: 'bug_fix', summary: '有效', contentHash: hash, keyId: 'dev-catalog-1', valid: true },
      { skillId: 'bad', version: '1.0.0', category: 'other', summary: '损坏', contentHash: null, keyId: 'unknown', valid: false, reason: 'invalid_signature' },
    ] } });
    return route.fulfill({ status: 200, json: { skills: path === '/api/skills/local' ? [draft, active] : [] } });
  });
  await page.route('**/rd-api/api/sessions/*/package-skill', async (route) => {
    calls.push({ path: '/api/sessions/session_1/package-skill', body: route.request().postDataJSON() as Record<string, unknown> });
    return route.fulfill({ status: 201, json: { skill: draft } });
  });
  await page.goto('/#/v2/s/T-2001');
  await expect(page.getByText('已应用记忆 (1)')).toBeVisible();
  await expect(page.getByText('冻结记忆')).toBeVisible();
  await expect(page.getByText('已应用技能 (1)')).toBeVisible();
  expect(view.task.state).toBe('review');
  await page.getByRole('button', { name: '打包为技能' }).click();
  await expect(page).toHaveURL(/#\/v2\/knowledge\/skills\?draft=draft_1/);
  await expect(page.getByRole('dialog', { name: '技能草稿' }).getByLabel('标题')).toHaveValue('本地草稿');
  await page.getByRole('button', { name: '关闭草稿' }).click();
  await page.getByRole('tab', { name: '市场' }).click();
  const bad = page.locator('.v2-list-row').filter({ hasText: 'bad' });
  await expect(bad).toContainText('无效');
  await expect(bad).not.toContainText('开发签名');
  await expect(bad.getByRole('button', { name: '安装' })).toBeDisabled();
  const good = page.locator('.v2-list-row').filter({ hasText: 'bug-fix' });
  await expect(good).toContainText('开发签名');
  await good.getByRole('button', { name: '安装' }).click();
  const modal = page.getByRole('dialog', { name: '安装技能' });
  await modal.getByLabel('安装范围').selectOption('project'); await modal.getByLabel('安装项目').selectOption('project_1');
  await modal.getByRole('button', { name: '确认安装' }).click();
  await expect.poll(() => calls.find((call) => call.path === '/api/skills/install')?.body).toMatchObject({ skillId: 'bug-fix', version: '1.0.0', scope: 'project', scopeRef: 'project_1' });
  const marketBody = calls.find((call) => call.path === '/api/skills/install')!.body;
  expect(marketBody.requestId).toBeTruthy();
  expect(InstallSkillBody.safeParse(marketBody).success).toBe(true);
  await expect(page.getByRole('tab', { name: '已安装' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: '我的草稿' }).click();
  await page.locator('.v2-list-row').filter({ hasText: '本地已启用' }).getByRole('button', { name: '安装' }).click();
  await modal.getByLabel('安装范围').selectOption('engineer_config');
  await modal.getByRole('button', { name: '确认安装' }).click();
  await expect.poll(() => calls.filter((call) => call.path === '/api/skills/install')).toHaveLength(2);
  const localBody = calls.filter((call) => call.path === '/api/skills/install')[1]!.body;
  expect(localBody).toMatchObject({ skillId: 'local-2', version: '1.0.0', scope: 'engineer_config', scopeRef: 'backend-engineer' });
  expect(InstallSkillBody.safeParse(localBody).success).toBe(true);
});

test('composer disables cloud when project disallows it and enables the synthetic option when allowed', async ({ page }) => {
  const { currentProject } = await fixture(page);
  await page.goto('/#/v2/');
  await expect(page.getByLabel('运行位置').locator('option[value="cloud"]')).toHaveAttribute('disabled', '');
  await expect(page.getByLabel('运行位置').locator('option[value="cloud"]')).toContainText('该项目不允许云端运行');
  currentProject.cloudAllowed = true;
  await page.reload();
  await expect(page.getByLabel('运行位置').locator('option[value="cloud"]')).not.toHaveAttribute('disabled');
});

test('renders nested children and sends runner switch body from the header', async ({ page }) => {
  const child: SessionCard = { ...session().task, id: 'child_1', publicNumber: 'T-2002', title: '后端子任务', state: 'running', waitReason: null,
    autonomyPolicy: 'v2_publish', sourceKind: 'parent', parentId: 'session_1', childKey: 'backend', runnerPref: 'local', runner: 'local',
    employee: { id: employee.id, name: employee.name, color: employee.color } };
  const { calls } = await fixture(page, { extraCards: [child], customize: (view) => {
    view.task.state = 'failed'; view.task.waitReason = null; view.allowedActions = ['retry', 'cancel'];
    view.session.runner = 'cloud'; view.session.children = [{ id: child.id, publicNumber: child.publicNumber,
      childKey: 'backend', goal: child.goal, state: child.state, waitReason: null, runner: 'local', runnerPref: 'local', queueReason: null }];
    view.session.executionHandles = [{ id: 'exec_1', runnerId: 'fake-cloud', runnerKind: 'cloud',
      state: 'stop_unconfirmed', epoch: 2, leaseUntil: '2026-11-09T10:00:00.000Z', cursor: 3 }];
  } });
  await page.goto('/#/v2/s/T-2001');
  await expect(page.getByRole('region', { name: '并行子会话' })).toContainText('backend ·');
  await expect(page.locator('.v2-side-child')).toContainText('后端子任务');
  await expect(page.getByText('停止确认中', { exact: true }).first()).toBeVisible();
  await page.getByRole('tab', { name: '运行' }).click();
  await expect(page.getByRole('complementary', { name: '工作面板' })).toContainText('epoch 2');
  await page.getByText('运行选项', { exact: true }).click();
  await page.getByRole('button', { name: '转到本地' }).click();
  await expect.poll(() => calls.find((item) => item.path.endsWith('/runner'))?.body).toEqual({ expectedVersion: 5, runner: 'local' });
});

function publishWaiting(view: SessionView) {
  view.task.state = 'waiting'; view.task.waitReason = 'publish'; view.task.deliveryVersion = 1;
  view.allowedActions = ['cancel', 'reconcile_publish'];
  view.session.gates = [];
  view.publishReconcile = { operation: 'push', attempts: 2, nextAt: '2026-11-09T10:15:00.000Z', lastCheckedAt: '2026-11-09T10:05:00.000Z', autoExhausted: false };
}

test('publish reconciliation explains the state, keeps a stable key per view and never shows the old MR as success', async ({ page }) => {
  let reconcileCalls = 0;
  const mr = { iid: 7, url: 'https://example.invalid/mr/7', simulated: true, sha: commitSha };
  const { view, calls } = await fixture(page, { customize: (item) => {
    publishWaiting(item);
    item.deliveries = [{ version: 1, kind: 'coding', status: 'submitted', baseSha, mr }];
  }, onMutation: async (route, call, item) => {
    if (!call.path.endsWith('/publish/reconcile')) return false;
    reconcileCalls += 1;
    if (reconcileCalls === 1) { await route.fulfill({ status: 500, json: { error: { message: '核对请求失败' } } }); return true; }
    item.task.state = 'review'; item.task.waitReason = 'review'; item.task.version += 1;
    item.allowedActions = ['cancel', 'message', 'accept', 'reject']; item.publishReconcile = null;
    await route.fulfill({ status: 200, json: { ...item, outcome: 'published' } }); return true;
  } });
  await page.goto('/#/v2/s/T-2001');
  const dock = page.getByRole('region', { name: '处理会话' });
  await expect(page.locator('.v2-session-header').getByText('发布待核对', { exact: true })).toBeVisible();
  await expect(dock.getByText('发布待核对', { exact: true })).toBeVisible();
  await expect(dock).toContainText('推送或创建 MR 的结果没有确认。平台会自动核对远端，你也可以现在核对。核对不会重新验证，也不会覆盖他人的改动。');
  await expect(dock).toContainText('推送任务分支');
  await expect(dock).toContainText('2 次');
  await expect(dock).toContainText(/上次核对\d+月\d+日 \d{2}:\d{2}/);
  await expect(dock).toContainText(/下次自动核对\d+月\d+日 \d{2}:\d{2}/);
  expect(await dock.innerText()).not.toContain('/Users/');
  await page.getByRole('tab', { name: '变更' }).click();
  const panel = page.getByRole('complementary', { name: '工作面板' });
  await expect(panel).toContainText('结果未确认');
  await expect(panel.getByRole('link', { name: '模拟 MR' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('complementary', { name: '工作面板' })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: '现在核对', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: resolve(screens, 'session-publish-mobile-390.png') });
  await page.getByRole('button', { name: '现在核对', exact: true }).click();
  await expect(page.getByText('核对请求失败', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '现在核对', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '现在核对', exact: true }).click();
  await expect(dock).toContainText('远端已确认发布，进入待审阅。');
  await expect(dock.getByRole('button', { name: '标记完成' })).toBeVisible();
  const reconciles = calls.filter((item) => item.path.endsWith('/publish/reconcile'));
  expect(reconciles).toHaveLength(2);
  expect(reconciles[0]!.body).toEqual({ expectedVersion: 5 });
  expect(reconciles[1]!.body).toEqual({ expectedVersion: 5 });
  expect(reconciles[0]!.key).toBeTruthy();
  expect(reconciles[1]!.key).toBe(reconciles[0]!.key);
  expect(view.task.state).toBe('review');
});

test('publish reconcile refreshes on a stale version and starts a new attempt with a new key', async ({ page }) => {
  let reconcileCalls = 0;
  const { calls, view } = await fixture(page, { customize: publishWaiting, onMutation: async (route, call, item) => {
    if (!call.path.endsWith('/publish/reconcile')) return false;
    reconcileCalls += 1;
    if (reconcileCalls === 1) { item.task.version = 6; await route.fulfill({ status: 409, json: { error: { message: '版本冲突' } } }); return true; }
    item.task.state = 'review'; item.task.waitReason = 'review'; item.task.version += 1;
    item.allowedActions = ['cancel', 'message', 'accept', 'reject']; item.publishReconcile = null;
    await route.fulfill({ status: 200, json: { ...item, outcome: 'published' } }); return true;
  } });
  await page.goto('/#/v2/s/T-2001');
  await page.getByRole('button', { name: '现在核对', exact: true }).click();
  await expect(page.getByText('状态已变化，已刷新', { exact: true })).toBeVisible();
  expect(view.task.version).toBe(6);
  await page.getByRole('button', { name: '现在核对', exact: true }).click();
  await expect(page.getByRole('region', { name: '处理会话' }).getByRole('button', { name: '标记完成' })).toBeVisible();
  const reconciles = calls.filter((item) => item.path.endsWith('/publish/reconcile'));
  expect(reconciles).toHaveLength(2);
  expect(reconciles[1]!.body).toEqual({ expectedVersion: 6 });
  expect(reconciles[1]!.key).not.toBe(reconciles[0]!.key);
});

test('publish conflict shows the fixed manual-recovery copy and hides the remote error text', async ({ page }) => {
  await fixture(page, { customize: (view) => {
    view.task.state = 'failed'; view.task.waitReason = null; view.allowedActions = ['cancel', 'message', 'retry'];
    view.failure = { code: 'publish_conflict', message: '远端错误原文：authorization token rejected' };
    view.publishReconcile = null;
  } });
  await page.goto('/#/v2/s/T-2001');
  await page.getByRole('tab', { name: '变更' }).click();
  await expect(page.getByRole('alert').filter({ hasText: '远端分支已被他人改动，平台未覆盖。请人工处理后新开会话。' })).toBeVisible();
  await expect(page.getByRole('region', { name: '处理会话' }).getByText('远端分支已被他人改动，平台未覆盖。请人工处理后新开会话。', { exact: true })).toBeVisible();
  await expect(page.getByText('authorization token rejected')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
});

test('mass deletion gate shows counts, lists at most 20 paths and folds the rest', async ({ page }) => {
  const paths = Array.from({ length: 23 }, (_, index) => `src/bulk/file-${index + 1}.txt`);
  const { calls } = await fixture(page, { customize: (view) => {
    view.allowedActions = ['cancel', 'message', 'decide_gate'];
    view.session.gates = [{
      ...view.session.gates[0]!, ruleId: 'mass_delete',
      action: { kind: 'delete_paths', paths, deletedLines: 1234 },
      summary: { ruleIds: ['mass_delete'], what: '大量删除', why: 'matched rule', scope: paths.slice(0, 20), consequence: '未批准前不会执行该操作', phase: 'execute' },
    }];
  } });
  await page.goto('/#/v2/s/T-2001');
  const dock = page.getByRole('region', { name: '处理会话' });
  await expect(dock).toContainText('将删除 23 个文件 / 约 1234 行');
  const list = dock.getByRole('list', { name: '将删除的路径' });
  await expect(list).toContainText('src/bulk/file-20.txt');
  await expect(list).not.toContainText('src/bulk/file-21.txt');
  await dock.getByRole('button', { name: '另 3 个', exact: true }).click();
  await expect(list).toContainText('src/bulk/file-23.txt');
  await dock.getByRole('button', { name: '批准', exact: true }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]).toMatchObject({ path: '/api/sessions/session_1/gates/gate_1/decision', body: { expectedVersion: 5, decision: 'approve' } });
});

test('budget gate shows the dimension, the current limit and the limit after approval', async ({ page }) => {
  const { calls } = await fixture(page, { customize: (view) => {
    view.allowedActions = ['cancel', 'message', 'decide_gate'];
    view.task.budget = { verifyFails: 0, maxVerifyFails: 3, spentMs: 7_100_000, maxWallMs: 7_200_000 };
    (view.task.budget as SessionBudgetView).budgetExtensions = 1;
    (view.task.budget as SessionBudgetView).maxModelCostMilli = 5_000;
    (view.task.budget as SessionBudgetView).spentModelCostMilli = 1_200;
    (view.task.budget as SessionBudgetView).costUnknown = false;
    view.session.gates = [{
      ...view.session.gates[0]!, ruleId: 'budget_exceed',
      action: { kind: 'budget', dimension: 'wall_ms', limit: 14_400_000 },
      summary: { ruleIds: ['budget_exceed'], what: '超出预算', why: 'matched rule', scope: ['wall_ms'], consequence: '未批准前不会执行该操作', phase: 'execute' },
    }];
  } });
  await page.goto('/#/v2/s/T-2001');
  const dock = page.getByRole('region', { name: '处理会话' });
  await expect(dock).toContainText('超出预算');
  await expect(dock).toContainText('墙钟（运行时长）');
  await expect(dock).toContainText('当前上限');
  await expect(dock).toContainText('2 小时');
  await expect(dock).toContainText('批准后上限');
  await expect(dock).toContainText('4 小时');
  await expect(dock).toContainText('已追加');
  await expect(dock).toContainText('1 次');
  await expect(dock).not.toContainText('wall_ms');
  await page.getByRole('tab', { name: '运行' }).click();
  const runPanel = page.getByRole('complementary', { name: '工作面板' });
  await expect(runPanel).toContainText('墙钟预算');
  await expect(runPanel).toContainText('模型费用');
  await expect(runPanel).toContainText('1200 / 5000 毫');
  await dock.getByRole('button', { name: '批准', exact: true }).click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]).toMatchObject({ path: '/api/sessions/session_1/gates/gate_1/decision', body: { expectedVersion: 5, decision: 'approve' } });
});

test('gate settings only allow lowering numeric thresholds and explain the network boundary', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.goto('/#/v2/settings/gates');
  const files = page.getByLabel('大量删除文件数');
  const lines = page.getByLabel('大量删除行数');
  const extensions = page.getByLabel('超出预算可追加次数');
  expect(await files.getAttribute('min')).toBe('0');
  expect(await files.getAttribute('max')).toBe('5');
  expect(await lines.getAttribute('max')).toBe('300');
  expect(await extensions.getAttribute('min')).toBe('0');
  expect(await extensions.getAttribute('max')).toBe('2');
  await expect(page.getByText('当前运行环境禁止访问外部网络，此规则暂不会被触发', { exact: true })).toBeVisible();
  await files.fill('9');
  expect(await files.inputValue()).toBe('5');
  await files.fill('2');
  await extensions.fill('1');
  await expect(page.getByRole('button', { name: '保存规则', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '保存规则', exact: true }).click();
  await expect(page.getByText('已保存高风险规则', { exact: true })).toBeVisible();
  const body = calls.find((call) => call.method === 'PUT')!.body as GatePolicy;
  expect(body.rules.find((rule) => rule.id === 'mass_delete')?.params).toMatchObject({ maxFiles: 2, maxLines: 300 });
  expect(body.rules.find((rule) => rule.id === 'budget_exceed')?.params).toMatchObject({ maxExtensions: 1 });
});
