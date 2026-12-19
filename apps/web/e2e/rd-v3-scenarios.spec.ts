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
