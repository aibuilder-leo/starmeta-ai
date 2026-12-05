import { expect, test, type Page, type Route } from '@playwright/test';
import type { Employee, Project, TaskView } from '../src/studio/types';

const sha = 'a'.repeat(40), hash = `sha256:${'b'.repeat(64)}`;
const employee: Employee = {
  id: 'emp_1', name: '阿程', state: 'ready', templateId: 'backend-engineer', projectId: 'project_1', environmentId: 'env_local', version: 2,
  scopeText: '接口与回归测试', caps: { read_code: 'ready', submit_report: 'ready', edit_code: 'blocked' }, setup: { message: '只读能力已就绪' }, activeTaskCount: 0,
  readiness: [{ code: 'read_code', status: 'ready', message: '固定基线可读', retryable: false }],
  configuration: {
    manifest: { schemaVersion: 1, employeeId: 'emp_1', revisionId: 'revision_1', templateId: 'backend-engineer', templateVersion: '1.0.0', compilerVersion: '1.0.0', profileRequirement: 'local-v1', files: [{ relativePath: 'identity.md', sha256: hash, size: 8 }], skillManifestHash: hash, promptBundleHash: hash, bundleHash: hash, compiledAt: '2026-11-06T00:00:00.000Z' },
    roleDocs: { identity: '依据证据理解需求', bible: '先读代码再出计划', persona: '清楚表达限制' },
    skills: [{ skillId: 'evidence-report', version: '1.0.0', entrypoint: 'SKILL.md', source: '平台预置', sourceRevision: 'preset-v1', license: 'internal', attribution: '平台维护', reviewStatus: 'approved', files: ['SKILL.md'], requiredCapabilities: ['read_code'], requestedTools: ['readFile'], environmentRequirements: [], content: '记录未验证项' }],
  },
};
const project: Project = { id: 'project_1', name: '合成项目', version: 3, baseBranch: 'main', protectedPaths: ['.git/**'], commands: [{ id: 'unit', kind: 'test', command: 'node test.mjs', required: true, cwd: '.', timeoutMs: 30_000, resultFormat: 'exit_code' }] };

function taskView(): TaskView {
  const report = {
    schemaVersion: 1 as const, taskKind: 'review' as const, baseSha: sha, summary: '功能覆盖不完整，需要补上错误恢复。',
    sections: [{ id: 'recovery', title: '错误恢复', status: 'partial' as const, summary: '有错误提示，缺少重新执行入口。', evidenceIds: ['e1'] }],
    findings: [{ id: 'f1', severity: 'P1' as const, title: '失败任务无法重试', description: '源码只更新错误文案，没有恢复动作。', requirementId: 'recovery', evidenceIds: ['e1'] }],
    evidence: [{ id: 'e1', source: 'code' as const, path: 'src/task.ts', startLine: 4, endLine: 8, claim: '失败分支只有提示信息。', sha256: hash }],
    limitations: ['未执行测试；本次仅做静态阅读。'],
  };
  return {
    task: { id: 'task_1', publicNumber: 'T-1001', title: '检查产品覆盖', kind: 'review', state: 'review', waitReason: null, version: 5, employeeId: employee.id, projectId: project.id, employeeName: employee.name, projectName: project.name, runId: 'run_1', planVersion: 1, planVersionId: 'plan_1', deliveryVersion: 2, location: 'local', goal: '对照产品方案检查实现', branch: '', baseSha: sha, budget: { verifyFails: 0, maxVerifyFails: 3 }, configuration: { revisionId: 'revision_1', bundleHash: hash, environmentVersion: 1, projectVersion: 3, loaded: true, simulated: true } },
    plan: { id: 'plan_1', version: 1, status: 'confirmed', planHash: hash, goal: '核对错误恢复与操作边界', stages: [{ name: '阅读', detail: '读取固定提交的方案和实现' }], acceptance: ['每项结论有文件依据'], allowedPaths: [], forbidden: ['写目标仓库', '执行项目命令'], delivery: 'report' },
    questions: [], answers: [], timeline: [{ eventId: 1, type: 'report.ready', summary: '报告完成引用核验' }], notes: [],
    evidence: null, mr: null, report, pending: { type: 'review', title: '请验收当前评审报告' },
    deliveries: [{ version: 1, kind: 'report', status: 'rejected', report: { ...report, summary: '第一版报告' }, reportHash: hash }, { version: 2, kind: 'report', status: 'review', report, reportHash: hash }],
  };
}

