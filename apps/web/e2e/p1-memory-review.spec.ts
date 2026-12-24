import { expect, test, type Page } from '@playwright/test';
import { employee, installRoutes, sessionView } from './fixtures/v3';
import { checkWorkspaceAccess } from './shell-accessibility';

const projectId = 'prj_demo';
const text = '仓库标识只去除首尾空白。' + '保留中间字符。'.repeat(28) + '后缀前的制表符必须拒绝。';
const decisionPath = '**/rd-api/api/memories/m1/growth/decision';

async function setup(page: Page, canManage = false) {
  const reads: Record<string, string>[] = [];
  const writes: unknown[] = [];
  const item = { id: 'pending', at: '2026-12-10T03:10:00Z', kind: 'lesson.proposed', memoryId: 'm1',
    revision: 2, state: 'proposed', version: 4, summary: text.slice(0, 200), taskId: 'tsk_1', taskPublicNumber: 'T-1',
    sourceTaskPublicNumber: 'T-1', lastUsedTaskPublicNumber: null, useCount: 0, canConfirm: true, canForget: true };
  const detail = { requiresConflictReview: false, currentActorId: 'owner', sourceTaskId: 'tsk_1', scope: 'project', purgePending: false,
    canConfirm: true, canForget: true, version: 4, state: 'proposed', revision: 2, text, id: 'm1' };
  await page.addInitScript(() => localStorage.setItem('starmate-shell', '3'));
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', route => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: {
    userId: 'owner', displayName: '审阅人', csrfToken: 'session-check', features: { growth: true },
  } }));
  await page.route('**/rd-api/api/overview', route => route.fulfill({ json: {
    manageableProjectIds: canManage ? [projectId] : [],
    projects: [{ id: projectId, name: '订单服务' }], employees: [employee('emp_1', '阿程')], inbox: [], active: [], recent: [],
  } }));
  await page.route('**/rd-api/api/collaboration', route => route.fulfill({ status: 404, json: {} }));
  await page.route('**/rd-api/api/employees/emp_1/stats?*', route => route.fulfill({ status: 404, json: {} }));
  await page.route('**/rd-api/api/chats', route => route.fulfill({ json: { chats: [] } }));
  await page.route('**/rd-api/api/employees/emp_1/growth?*', route =>
    route.fulfill({ json: { items: [item], nextBefore: null } }));
  await page.route('**/rd-api/api/memories/m1/growth?*', route => {
    reads.push(Object.fromEntries(new URL(route.request().url()).searchParams));
    return route.fulfill({ json: { memory: detail } });
  });
  page.on('request', request => {
    if (request.url().includes('/api/memories/') && request.method() === 'POST') writes.push(request.postDataJSON());
  });
  await page.route(decisionPath, route => {
    const { action } = route.request().postDataJSON();
    const confirm = action === 'confirm';
    detail.state = item.state = confirm ? 'active' : 'forgotten';
    detail.canConfirm = item.canConfirm = false;
    detail.version = ++item.version;
    return route.fulfill({ json: { id: 'm1', state: detail.state, version: item.version, revision: 2,
      agentkit: confirm ? 'submitted' : 'removal_requested' } });
  });
  const view = sessionView();
  await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({ json: {
    ...view, task: { ...view.task, projectId, state: 'done' },
    session: { ...view.session,
      memoryTrails: item.state === 'active' ? [{ memoryId: 'm1', revision: 2, source: { taskId: 'tsk_1' }, recent: [] }] : [],
      proposedMemories: item.state === 'proposed' ? [{ id: 'm1', version: 4, text, scope: 'project' }] : [] },
  } }));
  return { item, detail, reads, writes };
}

test('负责人提出项目约定只提交一次，需另行核对才生效', async ({ page }) => {
  const { writes } = await setup(page, true);
  const suggestions: unknown[] = [];
  await page.route('**/rd-api/api/employees/emp_1/growth/suggestions', async route => {
    expect(route.request().headers()['idempotency-key']).toBeTruthy();
    suggestions.push(route.request().postDataJSON());
    await route.fulfill({ json: { id: 'new', state: 'proposed', version: 1, revision: 1 } });
  });
  await page.goto('/#/v3/dm/emp_1');
  await page.getByRole('region', { name: '员工档案' }).getByRole('button', { name: '记忆', exact: true }).click();
  await page.getByRole('button', { name: '提出项目约定' }).click();
  const modal = page.getByRole('dialog');
  await expect(modal.getByRole('button', { name: '提交待确认' })).toBeDisabled();
  await modal.getByRole('textbox', { name: /订单服务/ }).fill('  核对版本  ');
  await modal.getByRole('button', { name: '提交待确认' }).click();
  await expect(modal).toHaveCount(0);
  expect(suggestions).toEqual([{ projectId, text: '核对版本' }]);
  expect(writes).toEqual([]);
});

async function profile(page: Page) {
  await page.goto('/#/v3/dm/emp_1');
  await page.getByRole('region', { name: '员工档案' }).getByRole('button', { name: '记忆', exact: true }).click();
  await expect(page.getByRole('button', { name: '提出项目约定' })).toHaveCount(0);
  await page.getByRole('button', { name: '核对建议' }).click();
  return page.getByRole('dialog');
}

async function replay(page: Page) {
  await page.goto('/#/v3/brief/tsk_1');
  await page.getByRole('navigation', { name: '工作阶段' }).getByRole('button', { name: '经验沉淀' }).click();
  await page.getByRole('button', { name: '查看建议' }).click();
  return page.getByRole('dialog');
}

