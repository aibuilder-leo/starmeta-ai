import { expect, test, type Page } from '@playwright/test';

const now = '2026-12-10T08:00:00.000Z';
const chatId = '11111111-1111-4111-8111-111111111111';

async function mock(page: Page) {
  const sent: unknown[] = [];
  await page.route('**/rd-api/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/rd-api', '');
    if (path === '/api/overview') return route.fulfill({ json: { projects: [{ id: 'p1', name: 'pay-service' }], employees: [{ id: 'e1', name: '阿程', color: '#0071E3', state: 'ready', projectIds: ['p1'] }], employeesFailed: false, inbox: [], active: [], recent: [], sessions: { inbox: [], active: [], recent: [] }, connections: null, triggers: [], errors: [] } });
    if (path === '/api/chats' && request.method() === 'GET') return route.fulfill({ json: { chats: sent.length ? [{ id: chatId, title: '你好', createdAt: now, updatedAt: now }] : [] } });
    if (path === '/api/chats' && request.method() === 'POST') return route.fulfill({ json: { id: chatId, title: '新对话', createdAt: now, updatedAt: now } });
    if (path === `/api/chats/${chatId}/messages`) { sent.push(request.postDataJSON()); return route.fulfill({ json: { id: '00000000-0000-4000-8000-000000000001', text: '你好', reply: '', state: 'running', createdAt: now } }); }
    if (path === `/api/chats/${chatId}/stream`) return route.fulfill({ contentType: 'text/event-stream', body: 'event: snapshot\ndata: ' + JSON.stringify({ chat: { id: chatId, title: '你好', createdAt: now, updatedAt: now }, turns: [{ id: '00000000-0000-4000-8000-000000000001', text: '你好', reply: '你好，有什么可以帮你？', state: 'completed', createdAt: now }] }) + '\n\n' });
    return route.fulfill({ status: 404, json: {} });
  });
  return sent;
}

test('三栏外壳默认关闭，shell=3 打开后可折叠两侧并在主对话发消息', async ({ page }) => {
  const sent = await mock(page);
  await page.goto('/#/v3');
  await expect(page.locator('.sm-shell')).toHaveCount(0);

  await page.goto('/#/v3?shell=3');
  await expect(page.locator('.sm-shell .shell > .pane')).toHaveCount(3);
  await expect(page.getByRole('heading', { name: '今天要做什么？' })).toBeVisible();
  await expect(page.locator('.sm-shell .bind').first()).toHaveText('⌂ pay-service ▾');

  await page.locator('.brand .icon').click();
  await expect(page.locator('.sm-shell .shell > .pane').first()).toHaveClass(/collapsed/);
  await page.locator('.rail .icon').first().click();
  await expect(page.locator('.sm-shell .shell > .pane').first()).not.toHaveClass(/collapsed/);

  await page.getByLabel('输入消息').fill('你好');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`#/v3/chat/${chatId}`));
  await expect(page.locator('.thread .m.me .bubble')).toHaveText('你好');
  await expect(page.locator('.thread .m .body').last()).toContainText('你好，有什么可以帮你？');
  expect(sent).toHaveLength(1);

  await page.reload();
  await expect(page.locator('.sm-shell')).toHaveCount(1);
  await page.goto('/#/v3?shell=0');
  await expect(page.locator('.sm-shell')).toHaveCount(0);
  await expect(page.locator('.v3-app')).toBeVisible();
});
