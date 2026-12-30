import { expect, test, type Page, type Request } from '@playwright/test';

const portal = 'https://starmate.test';
const entry = portal + '/?wps=1#/v3';
const sdk = 'https://qn.cache.wpscdn.cn/koa/sdk-demo/static/sdk/xz-sdk-v0.35.0.js';
const challenge = 'a'.repeat(43);
const retryChallenge = 'b'.repeat(43);

interface Access {
  params: unknown;
  onSuccess(value: { code: string }): void;
  onError(reason: unknown): void;
}

declare global {
  interface Window { testWpsAccess: Access[] }
}

// Present the local Vite build over a synthetic HTTPS origin. No WPS requests leave the browser.
async function fixture(page: Page, baseURL: string) {
  const requests: Request[] = [];
  const scripts: unknown[] = [];
  await page.routeWebSocket('**/*', () => {});
  await page.route('https://**/*', route => route.abort());
  await page.route(portal + '/**', async route => {
    const url = new URL(route.request().url());
    const response = await route.fetch({ url: baseURL + url.pathname + url.search });
    await route.fulfill({ response });
  });
  await page.route('**/rd-api/**', async route => {
    const request = route.request();
    requests.push(request);
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/wps/start')) {
      const nonce = requests.length === 1 ? challenge : retryChallenge;
      await route.fulfill({ json: { appId: 'app-1', challenge: nonce } });
    } else if (path.endsWith('/wps/login')) await route.fulfill({ json: { ok: true } });
    else await route.fulfill({ status: 401 });
  });
  await page.route(sdk, async route => {
    scripts.push(await page.evaluate(url => {
      const tag = document.querySelector<HTMLScriptElement>(`script[src="${url}"]`)!;
      window.testWpsAccess = [];
      Object.assign(window, { ksoxz_sdk: {
        ready: (callback: () => void) => callback(),
        requestAccess: (options: Access) => window.testWpsAccess.push(options),
      } });
      tag.dispatchEvent(new Event('load'));
      return { integrity: tag.integrity, crossOrigin: tag.crossOrigin, referrerPolicy: tag.referrerPolicy };
    }, sdk));
    await route.abort();
  });
  return { requests, scripts, paths: () => requests.map(request => new URL(request.url()).pathname) };
}

test('WPS establishes the enterprise session once before any identity read and unloads the SDK', async ({ page, baseURL }) => {
  const { requests, paths, scripts } = await fixture(page, baseURL!);
  await page.context().addCookies([{ name: 'rd_test_session', value: 'previous', url: portal, httpOnly: true }]);
  await page.goto(entry);
  await page.waitForFunction(() => window.testWpsAccess?.length === 1);
  expect(paths()).toEqual(['/rd-api/api/auth/wps/start']);
  expect(scripts).toEqual([{
    integrity: 'sha384-VQ6sf4tYvnz3NlQUJpgnCn6H8iLTxQggXH/yUf9xxt5TZgyamjhxpG+KkHmopk45',
    crossOrigin: 'anonymous', referrerPolicy: 'no-referrer',
  }]);
  expect(await page.evaluate(() => window.testWpsAccess[0]!.params)).toEqual({
    app_id: 'app-1', scope_list: ['kso.user_base.read'],
  });
  await page.evaluate(() => window.testWpsAccess[0]!.onSuccess({ code: 'synthetic-code' }));
  await expect(page).toHaveURL(portal + '/#/v3');
  await expect(page.getByRole('link', { name: '使用公司账号登录' })).toBeVisible();
  expect(paths()).toEqual(['/rd-api/api/auth/wps/start', '/rd-api/api/auth/wps/login', '/rd-api/api/auth/me']);
  expect(requests[0]!.postDataJSON()).toEqual({});
  expect(requests[1]!.postDataJSON()).toEqual({ challenge, code: 'synthetic-code' });
  for (const request of requests.slice(0, 2)) {
    expect(request.method()).toBe('POST');
    expect(await request.allHeaders()).toMatchObject({
      'content-type': 'application/json', 'x-starmate-wps': '1',
      origin: portal, referer: portal + '/', cookie: 'rd_test_session=previous',
    });
    expect(request.headers().authorization).toBeUndefined();
  }
  expect(await page.evaluate(() => 'ksoxz_sdk' in window)).toBe(false);
});

