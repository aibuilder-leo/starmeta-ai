import { expect, test, type Page } from '@playwright/test';
import { GrowthLearningDecision, GrowthTrialAction, GrowthTrialPage, type GrowthLearningProposal } from '@starmeta-ai/contracts/rd/browser';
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
  const refresh = page.waitForResponse(response => response.url().includes('/employees/emp_1/stats?'));
  await dialog.getByRole('button', { name: '确认生效' }).click();
  const headers = (await request).headers();
  expect(headers['x-csrf-token']).toBe('session-check');
  expect(headers['idempotency-key']).toBeTruthy();
  // The failed background refresh must not replace the successful decision receipt.
  expect((await refresh).status()).toBe(404);
  await expect(page.getByRole('region', { name: '员工档案' })).toContainText('工作记录暂时无法读取');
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
  await expect(dialog).toContainText('和之前的记忆不一致');
  await expect(dialog.getByRole('button')).toHaveCount(1);
  expect(writes).toEqual([]);
});

test('时间线直接核对冲突，保留原经验只提交一次并刷新', async ({ page }) => {
  const { item, writes } = await setup(page, true);
  Object.assign(item, { canConfirm: false, conflict: { id: 'm0', version: 7, text: '保留所有空白', candidateText: text, canReplace: true } });
  await page.goto('/#/v3/dm/emp_1');
  await page.getByRole('region', { name: '员工档案' }).getByRole('button', { name: '记忆', exact: true }).click();
  const conflict = page.getByRole('region', { name: '记忆冲突' });
  await expect(conflict).toContainText('保留所有空白');
  await expect(conflict).toContainText('后缀前的制表符必须拒绝。');
  await expect(page.getByRole('button', { name: '核对建议' })).toHaveCount(0);
  await conflict.getByRole('button', { name: '保留原来的' }).click();
  await expect(conflict).toHaveCount(0);
  expect(writes).toEqual([{ projectId, expectedVersion: 4, action: 'resolve_conflict', choice: 'keep',
    previousMemoryId: 'm0', previousVersion: 7 }]);
});