interface Call { path: string; body: Record<string, unknown>; key: string | undefined }
async function fixture(page: Page, onPost?: (route: Route, call: Call) => Promise<boolean>) {
  const state = { view: taskView(), calls: [] as Call[] };
  await page.route('**/rd-api/api/**', async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/rd-api', '');
    const ok = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (request.method() === 'POST') {
      const call = { path, body: request.postData() ? request.postDataJSON() as Record<string, unknown> : {}, key: request.headers()['idempotency-key'] };
      state.calls.push(call);
      if (await onPost?.(route, call)) return;
      if (path === '/api/employees') return ok({ employee }, 201);
      if (path === '/api/tasks') return ok(state.view, 202);
      if (path.endsWith('/plan')) { state.view.task.version++; return ok(state.view); }
      if (path.endsWith('/config')) return ok({ project });
      return ok(state.view);
    }
    if (path === '/api/settings/connections') return ok({ productName: '测试星伴', runtime: 'fake', killSwitch: false, gitlab: { mode: 'fake', configured: false, tokenPresent: false, probe: 'not_run' }, reserved: {}, environment: { id: 'env_local', status: 'ready' } });
    if (path === '/api/pending') return ok({ count: 1 });
    if (path === '/api/employees') return ok({ employees: [employee] });
    if (path === '/api/employees/emp_1') return ok({ employee });
    if (path === '/api/templates') return ok({ templates: [{ id: 'backend-engineer', name: '后端工程师', version: '1.0.0', roleDocs: employee.configuration?.roleDocs, skills: employee.configuration?.skills }] });
    if (path === '/api/projects') return ok({ projects: [project] });
    if (path === '/api/environments') return ok({ environments: [{ id: 'env_local', version: 1, status: 'ready', profileVersion: 'local-v1', readiness: employee.readiness, dependencyPolicy: 'none', capabilities: ['read_code', 'submit_report'], protectedPaths: ['.git/**'] }] });
    if (path === '/api/audit') return ok({ items: [] });
    if (path === '/api/tasks') return ok({ tasks: [] });
    if (path === '/api/tasks/task_1') return ok(state.view);
    if (path.endsWith('/stream')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': keepalive\n\n' });
    return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: path } } });
  });
  return state;
}

test('AC-RD-A13/A14: recruitment shows read-only configuration and reuses request ID after an uncertain response and reload', async ({ page }) => {
  let first = true;
  const state = await fixture(page, async (route, call) => {
    if (call.path === '/api/employees' && first) { first = false; await route.abort('failed'); return true; }
    return false;
  });
  await page.goto('/#/studio/employees/new');
  await expect(page.getByText('evidence-report · 1.0.0')).toBeVisible();
  await page.getByRole('button', { name: '就用这个模板', exact: true }).click();
  await page.getByRole('button', { name: '下一步：确认', exact: true }).click();
  await page.getByRole('button', { name: '创建员工', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '就用这个模板', exact: true }).click();
  await page.getByRole('button', { name: '下一步：确认', exact: true }).click();
  await page.getByRole('button', { name: '创建员工', exact: true }).click();
  await expect(page.getByRole('heading', { name: '阿程', exact: true })).toBeVisible();
  const creates = state.calls.filter((call) => call.path === '/api/employees');
  expect(creates).toHaveLength(2);
  expect(creates[0]?.key).toBeTruthy();
  expect(creates[1]?.key).toBe(creates[0]?.key);
  expect(creates[1]?.body.requestId).toBe(creates[0]?.body.requestId);
  await page.getByRole('tab', { name: '设置', exact: true }).click();
  await expect(page.locator('section.rd-card').filter({ has: page.getByRole('heading', { name: '管理', exact: true }) }).getByText('revision_1', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '能力与资源', exact: true }).click();
  await expect(page.getByText('固定基线可读', { exact: true })).toBeVisible();
});

