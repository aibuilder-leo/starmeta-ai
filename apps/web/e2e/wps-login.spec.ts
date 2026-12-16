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
