import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { openServer } from '../../rd-server/src/boot';
import { FakePublisher } from '../../rd-server/src/publisher';
import { FakeRuntime } from '../../rd-server/src/runtime';
import { gitOk } from '../../rd-server/src/git';
import { ensureSeedRepo } from '../../rd-server/src/workspace';
import { removeTestDir } from '../../rd-server/test/helpers';
import type { Employee, TaskView } from '../src/studio/types';
import type { SessionView } from '../src/v2/types';

/**
 * Real HTTP + SQLite + config compiler + browser, with only the model/publisher fake.
 * No page.route or injected responses. Both listeners get ephemeral loopback ports.
 * Run: pnpm --filter @starmeta-ai/web test:bff
 */
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = join(webRoot, 'playwright-report', 'rd-bff');
mkdirSync(artifacts, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), 'starmate-rd-browser-'));
const publisher = new FakePublisher();
const opened = openServer(dir, { runtime: new FakeRuntime(), publisher, backgroundTasks: true, fakeCloud: true, authToken: 'dev-session' });
let web: ViteDevServer | undefined;
let browser: Browser | undefined;
let page: Page | undefined;
const responses: Array<{ method: string; path: string; status: number }> = [];
const scriptErrors: string[] = [];
const downloads: Array<{ file: string; suggestedFilename: string; sha256: string; bytes: number }> = [];
let presetEvidence: { employeeId: string; sessionId: string; state: string; employeeCreateRequests: number } | undefined;
let presetRecoveryEvidence: { employeeId: string; stateBefore: string; stateAfter: string; sessionId: string; sessionState: string; dispatchPosts: number } | undefined;

async function verifyDownload(page: Page, button: string, filename: string, expectedText: string, savedAs = filename) {
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: button, exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(filename);
  await download.saveAs(join(artifacts, savedAs));
  expect(await download.failure()).toBeNull();
  const content = readFileSync(join(artifacts, savedAs));
  expect(content.toString('utf8')).toBe(expectedText);
  downloads.push({ file: savedAs, suggestedFilename: filename, sha256: createHash('sha256').update(content).digest('hex'), bytes: content.length });
}

function codingSnapshot(view: TaskView, version: number, baseSha: string) {
  const delivery = view.deliveries?.find((item) => item.version === version);
  if (!delivery?.codingArtifacts || !delivery.evidence) throw new Error(`Coding v${version} is missing frozen evidence`);
  const { codingArtifacts, evidence } = delivery;
  expect(delivery.kind).toBe('coding');
  expect(delivery.mr).toBeNull();
  expect(evidence).toMatchObject({ baseSha, passed: true });
  expect(evidence.commitSha).toMatch(/^[a-f0-9]{40}$/);
  expect(evidence.commitSha).not.toBe(baseSha);
  expect(codingArtifacts).toMatchObject({
    baseSha, commitSha: evidence.commitSha, status: 'available', filesTruncated: false,
    files: [{ path: 'src/starmate-note.txt', additions: 3, deletions: 0, binary: false }],
    totals: { files: 1, additions: 3, deletions: 0, binaryFiles: 0 },
    patch: { status: 'available', truncated: false, redacted: false },
  });
  expect(codingArtifacts.patch.text).toContain('diff --git a/src/starmate-note.txt b/src/starmate-note.txt');
  expect(codingArtifacts.patch.text).toContain(`+task ${view.task.publicNumber}`);
  expect(codingArtifacts.patch.text).toContain('+attempt ');
  expect(evidence.codingArtifacts).toEqual(codingArtifacts);
  expect(evidence.tests).toHaveLength(1);
  const command = evidence.tests[0];
  expect(command).toMatchObject({ cmd: 'node test/check.mjs', exitCode: 0, passed: 1, failed: 0, unknown: 0 });
  if (!command?.log) throw new Error(`Coding v${version} is missing a command log`);
  expect(command.log).toMatchObject({ status: 'available', truncated: false, redacted: false });
  expect(command.log.text).toContain('STARMATE_RESULT passed=1 failed=0');
  return { delivery, codingArtifacts, evidence, log: command.log };
}

async function verifyCodingDownloads(page: Page, snapshot: ReturnType<typeof codingSnapshot>, name: string, historical = false) {
  const { codingArtifacts, log, delivery } = snapshot;
  const prefix = `${name}-v${delivery.version}`;
  await expect(page.getByRole('region', { name: '代码改动', exact: true })).toContainText(codingArtifacts.baseSha);
  await expect(page.getByRole('region', { name: '代码改动', exact: true })).toContainText(codingArtifacts.commitSha);
  await expect(page.getByRole('list', { name: '改动文件', exact: true })).toContainText('src/starmate-note.txt');
  await verifyDownload(page, '下载补丁', `${prefix}.patch`, codingArtifacts.patch.text, `${prefix}${historical ? '-history' : ''}.patch`);
  const logPanel = page.locator('details.rd-command-log');
  await expect(logPanel).toHaveCount(1);
  if (await logPanel.getAttribute('open') === null) await logPanel.locator('summary').click();
  await expect(page.getByLabel('命令日志', { exact: true })).toHaveText(log.text);
  await verifyDownload(page, '下载日志', `${prefix}-command-1.log.txt`, log.text, `${prefix}${historical ? '-history' : ''}-command-1.log.txt`);
}

