import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { installRoutes } from './fixtures/v3';

const ezoneOrigin = 'https://code.example.test';
const github = 'https://github.com/Octo/Orders';
const api = '/rd-api/api/me/repositories';
const id = '5c7ca218-76cd-41d3-9573-cdea80947ad6';
async function arrange(page: Page, options: { admin?: boolean; failed?: boolean; secure?: boolean; legacy?: boolean } = {}) {
  const pending: { id: string; provider: string; url: string; createdAt: string; authorization: string }[] = [];
  const writes: { method: string; path: string; body: unknown; csrf?: string | undefined; key?: string | undefined }[] = [];
  const privileged: string[] = [];
  await installRoutes(page, { projects: false, projectRegistration: { allowed: !!options.admin, issuer: 'https://id.example.test',
    selfService: { secureOrigin: !!options.secure, ezoneOrigin } }, manageableProjectIds: [] });
  await page.route('**/rd-api/api/chats', route => route.fulfill({ json: { chats: [] } }));
  await page.route('**/rd-api/api/collaboration', route => route.fulfill({ json: { groups: true, meetings: true } }));
  await page.route('**/rd-api/api/groups', route => route.fulfill({ json: { groups: [] } }));
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: {
    userId: 'u1', displayName: '用户', csrfToken: 'synthetic-csrf', platformAdmin: !!options.admin, features: {},
  } }));
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.includes('repository-connections') || path === '/rd-api/api/users' || path.includes('owner-directory')) privileged.push(path);
    if (req.method() !== 'GET') writes.push({ path, method: req.method(), body: req.postData() ? req.postDataJSON() : undefined,
      csrf: req.headers()['x-csrf-token'], key: req.headers()['idempotency-key'] });
  });
  let fail = options.failed;
  await page.route('**' + api + '**', route => {
    const req = route.request();
    if (req.method() === 'DELETE') { pending.splice(0); return route.fulfill({ status: 204 }); }
    if (req.method() === 'POST') {
      if (fail) { fail = false; return route.fulfill({ status: 503, json: { error: { message: '保存失败' } } }); }
      const url = req.postDataJSON().url;
      const draft = { id, url, provider: url.startsWith(ezoneOrigin) ? 'ezone' : 'github', createdAt: new Date().toISOString(),
        authorization: options.secure ? 'github' : 'https_required' };
      pending.splice(0, pending.length, draft);
      return route.fulfill({ status: 201, json: { draft } });
    }
    return route.fulfill({ json: { pending } });
  });
  await page.goto('/#/v3' + (options.legacy ? '?shell=0' : '?shell=3'));
  const open = async () => {
    if ((page.viewportSize()?.width ?? 1440) < 901) await page.getByRole('button', { name: '打开导航' }).click();
    if (options.legacy) await page.getByTestId('nav-new-project').click();
    else await page.getByRole('button', { name: '接入项目', exact: true }).click();
  };
  await open();
  const dialog = page.getByRole('dialog', { name: '接入项目', exact: true });
  const input = dialog.getByRole('textbox', { name: '仓库地址' }), save = dialog.getByRole('button', { name: '保存地址' });
  await expect(input).toBeVisible();
  return { dialog, input, save, open, writes, privileged };
}

