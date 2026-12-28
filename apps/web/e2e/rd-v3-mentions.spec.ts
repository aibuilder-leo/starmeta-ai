import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const employees = ['阿程', '小禾', 'Leo', '阿林', '小北', '未入群', '同名', '同名'].map((name, i) => ({
  id: 'e' + i, name, color: '#356355', state: i === 4 ? 'offline' : 'ready', projectIds: ['p1'], templateName: i === 1 ? '代码评审' : '开发',
}));
async function visit(page: Page, kind: 'group' | 'empty' | 'task' | 'review' | 'fail' = 'group', growth: boolean | 'unselected' = false) {
  const taskGroup = kind === 'task' || kind === 'review';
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
      task: { id: 't1', publicNumber: 'T-1', title: '对账', employeeId: 'e1', projectName: '订单',
        state: kind === 'review' ? 'review' : 'running', version: 8, deliveryVersion: kind === 'review' ? 2 : 0 },
      plan: null, timeline: [], deliveries: kind === 'review' ? [{ version: 2, status: 'submitted', kind: 'coding' }] : [],
      ...(growth ? { p1Features: { growth: true, canDecideDelivery: true } } : {}),
      questions: [], report: null, mr: null, evidence: null, session: { gates: [], sandboxes: [],
        ...(growth === true ? { memories: [
          { id: 'm1', revision: 2, scope: 'project', text: '覆盖边界条件' },
          { id: 'm2', revision: 1, scope: 'employee', text: '日志格式' },
          { id: 'm3', revision: 4, scope: 'employee', text: '输入校验' },
        ] } : {}),
        taskCard: kind === 'review' ? { stage: 'build', reviewEmployeeId: 'e0' } : null },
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
  await page.goto('/#/v3/' + (taskGroup ? 'g/t1' : 'groups/g1') + '?shell=3');
  const input = page.getByRole('textbox', { name: taskGroup ? '在群里说话' : '群消息' });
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

test('从群备注填写返工意见后仍需确认，取消会还原未发的消息',async({page})=>{
  const {input,posted}=await visit(page,'review');
  const text='输入 0 返回周日，这是之前的做法。';
  await page.route('**/sessions/t1/team-timeline*',route=>route.fulfill({json:{items:[
    {id:'note1',taskId:'t1',at:'2026-01-01T00:00:00Z',kind:'message',actor:{kind:'user'},supplement:'note',text},
  ]}}));
  await page.reload();
  await input.fill('未发的想法');
  await page.getByRole('button',{name:'用作 v2 退回意见'}).click();
  await expect(input).toHaveValue(text);
  await page.locator('.composer-wrap').getByRole('button',{name:'取消'}).click();
  await expect(input).toHaveValue('未发的想法');
  expect(posted).toEqual([]);
});

test('企业退回未选入经验也能填写补救分钟，空值和零分开', async ({ page }) => {
  const { input, posted } = await visit(page, 'review', 'unselected');
  const open = page.getByRole('button', { name: '要改…' });
  await open.click();
  const minutes = page.getByRole('textbox', { name: /本次人工补救/ });
  const submit = page.getByRole('button', { name: '提交退回意见' });
  await input.fill('补充对账测试');
  await minutes.fill('10081');
  await expect(submit).toBeDisabled();
  await minutes.fill('1.5');
  await input.press('Enter');
  expect(posted).toEqual([]);
  await minutes.fill('0');
  await submit.click();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]?.body).toEqual({ expectedVersion: 8, decision: 'reject', comment: '补充对账测试', remediationMinutes: 0 });
});

test('三栏退回按经验修订分别记录同因、无关和未判定，取消后不复用旧判断', async ({ page }) => {
  const { input, posted } = await visit(page, 'review', true);
  const open = page.getByRole('button', { name: '要改…' });
  await open.click();
  const field = page.getByRole('group', { name: '退回原因与本次选入的经验有关吗？' });
  const first = field.getByRole('combobox', { name: /边界条件/ });
  await first.selectOption('same_cause');
  const minutes = page.getByRole('textbox', { name: /本次人工补救/ });
  await minutes.fill('30');
  await page.locator('.composer-wrap').getByRole('button', { name: '取消' }).click();
  await open.click();
  await expect(first).toHaveValue('unknown');
  await expect(minutes).toHaveValue('');
  await first.selectOption('same_cause');
  await field.getByRole('combobox', { name: /日志格式/ }).selectOption('unrelated');
  await input.fill('补测边界');
  await page.getByRole('button', { name: '提交退回意见' }).click();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]).toEqual({ path: 'sessions/t1/deliveries/2/decision', body: {
    expectedVersion: 8, decision: 'reject', comment: '补测边界',
    memoryFeedback: [
      { memoryId: 'm1', revision: 2, outcome: 'same_cause' }, { memoryId: 'm2', revision: 1, outcome: 'unrelated' },
      { memoryId: 'm3', revision: 4, outcome: 'unknown' },
    ],
  } });
});

