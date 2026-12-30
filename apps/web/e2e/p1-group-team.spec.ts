import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { GroupSummary, GroupWork } from '@starmeta-ai/contracts/rd/browser';
import { employee, installRoutes } from './fixtures/v3';

const request = '订单列表按渠道筛选并补测试';
const team = { mode: 'smart' as const, leadEmployeeId: 'lead' };
const people = [['lead', '小程'], ['dev', '阿星'], ['rev', '小言']] as const;

async function setup(page: Page, memberOnly = false, entry: 'dialog' | 'home' | 'dm' = 'dialog', multiple = false) {
  const projects = [{ id: 'p1', name: '订单项目', codeHostKind: 'github', remoteProjectRef: 'example/orders' },
    ...(multiple ? [{ id: 'p2', name: '消息项目' }] : [])];
  const projectIds = projects.map(p => p.id);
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
      if (path === 'groups/auto' || path === 'groups/g1/works') {
        requested = true;
        if (path === 'groups/auto') group = base;
        if (path === 'groups/auto' || req.postDataJSON().autoStart) {
          Object.assign(work, { canStart: false, state: 'running', taskId: 't1', diffOnly: !!req.postDataJSON().diffOnly });
        }
        return json(work);
      }
      if (path === 'groups/g1/works/w1/start') {
        Object.assign(work, { canStart: false, state: 'running', taskId: 't1' });
        return json(work);
      }
      if (path === 'groups/g1/messages') return json({ id: 'm2' });
    }
    if (path === 'auth/me') return json({ userId: 'user', displayName: '项目同事', csrfToken: 'test-csrf' });
    if (path === 'overview') return json({ projects,
      employees: people.map(([id, name]) => ({ ...employee(id, name), projectIds })),
      dispatchableProjectIds: memberOnly ? [] : projectIds, manageableProjectIds: [], sessions: { inbox: [], active: [], recent: [] } });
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
  await page.goto(entry === 'dm' ? '/#/v3/dm/lead?shell=3' : memberOnly ? '/#/v3/groups/g1?shell=3' : '/#/v3?shell=3');
  if (!memberOnly && entry === 'dialog') {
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
  await page.getByRole('checkbox', { name: '先确认分工' }).check();
  await page.getByRole('button', { name: '发送需求' }).click();
  const card = page.getByRole('article', { name: '群内分工' });
  await expect(card).toContainText('SkyCoder主 Agent');
  await expect(card).toContainText('阿星 · 实现筛选与回归测试');
  await expect(card).toContainText('小言 · 交叉检查');
  expect(writes).toHaveLength(3);
  expect(writes[2]?.body.autoStart).toBeUndefined();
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
  await expect(page.getByRole('checkbox', { name: '先确认分工' })).not.toBeChecked();
  await expect(page.getByText(/发送后自动分工并开工/)).toBeVisible();
  await input.press('Enter');
  await expect(page.getByRole('article')).toContainText('空值覆盖全部渠道');
  await expect(page.getByRole('link', { name: '查看任务进度' })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认分工并开始' })).toHaveCount(0);
  expect(writes[2]).toMatchObject({ path: 'groups/g1/works', body: { autoStart: true, expectedVersion: 1, text: request } });
  expect(writes).toHaveLength(3);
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
  await page.getByRole('checkbox', { name: '先确认分工' }).check();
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

test('私聊只把本条明确要求自动组队的需求带进群，由该员工牵头，发送一次直接开工', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  const { writes } = await setup(page, false, 'dm');
  const input = page.getByRole('textbox', { name: '私聊输入' });
  await expect(page.getByRole('button', { name: '自动组队' })).toBeVisible();
  await input.fill('请问现在自动组队需要确认吗？');
  await expect(page.getByRole('button', { name: '组队并开工' })).toHaveCount(0);
  await input.fill('请自动组队：' + request);
  await expect(page.getByText('小程 牵头')).toBeVisible();
  await expect(page.getByText(/群里只带入这条需求/)).toBeVisible();
  await expect(page.getByRole('button', { name: '组队并开工' })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await input.press('Enter');
  await expect(page.getByRole('link', { name: '查看任务进度' })).toHaveAttribute('href', /\/g\/t1$/);
  await expect(page.getByRole('article')).toContainText('按项目设置交付');
  expect(writes).toEqual([{ path: 'groups/auto', body: { projectId: 'p1', leadEmployeeId: 'lead', text: request, requestId: expect.any(String) } }]);
});

test('新对话可自动选主 Agent，网络错误重试复用原请求，并保留差异交付限制', async ({ page }) => {
  const { writes, work } = await setup(page, false, 'home');
  work.plan = { ...work.plan, delegates: [], assistantTask: '隔离实现筛选', reviewEmployeeId: null };
  const input = page.getByRole('textbox', { name: '输入消息' });
  await page.getByRole('button', { name: '自动组队' }).click();
  await input.fill(request);
  await page.getByRole('checkbox', { name: '仅交付代码差异' }).check();
  const first = page.waitForRequest('**/rd-api/api/groups/auto');
  await page.route('**/rd-api/api/groups/auto', route => route.abort(), { times: 1 });
  await input.press('Enter');
  const key = (await first).headers()['idempotency-key'];
  expect(key).toBeTruthy();
  await expect(input).toHaveValue(request);
  await page.getByRole('alert').getByRole('button', { name: '重试' }).click();
  await expect(page.getByRole('article')).toContainText('仅交付代码差异');
  await expect(page.getByRole('article')).toContainText('临时开发助手 · 隔离实现筛选');
  expect(writes).toEqual([{ path: 'groups/auto', body: { projectId: 'p1', text: request, requestId: key, diffOnly: true } }]);
});

test('多项目私聊只按所选项目执行，/team 拒绝空需求并提示发布仓库', async ({ page }) => {
  const { writes } = await setup(page, false, 'dm', true);
  const input = page.getByRole('textbox', { name: '私聊输入' });
  await input.fill('/team ' + request);
  const send = page.getByRole('button', { name: '组队并开工' });
  await expect(send).toBeDisabled();
  await input.press('Enter');
  await page.getByRole('combobox', { name: '组队项目' }).selectOption('p1');
  await expect(page.getByText(/向 example\/orders 推送分支并创建 PR/)).toBeVisible();
  await input.fill('/team ');
  await expect(send).toBeDisabled();
  expect(writes).toEqual([]);
  await input.fill('/team ' + request);
  await input.press('Enter');
  await expect(page.getByRole('link', { name: '查看任务进度' })).toBeVisible();
  expect(writes).toEqual([{ path: 'groups/auto', body: { projectId: 'p1', leadEmployeeId: 'lead', text: request, requestId: expect.any(String) } }]);
});

test('新对话切换项目后不会丢失原草稿的交付限制', async ({ page }) => {
  await setup(page, false, 'home', true);
  const input = page.getByRole('textbox', { name: '输入消息' });
  const project = page.getByRole('combobox', { name: '新对话关联项目' });
  await input.fill('/team ' + request);
  await page.getByRole('checkbox', { name: '仅交付代码差异' }).check();
  await project.selectOption('p2');
  await expect(input).toHaveValue('');
  await expect(page.getByRole('button', { name: '组队并开工' })).toHaveCount(0);
  await project.selectOption('p1');
  await expect(input).toHaveValue('/team ' + request);
  await expect(page.getByRole('checkbox', { name: '仅交付代码差异' })).toBeChecked();
});

test('私聊指令可切回仅聊天，失去派活权限时禁止开工', async ({ page }) => {
  const { writes } = await setup(page, true, 'dm');
  const input = page.getByRole('textbox', { name: '私聊输入' });
  await expect(page.getByRole('button', { name: '自动组队' })).toHaveCount(0);
  await input.fill('/team ' + request);
  await expect(page.getByRole('button', { name: '组队并开工' })).toBeDisabled();
  await input.press('Enter');
  await page.getByRole('button', { name: '仅聊天' }).click();
  await expect(input).toHaveValue(request);
  await expect(page.getByRole('button', { name: '发送（Enter）' })).toBeEnabled();
  expect(writes).toEqual([]);
});

test('自动组队遵守本条文字的交付限制，退出后保持仅聊天', async ({page}) => {
  const {writes} = await setup(page, false, 'home');
  const input = page.getByRole('textbox', {name:'输入消息'});
  const text = '帮我修复重复导入。只交付代码差异，不推送。';
  await input.fill(text);
  await page.getByRole('button',{name:'自动组队'}).click();
  const only = page.getByRole('checkbox',{name:/仅交付代码差异/});
  await expect(only).toBeChecked();
  await expect(only).toBeDisabled();
  await page.getByRole('button',{name:'仅聊天'}).click();
  await expect(input).toHaveValue(text);
  await expect(page.getByRole('button',{name:'发送（Enter）'})).toBeEnabled();
  expect(writes).toEqual([]);
  await input.fill('/team '+text);
  await input.press('Enter');
  await expect(page.getByRole('link',{name:'查看任务进度'})).toHaveAttribute('href',/\/g\/t1$/);
  expect(writes).toEqual([{path:'groups/auto',body:expect.objectContaining({projectId:'p1',text,diffOnly:true})}]);
});

test('发送方式和输入按项目保留，切换项目不带走只读选择', async ({page}) => {
  const {writes} = await setup(page, false, 'home', true);
  const project = page.getByRole('combobox',{name:'新对话关联项目'});
  const input = page.getByRole('textbox',{name:'输入消息'});
  await project.selectOption('p1');
  await input.fill('改动影响的是哪几个文件？');
  const analyze = page.getByRole('button',{name:'分析代码库'});
  await analyze.click();
  await input.fill('这条调用链里哪一步做了类型转换？');
  await project.selectOption('p2');
  await expect(input).toHaveValue('');
  await expect(page.getByRole('button',{name:'聊天',exact:true})).toHaveAttribute('aria-pressed','true');
  await input.fill('帮我补充回归测试');
  await expect(page.getByRole('button',{name:'安排开发'})).toHaveAttribute('aria-pressed','true');
  await project.selectOption('p1');
  await expect(input).toHaveValue('这条调用链里哪一步做了类型转换？');
  await expect(analyze).toHaveAttribute('aria-pressed','true');
  expect(writes).toEqual([]);
});