test('a timed out WPS request cannot sign in the last user or complete the next attempt', async ({ page, baseURL }) => {
  await page.clock.install();
  const { requests, scripts } = await fixture(page, baseURL!);
  await page.goto(entry);
  await page.waitForFunction(() => window.testWpsAccess?.length === 1);
  await page.clock.fastForward(46_000);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText(/原工作台使用公司账号/)).toBeVisible();
  await page.getByRole('button', { name: '重新登录' }).click();
  await page.waitForFunction(() => window.testWpsAccess?.length === 2);
  await page.evaluate(() => {
    window.testWpsAccess[0]!.onSuccess({ code: 'expired' });
    window.testWpsAccess[1]!.onSuccess({ code: 'new' });
  });
  await expect(page).toHaveURL(portal + '/#/v3');
  await expect(page.getByRole('link', { name: '使用公司账号登录' })).toBeVisible();
  expect(scripts).toHaveLength(1);
  expect(requests.filter(request => request.method() === 'POST').map(request => request.postDataJSON()))
    .toEqual([{}, {}, { challenge: retryChallenge, code: 'new' }]);
});

test('WPS denial stays on the dedicated page without exposing diagnostics or loading the workspace', async ({ page, baseURL }) => {
  const { paths } = await fixture(page, baseURL!);
  await page.goto(entry);
  await page.waitForFunction(() => window.testWpsAccess?.length === 1);
  await page.evaluate(() => window.testWpsAccess[0]!.onError('private-diagnostic'));
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('private-diagnostic');
  await expect(page).toHaveURL(entry);
  expect(paths()).toEqual(['/rd-api/api/auth/wps/start']);
});

test('WPS exchange rejects redirects and unexpected session data', async ({ page, baseURL }) => {
  const { paths } = await fixture(page, baseURL!);
  let calls = 0;
  await page.route('**/rd-api/api/auth/wps/login', route => ++calls === 1
    ? route.fulfill({ status: 307, headers: { location: '/rd-api/unexpected' } })
    : route.fulfill({ json: { ok: true, token: 'private-diagnostic' } }));
  await page.goto(entry);
  for (const index of [0, 1]) {
    if (index) await page.getByRole('button', { name: '重新登录' }).click();
    await page.waitForFunction(i => window.testWpsAccess?.length === i + 1, index);
    await page.evaluate(i => window.testWpsAccess[i]!.onSuccess({ code: 'valid-' + i }), index);
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.locator('body')).not.toContainText('private-diagnostic');
    await expect(page).toHaveURL(entry);
  }
  expect(calls).toBe(2);
  expect(paths()).toEqual(['/rd-api/api/auth/wps/start', '/rd-api/api/auth/wps/start']);
});

test('HTTP blocks WPS and a hash parameter alone keeps ordinary OIDC login', async ({ page, baseURL }) => {
  const { paths, scripts } = await fixture(page, baseURL!);
  await page.goto('/?wps=1#/v3');
  await expect(page.getByRole('alert')).toContainText('HTTPS');
  expect(paths()).toEqual([]);
  await page.goto('/#/v3?wps=1');
  await expect(page.getByRole('link', { name: '使用公司账号登录' })).toBeVisible();
  expect(paths()).toEqual(['/rd-api/api/auth/me']);
  expect(scripts).toEqual([]);
});

const meetingRoute = '#/v3/meetings/p1?shell=3';
const launchUrl = (route: string) => 'ksoxz://xz.wps.cn/webapp?' + new URLSearchParams({
  app_id: 'app-1', mode: 'window', url: portal + '/?wps=1' + route,
});