test('AC-RD-A14/A33: pending submission prevents duplicates and opens an asynchronous read-only task', async ({ page }) => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = await fixture(page, async (route, call) => {
    if (call.path !== '/api/tasks') return false;
    await gate; await route.fulfill({ status: 202, json: state.view }); return true;
  });
  state.view.task.state = 'understanding'; state.view.task.deliveryVersion = 0; state.view.deliveries = []; state.view.report = null; state.view.plan = null;
  await page.goto('/#/studio');
  await page.getByRole('textbox', { name: '目标', exact: true }).fill('只读核对产品覆盖');
  const submit = page.getByRole('button', { name: '发送任务', exact: true });
  await expect(submit).toBeEnabled();
  await submit.evaluate((element) => { (element as HTMLButtonElement).click(); (element as HTMLButtonElement).click(); });
  await expect(page.getByRole('button', { name: '提交中…' })).toBeDisabled();
  await expect.poll(() => state.calls.length).toBe(1);
  release?.();
  await expect(page.getByText('理解中', { exact: true })).toBeVisible();
  expect(state.calls[0]?.body.taskKind).toBe('review');
  await expect(page.getByText('固定基线 ' + sha, { exact: true })).toBeVisible();
});

test('AC-RD-A18: progress refresh preserves plan edits and displays the complete confirmed scope', async ({ page }) => {
  const state = await fixture(page);
  state.view.task.state = 'waiting'; state.view.task.waitReason = 'plan'; state.view.task.deliveryVersion = 0; state.view.deliveries = [];
  if (state.view.plan) state.view.plan.status = 'draft';
  await page.goto('/#/studio/tasks/task_1');
  await page.getByLabel('验收条件（每行一条）').fill('保留我正在输入的新条件');
  state.view.task.version++;
  state.view.timeline.push({ eventId: 2, type: 'progress', summary: '读取补充文件' });
  await page.getByRole('button', { name: '刷新任务' }).click();
  await expect(page.getByLabel('验收条件（每行一条）')).toHaveValue('保留我正在输入的新条件');
  await expect(page.getByText('核对错误恢复与操作边界', { exact: false })).toBeVisible();
  await expect(page.getByText('写目标仓库', { exact: true })).toBeVisible();
  await expect(page.getByLabel('交付方式', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '确认并开始评审' }).click();
  await expect.poll(() => state.calls.length).toBe(2);
  expect(state.calls[0]?.body.acceptance).toEqual(['保留我正在输入的新条件']);
  expect(state.calls[0]?.body.delivery).toBe('report');
  expect(state.calls[0]?.body.allowedPaths).toEqual([]);
  expect(state.calls[1]?.path).toBe('/api/tasks/task_1/start');
  await expect(page.getByRole('button', { name: '确认并开始评审' })).toBeEnabled();
});

test('AC-RD-A35/A36: report history remains read-only and coding starts as a separate linked task', async ({ page }) => {
  const state = await fixture(page);
  await page.goto('/#/studio/tasks/task_1');
  await expect(page.getByRole('heading', { name: '需求覆盖', exact: true })).toBeVisible();
  await expect(page.getByText('未执行测试；本次仅做静态阅读。')).toBeVisible();
  await page.getByLabel('交付版本').selectOption('1');
  await expect(page.getByText('第一版报告', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '验收当前版本' })).toHaveCount(0);
  await page.getByLabel('交付版本').selectOption('2');
  await expect(page.getByRole('button', { name: '验收当前版本' })).toBeVisible();
  await page.getByRole('button', { name: '另建编码任务' }).click();
  await expect(page.getByLabel('任务类型')).toHaveValue('coding');
  await page.getByRole('textbox', { name: '目标', exact: true }).fill('修复报告中的错误恢复，并补充测试');
  await page.getByRole('button', { name: '发送任务', exact: true }).click();
  const create = state.calls.find((call) => call.path === '/api/tasks');
  expect(create?.body).toMatchObject({ taskKind: 'coding', sourceTaskId: 'task_1', sourceDeliveryVersion: 2 });
  expect(state.calls.every((call) => !call.path.includes('/internal/publish'))).toBe(true);
  await expect(page.getByRole('heading', { name: '检查产品覆盖', exact: true })).toBeVisible();
});

