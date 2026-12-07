import { expect, test, type Page } from '@playwright/test';
import { installRoutes, sessionView } from './fixtures/v3';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64');
const observation = {
  id: 'obs_current', systemId: 'system_current', systemName: '监控面板',
  url: 'https://monitor.example.invalid/dashboard', observationUrl: 'https://monitor.example.invalid/dashboard/service',
  capturedAt: '2026-12-01T00:00:00.000Z', text: '观察到三次探测延迟。', textAvailable: true,
};
const observationsRoute = (taskId: string) => '**/rd-api/api/sessions/' + taskId + '/observations';
const screenshotRoute = (taskId: string) => observationsRoute(taskId) + '/obs_current/screenshot';

async function mockAnalysis(page: Page, taskId: string, projectId: string, title: string): Promise<void> {
  const base = sessionView();
  await page.route('**/rd-api/api/sessions/' + taskId, (route) => route.fulfill({ json: sessionView({
    p1Features: { deliveryComments: false, falsePass: false, observations: true },
    task: { ...base.task, id: taskId, projectId, title, workKind: 'analysis', state: 'running', waitReason: null },
    session: { ...base.session, gates: [], sandboxes: base.session.sandboxes.map((sandbox) => ({ ...sandbox, hasBrowser: true })) },
  }) }));
  await page.route('**/rd-api/api/sessions/' + taskId + '/stream**', (route) => route.fulfill({ status: 204 }));
  await page.route('**/rd-api/api/sessions/' + taskId + '/sandboxes/*/stream**', (route) => route.fulfill({ status: 204 }));
}

test('A7 at 390px keyboard disclosure shows the authorized screenshot and keeps fallback text', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installRoutes(page);
  await mockAnalysis(page, 'tsk_1', 'prj_demo', '只读分析');
  await page.route(observationsRoute('tsk_1'), (route) => route.fulfill({ json: { observations: [
    { ...observation, screenshot: { status: 'retained' } },
    { ...observation, id: 'obs_private', systemName: '日志面板', text: '已脱敏的观察摘要。',
      screenshot: { status: 'unavailable', reason: 'sensitive_page' } },
    { ...observation, id: 'obs_purged', systemName: '历史监控', text: '留存的历史摘要。',
      screenshot: { status: 'unavailable', reason: 'purged' } },
    { ...observation, id: 'obs_empty', systemName: '旧监控', text: '', textAvailable: false,
      screenshot: { status: 'unavailable', reason: 'not_captured' } },
  ] } }));
  let screenshots = 0;
  await page.route(screenshotRoute('tsk_1'), (route) => {
    screenshots++;
    expect(route.request().headers().accept).toBe('image/png');
    return route.fulfill({ contentType: 'image/png', headers: { 'Content-Length': String(png.length) }, body: png });
  });

  await page.goto('/#/v3/w/tsk_1');
  await page.getByRole('navigation', { name: '工作项面板入口' }).getByRole('button', { name: '沙箱实况' }).press('Enter');
  await page.getByRole('button', { name: '浏览器', exact: true }).press('Enter');
  const browser = page.getByTestId('browser');
  const current = browser.getByRole('article', { name: '监控面板' });
  const screenshotButton = current.getByRole('button', { name: '查看截图' });
  const text = current.locator('pre');
  await expect(current).toContainText(observation.url);
  await expect(current.locator('time')).toHaveAttribute('datetime', observation.capturedAt);
  await expect(browser.getByRole('article', { name: '日志面板' })).toContainText('页面含敏感内容');
  await expect(browser.getByRole('article', { name: '日志面板' })).toContainText('已脱敏的观察摘要。');
  await expect(browser.getByRole('article', { name: '历史监控' })).toContainText('截图已按留存规则清除。');
  await expect(browser.getByRole('article', { name: '旧监控' })).toContainText('观察文本不可用。');
  await expect(browser.getByRole('button', { name: '查看截图' })).toHaveCount(1);
  expect(screenshots).toBe(0);

  await screenshotButton.press('Enter');
  const image = current.getByRole('img', { name: '监控面板的观察截图' });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1);
  await expect.poll(() => browser.evaluate((element) => element.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
  const close = current.getByRole('button', { name: '收起截图' });
  await expect(close).toBeFocused();
  await close.press('Space');
  await expect(image).toHaveCount(0);
  await expect(screenshotButton).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(text).toBeFocused();
  await expect(text).toHaveText(observation.text);
  expect(screenshots).toBe(1);
});

test('A7 conceals vanished screenshots and discards old preview requests across projects', async ({ page }) => {
  await installRoutes(page);
  await mockAnalysis(page, 'tsk_1', 'prj_demo', '项目甲分析');
  await mockAnalysis(page, 'tsk_other', 'prj_other', '项目乙分析');
  await page.route(observationsRoute('tsk_1'), (route) => route.fulfill({ json: {
    observations: [{ ...observation, screenshot: { status: 'retained' } }],
  } }));
  await page.route(observationsRoute('tsk_other'), (route) => route.fulfill({ json: {
    observations: [{ ...observation, systemName: '项目乙监控', text: '项目乙的观察文本。',
      screenshot: { status: 'unavailable', reason: 'missing_artifact' } }],
  } }));
  let screenshotRequests = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route(screenshotRoute('tsk_1'), async (route) => {
    if (++screenshotRequests === 1) return route.fulfill({ status: 404 });
    await pending;
    return route.fulfill({ contentType: 'image/png', headers: { 'Content-Length': String(png.length) }, body: png });
  });

  await page.goto('/#/v3/w/tsk_1');
  await page.getByRole('button', { name: '浏览器', exact: true }).click();
  const browser = page.getByTestId('browser');
  await browser.getByRole('button', { name: '查看截图' }).click();
  await expect(browser.getByRole('status')).toHaveText('截图已不可用。');
  await expect(browser).toContainText(observation.text);
  await browser.getByRole('button', { name: '收起截图' }).click();
  await browser.getByRole('button', { name: '查看截图' }).click();
  await expect.poll(() => screenshotRequests).toBe(2);

  try {
    await page.evaluate(() => { location.hash = '#/v3/w/tsk_other'; });
    await expect(page.getByRole('heading', { name: '项目乙分析', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '浏览器', exact: true }).click();
    await expect(browser).toContainText('项目乙的观察文本。');
  } finally { release(); }
  await expect(browser).not.toContainText(observation.text);
  await expect(browser.getByRole('img')).toHaveCount(0);
  await expect(browser.getByRole('button', { name: '查看截图' })).toHaveCount(0);
});
