import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { GroupSummary, GroupWork } from '@starmeta-ai/contracts/rd/browser';
import { employee, installRoutes } from './fixtures/v3';

const request = '订单列表按渠道筛选并补测试';
const team = { mode: 'smart' as const, leadEmployeeId: 'lead' };
const people = [['lead', '小程'], ['dev', '阿星'], ['rev', '小言']] as const;

async function setup(page: Page, memberOnly = false) {
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const base = { id: 'g1', name: '订单改造', projectId: 'p1', userIds: ['user'], employeeIds: people.map(([id]) => id),
    canManage: !memberOnly, version: 1, updatedAt: new Date().toISOString(), team };
  let group: GroupSummary | undefined = memberOnly ? base : undefined;
  const work: GroupWork = { id: 'w1', messageId: 'm1', text: request, groupId: 'g1', groupVersion: 1,
    authorId: 'user', createdAt: base.updatedAt, canStart: !memberOnly, leadEmployeeId: 'lead', deliveryVersion: 0,
    state: 'proposed', taskId: null, diffOnly: true,
    plan: { summary: '按渠道筛选', acceptance: ['空值覆盖全部渠道'], delegates: [{ employeeId: 'dev', subject: '实现筛选与回归测试' }], reviewEmployeeId: 'rev' } };
  let requested = memberOnly;
  await installRoutes(page);
  await page.route('**/rd-api/api/**', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace('/rd-api/api/', '');
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === 'groups/g1' && req.method() === 'PATCH' && group) {
      writes.push({ path, body: req.postDataJSON() });
      group = { ...group, ...req.postDataJSON(), version: group.version + 1 };
      return json(group);
    }
    if (req.method() === 'POST') {
      expect(req.headers()['x-csrf-token']).toBe('test-csrf');
      writes.push({ path, body: req.postDataJSON() });
      if (path === 'groups/recommend') return json({ name: base.name, employeeIds: ['lead', 'dev'], leadEmployeeId: 'lead', reason: '小程牵头，阿星负责测试' });
      if (path === 'groups') {
        group = { ...base, ...req.postDataJSON() };
        return json(group);
      }
      if (path === 'groups/g1/works') { requested = true; return json(work); }
      if (path === 'groups/g1/works/w1/start') {
        Object.assign(work, { canStart: false, state: 'running', taskId: 't1' });
        return json(work);
      }
      if (path === 'groups/g1/messages') return json({ id: 'm2' });
    }
    if (path === 'auth/me') return json({ userId: 'user', displayName: '项目同事', csrfToken: 'test-csrf' });
    if (path === 'overview') return json({ projects: [{ id: 'p1', name: '订单项目' }],
      employees: people.map(([id, name]) => ({ ...employee(id, name), projectIds: ['p1'] })),
      dispatchableProjectIds: memberOnly ? [] : ['p1'], manageableProjectIds: [], sessions: { inbox: [], active: [], recent: [] } });
    if (path === 'chats') return json({ chats: [] });
    if (path === 'collaboration') return json({ groups: true });
    if (path === 'groups') return json({ groups: group ? [group] : [] });
    if (path === 'groups/invitees') return json({ projectId: 'p1', members: [], more: false });
    if (path === 'groups/candidates') return json({ employees: people.map(([employeeId]) => ({
      employeeId, canLead: employeeId === 'lead', canDevelop: employeeId !== 'rev', canReview: employeeId === 'rev' })) });
    if (path === 'groups/g1') return json(group);
    if (path === 'groups/g1/works') return json({ works: requested ? [work] : [] });
    if (path === 'groups/g1/messages') return json({ messages: requested ? [{ seq: 1, id: 'm1', text: request, authorKind: 'user', authorId: 'user', state: 'posted' }] : [] });
    if (path === 'groups/g1/stream') return route.fulfill({ status: 204 });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto(memberOnly ? '/#/v3/groups/g1?shell=3' : '/#/v3?shell=3');
  if (!memberOnly) {
    if ((page.viewportSize()?.width ?? 1280) < 901) await page.getByRole('button', { name: '打开导航' }).click();
    await page.getByTitle('新建群组').click();
  }
  return { writes, work, dialog: page.getByRole('dialog'), input: page.getByRole('textbox', { name: '群消息' }) };
}