test('档案先核对完整原文，按版本确认、刷新和遗忘，云端只展示实际回执', async ({ page }) => {
  const { reads, writes } = await setup(page);
  const dialog = await profile(page);
  await expect(dialog).toContainText('订单服务 · 项目约定 · 版本 2');
  await expect(dialog).toContainText('后缀前的制表符必须拒绝。');
  expect(reads).toEqual([{ projectId, employeeId: 'emp_1', revision: '2' }]);
  await checkWorkspaceAccess(page, '核对记忆');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: '核对建议' })).toBeFocused();
  expect(writes).toEqual([]);
  await page.getByRole('button', { name: '核对建议' }).click();
  const request = page.waitForRequest(decisionPath);
  await dialog.getByRole('button', { name: '确认生效' }).click();
  const headers = (await request).headers();
  expect(headers['x-csrf-token']).toBe('session-check');
  expect(headers['idempotency-key']).toBeTruthy();
  await expect(page.getByText('记忆已生效，已提交云端提取')).toBeVisible();
  await page.getByRole('button', { name: '管理记忆' }).click();
  await expect(dialog).toContainText('已启动的任务不受影响');
  expect(writes).toEqual([{ projectId, expectedVersion: 4, action: 'confirm' }]);
  await dialog.getByRole('button', { name: '确认遗忘' }).click();
  await expect(page.getByText('已遗忘这条记忆，已请求云端移除')).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(0);
  expect(writes.at(-1)).toEqual({ projectId, expectedVersion: 5, action: 'forget' });
});

test('已提交的记录必须实际回读，未命中可重试且不重复提交', async ({ page }) => {
  const { writes, detail } = await setup(page);
  const dialog = await profile(page);
  await dialog.getByRole('button', { name: '确认生效' }).click();
  await expect(page.getByRole('button', { name: '管理记忆' })).toBeVisible();
  const cloudSync = { status: 'submitted', canVerify: true, at: '2026-12-10T03:12:00.000Z' };
  Object.assign(detail, { cloudSync });
  let n = 0;
  await page.route('**/rd-api/api/memories/m1/growth/verify', route => {
    expect(route.request().postDataJSON()).toEqual({ projectId, expectedVersion: 5 });
    if (++n === 2) Object.assign(cloudSync, { status: 'recalled', canVerify: false });
    return route.fulfill({ json: { id: 'm1', version: 5, revision: 2, result: n < 2 ? 'not_found' : 'recalled' } });
  });
  await page.getByRole('button', { name: '管理记忆' }).click();
  await expect(dialog).toContainText('已提交云端提取，尚未回读');
  const verify = dialog.getByRole('button', { name: '核验回读' });
  await verify.click();
  await expect(dialog).toContainText('暂未查到本版');
  await verify.click();
  await expect(dialog).toContainText('已从云端回读本版');
  await expect(verify).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '管理记忆' }).click();
  await expect(dialog).toContainText('已从云端回读本版');
  expect(writes.filter(w => Object.hasOwn(w as object, 'action'))).toHaveLength(1);
});

test('窄屏回放按任务核对来源，确认后刷新本次沉淀', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 720 });
  const { reads, writes } = await setup(page);
  const dialog = await replay(page);
  await expect(dialog).toContainText('后缀前的制表符必须拒绝。');
  expect(reads).toEqual([{ projectId, employeeId: 'emp_1' }]);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBeTruthy();
  await checkWorkspaceAccess(page, '窄屏建议');
  await dialog.getByRole('button', { name: '确认生效' }).click();
  await expect(page.getByText('已生效 · 项目约定 v2')).toBeVisible();
  await page.getByRole('button', { name: '查看约定' }).click();
  await expect(dialog).toContainText('后缀前的制表符必须拒绝。');
  expect(writes).toEqual([{ projectId, expectedVersion: 4, action: 'confirm' }]);
});

test('回放只读和来源变更均不可处理，不显示其他任务原文', async ({ page }) => {
  const { detail, writes } = await setup(page);
  detail.canConfirm = detail.canForget = false;
  const dialog = await replay(page);
  await expect(dialog).toContainText('仅项目负责人和审批人');
  await expect(dialog.getByRole('button')).toHaveCount(1);
  await page.keyboard.press('Escape');
  Object.assign(detail, { sourceTaskId: 'other', text: '不应显示的原文', canConfirm: true });
  await page.getByRole('button', { name: '查看建议' }).click();
  await expect(dialog.getByRole('alert')).toContainText('重新核对');
  await expect(dialog).not.toContainText(detail.text);
  await expect(dialog.getByRole('button', { name: '确认生效' })).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('并发修改返回冲突，撤下旧决定并重新读取权限', async ({ page }) => {
  const { item, writes } = await setup(page);
  await page.route(decisionPath, route => {
    item.canConfirm = item.canForget = false;
    return route.fulfill({ status: 409, json: { error: { code: 'version_conflict', message: '记忆已变化' } } });
  });
  const dialog = await profile(page);
  await dialog.getByRole('button', { name: '不采用' }).click();
  await expect(dialog.getByRole('alert')).toContainText('已变化');
  await expect(dialog.getByRole('button', { name: '确认生效' })).toHaveCount(0);
  await dialog.getByRole('button', { name: '刷新记录' }).click();
  await expect(page.getByRole('article')).toContainText('待确认');
  await expect(page.getByRole('button', { name: '核对建议' })).toHaveCount(0);
  expect(writes).toEqual([{ projectId, expectedVersion: 4, action: 'forget' }]);
});

test('复盘冲突需对照旧记忆，不能在单条核对中直接生效', async ({ page }) => {
  const { detail, writes } = await setup(page);
  detail.requiresConflictReview = true;
  const dialog = await profile(page);
  await expect(dialog).toContainText('对照新旧内容');
  await expect(dialog.getByRole('button')).toHaveCount(1);
  expect(writes).toEqual([]);
});
