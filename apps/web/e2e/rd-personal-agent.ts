import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { dshClientBundle } from '../dsh-client-bundle';
import { openServer } from '../../rd-server/src/boot';
import { FakePublisher } from '../../rd-server/src/publisher';
import { FakeRuntime } from '../../rd-server/src/runtime';
import { removeTestDir } from '../../rd-server/test/helpers';

// 私人跟进贯通真实浏览器、HTTP、双库和后台时钟。仅植入一份测试交付，未模拟任何请求。
const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = join(webRoot, 'playwright-report', 'personal-agent');
mkdirSync(artifacts, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), 'starmate-rd-browser-'));
const opened = openServer(dir, { runtime: new FakeRuntime(), publisher: new FakePublisher(), backgroundTasks: true, presetEmployee: true, authToken: 'dev-session' });
let web: ViteDevServer | undefined;
let browser: Browser | undefined;
let page: Page | undefined;
const scriptErrors: string[] = [];

try {
  await opened.ready;
  const store = opened.cp.store;
  const time = new Date().toISOString();
  store.database.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
    created_at,updated_at,delivery_version) VALUES ('work-pa-1','W-317','批量导入','复测重复行',?,'prj_demo','review','pa','pa-trace','{}',?,?,1)`,
    store.listEmployees()[0]!.id, time, time);
  await opened.cp.overview();
  const sha = 'b'.repeat(40), base = 'a'.repeat(40);
  const evidence = store.insertEvidence({ taskId: 'work-pa-1', deliveryVersion: 1, planVersionId: 'p1', commitSha: sha, baseSha: base,
    tests: [], rangeCheck: 'pass', checks: [{ text: '同一文件重复导入', result: 'unverified', basis: '需人工复测' }], replayCmd: 'test', passed: true });
  store.putArtifact({ taskId: 'work-pa-1', deliveryVersion: 1, evidenceId: evidence.id, kind: 'coding_delivery', path: 'patch', sha256: sha, baseSha: base, data: {} });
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
  const button = (name: string) => page!.getByRole('button', { name, exact: true });
  const click = (name: string) => button(name).click({ timeout: 8000 });
  page.setDefaultTimeout(12000);
  await page.goto(frontend + '/#/v3?shell=3');
  await expect(page.getByRole('button', { name: '工作回放', exact: true })).toBeVisible({ timeout: 15000 });
  await page.getByTestId('nav-assistant').click();
  const hub = page.getByRole('navigation', { name: '我的助理' });
  const followups = hub.getByRole('link', { name: /个人跟进/ });
  const chat = hub.getByRole('link', { name: 'SkyCoder 对话' });
  await expect(chat).toHaveAttribute('aria-current', 'page');
  await page.screenshot({ path: join(artifacts, 'assistant.png') });
  await followups.click();
  await click('填入示例');
  await page.getByText('关联工作项（选填）').click();
  await page.getByRole('combobox', { name: '项目', exact: true }).selectOption('prj_demo');
  await page.getByRole('combobox', { name: '工作项', exact: true }).selectOption('work-pa-1');
  await chat.click();
  await expect(page.getByRole('textbox', { name: '输入消息' })).toHaveValue('');
  await followups.click();
  await expect(page.getByRole('combobox', { name: '工作项', exact: true })).toHaveValue('work-pa-1');
  await expect(page.getByLabel('会议摘录')).toHaveValue(/自动检查都通过了/);
  await page.screenshot({ path: join(artifacts, 'intake.png') });
  await click('核对一次');
  await expect(button('复制复测建议')).toBeVisible();
  await followups.click();
  await page.getByRole('link', { name: '新建跟进' }).click();
  await expect(page.getByLabel('会议摘录')).toHaveValue('');
  await page.getByRole('link', { name: '返回全部事项' }).click();
  await page.getByRole('link', { name: /周五能演示批量导入吗/ }).click();
  await expect(button('复制工作项答复草稿')).toBeVisible();
  await expect(page.getByText('交付 v1', { exact: true })).toBeVisible();
  await page.screenshot({ path: join(artifacts, 'meeting.png') });
  await click('帮我盯住');
  await click('确认跟进');
  await expect(button('暂停跟进')).toBeVisible();
  await click('暂停跟进');
  await click('恢复跟进');
  await click('确认跟进');
  await expect(button('暂停跟进')).toBeVisible();

  // 模拟用户离开后同一个工作项换版，定时器仍能独立检查。
  await page.goto('about:blank');
  store.systemPatch('work-pa-1', { delivery_version: 2 });
  await opened.scheduler.tick(new Date(Date.now() + 15_000));
  await page.goto(frontend + '/#/v3');
  await expect(page.getByRole('button', { name: '工作回放', exact: true })).toBeVisible({ timeout: 12000 });
  await expect(page.getByTestId('nav-assistant')).toContainText('1');
  await page.getByTestId('nav-assistant').click();
  await expect(followups).toContainText('1');
  await followups.click();
  await page.getByRole('link', { name: /周五能演示批量导入吗.*新提醒/ }).click();
  await expect(button('知道了')).toBeVisible({ timeout: 12000 });
  await expect(page.getByText('交付 v2', { exact: true })).toBeVisible();
  await expect(page.getByText('交付 v1', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: join(artifacts, 'followup.png') });
  await click('知道了');
  await expect(button('知道了')).toHaveCount(0);
  await expect(followups).not.toContainText('1');
  await expect(page.getByTestId('nav-assistant')).not.toContainText('1');
  await page.getByText('会前回顾', { exact: true }).click();
  await expect(button('复制会前简报')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(artifacts, 'mobile.png') });
  await click('补充材料');
  await page.getByLabel('补充会议材料').fill('小陈：明早安排复测。');
  await click('保存并核对');
  await click('记录结果');
  await page.getByLabel('最终结果').fill('决定延后演示。');
  await click('确认解决');
  await expect(button('删除记录')).toBeVisible();
  await page.reload();
  await expect(page.getByText('决定延后演示。', { exact: true })).toBeVisible();
  await click('删除记录');
  await click('确认删除');
  await expect(button('填入示例')).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('about:blank');
  await page.goto(frontend + '/#/v3/desk?shell=0');
  await page.getByTestId('nav-assistant').click();
  await expect(button('填入示例')).toBeVisible();

  // From the task, a single confirmation schedules real background checks. No extra one-off item.
  const group=frontend+'/#/v3/g/work-pa-1?shell=3';
  await page.goto(group);
  await page.getByTestId('watch-task').click();
  await expect(page.getByRole('combobox',{name:'工作项',exact:true})).toHaveValue('work-pa-1');
  await expect(button('核对一次')).toBeEnabled();
  await expect(button('确认持续跟进')).toBeEnabled();
  await page.screenshot({path:join(artifacts,'direct-watch.png')});
  await click('确认持续跟进');
  await expect(button('暂停跟进')).toBeVisible();
  await expect(button('复制工作项答复草稿')).toBeVisible();
  await expect(page.getByRole('heading',{name:'材料核对'})).toHaveCount(0);
  await expect(page.getByText('请核对所选工作项的交付、验收情况和仍需确认的内容。')).toHaveCount(0);
  const list=()=>page!.evaluate(async()=> (await (await fetch('/rd-api/api/personal-agent',
    {headers:{authorization:'Bearer dev-session'}})).json()).items);
  expect(await list()).toMatchObject([{state:'watching',task:{id:'work-pa-1'},version:1}]);
  await page.goto(group);
  await expect(page.getByTestId('watch-task')).toContainText('跟进至');
  await page.screenshot({path:join(artifacts,'watch-status.png')});
  await click('停止跟进');
  await click('确认停止');
  await expect(page.getByTestId('watch-task')).toContainText('帮我盯住');
  store.systemPatch('work-pa-1',{delivery_version:3});
  await opened.scheduler.tick(new Date(Date.now()+60*60_000));
  expect(await list()).toMatchObject([{state:'stopped',nextCheckAt:null,notice:null}]);
  await page.getByTestId('watch-task').click();
  await expect(button('确认持续跟进')).toBeEnabled();
  await click('核对一次');
  await expect(button('帮我盯住')).toBeVisible();
  expect(await list()).toMatchObject([{state:'once',nextCheckAt:null},{state:'stopped'}]);
  expect(scriptErrors).toEqual([]);
  expect(store.database.all('SELECT id FROM meeting_notes')).toHaveLength(0);
  expect(store.database.all('SELECT id FROM tasks')).toHaveLength(1);
  process.stdout.write('personal agent browser ok api=real runtime=fake mocks=none\n');
} catch (error) {
  await page?.screenshot({ path: join(artifacts, 'failure.png'), fullPage: true }).catch(() => undefined);
  throw error;
} finally {
  await browser?.close();
  await web?.close();
  await opened.release();
  removeTestDir(dir);
}