test('智能组队可调整人选，保留需求，确认分工后才启动并展示交付', async ({ page }) => {
  const { dialog, input, writes, work } = await setup(page);
  await dialog.getByRole('button', { name: '智能组队' }).click();
  await dialog.getByRole('textbox', { name: '开发需求' }).fill(request);
  await dialog.getByRole('button', { name: '推荐成员' }).click();
  await expect(dialog).toContainText('小程牵头');
  await expect(dialog.getByRole('combobox', { name: '主 Agent' })).toHaveValue('lead');
  await expect(dialog.getByRole('checkbox', { name: '阿星' })).toBeChecked();
  await dialog.getByRole('checkbox', { name: '小言' }).check();
  await dialog.getByRole('button', { name: '创建群组' }).click();
  await expect(input).toHaveValue('/do ' + request);
  expect(writes.map(w => w.path)).toEqual(['groups/recommend', 'groups']);
  expect(writes[1]?.body).toMatchObject({ team, employeeIds: ['lead', 'dev', 'rev'] });
  await page.getByRole('checkbox', { name: '仅交付代码差异' }).check();
  await page.getByRole('button', { name: '发送需求' }).click();
  const card = page.getByRole('article', { name: '群内分工' });
  await expect(card).toContainText('阿星 · 实现筛选与回归测试');
  await expect(card).toContainText('小言 · 交叉检查');
  expect(writes).toHaveLength(3);
  expect(writes[2]).toMatchObject({ path: 'groups/g1/works', body: { text: request, expectedVersion: 1, requestId: expect.any(String), diffOnly: true } });
  await card.getByRole('button', { name: '确认分工并开始' }).click();
  await expect(card.getByRole('link', { name: '查看任务进度' })).toHaveAttribute('href', /\/g\/t1$/);
  expect(writes[3]).toMatchObject({ path: 'groups/g1/works/w1/start', body: { expectedVersion: 1 } });
  work.deliveryVersion = 1; work.state = 'review';
  await expect(card.getByRole('link', { name: '查看交付' })).toBeVisible({ timeout: 10000 });
  await expect(card).toContainText('第 1 版');
});

test('手机手动组队需选择主 Agent，群讨论与需求分开', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  const { dialog, writes, input } = await setup(page);
  await dialog.getByRole('button', { name: '手动组队' }).click();
  await dialog.getByRole('textbox', { name: '群名称' }).fill('订单开发');
  const create = dialog.getByRole('button', { name: '创建群组' });
  await expect(create).toBeDisabled();
  const lead = dialog.getByRole('combobox', { name: '主 Agent' });
  await lead.selectOption('lead');
  await expect(lead.getByRole('option', { name: /小言/ })).toHaveCount(0);
  await dialog.getByRole('checkbox', { name: '阿星' }).check();
  const issues = (await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations;
  expect(issues.map(v => [v.id, v.nodes.map(n => n.target)])).toEqual([]);
  await create.click();
  await expect(input).toHaveValue('');
  expect(writes[0]?.body).toMatchObject({ name: '订单开发', team: { mode: 'manual', leadEmployeeId: 'lead' }, employeeIds: ['lead', 'dev'] });
  await input.fill('请讨论筛选条件');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(writes[1]?.path).toBe('groups/g1/messages');
  await input.fill(request);
  await page.getByRole('button', { name: '提需求' }).click();
  await expect(input).toHaveValue('/do ' + request);
  await input.press('Enter');
  await expect(page.getByRole('article')).toContainText('空值覆盖全部渠道');
  expect(writes[2]?.path).toBe('groups/g1/works');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('无派活权限的群成员可查看分工，不能确认或以 /do 派活', async ({ page }) => {
  const { input, writes } = await setup(page, true);
  await expect(page.getByRole('article')).toBeVisible();
  await expect(page.getByRole('button', { name: /确认分工|提需求/ })).toHaveCount(0);
  await input.fill('/do ' + request);
  await expect(page.getByRole('button', { name: '发送需求' })).toBeDisabled();
  await input.press('Enter');
  expect(writes).toEqual([]);
});

test('讨论群可升级，修改团队后旧分工必须重新提出', async ({ page }) => {
  const { dialog, writes, input, work } = await setup(page);
  await dialog.getByRole('textbox', { name: '群名称' }).fill('订单讨论');
  await dialog.getByRole('button', { name: '创建群组' }).click();
  await expect(input).toBeEnabled();
  await expect(page.getByRole('button', { name: '提需求' })).toHaveCount(0);
  await page.getByRole('button', { name: '管理群组' }).click();
  await dialog.getByRole('button', { name: '开发团队' }).click();
  await dialog.getByRole('combobox', { name: '主 Agent' }).selectOption('lead');
  await dialog.getByRole('checkbox', { name: '阿星' }).check();
  await dialog.getByRole('checkbox', { name: '小言' }).check();
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(page.getByRole('button', { name: '提需求' })).toBeVisible();
  expect(writes[1]?.body).toMatchObject({ expectedVersion: 1, team: { mode: 'manual', leadEmployeeId: 'lead' } });
  work.groupVersion = 2;
  await input.fill('/do ' + request);
  await input.press('Enter');
  const start = page.getByRole('button', { name: '确认分工并开始' });
  await expect(start).toBeEnabled();
  await page.getByRole('button', { name: '管理群组' }).click();
  await dialog.getByRole('checkbox', { name: '阿星' }).uncheck();
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(page.getByRole('article')).toContainText('分工已过期');
  await expect(start).toHaveCount(0);
  expect(writes.map(w => w.path)).toEqual(['groups', 'groups/g1', 'groups/g1/works', 'groups/g1']);
});
