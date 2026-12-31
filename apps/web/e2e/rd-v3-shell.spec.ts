import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

import { checkWorkspaceAccess } from './shell-accessibility';
import type { V3Session } from '../src/v3/types';
import { deliveryFocus, reviewPublication, unreadSummary, testSummary, proofOf, reviewOf, replayTitle, currentRequest } from '../src/v3/shell/evidence';

test('工作回放仅使用当前交付版本的验证，未知结果不算通过', () => {
  const prior = { passed: true, deliveryVersion: 2, checks: [] };
  const retry = { task: { deliveryVersion: 3 }, deliveries: [{ version: 2, evidence: prior }], evidence: prior };
  expect(proofOf(retry)).toBeNull();
  expect(proofOf({ ...retry, evidence: { passed: true, checks: [] } })).toBeNull();
  expect(proofOf({ ...retry, evidence: { ...prior, deliveryVersion: 3 } })?.passed).toBe(true);
  const command = {commandId:'check',exitCode:0,passed:3,status:'pass'};
  expect(testSummary([{...command,unknown:1}]).ok).toBe(false);
  expect(testSummary([{...command,status:'unknown'}]).ok).toBe(false);
  expect(testSummary([command]).text).toBe('3 项测试通过');
  const replay = {...command, simulated:true};
  expect(testSummary([replay])).toMatchObject({ok:false, text:'模拟测试，未实际执行'});
  expect(testSummary([replay,command]).text).toContain('含模拟结果');
});

test('命令的退出码与测试用例分开统计，旧数据只有一条结果时不推测用例数', () => {
  const legacy = { commandId:'node', status:'pass', exitCode:0, passed:1, failed:0 };
  const command = { ...legacy, resultFormat:'exit_code' as const };
  const cases = { ...legacy, commandId:'cases', resultFormat:'starmate' as const };
  expect(testSummary([command]).text).toBe('1 条命令通过');
  expect(testSummary([legacy]).text).toBe('1 条命令通过');
  expect(testSummary([cases]).text).toBe('1 项测试通过');
  expect(testSummary([command, { ...cases, passed:9 }])).toMatchObject({ text:'9 项测试通过 · 1 条命令通过', total:9, label:'测试通过' });
  expect(testSummary([{ ...command, status:'fail', exitCode:1, passed:0, failed:1 }]).text).toBe('1 条命令失败');
  expect(testSummary([{ ...cases, status:'fail', exitCode:1, passed:0, failed:1 }]).text).toBe('1 项测试失败');
  expect(testSummary([{ ...command, status:'timeout', exitCode:null, unknown:1, notRun:1 }]).text).toBe('测试结果未确认');
});

test('回放恢复真实需求首句，旧 PR 不能作为本次验证的结果', () => {
  const task = { title: '【按方案开发】订单…', goal: '【按方案开发】订单汇总与对账\n验收要求' };
  expect(replayTitle(task, 'build')).toBe('订单汇总与对账');
  expect(replayTitle(task)).toBe('【按方案开发】订单汇总与对账');
  expect(replayTitle({ title:'长需求…', goal:'按渠道筛选订单。'+'细节'.repeat(50) })).toBe('按渠道筛选订单');
  const mr = { iid:1, simulated:false, url:null, sha:'0'.repeat(40) };
  const proof = { commitSha:mr.sha, passed:true, checks:[] };
  expect(currentRequest(mr, proof)).toEqual(mr);
  expect(currentRequest(mr, { ...proof, passed:false })).toBeNull();
  expect(currentRequest(mr, { ...proof, commitSha:'1'.repeat(40) })).toBeNull();
  expect(currentRequest(mr, undefined)).toBeNull();
});

test('交付先提示本版待核对的问题，退回、旧证据、模拟执行都不能当本次验收结果', () => {
  const proof = { id:'p2', deliveryVersion:2, passed:true, commitSha:'a'.repeat(40),
    checks:[{text:'退款后仍可下载旧账单',result:'unverified'}] };
  const delivery = { version:2, status:'submitted' as const, kind:'coding' as const, baseSha:'b'.repeat(40),
    commitSha:proof.commitSha, evidence:proof, reworkComment:null, submittedAt:null };
  const session: V3Session = {
    task:{id:'t', publicNumber:'T-42', title:'账单下载', branch:'b', state:'review', waitReason:'review', version:4, deliveryVersion:2},
    session:{gates:[],sandboxes:[]}, deliveries:[delivery], evidence:proof, report:null, mr:null,
    plan:null, timeline:[], questions:[],
  };
  expect(deliveryFocus(session)).toContain('退款后仍可下载旧账单');
  const focus = (changes: Partial<typeof proof> & {tests?: NonNullable<V3Session['evidence']>['tests']}) =>
    deliveryFocus({...session, deliveries:[{...delivery, evidence:{...proof, ...changes}}]});
  expect(focus({deliveryVersion:1})).toBeUndefined();
  expect(focus({commitSha:'c'.repeat(40)})).toBeUndefined();
  expect(focus({tests:[{commandId:'fake',exitCode:0,simulated:true}]})).toBeUndefined();
  expect(focus({passed:false,checks:[...proof.checks,{text:'空账单',result:'fail'}]})).toContain('空账单');
  expect(deliveryFocus({...session, deliveries:[{...delivery, status:'rejected'}]})).toBeUndefined();
  expect(deliveryFocus({...session, deliveries:[{...delivery, manualConfirmation:{evidenceId:'p2',checkIndexes:[0]}}]})).toBeUndefined();
});

test('评审意见只在有同版发布记录时显示已发，模拟结果和空报告除外', () => {
  const report = { schemaVersion:1 as const, taskKind:'review' as const, baseSha:'a'.repeat(40),
    summary:'需要补充检查', findings:[{id:'f', severity:'P1' as const, title:'空账单', description:'需检查空账单', evidenceIds:['q']}],
    limitations:[], sections:[], evidence:[] };
  const posted = {eventId:7, at:'2026-12-10', type:'review.published', summary:'已发出'};
  const v: V3Session = {
    task:{id:'t', publicNumber:'T-7', title:'账单', branch:'b', state:'done', waitReason:null, version:4, deliveryVersion:2},
    session:{gates:[],sandboxes:[]}, deliveries:[{version:2,kind:'report',baseSha:report.baseSha,reworkComment:null,
      submittedAt:null,status:'submitted',report}], evidence:null, report, mr:null, plan:null,
    timeline:[posted, {...posted,deliveryVersion:1}], questions:[],
  };
  expect(reviewPublication(v)).toBeUndefined();
  v.timeline.push({...posted, deliveryVersion:2});
  expect(reviewPublication(v)?.deliveryVersion).toBe(2);
  expect(reviewPublication({...v,mr:{iid:8,sha:report.baseSha,simulated:true,url:null}})).toBeUndefined();
  report.findings = [];
  expect(reviewPublication(v)).toBeUndefined();
});

test('未读取的系统标明类别，内部编号不出现在摘要中', () => {
  expect(unreadSummary(['monitor','log'])).toContain('监控、日志');
  expect(unreadSummary(['sys_private'])).not.toContain('sys_private');
});

test('交叉检查仅随同一版通过验证的原始证据展示', () => {
  const proof = { id:'proof', passed:true, checks:[], deliveryVersion:2, commitSha:'a'.repeat(40) };
  const check = { reviewerId:'reviewer', reviewerName:'评审员', revisionId:'r1', teamTaskId:'tt1', deliveryVersion:2,
    commitSha:proof.commitSha, evidenceId:proof.id, needsAttention:true, summary:'请核对', observations:[{path:'a.js',line:1,note:'核对空数组'}] };
  const delivery = { version:2, evidence:proof, candidateReview:check };
  expect(reviewOf(delivery)).toEqual(check);
  expect(reviewOf({...delivery,version:1})).toBeUndefined();
  for (const changed of [{id:'old'}, {passed:false}, {commitSha:'b'.repeat(40)}, {deliveryVersion:1}]) {
    expect(reviewOf({...delivery,evidence:{...proof,...changed}})).toBeUndefined();
  }
});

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

test('我的助理默认与 SkyCoder 对话，个人跟进按需加载，切换保留两边的草稿', async ({ page }) => {
  const sent = await mock(page);
  const reads: string[] = [];
  await page.route('**/api/overview', r => r.fulfill({json:{
    personalAgent:true, projects:[{id:'p1',name:'结算服务'}], employees:[], inbox:[], active:[], recent:[],
  }}));
  await page.route('**/api/personal-agent/unread', r => r.fulfill({json:{unread:2}}));
  await page.route('**/api/personal-agent', r => {
    reads.push(r.request().method());
    return r.fulfill({json:{items:[]}});
  });
  await page.goto('/#/v3?shell=3');
  const nav = page.getByRole('complementary', {name:'工作台导航'});
  const home = nav.getByRole('button', {name:/我的助理/});
  const hub = page.getByRole('navigation', {name:'我的助理'});
  const chat = hub.getByRole('link', {name:'SkyCoder 对话'});
  const follow = hub.getByRole('link', {name:/个人跟进/});
  const message = page.getByRole('textbox', {name:'输入消息'});
  const notes = page.getByRole('textbox', {name:'会议摘录'});
  await expect(home).toContainText('2');
  await expect(nav.getByText(/数字员工|主 Agent/)).toHaveCount(0);
  await expect(chat).toHaveAttribute('aria-current','page');
  await expect(follow).toContainText('2');
  await message.fill('保留这段对话草稿');
  expect(reads).toEqual([]);
  await follow.click();
  await expect(follow).toHaveAttribute('aria-current','page');
  await expect(home).toHaveAttribute('aria-current','page');
  await expect(message).toHaveCount(0);
  await expect(notes).toHaveValue('');
  await notes.fill('只给自己看的会议摘录');
  await home.click();
  await expect(message).toHaveValue('保留这段对话草稿');
  await expect(notes).toHaveCount(0);
  await page.setViewportSize({width:360,height:780});
  await follow.click();
  await expect(notes).toHaveValue('只给自己看的会议摘录');
  await expect(chat).toBeInViewport();
  await expect(follow).toBeInViewport();
  await chat.click();
  await expect(message).toHaveValue('保留这段对话草稿');
  const storage = await page.evaluate(() => JSON.stringify([localStorage,sessionStorage,location.href]));
  expect(storage).not.toMatch(/对话草稿|会议摘录/);
  expect(reads).not.toContain('POST');
  expect(sent).toEqual([]);
});

test('工作项直达不混入私人摘录，撤权后清除草稿和提醒', async ({ page }) => {
  await mock(page);
  let allowed = true;
  await page.route('**/api/overview', r => r.fulfill({json:{
    personalAgent:true, projects:[{id:'p1',name:'结算服务'}], employees:[], inbox:[], active:[], recent:[],
  }}));
  await page.route('**/api/personal-agent/unread', r => allowed
    ? r.fulfill({json:{unread:101}}) : r.fulfill({status:403,json:{}}));
  await page.route('**/api/personal-agent', r => r.fulfill({json:{items:[]}}));
  await page.route('**/api/personal-agent/tasks?*', r => r.fulfill({json:{
    tasks:[{id:'t1',projectId:'p1',publicNumber:'T-1',title:'检查结算记录'}],
  }}));
  await page.setViewportSize({width:320,height:740});
  await page.goto('/#/v3/assistant?shell=3');
  const notes = page.getByRole('textbox', {name:'会议摘录'});
  const follow = page.getByRole('link', {name:/个人跟进/});
  await expect(follow).toContainText('99+');
  await expect(follow).toBeInViewport({ratio:1});
  await notes.fill('这段是另一个会议的材料');
  await page.goto('/#/v3/assistant/new?project=p1&task=t1');
  await expect(page.getByRole('button', {name:'确认持续跟进'})).toBeEnabled();
  await expect(notes).toHaveValue('');
  await follow.click();
  await expect(notes).toHaveValue('这段是另一个会议的材料');
  allowed = false;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText('当前账号暂时无法使用个人助理。')).toBeVisible();
  await expect(follow).toHaveCount(0);
  await expect(notes).toHaveCount(0);
  allowed = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(notes).toHaveValue('');
});

test('未开启个人跟进仍可从我的助理回到对话，收起搜索和移动导航', async ({ page }) => {
  await mock(page);
  await page.setViewportSize({width:390,height:844});
  await page.goto('/#/v3/assistant?shell=3');
  await expect(page.getByText('当前账号暂时无法使用个人助理。')).toBeVisible();
  await page.getByRole('button', {name:'打开导航'}).click();
  await page.getByRole('button', {name:'搜索工作台'}).click();
  await page.getByRole('textbox', {name:'搜索工作台'}).fill('SkyCoder');
  await page.getByRole('button', {name:'我的助理'}).click();
  await expect(page.getByRole('textbox', {name:'输入消息'})).toBeVisible();
  await expect(page.getByRole('link', {name:/个人跟进/})).toHaveCount(0);
  await page.getByRole('button', {name:'打开导航'}).click();
  await expect(page.getByRole('textbox', {name:'搜索工作台'})).toHaveCount(0);
});

