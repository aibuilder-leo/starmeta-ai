import { expect, test } from '@playwright/test';
import type { P1IntegrationBindingView } from '@starmeta-ai/contracts/rd';
import { installRoutes, sessionCard } from './fixtures/v3';

const connectionsTab = '/#/v3/p/prj_demo/integrations';
const integrations = '/rd-api/api/projects/prj_demo/integrations';
const ownerCookie = 'rd_test_session=project-owner';
const csrfToken = 'synthetic-project-csrf';
const userId = 'user-project-member';
const tenantId = 'wps-tenant';
const bodyError = (code: string) => ({ error: { code, message: 'Synthetic server details should stay private https://private.example.invalid' } });
const codeHostBinding = (version: number): P1IntegrationBindingView => ({
  state: 'ready', version, provider: 'gitlab', connectionRef: 'code-gitlab-catalog', externalRepositoryId: 'repo-id-123',
});

test('A2 platform administrator assigns the first owner and safely retries project registration', async ({ page }) => {
  const issuer = 'https://identity.example.test';
  await installRoutes(page, { projectRegistration: { allowed: true, issuer } });
  await page.route('**/rd-api/api/sessions/stream', route => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: { userId: 'platform-admin', displayName: '管理员', csrfToken } }));
  const requests: string[] = [];
  await page.route('**/rd-api/api/projects', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON();
    const headers = await route.request().allHeaders();
    expect(body.firstOwner).toEqual({ issuer, sub: 'project-owner' });
    expect(body.requestId).toBe(headers['idempotency-key']);
    expect(headers['x-csrf-token']).toBe(csrfToken);
    requests.push(body.requestId);
    return requests.length === 1
      ? route.fulfill({ status: 503, json: bodyError('temporarily_unavailable') })
      : route.fulfill({ status: 201, json: { project: { id: 'created', name: body.name }, ownerUserId: 'other-user', membershipVersion: 1 } });
  });
  await page.goto('/#/v3');
  await page.getByTestId('nav-new-project').click();
  const dialog = page.getByTestId('new-project-dialog');
  await dialog.getByLabel('项目名称').fill('团队工作台');
  await dialog.getByLabel('本地 Git 仓库路径').fill('/fixture/repo');
  const submit = dialog.getByTestId('new-project-submit');
  await expect(submit).toBeEnabled();
  await dialog.getByText('高级选项（手填 OIDC sub）').click();
  await expect(submit).toBeDisabled();
  await dialog.getByLabel('首任负责人', { exact: false }).fill('project-owner');
  await submit.click();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(dialog).toHaveCount(0);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toBe(requests[1]);
  await expect(page).toHaveURL(/\/p\/created\/run$/);
  await expect(page.getByText('项目不存在或当前账号不可见。')).toBeVisible();
});

test('新建项目默认本人，管理员可按前缀选择已登录账号，普通成员没有入口', async ({ page }) => {
  const issuer = 'https://identity.example.test';
  await installRoutes(page, { projectRegistration: { allowed: true, issuer } });
  await page.route('**/rd-api/api/sessions/stream', route => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: { userId: 'admin', displayName: '项目管理员', csrfToken } }));
  const queries: string[] = [];
  await page.route('**/rd-api/api/users?*', route => {
    const query = new URL(route.request().url()).searchParams.get('query')!;
    queries.push(query);
    return route.fulfill({ json: { users: [{ userId: 'colleague-id', displayName: '王工', issuer }] } });
  });
  const submitted: unknown[] = [];
  await page.route('**/rd-api/api/projects', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    submitted.push(route.request().postDataJSON().firstOwner);
    return route.fulfill({ status: 201, json: { project: { id: 'prj_demo', name: '演示项目' } } });
  });
  await page.goto('/#/v3');
  for (const chooseOther of [false, true]) {
    await page.getByTestId('nav-new-project').click();
    const dialog = page.getByTestId('new-project-dialog');
    await expect(dialog.getByText('已选负责人 项目管理员')).toBeVisible();
    await dialog.getByLabel('项目名称').fill('目录测试');
    await dialog.getByLabel('本地 Git 仓库路径').fill('/fixture/repo');
    if (chooseOther) {
      await dialog.getByRole('searchbox', { name: '搜索负责人' }).fill('王');
      const option = dialog.getByRole('button', { name: /王工/ });
      await option.focus();
      await option.press('Enter');
      await expect(dialog.getByText('已选负责人 王工')).toBeVisible();
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        for (const colorScheme of ['dark', 'light'] as const) {
          await page.emulateMedia({ colorScheme });
          await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        }
      }
    }
    await dialog.getByTestId('new-project-submit').press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/p\/prj_demo\/run$/);
    await expect(page.getByRole('tab', { name: '运行' })).toHaveAttribute('aria-selected', 'true');
  }
  expect(queries).toEqual(['王']);
  expect(submitted).toEqual([{ userId: 'admin' }, { userId: 'colleague-id' }]);
  await installRoutes(page, { projectRegistration: { allowed: false, issuer } });
  await page.reload();
  await expect(page.getByRole('tab', { name: '运行' })).toBeVisible();
  await expect(page.getByTestId('nav-new-project')).toHaveCount(0);
  await expect(page.getByRole('searchbox', { name: '搜索负责人' })).toHaveCount(0);
});

