import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { CreateTriggerBody } from '@starmeta-ai/contracts/rd';
import react from '@vitejs/plugin-react';
import { build } from 'vite';
import { createAuthService } from '../../rd-server/src/auth';
import { openServer, type OpenedServer } from '../../rd-server/src/boot';
import { createWritableP1 } from '../../rd-server/src/p1/writable';
import { removeTestDir } from '../../rd-server/test/helpers';

const hostname = 'rd.example.invalid';
const port = 5297;
const origin = `http://${hostname}:${port}`;
const issuer = 'https://identity.example.invalid';
const redirectUri = new URL('/rd-api/api/auth/callback', origin);
const dir = mkdtempSync(join(tmpdir(), 'starmate-p1-browser-'));
const staticDir = join(dir, 'dist');
const webRoot = fileURLToPath(new URL('..', import.meta.url));
const project = 'prj_demo';
const projectName = '合成体验项目';
const employee = 'emp_1';
const workGoal = '补充演示项目说明';
const dutyName = '合成项目值守草稿';
const failedRequests: string[] = [];
const pageErrors: string[] = [];
let browser: Browser | undefined;
let opened: OpenedServer | undefined;
let nextSubject = 'owner';
const pending = new Map<string, { state: string; nonce: string; codeChallenge: string; subject: string }>();

async function login(page: Page) {
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: '登录星伴', exact: true })).toBeVisible();
  await page.getByRole('link', { name: '使用公司账号登录' }).click();
  await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
  await expect(page.getByTestId('simulated-badge')).toHaveText('模拟运行');
  await expect(page.getByTestId('desk-metrics')).toBeVisible();
}

