import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { sessionView } from './fixtures/v3';

const staff = { id: 'e1', name: '小研', state: 'ready', projectIds: ['north'], color: '#3554f5', templateName: '全栈研发' };
const project = { id: 'north', name: '费用中心' };
const second = { id: 'south', name: '发票中心' };
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
function card(id: string, title: string, state: string, extra: Record<string, unknown> = {}) {
  return { id, publicNumber: 'T-' + id, projectId: project.id, employeeId: staff.id, employeeName: staff.name, employee: staff,
    title, state, waitReason: null, updatedAt: ago(10), sourceKind: 'task_card', target: null, ...extra };
}

const incident = card('2054', '排查：发票导出重试没反应', 'running', { sourceKind: 'api', target: { type: 'alert', systemId: 'grafana', externalId: 'A-1' } });
const fromGroup = card('2053', '发票明细按开票日期筛选导出', 'review', { sourceKind: 'im_wps' });
const request = card('2048', '十万行账单异步导出', 'done', { updatedAt: ago(60) });
const stale = card('1990', '上个月的需求', 'done', { updatedAt: ago(60 * 24 * 10) });
const duty = card('2050', '每日 CI 失败巡检', 'verifying', { sourceKind: 'schedule', triggerName: 'CI 失败巡检' });
const elsewhere = { ...card('3001', '发票中心的需求', 'running'), projectId: second.id };

