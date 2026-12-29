import { expect, test, type Page } from '@playwright/test';
import type { DiscoveryCommand, DiscoveryIdea, DiscoveryReport, DiscoveryView } from '@starmeta-ai/contracts/rd/browser';

const projects = [{ id: 'board', name: '交付工作台' }, { id: 'editor', name: '编排工具' }];
const at = '2026-12-23T08:00:00Z';
const example: DiscoveryIdea = {
  id: '478461c6-b74b-4b6e-8bd1-10d5de78c889', kind: 'problem', priority: 'high', horizon: 'now',
  title: '重试可能产生重复交付', observation: '两个项目都出现超时重试。', impact: '同一份结果会被处理两次。',
  proposal: '复用首次请求的编号。', counterpoint: '可能只是界面重复展示。', experiment: '重放同一请求，核对服务端记录。',
  measure: '每个请求仅写入一次。', evidence: ['S1','S2'], decision: null,
};
const opportunity: DiscoveryIdea = {
  ...example, id: 'fb898c39-053f-41ee-93aa-a8a887e65b5a', kind: 'opportunity', priority: 'medium', horizon: 'next',
  title: '把故障重放做成回归用例', proposal: '提取不含业务数据的重试场景。', evidence: ['S1','S3'],
};
const report: DiscoveryReport = {
  id: '599b41b8-9a25-4d7b-acd6-7ae1446c258e', createdAt: at, trigger: 'schedule',
  projects, summary: '优先核对重试记录，再评估自动回归。', ideas: [example,opportunity],
  team: [{ id: 'review', title: '反例复核', state: 'done' }], gaps: ['缺少用户反馈。'],
  signals: [
    { id: 'S1', projectId: 'board', kind: 'task', title: '请求超时', ref: 'T-1', detail: '请求超过一分钟。' },
    { id: 'S2', projectId: 'editor', kind: 'galaxy', title: '提交按钮重复点击', ref: '#9', detail: '耗时长时可重复点击。' },
    { id: 'S3', projectId: null, kind: 'research', title: '重试策略', ref: '方法介绍', detail: '复现超时案例。',
      url: 'https://example.com/retry' },
  ],
};
const previous: DiscoveryReport = { ...report, id: 'a8b92dd3-670b-4124-b54b-f70170bbb21c', summary: '上轮记录', createdAt: '2026-12-21T08:00:00Z' };
const initial: DiscoveryView = {
  version: 0, phase: 'idle', projects, focus: '', cadence: 'once', team: [], nextCheckAt: null,
  lastCheckedAt: null, issue: null, reports: [],
};
const completed: DiscoveryView = {
  ...initial, phase: 'completed', version: 3, cadence: 'weekly', lastCheckedAt: at, nextCheckAt: '2026-12-30T08:00:00Z',
  reports: [report, previous],
};