try {
  await build({
    root: webRoot, configFile: false, envDir: false, plugins: [react()], logLevel: 'error',
    define: { 'import.meta.env.VITE_RD_AUTH_MODE': JSON.stringify('oidc') },
    build: { outDir: staticDir },
  });
  const writable = createWritableP1(dir, {
    redirectUri,
    existingProjectOwners: [{ projectId: project, issuer, sub: 'owner' }],
    auth: (repository) => createAuthService({
      repository, publicOrigin: origin, allowHttpStaging: true,
      challengeKeys: { activeId: 'challenge', keys: { challenge: randomBytes(32) } },
      csrfKeys: { activeId: 'csrf', keys: { csrf: randomBytes(32) } },
      oidc: {
        // Only the identity provider is synthetic. The callback, session, CSRF and application routes are real.
        async authorize(request) {
          const code = randomBytes(16).toString('hex');
          pending.set(code, { ...request, subject: nextSubject });
          return `${redirectUri.href}?${new URLSearchParams({ code, state: request.state })}`;
        },
        async exchange({ url, state, nonce, codeVerifier }) {
          const code = url.searchParams.get('code') ?? '';
          const login = pending.get(code);
          pending.delete(code);
          expect(login).toMatchObject({ state, nonce, codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url') });
          if (!login) throw new Error('Missing OIDC test challenge');
          return { issuer, sub: login.subject, displayName: login.subject, expiresAt: Date.now() + 10 * 60_000 };
        },
      },
    }),
  });
  opened = openServer(dir, { staticDir, p1: writable, projectName, presetEmployee: true, backgroundTasks: true });
  await opened.ready;
  await opened.cp.createTrigger(CreateTriggerBody.parse({ requestId: 'project-duty', name: dutyName,
    spec: { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
    goalTemplate: '检查合成项目状态', employeeId: employee, projectId: project, taskKind: 'review', mode: 'propose', duty: true,
    budget: { maxWallMs: 60_000, maxModelCostMilli: 0, maxRetries: 1 },
  }), 'project-duty');
  await opened.app.listen({ host: '127.0.0.1', port });

  browser = await chromium.launch({ args: [`--host-resolver-rules=MAP ${hostname} 127.0.0.1`, '--no-proxy-server'] });
  const owner = await browser.newPage();
  owner.on('pageerror', (error) => pageErrors.push(error.message));
  await login(owner);
  expect(await owner.evaluate(() => ({ secure: isSecureContext, uuid: typeof crypto.randomUUID }))).toEqual({ secure: false, uuid: 'undefined' });
  expect((await owner.context().cookies(origin)).find((cookie) => cookie.name === 'rd-staging-session')).toMatchObject({ httpOnly: true, secure: false });
  owner.on('response', (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith('/rd-api/api/') && response.status() >= 400) {
      failedRequests.push(`${response.request().method()} ${pathname} ${response.status()}`);
    }
  });

  const nav = owner.getByRole('navigation', { name: '研发工作台' });
  await owner.getByTestId('nav-work').click();
  await expect(owner.getByRole('heading', { name: '工作项', exact: true })).toBeVisible();
  await expect(owner.getByTestId('work-list-empty')).toBeVisible();
  await owner.getByTestId('nav-duties').click();
  await expect(owner.getByText(dutyName, { exact: true })).toBeVisible();
  await nav.getByRole('link', { name: projectName }).click();
  await owner.getByRole('tab', { name: '成员', exact: true }).click();
  await expect(owner.getByRole('list', { name: '项目成员列表' })).toContainText('负责人');
  await owner.getByRole('tab', { name: '运行', exact: true }).click();
  await expect(owner.getByTestId('project-systems-empty')).toBeVisible();
  await expect(owner.getByTestId('project-deploy-targets-empty')).toBeVisible();
  await owner.getByRole('button', { name: '编辑验证配置' }).click();
  const commands = owner.getByRole('dialog', { name: '编辑验证配置' });
  await commands.getByRole('button', { name: '添加验证命令' }).click();
  await commands.getByRole('textbox', { name: '命令', exact: true }).last().fill('node --version');
  await commands.getByRole('button', { name: '保存验证配置' }).click();
  await expect(commands).toBeHidden();
  await owner.reload();
  await expect(owner.getByText(/node --version/)).toBeVisible();

  // Only the disposable built-in repository is authorized in this fixture.
  await owner.getByTestId('cloud-confirm-open').click();
  await owner.getByTestId('cloud-confirm-submit').click();
  await expect(owner.getByRole('button', { name: '撤销确认' })).toBeVisible();
  await owner.getByRole('tab', { name: '约定与知识' }).click();
  await expect(owner.getByRole('heading', { name: '项目约定' })).toBeVisible();

  await nav.getByRole('link', { name: /全栈研发/ }).click();
  await expect(owner.getByTestId('employee-metrics')).toBeVisible();
  await owner.getByRole('tab', { name: '工作', exact: true }).click();
  await expect(owner.getByText('还没有履历记录', { exact: true })).toBeVisible();
  await owner.getByRole('tab', { name: '成长', exact: true }).click();
  await expect(owner.getByText('当前环境尚未开通员工成长记录。')).toBeVisible();
  await owner.getByRole('tab', { name: '值守', exact: true }).click();
  await expect(owner.getByText(dutyName, { exact: true })).toBeVisible();
  await owner.getByRole('tab', { name: '连接与权限', exact: true }).click();
  await expect(owner.getByText('还没有登记任何系统。')).toBeVisible();
  await owner.getByTestId('nav-new-employee').click();
  await expect(owner.getByLabel('岗位').locator('option:checked')).toContainText('全栈');
  await owner.getByTestId('new-employee-dialog').getByRole('button', { name: '取消' }).click();

  await owner.getByTestId('nav-settings').click();
  await owner.getByRole('tab', { name: '运行', exact: true }).click();
  await expect(owner.getByText('模拟发布器', { exact: true })).toBeVisible();
  await owner.getByRole('tab', { name: '审计', exact: true }).click();
  await expect(owner.getByText('更新项目配置', { exact: true })).toBeVisible();
  await owner.getByRole('tab', { name: '紧急停用', exact: true }).click();
  await expect(owner.getByRole('switch', { name: '紧急停用' })).toHaveCount(0);
  await owner.getByTestId('nav-desk').click();
  const ask = owner.getByTestId('ask-box');
  await ask.getByRole('textbox').fill(workGoal);
  await ask.getByRole('button', { name: '发送' }).click();
  await expect(owner.getByRole('heading', { name: workGoal })).toBeVisible();
  await expect(owner.getByText('成果 v1 待审')).toBeVisible({ timeout: 35_000 });
  await expect(owner.getByRole('tab', { name: '成果', exact: true })).toBeVisible();
  expect(failedRequests).toEqual([]);
  expect(pageErrors).toEqual([]);

  nextSubject = 'unassigned';
  const visitor = await browser.newPage();
  await login(visitor);
  await expect(visitor.getByRole('link', { name: projectName })).toHaveCount(0);
  await expect(visitor.getByTestId('ask-box').getByRole('textbox')).toBeDisabled();
  const foreign = await visitor.evaluate(async ({ project, employee }) => {
    const paths = [`/projects/${project}/systems`, `/projects/${project}/deploy-targets`, `/employees/${employee}/connections`];
    return Promise.all(paths.map(async (path) => (await fetch('/rd-api/api' + path)).status));
  }, { project, employee });
  expect(foreign).toEqual([404, 404, 404]);
  await visitor.getByTestId('nav-duties').click();
  await expect(visitor.getByTestId('duties-empty')).toBeVisible();
  await expect(visitor.getByText(dutyName, { exact: true })).toHaveCount(0);
  process.stdout.write('Writable HTTP OIDC: six navigation sections, verification settings, fake dispatch and foreign project access passed.\n');
} finally {
  await browser?.close();
  await opened?.release();
  removeTestDir(dir);
}