test('AC-RD-A18/A21: scope upgrade requires explicit confirmation and recoverable errors remain visible', async ({ page }) => {
  const state = await fixture(page, async (route, call) => {
    if (call.path.endsWith('/messages') && !call.body.upgrade) { await route.fulfill({ status: 200, json: { ...state.view, requires: 'plan_upgrade' } }); return true; }
    if (call.path.endsWith('/retry')) { await route.fulfill({ status: 409, json: { error: { code: 'version_conflict', message: '任务已更新' } } }); return true; }
    return false;
  });
  state.view.task.state = 'failed'; state.view.failure = { code: 'model_timeout', message: '模型请求超时', retryable: true, recoveryAction: '重试任务' };
  await page.goto('/#/studio/tasks/task_1');
  await page.getByLabel('补充说明').fill('另外检查新的范围');
  await page.getByRole('button', { name: '发送补充' }).click();
  await expect(page.getByRole('button', { name: '更新计划后重新确认' })).toBeVisible();
  expect(state.calls).toHaveLength(1);
  await page.getByRole('button', { name: '更新计划后重新确认' }).click();
  await expect.poll(() => state.calls.length).toBe(2);
  expect(state.calls[1]?.body).toMatchObject({ text: '另外检查新的范围', upgrade: true });
  await page.getByRole('button', { name: '重试任务', exact: true }).click();
  await expect(page.getByText('任务已更新', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '重试任务', exact: true })).toBeEnabled();
});

test('AC-RD-A16: project command update sends an explicit expected version without YAML or secrets', async ({ page }) => {
  const state = await fixture(page);
  await page.goto('/#/studio/projects');
  await page.getByText('合成项目 · 配置 v3', { exact: true }).click();
  await page.getByLabel('命令', { exact: true }).fill('node test-v2.mjs');
  await page.getByRole('button', { name: '保存项目新版本' }).click();
  await expect.poll(() => state.calls.length).toBe(1);
  expect(state.calls[0]?.body).toMatchObject({ expectedVersion: 3, baseBranch: 'main', commands: [expect.objectContaining({ command: 'node test-v2.mjs' })] });
  await expect(page.getByLabel(/token|API.?key|YAML/i)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存项目新版本' })).toBeEnabled();
});

test('AC-RD-A16: environment policy changes produce an explicit versioned update with a fixed capability list', async ({ page }) => {
  const state = await fixture(page);
  await page.goto('/#/studio/settings');
  await page.getByText('修改环境策略 · v1', { exact: true }).click();
  await page.getByLabel('依赖准备策略').selectOption('approved_commands');
  await page.getByLabel('执行项目测试', { exact: true }).check();
  await page.getByRole('button', { name: '保存环境新版本' }).click();
  await expect.poll(() => state.calls.length).toBe(1);
  expect(state.calls[0]?.path).toBe('/api/environments/env_local/config');
  expect(state.calls[0]?.body).toMatchObject({ expectedVersion: 1, dependencyPolicy: 'approved_commands', capabilities: ['read_code', 'submit_report', 'run_tests'], protectedPaths: ['.git/**'] });
  expect(state.calls[0]?.body).not.toHaveProperty('modelRouteRef');
  expect(state.calls[0]?.body).not.toHaveProperty('token');
  await expect(page.getByRole('button', { name: '保存环境新版本' })).toBeEnabled();
});

test('AC-RD-A37/A43: settings read failures keep environment and audit unavailable until retry succeeds', async ({ page }) => {
  const state = await fixture(page);
  let failed = true;
  const audit = Array.from({ length: 75 }, (_, index) => ({
    id: 75 - index, at: '2026-11-09T02:00:00.000Z', action: 'config',
    summary: index === 74 ? '合成环境配置已保存' : `合成配置变更 ${75 - index}`,
  }));
  await page.route('**/rd-api/api/audit*', route => {
    if (failed) return route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: '合成审计读取失败' } } });
    const limit = Number(new URL(route.request().url()).searchParams.get('limit') ?? 50);
    return route.fulfill({ json: { items: audit.slice(0, limit) } });
  });
  await page.goto('/#/studio/settings');
  await expect(page.getByRole('alert').filter({ hasText: '环境与审计暂不可用' })).toBeVisible();
  await expect(page.getByText('暂无记录', { exact: true })).toHaveCount(0);
  await expect(page.getByText('修改环境策略 · v1', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '紧急停用', exact: true })).toBeEnabled();
  failed = false;
  await page.getByRole('button', { name: '重新读取设置', exact: true }).click();
  await expect(page.getByText('修改环境策略 · v1', { exact: true })).toBeVisible();
  await expect(page.getByText('合成环境配置已保存', { exact: true })).toBeVisible();
  await expect(page.locator('.rd-settings-audit-list li')).toHaveCount(75);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(state.calls).toHaveLength(0);
});

