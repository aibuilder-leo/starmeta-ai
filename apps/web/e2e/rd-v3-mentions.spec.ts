import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const employees = ['阿程', '小禾', 'Leo', '阿林', '小北', '未入群', '同名', '同名'].map((name, i) => ({
  id: 'e' + i, name, color: '#356355', state: i === 4 ? 'offline' : 'ready', projectIds: ['p1'], templateName: i === 1 ? '代码评审' : '开发',
}));
async function visit(page: Page, kind: 'group' | 'empty' | 'task' | 'fail' = 'group') {
  const posted: { path: string; body: unknown }[] = [];
  const group = { id: 'g1', projectId: 'p1', name: '讨论订单', userIds: ['local'], version: 2, canManage: kind !== 'empty',
    employeeIds: kind === 'empty' ? [] : employees.filter(e => e.id !== 'e5').map(e => e.id) };
  await page.route('**/rd-api/api/**', route => {
    const req = route.request(), path = new URL(req.url()).pathname.replace('/rd-api/api/', '');
    if (path === 'overview') return route.fulfill({ json: { projects: [{ id: 'p1', name: '对账' }], employees, employeesFailed: false,
      inbox: [], active: [], recent: [], sessions: { inbox: [], active: [], recent: [] }, connections: null, triggers: [], errors: [] } });
    if (path === 'chats') return route.fulfill({ json: { chats: [] } });
    if (path === 'collaboration') return route.fulfill({ json: { groups: true, meetings: false, speech: false } });
    if (path === 'groups') return route.fulfill({ json: { groups: [group] } });
    if (path === 'groups/g1') return route.fulfill({ json: group });
    if (path === 'sessions/t1') return route.fulfill({ json: {
      task: { id: 't1', publicNumber: 'T-1', title: '对账', employeeId: 'e1', projectName: '订单', state: 'running', version: 8, deliveryVersion: 0 },
      plan: null, timeline: [], deliveries: [], questions: [], report: null, mr: null, evidence: null, session: { gates: [], sandboxes: [] },
    } });
    if (path === 'sessions/t1/team-timeline') return route.fulfill({ json: { items: [] } });
    if (req.method() === 'POST') {
      posted.push({ path, body: req.postDataJSON() });
      if (kind === 'fail') return route.fulfill({ status: 409, json: { error: { message: '群成员已变更' } } });
      return route.fulfill({ status: 202, json: { id: 'm' } });
    }
    if (path === 'groups/g1/messages') return route.fulfill({ json: { messages: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/' + (kind === 'task' ? 'g/t1' : 'groups/g1') + '?shell=3');
  const input = page.getByRole('textbox', { name: kind === 'task' ? '在群里说话' : '群消息' });
  await expect(input).toBeEnabled();
  return { input, posted };
}

test('只列当前群的员工，可按岗位筛选、键盘点名和中途插入，选中时不发言', async ({ page }) => {
  const { input, posted } = await visit(page);
  await input.fill('请@');
  const list = page.getByRole('listbox', { name: '群内数字员工' });
  await expect(list).toBeVisible();
  await expect(list).not.toContainText('未入群');
  await expect(list.getByRole('option', { name: /小北/ })).toHaveAttribute('aria-disabled', 'true');
  await expect(list.getByRole('option', { name: /同名/ }).first()).toHaveAttribute('aria-disabled', 'true');
  const report = await new AxeBuilder({ page }).include('.group-composer').analyze();
  expect(report.violations.map(v => [v.id, v.nodes[0]?.failureSummary])).toEqual([]);
  await input.press('ArrowDown');
  await expect(list.getByRole('option', { selected: true })).toContainText('小禾');
  await input.press('Enter');
  await expect(input).toHaveValue('请@小禾 ');
  await expect(input).toBeFocused();
  await expect(list).toHaveCount(0);
  await page.keyboard.insertText('核对退款');
  await input.press('ArrowLeft'); await input.press('ArrowLeft');
  await page.keyboard.insertText('＠开');
  await input.press('Tab');
  await expect(input).toHaveValue('请@小禾 核对@阿程 退款');
  await expect(page.locator('.mention-audience')).toContainText('小禾、阿程');
  expect(posted).toHaveLength(0);
  await input.press('Enter');
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toMatchObject({ path: 'groups/g1/messages', body: { expectedVersion: 2, text: '请@小禾 核对@阿程 退款', mentionIds: ['e1', 'e0'] } });
  await expect(input).toHaveValue('');
});

test('输入法确认键、Esc、换行、邮件地址和点名上限不会误发', async ({ page }) => {
  const { input, posted } = await visit(page);
  await input.fill('mail@Leo');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await input.press('Shift+Enter');
  await page.keyboard.insertText('＠');
  await expect(page.getByRole('listbox')).toBeVisible();
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(input).toHaveValue('mail@Leo\n＠');
  await input.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await input.fill('@无匹配');
  await expect(page.getByText(/没有匹配的员工/)).toBeVisible();
  await input.press('Enter');
  await input.fill('@小禾 @Leo @阿程 @');
  await expect(page.getByRole('option', { name: /阿林/ })).toContainText('已选满');
  await input.press('Enter');
  await expect(input).toHaveValue('@小禾 @Leo @阿程 @');
  expect(posted).toHaveLength(0);
});

test('窄屏点击 @ 就能选择，失败保留原稿', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const { input, posted } = await visit(page, 'fail');
  await page.getByRole('button', { name: '点名群内员工' }).click();
  await expect(page.getByRole('listbox')).toBeInViewport();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.getByRole('option', { name: /阿程/ }).click();
  await expect(input).toHaveValue('@阿程 ');
  await page.keyboard.insertText('看下退款');
  await page.getByRole('button', { name: '发送群消息' }).click();
  await expect(page.getByRole('alert')).toContainText('群成员已变更');
  await expect(input).toHaveValue('@阿程 看下退款');
  expect(posted).toHaveLength(1);
});

test('空群解释如何添加数字员工，回车不发空点名', async ({ page }) => {
  const { input, posted } = await visit(page, 'empty');
  await input.fill('@');
  await expect(page.locator('.mention-popup').getByRole('status')).toContainText('请群创建人');
  await input.press('Enter');
  expect(posted).toEqual([]);
});

test('自动任务群仅标注当前任务成员，不触发独立回复或派活', async ({ page }) => {
  const { input, posted } = await visit(page, 'task');
  await input.fill('@');
  await expect(page.getByRole('option')).toHaveCount(1);
  await expect(page.getByRole('option')).toContainText('小禾');
  await input.press('Enter');
  await expect(page.locator('.mention-audience')).toContainText('仅补充到当前任务');
  await page.keyboard.insertText('保留审计记录');
  await input.press('Enter');
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toEqual({ path: 'sessions/t1/messages', body: { text: '@小禾 保留审计记录', expectedVersion: 8 } });
});

test('侧栏点名同样会插入分隔符，选择后可以继续输入', async ({ page }) => {
  const { input, posted } = await visit(page);
  await input.fill('review');
  await page.getByRole('button', { name: '@ 提问' }).first().click();
  await expect(input).toHaveValue('review @阿程 ');
  await expect(input).toBeFocused();
  await page.keyboard.insertText('@评审');
  await page.getByRole('option').click();
  await expect(input).toHaveValue('review @阿程 @小禾 ');
  expect(posted).toHaveLength(0);
});