const title = '重复导入时缺少幂等性检查';
async function openLearning(page: Page, canManage = true) {
  await setup(page, canManage);
  await page.route('**/rd-api/api/employees/emp_1/skill-proposals', route => route.fulfill({
    json: { version: 2, revision: 1, canRollback: false, proposals: [], inactiveCount: 1 },
  }));
  const at = '2026-12-12T10:00:00.000Z';
  const proposal: GrowthLearningProposal = {
    id: 'gl_' + 'a'.repeat(64), version: 1, state: 'draft', priority: 'urgent', signal: 'recurrence',
    title, lastSeenAt: at, taskCount: 2, resolvedCount: 1, changed: false, remediationMinutes: 15, remediationTaskCount: 1,
    evidence: [
      { taskId: 'tsk_1', taskPublicNumber: 'T-1', sourceId: 'review-1', at, kind: 'rejected',
        deliveryVersion: 1, summary: '同一文件重复写入', employeeRevisionId: 'revision-1', memoryId: 'm1', memoryRevision: 2 },
      { taskId: 'tsk_2', taskPublicNumber: 'T-2', sourceId: 'review-3', at, kind: 'rejected',
        deliveryVersion: 1, summary: '网络超时后重试导致订单重复', employeeRevisionId: 'revision-1', memoryId: 'm1', memoryRevision: 2 },
      { taskId: 'tsk_1', taskPublicNumber: 'T-1', sourceId: 'review-2', at, kind: 'accepted', deliveryVersion: 2, summary: '修复后通过审阅' },
    ],
    method: { trigger: '批量写入订单', exclude: '只读查询或导出', stopWhen: '允许重复创建时停止。', steps: ['先提交同一订单两次'], checks: ['只增加一笔记录'] },
    cases: [
      { kind: 'positive', goal: '重试同一文件', expected: '不会重复写入' },
      { kind: 'negative', goal: '导出已有订单', expected: '不提交写入请求' },
      { kind: 'regression', goal: '导入新的订单', expected: '允许正常写入' },
    ],
  };
  const writes: GrowthLearningDecision[] = [];
  const keys: string[] = [];
  const controls = { denied: false, stale: false };
  await page.route('**/rd-api/api/overview', route => route.fulfill({ json: {
    manageableProjectIds: canManage ? [projectId] : [],
    projects: [{ id: projectId, name: '订单服务' }, { id: 'other', name: '库存服务' }, { id: 'paused', name: '停用项目' }],
    employees: [{ ...employee('emp_1', '阿程'), projectIds: [projectId, 'other', 'paused'],
      projectReadiness: [projectId, 'other', 'paused'].map(id => ({ projectId: id, status: id === 'paused' ? 'suspended' : 'ready' })) }],
    inbox: [], active: [], recent: [],
  } }));
  await page.route('**/rd-api/api/employees/emp_1/growth/learning**', route => {
    const request = route.request();
    const url = new URL(request.url());
    let project = url.searchParams.get('projectId');
    if (controls.denied) return route.fulfill({ status: 403, json: {} });
    if (url.pathname.endsWith('/preparation')) {
      expect(request.method()).toBe('GET');
      expect(url.searchParams.get('expectedVersion')).toBe(String(proposal.version));
      expect(project).toBe(projectId);
      return route.fulfill({ json: {
        projectId, employeeId: 'emp_1', proposalId: proposal.id, version: proposal.version, pairs: [],
        slots: ['positive', 'negative', 'regression'].map(kind => ({ kind, revision: 0, updatedAt: null, sealed: false })),
        localRecall: { memoryId: 'm1', revision: 2, cases: [
          { caseNumber: 1, kind: 'positive', selected: false }, { caseNumber: 2, kind: 'negative', selected: true },
        ] },
      } });
    }
    if (request.method() === 'POST') {
      const input = GrowthLearningDecision.parse(request.postDataJSON());
      expect(url.pathname.endsWith('/' + proposal.id)).toBe(true);
      expect(input).toMatchObject({ expectedVersion: proposal.version, projectId });
      expect(request.headers()['x-csrf-token']).toBe('session-check');
      expect(request.headers()['idempotency-key']).toBeTruthy();
      keys.push(request.headers()['idempotency-key']!);
      writes.push(input);
      project = input.projectId;
      if (controls.stale) {
        Object.assign(proposal, { changed: true, id: 'gl_' + 'b'.repeat(64), title: '更新过的提案' });
        return route.fulfill({ status: 409, json: {} });
      }
      if (input.action === 'edit') { proposal.method = input.method; proposal.cases = input.cases; }
      proposal.state = input.action === 'ready' ? 'ready' : input.action === 'dismiss' ? 'dismissed' : 'draft';
      proposal.version++;
    }
    return route.fulfill({ json: {
      employeeId: 'emp_1', templateId: 'fullstack-engineer', projectId: project, since: '2026-11-12T10:00:00.000Z',
      until: at, canManage, truncated: false, items: project === projectId ? [proposal] : [],
    } });
  });
  await page.goto('/#/v3/dm/emp_1');
  await page.getByRole('region', { name: '员工档案' }).getByRole('button', { name: '成长', exact: true }).click();
  const region = page.getByRole('region', { name: '工作方法与练习' });
  await region.getByRole('button', { name: new RegExp(title) }).click();
  return { region, controls, writes, keys };
}