test('AC-RD-A37/A43: project read failures are retryable and never impersonate an empty or current project', async ({ page }) => {
  const state = await fixture(page);
  let result: 'failed' | 'ready' | 'empty' = 'failed';
  await page.route('**/rd-api/api/projects', (route) => result === 'failed'
    ? route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: '合成项目连接失败' } } })
    : route.fulfill({ status: 200, json: { projects: result === 'ready' ? [project] : [] } }));
  await page.goto('/#/studio/projects');
  const failure = page.getByRole('alert').filter({ hasText: '项目信息暂不可用' });
  await expect(failure).toBeVisible();
  await expect(page.getByRole('heading', { name: '尚未接入项目', exact: true })).toHaveCount(0);
  await expect(page.getByText('已接入', { exact: true })).toHaveCount(0);

  result = 'ready';
  await page.getByRole('button', { name: '重新读取项目', exact: true }).click();
  await expect(page.getByRole('heading', { name: project.name, exact: true })).toBeVisible();
  await expect(failure).toHaveCount(0);

  result = 'failed';
  await page.getByRole('button', { name: '刷新项目', exact: true }).click();
  await expect(failure).toBeVisible();
  await expect(page.getByRole('heading', { name: project.name, exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存项目新版本', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '尚未接入项目', exact: true })).toHaveCount(0);

  result = 'empty';
  await page.getByRole('button', { name: '重新读取项目', exact: true }).click();
  await expect(page.getByRole('heading', { name: '尚未接入项目', exact: true })).toBeVisible();
  await expect(failure).toHaveCount(0);
  expect(state.calls).toHaveLength(0);
});

test('AC-RD-A40/A43: employee failures clear old readiness and recover only from a fresh response', async ({ page }) => {
  await page.clock.install();
  const state = await fixture(page);
  let failed = true, currentEmployee = employee;
  await page.route('**/rd-api/api/employees', (route) => failed
    ? route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: '合成员工连接失败' } } })
    : route.fulfill({ status: 200, json: { employees: [currentEmployee] } }));
  await page.goto('/#/studio/employees');
  const failure = page.getByRole('alert').filter({ hasText: '员工信息暂不可用' });
  const assign = page.getByRole('button', { name: '交给他一个任务', exact: true });
  await expect(failure).toBeVisible();
  await expect(page.locator('.rd-employee-card')).toHaveCount(0);
  await expect(assign).toHaveCount(0);

  failed = false;
  await page.getByRole('button', { name: '重新读取员工', exact: true }).click();
  await expect(page.getByRole('heading', { name: employee.name, exact: true })).toBeVisible();
  await expect(assign).toBeEnabled();

  failed = true;
  await page.clock.runFor(4100);
  await expect(failure).toBeVisible();
  await expect(page.locator('.rd-employee-card')).toHaveCount(0);
  await expect(page.getByText('可接活', { exact: true })).toHaveCount(0);
  await expect(assign).toHaveCount(0);

  failed = false;
  currentEmployee = { ...employee, state: 'disabled', version: employee.version + 1 };
  await page.getByRole('button', { name: '重新读取员工', exact: true }).click();
  await expect(failure).toHaveCount(0);
  await expect(page.getByText('已停用', { exact: true })).toHaveAttribute('data-kind', 'bad');
  await expect(assign).toBeDisabled();
  expect(state.calls).toHaveLength(0);
});