test('退回交付必须填写意见，预填和多人标注不能提交，输入法确认也不会触发退回', async ({ page }) => {
  const { input, posted } = await visit(page, 'review');
  await page.getByRole('button', { name: '要改…' }).click();
  const submit = page.getByRole('button', { name: '提交退回意见' });
  await expect(input).toHaveValue('@小禾 ');
  await expect(page.getByRole('textbox', { name: /本次人工补救/ })).toHaveCount(0);
  await expect(submit).toBeDisabled();
  await input.press('Enter');
  await input.fill(' ＠小禾、@阿程　\n\u200b');
  await expect(submit).toBeDisabled();
  await input.press('Enter');
  await input.fill('@小禾 ' + '改'.repeat(2001));
  await expect(submit).toBeDisabled();
  await input.press('Enter');
  const comment = '请补充对账测试\n项目约定：金额一律用分';
  await input.fill('@小禾 ＠阿程 ' + comment);
  await expect(page.locator('.mention-audience')).toContainText('另起一行');
  await expect(submit).toBeEnabled();
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  expect(posted).toEqual([]);
  await submit.click();
  await expect(submit).toHaveCount(0);
  expect(posted).toEqual([{ path: 'sessions/t1/deliveries/2/decision', body: { expectedVersion: 8, decision: 'reject', comment } }]);
});

test('取消退回后按普通群消息发送，重新填写意见后可回车退回', async ({ page }) => {
  const { input, posted } = await visit(page, 'review');
  const change = page.getByRole('button', { name: '要改…' });
  await change.click();
  await page.locator('.composer-wrap').getByRole('button', { name: '取消' }).click();
  await input.fill('@小禾 请核对');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(posted).toEqual([{ path: 'sessions/t1/messages', body: { text: '@小禾 请核对', expectedVersion: 8 } }]);
  await change.click();
  await input.fill('@小禾补测边界');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(posted[1]).toEqual({ path: 'sessions/t1/deliveries/2/decision', body: { expectedVersion: 8, decision: 'reject', comment: '补测边界' } });
});

test('侧栏点名同样会插入分隔符，选择后可以继续输入', async ({ page }) => {
  const { input, posted } = await visit(page);
  await input.fill('review');
  await page.getByRole('button',{name:'群组成员'}).click();
  await page.getByRole('button', { name: '@ 提问' }).first().click();
  await expect(input).toHaveValue('review @阿程 ');
  await expect(input).toBeFocused();
  await page.keyboard.insertText('@评审');
  await page.getByRole('option').click();
  await expect(input).toHaveValue('review @阿程 @小禾 ');
  expect(posted).toHaveLength(0);
});