test('WPS login preserves only the local project meeting entry', async ({ page, baseURL }) => {
  await fixture(page, baseURL!);
  for (const hash of [meetingRoute, '#/v3/meetings/..%2Fp1?shell=3', meetingRoute + '&returnTo=https://other.test', '#/v3/admin/settings']) {
    await page.goto(portal + '/?wps=1' + hash);
    await page.waitForFunction(() => window.testWpsAccess?.length === 1);
    await page.evaluate(() => window.testWpsAccess[0]!.onSuccess({ code: 'synthetic-login' }));
    await expect(page.getByRole('link', { name: '使用公司账号登录' })).toBeVisible();
    // The shell may already have consumed its opt-in flag.
    const allowed = hash === meetingRoute ? [meetingRoute, '#/v3/meetings/p1'] : ['#/v3'];
    expect(allowed.map(path => portal + '/' + path)).toContain(page.url());
  }
});

async function meetings(page: Page, baseURL: string, provider: 'wps' | 'oidc', pending: number,
  options: { hosted?: boolean; personal?: boolean; launch?: string; fromOverview?: boolean; preview?: boolean } = {}) {
  const { scripts } = await fixture(page, baseURL);
  const entries: Request[] = [];
  const grants: Request[] = [];
  const posts: Request[] = [];
  let saved = false;
  await page.route('**/rd-api/api/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/rd-api', '');
    if (path === '/api/auth/me') return route.fulfill({ json: {
      userId: 'presenter', displayName: '测试主持人', csrfToken: 'test-csrf', provider: provider === 'wps' ? provider : undefined,
    } });
    if (path === '/api/overview') return route.fulfill({ json: {
      projects: [{ id: 'p1', name: '订单项目' }], employees: [], employeesFailed: false, preview: options.preview,
      inbox: [], active: [], recent: [], sessions: { inbox: [], active: [], recent: [] },
      connections: null, triggers: [], errors: [],
    } });
    if (path === '/api/collaboration') return route.fulfill({ json: { groups: true, meetings: true } });
    if (path === '/api/chats') return route.fulfill({ json: { chats: [] } });
    if (path === '/api/meetings') return route.fulfill({ json: { canEdit: true,
      ...(options.hosted ? { viewerId: 'presenter', members: [{userId:'presenter',displayName:'测试主持人'}] } : {}),
      notes: saved ? [
      { id: 'saved', projectId: 'p1', title: '本周交付会议', createdAt: '2026-12-10T08:00:00.000Z' },
    ] : [] } });
    if (options.hosted && path === '/api/wps/connection') return route.fulfill({json: {status:'connected'}});
    if (path === '/api/wps/meeting-entry') {
      entries.push(request);
      return route.fulfill({ json: { launch: options.launch ?? null, personal:options.personal } });
    }
    if (path === '/api/wps/meeting-grant') {
      grants.push(request);
      if (request.method() === 'GET') return route.fulfill({ json: { appId: 'app-1', pending: saved ? 0 : pending } });
      posts.push(request);
      if (posts.length === 1) return route.fulfill({ json: { saved: false, message: '暂未找到转写，请使用原确认码重试' } });
      expect(request.headers().prefer).toBe('respond-async');
      return route.fulfill({ status: 202, json: { state: 'pending', requestId: 'grant-job' } });
    }
    if (path === '/api/wps/meeting-status') {
      expect(request.method()).toBe('GET');
      expect(request.postData()).toBeNull();
      expect(new URL(request.url()).search).toBe('?projectId=p1&requestId=grant-job');
      if (!saved) {
        saved = true;
        return route.fulfill({ status: 502 });
      }
      return route.fulfill({ json: { saved, message: '纪要已保存，仅你可见。只整理了部分转写。\n' + portal + '/' + meetingRoute + '&noteId=74b132ab-43c3-41d4-b459-081689d39061' } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  if (options.fromOverview) {
    await page.goto(portal + '/#/v3/admin/project/p1/overview?shell=3');
    const link = page.getByRole('link', { name: '会议纪要', exact: true });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute('href', meetingRoute);
    expect(entries).toEqual([]);
    await link.click();
  } else await page.goto(portal + '/' + meetingRoute);
  await expect(page.getByRole('button',{name:'新纪要'})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'会议原文'})).toBeHidden();
  return { scripts, grants, posts, entries };
}

test('hosted meeting confirmation polls without replaying a ticket and keeps invalid responses private', async ({page, baseURL}) => {
  await meetings(page, baseURL!, 'oidc', 1, { hosted: true });
  const ticket = 'sha256:' + 'a'.repeat(64);
  let confirmations = 0;
  await page.route('**/rd-api/api/wps/hosted', route => {
    const request = route.request();
    if (!request.postDataJSON().ticket) return route.fulfill({ json: {
      meetings: [{ title: '本周评审', ticket, endedAt: 1797000000, ready: true }],
    } });
    confirmations++;
    expect(request.postDataJSON().ticket).toBe(ticket);
    expect(request.headers().prefer).toBe('respond-async');
    return route.fulfill({ status: 202, json: { state: 'pending', requestId: 'host-job' } });
  });
  await page.route('**/rd-api/api/wps/meeting-status?*', route => {
    const request = route.request();
    expect(request.method()).toBe('GET');
    expect(new URL(request.url()).search).toBe('?projectId=p1&requestId=host-job');
    return route.fulfill({ json: { privateDiagnostic: '内部字段' } });
  });
  const panel = page.getByRole('region', {name:'我主持的 WPS 会议'});
  await panel.getByRole('button', {name:'查询会议'}).click();
  await panel.getByRole('button', {name:'确认整理'}).click();
  await expect(panel.getByRole('alert')).toContainText('请先查看我的纪要');
  await expect(panel).not.toContainText('privateDiagnostic');
  expect(confirmations).toBe(1);
});

test('ordinary OIDC skips the meeting grant lookup', async ({ page, baseURL }) => {
  const ordinary = await meetings(page, baseURL!, 'oidc', 1);
  await page.getByRole('button',{name:'新纪要'}).click();
  const body=page.getByRole('textbox',{name:'会议原文'});
  await body.fill('核对两份材料');
  await page.getByRole('button',{name:/^手动整理/}).click();
  await expect(body).toBeHidden();
  await page.getByRole('button',{name:'新纪要'}).click();
  await expect(body).toHaveValue('核对两份材料');
  await expect.poll(() => ordinary.entries.length).toBeGreaterThan(0);
  await expect(page.getByRole('heading', { name: /待确认的 WPS 会议/ })).toHaveCount(0);
  expect(ordinary.grants).toEqual([]);
  expect(ordinary.scripts).toEqual([]);
});

test('the linked WPS connector offers account management without manual document or group readers',async({page,baseURL})=>{
  await meetings(page,baseURL!,'oidc',1);
  await page.route('**/rd-api/api/overview',route=>route.fulfill({json:{
    projects:[],employees:[],inbox:[],active:[],recent:[],sessions:{inbox:[],active:[],recent:[]},
    projectRegistration:{allowed:false,issuer:'https://id.example.test',wpsConnector:true},triggers:[],errors:[],
  }}));
  await page.route('**/rd-api/api/wps/connection',route=>route.fulfill({json:{status:'connected',documents:true}}));
  await page.goto(portal+'/?settings=1#/v3/admin/settings/connectors?shell=3');
  const card=page.getByRole('region',{name:'WPS 个人连接器'});
  await expect(card.getByText('已连接')).toBeVisible();
  await expect(card.getByRole('button',{name:/重新授权/})).toBeVisible();
  await expect(card.getByRole('button',{name:'断开连接'})).toBeVisible();
  await expect(card.getByRole('textbox')).toHaveCount(0);
  await expect(card.getByText(/预览文本|选择群聊|群消息/)).toHaveCount(0);
});

test('a secondary workbench explains where to connect without offering personal authorization',async({page,baseURL})=>{
  await meetings(page,baseURL!,'oidc',1);
  await page.route('**/rd-api/api/overview',route=>route.fulfill({json:{
    projects:[],employees:[],inbox:[],active:[],recent:[],sessions:{inbox:[],active:[],recent:[]},
    projectRegistration:{allowed:false,issuer:'https://id.example.test',wpsConnector:true},triggers:[],errors:[],
  }}));
  await page.route('**/rd-api/api/wps/connection',route=>route.fulfill({json:{status:'primary_only'}}));
  await page.goto(portal+'/?settings=1#/v3/admin/settings/connectors?shell=3');
  const card=page.getByRole('region',{name:'WPS 个人连接器'});
  await expect(card.getByText(/个人授权仅在线上开放/)).toBeVisible();
  await expect(card.getByRole('button')).toHaveCount(0);
  await expect(card.getByRole('checkbox')).toHaveCount(0);
});

test('personal meeting confirmation stays on this workbench and opens without sending a code',async({page,baseURL})=>{
  await meetings(page,baseURL!,'oidc',1,{personal:true});
  const link=page.getByRole('link',{name:'确认本场 WPS 会议'});
  await expect(link).toHaveAttribute('href',portal+'/#/v3/meetings/p1?shell=3&confirm=1');
  await link.click();
  await expect(page.getByRole('textbox',{name:'本场确认码'})).toBeVisible();
  await expect(page.getByRole('button',{name:'确认读取并整理'})).toBeDisabled();
});

test('project overview links to notes and offers a user-initiated launch in the correct WPS app', async ({ page, baseURL }) => {
  const launch = launchUrl(meetingRoute);
  const result = await meetings(page, baseURL!, 'oidc', 1, { fromOverview: true, launch });
  // The shell consumes its opt-in flag when navigating inside the workspace.
  await expect(page).toHaveURL(portal + '/#/v3/meetings/p1');
  await page.getByText('其他方式 · 单场授权或文件导入').click();
  const link = page.getByRole('link', { name: '在 WPS 中确认本场会议' });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', launch);
  await expect(link).toHaveAttribute('rel', 'noreferrer');
  expect(result.entries[0]!.url()).toBe(portal + '/rd-api/api/wps/meeting-entry?projectId=p1');
  expect(result.entries[0]!.method()).toBe('GET');
  expect(result.scripts).toEqual([]);
  expect(result.grants).toEqual([]);
});

test('a link to another project is never offered', async ({ page, baseURL }) => {
  const result = await meetings(page, baseURL!, 'oidc', 1, { launch: launchUrl('#/v3/meetings/p2?shell=3') });
  await expect.poll(() => result.entries.length).toBeGreaterThan(0);
  await expect(page.getByRole('link', { name: '在 WPS 中确认本场会议' })).toHaveCount(0);
});

test('read-only previews skip WPS actions', async ({ page, baseURL }) => {
  const result = await meetings(page, baseURL!, 'oidc', 1, { preview: true, launch: launchUrl(meetingRoute) });
  expect(result.entries).toEqual([]);
  expect(result.grants).toEqual([]);
});

test('WPS hides the action when the project has no pending meetings', async ({ page, baseURL }) => {
  const empty = await meetings(page, baseURL!, 'wps', 0);
  await expect.poll(() => empty.grants.length).toBeGreaterThan(0);
  expect(empty.entries).toEqual([]);
  await expect(page.getByRole('heading', { name: /待确认的 WPS 会议/ })).toHaveCount(0);
  expect(empty.scripts).toEqual([]);
});

test('refusing WPS meeting access does not submit a code or expose SDK diagnostics', async ({ page, baseURL }) => {
  const { posts } = await meetings(page, baseURL!, 'wps', 1);
  const panel = page.getByRole('region', { name: 'WPS 会议授权' });
  const input = panel.getByLabel('WPS 私信确认码');
  await input.fill('DAD00E00');
  await panel.getByRole('button', { name: '确认并授权整理' }).click();
  await page.waitForFunction(() => window.testWpsAccess?.length === 1);
  await page.evaluate(() => window.testWpsAccess[0]!.onError('private-diagnostic'));
  await expect(panel.getByRole('alert')).toContainText('原确认码重试');
  await expect(panel).not.toContainText('private-diagnostic');
  await expect(input).toHaveValue('DAD00E00');
  await expect(input).toBeEnabled();
  expect(posts).toEqual([]);
});

test('a host chooses one source per click, retries the same confirmation and refreshes project notes', async ({ page, baseURL }) => {
  const { scripts, grants, posts } = await meetings(page, baseURL!, 'wps', 1);
  const panel = page.getByRole('region', { name: 'WPS 会议授权' });
  await expect(panel).toContainText('原文与纪要仅你本人可见');
  await expect(panel).toContainText('不保存个人令牌');
  expect(grants[0]!.url()).toBe(portal + '/rd-api/api/wps/meeting-grant?projectId=p1');
  await expect(panel.getByRole('radio', { name: '普通纪要' })).toBeChecked();
  const input = panel.getByLabel('WPS 私信确认码');
  const submit = panel.getByRole('button', { name: '确认并授权整理' });
  await input.fill('ABCDEFGH');
  await expect(submit).toBeDisabled();
  await input.fill('a1b2c3d4');
  expect(scripts).toEqual([]);
  await submit.click();
  await page.waitForFunction(() => window.testWpsAccess?.length === 1);
  await expect(input).toBeDisabled();
  expect(posts).toEqual([]);
  expect(await page.evaluate(() => window.testWpsAccess[0]!.params)).toEqual({
    app_id: 'app-1', scope_list: ['kso.user_base.read', 'kso.meeting_minutes.read', 'kso.meeting_minutes_content.read'],
  });
  await page.evaluate(() => window.testWpsAccess[0]!.onSuccess({ code: 'synthetic-first' }));
  await expect(panel.getByRole('alert')).toHaveText('暂未找到转写，请使用原确认码重试');
  await expect(input).toHaveValue('A1B2C3D4');
  await panel.getByRole('radio', { name: '云录制' }).check();
  await submit.click();
  await page.waitForFunction(() => window.testWpsAccess.length === 2);
  expect(await page.evaluate(() => window.testWpsAccess[1]!.params)).toEqual({
    app_id: 'app-1', scope_list: ['kso.user_base.read', 'kso.meeting_recording.read', 'kso.meeting_recording_content.read'],
  });
  await page.evaluate(() => window.testWpsAccess[1]!.onSuccess({ code: 'synthetic-second' }));
  await expect(panel.getByRole('status')).toContainText('只整理了部分转写');
  await expect(panel.getByRole('status')).not.toContainText('https://');
  await expect(panel.getByRole('link', { name: '查看纪要' })).toHaveAttribute('href', meetingRoute + '&noteId=74b132ab-43c3-41d4-b459-081689d39061');
  await expect(input).toHaveCount(0);
  await expect(page.getByText('本周交付会议')).toBeVisible();
  expect(posts.map(p => p.postDataJSON())).toEqual([
    { code: 'synthetic-first', confirmation: 'A1B2C3D4', projectId: 'p1', kind: 'minutes' },
    { code: 'synthetic-second', confirmation: 'A1B2C3D4', projectId: 'p1', kind: 'recordings' },
  ]);
  for (const request of posts) {
    expect(request.method()).toBe('POST');
    expect(request.url()).toBe(portal + '/rd-api/api/wps/meeting-grant');
    expect(await request.allHeaders()).toMatchObject({ 'x-csrf-token': 'test-csrf', 'content-type': 'application/json' });
  }
  expect(await page.evaluate(() => JSON.stringify([location.href, localStorage, sessionStorage]))).not.toMatch(/synthetic-|A1B2C3D4/);
});