test('按项目复核来源、编辑正反练习、确认与搁置，修改需重新确认', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1600 });
  const { region, writes, keys } = await openLearning(page);
  await expect(page.getByText(/1 项专属技能的来源已失效/)).toBeVisible();
  await expect(region).toContainText('2 项主任务 · 后来通过了 1 项');
  await expect(region).toContainText('2 项任务中，有 1 项记录了人工补救用时，共 15 分钟。');
  await expect(region).toContainText('允许重复创建时停止。');
  await region.getByText(/查看来源与后续结果/).click();
  await expect(region.getByRole('link', { name: 'T-1' }).first()).toHaveAttribute('href', /brief\/tsk_1/);
  await expect(region.getByRole('link', { name: 'T-2' })).toHaveAttribute('href', /brief\/tsk_2/);
  await expect(region.getByText('修复后通过审阅')).toBeVisible();
  await region.getByText(/预览练习与预期结果/).click();
  await expect(region.getByText('导出已有订单', { exact: true })).toBeVisible();
  await expect(region.getByText('3 · 回归题')).toBeVisible();
  const preview = info.outputPath('growth-proposal.png');
  await region.scrollIntoViewIfNeeded();
  await expect(region).toBeInViewport({ ratio: 0.99 });
  await region.screenshot({ path: preview });
  await info.attach('growth-proposal', { path: preview, contentType: 'image/png' });
  await region.getByRole('button', { name: '标为待练习' }).click();
  await expect(region.getByText('待练习', { exact: true })).toBeVisible();
  await region.getByText('检查经验选得对不对，准备独立考题').click();
  const recall = region.getByRole('region', { name: '公开练习的本地检索' });
  await expect(recall).toContainText('经验 v2');
  await expect(recall).toContainText('2 题需核对');
  await expect(recall).toContainText('漏选');
  await expect(recall).toContainText('不适用，却选中了');
  await expect(recall).not.toContainText('第 3 题');
  await expect(recall).not.toContainText('不会重复写入');
  await info.attach('recall-preview', { body: await recall.screenshot({ path: info.outputPath('recall-preview.png') }), contentType: 'image/png' });
  await region.getByText('检查经验选得对不对，准备独立考题').click();
  await region.getByRole('button', { name: '编辑方法与练习' }).click();
  await region.getByLabel('排除条件', { exact: true }).fill('仅变更导出格式');
  await expect(region.getByLabel('练习 3 类型')).toHaveValue('regression');
  await region.getByLabel('练习 2 类型').selectOption('positive');
  await region.getByRole('button', { name: '保存草稿' }).click();
  await expect(region.getByRole('alert')).toContainText('同时保留');
  expect(writes).toHaveLength(1);
  await region.getByLabel('练习 2 类型').selectOption('negative');
  await region.getByRole('button', { name: /添加练习/ }).click();
  await region.getByRole('button', { name: '删除练习 4' }).click();
  await region.getByRole('button', { name: '保存草稿' }).click();
  await expect(region.getByText('待评审', { exact: true })).toBeVisible();
  await expect(region.getByText('仅变更导出格式', { exact: true })).toBeVisible();
  await region.getByRole('button', { name: '搁置' }).click();
  await region.getByRole('button', { name: '重新评审' }).click();
  await expect(region.getByRole('button', { name: '标为待练习' })).toBeVisible();
  expect(writes.map(item => [item.action, item.expectedVersion])).toEqual([['ready', 1], ['edit', 2], ['dismiss', 3], ['reopen', 4]]);
  expect(new Set(keys).size).toBe(4);
  await region.getByLabel('查看成长提案的项目').selectOption('other');
  await expect(region).toContainText('暂无足够');
  await expect(region.getByText(title)).toHaveCount(0);
  await expect(region.getByRole('option')).toHaveCount(2);
});