test('三栏外壳默认关闭，shell=3 打开后可折叠两侧并在主对话发消息', async ({ page }) => {
  const sent = await mock(page);
  await page.goto('/#/v3');
  await expect(page.locator('.sm-shell')).toHaveCount(0);

  await page.goto('/#/v3?shell=3');
  await expect(page.locator('.sm-shell .shell > .pane')).toHaveCount(3);
  await expect(page.getByRole('heading', { name: '今天要做什么？' })).toBeVisible();
  await expect(page.getByRole('combobox',{name:'新对话关联项目'})).toHaveValue('p1');
  await expect(page.locator('.composer .bind option:checked')).toHaveText('pay-service');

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

test('任务群实况按运行切换工作沙箱，续读到末页且不混入独立验证或旧版输出', async ({ page }) => {
  await mock(page);
  await page.route('**/rd-api/api/overview', route => route.fulfill({ json: {
    projects: [{ id: 'p1', name: 'pay-service' }],
    employees: ['阿程', '阿审'].map((name, i) => ({ id: 'e' + (i + 1), name, state: 'ready', projectIds: ['p1'] })),
    sessions: { active: [], inbox: [], recent: [] }, triggers: [],
  } }));
  let phase: 'first' | 'waiting' | 'next' = 'first';
  const requests: string[] = [];
  const work = { id: 'w1', purpose: 'work', state: 'ready', hasTerminal: true };
  const verify = { ...work, id: 'verify', purpose: 'verify' };
  const next = { ...work, id: 'w2' };
  await page.route(/\/rd-api\/api\/sessions\/live(?:\/|$)/, route => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/rd-api/api/sessions/live', '');
    const first = phase === 'first';
    const runId = first ? 'run1' : 'run2';
    const deliveryVersion = first ? 1 : 2;
    if (!path) return route.fulfill({ json: {
      task: { id: 'live', publicNumber: 'T-1', employeeId: 'e1', title: '补充测试', projectName: 'pay-service', state: first ? 'verifying' : 'running', version: 7, deliveryVersion, runId },
      plan: null, timeline: [{ type: 'timeline.step', summary: '等待平台验证' },
        { type: 'verify.finished', summary: '平台验证通过' }, { type: 'team.review_started', summary: '阿审 正在交叉检查第 1 版' },
        ...(first ? [] : [{ type: 'run.opened', summary: '返工' }])],
      deliveries: [], questions: [], report: null, mr: null,
      evidence: { deliveryVersion: 1, passed: true, tests: [{ commandId: 'check', status: 'pass', exitCode: 0, passed: 10 }], checks: [] },
      session: { gates: [], taskCard: { stage: 'build', reviewEmployeeId: 'e2' },
        sandboxes: phase === 'next' ? [{ ...work, state: 'released' }, next, verify] : [work, verify],
        workOutput: phase === 'waiting' ? null : { runId, sandboxId: first ? work.id : next.id, afterSeq: first ? 0 : 7 } },
    } });
    if (path === '/team-timeline') return route.fulfill({ json: { items: [] } });
    if (!path.startsWith('/sandboxes/')) return route.fulfill({ status: 404, json: {} });
    requests.push(path + url.search);
    const after = Number(url.searchParams.get('after'));
    const sandbox = path.includes('/w1/') ? work : next;
    const chunk = (seq: number, text: string) => ({ sandboxId: sandbox.id, seq, stream: 'stdout', text, at: now });
    if (path.endsWith('/stream')) {
      // The server writes a state event, then raw output chunks. Closing the body triggers a reconnect.
      const output = sandbox !== next ? [] : after === 208 ? [chunk(209, '正在收尾')] : after === 209 ? [chunk(210, 'EXIT=0')] : [];
      const body = `event: state\ndata: ${JSON.stringify(sandbox)}\n\n` +
        output.map(item => `id: ${item.seq}\nevent: output\ndata: ${JSON.stringify(item)}\n\n`).join('');
      return route.fulfill({ contentType: 'text/event-stream', body });
    }
    const chunks = sandbox === work ? [chunk(1, 'passed=10')] : after === 7
      ? Array.from({ length: 200 }, (_, i) => chunk(8 + i, '进度 ' + i)) : [chunk(208, 'passed=12')];
    return route.fulfill({ json: { sandbox, chunks, stats: { lastSeq: sandbox === work ? 1 : 208 } } });
  });
  await page.goto('/#/v3/g/live?shell=3');
  await expect(page.locator('.live-now')).toContainText('阿审 正在交叉检查第 1 版');
  await expect(page.getByRole('button', { name: '阿审 工作中' })).toBeVisible();
  await page.getByRole('button', { name: /查看实况/ }).click();
  const terminal = page.locator('.term');
  await expect(terminal).toContainText('passed=10');
  phase = 'waiting';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(terminal).toContainText('等待本轮工作沙箱接入');
  await expect(terminal).not.toContainText('passed=10');
  await expect(terminal).not.toContainText('交叉检查第 1 版');
  phase = 'next';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(terminal).toContainText('passed=12');
  await expect(terminal).toContainText('正在收尾');
  await expect(terminal).toContainText('EXIT=0');
  await expect(terminal.getByText('正在收尾')).toHaveCount(1);
  await expect(terminal.getByText('EXIT=0')).toBeInViewport();
  await expect(terminal).not.toContainText('passed=10');
  await expect(page.getByText('工作沙箱 · 第 2 版')).toBeVisible();
  expect(requests).toContain('/sandboxes/w2/output?after=7');
  expect(requests).toContain('/sandboxes/w2/output?after=207');
  expect(requests).toContain('/sandboxes/w2/stream?after=208');
  expect(requests).toContain('/sandboxes/w2/stream?after=209');
  expect(requests.some(path => path.includes('/verify/'))).toBe(false);
});

async function openGateGroup(page: Page, permissions?: { readOnlyPreview?: boolean; approvableGateIds?: readonly string[] }) {
  await page.addInitScript(() => localStorage.setItem('starmate-shell', '3'));
  const decisions: unknown[] = [];
  const gate = { id: 'g1', state: 'pending', summary: { ruleIds: [], what: '变更依赖', why: '会改依赖清单', scope: ['package.json'], consequence: '未批准前不会执行该操作' } };
  const session = { task: { id: 'tsk_1', publicNumber: 'T-1', title: '修复导出乱码', employeeId: 'e1', projectName: 'pay-service', state: 'waiting', waitReason: 'gate', version: 3, deliveryVersion: 0, branch: 'b' },
    plan: { id: 'pl', version: 1, status: 'published', stages: [{ name: '改编码' }], acceptance: ['中文正常'], allowedPaths: [], forbidden: [] }, timeline: [], deliveries: [], questions: [], report: null, mr: null, evidence: null,
    p1Features: permissions && { deliveryComments: true, falsePass: false, observations: false, ...permissions },
    session: { gates: [gate], sandboxes: [] } };
  await page.route('**/rd-api/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/rd-api', '');
    if (path === '/api/overview') return route.fulfill({ json: { projects: [{ id: 'p1', name: 'pay-service' }], employees: [{ id: 'e1', name: '阿程', color: '#0071E3', state: 'ready', projectIds: ['p1'], skills: ['code'], skillLabel: '开发' }], employeesFailed: false, inbox: [], active: [], recent: [], sessions: { inbox: [{ id: 'tsk_1', title: '修复导出乱码' }], active: [], recent: [] }, connections: null, triggers: [], errors: [] } });
    if (path === '/api/chats') return route.fulfill({ json: { chats: [] } });
    if (path === '/api/sessions/tsk_1') return route.fulfill({ json: session });
    if (path === '/api/sessions/tsk_1/team-timeline') return route.fulfill({ json: { rootTaskId: 'tsk_1', items: [
      { id: 'r', at: '2026-12-10T08:00:00.000Z', actor: { kind: 'user' }, kind: 'request', text: '修复导出乱码', taskId: 'tsk_1', publicNumber: 'T-1' },
      { id: 'p', at: '2026-12-10T08:01:00.000Z', actor: { kind: 'employee', id: 'e1', name: '阿程' }, kind: 'plan', text: '计划已公示', taskId: 'tsk_1', publicNumber: 'T-1' }] } });
    if (path === '/api/sessions/tsk_1/gates/g1/decision') {
      const decision = request.postDataJSON();
      decisions.push(decision);
      gate.state = decision.decision === 'approve' ? 'approved' : 'rejected';
      session.task.version++;
      return route.fulfill({ json: {} });
    }
    if (path === '/api/employees/e1/stats') return route.fulfill({ json: { windowDays: 30, total: 4, completed: 3, completionRate: .75, leadTimeMedianMs: 5_400_000, recent: [{ taskId: 'tsk_0', publicNumber: 'T-0', title: '对账超时', outcome: 'reworked', at: '2026-12-09T08:00:00.000Z' }], failureReasons: [{ code: 'rework', count: 1 }] } });
    if (path === '/api/metrics') return route.fulfill({ json: { windowDays: 7, generatedAt: '2026-12-10T08:00:00.000Z', sampleSize: { reviewed: 4, accepted: 3 }, acceptedCount: 3, firstPassRate: .5, averageReworkRounds: .3, noInterventionRate: .6, weeklyWallMs: 3_600_000, weeklyWallLimitMs: 36_000_000, modelCostMilli: 12_000 } });
    if (path === '/api/memories') return route.fulfill({ json: { memories: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/g/tsk_1');
  const card = page.getByRole('region', { name: '操作审批' });
  await expect(card).toContainText('package.json');
  return { card, decisions };
}

test('任务群的右栏只定位审批，主区拒绝须填写原因，员工档案展示统计', async ({ page }) => {
  const { card, decisions } = await openGateGroup(page);
  await expect(page.locator('.thread .m.me .bubble')).toHaveText('修复导出乱码');
  await expect(card).toContainText('会改依赖清单');
  await expect(card).toContainText('变更依赖');
  await expect(page.getByRole('button', { name: /^批准/ })).toHaveCount(1);
  await expect(card.getByRole('button', { name: '批准本次变更', exact: true })).toBeEnabled();
  await card.getByRole('button', { name: '查看计划 v1' }).click();
  const plan = page.getByRole('region', { name: '计划正文' });
  await expect(plan).toContainText('改编码');
  await expect(plan).toContainText('中文正常');
  expect(decisions).toEqual([]);
  await page.getByRole('button', { name: '‹ 任务', exact: true }).click();
  const locate = page.getByRole('region', { name: '任务详情' }).getByRole('button', { name: '定位审批' });
  await locate.press('Enter');
  await expect(card).toBeFocused();
  await expect(card).toBeInViewport();
  await checkWorkspaceAccess(page, '任务群审批与进度侧栏');
  const reject = card.getByRole('button', { name: '拒绝并说明…' });
  const reason = card.getByRole('textbox', { name: '拒绝理由' });
  await reject.click();
  await expect(reason).toBeFocused();
  await reason.fill('   ');
  await expect(card.getByRole('button', { name: '确认拒绝' })).toBeDisabled();
  await card.getByRole('button', { name: '取消' }).click();
  await expect(reason).toHaveCount(0);
  await expect(reject).toBeFocused();
  expect(decisions).toEqual([]);
  await reject.click();
  await reason.fill('  请保留当前依赖  ');
  await card.getByRole('button', { name: '确认拒绝' }).click();
  await expect(page.getByText('已拒绝本次变更', { exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(locate).toHaveCount(0);
  expect(decisions).toEqual([{ expectedVersion: 3, decision: 'reject', note: '请保留当前依赖' }]);

  await page.goto('/#/v3/dm/e1');
  await expect(page.locator('.kpi').first()).toContainText('75%');
  await expect(page.locator('.kpi').nth(3)).toContainText('1.5 小时');
  await page.locator('.seg2 button', { hasText: '工作' }).click();
  await expect(page.locator('.task-i')).toContainText('返工后通过');
  await expect(page.locator('.fail-r')).toContainText('退回返工');
});

test('任务群的审批人只能在主区批准本次变更', async ({ page }) => {
  const { card, decisions } = await openGateGroup(page, { approvableGateIds: ['g1'] });
  await card.getByRole('button', { name: '批准本次变更' }).click();
  await expect(page.getByText('已批准本次变更', { exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^批准/ })).toHaveCount(0);
  expect(decisions).toEqual([{ expectedVersion: 3, decision: 'approve' }]);
});

for (const [scenario, permissions] of [
  ['只读预览', { readOnlyPreview: true, approvableGateIds: ['g1'] }],
  ['仅能批准其他操作', { approvableGateIds: ['other'] }],
  ['未返回可审批列表', {}],
] as const) {
  test('任务群仅显示待审批内容，不提供批准或拒绝操作 · ' + scenario, async ({ page }) => {
    const { card, decisions } = await openGateGroup(page, permissions);
    await expect(card).toContainText('等待审批');
    await expect(page.getByRole('button', { name: /批准|拒绝|先别执行/ })).toHaveCount(0);
    expect(decisions).toEqual([]);
  });
}

test('员工记录复用档案数据，区分工作完成和实际合并，切换员工清除旧资料', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem('starmate-shell','3'));
  const ids: string[] = [];
  const posts: string[] = [];
  const current = {id:'tsk_103',publicNumber:'T-103',title:'同步订单价格',employeeId:'e1',projectId:'p1',state:'running'};
  await page.route('**/rd-api/api/**', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace('/rd-api','');
    if (req.method() === 'POST') posts.push(path);
    if (path === '/api/overview') return route.fulfill({json:{projects:[{id:'p1',name:'订单服务'}],employees:['e1','e2'].map((id,i)=>({
      id,name:i?'小睿':'阿程',state:'ready',skills:['code'],projectIds:['p1'],skillLabel:'开发',color:'#0071E3',
    })),inbox:[],active:[],recent:[],sessions:{inbox:[],active:[current],recent:[]},errors:[]}});
    if (path === '/api/chats') return route.fulfill({json:{chats:[]}});
    if (path === '/api/metrics') return route.fulfill({json:{windowDays:7,sampleSize:{reviewed:3,accepted:3},firstPassRate:null,averageReworkRounds:0,noInterventionRate:null,weeklyWallMs:840_000,weeklyWallLimitMs:216_000_000,modelCostMilli:null}});
    if (path.endsWith('/stats')) {
      ids.push(path);
      if(path.includes('e2')) return route.fulfill({status:403,json:{}});
      return route.fulfill({json:{windowDays:30,total:3,completed:3,completionRate:1,leadTimeMedianMs:120_000,failureReasons:[],
        recent:[{taskId:current.id,publicNumber:current.publicNumber,title:current.title,outcome:current.state,at:'2026-12-10T08:00:00.000Z'},
          {taskId:'tsk_ok',publicNumber:'T-102',title:'兼容历史订单',outcome:'accepted',at:'2026-12-09T08:00:00.000Z'}],
        evaluations:{average:.75,items:[{id:'e',source:'订单复测',taskId:'tsk_ok',score:.75,note:'退款未覆盖',dimensions:{testing:.75},at:'2026-12-09T08:00:00.000Z'}]}}});
    }
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3/dm/e1');
  await expect(page.getByRole('region',{name:'私聊记录'})).toHaveAttribute('tabindex','0');
  const record = page.getByRole('region',{name:'员工工作记录'});
  await page.getByRole('textbox',{name:'私聊输入'}).fill('请看一下订单');
  await expect(page.getByRole('button',{name:'发送（Enter）'})).toBeEnabled();
  await expect(record.getByRole('link',{name:/兼容历史订单/})).toHaveAttribute('href','#/v3/brief/tsk_ok');
  await expect(page.locator('.now-box')).toHaveText('在做：同步订单价格');
  expect(ids).toEqual(['/api/employees/e1/stats']);
  current.state = 'stopped';
  await page.clock.fastForward(13_000);
  await expect(record.getByRole('link',{name:/同步订单价格/})).toContainText('已停止');
  await expect(page.getByRole('textbox',{name:'私聊输入'})).toHaveValue('请看一下订单');
  await expect(page.locator('.now-box')).toHaveText('空闲，可以接活');
  await expect(page.locator('.pro .chip')).toHaveText('空闲');
  await expect(record).toContainText('已完成');
  await expect(record).toContainText('75%');
  await record.getByText('订单复测').click();
  await expect(record.getByText('退款未覆盖')).toBeVisible();
  await expect(page.locator('.kpi').nth(3)).toContainText('首次验证通过');
  await expect(page.locator('.kpi').nth(1)).toContainText('3/5');
  await expect(page.getByText(/14 分钟.*60 小时/)).toBeVisible();
  await page.locator('.seg2 button', {hasText:'工作'}).click();
  await expect(page.locator('.task-i',{hasText:'同步订单价格'})).toContainText('已停止');
  const completed = page.locator('.task-i',{hasText:'兼容历史订单'});
  await expect(completed).toContainText('已完成');
  await expect(completed).toHaveAttribute('href','#/v3/brief/tsk_ok');
  await expect(page.locator('.sm-shell')).not.toContainText('已合并');
  await page.setViewportSize({width:1024,height:768});
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  const report = await new AxeBuilder({page}).analyze();
  expect(report.violations.filter(v => v.impact === 'serious' || v.impact === 'critical').map(v => [v.id,v.nodes.map(n=>n.target)])).toEqual([]);
  await page.locator('.seg2 button', {hasText:'成长'}).click();
  await expect(page.locator('.fi', {hasText:'退款未覆盖'}).getByRole('link')).toHaveAttribute('href','#/v3/brief/tsk_ok');
  await page.getByLabel('私聊输入').fill('仅给阿程的草稿');
  expect(ids).toEqual(['/api/employees/e1/stats','/api/employees/e1/stats']);
  await page.goto('/#/v3/dm/e2');
  await expect(page.getByText('工作记录暂时无法读取。')).toBeVisible();
  await expect(page.locator('.sm-shell')).not.toContainText('兼容历史订单');
  await expect(page.locator('.sm-shell')).not.toContainText('退款未覆盖');
  await expect(page.getByLabel('私聊输入')).toHaveValue('');
  expect(posts).toEqual([]);
});

test('旧地址转发到三栏管理页，新对话带上绑定的项目', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('starmate-shell', '3'));
  const created: unknown[] = [];
  await page.route('**/rd-api/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/rd-api', '');
    if (path === '/api/overview') return route.fulfill({ json: { projects: [{ id: 'p1', name: 'pay-service' }, { id: 'p2', name: 'order-web' }], employees: [{ id: 'e1', name: '阿程', color: '#0071E3', state: 'ready', projectIds: ['p1'] }], employeesFailed: false, inbox: [], active: [], recent: [], sessions: { inbox: [], active: [], recent: [] }, connections: null, triggers: [], errors: [] } });
    if (path === '/api/chats' && request.method() === 'GET') return route.fulfill({ json: { chats: [] } });
    if (path === '/api/chats' && request.method() === 'POST') { created.push(request.postDataJSON()); return route.fulfill({ json: { id: '11111111-1111-4111-8111-111111111111', title: '新对话', createdAt: '2026-12-10T08:00:00.000Z', updatedAt: '2026-12-10T08:00:00.000Z', projectId: 'p2' } }); }
    if (path.endsWith('/messages')) return route.fulfill({ json: { id: '00000000-0000-4000-8000-000000000001', text: 'x', reply: '', state: 'running', createdAt: '2026-12-10T08:00:00.000Z' } });
    if (path === '/api/employees/e1/stats') return route.fulfill({ json: { windowDays: 30, total: 0, completed: 0, completionRate: null, leadTimeMedianMs: null, recent: [], failureReasons: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/e/e1');
  await expect(page.locator('.main-head b')).toHaveText('阿程');
  await expect(page.getByRole('heading',{name:'员工档案',level:2})).toBeVisible();

  await page.goto('/#/v3/settings');
  await expect(page).toHaveURL(/#\/v3\/admin\/settings\/account/);
  await expect(page.getByRole('tab', {name:'账号'})).toHaveAttribute('aria-selected','true');

  await page.goto('/#/v3');
  await expect(page.locator('.sm-shell')).toHaveCount(1);
  const picker = page.getByRole('combobox',{name:'新对话关联项目'});
  await expect(picker).toHaveValue('p1');
  await picker.selectOption('p2');
  await expect(page.locator('.composer .bind option:checked')).toHaveText('order-web');
  await page.getByRole('button',{name:'工作动态',exact:true}).click();
  await expect(page.getByRole('region',{name:'项目进展'})).toContainText('order-web');
  expect(created).toEqual([]);
  await page.getByLabel('输入消息').fill('看下订单页');
  await page.keyboard.press('Enter');
  await expect.poll(() => created).toEqual([{ projectId: 'p2' }]);
});

test('员工档案的能力开关可以修改，至少保留一项', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('starmate-shell', '3'));
  const updates: unknown[] = [];
  const employee = { id: 'e1', name: '阿程', color: '#0071E3', state: 'ready', projectIds: ['p1'], skills: ['code'], version: 4 };
  await page.route('**/rd-api/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/rd-api', '');
    if (path === '/api/overview') return route.fulfill({ json: { projects: [{ id: 'p1', name: 'pay-service' }], employees: [employee], employeesFailed: false, inbox: [], active: [], recent: [], sessions: { inbox: [], active: [], recent: [] }, connections: null, triggers: [], errors: [] } });
    if (path === '/api/chats') return route.fulfill({ json: { chats: [] } });
    if (path === '/api/employees/e1/model') return route.fulfill({ json: {
      editable: true, version: employee.version, models: ['primary'], reasoningModels: [], defaultModel: 'primary',
      ceiling: 131072, choice: { model: null, reasoning: 'default', maxTokens: null },
    } });
    if (path === '/api/employees/e1/skills') { const body = request.postDataJSON(); updates.push(body); return route.fulfill({ json: { employee: { ...employee, skills: body.skills, version: 5 } } }); }
    if (path === '/api/employees/e1/stats') return route.fulfill({ json: { windowDays: 30, total: 0, completed: 0, completionRate: null, leadTimeMedianMs: null, recent: [], failureReasons: [], daily: [0, 0, 0, 0, 0, 0, 0], queue: [], evolution: [] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/dm/e1');
  await page.locator('.seg2 button', { hasText: '设置' }).click();
  await expect(page.getByRole('region', { name: '模型配置' })).toContainText('平台当前只接入了一个模型');
  await page.getByRole('button', { name: '评审', exact: true }).click();
  await expect.poll(() => updates).toEqual([{ expectedVersion: 4, skills: ['code', 'review'] }]);
  await expect(page.getByRole('button', { name: '评审', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '写代码并提 PR', exact: true }).click();
  await page.getByRole('button', { name: '评审', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('至少保留一项能力');
});

test('任务级学习：成长页显示类别与对未来的帮助，记忆冲突由人选择', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('starmate-shell', '3'));
  const decisions: Array<{ id: string; body: unknown }> = [];
  let resolved = false;
  const evolution = () => resolved ? [] : [
    { type: 'conflict', text: '提交信息用英文', source: 'T-7', at: '2026-12-10T08:00:00.000Z', category: 'description', futureScore: .7, futureWhy: '团队约定', evidence: ['decision'], projectId: 'p1',
      memory: { id: 'mem_new', version: 1, state: 'proposed' }, conflict: { id: 'mem_old', version: 3, text: '提交信息写中文并说明原因', state: 'active' } },
    ...['proposed', 'active', 'forgotten', 'purged'].map(state => ({
      type: 'learn', text: '经验状态 ' + state, source: 'T-6', at: '2026-12-09T08:00:00.000Z', projectId: 'p1', memory: { id: 'mem_' + state, version: 1, state },
    })),
    { type: 'learn', text: '超时分支必须补边界测试', source: 'T-6', at: '2026-12-09T08:00:00.000Z', category: 'coding', futureScore: .9, futureWhy: '本项目所有超时逻辑都适用', evidence: ['comment:1', 'decision'], projectId: 'p1' },
    { type: 'noted', text: '这次的变量名可以更短', source: 'T-6', at: '2026-12-09T07:00:00.000Z', category: 'coding', futureScore: .3, futureWhy: '只和这次改动有关', evidence: ['decision'], projectId: 'p1' }];
  await page.route('**/rd-api/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/rd-api', '');
    if (path === '/api/overview') return route.fulfill({ json: { projects: [{ id: 'p1', name: 'pay-service' }], employees: [{ id: 'e1', name: '阿程', color: '#0071E3', state: 'ready', projectIds: ['p1'], skills: ['code'], version: 1 }], employeesFailed: false, inbox: [], active: [], recent: [], sessions: { inbox: [], active: [], recent: [] }, connections: null, triggers: [], errors: [] } });
    if (path === '/api/chats') return route.fulfill({ json: { chats: [] } });
    if (path === '/api/employees/e1/stats') return route.fulfill({ json: { windowDays: 30, total: 2, completed: 2, completionRate: 1, leadTimeMedianMs: 60_000, recent: [], failureReasons: [], daily: [0, 0, 0, 0, 0, 1, 1], queue: [], evolution: evolution(), evaluations: {average:.85,items:[{id:'ev1',score:.85,source:'演练',note:'测试覆盖良好',dimensions:{testing:.95,custom:.75}}]} } });
    const decision = /^\/api\/memories\/([^/]+)\/growth\/decision$/.exec(path);
    if (decision) {
      decisions.push({ id: decision[1]!, body: request.postDataJSON() });
      resolved = true;
      return route.fulfill({ json: { id: 'mem_new', revision: 1, version: 2, state: 'active',
        replaced: { id: 'mem_old', revision: 1, version: 4, state: 'forgotten' } } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/dm/e1');
  await page.locator('.seg2 button', { hasText: '成长' }).click();
  await expect(page.locator('.cchip',{hasText:'测试充分性'})).toHaveText('测试充分性 95%');
  await expect(page.locator('.cchip',{hasText:'custom'})).toHaveText('custom 75%');
  const learned = page.locator('.fi', { hasText: '超时分支必须补边界测试' });
  await expect(learned).toContainText('仅记录');
  await expect(page.locator('.fi', { hasText: '经验状态 proposed' })).toContainText('待确认');
  await expect(page.locator('.fi', { hasText: '经验状态 active' })).toContainText('已生效');
  await expect(page.getByText(/经验状态 (forgotten|purged)/)).toHaveCount(0);
  await expect(learned).toContainText('编码方式');
  await expect(learned).toContainText('对未来的帮助：本项目所有超时逻辑都适用（90%）');
  await expect(learned).toContainText('证据：行评 #1、审阅决定');
  await expect(page.locator('.fi', { hasText: '这次的变量名可以更短' })).toContainText('仅记录');
  // 冲突只在“记忆”页处理，不出现在成长动态里。
  await expect(page.locator('.fi', { hasText: '提交信息用英文' })).toHaveCount(0);
  await page.locator('.seg2 button', { hasText: '记忆' }).click();
  await expect(page.locator('.need')).toContainText('原来：提交信息写中文并说明原因');
  await page.getByRole('button', { name: '用新的' }).click();
  await expect.poll(() => decisions).toEqual([
    { id: 'mem_new', body: { projectId: 'p1', expectedVersion: 1, action: 'resolve_conflict', choice: 'replace',
      previousMemoryId: 'mem_old', previousVersion: 3 } }]);
  await expect(page.locator('.need')).toHaveCount(0);
});

test('新建员工向导：选岗位、改信息、开启试用后创建员工并在真实项目上派只读体检任务', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('starmate-shell', '3'));
  const created: unknown[] = []; const sessions: unknown[] = [];
  await page.route('**/rd-api/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/rd-api', '');
    if (path === '/api/overview') return route.fulfill({ json: { projects: [{ id: 'p1', name: 'pay-service' }, { id: 'p2', name: 'order-web' }], employees: [], employeesFailed: false, inbox: [], active: [], recent: [], sessions: { inbox: [], active: [], recent: [] }, connections: null, triggers: [], errors: [] } });
    if (path === '/api/chats') return route.fulfill({ json: { chats: [] } });
    if (path === '/api/employee-templates') return route.fulfill({ json: { templates: [
      {id:'fullstack-engineer',name:'全栈研发',revision:'2.1.0',skills:['code','observe']},
      {id:'review-engineer',name:'评审员',revision:'1.1.0',skills:['review']},
    ] } });
    if (path === '/api/templates') return route.fulfill({ json: { templates: ['architect', 'fullstack-engineer', 'backend-engineer', 'review-engineer'].map((id) => ({ id, name: id, version: '1', selectable: true })) } });
    if (path === '/api/employees' && request.method() === 'POST') { created.push(request.postDataJSON()); return route.fulfill({ status: 201, json: { employee: { id: 'e9', name: '小审', state: 'ready', projectIds: ['p1'] } } }); }
    if (path === '/api/employees/e9/onboarding' && request.method() === 'POST') { sessions.push(request.postDataJSON()); return route.fulfill({ status: 201, json: { task: { id: 't9' } } }); }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/admin/settings/runtime?shell=3');
  await page.getByRole('button',{name:'配置新岗位'}).click();
  await expect(page.locator('.tpl', { hasText: '后端研发' })).toBeDisabled();
  await expect(page.locator('.tpl', { hasText: '测试工程师' })).toBeDisabled();
  await expect(page.locator('.tpl', { hasText: '测试工程师' })).toContainText('当前不可用');
  await page.locator('.tpl', { hasText: '评审员' }).click();
  await page.locator('.modal .btn.ink').click();
  await expect(page.locator('.fl input').first()).toHaveValue('小审');
  await page.locator('.modal .btn.ink').click();
  const target = page.getByRole('checkbox', { name: /pay-service/ });
  await expect(target).not.toBeChecked();
  await target.click();
  await page.locator('.modal .btn.ink').click();
  await expect.poll(() => created).toHaveLength(1);
  expect(created[0]).toMatchObject({ name: '小审', templateId: 'review-engineer', templateVersion:'1.1.0', skills: ['review'], projectIds: ['p1'] });
  await expect.poll(() => sessions).toHaveLength(1);
  expect(sessions[0]).toEqual({projectId:'p1',requestId:expect.any(String)});
  await expect(page).toHaveURL(/#\/v3\/dm\/e9/);
});

test('没有项目也能创建个人员工，创建后进入私聊，不发起体检', async ({ page }) => {
  const requests: string[] = [];
  const employee = { id: 'mine', name: '小全', version: 1, state: 'ready', projectIds: [], projectReadiness: [],
    ownership: 'mine', canChat: true, canManage: true };
  await page.route('**/rd-api/api/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname.slice('/rd-api'.length);
    if (request.method() === 'POST') requests.push(path);
    if (path === '/api/overview') return route.fulfill({ json: { projects: [], employees: requests.length ? [employee] : [], active: [], inbox: [], recent: [] } });
    if (path === '/api/chats') return route.fulfill({ json: { chats: [] } });
    if (path === '/api/employee-templates') return route.fulfill({ json: { templates: [{ id: 'fullstack-engineer', name: '全栈研发', revision: '1', skills: ['code','observe'] }] } });
    if (path === '/api/employees') {
      expect(request.postDataJSON()).toMatchObject({ projectIds: [], name: employee.name });
      return route.fulfill({ status: 201, json: { employee } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/admin/settings/runtime?shell=3');
  await page.getByRole('button',{name:'配置新岗位'}).click();
  const wizard = page.getByRole('dialog');
  await wizard.getByRole('button', { name: '下一步' }).click();
  await wizard.getByRole('button', { name: '下一步' }).click();
  await expect(wizard).toContainText('仅你可见');
  await expect(wizard).not.toContainText('体检');
  await wizard.getByRole('button', { name: '创建员工' }).click();
  await expect(page).toHaveURL(/#\/v3\/dm\/mine/);
  await expect(page.getByTestId('employee-projects')).toContainText('未分配项目');
  await expect(page.getByPlaceholder('和小全单独聊…')).toBeEnabled();
  expect(requests).toEqual(['/api/employees']);
});

test('可将已有员工分配到项目，按项目重试就绪，移出先确认并保留服务端冲突原因', async ({ page }) => {
  const project = { id: 'p2', name: '订单' };
  const mine = { id: 'owned', name: '小齐', state: 'ready', canChat: true, canManage: true, ownership: 'mine', skills: ['code'] };
  const operations: string[] = [];
  let version = 1;
  await page.route('**/rd-api/api/**', route => {
    const req = route.request(), path = new URL(req.url()).pathname.slice('/rd-api'.length);
    const bound = version > 1 && version < 4;
    if (path === '/api/overview') return route.fulfill({ json: {
      projects: [project], sessions: { inbox: [], active: [], recent: [] },
      employees: [{ ...mine, version, projectIds: bound ? ['p2'] : [], projectReadiness: bound ? [
        { projectId: 'p2', status: version === 2 ? 'needs_setup' : 'ready', message: version === 2 ? '等待检出' : '' }
      ] : [] }, { ...mine, id: 'other', ownership: 'shared', canManage: false, name: '他人', projectIds: ['p3'] }],
    } });
    if (path === '/api/chats') return route.fulfill({ json: { chats: [] } });
    if (path.endsWith('/systems')) return route.fulfill({ json: { systems: [] } });
    if (path === '/api/employees/owned/projects/p2') {
      operations.push(req.method());
      expect(req.headers()['idempotency-key']).toBeTruthy();
      expect(req.postDataJSON()).toEqual({ expectedVersion: version });
      if (operations.length === 3) return route.fulfill({ status: 409, json: { error: { message: '该项目仍有在途任务' } } });
      version++;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/admin/project/p2/run?shell=3');
  const team = page.getByTestId('project-employees');
  await expect(team.getByRole('combobox').locator('option')).toHaveCount(2);
  await team.getByRole('combobox').selectOption('owned');
  await team.getByRole('button', { name: '添加已有员工' }).click();
  await expect(team).toContainText('等待检出');
  await team.getByRole('link', { name: '小齐' }).click();
  const projects = page.getByTestId('employee-projects');
  await projects.getByRole('button', { name: '重试配置' }).click();
  await expect(projects).toContainText('已就绪');
  await projects.getByRole('button', { name: '移出' }).click();
  expect(operations).toEqual(['PUT', 'PUT']);
  await projects.getByRole('button', { name: '确认移出' }).click();
  await expect(projects.getByRole('alert')).toContainText('在途任务');
  await projects.getByRole('button', { name: '确认移出' }).click();
  await expect(projects).toContainText('未分配项目');
  await expect(projects.getByRole('combobox')).toBeVisible();
  expect(operations).toEqual(['PUT', 'PUT', 'DELETE', 'DELETE']);
});

test('从岗位目录雇佣测试工程师，只提交选定的测试岗位修订与能力', async ({ page }) => {
  await mock(page);
  await page.route('**/rd-api/api/me/budget', route => route.fulfill({ json: {
    version: 2, runtimeTimeoutMs: 900_000, usage: [],
    limits: { weeklyWallMs: 144_000_000, maxConcurrentWorkItems: 3, maxWallMs: 7_200_000, attemptTimeoutMs: null },
  } }));
  await page.route('**/rd-api/api/employee-templates', route => route.fulfill({json: {templates: [
    {id:'test-engineer', name:'测试工程师', position:'test', revision:'1.0.0', skills:['code']},
  ]}}));
  let payload: unknown;
  await page.route('**/rd-api/api/employees', route => {
    payload = route.request().postDataJSON();
    return route.fulfill({status:201,json:{employee:{id:'tester',name:'测试员工',projectIds:['p1'],state:'ready'}}});
  });
  await page.goto('/#/v3/admin/settings/runtime?shell=3');
  await page.getByRole('button',{name:'配置新岗位'}).click();
  await page.getByRole('button',{name:/测试工程师/}).click();
  await page.getByRole('button',{name:'下一步'}).click();
  await expect(page.getByRole('button',{name:'写测试',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByRole('button',{name:'写代码并提 PR',exact:true})).toBeDisabled();
  await checkWorkspaceAccess(page, '填写员工职责');
  await page.getByRole('button',{name:'下一步'}).click();
  await page.getByRole('checkbox', { name: /pay-service/ }).click();
  await expect(page.getByRole('button',{name:'上岗前先试用'})).toBeDisabled();
  await expect(page.getByRole('button',{name:'只读',exact:true})).toBeDisabled();
  await expect(page.getByRole('dialog')).toContainText('40 小时');
  await expect(page.getByRole('dialog')).toContainText('3 件');
  await expect(page.getByRole('dialog')).not.toContainText('跑通测试');
  await checkWorkspaceAccess(page, '核对岗位能力和预算');
  await page.getByRole('button',{name:'创建并上岗'}).click();
  await expect.poll(() => payload).toMatchObject({templateId:'test-engineer',templateVersion:'1.0.0',skills:['code'],projectIds:['p1']});
});

test('首页写完需求仍能安排开发，切换仅聊天保留草稿，发送前不派活', async ({ page }) => {
  const sent = await mock(page);
  const writes: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST') writes.push(new URL(req.url()).pathname);
  });
  await page.goto('/#/v3?shell=3');
  const input = page.getByRole('textbox', { name: '输入消息' });
  const assign = page.getByRole('button', { name: '安排开发', exact: true });
  const request = '给工作回放加一个项目筛选器。\n切换项目后只显示该项目的任务。';
  await expect(assign).toBeVisible();
  await input.fill(request);
  await expect(assign).toBeVisible();
  await assign.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(request);
  await expect(page.getByText('起草任务 · 确认后员工才会开始')).toBeVisible();
  await page.getByRole('button', { name: '仅聊天' }).click();
  await expect(input).toHaveValue(request);
  await expect(assign).toBeVisible();
  await input.fill('/do ' + request);
  await expect(assign).toHaveCount(0);
  await expect(page.getByText(/直接整理成任务，确认任务卡后开工/)).toBeVisible();
  expect(writes).toEqual([]);
  expect(sent).toEqual([]);
});

test('任务卡从快捷指令生成，允许调整分工，启动后连接任务群', async ({ page }) => {
  const employees = [
    {id:'a',name:'小林',templateId:'architect',skills:['observe']}, {id:'b',name:'阿程',templateId:'fullstack-engineer',skills:['code']},
    {id:'r',name:'小睿',templateId:'review-engineer',skills:['review']},
  ].map(e => ({...e, state:'ready',projectIds:['p1']}));
  let card = { id:'card-1', chatId, projectId:'p1', title:'订单渠道筛选', acceptance:['支持分页'], signals:['数据库结构'], workType:'feature', needsDesign:true,
    state:'proposed',version:1,requestText:'订单渠道筛选',assignments:[{stage:'design',employeeId:'a'},{stage:'build',employeeId:'b'},{stage:'review',employeeId:'r'}] };
  let generated = false;
  let started = false;
  const normal = {id:chatId, title:'订单渠道筛选',projectId:'p1',createdAt:now,updatedAt:now};
  await page.route('**/rd-api/api/**', (route) => {
    const req = route.request(); const path = new URL(req.url()).pathname.slice('/rd-api'.length);
    if (path === '/api/overview') return route.fulfill({json:{projects:[{id:'p1',name:'pay-service'}],employees, sessions:{inbox:[],active:[],recent:[]}}});
    if (path === '/api/chats') return route.fulfill({json:req.method()==='POST' ? normal : {chats:generated ? [normal] : []}});
    if (path.endsWith('/stream')) return route.fulfill({contentType:'text/event-stream',body:'event: snapshot\ndata: '+JSON.stringify({chat:normal,turns:[]})+'\n\n'});
    if (path.endsWith('/task-card') && req.method()==='POST') { expect(req.postDataJSON().text).toBe(card.requestText);generated=true;return route.fulfill({json:card}); }
    if (path.endsWith('/task-card') && generated) return route.fulfill({json:card});
    if (path.endsWith('/adjust')) {
      const body = req.postDataJSON(); expect(body.expectedVersion).toBe(1);
      expect(body.assignments.map((a: {stage:string})=>a.stage)).toEqual(['build','review']);
      card={...card,assignments:body.assignments,needsDesign:body.needsDesign,version:2};return route.fulfill({json:card});
    }
    if (path.endsWith('/start')) {expect(req.postDataJSON().expectedVersion).toBe(2);started=true;return route.fulfill({json:{card:{...card,state:'started',startedTaskId:'t1'},taskId:'t1'}});}
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3?shell=3');
  await page.getByLabel('输入消息').fill('/do 订单渠道筛选');
  await expect(page.locator('.hint', {hasText:'直接整理成任务'})).toBeVisible();
  await page.getByLabel('输入消息').press('Enter');
  const panel=page.locator('.thread .card.blue');
  await expect(panel).toContainText('支持分页');
  await expect(panel.getByText(/阿程/)).toBeHidden();
  await panel.getByText('查看 SkyCoder 的分工',{exact:false}).click();
  await expect(panel.getByText(/阿程/)).toBeVisible();
  await expect(panel.getByText(/小睿/)).toBeVisible();
  await panel.getByRole('button',{name:'调整分工'}).click();
  await panel.getByRole('switch').click();
  await panel.getByRole('button',{name:'确认分工'}).click();
  await expect(panel).toContainText('直接开发');
  await panel.getByRole('button',{name:'开始任务'}).click();
  await expect(page).toHaveURL(/#\/v3\/g\/t1/);
  expect(started).toBe(true);
});

test('运行页按当前项目准备派活，检出须确认，员工只绑定所选项目', async ({page}) => {
  const projects = [{id:'p1',name:'旧项目'}, {id:'p2',name:'合并检查清单',version:1,cloudAllowed:false,
    commands:[{id:'check',kind:'test',command:'node --test',required:true}]}];
  const writes:string[]=[];
  await page.route('**/rd-api/api/**',route=>{
    const req=route.request(),path=new URL(req.url()).pathname.slice('/rd-api'.length);
    if (req.method()==='POST') writes.push(path);
    if (path==='/api/overview') return route.fulfill({json:{projects,employees:[],sessions:{inbox:[],active:[],recent:[]}}});
    if (path==='/api/chats') return route.fulfill({json:{chats:[]}});
    if (path.endsWith('/systems')) return route.fulfill({json:{systems:[]}});
    if (path==='/api/employee-templates') return route.fulfill({json:{templates:[{id:'fullstack-engineer',name:'全栈研发',revision:'1',skills:['code','observe']}]}});
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3/admin/project/p2/run?shell=3');
  const start=page.getByRole('region',{name:'首次派活'});
  await expect(start).toContainText('已配置');
  await start.getByRole('button',{name:'确认检出'}).click();
  await page.getByRole('dialog').getByRole('button',{name:'取消'}).click();
  await start.getByRole('button',{name:'为此项目新建员工'}).click();
  await page.locator('.modal .btn.ink').click();
  await page.locator('.modal .btn.ink').click();
  const project = page.locator('.modal').getByRole('checkbox',{name:/合并检查清单/});
  await expect(project).toBeChecked();
  await project.click();
  await expect(page.getByRole('button', { name: '上岗前先试用' })).toHaveCount(0);
  await expect(page.locator('.modal').getByRole('checkbox',{name:/旧项目/})).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('项目与设置保留页签，检出授权与紧急停用只在二次确认后提交', async ({page}) => {
  const project = {id:'p1',name:'pay-service',version:3,baseBranch:'main',displayHttpUrl:'example.invalid/pay',codeHostKind:'github',commands:[],cloudAllowed:false};
  let stopped=false;
  const writes: unknown[]=[];
  await page.route('**/rd-api/api/**',route=>{
    const req=route.request(), path=new URL(req.url()).pathname.slice('/rd-api'.length);
    if (path==='/api/overview') return route.fulfill({json:{projects:[project],employees:[],killSwitch:stopped,sessions:{inbox:[],active:[],recent:[]}}});
    if (path==='/api/chats') return route.fulfill({json:{chats:[]}});
    if (path.endsWith('/systems')) return route.fulfill({json:{systems:[]}});
    if (path.endsWith('/knowledge')) { writes.push(req.postDataJSON()); return route.fulfill({json:{project}}); }
    if (path.endsWith('/cloud')) { writes.push(req.postDataJSON());project.cloudAllowed=true;project.version++;return route.fulfill({json:{project}}); }
    if (path==='/api/settings/kill-switch') {writes.push(req.postDataJSON());stopped=true;return route.fulfill({json:{enabled:true}});}
    if (path==='/api/duties') return route.fulfill({json:{duties:[]}});
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3/p/p1/integrations?shell=3');
  await expect(page).toHaveURL(/admin\/project\/p1\/links/);
  await page.getByRole('tab',{name:'概览'}).click();
  await page.getByRole('switch',{name:'允许检出到云端沙箱'}).click();
  expect(writes).toHaveLength(0);
  await page.getByRole('dialog').getByRole('button',{name:'确认',exact:true}).click();
  await expect.poll(()=>writes).toEqual([{expectedVersion:3,allowed:true,acknowledgeUpload:true}]);
  await page.goto('/#/v3/duties');
  await expect(page.getByRole('tab',{name:'值守'})).toHaveAttribute('aria-selected','true');
  await page.reload();
  await expect(page.getByText('还没有值守')).toBeVisible();
  await page.goto('/#/v3/settings/stop');
  await page.getByRole('button',{name:'紧急停用',exact:true}).click();
  expect(writes).toHaveLength(1);
  await page.getByRole('dialog').getByRole('button',{name:'确认',exact:true}).click();
  await expect(page.getByText('已停用',{exact:true})).toBeVisible();
  expect(writes[1]).toMatchObject({enabled:true});
  await page.goto('/#/v3/admin/project/p1/knowledge');
  await page.getByRole('button',{name:'＋ 接入'}).click();
  const knowledge = page.getByRole('dialog',{name:'项目知识库'});
  await knowledge.getByLabel('知识库 ID').fill('kb-fixture');
  await expect(knowledge.getByRole('button',{name:'启用接入'})).toBeDisabled();
  await knowledge.getByRole('checkbox').check();
  await knowledge.getByRole('button',{name:'启用接入'}).click();
  await expect.poll(() => writes[2]).toEqual({expectedVersion:4,knowledgeBaseId:'kb-fixture',enabled:true,acknowledgeExternalContent:true});
});

for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }]) {
  test('窄屏导航和详情可由键盘关闭，支持空指令与普通消息 ' + viewport.width, async ({ page }) => {
    const sent = await mock(page);
    await page.setViewportSize(viewport);
    await page.goto('/#/v3?shell=3');
    const menu = page.getByRole('button', { name: '打开导航' });
    await menu.click();
    await expect(page.locator('aside .brand')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeFocused();
    await expect(page.locator('aside .brand')).toBeHidden();
    await page.getByRole('button', { name: '打开详情' }).click();
    await expect(page.getByRole('heading', { name: '工作动态', level: 2 })).toBeVisible();
    await page.locator('.mobile-overlay').click({ position: { x: 10, y: 10 } });
    await expect(page.locator('.mobile-overlay')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    const input = page.getByRole('textbox', { name: '输入消息' });
    await input.fill('/do'); await input.press('Enter');
    await expect(page.getByRole('alert')).toContainText('先说说要做什么');
    expect(sent).toHaveLength(0);
    await input.fill('/doc 说明'); await input.press('Enter');
    await expect.poll(() => sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ text: '/doc 说明' });
  });
}

test('部署开关尊重个人关闭和强制回退', async ({ page }) => {
  await mock(page);
  await page.route('**/', async route => {
    const response = await route.fetch();
    const html = (await response.text()).replace('<head>', '<head><meta name="starmate-shell" content="on">');
    await route.fulfill({ response, body: html });
  });
  await page.goto('/#/v3');
  await expect(page.locator('.sm-shell')).toBeVisible();
  await page.goto('/#/v3?shell=0');
  await expect(page.getByText('进入新版')).toBeVisible();
  await page.goto('/#/v3'); await page.reload();
  await expect(page.getByText('进入新版')).toBeVisible();
  await page.route('**/', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('<head>', '<head><meta name="starmate-shell" content="off">') });
  });
  await page.goto('about:blank'); await page.goto('/#/v3?shell=3');
  await expect(page.locator('meta[name="starmate-shell"]')).toHaveAttribute('content', 'off');
  await expect(page.getByRole('link', {name:'试用三栏工作台'})).toHaveCount(0);
  await expect(page.locator('.sm-shell')).toHaveCount(0);
});

test('旧版发布链接显示项目记录、流水线下钻和任务链接', async ({ page }) => {
  await mock(page);
  await page.route('**/projects/p1/releases', route => route.fulfill({ json: { releases: [
    { id: 'r1', taskId: 't1', sha: 'd'.repeat(40), state: 'succeeded', targetName: '预发', ref: 'main', pipelineId: 'ci-22', createdAt: now },
  ] } }));
  await page.goto('/#/v3/releases?shell=3');
  await expect(page).toHaveURL(/admin\/project\/p1\/releases/);
  await expect(page.getByRole('tab', { name: '成员' })).toHaveCount(0);
  await page.getByRole('button', { name: /预发/ }).click();
  await expect(page.getByText('ci-22')).toBeVisible();
  await expect(page.getByText('查看工作项与关联变更')).toHaveAttribute('href', '#/v3/g/t1');
  await page.getByRole('button', { name: '‹ 发布记录' }).click();
  await expect(page.getByText('ci-22')).toHaveCount(0);
});

test('项目概览能在较窄的三栏工作台阅读完整仓库地址和就绪状态', async ({page}) => {
  await mock(page);
  const displayHttpUrl = 'https://example.org/team/' + 'x'.repeat(90);
  const project = {id:'p1',name:'订单服务',baseBranch:'main',displayHttpUrl};
  const projects = [project, {id:'p2',name:'财务对账'}, {id:'p3',name:'long-project-'+'a'.repeat(60)}];
  const employees = Array.from({length:12},(_,i) => ({
    id:'e'+i,name:'开发'+i,projectIds:['p1'],state:'ready',color:'#0071e3',
  }));
  await page.route('**/rd-api/api/overview', route => route.fulfill({json:{projects,employees}}));
  await page.setViewportSize({width:1024,height:768});
  await page.goto('/#/v3/admin/project/p1/overview?shell=3');
  await expect(page.getByRole('main').getByRole('heading',{name:'订单服务',level:1})).toBeVisible();
  await expect(page.getByText('已登记',{exact:true})).toBeVisible();
  const address = page.getByText(displayHttpUrl,{exact:true});
  await expect(address).toBeVisible();
  await expect.poll(() => address.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
  await checkWorkspaceAccess(page,'项目概览');
  await page.emulateMedia({colorScheme:'dark'});
  await page.reload();
  await expect(address).toBeVisible();
  await checkWorkspaceAccess(page,'深色项目概览');
  await page.setViewportSize({width:320,height:650});
  await expect(page.getByRole('main').getByRole('img',{name:'开发11'})).toBeVisible();
  const overflow = () => page.locator('.mainpane .thread').evaluate(node => node.scrollWidth - node.clientWidth);
  await expect.poll(overflow).toBe(0);
  await page.goto('/#/v3/admin/settings/account?shell=3');
  await expect(page.getByRole('main').getByText(projects[2]!.name, {exact:true})).toBeVisible();
  await expect.poll(overflow).toBe(0);
  await checkWorkspaceAccess(page,'窄屏多项目账号');
});

test('独立键盘访问与 axe 检查覆盖首页、员工向导和移动导航', async ({page}) => {
  await mock(page);
  await page.goto('/#/v3?shell=3');
  await expect(page.getByText('今天要做什么？')).toBeVisible();
  await checkWorkspaceAccess(page,'首页');
  await page.goto('/#/v3/admin/settings/runtime?shell=3');
  const hire = page.getByRole('button',{name:'配置新岗位'});
  await hire.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await checkWorkspaceAccess(page,'员工向导');
  await page.keyboard.press('Escape');
  await expect(hire).toBeFocused();
  await page.setViewportSize({width:390,height:844});
  await page.locator('.mobile-head button').first().click();
  await checkWorkspaceAccess(page,'移动导航');
});

const groupData = {
  task:{id:'job',publicNumber:'T-7',title:'增加筛选',employeeId:'e1',projectName:'pay-service',state:'review',version:8,deliveryVersion:1},
  session:{gates:[],sandboxes:[]}, timeline:[],questions:[],deliveries:[{version:1}],plan:null,report:null,mr:null,evidence:null,
};

test('长篇交付报告可聚焦并使用键盘翻页', async ({page}) => {
  await mock(page);
  const report = {conclusion:'按订单号合计\n\n'.repeat(65), recommendation:'补充验证', notRuledOut:[], unreadSystems:[]};
  await page.route('**/api/sessions/job', route => route.fulfill({json:{
    ...groupData, task:{...groupData.task, workKind:'analysis'},
    deliveries:[{version:1, kind:'report', status:'submitted', report}],
  }}));
  await page.route('**/api/sessions/job/team-timeline', route => route.fulfill({json:{items:[]}}));
  await page.goto('/#/v3/g/job?shell=3');
  await page.locator('main').getByRole('button', {name:'查看报告'}).click();
  const detail = page.getByRole('region', {name:'交付详情正文'});
  await expect(detail).toContainText('补充验证');
  await detail.focus();
  await expect(detail).toBeFocused();
  await page.keyboard.press('PageDown');
  await expect.poll(() => detail.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
});

for (const viewport of [{width:390,height:844},{width:768,height:1024}]) {
  test('移动端任务卡暂停重试、派活、批准和审阅通过 '+viewport.width, async({page})=>{
    await page.setViewportSize(viewport);
    const normal={id:chatId,title:'增加筛选',projectId:'p1',createdAt:now,updatedAt:now};
    const card={id:'card1',chatId,projectId:'p1',title:'增加筛选',requestText:'增加筛选',acceptance:['通过测试'],signals:[],workType:'feature',needsDesign:false,
      version:1,assignments:[{stage:'build',employeeId:'e1'}]};
    const gate={id:'g',state:'pending',summary:{ruleIds:[],what:'变更依赖',why:'需要授权',scope:['package.json'],consequence:''}};
    const decisions:unknown[]=[];
    let attempts=0;
    await page.route('**/rd-api/api/**',route=>{
      const req=route.request(), path=new URL(req.url()).pathname.slice(7);
      const json=(value:unknown)=>route.fulfill({json:value});
      if(path==='/api/overview')return json({projects:[{id:'p1',name:'pay-service'}],employees:[{id:'e1',name:'阿程',skills:['code'],projectIds:['p1'],state:'ready'}],sessions:{inbox:[],active:[],recent:[]}});
      if(path==='/api/chats')return json(req.method()==='GET'?{chats:attempts?[normal]:[]}:normal);
      if(path.endsWith(chatId+'/stream'))return route.fulfill({contentType:'text/event-stream',body:'event: snapshot\ndata: '+JSON.stringify({chat:normal,turns:[]})+'\n\n'});
      if(path.endsWith('/task-card')){
        if(req.method()==='POST'){expect(req.postDataJSON().text).toBe('增加筛选');attempts++;}
        return json({...card,state:attempts===1?'paused':'proposed',paused:attempts===1?{reason:viewport.width===390?'invalid_output':'runtime_timeout'}:null});
      }
      if(path.endsWith('/start'))return json({taskId:'job',card:{...card,state:'started',startedTaskId:'job'}});
      if(path.endsWith('/job'))return json(decisions.length?groupData:{...groupData,task:{...groupData.task,state:'waiting',version:7,deliveryVersion:0,waitReason:'gate'},session:{...groupData.session,gates:[gate]},deliveries:[]});
      if(path.endsWith('/decision')){decisions.push(req.postDataJSON());return json({});}
      if(path.endsWith('team-timeline'))return json({items:[]});
      return route.fulfill({status:404,json:{}});
    });
    await page.goto('/#/v3?shell=3');
    await page.getByLabel('输入消息').fill('/do 增加筛选');
    await page.getByLabel('输入消息').press('Enter');
    await expect(page.locator('.thread')).toContainText(viewport.width===390?'任务卡格式有误':'整理任务超时');
    await expect(page.locator('.thread').getByRole('button',{name:'开始任务'})).toHaveCount(0);
    await page.locator('.thread').getByRole('button',{name:'重新整理',exact:true}).click();
    await expect(page.locator('.thread')).toContainText('未安排，可选');
    await expect(page.locator('.thread')).not.toContainText('未找到合适的员工');
    await page.locator('.thread').getByText('开始任务').click();
    const approval = page.getByRole('region', { name: '操作审批' });
    await expect(approval).toBeVisible();
    const details = page.getByRole('button', { name: '打开详情' });
    await details.click();
    await page.getByRole('button', { name: '定位审批' }).click();
    await expect(details).toHaveAttribute('aria-expanded', 'false');
    await expect(approval).toBeFocused();
    await expect(approval).toBeInViewport();
    expect(await approval.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(decisions).toEqual([]);
    await approval.getByRole('button', { name: '批准本次变更' }).click();
    await page.locator('.thread').getByRole('button',{name:'通过',exact:true}).click();
    expect(attempts).toBe(2);
    await expect.poll(()=>decisions).toEqual([{expectedVersion:7,decision:'approve'},{expectedVersion:8,decision:'accept'}]);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
  });
}

test('确认方案后可重新转交，三路交付各自显示进度',async({page})=>{
  await mock(page);
  let accepted=false, retried=false;
  const lanes=['服务端','前端','测试'].map((subject,index)=>({childTaskId:'l'+index,subject,key:'L'+index,ownerEmployeeId:'e1',state:'running',progress:{done:index,total:4}}));
  await page.route('**/api/sessions/job**',route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(path.endsWith('/decision')){expect(req.postDataJSON()).toEqual({expectedVersion:8,decision:'accept'});accepted=true;return route.fulfill({json:{}});}
    if(path.endsWith('/design-handoff/retry')){retried=true;return route.fulfill({json:{}});}
    if(path.endsWith('/team-timeline'))return route.fulfill({json:{items:retried ? [
      {id:'ev1',taskId:'l1',actor:{kind:'employee',id:'e1',name:'阿程'},kind:'message',text:'启动前端任务'},
      {id:'ev2',taskId:'l1',actor:{kind:'employee',id:'e1',name:'阿程'},kind:'message',text:'正在接入筛选项'},
      {id:'ev3',taskId:'l0',actor:{kind:'employee',id:'e1',name:'阿程'},kind:'message',text:'@L1 这里是后端'},
    ]:[]}});
    if(path.endsWith('/job'))return route.fulfill({json:retried?
      {...groupData,task:{...groupData.task,state:'running'},session:{...groupData.session,parallel:{state:'running',lanes}}}:
      {...groupData,task:{...groupData.task,state:accepted?'done':'review'},deliveries:[{version:1,report:{conclusion:'可以开发',recommendation:'分批',notRuledOut:['回滚'],unreadSystems:[]}}],
        session:{...groupData.session,taskCard:{stage:'design',assignments:[],handoff:accepted?{state:'paused',pausedReason:'employee_not_ready'}:null}}}});
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3/g/job?shell=3');
  await page.locator('.thread').getByText('确认方案').click();
  await expect(page.locator('.sys')).toContainText('员工不可用');
  await page.getByRole('button',{name:'重新转交'}).click();
  await expect(page.locator('.live')).toHaveCount(3);
  await expect(page.getByRole('progressbar',{name:'分路进度'}).last()).toHaveAttribute('aria-valuenow','2');
  await expect(page.locator('.tip',{hasText:'4 个沙箱'})).toBeVisible();
  await expect(page.getByRole('progressbar',{name:'分路进度'}).last()).toHaveAttribute('aria-valuetext','2/4 个计划阶段（员工报告）');
  await page.getByRole('button',{name:'@L1 在群里看'}).press('Enter');
  await expect(page.locator('.thread .m').filter({hasText:'正在接入筛选项'})).toBeFocused();
  await page.getByRole('button',{name:'@L2 在群里看'}).click();
  await expect(page.getByRole('alert')).toContainText('这一路还没有群消息');
  await expect(page.locator('.live')).toHaveCount(3);
});

test('两千条群时间线首屏限时 1.5 秒，分页读取没有重复',async({page})=>{
  await mock(page);
  const all=Array.from({length:2000},(_,i)=>({id:String(i),at:now,actor:{kind:'user'},kind:'message',text:'讨论 '+i,taskId:'job',publicNumber:'T-7'}));
  const cursors:string[]=[];
  await page.route('**/api/sessions/job**',route=>{
    const url=new URL(route.request().url());
    if(url.pathname.endsWith('/job'))return route.fulfill({json:groupData});
    if(url.pathname.endsWith('team-timeline')){
      const before=url.searchParams.get('before'), after=url.searchParams.get('after');
      if(after)return route.fulfill({json:{items:[]}});
      if(before)cursors.push(before);
      const end=Number(before??all.length);
      return route.fulfill({json:{items:all.slice(end-500,end),hasEarlier:end>500}});
    }
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3?shell=3');
  await expect(page.getByRole('heading',{name:'今天要做什么？'})).toBeVisible();
  const ms=await page.evaluate(async()=>{
    const start=performance.now();
    location.hash='#/v3/g/job?shell=3';
    while(!document.querySelector('.thread .bubble')&&performance.now()-start<2000)await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return performance.now()-start;
  });
  await test.info().attach('timeline-first-paint.json',{body:JSON.stringify({total:2000,ms}),contentType:'application/json'});
  expect(ms).toBeLessThan(1500);
  await expect(page.locator('.thread .bubble')).toHaveCount(500);
  for(const count of [1000,1500,2000]){
    await page.getByText('加载更早').click();
    await expect(page.locator('.thread .bubble')).toHaveCount(count);
  }
  await expect(page.getByText('加载更早')).toHaveCount(0);
  expect(cursors).toEqual(['1500','1000','500']);
  await page.locator('.thread .bubble').last().scrollIntoViewIfNeeded();
  await expect(page.locator('.thread .bubble').last()).toBeInViewport();
  const timeline = page.getByRole('region', { name:'任务时间线' });
  await timeline.focus();
  await expect(timeline).toBeFocused();
  const end = await timeline.evaluate(node => node.scrollTop);
  await page.keyboard.press('PageUp');
  await expect.poll(() => timeline.evaluate(node => node.scrollTop)).toBeLessThan(end);
});

test('录音先进入草稿，取消授权或转写失败时保留已有内容', async ({page})=>{
  const sent=await mock(page);
  await page.addInitScript(()=>{
    let allowed=true;
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async()=>{
      if(!allowed)throw new DOMException('denied','NotAllowedError');
      allowed=false;
      return {getTracks:()=>[{stop(){ /* fake device */ }}]};
    }});
    Object.defineProperty(window,'MediaRecorder',{value:class {
      state='inactive';mimeType='audio/webm';
      constructor(public stream:MediaStream){}
      start(){this.state='recording';}
      ondataavailable?: (e:{data:Blob})=>void;
      onstop?:()=>void;
      stop(){this.state='inactive';this.ondataavailable?.({data:new Blob(['fixture'])});this.onstop?.();}
    }});
  });
  await page.route('**/api/collaboration',route=>route.fulfill({json:{speech:true}}));
  await page.route('**/api/speech/transcribe',route=>{
    expect(route.request().headers()['content-type']).toBe('audio/webm');
    expect(route.request().postData()).toBe('fixture');
    return route.fulfill({json:{text:'渠道筛选'}});
  });
  await page.goto('/#/v3?shell=3');
  const input=page.getByLabel('输入消息');
  await input.fill('需要');
  await page.getByRole('button',{name:'语音输入'}).click();
  await expect(page.locator('.chip.run')).toHaveText('录音中');
  await page.getByRole('button',{name:'结束录音'}).click();
  await expect(input).toHaveValue('需要渠道筛选');
  expect(sent).toHaveLength(0);
  await page.getByRole('button',{name:'语音输入'}).click();
  await expect(page.getByRole('alert')).toContainText('浏览器权限');
  await expect(input).toHaveValue('需要渠道筛选');
  await input.press('Enter');
  await expect.poll(()=>sent).toHaveLength(1);
});

test('评审命令只派一次，刷新后仍可通过消息进入任务群',async({page})=>{
  const sent=await mock(page);
  const text='/review https://github.com/org/repo/pull/42';
  const calls:unknown[]=[];
  await page.route('**/chats/*/review',route=>{calls.push(route.request().postDataJSON());return route.fulfill({json:{taskId:'review-42'}});});
  await page.route('**/chats/*/stream',route=>route.fulfill({contentType:'text/event-stream',body:'event: snapshot\ndata: '+JSON.stringify({
    chat:{id:chatId,title:'只读评审',projectId:'p1',createdAt:now,updatedAt:now},
    turns:[{id:'00000000-0000-4000-8000-000000000001',text,reply:'已派给评审员',state:'completed',reviewTaskId:'review-42',createdAt:now}],
  })+'\n\n'}));
  await page.goto('/#/v3?shell=3');
  const input=page.getByLabel('输入消息');
  await input.fill(text);await input.press('Enter');
  await expect(page.getByRole('link',{name:'进入任务群'})).toHaveAttribute('href','#/v3/g/review-42');
  await page.reload();
  await expect(page.getByRole('link',{name:'进入任务群'})).toHaveAttribute('href','#/v3/g/review-42');
  expect(sent).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({text,requestId:expect.any(String)});
});

test('协作区可折叠和搜索，已解散群隐藏，WPS 改名同步到已打开的会话', async ({page}) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await mock(page);
  const group = { id: 'g1', name: '工作台联调与产品验收讨论组', projectId: 'p1', employeeIds: ['e1'],
    userIds: ['local'], canManage: true, version: 1, wps: 'linked' };
  const task = { id: 'job', title: '核对回归用例', publicNumber: 'T-235', projectId: 'p1', state: 'review' };
  const sessions = { inbox: [task], active: [task, { ...task, id: 'old', title: '已解散任务', groupDissolvedAt: now }], recent: [] };
  await page.route('**/api/overview', r => r.fulfill({ json: {
    projects: [{ id: 'p1', name: '工作台' }], employees: [
      { id: 'e1', name: '阿程', state: 'ready', ownership: 'mine', projectIds: ['p1'], skillLabel: '研发' },
      { id: 'e2', name: '小文', state: 'ready', ownership: 'other', projectIds: ['p1'], skillLabel: '测试' },
    ], sessions, ...sessions, triggers: [], errors: [], intakeProjectIds: ['p1'], explorationProjectIds: ['p1'],
  }}));
  await page.route('**/api/collaboration', r => r.fulfill({ json: { groups: true, meetings: true } }));
  await page.route('**/api/groups**', r => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith('/groups')) return r.fulfill({ json: { groups: [
      group, { ...group, id: 'g2', name: '早期版本联调', wps: 'history' }, { ...group, id: 'g3', name: '已解散群', archived: true },
    ] } });
    if (path.endsWith('/g1')) return r.fulfill({ json: group });
    if (path.endsWith('/messages')) return r.fulfill({ json: { messages: [] } });
    if (path.endsWith('/works')) return r.fulfill({ json: { works: [] } });
    return r.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/groups/g1?shell=3');
  const nav = page.getByRole('complementary', { name: '工作台导航' });
  const fold = nav.getByRole('button', { name: /^协作/ });
  await expect(nav.getByText(group.name)).toBeVisible();
  await expect(nav.getByText('历史', { exact: true })).toBeVisible();
  await expect(nav.getByText(task.title)).toHaveCount(1);
  await expect(nav.getByText(/已解散/)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: group.name })).toBeVisible();
  await page.getByRole('button', { name: '管理群组' }).click();
  const manage = page.getByRole('dialog', { name: '管理群组' });
  await expect(manage.getByLabel('群名称')).not.toBeEditable();
  await manage.getByRole('button', { name: '取消' }).click();
  await fold.click();
  await expect(nav.getByText(group.name)).toHaveCount(0);
  await nav.getByRole('button', { name: '搜索工作台' }).click();
  const search = nav.getByRole('textbox', { name: '搜索工作台' });
  await search.fill('T-235');
  await expect(nav.getByText(task.title)).toBeVisible();
  await search.fill('联调');
  await expect(nav.getByText(group.name)).toBeVisible();
  await search.press('Escape');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await fold.click();
  group.name = '桌面与云端协作体验迭代 · 研发小组';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(nav.getByText(group.name)).toBeVisible();
  await expect(page.getByRole('heading', { name: group.name })).toBeVisible();
  for (const theme of ['light', 'dark']) {
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await checkWorkspaceAccess(page, '群聊和工作台导航 · ' + theme);
    await nav.getByRole('button', { name: '切换深浅模式' }).click();
  }
  await page.setViewportSize({ width: 360, height: 760 });
  await page.getByRole('button', { name: '打开导航' }).click();
  await expect(nav.getByText(group.name)).toBeVisible();
  expect(await nav.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('WPS 历史群可单独校正名称，不提交群成员或团队设置', async ({page}) => {
  await mock(page);
  const group = { id: 'g2', name: 'WPS 群协作', projectId: 'p1', employeeIds: ['offline'],
    userIds: ['local', 'colleague'], canManage: true, version: 2, wps: 'history' };
  const updates: unknown[] = [];
  await page.route('**/api/collaboration', r => r.fulfill({ json: { groups: true } }));
  await page.route('**/api/groups**', r => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith('/groups')) return r.fulfill({ json: { groups: [group] } });
    if (path.endsWith('/g2')) {
      if (r.request().method() === 'PATCH') {
        updates.push(r.request().postDataJSON());
        group.name = r.request().postDataJSON().name;
        group.version++;
      }
      return r.fulfill({ json: group });
    }
    if (path.endsWith('/messages')) return r.fulfill({ json: { messages: [] } });
    if (path.endsWith('/works')) return r.fulfill({ json: { works: [] } });
    return r.fulfill({ status: 404 });
  });
  await page.goto('/#/v3/groups/g2?shell=3');
  await page.getByRole('button', { name: '管理群组' }).click();
  const manage = page.getByRole('dialog', { name: '管理群组' });
  await manage.getByLabel('群名称').fill('云上体验项目组');
  await manage.getByRole('button', { name: '保存' }).click();
  await expect(page.getByRole('heading', { name: '云上体验项目组' })).toBeVisible();
  expect(updates).toEqual([{ name: '云上体验项目组', expectedVersion: 2 }]);
});

test('手动群聊只显示成员，重试失败回复并保留服务端检索来源',async({page})=>{
  await mock(page);
  const group={id:'g1',name:'支付小组',projectId:'p1',employeeIds:['e1'],userIds:['local'],canManage:true,version:1};
  await page.route('**/api/collaboration',route=>route.fulfill({json:{groups:true}}));
  let created=false,retried=false;
  await page.route('**/api/groups**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/groups')){
      if(route.request().method()==='POST'){
        expect(route.request().postDataJSON()).toMatchObject({projectId:'p1',employeeIds:['e1'],name:'支付小组'});
        created=true;return route.fulfill({json:group});
      }
      return route.fulfill({json:{groups:created?[group]:[]}});
    }
    if(path.endsWith('/retry')){retried=true;return route.fulfill({json:{}});}
    if(path.endsWith('/messages'))return route.fulfill({json:{messages:[
      {id:'1',seq:1,authorKind:'user',authorId:'local',state:'posted',text:'@阿程 如何回归？'},
      {id:'2',seq:2,authorKind:'employee',authorId:'e1',state:retried?'posted':'failed',text:retried?'保留分页测试':'',sources:retried?['https://example.org/guide']:[]},
    ]}});
    if(path.endsWith('/g1'))return route.fulfill({json:group});
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3?shell=3');
  await page.getByTitle('新建群组').click();
  const modal=page.getByRole('dialog');
  await modal.locator('input').first().fill('支付小组');
  const member = modal.getByRole('checkbox',{name:'阿程'});
  await expect(member).not.toBeChecked();
  await member.check();
  await expect(member).toBeChecked();
  await modal.getByRole('button',{name:'创建群组'}).click();
  await expect(page).toHaveURL(/groups\/g1/);
  await page.locator('.thread').getByRole('button',{name:'重试'}).click();
  await expect(page.locator('.thread')).toContainText('保留分页测试');
  await expect(page.locator('.thread .fi-s a')).toHaveAttribute('href','https://example.org/guide');
  await expect(page.getByRole('region',{name:'群聊记录'})).toHaveAttribute('tabindex','0');
  await checkWorkspaceAccess(page, '带来源的群聊回复');
  const organize=page.getByRole('button',{name:'整理讨论'});
  await organize.click();
  await expect(page.getByRole('button',{name:/起草任务/})).toContainText('最近 1 条');
  await expect(page.getByRole('button',{name:/起草纪要/})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(organize).toBeFocused();
  expect(retried).toBe(true);
});

test('群聊引用按项目打开历史纪要，支持前进后退，失去访问权不展示旧内容', async ({ page }) => {
  await mock(page);
  const group = { id: 'g1', name: '支付小组', projectId: 'p1', employeeIds: ['e1'], userIds: ['local'], canManage: false, version: 1 };
  const archived = { id: 'a52d7e96-2c87-410c-b106-74e540e94440', title: '退款评审会', projectId: group.projectId,
    text: '历史会议原文', createdAt: now, source: 'wps_meeting', knowledgeIndexed: true,
    summary: { discussion: [], decisions: ['按原路退回'], todos: [], candidates: [] } };
  const recent = { ...archived, id: '058fd457-db10-4075-8c44-479300a5dae2', title: '本周需求会', knowledgeIndexed: false };
  const meetingSources = [{ noteId: archived.id, title: archived.title, locator: '决定 1' }];
  let revoked = false;
  await page.route('**/api/collaboration', route => route.fulfill({ json: { groups: true, meetings: true } }));
  await page.route('**/api/groups**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/groups')) return route.fulfill({ json: { groups: [group] } });
    if (path.endsWith('/g1')) return route.fulfill({ json: group });
    if (path.endsWith('/messages')) return route.fulfill({ json: { messages: [
      { id: '1', seq: 1, authorKind: 'user', authorId: 'local', state: 'posted', text: '退款怎么办 [纪要1]', meetingSources },
      { id: '2', seq: 2, authorKind: 'employee', authorId: 'e1', state: 'posted', text: '按原路退回 [纪要1]。未核实 [纪要2]。', meetingSources },
    ] } });
    return route.fulfill({ status: 404, json: {} });
  });
  await page.route('**/api/meetings**', route => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get('projectId')).toBe(group.projectId);
    if (revoked) return route.fulfill({ status: 404, json: {} });
    const notes = query.get('noteId') === archived.id ? [recent, archived] : [recent];
    return route.fulfill({ json: { notes, canEdit: false } });
  });
  await page.goto('/#/v3/groups/g1?shell=3');
  const thread = page.getByRole('region', { name: '群聊记录' });
  const inline = thread.getByRole('link', { name: '[纪要1]', exact: true });
  const href = '#/v3/meetings/p1?shell=3&noteId=' + archived.id;
  await expect(inline).toHaveAttribute('href', href);
  await expect(thread.getByRole('link', { name: '[纪要1] 退款评审会 · 决定 1' })).toHaveAttribute('href', href);
  await expect(thread.getByRole('link', { name: '[纪要2]' })).toHaveCount(0);
  await inline.click();
  const heading = page.getByRole('heading', { name: archived.title });
  await expect(heading).toBeVisible();
  await expect(page.getByText('已建立个人纪要索引')).toBeVisible();
  await page.getByRole('button', { name: /本周需求会/ }).click();
  await expect(page.getByRole('heading', { name: recent.title })).toBeVisible();
  await expect(page.getByText('已建立个人纪要索引')).toHaveCount(0);
  await page.goBack();
  await expect(heading).toBeVisible();
  await page.goBack();
  await expect(inline).toBeVisible();
  await page.goForward();
  await expect(heading).toBeVisible();
  revoked = true;
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('这份纪要不存在或你没有查看权限');
  await expect(heading).toHaveCount(0);
  await expect(page.getByText('历史会议原文')).toHaveCount(0);
  await page.goto('/#/v3/meetings/other?shell=3&noteId=' + archived.id);
  await expect(page.getByText('项目不可见')).toBeVisible();
});

test('群聊转个人纪要先核对可见范围，提交只发送确认过的内容并复查群权限', async({page})=>{
  await mock(page);
  const group={id:'g1',name:'支付小组',projectId:'p1',employeeIds:['e1'],userIds:['local'],canManage:true,version:1};
  let manager=true;
  const published:unknown[]=[];
  await page.route('**/api/collaboration',route=>route.fulfill({json:{groups:true,meetings:true}}));
  await page.route('**/api/groups**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith('/groups'))return route.fulfill({json:{groups:[group]}});
    if(path.endsWith('/g1'))return route.fulfill({json:{...group,canManage:manager}});
    if(path.endsWith('/messages'))return route.fulfill({json:{messages:[
      {id:'1',seq:1,authorKind:'user',authorId:'local',state:'posted',text:'核对渠道订单退款'},
      {id:'2',seq:2,authorKind:'employee',authorId:'e1',state:'posted',text:'需要覆盖负数金额'},
      {id:'3',seq:3,authorKind:'employee',authorId:'e1',state:'failed',text:'失败消息'},
    ]}});
    return route.fulfill({status:404,json:{}});
  });
  await page.route('**/api/meetings**',route=>{
    if(route.request().method()==='GET')return route.fulfill({json:{notes:[]}});
    const data=route.request().postDataJSON();
    published.push(data);
    return route.fulfill({status:201,json:{...data,id:'note1',createdAt:now,summary:{discussion:[],decisions:[],todos:[],candidates:['增加退款测试']}}});
  });
  await page.goto('/#/v3/groups/g1?shell=3');
  const prepare=page.getByRole('button',{name:/起草纪要/});
  const organize=page.getByRole('button',{name:'整理讨论'});
  await organize.click();
  await prepare.click();
  const body=page.getByRole('textbox',{name:'会议原文'});
  await expect(body).toHaveValue(/核对渠道订单退款[\s\S]*阿程[\s\S]*需要覆盖负数金额/);
  await expect(body).not.toHaveValue(/失败消息/);
  await expect(page.getByText(/只有你可以查看原文和纪要/)).toBeVisible();
  expect(published).toEqual([]);
  await page.getByRole('button',{name:'返回群聊'}).click();
  await organize.click();
  await prepare.click();
  manager=false;
  const share=page.getByRole('button',{name:'确认并整理为个人纪要'});
  await share.click();
  await expect(page.getByRole('alert')).toContainText('群组权限已变更');
  expect(published).toEqual([]);
  manager=true;
  await body.fill('仅共享订单退款讨论');
  await share.click();
  await expect(page.getByRole('button',{name:'生成技术方案草稿'})).toBeVisible();
  expect(published).toHaveLength(1);
  expect(published[0]).toMatchObject({title:group.name,projectId:'p1',text:'仅共享订单退款讨论'});
});

test('纪要失败能用原文重试，慢响应只查进度，不重复提交', async ({ page }) => {
  await mock(page);
  const sent: { requestId: string; text: string }[] = [];
  let checks = 0;
  const text = '决定保留上个月的发票';
  const title = '账单周会';
  await page.route('**/api/meetings**', route => {
    const req = route.request(), url = new URL(req.url());
    if (req.method() === 'POST') {
      const form = req.postDataJSON();
      sent.push(form);
      expect(req.headers().prefer).toBe('respond-async');
      if (sent.length === 1) return route.fulfill({ status: 504, body: 'Gateway Timeout' });
      return route.fulfill({ status: 202, json: { state: 'pending', requestId: form.requestId } });
    }
    if (url.pathname.endsWith('/status')) {
      checks++;
      const requestId = sent[0]!.requestId;
      expect(url.searchParams.get('requestId')).toBe(requestId);
      expect(url.searchParams.has('text')).toBe(false);
      if (checks === 1) return route.fulfill({ status: 202, json: { state: 'pending', requestId } });
      return route.fulfill({ json: { id: 'meeting', projectId: 'p1', title, text, createdAt: now, simulated: false,
        summary: { decisions: ['保留上月发票'], discussion: [], todos: [], candidates: [] } } });
    }
    return route.fulfill({ json: { notes: [], viewerId: 'local' } });
  });
  await page.goto('/#/v3/meetings/p1?shell=3');
  await page.getByRole('button', {name: /手动整理/}).click();
  await page.getByLabel('会议主题').fill(title);
  const original = page.getByLabel('会议原文');
  await original.fill(text);
  await page.getByRole('button', {name: '整理纪要',exact:true}).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(original).toHaveValue(text);
  await page.getByRole('button', {name: /重试|重新整理/}).click();
  await expect(page.getByText('保留上月发票', {exact:true})).toBeVisible({timeout: 9000});
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[0]!.requestId).toBeTruthy();
  expect(checks).toBe(2);
});

test('会议候选转方案先生成可重试草稿，不直接启动工作项', async({page})=>{
  await mock(page);
  await page.route('**/api/collaboration',route=>route.fulfill({json:{meetings:true}}));
  const pending={kind:'development',owner:null,due:null,state:'open',version:1,task:null};
  const actions=[{...pending,id:'a1',text:'新增渠道筛选'},
    {...pending,id:'assigned',text:'补充退款说明',owner:'小何'},
    {...pending,id:'scheduled',text:'月底前复核订单',due:'2026-12-31'},
    {...pending,id:'active',text:'核对价格',state:'doing'},
    {...pending,id:'todo',text:'借一台测试机',kind:'todo'}];
  const note={id:'n',createdAt:now,title:'订单评审会',projectId:'p1',actions,summary:{discussion:['订单列表'],decisions:[],todos:[],candidates:['新增渠道筛选']}};
  await page.route('**/api/meetings**',route=>route.fulfill({json:{notes:[note]}}));
  await page.route('**/chats/*/stream',route=>route.fulfill({contentType:'text/event-stream',body:'event: snapshot\ndata: '+JSON.stringify({
    chat:{id:chatId,title:'订单评审会',projectId:'p1',createdAt:now,updatedAt:now},turns:[],
  })+'\n\n'}));
  const drafts:unknown[]=[],starts:unknown[]=[];
  await page.route('**/api/chats/*/task-card**',route=>{
    if(route.request().method()==='POST')drafts.push(route.request().postDataJSON());
    if(route.request().url().endsWith('/start'))starts.push(route.request().postDataJSON());
    return route.fulfill({json:{id:'card',chatId,projectId:'p1',state:'paused',paused:{reason:'runtime_failed',designFirst:true},requestText:'新增渠道筛选',version:1,assignments:[],needsDesign:true,
      meetingAction:{id:'a1',noteId:'n',noteTitle:'订单评审会'}}});
  });
  await page.goto('/#/v3/meetings/p1?shell=3');
  await page.getByRole('button',{name:/^订单评审会/}).click();
  for (const text of ['补充退款说明','月底前复核订单','核对价格','借一台测试机'])
    await expect(page.getByText(text, {exact:true})).toBeVisible();
  await expect(page.getByText('新增渠道筛选', {exact:true})).toBeHidden();
  await page.getByText('另有 1 条开发建议', {exact:false}).click();
  await page.getByRole('listitem').filter({hasText:'新增渠道筛选'}).getByRole('button',{name:'生成技术方案草稿'}).click();
  await expect(page.locator('.thread').getByRole('button',{name:'重新整理'})).toBeVisible();
  expect(drafts).toHaveLength(1);
  expect(drafts[0]).toMatchObject({text:'新增渠道筛选',designFirst:true});
  await page.locator('.thread').getByRole('button',{name:'重新整理'}).click();
  await expect.poll(()=>drafts).toHaveLength(2);
  // 重试仍关联原来的行动项。
  expect(drafts[1]).toMatchObject({text:'新增渠道筛选',designFirst:true,meetingActionId:'a1'});
  expect(starts).toHaveLength(0);
});

test('项目连接只为确有单仓令牌约束的 GitHub App 显示单仓范围', async ({page})=>{
  await mock(page);
  let source='github-token';
  await page.route('**/api/projects/p1/repository-connection', route=>route.fulfill({json:{connection:{
    source,repository:'acme/pay-service',url:'https://github.com/acme/pay-service',
    github:{enabled:false,webhookConfigured:false,checkedAt:null,pollFailed:false,events:[]},
  }}}));
  await page.goto('/#/v3/admin/project/p1/overview?shell=3');
  await expect(page.getByText('GitHub · 已绑定项目仓库')).toBeVisible();
  await expect(page.getByText('GitHub · 只授权这一个仓库')).toHaveCount(0);
  source='github-app';
  await page.reload();
  await expect(page.getByText('GitHub · 只授权这一个仓库')).toHaveAttribute('title', /单仓令牌/);
});

test('员工私聊双向排版并可核对原文，非标准围栏与 HTML 按文本显示', async ({page}) => {
  const chat = {id:chatId,title:'核对订单',employeeId:'e1',createdAt:now,updatedAt:now};
  const reply = ['## 核对订单','1. **金额**用 `cents`','2. 检查退款','[说明](https://example.org/)','<b>原样显示</b>',
    '```ts 含说明','# ','```js','const x = 1;','```','[禁止](javascript:void(0))'].join('\n');
  const turns = [{id:'00000000-0000-4000-8000-000000000001',text:'**我的提问**',reply,state:'completed',createdAt:now}];
  await mock(page);
  await page.route('**/rd-api/api/chats', route => route.fulfill({json:{chats:[chat]}}));
  await page.route('**/rd-api/api/chats/*/stream', route => route.fulfill({
    contentType:'text/event-stream',body:'event: snapshot\ndata: '+JSON.stringify({chat,turns})+'\n\n',
  }));
  await page.goto('/#/v3/dm/e1?shell=3');
  const question = page.locator('.m.me .bubble');
  await expect(question.locator('strong')).toHaveText('我的提问');
  await question.getByRole('button',{name:'查看原文'}).click();
  await expect(question).toContainText('**我的提问**');
  const answer = page.locator('.shell-answer');
  await expect(answer.getByRole('heading',{name:'核对订单',level:2})).toBeVisible();
  await expect(answer.getByRole('listitem')).toHaveCount(2);
  await expect(answer.locator('strong')).toHaveText('金额');
  await expect(answer.locator('li code')).toHaveText('cents');
  await expect(answer.locator('pre')).toHaveText('const x = 1;');
  await expect(answer).toContainText('```ts 含说明');
  await expect(answer).toContainText('<b>原样显示</b>');
  await expect(answer.getByRole('link')).toHaveCount(1);
  await expect(answer.getByRole('link')).toHaveAttribute('href','https://example.org/');
  await expect(answer.getByRole('link')).toHaveAttribute('rel','noopener noreferrer');
  const headings = await new AxeBuilder({page}).withRules(['heading-order']).analyze();
  expect(headings.violations).toEqual([]);
});

test('窄屏回放保留单一页头，键盘可独立滚动长日志和代码', async ({page}) => {
  await mock(page);
  const lines = Array.from({length:45},(_,i)=>'case '+i);
  const patch = ['diff --git a/test.mjs b/test.mjs','--- a/test.mjs','+++ b/test.mjs',
    '@@ -1 +1,46 @@',' keep',...lines.map(s=>'+'+s)].join('\n');
  const evidence = {id:'ev-1',passed:true,deliveryVersion:1,checks:[],tests:[{commandId:'check',cmd:'node test.mjs',
    status:'pass',exitCode:0,passed:45,failed:0,log:{status:'available',text:lines.join('\n')}}]};
  const task = {id:'tsk_read',publicNumber:'T-1',projectId:'p1',title:'核对结算',employeeId:'e1',
    workKind:'code',state:'done',deliveryVersion:1,createdAt:now};
  await page.route('**/rd-api/api/sessions/tsk_read',route=>route.fulfill({json:{
    task,evidence,timeline:[],session:{gates:[],sandboxes:[]},deliveries:[{version:1,status:'accepted',submittedAt:now,evidence,
      codingArtifacts:{status:'available',files:[{path:'test.mjs'}],patch:{status:'available',text:patch}}}],
  }}));
  await page.setViewportSize({width:390,height:844});
  await page.goto('/#/v3/brief/tsk_read?shell=3');
  const nav = page.getByRole('navigation',{name:'工作阶段'});
  await nav.getByRole('button',{name:'独立验证'}).click();
  await expect(page.getByRole('banner')).toHaveCount(1);
  for (const selector of ['.brief-log','.brief-diff']) {
    if (selector==='.brief-diff') await nav.getByRole('button',{name:'交付成果'}).click();
    const section = page.locator(selector);
    await section.locator('summary').focus();
    await page.keyboard.press('Tab');
    const panel = section.getByRole('region');
    await expect(panel).toBeFocused();
    await page.keyboard.press('PageDown');
    await expect.poll(()=>panel.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press('ArrowRight');
    await expect(panel).toBeFocused();
    const report = await new AxeBuilder({page}).withRules(['scrollable-region-focusable','landmark-unique','landmark-no-duplicate-banner','region']).analyze();
    expect(report.violations).toEqual([]);
  }
  await expect(page.locator('.brief-diff code[data-line="1"]')).toHaveCSS('border-top-style','none');
});

test('原入口保留草稿，试用新版后原地址也能进入三栏', async ({page})=>{
  await page.context().route('**/', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace('<head>', '<head><meta name="starmate-shell" content="opt-in">');
    await route.fulfill({ response, body });
  });
  const overview = {projects:[{id:'p1',name:'订单服务',cloudAllowed:true,commands:[{kind:'test',required:true}]}],
    employees:[{id:'a',name:'阿程',state:'ready',projectIds:['p1']}],active:[],recent:[],inbox:[],triggers:[]};
  await page.context().route('**/rd-api/api/**',route=>{
    const name = new URL(route.request().url()).pathname.split('/').pop();
    if(name==='overview') return route.fulfill({json:overview});
    if(name==='chats') return route.fulfill({json:{chats:[]}});
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3');
  const entry = page.getByRole('link',{name:'试用三栏工作台'});
  await expect(page.locator('meta[name="starmate-shell"]')).toHaveAttribute('content','opt-in');
  await expect(entry).toHaveAttribute('href','#/v3?shell=3');
  await expect(entry).toHaveAttribute('target','_blank');
  await expect(entry).toHaveAttribute('rel','noopener');
  const draft = page.locator('.v3-desk textarea').first();
  await draft.fill('原工作台未派发的草稿');
  const opened = page.waitForEvent('popup');
  await entry.click();
  const next = await opened;
  await expect(next.getByRole('heading',{name:'今天要做什么？'})).toBeVisible();
  await expect(draft).toHaveValue('原工作台未派发的草稿');
  await next.close();
  await page.reload();
  await expect(page.getByRole('heading',{name:'今天要做什么？'})).toBeVisible();
});

test('直接选中 Ezone 项目，区分仓库检出、派活准备和评审发布', async ({page})=>{
  const writes = await mock(page);
  const projects = [
    {id:'g',name:'结算服务',baseBranch:'main'},
    {id:'z',name:'结算服务 · Ezone',baseBranch:'master',cloudAllowed:true,commands:[],displayHttpUrl:'https://example.org/team/pay'},
    {id:'s',name:'演练项目',baseBranch:'main'},
  ];
  const employees=[{id:'a',name:'阿程',projectIds:['z'],state:'offline',color:'#0071e3'}];
  await page.route('**/api/overview',route=>route.fulfill({json:{projects,employees}}));
  await page.route('**/api/projects/z/repository-connection',route=>route.fulfill({json:{connection:{
    source:'ezone-token',repository:'team/pay',url:projects[1]!.displayHttpUrl,github:null,
  }}}));
  await page.route('**/api/projects/z/systems',route=>route.fulfill({json:{systems:[]}}));
  await page.goto('/#/v3?shell=3');
  const picker=page.getByRole('combobox',{name:'新对话关联项目'});
  await picker.selectOption('z');
  await page.getByRole('button',{name:'工作动态',exact:true}).click();
  await expect(page.getByRole('region',{name:'项目进展'})).toContainText('结算服务 · Ezone');
  const target=page.getByRole('button',{name:'结算服务 · Ezone',exact:true});
  await target.press('Enter');
  await expect(page).toHaveURL(/#\/v3\/admin\/project\/z\/overview$/);
  await expect(page.getByText('Ezone · 已检出仓库')).toBeVisible();
  await expect(page.getByText('配置一条必需的验证命令')).toBeVisible();
  await expect(page.getByText('让绑定该项目的员工恢复在线')).toBeVisible();
  await expect(page.getByText('Ezone 评审发布')).toBeVisible();
  await expect(page.getByText('尚未接入')).toBeVisible();
  await expect(page.getByRole('link',{name:'去配置'})).toHaveAttribute('href','#/v3/admin/project/z/run');
  await page.setViewportSize({width:320,height:680});
  await expect.poll(()=>page.locator('.mainpane .thread').evaluate(node=>node.scrollWidth-node.clientWidth)).toBe(0);
  await checkWorkspaceAccess(page,'Ezone 窄屏就绪情况');
  await page.getByRole('tab',{name:'连接'}).click();
  await expect(page.getByText('已检出',{exact:true})).toBeVisible();
  await expect(page.getByText('尚未接入')).toBeVisible();
  await expect(page.getByText('自动接收 GitHub Issue 和 PR')).toHaveCount(0);
  expect(writes).toHaveLength(0);
});

test('运行设置的员工选择器在明暗主题和窄屏下都可读', async ({page}) => {
  await mock(page);
  await page.route('**/rd-api/api/overview', route => route.fulfill({json:{
    projects:[{id:'p1',name:'pay-service'}],
    employees:[{id:'e1',name:'支付与结算服务开发工程师（订单及对账）',projectIds:['p1'],state:'ready'}],
  }}));
  await page.goto('/#/v3/admin/settings/runtime?shell=3');
  for (const colorScheme of ['dark','light'] as const) {
    await page.emulateMedia({colorScheme});
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme',colorScheme);
    for (const width of [1024,320]) {
      await page.setViewportSize({width,height:768});
      const picker = page.getByRole('combobox',{name:'选择员工配置模型'});
      await expect(picker).toBeVisible();
      await expect.poll(() => picker.evaluate(el => el.parentElement!.scrollWidth - el.parentElement!.clientWidth)).toBe(0);
      await checkWorkspaceAccess(page, `运行设置 ${colorScheme} ${width}`);
    }
  }
});

test('平台固定的模型和最高推理强度可见且不可被员工覆盖', async ({page}) => {
  await mock(page);
  await page.route('**/rd-api/api/employees/e1/model', route => route.fulfill({json: {
    version: 3, editable: false, platformManaged: true, defaultModel: 'primary', models: ['primary', 'old'],
    reasoningModels: ['primary'], ceiling: 8192, choice: { model: 'primary', reasoning: 'max', maxTokens: null },
  }}));
  await page.goto('/#/v3/dm/e1?shell=3');
  await page.locator('.seg2 button', { hasText: '设置' }).click();
  const panel = page.getByRole('region', { name: '模型配置' });
  await expect(panel.getByText('平台统一设置')).toBeVisible();
  await expect(panel.getByLabel('使用模型')).toHaveValue('primary');
  await expect(panel.getByLabel('使用模型')).toBeDisabled();
  await expect(panel.getByLabel('推理强度')).toHaveValue('max');
  await expect(panel.getByLabel('推理强度')).toBeDisabled();
  await expect(panel.getByRole('button', {name:'保存模型'})).toHaveCount(0);
});

test('员工模型按当前员工加载，测试连接不保存，另存后可恢复默认', async ({page}) => {
  await mock(page);
  const url = '**/rd-api/api/employees/e1/model';
  let view = { version: 3, editable: true, defaultModel: 'primary', models: ['primary','secondary'],
    reasoningModels: ['secondary'], ceiling: 8192, choice: { model: null, reasoning: 'default', maxTokens: null } };
  const updates: unknown[] = [];
  await page.route(url, async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      updates.push(body);
      view = { ...view, version: view.version + 1, choice: body.choice };
    }
    await route.fulfill({json:view});
  });
  await page.route(url + '/test', async route => {
    expect(route.request().postDataJSON()).toEqual({ expectedVersion: 3, choice: { model: 'secondary', reasoning: 'high', maxTokens: 4096 } });
    await route.fulfill({json:{ ok: true, model: 'secondary' }});
  });
  await page.goto('/#/v3/dm/e1?shell=3');
  await page.locator('.seg2 button', { hasText: '设置' }).click();
  const panel = page.getByRole('region', { name: '模型配置' });
  await expect(panel.getByLabel('推理强度')).toBeDisabled();
  await panel.getByLabel('使用模型').selectOption('secondary');
  await panel.getByLabel('推理强度').selectOption('high');
  await panel.getByLabel('每次输出上限').selectOption('4096');
  await panel.getByText('测试连接').click();
  await expect(panel.getByRole('status')).toContainText('修改尚未保存');
  expect(updates).toEqual([]);
  await panel.getByText('保存模型').click();
  await expect(panel.getByRole('status')).toContainText('已保存');
  await panel.getByText('恢复默认').click();
  await panel.getByText('保存模型').click();
  await expect.poll(() => updates).toEqual([
    { expectedVersion: 3, choice: { model: 'secondary', reasoning: 'high', maxTokens: 4096 } },
    { expectedVersion: 4, choice: { model: null, reasoning: 'default', maxTokens: null } },
  ]);
});

test('长对话列表按需展开，滚动不挤动标题，也能直接搜索旧对话', async({page})=>{
  await mock(page);
  const chats=Array.from({length:90},(_,index)=>({
    id:'chat'+index, title:'核对订单 #'+(index+1), projectId:'p1', createdAt:now, updatedAt:now,
  }));
  await page.route('**/api/chats',route=>route.fulfill({json:{chats}}));
  await page.setViewportSize({width:1260,height:700});
  await page.goto('/#/v3?shell=3');
  const nav=page.getByRole('complementary',{name:'工作台导航'});
  const old=nav.getByText('核对订单 #90',{exact:true});
  await expect(old).toHaveCount(0);
  await nav.getByRole('button',{name:/全部对话/}).click();
  const first=nav.getByText('核对订单 #1',{exact:true});
  const width = (await first.boundingBox())!.width;
  await first.hover();
  await old.scrollIntoViewIfNeeded();
  await expect(old).toBeInViewport();
  expect((await first.boundingBox())!.width).toEqual(width);
  await nav.getByRole('button',{name:'搜索工作台'}).click();
  const input=nav.getByRole('textbox',{name:'搜索工作台'});
  await input.fill('#90');
  await expect(old).toBeVisible();
  await expect(first).toHaveCount(0);
  await input.press('Escape');
  await expect(nav.getByRole('button',{name:'搜索工作台'})).toBeFocused();
  await expect(first).toHaveCount(1);
});

test('直接描述仓库分析会先起草，只聊天可退出，没有分析员工时指明原因',async({page})=>{
  const sent=await mock(page);
  const writes:unknown[]=[];
  const request='分析一下当前这个代码库';
  const chat={id:chatId,title:request,projectId:'p1',createdAt:now,updatedAt:now};
  const proposal={id:'analysis',chatId,projectId:'p1',state:'proposed',version:1,workType:'analysis',requestText:request,
    title:request,assignments:[],signals:[],acceptance:['说明代码入口'],eligibleEmployeeIds:{design:[],build:[],review:[]}};
  await page.route('**/api/chats/*/stream',route=>route.fulfill({contentType:'text/event-stream',
    body:'event: snapshot\ndata: '+JSON.stringify({chat,turns:[]})+'\n\n'}));
  await page.route('**/api/chats/*/task-card**',route=>{
    if(route.request().method()==='POST') writes.push(route.request().postDataJSON());
    return route.fulfill({json:proposal});
  });
  await page.goto('/#/v3?shell=3');
  const input=page.getByRole('textbox',{name:'输入消息'});
  await page.getByRole('button',{name:'分析代码库'}).click();
  await expect(input).toHaveValue(request);
  await page.getByRole('button',{name:'仅聊天'}).click();
  await expect(page.getByText(/确认后才会查看代码/)).toHaveCount(0);
  await expect(input).toHaveValue(request);
  await page.reload();
  await page.getByRole('combobox',{name:'新对话关联项目'}).waitFor();
  await input.fill('不用分析当前的代码库');
  await expect(page.getByRole('button',{name:'仅聊天'})).toHaveCount(0);
  await input.fill(request);
  await expect(page.getByText(/确认后才会查看代码/)).toBeVisible();
  expect(writes).toEqual([]);
  await input.press('Enter');
  await expect(page.getByText('还没有能分析这个项目的在线员工')).toBeVisible();
  await expect(page.getByRole('link',{name:'检查项目配置'})).toHaveAttribute('href','#/v3/admin/project/p1/run');
  await expect(page.getByRole('button',{name:'开始只读分析'})).toHaveCount(0);
  expect(writes).toEqual([expect.objectContaining({text:request,repositoryAnalysis:true})]);
  expect(sent).toEqual([]);
});

test('群内验收需逐项核对本版证据，取消和换入口不复用旧勾选', async ({page}) => {
  await mock(page);
  const decisions:unknown[]=[];
  const evidence={id:'ev_a',deliveryVersion:1,passed:true,checks:[
    {text:'只改两个文件',result:'unverified'}, {text:'自动检查',result:'pass'}, {text:'不推送分支',result:'unverified'},
  ]};
  await page.route('**/api/sessions/job',route=>route.fulfill({json:{...groupData, evidence,
    deliveries:[{version:1,kind:'coding',status:'submitted',evidence}]}}));
  await page.route('**/api/sessions/job/team-timeline',route=>route.fulfill({json:{items:[]}}));
  await page.route('**/api/sessions/job/deliveries/1/decision',route=>{
    decisions.push(route.request().postDataJSON());return route.fulfill({json:{}});
  });
  await page.goto('/#/v3/g/job?shell=3');
  await expect(page.getByRole('button',{name:'通过',exact:true})).toHaveCount(0);
  const buttons=page.getByRole('button',{name:'验收 v1 · 2 项需核对'});
  await buttons.first().click();
  const modal=page.getByRole('dialog',{name:'验收 v1'});
  const accept=modal.getByRole('button',{name:'确认验收 v1'});
  await modal.getByRole('checkbox',{name:'只改两个文件'}).check();
  await expect(accept).toBeDisabled();
  await modal.getByRole('button',{name:'取消'}).click();
  await buttons.last().click();
  await expect(modal.getByRole('checkbox',{checked:true})).toHaveCount(0);
  expect(decisions).toHaveLength(0);
  await modal.getByRole('checkbox',{name:'只改两个文件'}).check();
  await modal.getByRole('checkbox',{name:'不推送分支'}).check();
  await accept.click();
  await expect.poll(()=>decisions).toEqual([{expectedVersion:8,decision:'accept',manualConfirmation:{evidenceId:'ev_a',checkIndexes:[0,2]}}]);
});

test('明确的修复请求起草任务，讨论和否定句仍聊天，用户可切换且不丢字', async ({page}) => {
  const sent = await mock(page);
  const requests:unknown[] = [];
  const text = '帮我修复重复导入，同一文件重试应新增 0 行。';
  await page.route('**/api/chats/*/stream',route=>route.fulfill({contentType:'text/event-stream',
    body:'event: snapshot\ndata: '+JSON.stringify({chat:{id:chatId,projectId:'p1',title:'项目对话',createdAt:now,updatedAt:now},turns:[]})+'\n\n'}));
  await page.route('**/api/chats/*/task-card', route=>{
    if (route.request().method()==='POST') requests.push(route.request().postDataJSON());
    return route.fulfill({json:{id:'draft',chatId,projectId:'p1',title:'修复重复导入',state:'proposed',workType:'bugfix',
      requestText:text,acceptance:['重试新增 0 行'],assignments:[{stage:'build',employeeId:'e1'}],signals:[]}});
  });
  await page.goto('/#/v3?shell=3');
  const input=page.getByLabel('输入消息');
  for (const message of ['帮我修复这个问题需要多久？','请修复的英文怎么说','不用修复线上问题','先讨论怎么处理订单','请开发票','帮我修复导入但不要创建任务','分析这个项目但不要读代码']) {
    await input.fill(message);
    await expect(page.getByRole('button',{name:'发送（Enter）'})).toBeEnabled();
  }
  await input.fill(text);
  const card=page.getByRole('button',{name:'生成任务卡'});
  await expect(card).toBeEnabled();
  await page.getByRole('button',{name:'仅聊天'}).click();
  await expect(input).toHaveValue(text);
  await expect(card).toHaveCount(0);
  await page.getByRole('button',{name:'安排开发'}).click();
  expect(requests).toEqual([]);
  await input.press('Enter');
  await expect(page.getByRole('button',{name:'开始任务'})).toBeEnabled();
  expect(requests).toEqual([expect.objectContaining({text})]);
  expect(sent).toEqual([]);
});

test('写完具体问题仍能选择只读分析，确认检出和启动是两个独立操作', async ({page}) => {
  const sent = await mock(page);
  let granted=false;
  const writes:string[]=[];
  const text='重复导入为什么会多出两行？'+ '补充排查线索。'.repeat(12);
  const user={id:'e1',name:'阿程',state:'ready',skills:['code','observe'],projectIds:['p1']};
  const chat={id:chatId,title:'查原因',projectId:'p1',createdAt:now,updatedAt:now};
  await page.route('**/api/overview',route=>route.fulfill({json:{projects:[{id:'p1',name:'订单',version:4,cloudAllowed:granted}],
    employees:[user],sessions:{inbox:[],active:[],recent:[]}}}));
  await page.route('**/api/chats/*/stream',route=>route.fulfill({contentType:'text/event-stream',
    body:'event: snapshot\ndata: '+JSON.stringify({chat,turns:[]})+'\n\n'}));
  await page.route('**/api/chats/*/task-card',route=>{
    if(route.request().method()==='POST'){
      expect(route.request().postDataJSON()).toMatchObject({text,repositoryAnalysis:true});
      writes.push('card');
    }
    return route.fulfill({json:{id:'draft',chatId,projectId:'p1',title:'导入',state:'proposed',workType:'analysis',
      requestText:text,acceptance:['指出行号'],assignments:[{stage:'design',employeeId:'e1'}],signals:[]}});
  });
  await page.route('**/api/projects/p1/cloud',route=>{
    expect(route.request().postDataJSON()).toMatchObject({allowed:true,acknowledgeUpload:true,expectedVersion:4});
    writes.push('cloud');granted=true;
    return route.fulfill({json:{}});
  });
  await page.goto('/#/v3?shell=3');
  const input=page.getByLabel('输入消息');
  await input.fill(text);
  await page.getByRole('button',{name:'分析代码库'}).click();
  await expect(input).toHaveValue(text);
  await input.press('End');
  await input.press('Enter');
  const start=page.getByRole('button',{name:'开始只读分析'});
  await expect(start).toBeDisabled();
  await page.getByRole('button',{name:'确认检出'}).click();
  await page.getByRole('button',{name:'取消'}).click();
  expect(writes).toEqual(['card']);
  await page.getByRole('button',{name:'确认检出'}).click();
  await page.getByRole('button',{name:'确认授权'}).click();
  await expect(start).toBeEnabled();
  expect(writes).toEqual(['card','cloud']);
  expect(sent).toEqual([]);
});

test('私聊转交只提交确认的文字，指定项目和员工，取消不发请求',async({page})=>{
  const sent=await mock(page);
  const writes:unknown[]=[];
  const emp={id:'e1',name:'阿程',state:'ready',skills:['code','observe'],projectIds:['p1','p2']};
  const chat={id:chatId,title:'项目对话',projectId:'p2',createdAt:now,updatedAt:now};
  await page.route('**/api/overview',route=>route.fulfill({json:{projects:[{id:'p1',name:'项目甲'},{id:'p2',name:'项目乙'}],
    employees:[emp],sessions:{inbox:[],active:[],recent:[]}}}));
  await page.route('**/api/chats',route=>{
    if(route.request().method()==='GET')return route.fulfill({json:{chats:[]}});
    writes.push(route.request().postDataJSON());
    return route.fulfill({json:chat});
  });
  await page.route('**/api/chats/*/stream',route=>route.fulfill({contentType:'text/event-stream',
    body:'event: snapshot\ndata: '+JSON.stringify({chat:{id:chatId,projectId:'p2',title:'项目对话',createdAt:now,updatedAt:now},turns:[]})+'\n\n'}));
  await page.route('**/api/chats/*/task-card',route=>{
    if(route.request().method()==='POST')writes.push(route.request().postDataJSON());
    return route.fulfill({json:{id:'card',chatId,projectId:'p2',title:'修复导入',state:'proposed',workType:'bugfix',
      requestText:'修复导入',acceptance:['重试新增 0 行'],assignments:[{stage:'build',employeeId:'e1'}],signals:[]}});
  });
  await page.goto('/#/v3/dm/e1?shell=3');
  const draft=page.getByLabel('私聊输入');
  await draft.fill('私人备注，仅供讨论');
  const begin=page.getByRole('button',{name:'交给这位员工'});
  await begin.click();
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'取消'}).click();
  await expect(draft).toHaveValue('私人备注，仅供讨论');
  await begin.click();
  const create=dialog.getByRole('button',{name:'生成任务卡'});
  await expect(create).toBeDisabled();
  await dialog.getByRole('combobox').selectOption('p2');
  await dialog.getByRole('textbox').fill('修复导入');
  expect(writes).toEqual([]);
  await create.click();
  await expect(page.getByRole('button',{name:'开始任务'})).toBeVisible();
  expect(writes).toEqual([expect.objectContaining({projectId:'p2'}),expect.objectContaining({text:'修复导入',preferredEmployeeId:'e1'})]);
  expect(JSON.stringify(writes)).not.toContain('私人备注');
  expect(sent).toEqual([]);
});

test('已验收的只读报告可选择性带入建议，生成修复草稿前不写入项目', async ({page}) => {
  const sent = await mock(page);
  const report = {conclusion:'定位到重复写入', recommendation:'建议（只给建议，不改代码）：按渠道与订单号判断是否已存在', notRuledOut:['只分析了首笔订单'], unreadSystems:[]};
  await page.route('**/api/sessions/job', route => route.fulfill({json:{
    ...groupData,task:{...groupData.task,projectId:'p1',state:'done',workKind:'analysis'},
    deliveries:[{version:1, kind:'report', status:'accepted', reportHash:'accepted-document', baseSha:'a'.repeat(40), report}],
  }}));
  await page.route('**/api/sessions/job/team-timeline', route => route.fulfill({json:{items:[]}}));
  await page.goto('/#/v3/g/job?shell=3');
  await page.getByRole('button',{name:'先核实证据'}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('textbox')).toHaveValue(/T-7 · v1 · a{12}.*只读分析，不修改代码/);
  await dialog.getByRole('button',{name:'取消'}).click();
  await page.getByRole('button',{name:'按建议修复'}).click();
  await expect(dialog.getByRole('combobox')).toHaveValue('p1');
  const content = dialog.getByRole('textbox');
  await expect(content).toHaveValue(/T-7.*只交付代码差异/);
  await expect(content).not.toHaveValue(/只给建议/);
  const submit=dialog.getByRole('button',{name:'生成任务卡'});
  await expect(submit).toBeEnabled();
  const attachment=dialog.getByRole('checkbox',{name:'附上原报告建议与依据'});
  await expect(attachment).toBeChecked();
  await expect(dialog).toContainText('按渠道与订单号');
  await attachment.uncheck();
  await expect(submit).toBeEnabled();
  await attachment.check();
  await content.fill('这次只给建议，不改代码');
  await expect(submit).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('本次要求');
  await content.fill('修复重复订单');
  await expect(submit).toBeEnabled();
  await content.fill('');
  await expect(dialog.getByRole('button',{name:'生成任务卡'})).toBeDisabled();
  await dialog.getByRole('button',{name:'取消'}).click();
  await expect(dialog).toHaveCount(0);
  expect(sent).toEqual([]);
});

test('任务卡等待只锁定原输入，切换项目仍能写，完成后手动返回确认', async ({page}) => {
  const sent=await mock(page);
  let resolve!:()=>void;
  const wait=new Promise<void>(done=>{ resolve=done; });
  const text='帮我修复导入，保持首次数据';
  const posted:string[]=[];
  const chat={id:chatId,title:'导入任务',projectId:'p1',createdAt:now,updatedAt:now};
  await page.route('**/api/overview',route=>route.fulfill({json:{projects:[{id:'p1',name:'订单'},{id:'p2',name:'仓储'}],
    employees:[{id:'e1',name:'阿程',state:'ready',skills:['code'],projectIds:['p1','p2']}],sessions:{inbox:[],active:[],recent:[]}}}));
  await page.route('**/api/chats/*/stream',route=>route.fulfill({contentType:'text/event-stream',
    body:'event: snapshot\ndata: '+JSON.stringify({chat,turns:[]})+'\n\n'}));
  await page.route('**/api/chats/*/task-card',async route=>{
    if (route.request().method()==='POST') {posted.push(route.request().postDataJSON().text);await wait;}
    return route.fulfill({json:{id:'card',chatId,projectId:'p1',title:'修复导入',state:'proposed',workType:'bugfix',
      requestText:text,acceptance:['重试新增 0 行'],assignments:[{stage:'build',employeeId:'e1'}],signals:[]}});
  });
  await page.goto('/#/v3?shell=3');
  const box=page.getByRole('textbox',{name:'输入消息'});
  await box.fill(text);
  await box.press('Enter');
  await expect(page.getByRole('region',{name:'任务卡进度'})).toContainText('整理任务卡 · 订单');
  await expect(box).not.toBeEditable();
  await page.getByRole('combobox',{name:'新对话关联项目'}).selectOption('p2');
  await box.fill('仓库盘点草稿');
  resolve();
  const link=page.getByRole('link',{name:'查看任务卡 · 订单'});
  await expect(link).toBeVisible();
  await expect(box).toHaveValue('仓库盘点草稿');
  await expect(page).toHaveURL(/#\/v3$/);
  await link.click();
  await expect(page.getByRole('button',{name:'开始任务'})).toBeVisible();
  await expect(link).toHaveCount(0);
  await page.getByRole('button',{name:'新对话',exact:true}).click();
  await page.getByRole('combobox',{name:'新对话关联项目'}).selectOption('p2');
  await expect(box).toHaveValue('仓库盘点草稿');
  expect(posted).toEqual([text]);
  expect(sent).toEqual([]);
});

for (const leave of ['先做别的','新对话']) {
  test('同一项目等任务卡时点「' + leave + '」继续写，晚到的结果不覆盖新草稿', async ({page}) => {
    const sent = await mock(page);
    const failed = leave === '新对话';
    const text = '帮我修复订单导入后重复记账';
    const posted:string[] = [];
    let resolve!:()=>void;
    const pending = new Promise<void>(done => { resolve = done; });
    const chat = {id:chatId, title:'导入', projectId:'p1', createdAt:now, updatedAt:now};
    await page.route('**/api/chats/*/stream',route=>route.fulfill({contentType:'text/event-stream',
      body:'event: snapshot\ndata: '+JSON.stringify({chat,turns:[]})+'\n\n'}));
    await page.route('**/api/chats/*/task-card',async route=>{
      if (route.request().method() === 'POST') {
        posted.push(route.request().postDataJSON().text);
        await pending;
        if (failed) return route.fulfill({status:503,json:{message:'服务暂不可用'}});
      } else if (failed) return route.fulfill({status:404,json:{}});
      return route.fulfill({json:{id:'card', chatId, projectId:'p1', title:'修复导入', state:'proposed', workType:'bugfix',
        requestText:text, acceptance:['只记录一次'], assignments:[{stage:'build',employeeId:'e1'}], signals:[]}});
    });
    await page.goto('/#/v3?shell=3');
    const box = page.getByRole('textbox',{name:'输入消息'});
    await box.fill(text);
    await box.press('Enter');
    await expect(page.getByRole('button',{name:'先做别的'})).toBeVisible();
    await page.getByRole('button',{name:leave,exact:true}).click();
    await expect(box).toBeEditable();
    await expect(box).toHaveValue('');
    await box.fill('新的工作草稿，留在这里');
    await page.getByRole('button',{name:'分析代码库',exact:true}).click();
    resolve();
    const link = page.getByRole('link',{name:(failed?'整理失败，查看对话':'查看任务卡')+' · pay-service'});
    await expect(link).toBeVisible();
    await expect(page).toHaveURL(/#\/v3(?:\?shell=3)?$/);
    await expect(box).toHaveValue('新的工作草稿，留在这里');
    await expect(page.getByRole('button',{name:'分析代码库',exact:true})).toHaveAttribute('aria-pressed','true');
    await link.click();
    if (failed) await expect(box).toHaveValue(text);
    else await expect(page.getByRole('button',{name:'开始任务'})).toBeVisible();
    await page.getByRole('button',{name:'新对话',exact:true}).click();
    await expect(box).toHaveValue('新的工作草稿，留在这里');
    expect(posted).toEqual([text]);
    expect(sent).toEqual([]);
  });
}

test('从员工私聊发起后可收起整理窗口，晚到的结果不带走私聊草稿', async ({page}) => {
  await mock(page);
  let resolve!:()=>void;
  const wait = new Promise<void>(finish=>{resolve=finish;});
  const emp={id:'e1',name:'阿程',state:'ready',skills:['code'],projectIds:['p1']};
  await page.route('**/api/overview',route=>route.fulfill({json:{projects:[{id:'p1',name:'订单'}],employees:[emp],sessions:{inbox:[],active:[],recent:[]}}}));
  const writes:unknown[]=[];
  await page.route('**/api/chats/*/task-card',async route=>{
    writes.push(route.request().postDataJSON());
    await wait;
    return route.fulfill({json:{id:'draft',chatId,projectId:'p1',state:'paused',paused:{reason:'runtime_timeout'}}});
  });
  await page.goto('/#/v3/dm/e1?shell=3');
  const input=page.getByRole('textbox',{name:'私聊输入'});
  await input.fill('只在这里留存');
  await page.getByRole('button',{name:'交给这位员工'}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('textbox').fill('修复导入');
  await dialog.getByRole('button',{name:'生成任务卡'}).click();
  await dialog.getByRole('button',{name:'先做别的'}).click();
  await expect(dialog).not.toBeVisible();
  await expect(input).toHaveValue('只在这里留存');
  await input.fill('第二条私聊草稿');
  resolve();
  await expect(page.getByRole('link',{name:'查看暂停原因 · 订单'})).toBeVisible();
  await expect(page).toHaveURL(/#\/v3\/dm\/e1$/);
  await expect(input).toHaveValue('第二条私聊草稿');
  expect(writes).toEqual([expect.objectContaining({text:'修复导入',preferredEmployeeId:'e1'})]);
  await page.getByRole('button',{name:'关闭任务卡提示 订单'}).click();
  await expect(page.getByRole('region',{name:'任务卡进度'})).toHaveCount(0);
});

test('发起整理后项目被移除，晚到的任务卡不会出现在其他项目',async({page})=>{
  await mock(page);
  await page.clock.install();
  let revoked=false, release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  const other={id:'p2',name:'仓储'};
  await page.route('**/api/overview',route=>route.fulfill({json:{
    projects:revoked?[other]:[{id:'p1',name:'订单'},other],employees:[],sessions:{inbox:[],active:[],recent:[]},
  }}));
  await page.route('**/api/chats/*/task-card',async route=>{
    await wait;
    return route.fulfill({json:{id:'late',chatId,projectId:'p1',title:'旧项目修复',state:'proposed'}});
  });
  await page.goto('/#/v3?shell=3');
  const box=page.getByRole('textbox',{name:'输入消息'});
  await box.fill('帮我修复订单重复导入');
  await box.press('Enter');
  await expect(page.getByRole('region',{name:'任务卡进度'})).toBeVisible();
  revoked=true;
  await page.clock.fastForward(13000);
  await expect(page.getByRole('combobox',{name:'新对话关联项目'})).toHaveValue('p2');
  await box.fill('仓储草稿');
  const received=page.waitForResponse(response=>response.url().endsWith('/task-card'));
  release();
  await received;
  await expect(page.getByRole('region',{name:'任务卡进度'})).toHaveCount(0);
  await expect(page.getByText('旧项目修复')).toHaveCount(0);
  await expect(page).toHaveURL(/#\/v3$/);
  await expect(box).toHaveValue('仓储草稿');
});

test('交付详情定位文件、长行换行并把测试输出绑定到本版候选', async ({page}) => {
  await mock(page);
  let mismatched = false;
  const patch = ['src/import.mjs','test/check.mjs'].map(path =>
    'diff --git a/'+path+' b/'+path+'\n--- a/'+path+'\n+++ b/'+path+'\n@@ -1 +1 @@\n-before\n+'+'order'.repeat(70)+'\n').join('');
  const evidence={deliveryVersion:1,passed:true,commitSha:'b'.repeat(40),checks:[{text:'同一文件再次导入增加 0 行',result:'pass'}],
    tests:[{commandId:'run',cmd:'node test/check.mjs',status:'pass',exitCode:0,resultFormat:'starmate',passed:8,failed:0,
      log:{status:'available',text:'PASS 首次记录不变'}}]};
  await page.route('**/api/sessions/job',route=>route.fulfill({json:{
    ...groupData, task:{...groupData.task,workKind:'code'},evidence,
    deliveries:[{version:1,kind:'coding',status:'submitted',commitSha:mismatched?'a'.repeat(40):evidence.commitSha,
      codingArtifacts:{status:'available',files:[{path:'src/import.mjs'},{path:'test/check.mjs'}],
        patch:{status:'available',text:patch+'+partial_line',truncated:true}}}],
  }}));
  await page.route('**/api/sessions/job/team-timeline', route=>route.fulfill({json:{items:[]}}));
  await page.setViewportSize({width:1400,height:840});
  await page.goto('/#/v3/g/job?shell=3');
  const open=page.locator('.submitted-work').getByRole('button',{name:'看改动'});
  await open.click();
  const reader=page.getByRole('region',{name:'交付详情正文'});
  await expect(reader).toContainText('8 项测试通过');
  await expect(reader).toContainText('差异已截断');
  await expect(reader).not.toContainText('partial_line');
  await reader.getByText('本版验证记录',{exact:false}).click();
  await reader.getByText('测试输出',{exact:true}).click();
  await expect(reader.getByRole('region',{name:'node test/check.mjs 测试输出'})).toContainText('PASS 首次记录不变');
  await reader.getByRole('checkbox',{name:'已看 test/check.mjs'}).check();
  await reader.getByRole('button',{name:'定位到 test/check.mjs'}).click();
  const summary=reader.locator('summary').filter({hasText:'test/check.mjs'}).last();
  await expect(summary).toBeFocused();
  await expect(reader).toContainText('已看 1/2');
  await expect(reader.locator('details.dfile').last().locator('.dl').last()).toBeVisible();
  expect(await reader.locator('details.dfile').evaluateAll(nodes=>nodes.every(n=>n.scrollWidth<=n.clientWidth))).toBe(true);
  mismatched=true;
  await page.reload();
  await open.click();
  await expect(reader).toContainText('暂无与本版改动匹配的验证记录');
  await expect(page.getByText(/8 项测试通过/)).toHaveCount(0);
});

test('SkyCoder 的临时分工归入主任务，异常、单独可见和搜索命中的子任务仍可直达', async({page})=>{
  await mock(page);
  const root={projectId:'p1',id:'r',title:'核对结算规则',state:'running',employee:{id:'e1',name:'阿程'}};
  const sub={...root,id:'c',parentId:'r',title:'核查样例边界'};
  const gate={...sub,id:'a',title:'授权访问样例数据',state:'waiting',waitReason:'gate'};
  const failed={...sub,id:'f',title:'回归未通过',state:'failed'};
  await page.route('**/api/overview',route=>route.fulfill({json:{
    projects:[{id:'p1',name:'pay-service'}],employees:[],triggers:[],errors:[],
    sessions:{active:[root,sub,{...sub,id:'u',parentId:'other',title:'独立分工'}],inbox:[gate,failed],recent:[]},
  }}));
  await page.goto('/#/v3?shell=3');
  const nav=page.getByRole('complementary',{name:'工作台导航'});
  await expect(nav.getByText(root.title)).toBeVisible();
  await expect(nav.getByText(sub.title)).toHaveCount(0);
  for(const text of [gate.title,failed.title,'独立分工']) await expect(nav.getByText(text)).toBeVisible();
  await nav.getByRole('button',{name:'搜索工作台'}).click();
  await nav.getByRole('textbox',{name:'搜索工作台'}).fill('样例边界');
  await expect(nav.getByText(sub.title)).toBeVisible();
  await expect(nav.getByText(root.title)).toHaveCount(0);
});

test('SkyCoder 报告首周默认预览本周，手动切到上岗前仍保留所选周期', async ({ page }) => {
  await mock(page);
  await page.clock.setFixedTime(new Date('2025-01-01T02:00:00Z'));
  await page.route('**/rd-api/api/settings/kstaff/schedule', route =>
    route.fulfill({ json: { employeeCode: 'demo', stopped: false, schedule: null } }));
  await page.route('**/rd-api/api/settings/kstaff?*', route => {
    const current = new URL(route.request().url()).searchParams.get('period') === '2025-01-01';
    return route.fulfill({ json: {
      subject: '星伴', employeeCode: 'demo', dataStart: '2025-01-01', reports: [],
      start: current ? '2024-12-30' : '2024-12-23', end: current ? '2025-01-05' : '2024-12-29',
      blocked: current ? '2025-01-06 起可上报。' : '该周期早于上岗日期，不能报送。',
      summary: { projects: 0, received: 0, children: 0, verified: 0, reviewed: 0, accepted: 0, firstPassRate: null, activity: [] },
    } });
  });
  await page.goto('/#/v3/admin/settings/kstaff?shell=3');
  const reports = page.getByRole('region', { name: 'SkyCoder 工作报告' });
  const date = reports.getByLabel('周期内任一天');
  await expect(date).toHaveValue('2025-01-01');
  await expect(reports).toContainText('从上岗日 2025-01-01 开始统计');
  await expect(reports).toContainText('2025-01-06 起可上报');
  await date.fill('2024-12-25');
  await expect(reports).toContainText('早于上岗日期');
  await expect(date).toHaveValue('2024-12-25');
});

test('SkyCoder 日周报可以按标题浏览，窄屏能读到完整的交付和待办', async ({ page }) => {
  await mock(page);
  const sections = [
    { title: '本周通过 3 项，1 项来自上周', content: '本周新接 2 项工作，另有 1 项上周送审的修复通过验收。' },
    { title: '还有 1 份报告待审', content: '运行环境核查报告已送审，等待负责人确认。' },
  ];
  await page.route('**/rd-api/api/settings/kstaff/schedule', route =>
    route.fulfill({ json: { employeeCode: 'demo', stopped: false, schedule: null } }));
  await page.route('**/rd-api/api/settings/kstaff?*', route => route.fulfill({ json: {
    subject: '星伴', employeeCode: 'demo', start: '2025-02-03', end: '2025-02-09', dataStart: '2025-02-03',
    blocked: '仅预览', reports: [{ kind: 'work-report', sections, blocked: null, receipt: null }],
    summary: { projects: 1, received: 2, children: 0, verified: 2, reviewed: 3, accepted: 3, firstPassRate: null, activity: [] },
  } }));
  await page.goto('/#/v3/admin/settings/kstaff?shell=3');
  const reports = page.getByRole('region', { name: 'SkyCoder 工作报告' });
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: 845 });
    for (const section of sections) {
      await expect(reports.getByRole('heading', { name: section.title })).toBeVisible();
      await expect(reports.getByText(section.content)).toBeVisible();
    }
    expect(await reports.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    await expect(reports.getByRole('button', { name: '自动上报 · 关闭' })).toBeVisible();
  }
});

test('从任务需求查看排版、原文和计划，按实际记录追溯自动接单和经验', async ({ page }) => {
  await mock(page);
  await page.addInitScript(() => localStorage.setItem('starmate-shell', '3'));
  const source = ['## 导入规则', '**按订单号去重**，保留 `source_id`。', '',
    '- [x] 首次导入', '- [ ] 重复导入', '', '[不可跳转](javascript:alert(1))', '![私有图](https://example.invalid/leak.png)'].join('\n');
  const code = 'const id = "' + 'unique-key'.repeat(18) + '";';
  const detail = ['### 验证示例', '```ts',code,'```','','| 批次 | 新增 |','| --- | ---: |','| 第二次 | 0 |'].join('\n');
  const task = { id:'intake', publicNumber:'T-24', title:'修复 **订单导入**', goal:source, projectId:'p1', projectName:'pay-service',
    employeeId:'e1', employeeName:'阿程', state:'done', workKind:'code', deliveryVersion:1, version:4, createdAt:now };
  const session = { gates:[], sandboxes:[], sourceKind:'task_card', sourceRef:{intakeRef:{issue:'81002', delegated:true}},
    memories:[{id:'prior',scope:'project',revision:2,text:'每次交付都要验证 **重复导入**。'}],
    memoryTrails:[
      {memoryId:'prior',revision:1,source:{taskId:'wrong',publicNumber:'T-17'},recent:[]},
      {memoryId:'prior',revision:2,source:{taskId:'first',publicNumber:'T-18'},recent:[]},
      ...['a','b'].map(memoryId=>({memoryId,revision:1,source:{taskId:'intake',publicNumber:'T-24'},
        recent:[{taskId:'last',publicNumber:'T-30',title:'补齐导入校验'}]})),
    ],
    proposedMemories:[{id:'next',scope:'project',version:1,text:'保留 **原始批次号**'}] };
  const items = [{id:'q',actor:{kind:'user'},kind:'request',text:source,taskId:task.id,publicNumber:task.publicNumber,at:now}];
  await page.route('**/rd-api/api/sessions/intake**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/team-timeline')) return route.fulfill({json:{rootTaskId:task.id,items}});
    if (!path.endsWith('/intake')) return route.fulfill({status:404,json:{}});
    return route.fulfill({json:{task,session,plan:{version:1,stages:[{name:'检查导入结果',detail}],acceptance:['第二次新增 **0 行**']},
      timeline:[{eventId:1,type:'timeline.step',at:now,summary:'读取导入规则',activity:{tool:'read'}},
        {eventId:2,type:'timeline.step',at:now,summary:'测试失败',activity:{tool:'command',exitCode:1}}],
      deliveries:[],questions:[],report:null,mr:null,evidence:null}});
  });
  await page.goto('/#/v3/g/intake?shell=3');
  const thread = page.getByRole('region',{name:'任务时间线'});
  await expect(page.getByRole('heading',{name:'修复 订单导入',exact:true})).toBeVisible();
  await expect(thread).toContainText('SkyCoder 自动接单');
  await expect(thread.getByRole('heading',{name:'导入规则'})).toBeVisible();
  await expect(thread.locator('strong')).toHaveText('按订单号去重');
  await expect(thread.locator('a, img')).toHaveCount(0);
  await thread.getByRole('button',{name:'查看原文'}).click();
  await expect(thread).toContainText('**按订单号去重**');
  await thread.getByRole('button',{name:'查看排版'}).click();
  const rail = page.getByRole('region',{name:'任务详情'});
  const trace = rail.getByRole('region',{name:'SkyCoder 工作与成长'});
  await expect(trace).toContainText('按授权自动接单 · Galaxy #81002');
  await expect(trace).toContainText('查阅 1 次 · 失败 1 次');
  await expect(trace).not.toContainText('执行命令 1 次');
  await expect(trace).toContainText('来自 T-18');
  await expect(trace).not.toContainText('T-17');
  await expect(trace).toContainText('近期有 1 个后续任务带入约定');
  await expect(trace).toContainText('1 条建议待确认');
  await rail.getByRole('button',{name:/开发计划/}).click();
  await expect(rail.getByRole('table').getByRole('cell',{name:'第二次'})).toBeVisible();
  const block = rail.getByRole('group',{name:'ts 代码'});
  await expect(block).toHaveText(code);
  await rail.getByRole('button',{name:'自动换行'}).click();
  expect(await block.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await rail.getByRole('button',{name:'‹ 任务',exact:true}).click();
  await trace.getByRole('link',{name:/成长记录/}).click();
  await expect(page.getByRole('link',{name:/补齐导入校验/})).toHaveCount(1);
  await expect(page.getByRole('link',{name:/经验来源 · T-18/})).toHaveAttribute('href','#/v3/brief/first');
  await page.getByRole('button',{name:'任务简报',exact:true}).click();
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:/自主工作/}).click();
  await expect(page.getByRole('heading',{name:'验证示例'})).toBeVisible();
  const main = page.getByRole('main');
  expect(await main.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await main.getByRole('group',{name:'ts 代码'}).press('ArrowRight');
  await expect(page.getByRole('heading',{name:'验证示例'})).toBeVisible();
  session.sourceRef.intakeRef.delegated = false;
  await page.goto('/#/v3/g/intake?shell=3');
  await page.setViewportSize({width:1440,height:900});
  await expect(trace).toContainText('人工确认接单');
  await expect(thread).not.toContainText('自动接单');
  await expect(trace).not.toContainText('自动接单');
});
