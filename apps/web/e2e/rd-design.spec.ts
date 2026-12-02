import { expect, test, type Locator, type Page, type Route, type TestInfo } from '@playwright/test';
import type { Employee, PendingItem, Project, TaskCard, TaskView } from '../src/studio/types';

// Independent synthetic data: importing another spec would register its tests twice.
const sha = 'c'.repeat(40), hash = `sha256:${'d'.repeat(64)}`;

function employee(id: string, name: string, state = 'ready'): Employee {
  return {
    id, name, state, templateId: 'backend-engineer', projectId: 'design_project', environmentId: 'env_local', version: 3,
    scopeText: '根据固定基线核对需求并明确未验证项', activeTaskCount: 0,
    caps: { read_code: state === 'ready' ? 'ready' : 'blocked', submit_report: state === 'ready' ? 'ready' : 'blocked', edit_code: 'blocked' },
    setup: { message: state === 'ready' ? '只读配置已就绪' : '缺少项目读取能力', failedStep: state === 'ready' ? null : 'read_code' },
    readiness: [{ code: 'read_code', status: state === 'ready' ? 'ready' : 'blocked', message: state === 'ready' ? '固定基线可读' : '缺少项目读取能力', retryable: state !== 'ready' }],
    configuration: {
      manifest: { schemaVersion: 1, employeeId: id, revisionId: `revision_${id}`, templateId: 'backend-engineer', templateVersion: '1.0.0', compilerVersion: '1.0.0', profileRequirement: 'local-v1', files: [{ relativePath: 'identity.md', sha256: hash, size: 8 }], skillManifestHash: hash, promptBundleHash: hash, bundleHash: hash, compiledAt: '2026-11-07T00:00:00.000Z' },
      roleDocs: { identity: '以实际证据理解需求', bible: '先阅读固定基线，再确认计划', persona: '区分事实、推断与未验证项' },
      skills: [{ skillId: 'evidence-report', version: '1.0.0', entrypoint: 'SKILL.md', source: '合成平台预置', sourceRevision: 'synthetic-v1', license: 'internal', attribution: '合成维护者', reviewStatus: 'approved', files: ['SKILL.md'], requiredCapabilities: ['read_code'], requestedTools: ['readFile'], environmentRequirements: [], content: '报告引用必须绑定固定基线' }],
    },
  };
}

function task(id: string, title: string, state: string, employeeId = 'design_alpha'): TaskCard {
  return {
    id, publicNumber: `T-${id.replace('design_', '')}`, title, state, kind: 'review', waitReason: null, version: 5,
    employeeId, employeeName: employeeId === 'design_beta' ? '合成员工乙' : '合成员工甲', projectId: 'design_project', projectName: '原型验收合成项目',
    runId: `run_${id}`, planVersion: 1, planVersionId: `plan_${id}`, deliveryVersion: state === 'review' || state === 'done' ? 2 : 0,
    location: 'local', goal: `请只读核对${title}，没有运行测试的内容标未验证。`, branch: '', baseSha: sha,
    currentNode: state === 'done' ? { id: 'completed-review-node', type: 'await_review', status: 'waiting' } : null,
    budget: { verifyFails: 0, maxVerifyFails: 3, spentMs: 1200, maxWallMs: 300_000 },
    configuration: { revisionId: `revision_${employeeId}`, bundleHash: hash, environmentId: 'env_local', environmentVersion: 2, projectVersion: 3, profileVersion: 'local-v1', loaded: true, simulated: true },
  };
}

function taskView(card: TaskCard): TaskView {
  const report = {
    schemaVersion: 1 as const, taskKind: 'review' as const, baseSha: sha, summary: '合成报告：存在未验证项，不能宣称运行通过。',
    sections: [{ id: 'error', title: '错误恢复', status: 'partial' as const, summary: '已看到错误提示；恢复行为未执行验证。', evidenceIds: ['code1'] }],
    findings: [{ id: 'f1', severity: 'P2' as const, title: '恢复入口待验证', description: '仅静态阅读，不能据此判定实际恢复可用。', requirementId: 'error', evidenceIds: ['code1'] }],
    evidence: [{ id: 'code1', source: 'code' as const, path: 'src/synthetic/recovery.ts', startLine: 3, endLine: 7, claim: '错误处理分支存在提示。', sha256: hash }],
    limitations: ['未执行项目脚本；本次仅静态评审。'],
  };
  return {
    task: card,
    plan: { id: `plan_${card.id}`, version: 1, status: 'confirmed', planHash: hash, goal: card.goal, stages: [{ name: '阅读设计', detail: '读取固定基线的设计来源' }, { name: '核对代码', detail: '查找实现与范围证据' }, { name: '提交报告', detail: '保留未验证项与边界' }], acceptance: ['每项结论有对应来源', '不能把静态阅读写成测试通过'], allowedPaths: [], forbidden: ['写目标仓库', '执行项目命令'], delivery: 'report' },
    questions: [], answers: [], timeline: [{ eventId: 1, type: 'understanding.read', summary: '读取合成设计与固定基线' }, { eventId: 2, type: 'report.ready', summary: '合成报告完成引用核验' }],
    notes: [{ id: 'note_1', text: '请保留尚未运行验证的限制。', kind: 'note', createdAt: '2026-11-07T00:00:00.000Z' }],
    evidence: null, mr: null, report: card.deliveryVersion ? report : null,
    deliveries: card.deliveryVersion ? [{ version: 1, kind: 'report', status: 'rejected', report: { ...report, summary: '历史合成报告，只能查看。' }, reportHash: hash }, { version: 2, kind: 'report', status: card.state === 'done' ? 'accepted' : 'review', report, reportHash: hash }] : [],
    pending: card.state === 'review' ? { type: 'review', title: '核对当前报告的证据与限制' } : null,
    allowedActions: card.state === 'review' ? ['cancel'] : card.state === 'running' ? ['pause', 'cancel'] : [],
  };
}

