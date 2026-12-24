import { expect, test, type Page } from '@playwright/test';
import { checkWorkspaceAccess } from './shell-accessibility';

async function scene(page: Page, solo = false) {
  const staff = [['小研','全栈研发'], ['小羽','界面开发'], ['小测','测试'], ['小审','评审']].slice(0, solo ? 1 : 4);
  const employees = staff.map(([name], i) => ({ id: 'e' + i, name, state: 'ready', projectIds: ['p1'] }));
  const members = employees.map(({ id, name }, i) => ({
    employeeId: id, role: i ? 'member' : 'lead', name, positionName: staff[i]![1], duty: '',
    memberSessionId: i === 3 ? null : i ? 'job' + i : 'job', state: i === 3 ? 'invited' : 'working', sandboxes: [],
  }));
  const tasks = solo ? [] : ['修正列表筛选的状态映射', '复现并补充边界用例', '核对修复和回归结果'].map((subject, i) => ({
    id: 'tt' + i, key: 'T' + (i + 1), subject, state: i === 2 ? 'todo' : 'doing', ownerEmployeeId: 'e' + (i + 1),
    writeScopes: i === 2 ? [] : [i ? 'tests/list' : 'src/list'], blockedBy: i === 2 ? ['tt0','tt1'] : [], ready: false,
  }));
  const lanes = tasks.slice(0, 2).map((t, i) => ({
    teamTaskId: t.id, subject: t.subject, ownerEmployeeId: t.ownerEmployeeId, key: i ? 'test' : 'web', state: 'running',
    childTaskId: 'job' + (i + 1), progress: { done: i + 1, total: i ? 3 : 4 },
    currentStep: i ? '复现筛选异常，准备回归用例' : '核对请求中的状态值',
  }));
  const task = { id: 'job', publicNumber: 'T-7', title: '修复 Agent 列表的「发布失败」筛选', employeeId: 'e0',
    employeeName: '小研', projectId: 'p1', projectName: '示例工作台', state: solo ? 'waiting' : 'running', waitReason: solo ? 'gate' : null,
    groupDissolvedAt: solo ? '2026-01-02T02:32:14Z' : null, version: 1, deliveryVersion: 1 };
  const team = { rootTaskId: 'job', members, tasks, handoffs: [], gates: [] };
  const session = { task, session: { gates: [], team, sandboxes: [], parallel: lanes.length ? { state: 'running', lanes } : null },
    timeline: [], questions: [], deliveries: [], plan: null, report: null, mr: null, evidence: null };
  const event = (seconds: number, who: number, kind: string, text: string, target?: number) => ({
    id: 'event:' + seconds + ':' + who, kind, taskId: who > 0 ? 'job' + who : 'job', publicNumber: 'T-7', text,
    at: new Date(Date.parse('2026-01-02T02:30:00Z') + seconds * 1000).toISOString(),
    actor: who < 0 ? { kind: who === -1 ? 'user' : 'platform' } : { kind: 'employee', id: 'e' + who, name: staff[who]![0] },
    recipientEmployeeId: target === undefined ? undefined : 'e' + target,
  });
  const events = [event(0,-1,'request',task.title), event(4,0,'plan','核对列表状态，验证筛选结果。')];
  if (solo) events.push(event(21,0,'activity','读取 src/list/Filter.tsx'), event(58,-2,'gate','需要人工确认'));
  else events.push(event(9,0,'handoff','请核对状态字段与筛选项的映射。',1), event(13,0,'handoff','请用同一组数据复现筛选问题。',2),
    event(21,1,'activity','读取 src/list/Filter.tsx'), event(28,2,'activity','执行筛选用例'),
    event(35,0,'activity','检查筛选参数与复现结果'), event(42,1,'handoff','选项里有「发布失败」，请求里漏传了对应状态。',0),
    event(42,2,'handoff','已复现。预期只显示失败项，实际混入了发布成功的记录。',0));
  let denied = false;
  await page.route('**/rd-api/api/**', route => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice('/rd-api/api/'.length);
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === 'overview') return json({ projects: [{ id: 'p1', name: '示例工作台' }], employees,
      inbox: [], active: [task], recent: [], sessions: { active: [task], inbox: [], recent: [] }, errors: [], triggers: [] });
    if (path === 'chats') return json({ chats: [] });
    if (path === 'sessions/job') return json(session);
    if (path === 'sessions/job/team-timeline') {
      const work = url.searchParams.get('view') === 'work';
      if (denied && work) return route.fulfill({ status: 403, json: {} });
      const cursor = events.findIndex(e => e.id === url.searchParams.get('after'));
      return json({ rootTaskId: 'job', items: events.slice(cursor + 1).filter(e => work || e.kind !== 'activity') });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/g/job?shell=3');
  await page.getByRole('button', { name: '协作现场' }).click();
  const room = page.getByRole('dialog', { name: '协作现场' });
  await expect(room).toBeVisible();
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  return { room, advance: () => { events.push(event(65,1,'activity','写入 src/list/Filter.tsx')); return refresh(); },
    deny: () => { denied = true; return refresh(); } };
}

test('从任务页切换主题后，协作现场和事件详情沿用同一套背景和文字颜色', async ({page}) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const { room } = await scene(page);
  const nav = page.getByRole('complementary', { name: '工作台导航' });
  const panel = page.locator('main').first();
  for (const theme of ['light', 'dark'] as const) {
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(room).toHaveCSS('color-scheme', theme);
    await expect(room).toHaveCSS('color', await panel.evaluate(el => getComputedStyle(el).color));
    await room.getByRole('button', { name: '详情', exact: true }).click();
    const details = page.getByRole('dialog', { name: '事件详情' });
    await expect(details).toHaveCSS('background-color', await panel.evaluate(el => getComputedStyle(el).backgroundColor));
    await page.keyboard.press('Escape');
    await checkWorkspaceAccess(page, '协作现场 · ' + theme);
    await room.getByRole('button', { name: '关闭协作现场' }).click();
    if (theme === 'light') {
      await nav.getByRole('button', { name: '切换深浅模式' }).click();
      await page.getByRole('button', { name: '协作现场', exact: true }).click();
    }
  }
});