test('A5 owner binds project-scoped connections and retries the same confirmed operation', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('OIDC browser test baseURL is missing');
  await context.addCookies([{ name: 'rd_test_session', value: 'project-owner', url: baseURL, httpOnly: true }]);
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', (route) => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: {
    userId: 'project-owner', displayName: '合成负责人', csrfToken, features: { projectIntegrations: true },
  } }));
  await page.route('**/rd-api/api/projects/prj_demo/members', (route) => route.fulfill({ json: {
    version: 1, members: [{ userId, displayName: '合成项目成员', role: 'member', version: 1 }],
  } }));
  await page.route(`**${integrations}/catalog`, (route) => route.fulfill({ json: { connections: [
    { connectionRef: 'code-gitlab-catalog', label: '项目限定 GitLab', type: 'gitlab' },
    { connectionRef: 'code-gitlab-second', label: '项目限定 GitLab', type: 'gitlab' },
    { connectionRef: 'wps-catalog', label: '项目限定 WPS', type: 'wps' },
  ] } }));

  const changes: Array<{ resource: string; method: string; body: unknown; key: string }> = [];
  const records: Record<string, P1IntegrationBindingView> = {
    'code-host': { state: 'unconfigured', version: 0 },
    wps: { state: 'unconfigured', version: 0 },
    [`wps/members/${userId}`]: { state: 'unconfigured', version: 0 },
  };
  let firstCodePut = true;
  let firstCodeDelete = true;
  await page.route(new RegExp(`${integrations}/(?:code-host|wps(?:/members/${userId})?)$`), async (route) => {
    const request = route.request();
    const resource = new URL(request.url()).pathname.slice(integrations.length + 1);
    const current = records[resource];
    const method = request.method();
    const headers = await request.allHeaders();
    expect(headers.cookie).toContain(ownerCookie);
    expect(headers.authorization).toBeUndefined();
    if (method === 'GET') return route.fulfill({ json: current });
    expect(headers.origin).toBe(baseURL);
    expect(headers['x-csrf-token']).toBe(csrfToken);
    expect(headers['idempotency-key']).toEqual(expect.any(String));
    const body = request.postDataJSON() as { expectedVersion: number };
    changes.push({ resource, method, body, key: headers['idempotency-key']! });
    expect(body.expectedVersion).toBe(current?.version);
    if (resource === 'code-host' && method === 'PUT' && firstCodePut) {
      firstCodePut = false;
      return route.fulfill({ status: 503, json: bodyError('integration_unavailable') });
    }
    if (resource === 'code-host' && method === 'DELETE' && firstCodeDelete) {
      firstCodeDelete = false;
      records[resource] = codeHostBinding(body.expectedVersion + 1);
      return route.fulfill({ status: 409, json: bodyError('version_conflict') });
    }
    const version = body.expectedVersion + 1;
    const next: P1IntegrationBindingView = method === 'DELETE' ? { state: 'disabled', version }
      : resource === 'code-host' ? codeHostBinding(version)
      : resource === 'wps' ? { state: 'ready', version, connectionRef: 'wps-catalog', tenantId }
      : { state: 'verified', version, userId, tenantId, wpsUserId: 'wps-user-id' };
    records[resource] = next;
    return route.fulfill({ json: next });
  });

  await page.goto(connectionsTab);
  const panel = page.getByTestId('project-integrations');
  const code = panel.getByRole('region', { name: '代码仓库', exact: true });
  await code.getByRole('button', { name: '绑定', exact: true }).click();
  const bindCode = page.getByRole('dialog', { name: '绑定代码仓库' });
  await expect(bindCode.getByRole('button', { name: '确认绑定' })).toBeDisabled();
  await bindCode.getByLabel('平台连接').selectOption({ label: '项目限定 GitLab · code-gitlab-catalog' });
  await expect(bindCode.getByRole('option', { name: '项目限定 GitLab · code-gitlab-second' })).toHaveCount(1);
  await expect(bindCode.getByRole('option', { name: '项目限定 WPS' })).toHaveCount(0);
  await bindCode.getByLabel('仓库稳定 ID').fill('https://private.example.invalid/repo');
  await expect(bindCode.getByRole('button', { name: '确认绑定' })).toBeDisabled();
  await bindCode.getByLabel('仓库稳定 ID').fill('repo-id-123');
  expect(changes).toHaveLength(0);
  await bindCode.getByRole('button', { name: '确认绑定' }).click();
  await expect(bindCode.getByRole('alert')).toContainText('可以重试同一次请求');
  await expect(page.getByText('https://private.example.invalid', { exact: false })).toHaveCount(0);
  await bindCode.getByRole('button', { name: '确认绑定' }).click();
  await expect(code.getByText('可用', { exact: true })).toBeVisible();
  expect(changes[0]).toMatchObject({ resource: 'code-host', method: 'PUT', body: {
    provider: 'gitlab', connectionRef: 'code-gitlab-catalog', externalRepositoryId: 'repo-id-123', expectedVersion: 0,
  } });
  expect(changes[1]).toEqual(changes[0]);

  await code.getByRole('button', { name: '停用', exact: true }).click();
  const disableCode = page.getByRole('dialog', { name: '停用代码仓库绑定' });
  await disableCode.getByRole('button', { name: '确认停用' }).click();
  await expect(disableCode.getByRole('alert')).toContainText('请核对最新状态，再确认提交');
  await expect(disableCode.getByText('当前状态 可用 · v2')).toBeVisible();
  expect(changes).toHaveLength(3);
  await disableCode.getByRole('button', { name: '确认停用' }).click();
  await expect(code.getByText('已停用', { exact: true })).toBeVisible();
  expect(changes.slice(2)).toMatchObject([
    { resource: 'code-host', method: 'DELETE', body: { expectedVersion: 1 } },
    { resource: 'code-host', method: 'DELETE', body: { expectedVersion: 2 } },
  ]);
  expect(changes[3]?.key).not.toBe(changes[2]?.key);

  const wps = panel.getByRole('region', { name: 'WPS 卡片', exact: true });
  await expect(wps.getByLabel('WPS 卡片接收成员')).toHaveCount(0);
  await wps.getByRole('button', { name: '绑定', exact: true }).click();
  const bindWps = page.getByRole('dialog', { name: '绑定WPS 卡片' });
  await bindWps.getByLabel('平台连接').selectOption('wps-catalog');
  await bindWps.getByRole('button', { name: '确认绑定' }).click();
  await wps.getByLabel('WPS 卡片接收成员').selectOption(userId);
  const member = panel.getByRole('region', { name: '成员收件身份', exact: true });
  await member.getByRole('button', { name: '绑定', exact: true }).click();
  const bindMember = page.getByRole('dialog', { name: '绑定成员收件身份' });
  await bindMember.getByLabel('平台登记的 WPS 用户 ID').fill('wps-user-id');
  await bindMember.getByRole('button', { name: '确认绑定' }).click();
  await expect(member.getByText('可用', { exact: true })).toBeVisible();
  await member.getByRole('button', { name: '停用', exact: true }).click();
  await page.getByRole('dialog', { name: '停用成员收件身份绑定' }).getByRole('button', { name: '确认停用' }).click();
  await expect(member.getByText('已停用', { exact: true })).toBeVisible();
  await wps.getByRole('button', { name: '停用', exact: true }).click();
  await page.getByRole('dialog', { name: '停用WPS 卡片绑定' }).getByRole('button', { name: '确认停用' }).click();
  await expect(wps.getByText('已停用', { exact: true })).toBeVisible();
  await expect(wps.getByLabel('WPS 卡片接收成员')).toHaveCount(0);
  expect(changes.slice(4)).toMatchObject([
    { resource: 'wps', method: 'PUT', body: { connectionRef: 'wps-catalog', expectedVersion: 0 } },
    { resource: `wps/members/${userId}`, method: 'PUT', body: { wpsUserId: 'wps-user-id', expectedVersion: 0 } },
    { resource: `wps/members/${userId}`, method: 'DELETE', body: { expectedVersion: 1 } },
    { resource: 'wps', method: 'DELETE', body: { expectedVersion: 1 } },
  ]);
});