async function setup(page: Page, view: DiscoveryView, preview = false, goals = false) {
  const state = { view, dispatchable: projects.map(p => p.id), revoked: false, reads: 0, writes: [] as string[], commands: [] as DiscoveryCommand[] };
  await page.route('**/rd-api/api/**', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET') state.writes.push(path);
    if (path.endsWith('/overview')) return route.fulfill({ json: {
      projects, employees: [], sessions: { inbox: [], active: [], recent: [] }, triggers: [], inbox: [], active: [], recent: [],
      goals, discovery: true, personalAgent: true, dispatchableProjectIds:state.dispatchable, explorationProjectIds: ['board'], ...(preview ? {preview:{readOnly:true}} : {}),
    } });
    if (path.endsWith('/chats')) return route.fulfill({ json: {chats:[]} });
    if (goals && path.endsWith('/goals/unread')) return route.fulfill({ json: {unread:0} });
    if (goals && path.endsWith('/goals') && req.method()==='POST') return route.fulfill({
      status:409,json:{error:{message:'建议版本已变更，请重新采纳。'}},
    });
    if (goals && path.endsWith('/goals') && req.method()==='GET') return route.fulfill({ json: {
      simulated:false,goals:[],projects:projects.map(p=>({projectId:p.id,name:p.name,
        employees:[{id:'dev',name:'小林',analyze:true,code:true}]})),
    } });
    if (path.endsWith('/personal-agent/unread')) return route.fulfill({ json: {unread:0} });
    if (path.endsWith('/personal-agent')) return route.fulfill({ json: {items:[]} });
    if (!path.endsWith('/discovery')) return route.fulfill({ status: 404, json: {} });
    if (state.revoked) return route.fulfill({ status: 403, json: {error:{message:'探索权限已变更'}} });
    if (req.method() === 'POST') {
      const cmd: DiscoveryCommand = req.postDataJSON();
      state.commands.push(cmd);
      if (cmd.action === 'start') state.view = { ...initial, phase: 'researching', cadence: cmd.cadence, version: 1,
        team: [{ id: 'review', title: '反例复核', state: 'running' }] };
      if (cmd.action === 'decide') state.view = { ...completed, version: 4, reports: [{
        ...report, ideas: report.ideas.map(i => i.id === cmd.ideaId ? { ...i, decision: {verdict:cmd.verdict,reason:cmd.reason,at} } : i),
      }, previous] };
      if (cmd.action === 'pause') state.view = { ...completed, phase: 'paused', version: 4, nextCheckAt: null };
      if (cmd.action === 'resume') state.view = { ...completed, version: 5 };
    } else state.reads++;
    return route.fulfill({ json: state.view });
  });
  return state;
}