test('协作现场按实际交接回放，增量到达后可回到实时，撤权即清空', async ({page}) => {
  const { room, advance, deny } = await scene(page);
  await expect(room.getByText('9 条事件')).toBeVisible();
  await expect(room.getByText('小测 → 小研').first()).toBeVisible();
  // Both reports reached the lead in the same second. Each must remain independently selectable.
  await room.getByRole('button', { name: '小研 · 事件 8', exact: true }).click();
  await expect(room.getByRole('slider')).toHaveValue('7');
  await expect(room.getByText('分工完成', { exact: true })).toHaveCount(0);
  await expect(room.getByText('已复现。', { exact: false })).toHaveCount(0);
  await room.getByRole('button', { name: '小研 · 事件 9', exact: true }).click();
  await expect(room.getByRole('slider')).toHaveValue('8');
  await room.getByRole('button', { name: '实时', exact: true }).click();
  await expect(room.getByText('分工完成', { exact: true })).toBeVisible();
  await checkWorkspaceAccess(page, '协作现场');
  await room.getByRole('button', { name: '分工', exact: true }).click();
  await expect(room.getByRole('complementary').getByText('等待 T1、T2')).toBeVisible();
  await room.getByRole('button', { name: /小羽\s*界面开发/ }).click();
  await expect(room.getByText('3 条相关事件')).toBeVisible();
  await room.getByRole('button', { name: '详情', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '事件详情' })).toContainText('请求里漏传');
  await page.keyboard.press('Escape');
  await room.getByRole('button', { name: '上一条事件' }).click();
  await expect(room.getByText('事件回放', { exact: true })).toBeVisible();
  await advance();
  await expect(room.getByText('回到实时 · +2')).toBeVisible();
  await expect(room.getByText('写入 src/list/Filter.tsx')).toHaveCount(0);
  await room.getByText('回到实时 · +2').click();
  await expect(room.getByText('写入 src/list/Filter.tsx').first()).toBeVisible();
  await room.getByRole('button', { name: '播放事件' }).click();
  await expect(room.getByRole('button', { name: '暂停回放' })).toBeVisible();
  await room.getByRole('button', { name: '暂停回放' }).click();
  await room.getByRole('button', { name: '实时', exact: true }).click();
  await deny();
  await expect(room.getByRole('alert')).toContainText('读取失败');
  await expect(room.getByText('写入 src/list/Filter.tsx')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(room).toHaveCount(0);
  await expect(page.getByRole('button', { name: '协作现场' })).toBeFocused();
});

test('窄屏独立任务只显示实际员工，解散的群不占用侧栏，直接链接保留记录', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { room } = await scene(page, true);
  await expect(room.getByText('4 条事件')).toBeVisible();
  await expect(room.getByText('独立执行')).toBeVisible();
  await expect(room.getByText('等待审批', { exact: true })).toBeVisible();
  await expect(room.getByText('小审')).toHaveCount(0);
  expect(await room.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await room.getByRole('button', { name: '关闭协作现场' }).click();
  await page.setViewportSize({ width: 1400, height: 860 });
  await expect(page.getByRole('heading', { name: /修复 Agent/ })).toBeVisible();
  await expect(page.getByRole('complementary', { name: '工作台导航' }).getByText(/修复 Agent/)).toHaveCount(0);
});