type QuestionAccess = { denied?:boolean; hidden?:boolean; changed?:boolean; stale?:boolean };
async function pendingQuestions(page:Page, access:QuestionAccess={}) {
  const writes:{path:string; body:unknown}[]=[];
  let answered=false;
  await page.route('**/rd-api/api/**', async route=>{
    const req=route.request(), path=new URL(req.url()).pathname.replace('/rd-api/api/','');
    if(req.method()==='POST'){
      writes.push({path,body:req.postDataJSON()});
      if(path!=='sessions/t1/answers') return route.fulfill({status:400,json:{}});
      if(access.stale){
        access.changed=true;
        return route.fulfill({status:409,json:{error:{message:'问题已变更'}}});
      }
      answered=true;
      return route.fulfill({status:202,json:{ok:true}});
    }
    if(path==='overview') return route.fulfill({json:{projects:[{id:'p1',name:'支付'}],employees,
      inbox:[],active:[],recent:[],triggers:[]}});
    if(path==='chats')return route.fulfill({json:{chats:[]}});
    if(path==='sessions/t1/team-timeline')return route.fulfill({json:{items:[]}});
    if(path!=='sessions/t1')return route.fulfill({status:404,json:{}});
    if(access.hidden)return route.fulfill({status:404,json:{error:{message:'工作项不可见'}}});
    const prompts=['汇总单位',access.changed?'重新确认排序':'退款归属'];
    return route.fulfill({json:{
      task:{id:'t1',publicNumber:'T-1',title:'门店结账',employeeId:'e0',projectName:'支付',projectId:'p1',state:answered?'running':'waiting',
        waitReason:answered?null:'question',version:access.changed?9:8,deliveryVersion:1},
      plan:null,timeline:[],deliveries:[],report:null,mr:null,evidence:null,session:{gates:[],sandboxes:[]},
      questions:answered?[]:prompts.map((prompt,i)=>({id:'q'+i,prompt,options:[{id:'a',label:i?'按退款日':'按分',recommended:true}]})),
      p1Features:{canAnswer:!answered&&!access.denied},
      ...access.denied&&{handling:{kind:'question',actionableByMe:false,reason:'responsible_only',since:new Date().toISOString(),
        handlers:[{userId:'handler',displayName:'小明',role:'owner'}]}},
    }});
  });
  await page.goto('/#/v3/g/t1?shell=3');
  const box=page.getByRole('form',{name:'阻塞问题'});
  await expect(box).toBeVisible({timeout:4500});
  return {box,writes};
}

test('任务群逐题回答，选项与自由输入一次提交到当前任务，普通消息保持独立', async ({page})=>{
  const {box,writes}=await pendingQuestions(page);
  await expect(box).toContainText('提交后员工会接着处理');
  const submit=box.getByRole('button',{name:'提交回答'});
  await expect(submit).toBeDisabled();
  const original=page.getByLabel('在群里说话');
  await original.fill('留作补充的事情');
  await box.getByRole('button',{name:/按分/}).click();
  await expect(submit).toBeDisabled();
  await box.getByRole('group',{name:'退款归属'}).getByRole('button',{name:'自己写'}).click();
  await box.getByLabel('你的回答').fill('   ');
  await expect(submit).toBeDisabled();
  await box.getByLabel('你的回答').fill(' 按原始交易日归属 ');
  await expect(submit).toBeEnabled();
  await page.setViewportSize({width:360,height:750});
  expect(await box.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  expect((await new AxeBuilder({page}).include('.task-questions').analyze()).violations).toEqual([]);
  await submit.click();
  await expect(box).toHaveCount(0);
  await expect(original).toHaveValue('留作补充的事情');
  expect(writes).toEqual([{path:'sessions/t1/answers',body:{expectedVersion:8,answers:[
    {questionId:'q0',optionId:'a'},{questionId:'q1',text:'按原始交易日归属'},
  ]}}]);
});

test('任务群只读成员看到处理人，失去任务访问后隐藏旧问题及时间线',async({page})=>{
  await page.clock.install();
  const access:QuestionAccess={denied:true};
  const {box,writes}=await pendingQuestions(page,access);
  await expect(box).toContainText('小明');
  await expect(box).not.toContainText('提交后员工会接着处理');
  await expect(box.getByRole('button',{name:'提交回答'})).toHaveCount(0);
  await expect(box.getByRole('button',{name:/按分/})).toBeDisabled();
  await expect(page.getByText('有问题等你回答')).toHaveCount(0);
  access.hidden=true;
  await page.clock.fastForward(11000);
  await expect(box).toHaveCount(0);
  await expect(page.getByText('门店结账')).toHaveCount(0);
  await expect(page.getByText('退款归属')).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('同一个问题编号刷新内容后，任务群不会把原选项提交给新问题',async({page})=>{
  const {box,writes}=await pendingQuestions(page,{stale:true});
  await box.getByRole('button',{name:/按分/}).click();
  await box.getByRole('button',{name:/按退款日/}).click();
  const submit=box.getByRole('button',{name:'提交回答'});
  await submit.click();
  await expect(box).toContainText('重新确认排序');
  await expect(submit).toBeDisabled();
  await expect(box.getByRole('button',{name:/按分/})).toHaveAttribute('aria-pressed','false');
  expect(writes).toHaveLength(1);
});