interface Call { path: string; body: Record<string, unknown>; key: string | undefined }
async function fixture(page: Page, onPost?: (route: Route, call: Call) => Promise<boolean>) {
  const project: Project = { id: 'design_project', name: '原型验收合成项目', version: 3, baseBranch: 'main', protectedPaths: ['.git/**'], commands: [] };
  const cards = [task('design_review', '核对产品覆盖', 'review'), task('design_running', '核对错误提示', 'running'), task('design_done', '已验收合成报告', 'done', 'design_beta'), task('design_failed', '失败合成任务', 'failed')];
  const state = {
    employees: [employee('design_alpha', '合成员工甲'), employee('design_beta', '合成员工乙'), employee('design_blocked', '待配置员工', 'needs_setup')],
    project, calls: [] as Call[], cards,
    views: Object.fromEntries(cards.map((card) => [card.id, taskView(card)])),
    pending: [{ id: 'pending_design', taskId: 'design_review', publicNumber: 'T-review', type: 'review', title: '核对当前报告的证据与限制', waitMinutes: 12 }] as PendingItem[],
    unknown: [] as string[],
  };
  await page.route('**/rd-api/api/**', async (route) => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/rd-api', '');
    const ok = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (request.method() === 'POST') {
      const call: Call = { path, body: request.postData() ? request.postDataJSON() as Record<string, unknown> : {}, key: request.headers()['idempotency-key'] };
      state.calls.push(call);
      if (await onPost?.(route, call)) return;
      if (path === '/api/employees') {
        const created = { ...employee('design_created', String(call.body.name)), scopeText: String(call.body.scopeText ?? '') };
        state.employees.push(created); return ok({ employee: created }, 201);
      }
      if (path === '/api/tasks') {
        const created = task('design_created_task', String(call.body.goal), 'understanding', String(call.body.employeeId));
        created.kind = call.body.taskKind === 'coding' ? 'coding' : 'review';
        const view = { ...taskView(created), plan: null, notes: [], timeline: [] };
        state.cards.push(created); state.views[created.id] = view; return ok(view, 202);
      }
      const id = path.split('/')[3];
      if (id && state.views[id]) return ok(state.views[id]);
    }
    if (path === '/api/settings/connections') return ok({ productName: '合成星伴', runtime: 'fake', killSwitch: false, gitlab: { mode: 'fake', configured: false, baseUrl: null, tokenPresent: false, probe: 'not_run' }, reserved: {}, environment: { id: 'env_local', status: 'ready' } });
    if (path === '/api/pending') return ok({ count: state.pending.length, items: state.pending });
    if (path === '/api/employees') return ok({ employees: state.employees });
    if (path.startsWith('/api/employees/')) {
      const found = state.employees.find((item) => item.id === path.split('/')[3]);
      if (found) return ok({ employee: found });
    }
    if (path === '/api/projects') return ok({ projects: [state.project] });
    if (path === '/api/templates') return ok({ templates: [{ id: 'backend-engineer', name: '后端工程师', version: '1.0.0', description: '合成岗位：以证据处理任务', roleDocs: state.employees[0]?.configuration?.roleDocs, skills: state.employees[0]?.configuration?.skills }] });
    if (path === '/api/environments') return ok({ environments: [{ id: 'env_local', name: '本机受控环境', version: 2, status: 'ready', profileVersion: 'local-v1', dependencyPolicy: 'none', capabilities: ['read_code', 'submit_report'], protectedPaths: ['.git/**'], readiness: state.employees[0]?.readiness }] });
    if (path === '/api/audit') return ok({ items: [] });
    if (path === '/api/tasks') {
      const view = url.searchParams.get('view');
      return ok({ tasks: state.cards.filter((card) => view === 'inbox' ? card.state === 'review' : view === 'active' ? ['running', 'understanding'].includes(card.state) : view === 'recent' ? ['done', 'partial', 'failed'].includes(card.state) : true) });
    }
    if (path.endsWith('/stream')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': synthetic keepalive\n\n' });
    if (path.startsWith('/api/tasks/')) {
      const view = state.views[path.split('/')[3] ?? ''];
      if (view) return ok(view);
    }
    state.unknown.push(`${request.method()} ${path}`);
    return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'Synthetic route is not configured' } } });
  });
  return state;
}