test('A5 denied catalog access does not request or display binding data', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/sessions/stream', (route) => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/auth/me', (route) => route.fulfill({ json: {
    userId: 'project-viewer', displayName: '合成只读成员', csrfToken, features: { projectIntegrations: true },
  } }));
  const requests: string[] = [];
  await page.route(`**${integrations}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    requests.push(path);
    return route.fulfill({ status: 403, json: bodyError('forbidden') });
  });
  await page.goto(connectionsTab);
  await expect(page.getByRole('status').filter({ hasText: '只有项目负责人可以查看和管理连接。' })).toBeVisible();
  await expect(page.getByTestId('project-integrations')).toHaveCount(0);
  expect(new Set(requests)).toEqual(new Set([integrations + '/catalog']));
});

test('三栏管理页按项目和平台权限呈现只读状态', async ({ page }) => {
  await installRoutes(page, { manageableProjectIds: [] });
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({json: {
    userId:'viewer', displayName:'只读成员', csrfToken, platformAdmin:false,
    features:{projectMembers:true,projectIntegrations:true,killSwitch:true},
  }}));
  const writes: string[] = [];
  page.on('request', request => { if (request.url().includes('/rd-api/api/') && ['PUT','PATCH','POST','DELETE'].includes(request.method())) writes.push(request.method()); });
  await page.goto('/#/v3/admin/project/prj_demo/overview?shell=3');
  await expect(page.getByRole('switch',{name:'允许检出到云端沙箱'})).toBeDisabled();
  await page.getByRole('tab',{name:'成员'}).click();
  await expect(page.getByText('只有项目负责人可以管理成员。')).toBeVisible();
  await expect(page.getByRole('button',{name:'邀请成员'})).toHaveCount(0);
  await page.goto('/#/v3/admin/settings/stop?shell=3');
  await expect(page.getByText('正常运行',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'紧急停用', exact:true})).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('项目负责人在成员页签管理成员，切换项目后按新项目重新授权', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/auth/me', route => route.fulfill({ json: {
    userId: 'owner', displayName: '负责人', csrfToken, features: { projectMembers: true, projectIntegrations: true },
  } }));
  await page.route('**/rd-api/api/overview', route => route.fulfill({ json: {
    projects: [{ id: 'one', name: '项目甲' }, { id: 'two', name: '项目乙' }], employees: [],
    sessions: { inbox: [], recent: [], active: [
      sessionCard('t1', 'W-101', '本项目的工作', 'running', null, { projectId: 'one' }),
      sessionCard('t2', 'W-201', '另一项目的工作', 'running', null, { projectId: 'two' }),
    ] },
  } }));
  const members = [{ userId: 'owner', displayName: '负责人', role: 'owner', version: 1 }];
  await page.route('**/rd-api/api/projects/one/members', route => route.fulfill({ json: { version: members.length, members } }));
  await page.route('**/rd-api/api/projects/one/members/new-member', route => {
    expect(route.request().method()).toBe('PUT');
    expect(route.request().postDataJSON()).toEqual({ role: 'approver', expectedVersion: 1 });
    members.push({ userId: 'new-member', displayName: '新增审批人', role: 'approver', version: 1 });
    return route.fulfill({ json: {} });
  });
  await page.route('**/rd-api/api/projects/two/members', route => route.fulfill({ status: 403, json: bodyError('forbidden') }));
  await page.goto('/#/v3/settings');
  await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: /项目成员|项目连接/ })).toHaveCount(0);
  await page.getByRole('link', { name: '项目甲', exact: true }).click();
  await expect(page.getByRole('link', { name: /本项目的工作/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /另一项目的工作/ })).toHaveCount(0);
  await page.getByRole('tab', { name: '成员', exact: true }).click();
  await page.getByRole('button', { name: '添加成员' }).click();
  const dialog = page.getByRole('dialog', { name: '添加项目成员' });
  await dialog.getByLabel('用户 ID').fill('new-member');
  await dialog.getByLabel('项目角色').selectOption('approver');
  await dialog.getByRole('button', { name: '确认添加' }).click();
  await expect(page.getByRole('list', { name: '项目成员列表' })).toContainText('新增审批人');
  await page.getByRole('link', { name: '项目乙', exact: true }).click();
  await expect(page).toHaveURL(/#\/v3\/p\/two\/members$/);
  await expect(page.getByRole('tab', { name: '成员', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('只有该项目的负责人可以查看和管理成员。')).toBeVisible();
  await expect(page.getByRole('button', { name: '添加成员' })).toHaveCount(0);
  await expect(page.getByText('新增审批人')).toHaveCount(0);
});
