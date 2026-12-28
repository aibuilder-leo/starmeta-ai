import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { dshClientBundle } from '../dsh-client-bundle';
import { openServer } from '../../rd-server/src/boot';
import { FakePublisher } from '../../rd-server/src/publisher';
import { FakeRuntime } from '../../rd-server/src/runtime';
import { removeTestDir } from '../../rd-server/test/helpers';

/**
 * v3 工作台的真实 HTTP + SQLite + 浏览器联调：只有模型与发布器是模拟的，没有 page.route。
 * 流程：就绪清单 → 确认检出 → 派活 → 闸门批准 → 成果待审 → 退回 → 返工闸门 → v2 → 通过。
 * Run: pnpm --filter @starmeta-ai/web test:bff
 */
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = join(webRoot, 'playwright-report', 'rd-bff');
mkdirSync(artifacts, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), 'starmate-rd-browser-'));
const opened = openServer(dir, { runtime: new FakeRuntime(), publisher: new FakePublisher(), backgroundTasks: true, presetEmployee: true, authToken: 'dev-session' });
let web: ViteDevServer | undefined;
let browser: Browser | undefined;
let page: Page | undefined;
const scriptErrors: string[] = [];
const responses: Array<{ method: string; path: string; status: number }> = [];

try {
  await opened.ready;
  const backend = await opened.app.listen({ host: '127.0.0.1', port: 0 });
  web = await createServer({
    configFile: false, root: webRoot, envDir: dir, plugins: [dshClientBundle(), react()], logLevel: 'error',
    resolve: { dedupe: ['react', 'react-dom', '@deepseek-ai/cordis'] },
    define: { 'import.meta.env.VITE_RD_API': JSON.stringify('/rd-api'), 'import.meta.env.VITE_STARMATE_DEV_SESSION': JSON.stringify('dev-session') },
    server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: { '/rd-api': { target: backend, rewrite: (path) => path.replace(/^\/rd-api/, '') } } },
  });
  await web.listen();
  const address = web.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('Vite did not open a loopback listener');
  const frontend = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await context.newPage();
  page.on('pageerror', (error) => scriptErrors.push(error.message));
  page.on('response', (response) => { const url = new URL(response.url()); if (url.pathname.startsWith('/rd-api/api/')) responses.push({ method: response.request().method(), path: url.pathname.replace('/rd-api', ''), status: response.status() }); });
  const dock = page.getByTestId('dock');
  const waitDock = (text: RegExp) => expect(dock.filter({ hasText: text })).toBeVisible({ timeout: 90_000 });

  // 路由跳转早于工作台按需加载。先核对首次概览响应，再检查页面显示的运行模式。
  const [overview] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'GET'
      && response.url() === `${frontend}/rd-api/api/overview`),
    page.goto(`${frontend}/#/v2-lite`),
  ]);
  expect(overview.status()).toBe(200);
  expect(await overview.json()).toMatchObject({ runtime: { id: 'fake', simulated: true } });
  await expect(page).toHaveURL(/#\/v3$/);
  await expect(page.getByTestId('simulated-badge')).toHaveText('模拟运行');

  await expect(page.getByTestId('readiness-checklist')).toBeVisible();
  await page.getByTestId('readiness-checkout').getByRole('link', { name: '去确认' }).click();
  await page.getByRole('button', { name: '确认', exact: true }).click();
  const confirm = page.getByRole('dialog').getByRole('button', { name: /确认/ });
  if (await confirm.count()) await confirm.first().click();
  await page.goto(`${frontend}/#/v3/desk`);
  const ask = page.getByTestId('ask-box');
  await ask.getByRole('textbox').fill('修复导出 CSV 时中文乱码的问题【依赖】');
  await ask.getByRole('button', { name: '发送' }).click();
  await waitDock(/需要你确认/);
  await expect(dock).toContainText('命中闸门规则「变更依赖」');
  await dock.getByRole('button', { name: '批准' }).click();
  await waitDock(/成果 v1 待审/);
  await expect(page.getByTestId('timeline-reads')).toContainText('查看了');
  await page.getByTestId('work-tab-sandbox').click();
  await expect(page.getByTestId('terminal')).toContainText('npm test');
  await page.getByTestId('work-tab-result').click();
  await expect(page.getByTestId('review-workbench')).toBeVisible();
  await dock.getByRole('button', { name: '退回返工' }).click();
  await page.getByLabel('返工理由').fill('Excel 打开还是乱码，请加 BOM');
  await page.getByRole('button', { name: '确认退回' }).click();
  await waitDock(/需要你确认|成果 v2 待审/);
  if (await dock.filter({ hasText: /需要你确认/ }).count()) await dock.getByRole('button', { name: '批准' }).click();
  await waitDock(/成果 v2 待审/);
  // FakeRuntime leaves its three human criteria unmapped. The fourth, source integrity, is automatic.
  await dock.getByRole('button', { name: '验收 v2 · 3 项需核对', exact: true }).click();
  const review = page.getByRole('dialog', { name: '验收 v2', exact: true });
  const accept = review.getByRole('button', { name: '确认验收 v2' });
  await expect(review.getByRole('checkbox')).toHaveCount(3);
  await expect(accept).toBeDisabled();
  await review.getByRole('checkbox', { name: /未执行的检查不算通过/ }).check();
  await review.getByRole('checkbox', { name: /改动不超出允许路径/ }).check();
  await expect(accept).toBeDisabled();
  await review.getByRole('checkbox', { name: /约定测试命令有结构化结果且失败数为 0/ }).check();
  await expect(accept).toBeEnabled();
  const [decision] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname.endsWith('/deliveries/2/decision')),
    accept.click(),
  ]);
  expect(decision.status()).toBe(200);
  const receipt = await decision.json();
  expect(receipt.evidence.id).toEqual(expect.any(String));
  const confirmation = { evidenceId: receipt.evidence.id, checkIndexes: [0, 1, 2] };
  expect(decision.request().postDataJSON()).toMatchObject({ decision: 'accept', manualConfirmation: confirmation });
  expect(receipt.deliveries).toContainEqual(expect.objectContaining({ version: 2, status: 'accepted', manualConfirmation: confirmation }));
  await expect(page.getByTestId('dock')).toHaveCount(0, { timeout: 30_000 });
  const publicNumber = decodeURIComponent(new URL(page.url()).hash.split('/').at(-1) ?? '');
  await page.screenshot({ path: join(artifacts, 'v3-work-item.png'), fullPage: true });
  await page.goto(`${frontend}/#/v3/settings`);
  await page.getByRole('tab', { name: '审计' }).click();
  await expect(page.getByRole('list', { name: '审计记录' })).toContainText('派活');
  await page.goto(`${frontend}/#/v3/chat`);
  const prompt = page.getByRole('textbox', { name: '输入研发问题…' });
  await prompt.fill('验证个人对话删除');
  await prompt.press('Enter');
  await expect(page).toHaveURL(/#\/v3\/chat\/[0-9a-f-]+$/);
  await expect(page.getByRole('button', { name: '转为工作项' })).toBeVisible();
  const conversationUrl = page.url();
  const conversation = page.getByRole('link', { name: '验证个人对话删除' });
  const remove = page.getByRole('button', { name: '删除对话 验证个人对话删除' });
  await expect(conversation).toBeVisible();
  await remove.click();
  await page.getByRole('dialog', { name: '删除对话' }).getByRole('button', { name: '取消', exact: true }).click();
  await expect(conversation).toBeVisible();
  await remove.click();
  await page.getByRole('dialog', { name: '删除对话' }).getByRole('button', { name: '永久删除' }).click();
  await expect(page).toHaveURL(/#\/v3\/chat$/);
  // Destroy the previous document before observing the new request. Its post-delete GET can still be in flight.
  const listUrl = page.url();
  await page.goto('about:blank');
  const [reloadedChats] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname === '/rd-api/api/chats'),
    page.goto(listUrl),
  ]);
  expect(reloadedChats.ok()).toBe(true);
  expect(await reloadedChats.json()).toMatchObject({ chats: [] });
  await expect(page.getByRole('navigation', { name: '对话历史' }).getByText('暂无历史对话')).toBeVisible();
  await page.goto(conversationUrl);
  await expect(page.getByRole('alert')).toContainText('无法读取对话');
  // Delete an inactive chat in the default workspace, preserving the new draft and the completed task.
  await page.goto(frontend + '/#/v3?shell=3');
  const message = page.getByRole('textbox', { name:'输入消息' });
  await message.fill('验证新版对话删除');
  await message.press('Enter');
  await expect(page.getByRole('button', { name:'编辑原问题' })).toBeVisible();
  const nav = page.getByRole('complementary', { name:'工作台导航' });
  await nav.getByRole('button', { name:'新对话', exact:true }).click();
  await message.fill('另一段未发送的内容');
  const previous = nav.getByRole('button', { name:'验证新版对话删除', exact:true });
  await previous.hover();
  await nav.getByRole('button', { name:'删除对话 验证新版对话删除' }).click();
  const [deleted] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'DELETE'
      && new URL(response.url()).pathname.startsWith('/rd-api/api/chats/')),
    page.getByRole('dialog', { name:'删除对话' }).getByRole('button', { name:'永久删除' }).click(),
  ]);
  expect(deleted.status()).toBe(204);
  await expect(previous).toHaveCount(0);
  await expect(message).toHaveValue('另一段未发送的内容');
  // Exercise playback against the versioned session created above, including the earlier rejection.
  await page.goto(frontend + '/#/v3/brief?shell=3');
  await expect(page.getByText('已验收', { exact:true })).toBeVisible();
  await expect(page.getByRole('button', { name: /3 项已人工核对/ })).toBeVisible();
  await expect(page.getByText('模拟运行', { exact:false }).first()).toBeVisible();
  const phases = page.getByRole('navigation', { name:'工作阶段' });
  await expect(phases.getByRole('button')).toHaveCount(5);
  await expect(page.getByRole('button',{name:'工作回放'})).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('heading',{name:'工作过程'})).toBeVisible();
  await page.emulateMedia({reducedMotion:'reduce'});
  const playbackPage = page;
  const inspectPlayback = async (label: string) => {
    const scan = await new AxeBuilder({ page: playbackPage }).analyze();
    expect(scan.violations.filter(v=>v.impact==='critical'||v.impact==='serious')
      .map(v=>[v.id,v.nodes.map(n=>[n.target,n.failureSummary])]),label).toEqual([]);
    expect(await playbackPage.locator('main').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy();
  };
  await inspectPlayback('desktop');
  const theme = page.getByRole('button', { name: '切换深浅模式' });
  await theme.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await page.reload();
  await expect(phases).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await inspectPlayback('dark');
  await theme.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme','light');
  await page.keyboard.press('ArrowRight');
  const summary = phases.getByRole('button',{name:'任务简报'});
  await expect(summary).toHaveAttribute('aria-current','step');
  await summary.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('heading',{name:'工作计划'})).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('heading',{name:'验证结果'})).toBeVisible();
  await page.keyboard.press('ArrowRight');
  const oldVersion = page.getByRole('button',{name:/v1 · 已退回/});
  await oldVersion.click();
  await expect(oldVersion).toHaveAttribute('aria-pressed','true');
  await expect(page.getByRole('blockquote')).toContainText('Excel');
  await page.setViewportSize({width:390,height:820});
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('heading',{name:'启动时带入的经验'})).toBeVisible();
  await summary.click();
  await expect(page.getByRole('heading',{name:'成果一览'})).toBeVisible();
  expect(await page.locator('main').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBeTruthy();
  await inspectPlayback('mobile');
  await page.getByRole('button',{name:'打开导航'}).click();
  await expect(page.getByRole('button',{name:'工作回放'})).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Escape');
  await expect(phases.getByRole('button',{name:'任务简报'})).toHaveAttribute('aria-current','step');
  // Create in the original workbench, then chat and manage the assignment in the three-pane view.
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(frontend + '/#/v3/desk?shell=0');
  await page.getByTestId('nav-new-employee').click();
  const hire = page.getByTestId('new-employee-dialog');
  await hire.getByLabel('名字').fill('小星');
  await expect(hire.getByLabel('岗位').locator('option:checked')).toContainText('全栈');
  await expect(hire.getByText(/暂不分配项目/)).toBeVisible();
  const [created] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/rd-api/api/employees')),
    hire.getByRole('button', { name: '创建', exact: true }).click(),
  ]);
  expect(created.ok()).toBeTruthy();
  expect(created.request().postDataJSON()).toMatchObject({ name: '小星', projectIds: [] });
  await expect(page).toHaveURL(/#\/v3\/dm\/[^/?]+$/);
  const employeeId = page.url().split('/dm/')[1]!;
  await expect(nav.getByRole('button', { name: '数字员工' })).toHaveAttribute('aria-expanded', 'true');
  await expect(nav.getByRole('button', { name: '星伴 主 Agent' })).toBeVisible();
  await expect(nav.getByRole('button', { name: /小星/ })).toHaveCount(0);
  const assignments = page.getByTestId('employee-projects');
  await expect(assignments).toContainText('未分配项目');
  const dm = page.getByPlaceholder('和小星单独聊…');
  await dm.fill('聊聊如何整理需求');
  await dm.press('Enter');
  await expect(page.getByRole('button', { name: '编辑原问题' })).toBeVisible();
  await page.screenshot({ path: join(artifacts, 'private-employee.png') });
  await assignments.getByLabel('选择负责项目').selectOption({ index: 1 });
  await assignments.getByRole('button', { name: '分配项目' }).click();
  await expect(assignments).toContainText('已就绪');
  await page.reload();
  await expect(assignments).toContainText('已就绪');
  await page.screenshot({ path: join(artifacts, 'assigned-employee.png') });
  await assignments.getByRole('button', { name: '移出' }).click();
  await assignments.getByRole('button', { name: '确认移出' }).click();
  await expect(assignments).toContainText('未分配项目');
  await expect(dm).toBeEnabled();
  await expect(page.getByRole('region', { name: '私聊记录' })).toContainText('聊聊如何整理需求');
  expect(responses.filter(item => item.path.startsWith('/api/employees/' + employeeId + '/projects/')).map(item => item.method))
    .toEqual(['PUT', 'DELETE']);
  await page.goto(frontend + '/#/v3?shell=3');
  await message.fill('帮我分析这个项目的登录逻辑，只给修复建议，不要修改代码');
  await expect(page.getByRole('button',{name:'分析代码库'})).toHaveAttribute('aria-pressed','true');
  await message.press('Enter');
  const startReport = page.getByRole('button',{name:'开始只读分析'});
  await expect(startReport).toBeEnabled();
  await message.fill('补充一下，只查 iOS 端，安卓端先不要看。');
  await message.press('Enter');
  await expect(page.getByRole('button',{name:'更新这张卡'})).toBeEnabled();
  await expect(startReport).toBeDisabled();
  await page.reload();
  await expect(startReport).toBeDisabled();
  await page.getByRole('button',{name:'更新这张卡'}).click();
  await expect(startReport).toBeEnabled();
  await startReport.click();
  await expect(page.getByRole('heading',{name:'分析报告 · v1'})).toBeVisible({timeout:30000});
  expect(opened.cp.store.database.all("SELECT goal FROM tasks WHERE work_kind='analysis' AND goal LIKE '%只查 iOS%'")).toHaveLength(1);
  await page.screenshot({path:join(artifacts,'analysis-confirmed-scope.png')});
  expect(scriptErrors).toEqual([]);
  expect(responses.filter((item) => item.status >= 500)).toEqual([]);
  writeFileSync(join(artifacts, 'result.json'), `${JSON.stringify({ passed: true, runtime: 'FakeRuntime', realHttp: true, routeMocks: false, publicNumber, responses: responses.length }, null, 2)}\n`);
  process.stdout.write(`rd v3 bff browser ok work=${publicNumber} api=real runtime=fake mocks=none\n`);
} catch (error) {
  await page?.screenshot({ path: join(artifacts, 'failure.png'), fullPage: true }).catch(() => undefined);
  writeFileSync(join(artifacts, 'result.json'), `${JSON.stringify({ passed: false, message: error instanceof Error ? error.message : 'Unknown integration failure', scriptErrors }, null, 2)}\n`);
  throw error;
} finally {
  await browser?.close();
  await web?.close();
  await opened.release();
  removeTestDir(dir);
}