test('OIDC 无项目成员可以自己保存，仅发送一个地址，重载保留且能撤销', async ({ page }) => {
  const { dialog, input, save, writes, privileged, open } = await arrange(page);
  await expect(dialog).toContainText('默认仅我可见');
  await expect(dialog.locator('input, textarea, select')).toHaveCount(1);
  await expect(input).toBeFocused();
  for (const bad of ['https://u:key@github.com/a/b', github + '?token=x', 'https://other.test/repo/1', '/tmp/a', 'ghp_private']) {
    await input.fill(bad);
    await expect(save).toBeDisabled();
  }
  await expect(input).toHaveValue('');
  expect(writes).toHaveLength(0);
  await input.fill(github + '.git');
  await input.press('Enter');
  await expect(dialog).toContainText('核验前不会检出代码或派活');
  expect(writes).toMatchObject([{ method: 'POST', body: { url: github }, csrf: 'synthetic-csrf', path: api }]);
  expect(Object.keys(writes[0]!.body as object)).toEqual(['url']);
  expect(writes[0]?.key).toMatch(/^[a-f0-9-]{36}$/);
  await page.reload();
  await open();
  await expect(dialog.getByRole('region', { name: '我的待授权仓库' })).toContainText(github);
  await expect(dialog.getByRole('button', { name: '使用 GitHub 授权' })).toHaveCount(0);
  await dialog.getByRole('button', { name: /移除/ }).click();
  await dialog.getByRole('button', { name: '取消' }).click();
  expect(writes).toHaveLength(1);
  await dialog.getByRole('button', { name: /移除/ }).click();
  await dialog.getByRole('button', { name: '确认移除' }).click();
  await expect(dialog).toContainText('已移除待授权地址');
  expect(writes[1]).toMatchObject({ method: 'DELETE', path: api + '/' + id, csrf: 'synthetic-csrf' });
  expect(privileged).toEqual([]);
});

test('窄屏长 Ezone 地址和深色模式可读，失败保留输入和幂等键', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 660 });
  const { dialog, input, save, writes, privileged } = await arrange(page, { failed: true });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  const url = ezoneOrigin + '/team/modules/' + 'reporting-'.repeat(12) + 'orders';
  await input.fill(url);
  await save.click();
  await expect(dialog.getByRole('alert')).toContainText('保存失败');
  await expect(input).toHaveValue(url);
  await save.click();
  await expect(dialog).toContainText('待授权');
  expect(writes).toHaveLength(2);
  expect(writes[0]!.key).toBe(writes[1]!.key);
  expect(await dialog.evaluate(n => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1);
  const report = await new AxeBuilder({ page }).include('[data-testid=personal-repository-dialog]').analyze();
  expect(report.violations.map(v => [v.id, v.nodes[0]?.failureSummary])).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  expect(privileged).toEqual([]);
});

test('HTTP 页面不会因为服务端标记 HTTPS 就跳向 GitHub，旧工作台也走个人入口', async ({ page }) => {
  const { input, save, dialog, privileged } = await arrange(page, { legacy: true, secure: true });
  await input.fill(github);
  await save.click();
  await expect(dialog).toContainText('需要 HTTPS');
  await expect(dialog.getByRole('button', { name: '使用 GitHub 授权' })).toHaveCount(0);
  expect(privileged).toEqual([]);
});

test('平台管理员也默认使用个人入口，只有显式切换才挂载管理表单', async ({ page }) => {
  const { dialog, privileged } = await arrange(page, { admin: true });
  expect(privileged).toEqual([]);
  await page.route('**/rd-api/api/repository-connections/options', route => route.fulfill({ json: {
    secureOrigin: false, githubApp: null, githubToken: false, ezoneOrigin: null,
  } }));
  await dialog.getByRole('button', { name: '平台管理员登记' }).click();
  await expect(page.getByRole('dialog', { name: '接入项目仓库' })).toBeVisible();
  await expect.poll(() => privileged.includes('/rd-api/api/repository-connections/options')).toBe(true);
});

test('个人项目只提交名称或公开地址，不能改负责人和凭证', async ({ page }) => {
  const { dialog, writes, privileged } = await arrange(page);
  await page.route('**/rd-api/api/me/projects', route => route.fulfill({
    status: 201, json: { project: { id: 'prj_personal', name: '订单列表' } },
  }));
  await dialog.getByRole('button', { name: '新建项目' }).click();
  const field = dialog.getByLabel('项目名称');
  await field.fill('https://user@github.com/o/r');
  const create = dialog.getByRole('button', { name: '创建项目' });
  await expect(create).toBeDisabled();
  await field.fill('订单列表');
  await create.click();
  await expect(dialog).toBeHidden();
  expect(writes).toMatchObject([{ method: 'POST', path: '/rd-api/api/me/projects',
    body: { source: 'new', name: '订单列表' }, csrf: 'synthetic-csrf' }]);
  expect(Object.keys(writes[0]!.body as object).sort()).toEqual(['name', 'source']);
  expect(privileged).toEqual([]);
});