type Options = { sessions: unknown[]; meetings?: boolean; notes?: unknown[]; manageable?: string[]; preview?: boolean };
async function openHome(page: Page, options: Options) {
  const writes: string[] = [];
  await page.route('**/rd-api/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') writes.push(request.method() + ' ' + path);
    if (path.endsWith('/overview')) return route.fulfill({ json: {
      projects: [project, second], employees: [staff], manageableProjectIds: options.manageable ?? [project.id],
      sessions: { inbox: [], active: options.sessions.filter(item => (item as { state: string }).state !== 'done'),
        recent: options.sessions.filter(item => (item as { state: string }).state === 'done') },
      inbox: [], active: [], recent: [], triggers: [], ...(options.preview ? { preview: { readOnly: true } } : {}),
    } });
    if (path.endsWith('/collaboration')) return route.fulfill({ json: { meetings: options.meetings ?? false, groups: false, speech: false, simulated: true } });
    if (path.endsWith('/meetings')) return route.fulfill({ json: { notes: options.notes ?? [] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3?shell=3');
  const board = page.getByRole('region', { name: '研发场景' });
  await expect(board).toBeVisible({ timeout: 5000 });
  return { board, writes };
}

test('首页按线上问题、群里的请求、日常需求和值守组织当前项目的工作', async ({ page }) => {
  const { board, writes } = await openHome(page, { sessions: [incident, fromGroup, request, stale, duty, elsewhere] });
  const incidents = board.getByRole('region', { name: '线上问题' });
  await expect(incidents).toContainText(incident.title);
  await expect(incidents).toContainText('告警');
  await expect(incidents.getByRole('link', { name: incident.title })).toHaveAttribute('href', '#/v3/g/2054');
  const chats = board.getByRole('region', { name: '群里的请求' });
  await expect(chats).toContainText(fromGroup.title);
  await expect(chats).toContainText('WPS 群');
  const requests = board.getByRole('region', { name: '日常需求' });
  // Finished work opens the replay; work older than 7 days stays out of the board.
  await expect(requests.getByRole('link', { name: request.title })).toHaveAttribute('href', '#/v3/brief/2048');
  await expect(requests).not.toContainText(stale.title);
  await expect(requests.getByLabel(/日常需求：进行中 0，近 7 天完成 1/)).toBeVisible();
  const routine = board.getByRole('region', { name: '值守与提议' });
  await expect(routine).toContainText('CI 失败巡检');
  await expect(board).not.toContainText(elsewhere.title);
  // Meetings stay hidden until the deployment enables them.
  await expect(board.getByRole('region', { name: '会议' })).toHaveCount(0);
  expect((await new AxeBuilder({ page }).include('.scenario-board').analyze()).violations).toEqual([]);
  await page.getByRole('combobox', { name: '新对话关联项目' }).selectOption('south');
  await expect(board.getByRole('region', { name: '日常需求' })).toContainText(elsewhere.title);
  await expect(board).not.toContainText(incident.title);
  expect(writes).toEqual([]);
});

test('空场景说明工作怎么进来并给出接入入口；会议显示纪要里的待办', async ({ page }) => {
  const note = { id: 'n1', projectId: project.id, title: '周三需求评审', text: '决定先做导出', createdAt: ago(30), simulated: true,
    summary: { discussion: ['导出超时'], decisions: ['先做异步导出'], todos: ['王磊跟进导出', '补测试'], candidates: ['异步导出'] } };
  const { board } = await openHome(page, { sessions: [], meetings: true, notes: [note] });
  const incidents = board.getByRole('region', { name: '线上问题' });
  await expect(incidents).toContainText('接入告警后');
  await expect(incidents.getByRole('link', { name: '接入告警' })).toHaveAttribute('href', '#/v3/admin/project/north/duties');
  await expect(board.getByRole('region', { name: '群里的请求' }).getByRole('link', { name: '绑定 WPS 群' })).toHaveAttribute('href', '#/v3/admin/project/north/links');
  const meetings = board.getByRole('region', { name: '会议' });
  await expect(meetings).toContainText('周三需求评审');
  await expect(meetings).toContainText('决定 1 · 待办 2 · 可转任务 1');
  await expect(meetings.getByRole('link', { name: '周三需求评审' })).toHaveAttribute('href', '#/v3/meetings/north');
});

test('只读预览说明工作怎么进来，但不给接入入口', async ({ page }) => {
  const { board, writes } = await openHome(page, { sessions: [], preview: true });
  await expect(board.getByRole('region', { name: '线上问题' })).toContainText('接入告警后');
  await expect(board.getByRole('link', { name: /接入告警|绑定 WPS 群|设置值守/ })).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('任务群页头标出来自 WPS 群的任务', async ({ page }) => {
  await openHome(page, { sessions: [fromGroup] });
  const base = sessionView();
  await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({ json: {
    ...base, task: { ...base.task, projectName: project.name }, session: { ...base.session, sourceKind: 'im_wps', triggerName: null },
  } }));
  await page.route('**/rd-api/api/sessions/tsk_1/team-timeline*', route => route.fulfill({ json: { items: [] } }));
  await page.goto('/#/v3/g/tsk_1');
  await expect(page.locator('.task-path')).toContainText('群里的请求 · WPS 群');
});

test('告警排查的回放给出相关变更，并能复制只整理报告内容的复盘草稿', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const sha = 'a'.repeat(40);
  await page.route('**/rd-api/api/**', route => {
    const path = new URL(route.request().url()).pathname.split('/').at(-1);
    if (path === 'overview') return route.fulfill({ json: { projects: [project], employees: [staff], active: [], recent: [], inbox: [], triggers: [] } });
    if (path === 'chats') return route.fulfill({ json: { chats: [] } });
    if (path === 'tsk_alert') return route.fulfill({ json: {
      task: { id: 'tsk_alert', publicNumber: 'T-2054', projectId: project.id, projectName: project.name, title: '排查：发票导出重试没反应',
        employeeName: staff.name, workKind: 'analysis', state: 'done', deliveryVersion: 1, target: { type: 'alert', externalId: 'A-1', systemId: 'grafana' } },
      deliveries: [{ kind: 'report', version: 1, status: 'accepted', reportHash: 'r1', report: {
        conclusion: '重试复用原任务但没有刷新下载签名', recommendation: '重试时重新签发签名', confidence: 'medium', unreadSystems: [], notRuledOut: ['队列积压'],
        claims: [
          { status: 'confirmed', text: '签名 15 分钟后过期', evidence: [{ type: 'change', ref: '!42' }, { type: 'code', path: 'src/retry.ts', startLine: 3, endLine: 3, sha }] },
          { status: 'unconfirmed', text: '影响约 30% 的失败任务', evidence: [] },
        ] } }],
      session: { sandboxes: [], gates: [], sourceKind: 'api' }, timeline: [],
    } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/brief/tsk_alert?shell=3');
  await page.getByRole('navigation', { name: '工作阶段' }).getByRole('button', { name: '交付成果' }).click();
  await expect(page.getByText('排查结论')).toBeVisible();
  await expect(page.locator('.analysis-incident')).toContainText('告警 A-1 · 系统 grafana');
  await expect(page.getByRole('list', { name: '相关变更' })).toContainText('!42');
  await page.getByRole('button', { name: '复制复盘草稿' }).click();
  await expect(page.getByText('已复制，发布前请负责人核对')).toBeVisible();
  const draft = await page.evaluate(() => navigator.clipboard.readText());
  expect(draft).toContain('# 复盘草稿：排查：发票导出重试没反应');
  expect(draft).toContain('- 签名 15 分钟后过期（证据：变更 !42；src/retry.ts:3@aaaaaaaa）');
  expect(draft.slice(draft.indexOf('## 待核实'))).toContain('影响约 30%');
});

test('新建告警职责只能做只读排查，保存后只显示一次入站地址和令牌', async ({ page }) => {
  const created: Array<Record<string, unknown>> = [];
  const analyst = { ...staff, id: 'e2', name: '阿观', skills: ['observe'], projectIds: ['prj_demo'] };
  const coder = { ...staff, id: 'e3', name: '阿程', skills: ['code', 'review'], projectIds: ['prj_demo'] };
  await page.route('**/rd-api/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path.endsWith('/triggers') && request.method() === 'POST') {
      created.push(request.postDataJSON() as Record<string, unknown>);
      return route.fulfill({ status: 201, json: { trigger: { id: 'trg_alert', name: '支付告警', kind: 'alert', version: 1 }, apiToken: 'tok-once' } });
    }
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [{ id: 'prj_demo', name: '费用中心' }], employees: [coder, analyst], manageableProjectIds: ['prj_demo'],
      sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/duties')) return route.fulfill({ json: { duties: [] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/duties?shell=0');
  await page.getByTestId('duty-new-open').click();
  const dialog = page.getByTestId('duty-dialog');
  await dialog.getByLabel('职责名称').fill('支付告警');
  await dialog.getByLabel('触发类型').selectOption('alert');
  await expect(dialog.getByLabel('工作类型')).toBeDisabled();
  await expect(dialog.getByLabel('工作类型')).toHaveValue('analysis');
  await expect(dialog.getByLabel('工作类型').locator('option[value="code"]')).toHaveCount(0);
  await expect(dialog).toContainText('修复需要另行确认');
  // 告警必须直接排查，只能交给能读取监控的员工。
  await expect(dialog.getByLabel('执行模式')).toBeDisabled();
  await expect(dialog.getByLabel('执行模式').locator('option[value="propose"]')).toHaveCount(0);
  await expect(dialog.getByLabel('负责员工').locator('option')).toHaveText(['阿观']);
  await dialog.getByTestId('duty-dialog-submit').click();
  const issued = page.getByTestId('duty-issued');
  await expect(issued.getByLabel('入站地址')).toHaveValue(/\/rd-api\/api\/v1\/inbound\/trg_alert$/);
  await expect(issued.getByLabel(/令牌/)).toHaveValue('tok-once');
  expect(created[0]).toMatchObject({ spec: { kind: 'alert' }, taskKind: 'review', workKind: 'analysis', mode: 'act' });
  await issued.getByRole('button', { name: '我已保存' }).click();
  await expect(page.getByTestId('duty-issued')).toHaveCount(0);
});

test('员工工作记录按场景列出完成和接手的数量，没有工作的场景不显示', async ({ page }) => {
  await page.route('**/rd-api/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [project], employees: [{ ...staff, canChat: true }],
      sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/employees/e1/stats')) return route.fulfill({ json: {
      windowDays: 30, total: 4, completed: 3, completionRate: 0.75, leadTimeMedianMs: null, failureReasons: [], daily: [0, 0, 0, 0, 0, 0, 0],
      parallelShare: null, queue: [], evolution: [], onboarding: null, evaluations: { average: null, items: [] },
      trial: { required: 5, finished: 5, state: 'ready', firstPassRate: 1, averageReworkRounds: 0, verificationPassRate: 1, outOfScopeCount: 0, rejectReasons: [] },
      recent: [{ taskId: 't1', publicNumber: 'T-1', title: '十万行账单异步导出', outcome: 'accepted', at: ago(30) }],
      scenarios: { incident: { total: 2, completed: 2 }, chat: { total: 0, completed: 0 }, request: { total: 2, completed: 1 }, routine: { total: 0, completed: 0 } },
    } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/dm/e1?shell=3');
  const row = page.getByRole('list', { name: '按场景的工作量' }).first();
  await expect(row).toContainText('线上问题2 / 2');
  await expect(row).toContainText('日常需求1 / 2');
  await expect(row).not.toContainText('群里的请求');
  await expect(row).not.toContainText('值守与提议');
});

test('工作台定时刷新时，正在填写的值守表单不会被清空', async ({ page }) => {
  let overviews = 0;
  await page.route('**/rd-api/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/overview')) {
      overviews += 1;
      return route.fulfill({ json: { projects: [{ id: 'prj_demo', name: '费用中心' }], employees: [{ ...staff, projectIds: ['prj_demo'] }],
        manageableProjectIds: ['prj_demo'], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    }
    if (path.endsWith('/duties')) return route.fulfill({ json: { duties: [] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/admin/project/prj_demo/duties?shell=3');
  await page.getByRole('button', { name: '新建值守' }).click();
  const dialog = page.getByTestId('duty-dialog');
  await dialog.getByLabel('职责名称').fill('支付告警排查');
  await dialog.getByLabel('触发类型').selectOption('alert');
  const before = overviews;
  await expect.poll(() => overviews, { timeout: 20_000 }).toBeGreaterThan(before);
  await expect(dialog.getByLabel('职责名称')).toHaveValue('支付告警排查');
  await expect(dialog.getByLabel('触发类型')).toHaveValue('alert');
});

test('没有登记监控和日志的项目，告警职责也可以交给能交只读报告的评审员工', async ({ page }) => {
  const reviewer = { ...staff, id: 'e4', name: '阿审', skills: ['review'], projectIds: ['prj_demo'] };
  const coder = { ...staff, id: 'e5', name: '阿码', skills: ['code'], projectIds: ['prj_demo'] };
  await page.route('**/rd-api/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/projects/prj_demo/systems')) return route.fulfill({ json: { systems: [] } });
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [{ id: 'prj_demo', name: '费用中心' }], employees: [coder, reviewer], manageableProjectIds: ['prj_demo'],
      sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/duties')) return route.fulfill({ json: { duties: [] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/duties?shell=0');
  await page.getByTestId('duty-new-open').click();
  const dialog = page.getByTestId('duty-dialog');
  await dialog.getByLabel('触发类型').selectOption('alert');
  await expect(dialog.getByLabel('负责员工').locator('option')).toHaveText(['阿审']);
});

test('打开只提议的旧告警职责时改为直接排查，保存时提交直接排查', async ({ page }) => {
  const updates: Array<Record<string, unknown>> = [];
  const legacy = { id: 'trg_old', name: '支付告警', kind: 'alert', spec: { kind: 'alert' }, goalTemplate: '排查：{{text}}', workKind: 'analysis', mode: 'propose',
    duty: true, state: 'paused', stateReason: null, employeeId: 'e1', employeeName: staff.name, projectId: 'prj_demo', projectName: '费用中心',
    dailyLimit: 10, maxConcurrency: 2, consecutiveFailureLimit: 3, consecutiveFailures: 0, todayCount: 0, nextRunAt: null, lastRun: null, version: 3 };
  await page.route('**/rd-api/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path.endsWith('/triggers/trg_old/config')) {
      updates.push(request.postDataJSON() as Record<string, unknown>);
      return route.fulfill({ json: { trigger: { ...legacy, mode: 'act', version: 4 } } });
    }
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [{ id: 'prj_demo', name: '费用中心' }], employees: [{ ...staff, projectIds: ['prj_demo'] }],
      manageableProjectIds: ['prj_demo'], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/duties')) return route.fulfill({ json: { duties: [legacy] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/duties?shell=0');
  await page.getByTestId('duty-edit-trg_old').click();
  const dialog = page.getByTestId('duty-dialog');
  await expect(dialog.getByLabel('执行模式')).toHaveValue('act');
  await expect(dialog).toContainText('告警职责不再支持只提议，保存后改为直接排查');
  await dialog.getByLabel('职责名称').fill('支付超时告警');
  await dialog.getByTestId('duty-dialog-submit').click();
  await expect.poll(() => updates.length).toBe(1);
  expect(updates[0]).toMatchObject({ name: '支付超时告警', mode: 'act', workKind: 'analysis', expectedVersion: 3 });
});

test('没有令牌的旧告警职责可以在编辑时签发令牌，令牌就地显示且保留未保存的修改', async ({ page }) => {
  const rotations: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const legacy = { id: 'trg_old', name: '支付告警', kind: 'alert', hasInboundToken: false, spec: { kind: 'alert' }, goalTemplate: '排查：{{text}}', workKind: 'analysis', mode: 'act',
    duty: true, state: 'paused', stateReason: null, employeeId: 'e1', employeeName: staff.name, projectId: 'prj_demo', projectName: '费用中心',
    dailyLimit: 10, maxConcurrency: 2, consecutiveFailureLimit: 3, consecutiveFailures: 0, todayCount: 0, nextRunAt: null, lastRun: null, version: 5 };
  await page.route('**/rd-api/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path.endsWith('/triggers/trg_old/token')) {
      rotations.push(request.postDataJSON() as Record<string, unknown>);
      return route.fulfill({ json: { trigger: { ...legacy, hasInboundToken: true, version: 6 }, apiToken: 'tok-new' } });
    }
    if (path.endsWith('/triggers/trg_old/config')) {
      updates.push(request.postDataJSON() as Record<string, unknown>);
      return route.fulfill({ json: { trigger: { ...legacy, version: 7 } } });
    }
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [{ id: 'prj_demo', name: '费用中心' }], employees: [{ ...staff, projectIds: ['prj_demo'] }],
      manageableProjectIds: ['prj_demo'], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/duties')) return route.fulfill({ json: { duties: [legacy] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/duties?shell=0');
  await page.getByTestId('duty-edit-trg_old').click();
  const dialog = page.getByTestId('duty-dialog');
  await dialog.getByLabel('职责名称').fill('支付超时告警');
  const token = page.getByTestId('duty-token');
  await expect(token).toContainText('还没有入站令牌');
  await token.getByTestId('duty-token-issue').click();
  await expect(token.getByLabel('新令牌')).toHaveValue('tok-new');
  await expect(token.getByLabel('入站地址')).toHaveValue(/\/api\/v1\/inbound\/trg_old$/);
  expect(rotations).toEqual([{ expectedVersion: 5 }]);
  // 未保存的修改还在，保存时用签发后的新版本。
  await expect(dialog.getByLabel('职责名称')).toHaveValue('支付超时告警');
  await dialog.getByTestId('duty-dialog-submit').click();
  await expect.poll(() => updates.length).toBe(1);
  expect(updates[0]).toMatchObject({ name: '支付超时告警', expectedVersion: 6 });
});

test('换发令牌后不改任何配置直接保存，不提交配置更新，已启用的自动改代码职责不会被暂停', async ({ page }) => {
  const writes: string[] = [];
  const coding = { id: 'trg_fix', name: '自动修复', kind: 'api', hasInboundToken: true, spec: { kind: 'api' }, goalTemplate: '修复：{{text}}', workKind: 'code', mode: 'act',
    duty: true, state: 'enabled', stateReason: null, employeeId: 'e1', employeeName: staff.name, projectId: 'prj_demo', projectName: '费用中心',
    dailyLimit: 10, maxConcurrency: 2, consecutiveFailureLimit: 3, consecutiveFailures: 0, todayCount: 0, nextRunAt: null, lastRun: null, version: 8 };
  await page.route('**/rd-api/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') writes.push(path);
    if (path.endsWith('/triggers/trg_fix/token')) return route.fulfill({ json: { trigger: { ...coding, version: 9 }, apiToken: 'tok-rotated' } });
    if (path.endsWith('/triggers/trg_fix/config')) return route.fulfill({ json: { trigger: { ...coding, state: 'paused', version: 10 } } });
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [{ id: 'prj_demo', name: '费用中心' }], employees: [{ ...staff, projectIds: ['prj_demo'] }],
      manageableProjectIds: ['prj_demo'], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/duties')) return route.fulfill({ json: { duties: [coding] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/duties?shell=0');
  await page.getByTestId('duty-edit-trg_fix').click();
  await page.getByTestId('duty-token').getByTestId('duty-token-issue').click();
  await expect(page.getByTestId('duty-token').getByLabel('新令牌')).toHaveValue('tok-rotated');
  await page.getByTestId('duty-dialog').getByTestId('duty-dialog-submit').click();
  await expect(page.getByTestId('duty-dialog')).toHaveCount(0);
  expect(writes.filter(path => path.endsWith('/config'))).toEqual([]);
  expect(writes.filter(path => path.endsWith('/token'))).toHaveLength(1);
});

test('没有工作类型的旧编码职责按编码显示；签发令牌在途时不能保存或关闭', async ({ page }) => {
  const writes: string[] = [];
  let release: (() => void) | undefined;
  const legacy = { id: 'trg_legacy', name: '旧自动修复', kind: 'api', hasInboundToken: true, taskKind: 'coding', spec: { kind: 'api' }, goalTemplate: '修复：{{text}}', workKind: null, mode: 'act',
    duty: true, state: 'enabled', stateReason: null, employeeId: 'e1', employeeName: staff.name, projectId: 'prj_demo', projectName: '费用中心',
    dailyLimit: 10, maxConcurrency: 2, consecutiveFailureLimit: 3, consecutiveFailures: 0, todayCount: 0, nextRunAt: null, lastRun: null, version: 2 };
  await page.route('**/rd-api/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') writes.push(path);
    if (path.endsWith('/triggers/trg_legacy/token')) {
      await new Promise<void>(resolve => { release = resolve; });
      return route.fulfill({ json: { trigger: { ...legacy, version: 3 }, apiToken: 'tok-slow' } });
    }
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [{ id: 'prj_demo', name: '费用中心' }], employees: [{ ...staff, projectIds: ['prj_demo'] }],
      manageableProjectIds: ['prj_demo'], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/duties')) return route.fulfill({ json: { duties: [legacy] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/duties?shell=0');
  await page.getByTestId('duty-edit-trg_legacy').click();
  const dialog = page.getByTestId('duty-dialog');
  await expect(dialog.getByLabel('工作类型')).toHaveValue('code');
  await page.getByTestId('duty-token').getByTestId('duty-token-issue').click();
  await expect.poll(() => writes.filter(path => path.endsWith('/token')).length).toBe(1);
  await expect(dialog.getByTestId('duty-dialog-submit')).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeDisabled();
  release?.();
  await expect(page.getByTestId('duty-token').getByLabel('新令牌')).toHaveValue('tok-slow');
  await dialog.getByTestId('duty-dialog-submit').click();
  await expect(page.getByTestId('duty-dialog')).toHaveCount(0);
  expect(writes.filter(path => path.endsWith('/config'))).toEqual([]);
});

test('改过配置而暂停的自动改代码职责，在工作台恢复时带上确认', async ({ page }) => {
  const states: Array<Record<string, unknown>> = [];
  const coding = { id: 'trg_code', name: '自动修复', kind: 'api', hasInboundToken: true, taskKind: 'coding', spec: { kind: 'api' }, goalTemplate: '修复：{{text}}', workKind: 'code', mode: 'act',
    duty: true, state: 'paused', stateReason: 'needs_reconfirm', employeeId: 'e1', employeeName: staff.name, projectId: 'prj_demo', projectName: '费用中心',
    dailyLimit: 10, maxConcurrency: 2, consecutiveFailureLimit: 3, consecutiveFailures: 0, todayCount: 0, nextRunAt: null, lastRun: null, version: 4 };
  const review = { ...coding, id: 'trg_review', name: '自动评审', taskKind: 'review', workKind: 'review' };
  await page.route('**/rd-api/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path.endsWith('/state')) {
      const trigger = [coding, review].find(duty => path === '/rd-api/api/triggers/' + duty.id + '/state');
      if (!trigger) return route.fulfill({ status: 404, json: {} });
      states.push({ path, ...(request.postDataJSON() as Record<string, unknown>) });
      trigger.state = 'enabled';
      trigger.version++;
      return route.fulfill({ json: { trigger } });
    }
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [{ id: 'prj_demo', name: '费用中心' }], employees: [{ ...staff, projectIds: ['prj_demo'] }],
      manageableProjectIds: ['prj_demo'], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/duties')) return route.fulfill({ json: { duties: [coding, review] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/duties?shell=0');
  await page.getByTestId('duty-toggle-trg_code').click();
  await expect.poll(() => states.length).toBe(1);
  expect(states[0]).toMatchObject({ path: '/rd-api/api/triggers/trg_code/state', event: 'resume', expectedVersion: 4, acknowledgeCodingAutonomy: true });
  // Request arrival can precede the list refresh that temporarily disables both buttons.
  await expect(page.getByTestId('duty-toggle-trg_code')).toHaveText('暂停');
  await page.getByTestId('duty-toggle-trg_review').click();
  await expect(page.getByTestId('duty-toggle-trg_review')).toHaveText('暂停');
  expect(states).toHaveLength(2);
  expect(states[1]).toMatchObject({ path:'/rd-api/api/triggers/trg_review/state',event:'resume',expectedVersion:4 });
  expect(states[1]).not.toHaveProperty('acknowledgeCodingAutonomy');
});

const statsBody = { windowDays: 30, total: 0, completed: 0, completionRate: null, leadTimeMedianMs: null, failureReasons: [], daily: [0, 0, 0, 0, 0, 0, 0], recent: [],
  parallelShare: null, queue: [], evolution: [], onboarding: null, evaluations: { average: null, items: [] },
  trial: { required: 5, finished: 0, state: 'collecting', firstPassRate: null, averageReworkRounds: null, verificationPassRate: null, outOfScopeCount: 0, rejectReasons: [] } };

test('回放顶部的“需要你”条说明现在要不要你出手，并给出开工带上的经验', async ({ page }) => {
  let state: Record<string, unknown> = { state: 'review', deliveryVersion: 2 };
  let handling: Record<string, unknown> | undefined;
  await page.route('**/rd-api/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [project], employees: [staff], active: [], recent: [], inbox: [], triggers: [] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    if (path.endsWith('/sessions/tsk_need')) return route.fulfill({ json: {
      task: { id: 'tsk_need', publicNumber: 'T-2048', projectId: project.id, projectName: project.name, title: '十万行账单异步导出', employeeId: staff.id,
        employeeName: staff.name, workKind: 'code', state: 'review', deliveryVersion: 2, waitReason: null, ...state },
      ...(handling ? { handling } : {}), plan: null, questions: [], deliveries: [], evidence: null, report: null, mr: null,
      timeline: [{ eventId: 1, type: 'timeline.step', summary: '正在补齐测试', at: ago(1) }],
      session: { sandboxes: [], gates: [{ id: 'g1', ruleId: 'dependency_change', state: 'pending', action: { kind: 'write_paths', paths: ['package.json'] },
        summary: { ruleIds: ['dependency_change'], what: '升级 xlsx 依赖', why: '匹配规则', scope: ['package.json'], consequence: '未批准前不会执行' } }],
        sourceKind: 'task_card', memories: [{ id: 'm1', revision: 2, scope: 'project', text: '导出类任务要有幂等键' }],
        memoryTrails: [{ memoryId: 'm1', revision: 2, source: { taskId: 'tsk_old', publicNumber: 'T-2019', title: '导出幂等' }, recent: [] }] },
    } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/brief/tsk_need?shell=3');
  const need = page.getByRole('region', { name: '需要你' });
  await expect(need).toContainText('需要你验收第 2 版');
  await expect(need.getByRole('link', { name: '去验收' })).toHaveAttribute('href', '#/v3/g/tsk_need');
  const used = page.locator('.brief-panel', { hasText: '开工带上的经验' });
  await expect(used).toContainText('导出类任务要有幂等键');
  await expect(used.getByRole('link', { name: 'T-2019' })).toHaveAttribute('href', '#/v3/brief/tsk_old');
  expect((await new AxeBuilder({ page }).include('.brief-need').analyze()).violations).toEqual([]);
  // 别人才能处理的审批：说明由谁处理，不给自己一个处理入口。
  state = { state: 'waiting', waitReason: 'gate' };
  handling = { kind: 'gate', since: ago(30), actionableByMe: false, handlers: [{ userId: 'u2', displayName: '沈工', role: 'approver' }], reason: 'initiator_cannot_approve' };
  await page.reload();
  await expect(need).toContainText('等待审批');
  await expect(need).toContainText('升级 xlsx 依赖');
  await expect(need).toContainText('由 沈工 处理 · 发起人不能批准自己的高风险操作');
  await expect(need.getByRole('link')).toHaveCount(0);
  // 进行中：没有需要你的事，可以去看实时进展。
  state = { state: 'running' }; handling = undefined;
  await page.reload();
  await expect(need).toContainText('任务在进行中，暂时不用你处理');
  await expect(need).toContainText('正在补齐测试');
  await need.getByRole('button', { name: '看实时进展' }).click();
  await expect(page.locator('.brief-panel', { hasText: '实时进展' })).toBeVisible();
});

test('员工页主区可以切到经验库和成长，经验标出带入次数和来源任务', async ({ page }) => {
  const counts = { total: 5, completed: 3, selected: 4, executed: 2, verified: 1, reviewed: 5, firstPassed: 2,
    firstPassRate: 0.4, rejected: 3, sameCause: 1, unrelated: 1, unknown: 1, unlinked: 0 };
  const growthEvidence = { ...counts, windowDays: 30, byProject: [{ projectId: project.id, projectName: project.name, ...counts }] };
  const metricWindows: string[] = [];
  const selection = { employeeId: staff.id, windowDays: 30 };
  const memory = (id: string, text: string, extra: Record<string, unknown>) => ({ id, text, state: 'active', revision: 1, version: 1,
    source: { kind: 'session_summary', sessionId: 'tsk_src' }, createdAt: ago(600), updatedAt: ago(600), useCount: 0, lastUsedAt: null, ...extra });
  await page.route('**/rd-api/api/**', route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [project], employees: [{ ...staff, canChat: true }],
      sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/employees/e1/stats')) return route.fulfill({ json: { ...statsBody, growthEvidence } });
    if (path.endsWith('/metrics')) {
      metricWindows.push(url.searchParams.get('days') ?? '');
      return route.fulfill({ status: 404, json: {} });
    }
    if (path.endsWith('/memories')) expect(url.searchParams.get('selectionEmployeeId')).toBe(staff.id);
    if (path.endsWith('/memories') && url.searchParams.get('scope') === 'employee') return route.fulfill({ json: { selection, memories: [memory('p1', '交付说明先写结论', { scope: 'employee', scopeRef: 'e1' })] } });
    if (path.endsWith('/memories') && url.searchParams.get('scope') === 'project') return route.fulfill({ json: { selection, memories: [
      memory('c1', '导出类任务要有幂等键', { scope: 'project', scopeRef: project.id, useCount: 6, lastUsedAt: ago(120) }),
      memory('c2', '金额一律用整数分', { scope: 'project', scopeRef: project.id, state: 'proposed' }),
    ] } });
    if (path.endsWith('/skill-proposals')) return route.fulfill({ json: { version: 3, revision: 2, proposals: [], canRollback: false } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/dm/e1?shell=3');
  const tabs = page.getByRole('tablist', { name: '员工页' });
  await tabs.getByRole('tab', { name: '经验' }).click();
  const library = page.getByRole('region', { name: '经验库' }).last();
  await expect(library).toContainText('项目约定');
  await expect(library.locator('article', { hasText: '导出类任务要有幂等键' })).toContainText('近 30 天，6 项主任务附带了这条经验');
  await expect(library.locator('article', { hasText: '导出类任务要有幂等键' })).toContainText('最近一次在 2 小时前');
  await expect(library.locator('article', { hasText: '金额一律用整数分' })).toContainText('待确认');
  await expect(library.locator('article', { hasText: '交付说明先写结论' }).getByRole('link', { name: '查看来源任务' })).toHaveAttribute('href', '#/v3/brief/tsk_src');
  await expect(page.getByPlaceholder(/单独聊/)).toHaveCount(0);
  await tabs.getByRole('tab', { name: '成长' }).click();
  await expect(page.getByText('能力画像')).toBeVisible();
  const evidence = page.getByRole('region', { name: '成长证据' }).first();
  await expect(evidence).toContainText('近 30 天新建的 5 项主任务');
  await expect(evidence).toContainText('同一原因 1 · 其他原因 1 · 待确认 1');
  await evidence.getByText('按项目查看').click();
  await expect(evidence).toContainText('费用中心');
  await expect(evidence).toContainText('附带经验 4 · 用过工具 2 · 独立验证通过 1 · 已审阅 5');
  expect(metricWindows).toContain('30');
  await expect(page.getByText('还没有改进建议')).toBeVisible();
  await expect(page.getByText('员工配置 · 第 2 版')).toBeVisible();
  await tabs.getByRole('tab', { name: '对话' }).click();
  await expect(page.getByPlaceholder(/单独聊/)).toBeVisible();
});

test('有等本人确认的交接时，回放先提示确认接手，确认后刷新', async ({ page }) => {
  const decisions: Array<Record<string, unknown>> = [];
  let accepted = false;
  const handoff = (canAccept: boolean) => ({ responsible: { userId: 'u1', displayName: '林岚' }, canDraft: false, candidates: [], handoffs: [{
    id: '11111111-1111-4111-8111-111111111111', sender: { userId: 'u1', displayName: '林岚' }, recipient: { userId: 'u2', displayName: '沈工' },
    state: accepted ? 'accepted' : 'pending', markdown: '## 交接\n导出队列还差压测', createdAt: ago(10), decidedAt: null, canAccept: canAccept && !accepted, canWithdraw: false }] });
  let recipient = true;
  await page.route('**/rd-api/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path.endsWith('/decision')) { decisions.push(request.postDataJSON() as Record<string, unknown>); accepted = true; return route.fulfill({ status: 204, body: '' }); }
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [project], employees: [staff], active: [], recent: [], inbox: [], triggers: [] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    if (path.endsWith('/sessions/tsk_hand')) return route.fulfill({ json: {
      task: { id: 'tsk_hand', publicNumber: 'T-2060', projectId: project.id, projectName: project.name, title: '导出队列压测', employeeId: staff.id,
        employeeName: staff.name, workKind: 'code', state: 'running', deliveryVersion: 0, waitReason: null },
      workHandoffs: handoff(recipient), plan: null, questions: [], deliveries: [], evidence: null, report: null, mr: null,
      timeline: [{ eventId: 1, type: 'timeline.step', summary: '正在压测', at: ago(1) }], session: { sandboxes: [], gates: [] },
    } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/brief/tsk_hand?shell=3');
  const need = page.getByRole('region', { name: '需要你' });
  await expect(need).toContainText('需要你确认接手');
  await expect(need).toContainText('林岚 把这项工作交给你');
  await need.getByRole('button', { name: '确认接手' }).click();
  await expect.poll(() => decisions).toEqual([{ decision: 'accept' }]);
  await expect(need).toContainText('任务在进行中，暂时不用你处理');
  // 不是接收人：按执行状态提示，不出现确认接手。
  accepted = false; recipient = false;
  await page.reload();
  await expect(need).toContainText('任务在进行中，暂时不用你处理');
  await expect(need.getByRole('button', { name: '确认接手' })).toHaveCount(0);
});

test('在员工成长页采纳改进后，配置版本和回退立即更新', async ({ page }) => {
  let review = { version: 3, revision: 2, canRollback: false, proposals: [{ id: 'sp1', title: '大文件导出', rationale: '同类导出三次成功', evidence: 'tsk_src',
    skillDraft: { entrypoint: '先查异步阈值，再查二次鉴权' } }] };
  const posts: Array<Record<string, unknown>> = [];
  await page.route('**/rd-api/api/**', route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (path.endsWith('/skill-proposals') && request.method() === 'POST') {
      posts.push(request.postDataJSON() as Record<string, unknown>);
      review = { version: 4, revision: 3, canRollback: true, proposals: [] };
      return route.fulfill({ json: review });
    }
    if (path.endsWith('/skill-proposals')) return route.fulfill({ json: review });
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [project], employees: [{ ...staff, canChat: true }],
      sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/employees/e1/stats')) return route.fulfill({ json: statsBody });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/dm/e1?shell=3');
  await page.getByRole('tablist', { name: '员工页' }).getByRole('tab', { name: '成长' }).click();
  const growth = page.getByRole('region', { name: '成长' });
  await expect(growth).toContainText('员工配置 · 第 2 版');
  await growth.getByRole('button', { name: '采纳' }).click();
  await expect(growth).toContainText('员工配置 · 第 3 版');
  await expect(growth.getByRole('button', { name: '回退上次采纳' })).toBeVisible();
  expect(posts).toEqual([{ expectedVersion: 3, action: 'adopt', proposalId: 'sp1' }]);
});

test('从经验切回对话后，长私聊仍停在最新消息并继续跟随', async ({ page }) => {
  const chatId = '22222222-2222-4222-8222-222222222222';
  const at = new Date(Date.now() - 3_600_000).toISOString();
  const chat = { id: chatId, title: '和小研聊导出', employeeId: 'e1', projectId: null, createdAt: at, updatedAt: at };
  const turns = Array.from({ length: 40 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, text: `问题 ${i}`,
    reply: `第 ${i} 条回答，内容较长以便撑开对话区域。`.repeat(3), state: 'completed', createdAt: at }));
  await page.route('**/rd-api/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/stream')) return route.fulfill({ contentType: 'text/event-stream', body: 'event: snapshot\ndata: ' + JSON.stringify({ chat, turns }) + '\n\n' });
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects: [project], employees: [{ ...staff, canChat: true }],
      sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [chat] } });
    if (path.endsWith('/employees/e1/stats')) return route.fulfill({ json: statsBody });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.setViewportSize({ width: 1440, height: 700 });
  await page.goto('/#/v3/dm/e1?shell=3');
  const thread = page.getByRole('region', { name: '私聊记录' });
  await expect(thread).toContainText('问题 39');
  const atBottom = () => thread.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  await expect.poll(atBottom).toBe(true);
  const tabs = page.getByRole('tablist', { name: '员工页' });
  await tabs.getByRole('tab', { name: '经验' }).click();
  await tabs.getByRole('tab', { name: '对话' }).click();
  await expect(thread).toContainText('问题 39');
  await expect.poll(atBottom).toBe(true);
});

test('会议行动项跟踪到完成：显示负责人、逾期和关联任务，可以改状态并带来源转成任务', async ({ page }) => {
  const day = (offset: number) => { const d = new Date(Date.now() + offset * 86400_000);
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'); };
  const base = { kind: 'todo', owner: null as string | null, due: null as string | null, state: 'open', version: 1, task: null as object | null };
  const actions = [{ ...base, id: 'a1', text: '更新值班表', owner: '王磊', due: day(-2) }, { ...base, id: 'a2', text: '新增导出测试', kind: 'development' },
    { ...base, id: 'a3', text: '修复导出超时', kind: 'development', state: 'doing', task: { id: 'tsk_9', publicNumber: 'T-9', state: 'running' } }];
  const note = { id: 'n1', projectId: project.id, title: '导出评审',
    text: ['王磊：原文', ...Array.from({ length: 40 }, (_, i) => (i % 2 ? '王磊' : '陈晨') + '：第' + i + '段讨论')].join('\n'), createdAt: ago(30), simulated: false, source: 'wps_meeting', actions,
    summary: { discussion: ['导出超时'], decisions: ['先做异步导出'], todos: ['更新值班表'], candidates: ['新增导出测试', '修复导出超时'] } };
  const patches: Array<Record<string, unknown>> = [], drafts: Array<Record<string, unknown>> = [];
  let canEdit = true, listed = true;
  await openHome(page, { sessions: [], meetings: true, notes: [note] });
  const chatId = '33333333-3333-4333-8333-333333333333';
  await page.route('**/api/meetings**', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { notes: listed ? [note] : [], canEdit } });
    const patch = route.request().postDataJSON() as Record<string, unknown>;
    patches.push(patch);
    const { expectedVersion: _version, ...change } = patch;
    Object.assign(actions[0]!, change, { version: actions[0]!.version + 1 });
    return route.fulfill({ json: actions[0] });
  });
  await page.route('**/api/chats', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 201, json: { id: chatId, title: '新对话', projectId: project.id, createdAt: ago(1), updatedAt: ago(1) } }) : route.fallback());
  await page.route('**/task-card', route => {
    if (route.request().method() !== 'POST') return route.fallback();
    drafts.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ status: 409, json: { error: { code: 'conflict', message: '这条行动项已有任务 T-10' } } });
  });
  await page.reload();
  await expect(page.locator('.scenario-board').getByRole('region', { name: '会议' })).toContainText('0 / 3 已完成 · 1 逾期');
  await page.goto('/#/v3/meetings/north?shell=3');
  await page.getByRole('button', { name: /^导出评审/ }).click();
  const list = page.getByRole('region', { name: '行动项' });
  await expect(page.getByText('来自 WPS 会议')).toBeVisible();
  const history = page.getByRole('region', { name: '我的纪要' });
  await history.getByRole('button',{name:'删除纪要 导出评审'}).click();
  const remove=history.getByRole('group',{name:'确认删除'});
  await expect(remove).toContainText('已创建的任务不受影响');
  await remove.getByRole('button',{name:'取消'}).click();
  await expect(history.getByRole('button', { name: /^导出评审/ })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('button', { name: '会议原文' }).click();
  const original = page.getByRole('region', { name: '会议原文' });
  await expect(original).toContainText('原文');
  await original.getByText('第39段讨论').scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: '智能纪要' })).toBeInViewport();
  await page.getByRole('button', { name: '智能纪要' }).click();
  await expect(page.getByRole('heading', { name: '导出评审' })).toBeInViewport();
  await page.getByRole('button', { name: '会议原文' }).click();
  await original.getByRole('combobox').selectOption({ label: '王磊' });
  await expect(original.getByRole('status')).toHaveText('匹配 21 段');
  await original.getByRole('searchbox').fill('不匹配的短句');
  await expect(original).toContainText('没有匹配的原文');
  await page.getByRole('button', { name: '智能纪要' }).click();
  const duty = list.getByRole('listitem').filter({ hasText: '更新值班表' });
  await expect(duty).toContainText('负责人 王磊');
  await expect(duty).toContainText('已逾期 · ' + day(-2));
  await expect(duty.getByRole('button', { name: '整理成任务' })).toHaveCount(0);
  const linked = list.getByRole('listitem').filter({ hasText: '修复导出超时' });
  await expect(linked.getByRole('link', { name: /T-9/ })).toHaveAttribute('href', '#/v3/g/tsk_9');
  await expect(linked.getByRole('button', { name: '标为完成' })).toHaveCount(0);
  await duty.getByRole('button', { name: '负责人与期限' }).click();
  await duty.getByLabel('负责人').fill('林岚');
  await duty.getByLabel('截止日期').fill(day(3));
  await duty.getByRole('button', { name: '保存' }).click();
  await expect(duty).toContainText('负责人 林岚');
  await duty.getByRole('button', { name: '标为完成' }).click();
  await expect(duty).toContainText('已完成');
  await expect(list).toContainText('1/3 已完成');
  expect(patches).toMatchObject([{ owner: '林岚', due: day(3), expectedVersion: 1 }, { state: 'done', expectedVersion: 2 }]);
  expect((await new AxeBuilder({ page }).include('.meeting-actions').analyze()).violations).toEqual([]);
  await list.getByRole('listitem').filter({ hasText: '新增导出测试' }).getByRole('button', { name: '整理成任务' }).click();
  await expect(page.getByRole('alert').filter({ hasText: '这条行动项已有任务 T-10' })).toBeVisible();
  expect(drafts).toMatchObject([{ text: '新增导出测试', meetingActionId: 'a2' }]);
  // 列表不再返回这份纪要时，详情仍显示保存后的状态和版本。
  listed = false;
  await duty.getByRole('button', { name: '重新打开' }).click();
  await expect(duty).toContainText('待处理');
  await duty.getByRole('button', { name: '标为完成' }).click();
  await expect(duty).toContainText('已完成');
  expect(patches.map(patch => patch.expectedVersion)).toEqual([1, 2, 3, 4]);
  listed = true;
  // 只读成员可以看，不能改。
  canEdit = false;
  await page.reload();
  await page.getByRole('button', { name: /^导出评审/ }).click();
  await expect(duty).toContainText('已完成');
  await expect(list.getByRole('button')).toHaveCount(0);
});