test('AC-RD-A16/A43: a configuration save supersedes an older project refresh', async ({ page }) => {
  let saved = false, release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const state = await fixture(page, async (route, call) => {
    if (call.path !== `/api/projects/${project.id}/config`) return false;
    saved = true;
    await route.fulfill({ status: 200, json: { project: { ...project, version: 4 } } });
    return true;
  });
  await page.goto('/#/studio/projects');
  await page.getByText('合成项目 · 配置 v3', { exact: true }).click();
  await page.getByLabel('命令', { exact: true }).fill('node test-v2.mjs');
  let delayedStarted = false;
  await page.route('**/rd-api/api/projects', async (route) => {
    const responseProject = saved ? { ...project, version: 4 } : project;
    if (!saved) { delayedStarted = true; await gate; }
    await route.fulfill({ status: 200, json: { projects: [responseProject] } });
  });
  try {
    await page.getByRole('button', { name: '刷新项目', exact: true }).click();
    await expect.poll(() => delayedStarted).toBe(true);
    await page.getByRole('button', { name: '保存项目新版本', exact: true }).click();
    await expect(page.getByText('项目配置 v4', { exact: true })).toBeVisible();
    release?.();
    await expect(page.getByText('项目配置 v3', { exact: true })).toHaveCount(0);
    await expect(page.getByText('项目配置 v4', { exact: true })).toBeVisible();
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]?.body.expectedVersion).toBe(3);
  } finally {
    release?.();
  }
});

test('AC-RD-A40/A43: a slow employee read cannot overlap polling or restore a departed page', async ({ page }) => {
  await page.clock.install();
  await fixture(page);
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let delayed = true, requests = 0;
  await page.route('**/rd-api/api/employees', async (route) => {
    requests++;
    const responseEmployee = delayed ? { ...employee, name: '过期员工回执' } : { ...employee, name: '最新员工回执' };
    if (delayed) await gate;
    await route.fulfill({ status: 200, json: { employees: [responseEmployee] } });
  });
  try {
    await page.goto('/#/studio/employees');
    await expect(page.getByRole('status').filter({ hasText: '正在读取员工…' })).toBeVisible();
    await expect.poll(() => requests).toBeGreaterThan(0);
    const started = requests;
    await page.clock.runFor(8500);
    expect(requests).toBe(started);
    await page.getByRole('link', { name: '小组', exact: true }).click();
    await expect(page.getByRole('heading', { name: '小组协作尚未接入', exact: true })).toBeVisible();
    delayed = false;
    await page.getByRole('link', { name: '员工', exact: true }).click();
    await expect(page.getByRole('heading', { name: '最新员工回执', exact: true })).toBeVisible();
    release?.();
    await expect(page.getByRole('heading', { name: '过期员工回执', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '最新员工回执', exact: true })).toBeVisible();
  } finally {
    release?.();
  }
});

test('Y1-3 an acceptance-mapping rejection shows the platform reason verbatim and keeps the draft', async ({ page }) => {
  const state = await fixture(page);
  state.view.task.state = 'waiting'; state.view.task.waitReason = 'plan'; state.view.task.deliveryVersion = 0; state.view.deliveries = [];
  if (state.view.plan) state.view.plan.status = 'draft';
  const platform = '计划验收项与命令映射不一致：acceptanceChecks[0]（每项结论有文件依据）：text 未逐字复制 acceptance 中的任何一项。规则：acceptanceChecks[].text 必须逐字复制 acceptance 中对应的一项（不能改写、合并或新写）；required:true 的映射必须至少列出一个平台已配置的命令 id。请修正后重新提交计划。';
  let planPosts = 0;
  await page.route('**/rd-api/api/tasks/task_1/plan', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    planPosts += 1;
    return route.fulfill({ status: 400, json: { error: { code: 'validation', message: platform } } });
  });
  await page.goto('/#/studio/tasks/task_1');
  await page.getByLabel('验收条件（每行一条）').fill('每项结论有文件依据（加了行号）');
  await page.getByRole('button', { name: '保存计划修改', exact: true }).click();
  await expect.poll(() => planPosts).toBe(1);
  // 服务端平台文案原样显示，不吞错、不换成通用文案。
  const alert = page.getByRole('alert').filter({ hasText: '计划验收项与命令映射不一致' });
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('请修正后重新提交计划');
  await expect(alert).toContainText('validation');
  // 编辑内容保留，用户可以直接修正后再次提交。
  await expect(page.getByLabel('验收条件（每行一条）')).toHaveValue('每项结论有文件依据（加了行号）');
  await expect(page.getByRole('button', { name: '确认并开始评审', exact: true })).toBeEnabled();
  expect(state.calls.filter((call) => call.path.endsWith('/start'))).toHaveLength(0);
});