async function box(locator: Locator) {
  await expect(locator).toBeVisible();
  const result = await locator.boundingBox();
  if (!result) throw new Error('Expected a visible layout box');
  return result;
}
async function width(locator: Locator, expected: number) {
  expect(Math.abs((await box(locator)).width - expected)).toBeLessThanOrEqual(1);
}
async function twoColumnPanels(locator: Locator) {
  const children = locator.locator(':scope > *');
  await expect(children).toHaveCount(2);
  const panel = await box(locator), left = await box(children.nth(0)), right = await box(children.nth(1));
  expect(Math.abs(left.y - right.y)).toBeLessThanOrEqual(1);
  expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
  // Two children in a three-column directory grid would leave the final third empty.
  expect(Math.abs(right.x + right.width - panel.x - panel.width)).toBeLessThanOrEqual(1);
}
async function noHorizontalOverflow(page: Page) {
  const sizes = await page.evaluate(() => ({
    viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth,
    containers: Array.from(document.querySelectorAll('.rd-content, .rd-workbench, .rd-task-layout')).map((element) => ({ name: element.className, width: element.clientWidth, scroll: element.scrollWidth })),
  }));
  expect(sizes.document).toBeLessThanOrEqual(sizes.viewport + 1);
  expect(sizes.body).toBeLessThanOrEqual(sizes.viewport + 1);
  for (const container of sizes.containers) expect(container.scroll, `${container.name} must not clip horizontal page content`).toBeLessThanOrEqual(container.width + 1);
}

async function attachPageScreenshot(page: Page, info: TestInfo, name: string) {
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path, animations: 'disabled' });
  await info.attach(name, { path, contentType: 'image/png' });
}

test('AC-RD-A37/A38: desktop shell and workbench retain dimensions and hierarchy', async ({ page }, info) => {
  const state = await fixture(page);
  await page.goto('/#/studio');
  await expect(page.getByRole('region', { name: '等我处理', exact: true })).toContainText('核对当前报告的证据与限制');
  await width(page.locator('.rd-nav'), 232);
  expect(Math.abs((await box(page.locator('.rd-topbar'))).height - 52)).toBeLessThanOrEqual(1);
  await expect(page.locator('.rd-brand')).toContainText('合成星伴');
  await expect(page.locator('.rd-topbar').getByRole('button', { name: '新建任务', exact: true })).toBeVisible();
  expect((await box(page.locator('.rd-compose-area'))).width).toBeLessThanOrEqual(861);
  expect((await box(page.locator('.rd-workbench'))).width).toBeLessThanOrEqual(1161);
  const left = await box(page.locator('.rd-workbench-columns > section')), right = await box(page.locator('.rd-workbench-columns > .rd-stack'));
  expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
  expect(Math.abs(right.y - left.y)).toBeLessThanOrEqual(1);
  const delivered = page.locator('.rd-stack > section').filter({ hasText: '最近交付' });
  await expect(delivered).toContainText('已验收合成报告');
  await expect(delivered).not.toContainText('失败合成任务');
  await expect(delivered).not.toContainText('核对产品覆盖');
  await expect(delivered).toContainText('已验收 v2');
  await expect(delivered).not.toContainText('等待验收');
  await expect(page.getByText(/模拟运行/)).toBeVisible();
  await noHorizontalOverflow(page);
  expect(state.calls).toHaveLength(0);
  expect(state.unknown).toEqual([]);
  await attachPageScreenshot(page, info, 'workbench-desktop');
});

test('AC-RD-A38/A43: suggestion chips remain drafts and review submission retains a safe task kind', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = await fixture(page, async (_route, call) => {
    if (call.path === '/api/tasks') await gate;
    return false;
  });
  await page.goto('/#/studio');
  await expect(page.getByRole('combobox', { name: '员工', exact: true })).toHaveValue('design_alpha');
  await expect(page.getByRole('combobox', { name: '员工', exact: true }).locator('option').filter({ hasText: '待配置员工' })).toHaveCount(0);
  await page.getByRole('button', { name: '修复一个缺陷', exact: true }).click();
  await expect(page.getByLabel('任务类型', { exact: true })).toHaveValue('coding');
  await expect(page.getByRole('textbox', { name: '目标', exact: true })).toHaveValue('修复一个缺陷：');
  expect(state.calls).toHaveLength(0);
  await page.getByRole('button', { name: '检查产品覆盖', exact: true }).click();
  await expect(page.getByLabel('任务类型', { exact: true })).toHaveValue('review');
  await page.getByRole('textbox', { name: '目标', exact: true }).fill('只读核对错误提示，不运行项目脚本');
  try {
    await page.getByRole('button', { name: '发送任务', exact: true }).evaluate((element) => { (element as HTMLButtonElement).click(); (element as HTMLButtonElement).click(); });
    await expect(page.getByRole('button', { name: '提交中…', exact: true })).toBeDisabled();
    await expect.poll(() => state.calls.length).toBe(1);
    expect(state.calls[0]).toMatchObject({ path: '/api/tasks', body: { taskKind: 'review', employeeId: 'design_alpha', projectId: 'design_project' } });
    expect(state.calls[0]?.key).toBeTruthy();
    expect(state.calls[0]?.body.requestId).toBe(state.calls[0]?.key);
  } finally { release(); }
  await expect(page).toHaveURL(/#\/studio\/tasks\/design_created_task$/);
  await expect(page.getByRole('region', { name: '任务讨论' })).toContainText('只读评审');
  expect(state.calls.some((call) => /publish|merge_request/.test(call.path))).toBe(false);
});