test('接入公开仓库需要明确选择，拒绝时保留原地址', async ({ page }) => {
  const { dialog, input, writes, privileged } = await arrange(page);
  await page.route('**/rd-api/api/me/projects', route => route.fulfill({
    status: 403, json: { error: { message: '没有公开读取权限' } },
  }));
  await input.fill(github + '.git');
  await dialog.getByRole('button', { name: '接入公开仓库' }).click();
  await expect(dialog.getByRole('alert')).toContainText('没有公开读取权限');
  await expect(input).toHaveValue(github + '.git');
  expect(writes).toMatchObject([{ method: 'POST', path: '/rd-api/api/me/projects',
    body: { source: 'public-github', url: github }, csrf: 'synthetic-csrf' }]);
  expect(Object.keys(writes[0]!.body as object).sort()).toEqual(['source', 'url']);
  expect(privileged).toEqual([]);
});

test('我的连接器直接打开 GitHub 授权页，返回后读取本人连接，拒绝外部跳转地址', async ({page, baseURL}) => {
  const secureOrigin = 'https://rd.example.test';
  await page.route(secureOrigin + '/**', async route => {
    const {pathname, search} = new URL(route.request().url());
    const response = await route.fetch({url: new URL(pathname + search, baseURL).href});
    return route.fulfill({response});
  });
  await installRoutes(page, {projects:false, projectRegistration:{
    issuer:'https://id.example.test', allowed:false, selfService:{secureOrigin:true, ezoneOrigin, connectors:true},
  }});
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({json:{
    userId:'u1',displayName:'用户',csrfToken:'synthetic-csrf',features:{},platformAdmin:false,
  }}));
  await page.route('**/rd-api/api/chats', route => route.fulfill({json:{chats:[]}}));
  await page.route('**/rd-api/api/collaboration', route => route.fulfill({json:{groups:true,meetings:true}}));
  await page.route('**/rd-api/api/groups', route => route.fulfill({json:{groups:[]}}));
  let url = 'https://other.example.test/login/oauth/authorize';
  let authorized = false;
  await page.route('**/rd-api/api/me/connectors', route => {
    if (route.request().method() === 'GET') return route.fulfill({json:{
      secure:true, connectors:[{provider:'github',origin:'https://api.github.com',githubLogin:'web',importReady:false,
        bound:authorized?{account:'example-user',version:id,oauth:true,verifiedAt:new Date().toISOString(),projects:[]}:null}],
    }});
    expect(route.request().postDataJSON()).toEqual({action:'github-login',version:null});
    return route.fulfill({json:{flow:'web',url}});
  });
  const settings = '/#/v3/admin/settings/connectors';
  await page.goto(secureOrigin + settings + '?shell=3');
  const connect = page.getByRole('button',{name:'连接 GitHub'});
  await connect.click();
  await expect(page.getByText('GitHub 授权地址无效')).toBeVisible();
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  url = 'https://github.com/login/oauth/authorize?client_id=example';
  await page.route('https://github.com/login/oauth/authorize**',route=>route.fulfill({contentType:'text/html',body:'Authorize'}));
  await connect.click();
  await expect(page).toHaveURL(url);
  authorized = true;
  await page.goto(secureOrigin + '/?github-connection=connected#/v3/admin/settings/connectors?shell=3');
  await expect(page.getByText('example-user')).toBeVisible();
  await expect(page.getByRole('region',{name:'GitHub',exact:true}).getByRole('button',{name:'接入项目',exact:true})).toBeVisible();
  await expect(page).toHaveURL(secureOrigin + settings);
});