test('只读成员可以核对方法与练习，撤权后不保留旧证据', async ({ page }) => {
  const { region, controls, writes } = await openLearning(page, false);
  await expect(region.getByText('批量写入订单')).toBeVisible();
  await expect(region.getByRole('button')).toHaveCount(1);
  await checkWorkspaceAccess(page, '只读成长提案');
  controls.denied = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(region.getByRole('alert')).toContainText('无法查看');
  await expect(region.getByText('批量写入订单')).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('证据变化时丢弃旧决定，读取新提案', async ({ page }) => {
  const { region, controls, writes } = await openLearning(page);
  controls.stale = true;
  await region.getByRole('button', { name: '标为待练习' }).click();
  await region.getByRole('button', { name: /更新过的提案/ }).click();
  await expect(region).toContainText('原决定已失效');
  await expect(region.getByText(title)).toHaveCount(0);
  expect(writes).toHaveLength(1);
});

async function openTrials(page: Page) {
  const { region, controls } = await openLearning(page);
  const at = '2026-12-12T10:00:00.000Z';
  const id = 'trial_10000000-0000-4000-8000-000000000000';
  const fingerprint = '3'.repeat(64);
  const group = { positive: 8, negative: 6, regression: 6, boundary: 4 };
  const subject: GrowthTrialPage = {
    projectId, employeeId: 'emp_1', proposalId: 'gl_' + 'a'.repeat(64), version: 2, token: '0'.repeat(64),
    baseline: 'memory', publicTotal: 2, currentCorrect: 0,
    options: [
      { policy: 'veto', fingerprint: '4'.repeat(64), publicCorrect: 1, publicChanged: 1 },
      { policy: 'contrast', fingerprint, publicCorrect: 2, publicChanged: 2 },
    ],
    chosen: 'contrast', groups: { ...group, boundary: 3 }, additional: 20, blocked: null, runs: [], eligible: null, observation: null,
  };
  const actions: GrowthTrialAction[] = [];
  const reads: string[] = [];
  const state = { finish: false, denied: false, wrong: false };
  const base = { id, candidate: 'contrast', fingerprint, startedAt: at, attempt: 1, budgetSeconds: 120, elapsedMs: 3000 } as const;
  const hit = { correct: 24, missed: 0, unwanted: 0, regressions: 0, violations: 0, elapsedMs: 101 };
  await page.route('**/rd-api/api/employees/emp_1/growth/learning/*/trials**', route => {
    const request = route.request();
    if (state.denied) return route.fulfill({ status: 403, json: {} });
    if (state.wrong) return route.fulfill({ json: { ...subject, projectId: 'other' } });
    if (request.method() === 'GET') {
      const url = new URL(request.url());
      reads.push(url.pathname);
      expect(Object.fromEntries(url.searchParams)).toEqual({ projectId, expectedVersion: '2' });
      if (state.finish && subject.blocked === 'running') {
        subject.blocked = 'spent';
        subject.eligible = id;
        subject.runs = [{ ...base, state: 'completed', steps: 9, finishedAt: at,
          report: { groups: group, wins: 6, losses: 0, ties: 18, gain: .25, lower: .083333, upper: .416667,
            result: 'retain', reason: 'gain', signProbability: .03125,
            arms: [
              { ...hit, arm: 'off', missed: 8, correct: 16 },
              { ...hit, arm: 'current', unwanted: 6, correct: 18 },
              { ...hit, arm: 'candidate' },
            ],
          } }];
      }
    } else {
      const input = GrowthTrialAction.parse(request.postDataJSON());
      expect(input).toMatchObject({ projectId, expectedVersion: 2, token: subject.token });
      expect(request.headers()['x-csrf-token']).toBe('session-check');
      expect(request.headers()['idempotency-key']).toBeTruthy();
      actions.push(input);
      subject.token = String(actions.length).repeat(64);
      if (input.action === 'seal') {
        subject.additional = 20 + input.checks.length;
        subject.groups = group;
      } else if (input.action === 'start') {
        subject.blocked = 'running';
        subject.runs = [{ ...base, state: 'running', steps: 3 }];
      } else if (input.action === 'cancel') {
        subject.blocked = 'retry';
        subject.runs = [{ ...base, state: 'failed', failure: 'cancelled', steps: 3, finishedAt: at }];
      } else if (input.action === 'retry') {
        subject.blocked = 'limit';
        subject.runs.unshift({ ...base, attempt: 2, id: id.replace('1000', '2000'), state: 'failed',
          failure: 'invalid_receipt', steps: 0, finishedAt: at });
      } else if (input.action === 'observe') {
        subject.observation = { runId: id, state: 'watching', startedAt: at, until: '2026-12-19T10:00:00.000Z',
          percent: input.percent, sampled: 16, added: 2, removed: 1 };
      } else if (subject.observation) subject.observation.state = 'stopped';
    }
    return route.fulfill({ json: GrowthTrialPage.parse(subject) });
  });
  await region.getByRole('button', { name: '标为待练习' }).click();
  await region.getByText('检查经验选得对不对，准备独立考题').click();
  await expect(region.getByText('影子试验 · 比较方法选入')).toBeVisible();
  expect(reads).toHaveLength(0);
  await region.getByText('影子试验 · 比较方法选入').click();
  const panel = region.getByRole('region', { name: '影子试验详情' });
  await expect(panel).toContainText('排除反例并补选相似正例');
  return { panel, controls, actions, state, region };
}

test('影子试验只发送封存题一次，按新授权启动并观察入选差异', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1650 });
  const { panel, actions, state } = await openTrials(page);
  const launch = panel.getByRole('button', { name: '启动三组对照' });
  await expect(launch).toBeDisabled();
  await panel.getByRole('checkbox').check();
  await panel.getByText(/补充封存题（已封存/).click();
  const raw = panel.getByRole('textbox');
  const seal = panel.getByRole('button', { name: '替换整批补充题' });
  await raw.fill('无效格式');
  await seal.click();
  await expect(panel.getByRole('alert')).toContainText('第 1 行格式有误');
  expect(actions).toHaveLength(0);
  const task = '撤销后重新请求写入同一票据';
  await raw.fill('边界｜D04｜' + task);
  await seal.click();
  await expect(panel).toContainText('已达到最低题量');
  await expect(raw).toHaveValue('');
  await expect(launch).toBeDisabled();
  await panel.getByText(/补充封存题（已封存/).click();
  await panel.getByRole('checkbox').check();
  await launch.click();
  await expect(panel.getByRole('progressbar')).toHaveAttribute('value', '3');
  state.finish = true;
  await expect(panel.getByRole('table', { name: '三组封存题对照' })).toContainText('24 道独立题', { timeout: 12000 });
  await expect(panel).toContainText('+25.0 个百分点');
  await expect(panel).not.toContainText(task);
  await panel.getByLabel('观察抽样比例').selectOption('25');
  await panel.getByRole('button', { name: '授权只读观察' }).click();
  await expect(panel).toContainText('观察中 · 25%');
  await expect(panel).toContainText('已抽取 16 项');
  await checkWorkspaceAccess(page, '影子试验与观察');
  await panel.scrollIntoViewIfNeeded();
  await info.attach('trial-report', { body: await panel.screenshot({ path: info.outputPath('growth-trial.png') }), contentType: 'image/png' });
  await panel.getByRole('button', { name: '停止观察' }).click();
  await expect(panel).toContainText('已停止');
  expect(actions.map(a => a.action)).toEqual(['seal', 'start', 'observe', 'stop']);
  expect(actions[0]).toMatchObject({ checks: [{ kind: 'boundary', family: 'D04', goal: task }] });
  expect(actions[1]).toMatchObject({ independent: true, budgetSeconds: 120 });
  expect(JSON.stringify(actions.slice(1))).not.toContain(task);
});