test('最新报告被撤回时，首个可见历史报告没有采纳、派工或委托入口',async ({page})=>{
  const archived:DiscoveryReport={...previous,ideas:[{...opportunity,decision:{verdict:'adopt',at}}]};
  const state=await setup(page,{...completed,actionableReportId:null,reports:[archived]},false,true);
  await page.goto('/#/v3/explore?shell=3');
  await expect(page.getByText('历史报告 · 只读')).toBeVisible();
  await expect(page.getByRole('article',{name:opportunity.title})).toBeVisible();
  await expect(page.getByRole('button',{name:/委托目标|修改决定|确认采纳|创建任务卡/})).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test('采纳迭代机会后只预填引用的项目与验收条件，离开即清空，未确认不派工',async ({page})=>{
  const state=await setup(page,completed,false,true);
  await page.goto('/#/v3/explore?shell=3');
  const idea=page.getByRole('article',{name:opportunity.title});
  await expect(idea).toBeVisible();
  await expect(idea.getByRole('button',{name:'委托目标'})).toHaveCount(0);
  await idea.getByRole('button',{name:'采纳',exact:true}).click();
  await idea.getByRole('button',{name:'确认采纳'}).click();
  await idea.getByRole('button',{name:'委托目标'}).click();
  await expect(page).toHaveURL(/#\/v3\/goals\/new$/);
  const text=page.getByLabel('希望 SkyCoder 负责什么');
  await expect(text).toHaveValue([opportunity.title,opportunity.proposal,opportunity.experiment].join('\n'));
  await expect(page.getByLabel('验收标准')).toHaveValue(opportunity.measure);
  await expect(page.getByLabel('负责项目')).toHaveValue('board');
  await expect(page.getByLabel('负责项目').locator('option[value="editor"]')).toHaveCount(0);
  await expect(page.getByLabel('工作类型')).toHaveValue('analysis');
  const draft=page.waitForRequest(r=>r.url().endsWith('/api/goals')&&r.method()==='POST');
  await page.getByRole('button',{name:'生成工作计划'}).click();
  expect((await draft).postDataJSON()).toMatchObject({action:'draft',brief:{projectId:'board',
    origin:{kind:'discovery',reportId:report.id,ideaId:opportunity.id},criterion:opportunity.measure}});
  await expect(page.getByRole('alert')).toContainText('建议版本已变更');
  await expect(text).toHaveValue(/故障重放/);
  await page.reload();
  await expect(text).toHaveValue('');
  expect(state.writes).toEqual(['/rd-api/api/discovery','/rd-api/api/goals']);
});

test('主动探索覆盖全部获准项目，不用指派员工，研究结束后可核对证据、采纳并预填个人草稿', async ({ page }) => {
  const state = await setup(page, initial);
  await page.goto('/#/v3?shell=3');
  await page.getByRole('combobox',{name:'新对话关联项目'}).selectOption('editor');
  await page.getByRole('button', {name:'主动工作',exact:true}).click();
  await expect(page).toHaveURL(/#\/v3\/explore$/);
  const scope = page.getByRole('region',{name:'探索范围'});
  await expect(scope).toContainText('编排工具');
  await expect(scope).toContainText('交付工作台');
  await expect(page.getByRole('link',{name:'交付工作台 →'})).toHaveAttribute('href','#/v3/explore/board');
  await expect(page.getByRole('combobox',{name:'负责员工'})).toHaveCount(0);
  expect(state.writes).toEqual([]);
  await page.getByRole('combobox',{name:'探索频率'}).selectOption('weekly');
  await page.getByRole('button',{name:'开启持续探索'}).click();
  await expect(page.getByRole('region',{name:'探索团队'})).toContainText(/反例复核\s*进行中/);
  expect(state.commands).toEqual([{action:'start',cadence:'weekly',focus:'',expectedVersion:0}]);
  state.view = completed;
  await expect(page.getByText(report.summary)).toBeVisible({timeout:8500});
  await page.getByRole('button',{name:'迭代机会'}).click();
  await expect(page.getByRole('article',{name:example.title})).toHaveCount(0);
  const card = page.getByRole('article',{name:opportunity.title});
  await card.getByText('反例与验证方案').click();
  await expect(card.getByText(opportunity.counterpoint)).toBeVisible();
  await expect(card).toContainText(opportunity.measure);
  await card.getByText('查看证据',{exact:false}).click();
  await expect(card.getByRole('link',{name:/重试策略/})).toHaveAttribute('href','https://example.com/retry');
  await card.getByRole('button',{name:'采纳',exact:true}).click();
  expect(state.commands).toHaveLength(1);
  await card.getByLabel('决定理由（选填）').fill('先做小规模验证');
  await card.getByRole('button',{name:'确认采纳'}).click();
  await card.getByRole('button',{name:'交给助理核对'}).click();
  await expect(page).toHaveURL(/#\/v3\/assistant\/new$/);
  await expect(page.getByLabel('事项标题')).toHaveValue(opportunity.title);
  await expect(page.getByLabel('探索建议')).toHaveValue(/提取不含业务数据的重试场景/);
  expect(state.commands[1]).toEqual({action:'decide',expectedVersion:3,reportId:report.id,ideaId:opportunity.id,verdict:'adopt',reason:'先做小规模验证'});
  expect(state.writes).toEqual(['/rd-api/api/discovery','/rd-api/api/discovery']);
  await page.reload();
  await expect(page.getByLabel('事项标题')).toHaveValue('');
});

test('移动端深色模式切换来源和历史报告，暂停与恢复后权限撤销会清空卡片', async ({ page }) => {
  await page.setViewportSize({width:390,height:844});
  await page.emulateMedia({colorScheme:'dark'});
  const state = await setup(page, completed);
  await page.goto('/#/v3/explore?shell=3');
  const panel = page.getByRole('main',{name:'SkyCoder 主动探索'});
  await expect(panel).toContainText(report.summary);
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await panel.getByRole('button',{name:'资料来源'}).click();
  await panel.getByLabel('按项目筛选').selectOption({label:'仅公开资料'});
  const sources = panel.getByRole('region',{name:'资料来源'});
  await expect(sources).toContainText('重试策略');
  await expect(sources).not.toContainText('提交按钮重复点击');
  await panel.getByLabel('查看历史报告').selectOption(previous.id);
  await expect(panel).toContainText(previous.summary);
  await expect(panel.getByRole('button',{name:'创建任务卡'})).toHaveCount(0);
  await expect(panel.getByRole('button',{name:'采纳',exact:true})).toHaveCount(0);
  expect(await panel.locator('.xp-scroll').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await panel.getByLabel('查看历史报告').selectOption('');
  await panel.getByRole('button',{name:'暂停'}).click();
  await expect(panel.getByRole('button',{name:'恢复探索'})).toBeVisible();
  await expect(panel.getByRole('button',{name:'创建任务卡'})).toHaveCount(0);
  await panel.getByRole('button',{name:'恢复探索'}).click();
  await expect(panel.getByRole('button',{name:'暂停'})).toBeVisible();
  expect(state.commands).toEqual([{action:'pause',expectedVersion:3},{action:'resume',expectedVersion:4}]);
  state.revoked = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(panel.getByRole('alert')).toContainText('探索权限已变更');
  await expect(panel).not.toContainText(report.summary);
  await expect(panel.getByRole('article')).toHaveCount(0);
});

test('只读预览不拉取个人探索记录，也不能启动研究', async ({ page }) => {
  const state = await setup(page, completed, true);
  await page.goto('/#/v3/explore?shell=3');
  await expect(page.getByText('只读预览不提供主动探索。')).toBeVisible();
  await expect(page.getByRole('button',{name:'主动探索'})).toHaveCount(0);
  expect(state.reads).toBe(0);
  expect(state.writes).toEqual([]);
});

test('采纳后按依据和观测周期推荐下一步，刷新后直接查看本人已有的任务和目标',async({page})=>{
  const decision={verdict:'adopt',at} as const;
  const monitor={...example,id:'889b41b8-9a25-4d7b-acd6-7ae1446c258e',title:'跟踪提交失败率',decision,measure:'连续两周记录失败率'};
  const current={...report,ideas:[{...example,decision,experiment:'离线重放连续三次失败的请求，核对暂停条件。'},
    {...opportunity,decision},monitor]};
  const state=await setup(page,{...completed,reports:[current]},false,true);
  await page.goto('/#/v3/explore?shell=3');
  const actions=(title:string)=>page.getByRole('article',{name:title}).locator('.discovery-next');
  await expect(actions(example.title).getByRole('button').first()).toHaveText('创建任务卡');
  await expect(actions(opportunity.title)).toContainText('推荐先补证据');
  await expect(actions(opportunity.title).getByRole('button').first()).toHaveText('交给助理核对');
  await expect(actions(monitor.title).getByRole('button').first()).toHaveText('委托目标');
  const common={reportId:report.id,projectId:'board'};
  const goalId='119b41b8-9a25-4d7b-acd6-7ae1446c258e';
  state.view={...state.view,links:[
    {...common,ideaId:monitor.id,kind:'goal',goalId,state:'active'},
    {...common,ideaId:example.id,kind:'task',taskId:'t1',state:'review'},
    {...common,ideaId:opportunity.id,kind:'card',chatId:goalId,state:'proposed'},
  ]};
  await page.reload();
  await expect(actions(example.title).getByRole('link',{name:/成果待审/})).toHaveAttribute('href','#/v3/g/t1');
  await expect(actions(monitor.title).getByRole('link',{name:/目标 · 推进中/})).toHaveAttribute('href',new RegExp(goalId));
  await expect(actions(opportunity.title).getByRole('link',{name:/尚未开工/})).toHaveAttribute('href','#/v3/chat/'+goalId);
  await expect(page.getByRole('button',{name:/创建任务卡|委托目标/})).toHaveCount(0);
  expect(state.writes).toEqual([]);
});

test('可验证的跨项目建议需选项目，确认只生成一次任务卡，返回复用同一草稿', async ({ page }) => {
  const state = await setup(page, completed);
  const chat = { id:'22345678-1234-4234-9234-123456789abc', title:'重复交付', projectId:'editor', createdAt:at, updatedAt:at };
  const requests: unknown[] = [];
  await page.route('**/api/chats', route => {
    if (route.request().method() === 'GET') return route.fulfill({json:{chats:requests.length ? [chat] : []}});
    requests.push(route.request().postDataJSON());
    return route.fulfill({json:chat});
  });
  await page.route('**/api/chats/*/stream', route => route.fulfill({contentType:'text/event-stream',
    body:'event: snapshot\ndata: ' + JSON.stringify({ chat, turns:[] }) + '\n\n'}));
  await page.route('**/api/chats/*/task-card', route => {
    if (route.request().method() === 'POST') requests.push(route.request().postDataJSON());
    return route.fulfill({json:{id:'card',chatId:chat.id,projectId:chat.projectId,title:example.title,state:'proposed',
      workType:'bugfix',requestText:'验证重试',acceptance:[example.measure],assignments:[],signals:[]}});
  });
  await page.goto('/#/v3/explore?shell=3');
  const idea = page.getByRole('article',{name:example.title});
  const create = idea.getByRole('button',{name:'创建任务卡'});
  await create.click();
  const dialog = page.getByRole('dialog',{name:'从探索建议创建任务卡'});
  const submit = dialog.getByRole('button',{name:'生成任务卡'});
  await expect(submit).toBeDisabled();
  await expect(dialog.getByRole('textbox')).toHaveValue(/重放同一请求[\s\S]*每个请求仅写入一次/);
  await dialog.getByRole('button',{name:'取消'}).click();
  expect(requests).toEqual([]);
  await create.click();
  await dialog.getByRole('combobox').selectOption('editor');
  await dialog.getByRole('textbox').fill('验证重试');
  expect(requests).toEqual([]);
  await submit.evaluate(el => { (el as HTMLButtonElement).click(); (el as HTMLButtonElement).click(); });
  await expect(page.getByRole('button',{name:'开始任务'})).toBeVisible();
  await page.getByRole('button',{name:'主动工作',exact:true}).click();
  await expect(idea.getByRole('link',{name:/查看已生成的任务卡/})).toHaveAttribute('href','#/v3/chat/' + chat.id);
  await expect(create).toHaveCount(0);
  expect(requests).toEqual([{projectId:'editor',discovery:{reportId:report.id,ideaId:example.id}},
    {text:'验证重试',requestId:expect.any(String)}]);
  expect(state.writes).toEqual([]);
});

test('采纳可开启任务卡提示，观察和不采纳不提示，提交前重新核对项目权限', async ({ page }) => {
  const state = await setup(page, { ...completed, reports: [{ ...report, ideas: [
    { ...example,decision:{verdict:'watch',at} },
    { ...opportunity,priority:'low',horizon:'later',decision:{verdict:'adopt',at} },
    { ...example,id:'488461c6-b74b-4b6e-8bd1-10d5de78c889',title:'不采纳的建议',decision:{verdict:'reject',at} },
  ] }] });
  await page.goto('/#/v3/explore?shell=3');
  const prompt = page.getByRole('button',{name:'创建任务卡'});
  await expect(page.getByRole('article',{name:opportunity.title})).toContainText('建议已采纳');
  await expect(prompt).toHaveCount(1);
  await prompt.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('combobox')).toHaveValue('board');
  state.dispatchable = [];
  await dialog.getByRole('button',{name:'生成任务卡'}).click();
  await expect(dialog.getByRole('alert')).toContainText('项目权限已变化');
  expect(state.writes).toEqual([]);
  await page.reload();
  await expect(page.getByText(report.summary)).toBeVisible();
  await expect(prompt).toHaveCount(0);
  expect(state.writes).toEqual([]);
});