test('AC-RD-A37: pending drawer and search navigate to actual task records', async ({ page }) => {
  const state = await fixture(page);
  await page.goto('/#/studio');
  await page.getByRole('button', { name: '等你处理 1', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: '等你处理' });
  await expect(drawer).toContainText('核对当前报告的证据与限制');
  await width(drawer, 420);
  await drawer.getByRole('button', { name: '去审阅', exact: true }).click();
  await expect(page).toHaveURL(/#\/studio\/tasks\/design_review$/);
  await expect(drawer).toHaveCount(0);
  await page.getByRole('button', { name: '搜索任务、员工、项目', exact: true }).click();
  const search = page.getByRole('dialog', { name: '全局搜索', exact: true });
  await search.getByRole('textbox', { name: '搜索内容', exact: true }).fill('错误提示');
  await search.getByRole('button', { name: /核对错误提示/ }).click();
  await expect(page).toHaveURL(/#\/studio\/tasks\/design_running$/);
  await expect(page.locator('.rd-task-header h1')).toHaveText('核对错误提示');
  await page.locator('.rd-topbar').getByRole('button', { name: '新建任务', exact: true }).click();
  await expect(page).toHaveURL(/#\/studio\?focus=1$/);
  await expect(page.getByRole('textbox', { name: '目标', exact: true })).toBeFocused();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByLabel('任务类型', { exact: true })).toHaveValue('review');
  expect(state.calls).toHaveLength(0);
  expect(state.unknown).toEqual([]);
});

test('AC-RD-A40: employee card assigns the selected employee and blocks an unready employee', async ({ page }) => {
  await fixture(page);
  await page.goto('/#/studio/employees');
  const card = page.locator('.rd-employee-card').filter({ has: page.getByRole('heading', { name: '合成员工乙', exact: true }) });
  await expect(card).toContainText('原型验收合成项目');
  await card.getByRole('button', { name: '交给他一个任务', exact: true }).click();
  await expect(page.getByLabel('员工', { exact: true })).toHaveValue('design_beta');
  await expect(page.getByLabel('项目', { exact: true })).toHaveValue('design_project');
  await expect(page.getByRole('textbox', { name: '目标', exact: true })).toBeFocused();
  await page.goto('/#/studio/employees');
  const blocked = page.locator('.rd-employee-card').filter({ has: page.getByRole('heading', { name: '待配置员工', exact: true }) });
  await expect(blocked.getByRole('button', { name: '交给他一个任务', exact: true })).toBeDisabled();
});

test('AC-RD-A39: recruitment has three steps, preserves drafts and creates only after confirmation', async ({ page }, info) => {
  const state = await fixture(page);
  await page.goto('/#/studio/employees/new');
  const steps = page.getByRole('list', { name: '招聘步骤', exact: true }).getByRole('listitem');
  await expect(steps).toHaveCount(3);
  await expect(steps).toContainText(['选择岗位模板', '完善信息', '确认创建']);
  await expect(steps.nth(0)).toHaveAttribute('aria-current', 'step');
  await expect(page.getByRole('button', { name: /前端工程师/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: '创建员工', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '就用这个模板', exact: true }).click();
  await expect(steps.nth(1)).toHaveAttribute('aria-current', 'step');
  await page.getByLabel('名称', { exact: true }).fill('合成新员工');
  await page.getByRole('textbox', { name: '职责细化', exact: true }).fill('只读检查产品覆盖');
  await page.getByRole('button', { name: '下一步：确认', exact: true }).click();
  await expect(steps.nth(2)).toHaveAttribute('aria-current', 'step');
  await expect(page.getByText('合成新员工', { exact: true })).toBeVisible();
  await twoColumnPanels(page.locator('.rd-hire > .rd-employee-panels'));
  expect(state.calls).toHaveLength(0);
  await page.getByRole('button', { name: '上一步', exact: true }).click();
  await expect(page.getByLabel('名称', { exact: true })).toHaveValue('合成新员工');
  await expect(page.getByRole('textbox', { name: '职责细化', exact: true })).toHaveValue('只读检查产品覆盖');
  await page.getByRole('button', { name: '下一步：确认', exact: true }).click();
  await page.screenshot({ path: info.outputPath('recruitment-confirmation.png'), animations: 'disabled' });
  expect(state.calls).toHaveLength(0);
  await page.getByRole('button', { name: '创建员工', exact: true }).click();
  await expect.poll(() => state.calls.length).toBe(1);
  expect(state.calls[0]?.body).toMatchObject({ name: '合成新员工', scopeText: '只读检查产品覆盖', templateId: 'backend-engineer', projectId: 'design_project', environmentId: 'env_local' });
  expect(state.calls[0]?.key).toBe(state.calls[0]?.body.requestId);
  await expect(page.getByRole('heading', { name: '合成新员工', exact: true })).toBeVisible();
});

test('AC-RD-A40/A43: all five employee tabs use actual data and growth stays explicitly unavailable', async ({ page }) => {
  const state = await fixture(page);
  await page.goto('/#/studio/employees/design_beta');
  for (const name of ['概览', '工作', '能力与资源', '知识与成长', '设置']) await expect(page.getByRole('tab', { name, exact: true })).toBeVisible();
  await twoColumnPanels(page.locator('.rd-employee-space .rd-employee-panels'));
  await page.getByRole('tab', { name: '工作', exact: true }).click();
  await expect(page.getByText('已验收合成报告', { exact: true })).toBeVisible();
  await expect(page.getByText('核对产品覆盖', { exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: '能力与资源', exact: true }).click();
  await expect(page.getByText(/evidence-report/)).toBeVisible();
  await expect(page.getByText('固定基线可读', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '知识与成长', exact: true }).click();
  await expect(page.getByText(/尚未开放|未接入/)).toBeVisible();
  await expect(page.getByRole('button', { name: '审阅后启用', exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: '设置', exact: true }).click();
  await expect(page.getByText(/职责与边界.*只读/)).toBeVisible();
  await expect(page.getByLabel(/API.?Key|YAML|上传.*Skill/i)).toHaveCount(0);
  await page.goto('/#/studio/employees/design_alpha');
  await expect(page.locator('section.rd-card').filter({ has: page.getByRole('heading', { name: '需要我处理', exact: true }) })).toContainText('核对产品覆盖');
  const deliveries = page.locator('section.rd-card').filter({ has: page.getByRole('heading', { name: '最近交付', exact: true }) });
  await expect(deliveries).not.toContainText('核对产品覆盖');
  await expect(deliveries).toContainText('还没有已验收交付');
  expect(state.calls).toHaveLength(0);
  expect(state.unknown).toEqual([]);
});

test('AC-RD-A41: desktop task keeps a 440px evidence rail, independent scrolling and immutable history', async ({ page }, info) => {
  await fixture(page);
  await page.goto('/#/studio/tasks/design_review');
  const discussion = page.getByRole('region', { name: '任务讨论' }), aside = page.getByRole('complementary', { name: '任务决定与交付证据' });
  await expect(discussion).toContainText('请保留尚未运行验证的限制。');
  await width(aside, 440);
  const mainBox = await box(discussion), asideBox = await box(aside);
  expect(asideBox.x).toBeGreaterThanOrEqual(mainBox.x + mainBox.width - 1);
  await expect(page.getByRole('list', { name: '任务阶段' })).toBeVisible();
  await expect(page.getByLabel('补充说明', { exact: true })).toBeVisible();
  await expect(aside).toContainText('未执行项目脚本；本次仅静态评审。');
  const plan = page.locator('.rd-task-plan');
  await expect(plan).not.toHaveAttribute('open', '');
  await plan.locator(':scope > summary').focus();
  await page.keyboard.press('Enter');
  await expect(plan).toHaveAttribute('open', '');
  await expect(plan).toContainText('写目标仓库');
  const scroll = page.locator('.rd-task-scroll');
  const asideInitial = await aside.evaluate((element) => element.scrollTop);
  await scroll.evaluate((element) => { element.scrollTop = 150; });
  expect(await scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await aside.evaluate((element) => element.scrollTop)).toBe(asideInitial);
  const leftPosition = await scroll.evaluate((element) => element.scrollTop);
  await aside.evaluate((element) => { element.scrollTop = 150; });
  expect(await aside.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(leftPosition);
  await page.getByLabel('交付版本').selectOption('1');
  await expect(aside).toContainText('历史合成报告，只能查看。');
  await expect(page.getByRole('button', { name: '验收当前版本', exact: true })).toHaveCount(0);
  await page.getByLabel('交付版本').selectOption('2');
  await expect(page.getByRole('button', { name: '验收当前版本', exact: true })).toBeVisible();
  await plan.locator(':scope > summary').click();
  await scroll.evaluate((element) => { element.scrollTop = 0; });
  await aside.evaluate((element) => { element.scrollTop = 0; });
  await noHorizontalOverflow(page);
  await attachPageScreenshot(page, info, 'task-desktop');
});

for (const viewport of [{ width: 1100, height: 900 }, { width: 720, height: 900 }, { width: 375, height: 844 }]) {
  test(`AC-RD-A42: ${viewport.width}px breakpoint retains usable navigation, workbench and stacked task evidence`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await fixture(page);
    await page.goto('/#/studio');
    await expect(page.getByRole('textbox', { name: '目标', exact: true })).toBeVisible();
    await width(page.locator('.rd-nav'), 64);
    await noHorizontalOverflow(page);
    if (viewport.width <= 720) {
      await expect(page.getByRole('button', { name: '搜索任务、员工、项目', exact: true })).toBeHidden();
      const left = await box(page.locator('.rd-workbench-columns > section')), right = await box(page.locator('.rd-workbench-columns > .rd-stack'));
      expect(right.y).toBeGreaterThanOrEqual(left.y + left.height - 1);
    }
    await page.screenshot({ path: info.outputPath(`workbench-${viewport.width}.png`), animations: 'disabled' });
    await page.goto('/#/studio/tasks/design_review');
    const discussion = await box(page.getByRole('region', { name: '任务讨论' }));
    const aside = await box(page.getByRole('complementary', { name: '任务决定与交付证据' }));
    expect(aside.y).toBeGreaterThanOrEqual(discussion.y + discussion.height - 1);
    expect(aside.width).toBeLessThanOrEqual(viewport.width - 64 + 1);
    await noHorizontalOverflow(page);
    await page.getByLabel('交付版本').selectOption('1');
    await expect(page.getByText('历史合成报告，只能查看。', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`task-${viewport.width}.png`), animations: 'disabled' });
  });
}

test('AC-RD-A42: light and dark themes persist without changing task data or permission state', async ({ page }, info) => {
  const state = await fixture(page);
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.goto('/#/studio');
  const nav = page.locator('.rd-nav');
  await expect(nav).toBeVisible();
  const light = await nav.evaluate((element) => getComputedStyle(element).backgroundColor);
  await page.getByRole('button', { name: '切换主题', exact: true }).click();
  await expect.poll(() => nav.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(light);
  const dark = await nav.evaluate((element) => getComputedStyle(element).backgroundColor);
  await page.reload();
  await expect.poll(() => nav.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(dark);
  await expect(page.getByLabel('任务类型', { exact: true })).toHaveValue('review');
  expect(state.calls).toHaveLength(0);
  await page.screenshot({ path: info.outputPath('workbench-dark.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '切换主题', exact: true }).click();
  await expect.poll(() => nav.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(light);
  await page.reload();
  await expect.poll(() => nav.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(light);
});


// WCAG relative luminance, including the alpha backgrounds used by semantic tags.
// This audits the actual resolved theme tokens, not a snapshot-approved baseline.
async function semanticContrast(page: Page) {
  const tokens = await page.locator('.rd-app').evaluate((element) => {
    const style = getComputedStyle(element), canvas = document.createElement('canvas');
    canvas.width = 1; canvas.height = 1;
    const context = canvas.getContext('2d')!;
    return Object.fromEntries(['bg', 'surface', 'surface-2', 'ink', 'ink-2', 'muted', 'faint', 'accent-ink', 'accent-soft', 'btn-bg', 'btn-fg', 'ok-ink', 'ok-bg', 'warn-ink', 'warn-bg', 'danger', 'danger-bg', 'violet-ink', 'violet-bg'].map((token) => {
      context.clearRect(0, 0, 1, 1); context.fillStyle = style.getPropertyValue('--' + token).trim(); context.fillRect(0, 0, 1, 1);
      return [token, Array.from(context.getImageData(0, 0, 1, 1).data)];
    }));
  });
  const blend = (fg: number[], bg: number[]) => fg.slice(0, 3).map((c, i) => c * (fg[3]! / 255) + bg[i]! * (1 - fg[3]! / 255));
  const luminance = (rgb: number[]) => rgb.slice(0, 3).map((v) => v / 255).map((v) => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i]!, 0);
  const check = (fg: number[], bg: number[], minimum: number, label: string) => {
    const a = luminance(fg), b = luminance(bg);
    expect((Math.max(a, b) + .05) / (Math.min(a, b) + .05), label).toBeGreaterThanOrEqual(minimum);
  };
  for (const bg of ['bg', 'surface', 'surface-2']) {
    for (const fg of ['ink', 'ink-2', 'muted', 'faint', 'accent-ink']) check(tokens[fg]!, tokens[bg]!, 4.5, `${fg} on ${bg}`);
    for (const [fg, fill] of [['ok-ink', 'ok-bg'], ['warn-ink', 'warn-bg'], ['danger', 'danger-bg'], ['violet-ink', 'violet-bg'], ['accent-ink', 'accent-soft']]) check(tokens[fg!]!, blend(tokens[fill!]!, tokens[bg]!), 3, `${fg} on ${fill}/${bg}`);
  }
  check(tokens['btn-fg']!, tokens['btn-bg']!, 4.5, 'primary button');
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 900 }, { width: 390, height: 844 }]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`AC-RD-A42: ${viewport.width}px ${theme} page matrix, readable tokens, keyboard and reduced motion`, async ({ page }, info) => {
      const state = await fixture(page);
      state.cards[0]!.title = '核对长标题与错误恢复边界，保留所有未验证项和原始证据'.repeat(4);
      await page.setViewportSize(viewport);
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      const routes = [
        ['workbench', '/studio', '.rd-prompt'], ['employees', '/studio/employees', '.rd-employee-grid'],
        ['employee', '/studio/employees/design_alpha', '.rd-employee-tabs'], ['hire', '/studio/employees/new', '.rd-hire-steps'],
        ['task', '/studio/tasks/design_review', '.rd-task-layout'], ['projects', '/studio/projects', '.rd-project-layout'],
        ['settings', '/studio/settings', '.rd-appearance'],
      ];
      for (const [name, path, selector] of routes) {
        await page.goto('/#' + path);
        await expect(page.locator(selector!)).toBeVisible();
        await expect(page.locator('.rd-app')).toHaveAttribute('data-theme', theme);
        await noHorizontalOverflow(page);
        await semanticContrast(page);
        await page.screenshot({ path: info.outputPath(`${name}-${viewport.width}-${theme}.png`), animations: 'disabled' });
      }
      await page.goto('/#/studio');
      await expect(page.getByRole('button', { name: '发送任务', exact: true })).toBeVisible();
      await page.keyboard.press('Tab');
      await page.getByRole('link', { name: '员工', exact: true }).focus();
      expect(await page.getByRole('link', { name: '员工', exact: true }).evaluate((e) => parseFloat(getComputedStyle(e).outlineWidth))).toBeGreaterThanOrEqual(2);
      expect(await page.locator('.rd-dot[data-tone="active"]').first().evaluate((e) => getComputedStyle(e).animationName)).toBe('none');
      await page.getByRole('button', { name: '等你处理 1', exact: true }).click();
      const drawer = page.getByRole('dialog', { name: '等你处理', exact: true });
      await expect(drawer).toBeVisible();
      const bounds = await box(drawer);
      expect(bounds.x).toBeGreaterThanOrEqual(0); expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width + 1);
      await page.keyboard.press('Escape');
      await expect(drawer).toHaveCount(0);
      await expect(page.getByRole('button', { name: '等你处理 1', exact: true })).toBeFocused();
      expect(state.calls).toHaveLength(0);
      expect(state.unknown).toEqual([]);
    });
  }
}

test('AC-RD-A42: standalone system theme follows changes and explicit preferences persist', async ({ page }) => {
  const state = await fixture(page);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/#/studio/settings');
  const setting = page.getByRole('combobox', { name: '外观主题', exact: true });
  await expect(setting).toHaveValue('system');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.rd-app')).toHaveAttribute('data-theme', 'dark');
  await setting.selectOption('light');
  await page.emulateMedia({ colorScheme: 'light' }); await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.rd-app')).toHaveAttribute('data-theme', 'light');
  await page.reload();
  await expect(setting).toHaveValue('light');
  await setting.selectOption('system');
  await page.reload();
  await expect(setting).toHaveValue('system');
  await expect(page.locator('.rd-app')).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('.rd-app')).toHaveAttribute('data-theme', 'light');
  expect(await page.evaluate(() => localStorage.getItem('starmate-rd-theme'))).toBe('system');
  expect(state.calls).toHaveLength(0);
  expect(state.unknown).toEqual([]);
});

test('AC-RD-A38: failed initial load and stale refresh cannot impersonate an empty or ready workbench', async ({ page }) => {
  const state = await fixture(page);
  const broken = '**/rd-api/api/tasks?view=active';
  const fail = (route: Route) => route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: '合成连接失败' } } });
  await page.route(broken, fail);
  await page.goto('/#/studio');
  await expect(page.getByRole('button', { name: '重新读取', exact: true })).toBeVisible();
  await expect(page.getByText('没有等你处理的事', { exact: true })).toHaveCount(0);
  await page.getByRole('textbox', { name: '目标', exact: true }).fill('保留我的草稿');
  await expect(page.getByRole('button', { name: '发送任务', exact: true })).toBeDisabled();
  await page.unroute(broken, fail);
  await page.getByRole('button', { name: '重新读取', exact: true }).click();
  await expect(page.getByRole('button', { name: '发送任务', exact: true })).toBeEnabled();
  await page.route(broken, fail);
  await expect(page.getByRole('button', { name: '重新读取', exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole('button', { name: '发送任务', exact: true })).toBeDisabled();
  await expect(page.getByRole('textbox', { name: '目标', exact: true })).toHaveValue('保留我的草稿');
  await expect(page.getByText('已验收 1 个', { exact: false })).toHaveCount(0);
  expect(state.calls).toHaveLength(0);
});

test('AC-RD-A37/A38: selected project URL follows tabs and partial deliveries are not counted as accepted', async ({ page }) => {
  const state = await fixture(page);
  const partial = task('design_partial', '合成部分交付', 'partial'); partial.deliveryVersion = 2; state.cards.push(partial);
  await page.route('**/rd-api/api/projects', (route) => route.fulfill({ json: { projects: [state.project, { ...state.project, id: 'project_second', name: '第二个合成项目' }] } }));
  await page.goto('/#/studio');
  await expect(page.locator('.rd-hello')).toContainText('已验收 1 个');
  const partialRow = page.getByRole('button').filter({ hasText: '合成部分交付' });
  await expect(partialRow).toContainText('部分完成 v2');
  await expect(partialRow).not.toContainText('已验收');
  await page.goto('/#/studio/projects?project=design_project');
  await page.getByRole('tab', { name: '第二个合成项目', exact: true }).click();
  await expect(page).toHaveURL(/project=project_second$/);
  await page.getByRole('button', { name: '搜索任务、员工、项目', exact: true }).click();
  await page.getByLabel('搜索内容').fill('原型验收合成项目');
  await page.getByRole('dialog', { name: '全局搜索' }).getByRole('button').filter({ hasText: '原型验收合成项目' }).click();
  await expect(page.getByRole('heading', { name: '原型验收合成项目', exact: true })).toBeVisible();
  expect(state.calls).toHaveLength(0);
});

for (const theme of ['light', 'dark'] as const) {
  test(`AC-RD-A42: P3 semantic states, stable employee identity and reduced motion (${theme})`, async ({ page }, info) => {
    const state = await fixture(page);
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'no-preference' });
    const running = state.cards.find((card) => card.id === 'design_running')!;
    running.kind = 'coding'; running.currentNode = { id: 'synthetic-node', type: 'implement', status: 'active' };
    running.updatedAt = '2026-11-07T00:00:00.000Z';
    state.cards.find((card) => card.id === 'design_done')!.updatedAt = 'invalid-synthetic-date';
    state.employees[2]!.state = 'disabled';
    for (const type of ['plan', 'question', 'resource']) state.pending.push({ id: `pending_${type}`, taskId: 'design_review', publicNumber: 'T-review', type, title: `合成${type}待办`, waitMinutes: 3 });
    await page.goto('/#/studio');
    const tag = (label: string) => page.locator('.rd-request-card .rd-tag').filter({ hasText: label });
    await expect(tag('成果验收')).toHaveAttribute('data-kind', 'review');
    await expect(tag('方案确认')).toHaveAttribute('data-kind', 'wait');
    await expect(tag('补充信息')).toHaveAttribute('data-kind', 'accent');
    await expect(tag('资源修复')).toHaveAttribute('data-kind', 'neutral');
    const activeRow = page.locator('.rd-task-row').filter({ hasText: '核对错误提示' });
    await expect(activeRow.locator('time')).toHaveAttribute('datetime', running.updatedAt);
    await expect(activeRow.locator('time')).toHaveAttribute('title', /^任务记录更新时间：/);
    await expect(page.locator('.rd-task-row time')).toHaveCount(1); // Missing or invalid timestamps are not invented.
    const shimmer = activeRow.locator('.rd-shimmer');
    await expect(shimmer).toHaveText('执行任务');
    expect(await shimmer.evaluate((e) => getComputedStyle(e).animationDuration)).toBe('2.4s');
    const rowAvatar = activeRow.locator('.rd-avatar');
    await width(rowAvatar, 22);
    const employeeColor = await rowAvatar.evaluate((e) => getComputedStyle(e).backgroundColor);
    await page.screenshot({ path: info.outputPath(`p3-workbench-${theme}.png`), animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await noHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath(`p3-workbench-mobile-${theme}.png`), animations: 'disabled' });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await shimmer.evaluate((e) => ({ animation: getComputedStyle(e).animationName, image: getComputedStyle(e).backgroundImage, color: getComputedStyle(e).color }))).toMatchObject({ animation: 'none', image: 'none' });
    expect(await shimmer.evaluate((e) => getComputedStyle(e).color)).not.toBe('rgba(0, 0, 0, 0)');

    await page.goto('/#/studio/employees');
    const employeeCard = page.locator('.rd-employee-card').filter({ hasText: '合成员工甲' });
    await width(employeeCard.locator('.rd-avatar'), 36);
    expect(await employeeCard.locator('.rd-avatar').evaluate((e) => getComputedStyle(e).backgroundColor)).toBe(employeeColor);
    await expect(page.locator('.rd-employee-card').filter({ hasText: '待配置员工' }).getByText('已停用', { exact: true })).toHaveAttribute('data-kind', 'bad');
    await page.screenshot({ path: info.outputPath(`p3-employees-${theme}.png`), animations: 'disabled' });
    state.employees[0]!.name = '同一员工改名';
    await page.goto('/#/studio/employees/design_alpha');
    const largeAvatar = page.locator('.rd-employee-page-header .rd-avatar');
    await width(largeAvatar, 52);
    expect(await largeAvatar.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe(employeeColor);
    expect(await largeAvatar.evaluate((e) => getComputedStyle(e).backgroundImage)).toContain('linear-gradient');

    const view = state.views.design_review!;
    view.task.state = 'waiting'; view.task.waitReason = 'plan'; view.task.deliveryVersion = 0;
    view.plan!.status = 'draft'; view.deliveries = []; view.report = null; view.pending = { type: 'plan', title: '核对并确认合成计划' };
    await page.goto('/#/studio/tasks/design_review');
    await expect(page.locator('.rd-task-plan')).toHaveAttribute('data-pending', 'true');
    await expect(page.locator('.rd-task-plan')).toHaveAttribute('open', '');
    for (const card of [page.locator('.rd-task-plan'), page.locator('.rd-task-decision')]) {
      expect(await card.evaluate((e) => getComputedStyle(e).backgroundImage)).toContain('245, 158, 11');
    }
    const taskAvatar = page.locator('.rd-task-person .rd-avatar');
    await width(taskAvatar, 22);
    expect(await taskAvatar.evaluate((e) => getComputedStyle(e).backgroundColor)).toBe(employeeColor);
    await page.getByLabel('补充说明', { exact: true }).fill('保留草稿，不提交');
    const send = page.getByRole('button', { name: '发送补充', exact: true });
    await width(send, 34);
    expect((await box(send)).height).toBe(34);
    expect(await send.evaluate((e) => getComputedStyle(e).backgroundImage)).toContain('linear-gradient');
    await page.screenshot({ path: info.outputPath(`p3-task-${theme}.png`), animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await noHorizontalOverflow(page);
    await page.screenshot({ path: info.outputPath(`p3-task-mobile-${theme}.png`), animations: 'disabled' });
    expect(state.calls).toHaveLength(0);
    expect(state.unknown).toEqual([]);
  });
}