try {
  const backend = await opened.app.listen({ host: '127.0.0.1', port: 0 });
  web = await createServer({
    configFile: false, root: webRoot, envDir: dir, plugins: [react()], logLevel: 'error',
    define: { 'import.meta.env.VITE_RD_API': JSON.stringify('/rd-api'), 'import.meta.env.VITE_STARMATE_DEV_SESSION': JSON.stringify('dev-session') },
    server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: { '/rd-api': { target: backend, rewrite: (path) => path.replace(/^\/rd-api/, '') } } },
  });
  await web.listen();
  const address = web.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('Vite did not open a loopback listener');
  const frontend = `http://127.0.0.1:${address.port}`;
  const api = async <T,>(path: string): Promise<T> => {
    const response = await fetch(`${backend}${path}`, { headers: { Authorization: 'Bearer dev-session' } });
    expect(response.status).toBe(200); return response.json() as Promise<T>;
  };
  const seed = join(dir, 'seed-repo');
  const before = { sha: gitOk(seed, ['rev-parse', 'HEAD'], dir), status: gitOk(seed, ['status', '--porcelain'], dir) };
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', (error) => scriptErrors.push(error.message));
  page.on('response', (response) => { const url = new URL(response.url()); if (url.pathname.startsWith('/rd-api/api/')) responses.push({ method: response.request().method(), path: url.pathname.replace('/rd-api', ''), status: response.status() }); });

  await page.goto(`${frontend}/#/studio/employees/new`);
  await expect(page.getByRole('heading', { name: '招聘员工', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '就用这个模板', exact: true }).click();
  await page.getByLabel('名称', { exact: true }).fill('BFF合成员工');
  await page.getByLabel('职责细化').fill('按确认计划核对和修改合成仓库，并如实记录限制');
  await page.getByRole('button', { name: '下一步：确认', exact: true }).click();
  const hireResponse = page.waitForResponse((response) => response.url().endsWith('/api/employees') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '创建员工', exact: true }).click();
  expect((await hireResponse).status()).toBe(201);
  await expect(page.getByRole('heading', { name: 'BFF合成员工', exact: true })).toBeVisible();
  const employeeId = decodeURIComponent(page.url().split('/employees/')[1] ?? '');
  const hired = await api<{ employee: Employee }>(`/api/employees/${employeeId}`);
  expect(hired.employee.state).toBe('ready');
  expect(hired.employee.configuration?.skills).toHaveLength(4);
  expect(hired.employee.configuration?.manifest.bundleHash).toMatch(/^sha256:[a-f0-9]{64}$/);
  await page.getByRole('button', { name: '交给他一个任务' }).click();
  await page.getByLabel('任务类型').selectOption('review');
  await page.getByRole('textbox', { name: '目标', exact: true }).fill('只读检查合成仓库 README 入口，给出文件行依据并明确未执行测试。');
  const createResponse = page.waitForResponse((response) => response.url().endsWith('/api/tasks') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '发送任务', exact: true }).click();
  const createdResponse = await createResponse;
  expect(createdResponse.status()).toBe(202);
  const created = await createdResponse.json() as TaskView;
  const taskId = created.task.id;
  await expect(page.getByRole('button', { name: '确认并开始评审', exact: true })).toBeEnabled({ timeout: 20_000 });
  const planned = await api<TaskView>(`/api/tasks/${taskId}`);
  expect(planned.task).toMatchObject({ kind: 'review', state: 'waiting', waitReason: 'plan', baseSha: before.sha });
  expect(planned.plan).toMatchObject({ delivery: 'report', allowedPaths: [] });
  await page.getByRole('button', { name: '确认并开始评审', exact: true }).click();
  await expect(page.getByRole('button', { name: '验收当前版本', exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('heading', { name: '只读评审报告', exact: true })).toBeVisible();
  await expect(page.getByText('未执行测试', { exact: true })).toBeVisible();
  const delivered = await api<TaskView>(`/api/tasks/${taskId}`);
  expect(delivered.task).toMatchObject({ kind: 'review', state: 'review', deliveryVersion: 1 });
  expect(delivered.report?.baseSha).toBe(before.sha);
  expect(delivered.report?.evidence[0]?.sha256).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(delivered.deliveries?.[0]?.kind).toBe('report');
  expect(delivered.mr).toBeNull();
  await page.screenshot({ path: join(artifacts, 'report-ready.png'), fullPage: true });
  await page.getByRole('button', { name: '验收当前版本', exact: true }).click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
  const accepted = await api<TaskView>(`/api/tasks/${taskId}`);
  expect(accepted.task.state).toBe('done');
  expect(accepted.pending).toBeNull();
  expect(publisher.size).toBe(0);
  expect(gitOk(seed, ['rev-parse', 'HEAD'], dir)).toBe(before.sha);
  expect(gitOk(seed, ['status', '--porcelain'], dir)).toBe(before.status);
  expect(scriptErrors).toEqual([]);
  expect(responses.filter((response) => response.status >= 400)).toEqual([]);
  await page.screenshot({ path: join(artifacts, 'report-accepted.png'), fullPage: true });

  // Use the same configured employee and real HTTP workflow for a diff-only coding task.
  await page.getByRole('button', { name: '另建编码任务', exact: true }).click();
  await expect(page.getByLabel('任务类型')).toHaveValue('coding');
  await page.getByRole('textbox', { name: '目标', exact: true }).fill('在允许路径内记录合成任务说明，由平台执行约定验证，保留固定基线代码差异而不推送。');
  const codingCreateResponse = page.waitForResponse((response) => response.url().endsWith('/api/tasks') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '发送任务', exact: true }).click();
  const codingCreatedResponse = await codingCreateResponse;
  expect(codingCreatedResponse.status()).toBe(202);
  const codingCreated = await codingCreatedResponse.json() as TaskView;
  const codingId = codingCreated.task.id;
  expect(codingCreated.task.employeeId).toBe(employeeId);
  await expect(page.getByRole('radio', { name: '只保留 diff，不推送', exact: true })).toBeVisible({ timeout: 20_000 });
  await page.getByRole('radio', { name: '只保留 diff，不推送', exact: true }).check();
  await page.getByRole('button', { name: '提交回答', exact: true }).click();
  await expect(page.getByRole('button', { name: '确认并开始执行', exact: true })).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByLabel('交付方式')).toHaveValue('diff');
  const codingPlanned = await api<TaskView>(`/api/tasks/${codingId}`);
  expect(codingPlanned.task).toMatchObject({ kind: 'coding', state: 'waiting', waitReason: 'plan', baseSha: before.sha });
  expect(codingPlanned.answers).toContainEqual(expect.objectContaining({ questionId: 'q_delivery', optionId: 'diff' }));
  expect(codingPlanned.plan).toMatchObject({ delivery: 'diff', allowedPaths: ['src/**', 'test/**'] });
  await page.getByRole('button', { name: '确认并开始执行', exact: true }).click();
  await expect(page.getByRole('button', { name: '验收当前版本', exact: true })).toBeEnabled({ timeout: 20_000 });
  await expect(page.getByLabel('交付版本')).toHaveValue('1');
  const codingFirst = await api<TaskView>(`/api/tasks/${codingId}`);
  expect(codingFirst.task).toMatchObject({ kind: 'coding', state: 'review', deliveryVersion: 1, baseSha: before.sha });
  expect(codingFirst.mr).toBeNull();
  const first = codingSnapshot(codingFirst, 1, before.sha);
  await verifyCodingDownloads(page, first, codingFirst.task.publicNumber);
  await page.getByRole('heading', { name: '代码改动', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(artifacts, 'coding-v1-ready.png'), fullPage: true });

  // Pure correction retains the plan/base; FakeRuntime writes a new attempt into v2.
  await page.getByLabel('验收 / 打回说明').fill('请在原计划与原路径内修正任务说明，重新执行验证，不扩大范围。');
  await expect(page.getByRole('checkbox', { name: '扩大范围，重新确认计划', exact: true })).not.toBeChecked();
  const reworkResponse = page.waitForResponse((response) => response.url().endsWith(`/api/tasks/${codingId}/deliveries/1/decision`) && response.request().method() === 'POST');
  await page.getByRole('button', { name: '打回修改', exact: true }).click();
  expect((await reworkResponse).status()).toBe(200);
  await expect(page.getByLabel('交付版本')).toHaveValue('2', { timeout: 20_000 });
  await expect(page.getByRole('button', { name: '验收当前版本', exact: true })).toBeEnabled({ timeout: 20_000 });
  const codingSecond = await api<TaskView>(`/api/tasks/${codingId}`);
  expect(codingSecond.task).toMatchObject({ state: 'review', deliveryVersion: 2, baseSha: before.sha });
  expect(codingSecond.plan?.id).toBe(codingFirst.plan?.id);
  expect(codingSecond.deliveries).toHaveLength(2);
  const second = codingSnapshot(codingSecond, 2, before.sha);
  const historical = codingSnapshot(codingSecond, 1, before.sha);
  expect(second.codingArtifacts.commitSha).not.toBe(first.codingArtifacts.commitSha);
  expect(second.codingArtifacts.patch.text).not.toBe(first.codingArtifacts.patch.text);
  expect(historical.delivery.status).toBe('rejected');
  expect(historical.codingArtifacts).toEqual(first.codingArtifacts);
  expect(historical.evidence).toEqual(first.evidence);
  await verifyCodingDownloads(page, second, codingSecond.task.publicNumber);
  await page.getByRole('heading', { name: '代码改动', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(artifacts, 'coding-v2-ready.png'), fullPage: true });

  await page.getByLabel('交付版本').selectOption('1');
  await expect(page.getByText('正在查看历史交付。只有当前版本可以验收或打回。', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '验收当前版本', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '打回修改', exact: true })).toHaveCount(0);
  await verifyCodingDownloads(page, historical, codingSecond.task.publicNumber, true);
  await page.getByLabel('交付版本').scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(artifacts, 'coding-v1-history.png'), fullPage: true });

  await page.getByLabel('交付版本').selectOption('2');
  await page.getByLabel('验收 / 打回说明').fill('已核对当前 v2 固定基线差异及平台日志，验收通过。');
  await page.getByRole('button', { name: '验收当前版本', exact: true }).click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
  const codingAccepted = await api<TaskView>(`/api/tasks/${codingId}`);
  expect(codingAccepted.task).toMatchObject({ state: 'done', deliveryVersion: 2 });
  expect(codingAccepted.pending).toBeNull();
  expect(codingSnapshot(codingAccepted, 2, before.sha).delivery.status).toBe('accepted');
  expect(codingSnapshot(codingAccepted, 2, before.sha).evidence).toEqual(second.evidence);
  expect(codingSnapshot(codingAccepted, 1, before.sha).evidence).toEqual(first.evidence);
  expect(publisher.size).toBe(0);
  expect(gitOk(seed, ['rev-parse', 'HEAD'], dir)).toBe(before.sha);
  expect(gitOk(seed, ['status', '--porcelain'], dir)).toBe(before.status);
  expect(scriptErrors).toEqual([]);
  expect(responses.filter((response) => response.status >= 400)).toEqual([]);
  await page.screenshot({ path: join(artifacts, 'coding-accepted.png'), fullPage: true });

  await page.goto(`${frontend}/#/v2-lite`);
  await expect(page.getByRole('heading', { name: '要做什么？' })).toBeVisible();
  await page.getByLabel('目标').fill('【依赖】升级依赖并补充说明');
  const v2Create = page.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '发送任务' }).click();
  const v2CreatedResponse = await v2Create;
  expect(v2CreatedResponse.status()).toBe(202);
  const v2Created = await v2CreatedResponse.json() as SessionView;
  const v2Id = v2Created.task.id;
  const dock = page.getByRole('region', { name: '需要你处理' });
  await expect(dock).toContainText('变更依赖', { timeout: 20_000 });
  const gated = await api<SessionView>(`/api/sessions/${v2Id}`);
  expect(gated.task).toMatchObject({ state: 'waiting', waitReason: 'gate' });
  expect(gated.session.gates[0]).toMatchObject({ state: 'pending', ruleId: 'dependency_change' });
  await page.screenshot({ path: join(artifacts, 'v2-gate.png'), fullPage: true });
  await page.getByLabel('补充要求', { exact: true }).fill('请保留清晰的依赖说明');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByText('请保留清晰的依赖说明', { exact: true })).toBeVisible();
  await dock.getByRole('button', { name: '批准', exact: true }).click();
  await expect(dock.getByRole('button', { name: '通过', exact: true })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('tab', { name: '变更' }).click();
  await expect(page.getByRole('list', { name: '改动文件' })).toContainText('package.json');
  const v2Review = await api<SessionView>(`/api/sessions/${v2Id}`);
  expect(v2Review.task.state).toBe('review');
  expect(v2Review.deliveries?.[0]?.codingArtifacts?.files.map((file) => file.path)).toContain('package.json');
  expect(v2Review.deliveries?.[0]?.evidence?.passed).toBe(true);
  await page.screenshot({ path: join(artifacts, 'v2-review-diff.png'), fullPage: true });
  await dock.getByRole('button', { name: '通过', exact: true }).click();
  await expect(page.getByText('已完成', { exact: true })).toBeVisible();
  const v2Accepted = await api<SessionView>(`/api/sessions/${v2Id}`);
  expect(v2Accepted.task.state).toBe('done');
  await page.goto(`${frontend}/#/v2/auto`);
  await page.getByRole('button', { name: '新建规则' }).click();
  const autoForm = page.getByRole('dialog', { name: '新建规则' });
  await autoForm.getByLabel('类型').selectOption('api');
  await autoForm.getByLabel('名称').fill('BFF API 合成规则');
  const ruleResponse = page.waitForResponse((response) => response.url().endsWith('/api/triggers') && response.request().method() === 'POST');
  await autoForm.getByRole('button', { name: '创建规则' }).click();
  const ruleCreated = await ruleResponse;
  expect(ruleCreated.status()).toBe(201);
  const autoRule = await ruleCreated.json() as { trigger: { id: string }; apiToken: string };
  await expect(page.getByRole('dialog', { name: 'API 令牌' })).toContainText('只显示一次');
  await page.getByRole('dialog', { name: 'API 令牌' }).getByRole('button', { name: '已保存' }).click();
  const ruleDetail = page.getByRole('dialog', { name: '规则详情' });
  await ruleDetail.getByRole('button', { name: '启用' }).click();
  await expect(ruleDetail).toContainText('已启用');
  const fired = await fetch(`${backend}/api/v1/inbound/${autoRule.trigger.id}`, { method: 'POST',
    headers: { Authorization: `Bearer ${autoRule.apiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ externalId: 'synthetic-bff-event', text: '合成 API 审查输入' }) });
  expect(fired.status).toBe(200);
  const autoSession = await fired.json() as { outcome: string; sessionId: string; publicNumber: string };
  expect(autoSession.outcome).toBe('created');
  await expect(page.getByRole('complementary', { name: '主导航' })).toContainText('API · BFF API 合成规则', { timeout: 20_000 });
  expect((await api<SessionView>(`/api/sessions/${autoSession.sessionId}`)).session).toMatchObject({ sourceKind: 'api', triggerName: 'BFF API 合成规则' });
  await page.goto(`${frontend}/#/v2/projects`);
  await page.getByRole('switch', { name: /允许云端运行/ }).click();
  const cloudConfirm = page.getByRole('dialog', { name: '确认首次上传' });
  await expect(cloudConfirm).toContainText('模拟云端：仅复制到本机 cloud-sim 目录');
  await cloudConfirm.getByRole('button', { name: '确认上传' }).click();
  await page.goto(`${frontend}/#/v2/`);
  await page.getByLabel('目标').fill('【并行】运行本机并行合成验证');
  const treeResponse = page.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '发送任务' }).click();
  const treeCreated = await (await treeResponse).json() as SessionView;
  const treePanel = page.getByRole('region', { name: '并行子会话' });
  await expect(treePanel).toContainText('backend', { timeout: 30_000 });
  await expect(treePanel).toContainText('tests');
  await expect(treePanel).toContainText('模拟云端', { timeout: 30_000 });
  await expect(page.getByRole('region', { name: '处理会话' }).getByRole('button', { name: '标记完成' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('tab', { name: '变更' }).click();
  await expect(page.getByRole('list', { name: '改动文件' })).toContainText('src/starmate-note.txt');
  await expect(page.getByRole('list', { name: '改动文件' })).toContainText('test/starmate-note.txt');
  const treeView = await api<SessionView>(`/api/sessions/${treeCreated.task.id}`);
  expect(treeView.session.children?.map((child) => child.state)).toEqual(['done', 'done']);
  expect(treeView.evidence?.passed).toBe(true);
  // X1（第二轮）把记忆缺省值改为“确认后生效”；本段继续验证项目显式关闭确认时
  // “返工意见直接生效并注入下一会话”的既有行为，因此先显式写入 requireConfirm:false。
  const memoryProject = opened.cp.store.mustProject('prj_demo');
  opened.cp.store.updateProject('prj_demo', memoryProject.version, { settings: {
    ...(JSON.parse(memoryProject.settings_json) as Record<string, unknown>), memory: { requireConfirm: false } } });
  await page.goto(`${frontend}/#/v2/`);
  await page.getByLabel('目标').fill('BFF 记忆来源会话');
  const memorySourceResponse = page.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '发送任务' }).click();
  const memorySource = await (await memorySourceResponse).json() as SessionView;
  const memoryDock = page.getByRole('region', { name: '处理会话' });
  await expect(memoryDock.getByRole('button', { name: '返工' })).toBeVisible({ timeout: 30_000 });
  const rememberedText = '以后验证边界输入和异常分支';
  await memoryDock.getByLabel('返工意见').fill(rememberedText);
  await memoryDock.getByRole('button', { name: '返工' }).click();
  await expect(page.getByText(`已记住：${rememberedText}`)).toBeVisible({ timeout: 30_000 });
  await expect(memoryDock.getByRole('button', { name: '标记完成' })).toBeVisible({ timeout: 30_000 });
  await page.goto(`${frontend}/#/v2/`);
  await page.getByLabel('目标').fill('BFF 下一会话应用记忆');
  const nextMemoryResponse = page.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '发送任务' }).click();
  const nextMemory = await (await nextMemoryResponse).json() as SessionView;
  await expect(page.getByText('已应用记忆 (1)')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(rememberedText, { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '处理会话' }).getByRole('button', { name: '标记完成' })).toBeVisible({ timeout: 30_000 });
  await page.goto(`${frontend}/#/v2/knowledge/memory`);
  await page.getByRole('button', { name: new RegExp(rememberedText) }).click();
  const memoryDetail = page.getByRole('dialog', { name: '记忆详情' });
  await memoryDetail.getByLabel('同时清除原文').check();
  await memoryDetail.getByRole('button', { name: '遗忘' }).click();
  await expect(memoryDetail).toContainText('已清除');
  await expect(memoryDetail).not.toContainText(rememberedText);
  await memoryDetail.getByRole('button', { name: '关闭详情' }).click();
  await expect(page.getByText(rememberedText, { exact: true })).toHaveCount(0);
  expect((await api<SessionView>(`/api/sessions/${nextMemory.task.id}`)).session.memories?.[0]?.text).toBe('[已清除]');
  expect(opened.cp.store.inputs(memorySource.task.id).some((input) => input.kind === 'review' && input.text === rememberedText)).toBe(true);
  await page.goto(`${frontend}/#/v2/knowledge/skills`);
  await page.getByRole('tab', { name: '市场' }).click();
  const catalogSkill = page.locator('.v2-list-row').filter({ hasText: 'bug-fix' });
  await expect(catalogSkill).toContainText('开发签名');
  await catalogSkill.getByRole('button', { name: '安装' }).click();
  const installDialog = page.getByRole('dialog', { name: '安装技能' });
  await installDialog.getByLabel('安装范围').selectOption('project');
  await installDialog.getByLabel('安装项目').selectOption('prj_demo');
  const skillInstallResponse = page.waitForResponse((response) => response.url().endsWith('/api/skills/install') && response.request().method() === 'POST');
  await installDialog.getByRole('button', { name: '确认安装' }).click();
  expect((await skillInstallResponse).status()).toBe(201);
  await expect(page.getByRole('tab', { name: '已安装' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.v2-list-row').filter({ hasText: 'bug-fix' })).toContainText('1.0.0');
  await page.goto(`${frontend}/#/v2/`);
  await page.getByLabel('目标').fill('BFF 技能冻结验证');
  const skillSessionResponse = page.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '发送任务' }).click();
  const skillSession = await (await skillSessionResponse).json() as SessionView;
  await expect(page.getByText('已应用技能 (1)')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('bug-fix · 1.0.0')).toBeVisible();
  expect((await api<SessionView>(`/api/sessions/${skillSession.task.id}`)).session.skills?.[0]?.skillId).toBe('bug-fix');
  await expect.poll(async () => (await api<SessionView>(`/api/sessions/${skillSession.task.id}`)).task.state, { timeout: 30000 }).toBe('review');
  const wpsSecret = 'synthetic-bff-signing-value';
  process.env.STARMATE_WPS_SIGNING_SECRET = wpsSecret;
  opened.cp.updateWpsSettings({ enabled: true, ownerUserIds: ['owner-bff'], botName: '星伴', chatProjects: { 'chat-bff': 'prj_demo' } });
  const signedWps = async (path: string, value: unknown) => {
    const body = JSON.stringify(value); const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', wpsSecret).update(`${timestamp}.`).update(body).digest('hex');
    const response = await fetch(`${backend}${path}`, { method: 'POST', body, headers: {
      'content-type': 'application/json', 'x-wps-timestamp': timestamp, 'x-wps-signature': signature,
    } });
    expect(response.status).toBe(200); return response.json() as Promise<{ outcome: string; sessionId?: string; summary?: string }>;
  };
  const wpsSender = { userId: 'owner-bff', name: '所有者' };
  const wpsMessage = await signedWps('/hooks/wps', { messageId: 'bff-wps-message', chatId: 'chat-bff', chatType: 'group', sender: wpsSender,
    text: '@星伴 【依赖】测试 WPS 闸门', mentions: [{ name: '星伴' }], context: [], sentAt: new Date().toISOString() });
  expect(wpsMessage.outcome).toBe('created');
  const wpsId = wpsMessage.sessionId!;
  await expect.poll(async () => (await api<SessionView>(`/api/sessions/${wpsId}`)).task.waitReason, { timeout: 30000 }).toBe('gate');
  await expect.poll(() => opened.cp.store.automation.outboxForSession(wpsId).some((row) => row.kind === 'gate.opened'), { timeout: 30000 }).toBe(true);
  const wpsWaiting = await api<SessionView>(`/api/sessions/${wpsId}`);
  await opened.scheduler.tick(new Date());
  const wpsCard = opened.cp.store.automation.outboxForSession(wpsId).find((row) => row.kind === 'gate.opened')!;
  expect(wpsCard.state).toBe('sent');
  if (!wpsCard.external_ref) throw new Error('WPS fake card has no external reference');
  const wpsCardPayload = JSON.parse(wpsCard.payload_json) as { gateId: string; expectedVersion: number };
  await page.goto(`${frontend}/#/v2/s/${encodeURIComponent(wpsWaiting.task.publicNumber)}`);
  await expect(page.getByText('WPS · chat-bff')).toBeVisible();
  await page.getByRole('button', { name: '查看来源线程' }).click();
  await expect(page.getByRole('dialog', { name: 'WPS 来源线程' })).toContainText('bff-wps-message');
  const wpsGate = wpsWaiting.session.gates.find((gate) => gate.state === 'pending')!;
  expect(wpsCardPayload).toMatchObject({ gateId: wpsGate.id, expectedVersion: wpsWaiting.task.version });
  const wpsAction = await signedWps('/hooks/wps/action', { actionId: 'bff-wps-approve', sender: wpsSender, sessionId: wpsId,
    messageId: wpsCard.external_ref, kind: 'gate_decision', gateId: wpsGate.id, decision: 'approve', expectedVersion: wpsCardPayload.expectedVersion });
  expect(wpsAction.outcome).toBe('applied');
  await expect.poll(async () => (await api<SessionView>(`/api/sessions/${wpsId}`)).task.state, { timeout: 30000 }).toBe('review');
  expect(opened.cp.store.mustGate(wpsGate.id).decided_via).toBe('im_wps');
  expect(gitOk(seed, ['rev-parse', 'HEAD'], dir)).toBe(before.sha);
  expect(gitOk(seed, ['status', '--porcelain'], dir)).toBe(before.status);
  expect(scriptErrors).toEqual([]);
  expect(responses.filter((response) => response.status >= 400)).toEqual([]);
  // R2 closed loop: publish result unknown -> read-only auto reconcile -> review, with no re-verification.
  // Restrict the local environment to push-only so the synthetic plan publishes a branch instead of an MR.
  const environments = await api<{ environments: Array<{ id: string; version: number; capabilities: string[] }> }>('/api/environments');
  const localEnvironment = environments.environments.find((item) => item.id === 'env_local');
  if (!localEnvironment) throw new Error('env_local environment is missing');
  const pushOnly = await fetch(`${backend}/api/environments/env_local/config`, { method: 'POST',
    headers: { Authorization: 'Bearer dev-session', 'Content-Type': 'application/json',
      'Idempotency-Key': createHash('sha256').update('bff-env-push-only').digest('hex') },
    body: JSON.stringify({ expectedVersion: localEnvironment.version, capabilities: localEnvironment.capabilities.filter((capability) => capability !== 'create_mr') }) });
  expect(pushOnly.status).toBe(200);
  expect((await api<{ environments: Array<{ id: string; capabilities: string[] }> }>('/api/environments')).environments
    .find((item) => item.id === 'env_local')?.capabilities).not.toContain('create_mr');
  const writesBeforePublish = publisher.writeCalls;
  await page.goto(`${frontend}/#/v2-lite`);
  await page.getByLabel('目标').fill('BFF 发布结果核对合成任务');
  publisher.failNext('unknown_after_push');
  const publishCreate = page.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
  await page.getByRole('button', { name: '发送任务' }).click();
  const publishCreateResponse = await publishCreate;
  expect(publishCreateResponse.status()).toBe(202);
  const publishCreated = await publishCreateResponse.json() as SessionView;
  const publishId = publishCreated.task.id;
  await expect.poll(async () => (await api<SessionView>(`/api/sessions/${publishId}`)).task.waitReason, { timeout: 45_000 }).toBe('publish');
  const unknownPublish = await api<SessionView>(`/api/sessions/${publishId}`);
  expect(unknownPublish.task).toMatchObject({ state: 'waiting', waitReason: 'publish' });
  expect(unknownPublish.publishReconcile).toMatchObject({ operation: 'push', attempts: 0, lastCheckedAt: null, autoExhausted: false });
  expect(publisher.writeCalls - writesBeforePublish).toBe(1);
  await page.goto(`${frontend}/#/s/${encodeURIComponent(unknownPublish.task.publicNumber)}`);
  const publishDock = page.getByRole('region', { name: '需要你处理' });
  await expect(page.locator('.lt-sx-head').getByText('发布待核对', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(publishDock).toContainText('现在核对');
  await expect(publishDock).toContainText('推送或创建 MR 的结果没有确认。平台会自动核对远端，你也可以现在核对。核对不会重新验证，也不会覆盖他人的改动。');
  await page.getByRole('tab', { name: '变更' }).click();
  await expect(page.getByRole('complementary', { name: '工作面板' })).toContainText('结果未确认');
  await page.screenshot({ path: join(artifacts, 'publish-unknown.png'), fullPage: true });
  // Drive the bounded automatic reconciliation with an injected clock; it is read-only and must not re-verify.
  await expect.poll(async () => (await api<SessionView>(`/api/sessions/${publishId}`)).task.state, { timeout: 45_000 }).toBe('waiting');
  await opened.scheduler.tick(new Date(Date.now() + 20_000));
  await expect.poll(async () => (await api<SessionView>(`/api/sessions/${publishId}`)).task.state, { timeout: 45_000 }).toBe('review');
  const reconciledPublish = await api<SessionView>(`/api/sessions/${publishId}`);
  expect(reconciledPublish.publishReconcile ?? null).toBeNull();
  expect(reconciledPublish.task).toMatchObject({ state: 'review', waitReason: 'review', deliveryVersion: 1 });
  expect(reconciledPublish.deliveries).toHaveLength(1);
  expect(reconciledPublish.deliveries?.[0]?.evidence?.commitSha).toMatch(/^[a-f0-9]{40}$/);
  expect(reconciledPublish.session.checkpoints.filter((checkpoint) => checkpoint.kind === 'verify_done')).toHaveLength(1);
  expect(reconciledPublish.failure ?? null).toBeNull();
  expect(publisher.writeCalls - writesBeforePublish).toBe(1);
  await expect(publishDock.getByRole('button', { name: '通过', exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('.lt-sx-head').getByText('待你审阅', { exact: true })).toBeVisible();
  await page.screenshot({ path: join(artifacts, 'publish-reconciled.png'), fullPage: true });
  expect(scriptErrors).toEqual([]);
  expect(responses.filter((response) => response.status >= 400)).toEqual([]);

  // W3b/T6: a brand-new data directory booted with presetEmployee:true already owns the single
  // “全栈研发” employee. Dispatching from the default lite home must reach review with no
  // employee-creation request anywhere in the flow (the UI has no create/duplicate/delete entry).
  const presetDir = mkdtempSync(join(tmpdir(), 'starmate-rd-preset-'));
  const presetPublisher = new FakePublisher();
  const presetOpened = openServer(presetDir, {
    runtime: new FakeRuntime(), publisher: presetPublisher, backgroundTasks: true, presetEmployee: true, authToken: 'dev-session',
  });
  let presetWeb: ViteDevServer | undefined;
  let presetPage: Page | undefined;
  try {
    await presetOpened.ready;
    const presetBackend = await presetOpened.app.listen({ host: '127.0.0.1', port: 0 });
    presetWeb = await createServer({
      configFile: false, root: webRoot, envDir: presetDir, plugins: [react()], logLevel: 'error',
      define: { 'import.meta.env.VITE_RD_API': JSON.stringify('/rd-api'), 'import.meta.env.VITE_STARMATE_DEV_SESSION': JSON.stringify('dev-session') },
      server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: { '/rd-api': { target: presetBackend, rewrite: (path) => path.replace(/^\/rd-api/, '') } } },
    });
    await presetWeb.listen();
    const presetAddress = presetWeb.httpServer?.address();
    if (!presetAddress || typeof presetAddress === 'string') throw new Error('Preset Vite server did not open a loopback listener');
    const presetFrontend = `http://127.0.0.1:${presetAddress.port}`;
    const presetResponses: Array<{ method: string; path: string; status: number }> = [];
    const presetScriptErrors: string[] = [];
    presetPage = await browser!.newPage({ viewport: { width: 1440, height: 1000 } });
    presetPage.on('pageerror', (error) => presetScriptErrors.push(error.message));
    presetPage.on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/rd-api/api/')) presetResponses.push({ method: response.request().method(), path: url.pathname.replace('/rd-api', ''), status: response.status() });
    });
    const presetApi = async <T,>(path: string): Promise<T> => {
      const response = await fetch(`${presetBackend}${path}`, { headers: { Authorization: 'Bearer dev-session' } });
      expect(response.status).toBe(200); return response.json() as Promise<T>;
    };
    const seeded = await presetApi<{ employees: Employee[] }>('/api/employees');
    expect(seeded.employees).toHaveLength(1);
    expect(seeded.employees[0]).toMatchObject({ name: '全栈研发', templateId: 'fullstack-engineer', state: 'ready' });
    const presetEmployeeId = seeded.employees[0]!.id;

    await presetPage.goto(`${presetFrontend}/#/v2-lite`);
    await expect(presetPage.getByRole('heading', { name: '要做什么？' })).toBeVisible();
    await expect(presetPage.getByText(/交给全栈研发/)).toBeVisible();
    await presetPage.getByLabel('模式').selectOption('coding');
    await presetPage.getByLabel('目标').fill('在允许路径内记录合成任务说明，由平台执行约定验证，交付差异不推送。');
    const presetCreate = presetPage.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
    await presetPage.getByRole('button', { name: '发送任务' }).click();
    const presetCreatedResponse = await presetCreate;
    expect(presetCreatedResponse.status()).toBe(202);
    const presetCreated = await presetCreatedResponse.json() as SessionView & { assignment?: { employeeId: string; via: string } };
    expect(presetCreated.assignment).toMatchObject({ employeeId: presetEmployeeId, via: 'auto' });
    await expect(presetPage.locator('.lt-sx-head').getByText('待你审阅', { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(presetPage.getByRole('region', { name: '需要你处理' }).getByRole('button', { name: '通过', exact: true })).toBeVisible();
    const presetReview = await presetApi<SessionView>(`/api/sessions/${presetCreated.task.id}`);
    expect(presetReview.task).toMatchObject({ state: 'review', waitReason: 'review', employeeId: presetEmployeeId, employeeName: '全栈研发', kind: 'coding' });
    expect(presetReview.deliveries).toHaveLength(1);
    expect(presetReview.deliveries?.[0]?.evidence?.passed).toBe(true);
    const employeeCreateRequests = presetResponses.filter((response) => response.method === 'POST' && response.path === '/api/employees').length;
    expect(employeeCreateRequests).toBe(0);
    expect(presetResponses.filter((response) => response.status >= 400)).toEqual([]);
    expect(presetScriptErrors).toEqual([]);
    expect((await presetApi<{ employees: Employee[] }>('/api/employees')).employees).toHaveLength(1);
    expect(presetPublisher.size).toBe(1);
    await presetPage.screenshot({ path: join(artifacts, 'preset-review.png'), fullPage: true });
    presetEvidence = { employeeId: presetEmployeeId, sessionId: presetCreated.task.id, state: presetReview.task.state, employeeCreateRequests };
  } finally {
    await presetPage?.close().catch(() => undefined);
    await presetWeb?.close().catch(() => undefined);
    await presetOpened.release().catch(() => undefined);
    removeTestDir(presetDir);
  }

  // Y1-9: preset employee self-healing over real HTTP. The data directory is booted against a
  // project repository that cannot be read (a plain directory, not a git repository), so the preset
  // "全栈研发" stays needs_setup and the lite home says it is not ready and blocks dispatch. After the
  // repository is repaired into a readable git repo, the user clicks "重新检查"; the employee becomes
  // ready and the same home can dispatch a session through to review. No route mocks are used.
  const recoveryDir = mkdtempSync(join(tmpdir(), 'starmate-rd-preset-recovery-'));
  const brokenRepo = join(recoveryDir, 'broken-repo');
  mkdirSync(brokenRepo, { recursive: true });
  const recoveryPublisher = new FakePublisher();
  const recoveryOpened = openServer(recoveryDir, {
    runtime: new FakeRuntime(), publisher: recoveryPublisher, backgroundTasks: true, presetEmployee: true,
    projectRepo: brokenRepo, authToken: 'dev-session',
  });
  let recoveryWeb: ViteDevServer | undefined;
  let recoveryPage: Page | undefined;
  try {
    await recoveryOpened.ready;
    const recoveryBackend = await recoveryOpened.app.listen({ host: '127.0.0.1', port: 0 });
    recoveryWeb = await createServer({
      configFile: false, root: webRoot, envDir: recoveryDir, plugins: [react()], logLevel: 'error',
      define: { 'import.meta.env.VITE_RD_API': JSON.stringify('/rd-api'), 'import.meta.env.VITE_STARMATE_DEV_SESSION': JSON.stringify('dev-session') },
      server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: { '/rd-api': { target: recoveryBackend, rewrite: (path) => path.replace(/^\/rd-api/, '') } } },
    });
    await recoveryWeb.listen();
    const recoveryAddress = recoveryWeb.httpServer?.address();
    if (!recoveryAddress || typeof recoveryAddress === 'string') throw new Error('Preset recovery Vite server did not open a loopback listener');
    const recoveryFrontend = `http://127.0.0.1:${recoveryAddress.port}`;
    const recoveryResponses: Array<{ method: string; path: string; status: number }> = [];
    const recoveryScriptErrors: string[] = [];
    recoveryPage = await browser!.newPage({ viewport: { width: 1440, height: 1000 } });
    recoveryPage.on('pageerror', (error) => recoveryScriptErrors.push(error.message));
    recoveryPage.on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/rd-api/api/')) recoveryResponses.push({ method: response.request().method(), path: url.pathname.replace('/rd-api', ''), status: response.status() });
    });
    const recoveryApi = async <T,>(path: string): Promise<T> => {
      const response = await fetch(`${recoveryBackend}${path}`, { headers: { Authorization: 'Bearer dev-session' } });
      expect(response.status).toBe(200); return response.json() as Promise<T>;
    };
    const brokenEmployees = await recoveryApi<{ employees: Employee[] }>('/api/employees');
    expect(brokenEmployees.employees).toHaveLength(1);
    expect(brokenEmployees.employees[0]).toMatchObject({ name: '全栈研发', templateId: 'fullstack-engineer', state: 'needs_setup' });
    expect(brokenEmployees.employees[0]?.setup?.message).toBe('无法读取仓库状态');
    const recoveryEmployeeId = brokenEmployees.employees[0]!.id;

    await recoveryPage.goto(`${recoveryFrontend}/#/v2-lite`);
    await expect(recoveryPage.getByRole('heading', { name: '要做什么？' })).toBeVisible();
    const notReady = recoveryPage.locator('.lt-warn');
    await expect(notReady).toContainText('全栈研发尚未就绪');
    await expect(notReady).toContainText('无法读取仓库状态');
    await recoveryPage.getByLabel('模式').selectOption('coding');
    await recoveryPage.getByLabel('目标').fill('在允许路径内记录合成任务说明，由平台执行约定验证，交付差异不推送。');
    await expect(recoveryPage.getByRole('button', { name: '发送任务' })).toBeDisabled();
    await recoveryPage.screenshot({ path: join(artifacts, 'preset-broken-repo.png'), fullPage: true });

    // Repair the checkout the way a user would, then re-check readiness from the lite home.
    ensureSeedRepo(brokenRepo);
    await notReady.getByRole('button', { name: '重新检查' }).click();
    await expect(notReady).toHaveCount(0);
    await expect(recoveryPage.getByRole('button', { name: '发送任务' })).toBeEnabled();
    const readyEmployees = await recoveryApi<{ employees: Employee[] }>('/api/employees');
    expect(readyEmployees.employees[0]).toMatchObject({ id: recoveryEmployeeId, state: 'ready' });
    await recoveryPage.screenshot({ path: join(artifacts, 'preset-recovered-home.png'), fullPage: true });

    const recoveryCreate = recoveryPage.waitForResponse((response) => response.url().endsWith('/api/sessions') && response.request().method() === 'POST');
    await recoveryPage.getByRole('button', { name: '发送任务' }).click();
    const recoveryCreatedResponse = await recoveryCreate;
    expect(recoveryCreatedResponse.status()).toBe(202);
    const recoveryCreated = await recoveryCreatedResponse.json() as SessionView & { assignment?: { employeeId: string; via: string } };
    expect(recoveryCreated.assignment).toMatchObject({ employeeId: recoveryEmployeeId, via: 'auto' });
    await expect(recoveryPage.locator('.lt-sx-head').getByText('待你审阅', { exact: true })).toBeVisible({ timeout: 60_000 });
    const recoveredSession = await recoveryApi<SessionView>(`/api/sessions/${recoveryCreated.task.id}`);
    expect(recoveredSession.task).toMatchObject({ state: 'review', waitReason: 'review', employeeId: recoveryEmployeeId, employeeName: '全栈研发', kind: 'coding' });
    expect(recoveryResponses.filter((response) => response.method === 'POST' && response.path === '/api/employees')).toHaveLength(0);
    expect(recoveryResponses.filter((response) => response.status >= 400)).toEqual([]);
    expect(recoveryScriptErrors).toEqual([]);
    await recoveryPage.screenshot({ path: join(artifacts, 'preset-recovered-review.png'), fullPage: true });
    presetRecoveryEvidence = { employeeId: recoveryEmployeeId, stateBefore: 'needs_setup', stateAfter: 'ready',
      sessionId: recoveryCreated.task.id, sessionState: recoveredSession.task.state,
      dispatchPosts: recoveryResponses.filter((response) => response.method === 'POST' && response.path === '/api/sessions').length };
  } finally {
    await recoveryPage?.close().catch(() => undefined);
    await recoveryWeb?.close().catch(() => undefined);
    await recoveryOpened.release().catch(() => undefined);
    removeTestDir(recoveryDir);
  }

  // v3 常驻研发员工界面：真实 HTTP + SQLite + 模拟提供方；派活后在隐藏入口 #/v3 看到员工、工作项与终端。
  const v3Api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    const response = await fetch(`${backend}${path}`, { ...init, headers: { Authorization: 'Bearer dev-session', 'content-type': 'application/json', 'Idempotency-Key': init?.method === 'POST' ? `bff-v3-${Math.random().toString(36).slice(2)}` : 'bff-v3-get', ...(init?.headers ?? {}) } });
    expect(response.status, `${path} → ${response.status}`).toBeLessThan(400);
    return response.json() as Promise<T>;
  };
  const v3Employee = await v3Api<{ employee: { id: string; name: string; state: string; skills: string[]; skillLabel: string } }>('/api/employees', {
    method: 'POST', body: JSON.stringify({ requestId: 'bff-v3-employee', name: '小云', responsibility: '实现接口并参与评审', skills: ['code', 'review'], projectIds: ['prj_demo'] }),
  });
  expect(v3Employee.employee).toMatchObject({ name: '小云', state: 'ready', skills: ['code', 'review'], skillLabel: '开发·评审' });
  const v3Session = await v3Api<{ task: { id: string; publicNumber: string }; assignment: { employeeId: string } }>('/api/sessions', {
    method: 'POST', body: JSON.stringify({ requestId: 'bff-v3-session', goal: '实现一个健康检查接口', projectId: 'prj_demo', employeeId: v3Employee.employee.id, workKind: 'code', runnerPref: 'auto' }),
  });
  expect(v3Session.assignment.employeeId).toBe(v3Employee.employee.id);
  // 后台派活：等平台把工作项推进到待验收（模拟运行时通常数秒内完成）。
  type V3Sandbox = { id: string; state: string; purpose: string };
  type V3View = { task: { state: string; workKind: string }; session: { sandboxes: V3Sandbox[] } };
  let v3View: V3View = await v3Api<V3View>(`/api/sessions/${v3Session.task.id}`);
  for (let attempt = 0; attempt < 60 && v3View.task.state !== 'review'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    v3View = await v3Api<V3View>(`/api/sessions/${v3Session.task.id}`);
  }
  expect(v3View.task).toMatchObject({ state: 'review', workKind: 'code' });
  // 工作沙箱与验证沙箱分开：验证在独立沙箱里跑，工作沙箱保留实况。
  expect(v3View.session.sandboxes.some((sandbox) => sandbox.purpose === 'work' && sandbox.state === 'ready')).toBe(true);
  expect(v3View.session.sandboxes.some((sandbox) => sandbox.purpose === 'verify')).toBe(true);
  const workSandbox = v3View.session.sandboxes.find((sandbox) => sandbox.purpose === 'work')!;
  const v3Output = await v3Api<{ chunks: Array<{ stream: string; text: string }>; stats: { bytes: number } }>(`/api/sessions/${v3Session.task.id}/sandboxes/${workSandbox.id}/output?after=0`);
  expect(v3Output.chunks.some((chunk) => chunk.stream === 'cmd' && chunk.text.includes('npm test'))).toBe(true);
  expect(v3Output.stats.bytes).toBeGreaterThan(0);

  // 界面：侧栏、工作台、工作项详情与终端都用真实接口（没有 page.route）。
  await page.goto(frontend);
  await expect(page.getByTestId('simulated-badge')).toHaveText('模拟运行');
  await expect(page.getByTestId('employee-card-' + v3Employee.employee.id)).toContainText('小云');
  await expect(page.getByTestId('inbox-' + v3Session.task.publicNumber)).toContainText('实现一个健康检查接口');
  await page.goto(`${frontend}/#/v3/w/${encodeURIComponent(v3Session.task.publicNumber)}`);
  await expect(page.getByTestId('timeline')).toContainText('已提交交付意图');
  // FR-9.1：有待审成果时默认打开“成果”；终端在“沙箱实况”页签里。
  await page.getByTestId('work-tab-sandbox').click();
  await expect(page.getByTestId('terminal')).toContainText('$ npm test');
  await page.getByTestId('work-tab-result').click();
  await expect(page.getByTestId('result')).toBeVisible();
  await page.screenshot({ path: join(artifacts, 'v3-work-item.png'), fullPage: true });
  const v3 = { employeeId: v3Employee.employee.id, sessionId: v3Session.task.id, publicNumber: v3Session.task.publicNumber, sandboxId: workSandbox.id, outputBytes: v3Output.stats.bytes };

  const result = {
    passed: true, runtime: 'FakeRuntime', realHttp: true, routeMocks: false,
    employee: { id: employeeId, state: hired.employee.state, revision: hired.employee.configuration?.manifest.revisionId, skillCount: hired.employee.configuration?.skills.length },
    task: { id: taskId, publicNumber: accepted.task.publicNumber, kind: accepted.task.kind, state: accepted.task.state, baseSha: accepted.task.baseSha, deliveryVersion: accepted.task.deliveryVersion },
    reportHash: accepted.deliveries?.[0]?.reportHash,
    coding: {
      id: codingId, publicNumber: codingAccepted.task.publicNumber, state: codingAccepted.task.state, delivery: codingAccepted.plan?.delivery,
      baseSha: before.sha, deliveryVersion: codingAccepted.task.deliveryVersion,
      versions: [first, second].map(({ delivery, codingArtifacts, evidence }) => ({ version: delivery.version, commitSha: codingArtifacts.commitSha, files: codingArtifacts.totals, commands: evidence.tests.map(({ cmd, exitCode, passed, failed, unknown }) => ({ cmd, exitCode, passed, failed, unknown })) })),
      historicalEvidenceUnchanged: true, historicalAcceptanceUnavailable: true, downloads,
    },
    v2: { id: v2Id, state: v2Accepted.task.state, dependencyGate: gated.session.gates[0]?.id, deliveryVersion: v2Accepted.task.deliveryVersion,
      autoTriggerId: autoRule.trigger.id, autoSessionId: autoSession.sessionId, treeSessionId: treeCreated.task.id,
      memorySourceId: memorySource.task.id, memoryNextId: nextMemory.task.id, skillSessionId: skillSession.task.id, wpsSessionId: wpsId },
    publishReconcile: { id: publishId, state: reconciledPublish.task.state, deliveryVersion: reconciledPublish.task.deliveryVersion,
      writeCalls: publisher.writeCalls - writesBeforePublish,
      verifyRuns: reconciledPublish.session.checkpoints.filter((checkpoint) => checkpoint.kind === 'verify_done').length },
    v3,
    presetEmployee: presetEvidence,
    presetRecovery: presetRecoveryEvidence,
    repositoryUnchanged: true, publisherCalls: publisher.size, publisherWrites: publisher.writeCalls, scriptErrors, responses,
  };
  writeFileSync(join(artifacts, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`rd bff browser ok employee=${employeeId} review=${taskId}/v${accepted.task.deliveryVersion} coding=${codingId}/v${codingAccepted.task.deliveryVersion} v2=${v2Id} state=done preset=${presetEvidence?.employeeId ?? '-'}/${presetEvidence?.state ?? '-'} recovery=${presetRecoveryEvidence?.employeeId ?? '-'}/${presetRecoveryEvidence?.stateAfter ?? '-'} downloads=${downloads.length} api=real runtime=fake mocks=none\n`);
} catch (error) {
  await page?.screenshot({ path: join(artifacts, 'failure.png'), fullPage: true }).catch(() => undefined);
  writeFileSync(join(artifacts, 'result.json'), `${JSON.stringify({ passed: false, message: error instanceof Error ? error.message : 'Unknown integration failure', scriptErrors, downloads, responses }, null, 2)}\n`);
  throw error;
} finally {
  await browser?.close();
  await web?.close();
  await opened.release();
  removeTestDir(dir);
}