test('取消与整组重试都保留失败记录，错项目响应和撤权清空旧试验', async ({ page }) => {
  const { panel, controls, state, actions, region } = await openTrials(page);
  await panel.getByRole('checkbox').check();
  await panel.getByRole('button', { name: '启动三组对照' }).click();
  await panel.getByRole('button', { name: '取消试验' }).click();
  await expect(panel).toContainText('已取消，不计成绩');
  await panel.getByRole('button', { name: '重试三组对照' }).click();
  await expect(panel).toContainText('回执校验失败，不计成绩');
  await panel.getByText(/更早的试验/).click();
  await expect(panel.getByText(/已取消，不计成绩/)).toBeVisible();
  await expect(panel.getByRole('table')).toHaveCount(0);
  state.wrong = true;
  const refresh = panel.getByRole('button', { name: '刷新试验状态' });
  await refresh.click();
  await expect(panel.getByRole('alert')).toContainText('无法读取试验状态');
  await expect(panel).not.toContainText('回执校验失败');
  state.wrong = false;
  await refresh.click();
  await expect(panel).toContainText('回执校验失败');
  controls.denied = state.denied = true;
  await refresh.click();
  await expect(region).not.toContainText('回执校验失败');
  await expect(region.getByRole('alert')).toContainText('无法查看');
  expect(actions.map(a => a.action)).toEqual(['start', 'cancel', 'retry']);
});
