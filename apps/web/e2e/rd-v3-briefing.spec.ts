import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { sessionView } from './fixtures/v3';

const staff = {id:'e1',name:'阿程',state:'ready',projectIds:['north'],color:'#00614d',templateName:'全栈工程师'};
const project = {id:'north',name:'北区结算'};
const second = {id:'south',name:'南区接入'};
const started = (time:number) => new Date(Date.now()-time*60_000).toISOString();
function item(id:string,title:string,state:string,ago:number) {
  return {id,publicNumber:'T-'+id,projectId:project.id,employeeName:staff.name,employeeId:staff.id,
    employee:staff,title,state,updatedAt:started(ago),waitReason:null};
}

const decision = {
  ...item('10','批量退款的高风险操作','waiting',400),waitReason:'gate',
  handling:{kind:'gate',actionableByMe:false,since:started(420),reason:'initiator_cannot_approve',
    handlers:[{userId:'p2',displayName:'沈工',role:'approver'}]},
  attention:{kind:'gate',text:'需要你确认'},
};
const answer = { ...item('12','日结没有订单是否记作零','waiting',6), waitReason:'question',
  handling:{kind:'question',since:started(70),actionableByMe:true,handlers:[]} };
const review = { ...item('13','核对退款文件','review',11),
  handling:{kind:'review',since:started(17),actionableByMe:true,handlers:[]} };
const prior = item('9','对账流水单','done',125);
const other = {...item('8','南区回调登记','done',12),projectId:second.id};
const live = item('15','复核交易记录','verifying',5);

type State = {inbox:unknown[]; active:unknown[]; recent:unknown[]; handoffInbox?:unknown[]; preview?:boolean; revoke?:boolean; offline?:boolean};
async function openHome(page:Page, records:State){
  const writes:string[]=[];
  await page.route('**/rd-api/api/**',r=>{
    const req=r.request(),path=new URL(req.url()).pathname;
    if (req.method()!=='GET') writes.push(req.method());
    if(records.offline && path.endsWith('/overview'))return r.fulfill({status:503,json:{}});
    if(path.endsWith('/overview'))return r.fulfill({json:{
      projects:records.revoke?[second]:[project,second],employees:records.revoke?[]:[staff],
      sessions:{inbox:records.inbox,active:records.active,recent:records.recent},
      handoffInbox:records.handoffInbox??[],
      ...(records.preview ? {preview:{readOnly:true}} : {}),
      explorationProjectIds: [project.id],
      inbox:[{...review,title:'被替换的历史待办'}], active:[],recent:[],triggers:[],
    }});
    if(path.endsWith('/chats'))return r.fulfill({json:{chats:[]}});
    return r.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3?shell=3');
  const box=page.getByRole('region',{name:'项目交接'});
  await expect(page.getByRole('combobox',{name:'新对话关联项目'})).toBeVisible();
  return {box,writes};
}

test('首页把待接手和同一项审阅合并，交接撤回后不能确认旧邀请',async({page})=>{
  const invitation={taskId:review.id,projectId:project.id,title:review.title,publicNumber:review.publicNumber,
    handoffId:'old',createdAt:started(4),sender:{displayName:'沈工'}};
  const records={inbox:[review],active:[review],recent:[],handoffInbox:[invitation]};
  const {box,writes}=await openHome(page,records);
  await expect(box).toContainText('1 项等你处理');
  await expect(box.getByRole('link',{name:/去审阅/})).toHaveCount(0);
  await page.route('**/api/sessions/13',r=>r.fulfill({json:{workHandoffs:{handoffs:[]}}}));
  await box.getByRole('button',{name:'查看交接并接手'}).click();
  await expect(box).toContainText('交接已变化');
  await expect(box.getByRole('button',{name:'确认接手',exact:true})).toHaveCount(0);
  records.handoffInbox=[];
  await box.getByRole('button',{name:'刷新'}).click();
  await expect(box.getByRole('link',{name:/去审阅/})).toBeVisible();
  expect(writes).toEqual([]);
});

test('首页先显示我能处理的最早待办，分清同事的权限，切换项目不会混入旧记录',async({page})=>{
  const {box,writes}=await openHome(page,{inbox:[decision,review,answer],active:[answer,live],recent:[review,prior,other]});
  await expect(box).toBeVisible({timeout:3500});
  await expect(box).toContainText('2 项等你处理');
  await expect(box).toContainText(answer.title);
  await expect(box).toContainText('已等 1 小时');
  await expect(box.getByRole('link',{name:/去回答/})).toHaveAttribute('href','#/v3/g/12');
  await expect(box).not.toContainText(other.title);
  await expect(box).not.toContainText('被替换的历史待办');
  await expect(box.getByRole('link',{name:/去审阅/})).toHaveAttribute('href','#/v3/g/13?focus=diff');
  await box.getByRole('button',{name:'查看其余 1 项'}).click();
  await expect(box.getByText(answer.title,{exact:true})).toHaveCount(1);
  await expect(box).toContainText('沈工');
  await expect(box).toContainText('发起人不能批准自己的高风险操作');
  await expect(box).not.toContainText('需要你确认');
  await expect(box.getByRole('link',{name:/查看审批/})).toHaveCount(0);
  await expect(box.locator('a[href="#/v3/g/10"]')).toHaveAccessibleName(/查看任务/);
  expect((await new AxeBuilder({page}).include('.work-briefing').analyze()).violations).toEqual([]);
  await page.getByRole('combobox',{name:'新对话关联项目'}).selectOption('south');
  await expect(box).toContainText(other.title);
  await expect(box).not.toContainText(answer.title);
  await expect(box).not.toContainText('沈工');
  await expect(box.getByRole('link',{name:/任务小结/})).toHaveAttribute('href','#/v3/brief/8?summary=1');
  expect(writes).toEqual([]);
});

test('侧栏只汇总可见项目内本人能处理的事项，查看审批定位主区且不提交决定', async ({ page }) => {
  const mine = { ...item('tsk_1', '实现健康检查接口', 'waiting', 20), waitReason: 'gate',
    handling: { kind: 'gate', actionableByMe: true, since: started(20), handlers: [] } };
  const southern = { ...review, projectId: second.id };
  const revoked = { ...answer, projectId: 'revoked' };
  const { box, writes } = await openHome(page, { inbox: [decision, mine, southern, revoked], active: [], recent: [] });
  const target = '#/v3/g/tsk_1?focus=gate';
  await expect(box.getByRole('link', { name: /查看审批/ })).toHaveAttribute('href', target);
  const button = page.getByRole('button', { name: '等你处理 2', exact: true });
  const exploration = page.getByRole('button', { name: '主动工作', exact: true });
  const idleBackground = await exploration.evaluate(element => getComputedStyle(element).backgroundColor);
  await expect(page.getByRole('complementary', { name: '工作台导航' })).not.toContainText(revoked.title);
  await button.click();
  const inbox = page.getByRole('region', { name: '我的待办' });
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  await expect(inbox).toBeFocused();
  const activeBackground = await button.evaluate(element => getComputedStyle(element).backgroundColor);
  expect(activeBackground).not.toBe(idleBackground);
  await expect(exploration).not.toHaveAttribute('aria-current', 'page');
  await expect(exploration).toHaveCSS('background-color', idleBackground);
  await expect(inbox.getByRole('link')).toHaveCount(2);
  await expect(inbox).toContainText(southern.title);
  await expect(inbox).not.toContainText(decision.title);
  await expect(inbox).not.toContainText(revoked.title);
  expect((await new AxeBuilder({ page }).include('.nav-inbox').analyze()).violations).toEqual([]);
  const entry = inbox.getByRole('link', { name: /查看审批/ });
  await expect(entry).toHaveAttribute('href', target);
  await expect(entry).toHaveAccessibleName(/北区结算/);
  const base = sessionView();
  await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({ json: {
    ...base, task: { ...base.task, ...mine, projectName: project.name },
    p1Features: { approvableGateIds: ['gate_1'] },
  } }));
  await page.route('**/rd-api/api/sessions/tsk_1/team-timeline*', route => route.fulfill({ json: { items: [] } }));
  await entry.click();
  await expect(inbox).toBeHidden();
  const card = page.getByRole('region', { name: '操作审批' });
  await expect(card).toBeFocused();
  await button.click();
  await entry.click();
  await expect(card).toBeFocused();
  expect(writes).toEqual([]);
});

test('去审阅直达报告，同一任务再次进入保留未发的群消息，打开不提交决定', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('starmate-shell-collapsed', JSON.stringify({c3:true})));
  const mine = {...review, id:'tsk_1', workKind:'analysis'};
  const {box,writes}=await openHome(page,{inbox:[mine],active:[],recent:[]});
  const base=sessionView();
  const report={conclusion:'重复订单未去重。',recommendation:'按渠道和订单号查重。',claims:[],unreadSystems:[],notRuledOut:[]};
  await page.route('**/rd-api/api/sessions/tsk_1', route=>route.fulfill({json:{
    ...base,task:{...base.task,...mine,deliveryVersion:1},session:{...base.session,gates:[]},
    evidence:{...base.evidence,deliveryVersion:1},
    deliveries:[{version:1,kind:'report',status:'submitted',report}],
  }}));
  await page.route('**/rd-api/api/sessions/tsk_1/team-timeline*', route=>route.fulfill({json:{items:[]}}));
  await box.getByRole('link',{name:/去审阅/}).click();
  const reportPane=page.getByRole('region',{name:'交付详情正文'});
  await expect(reportPane).toContainText(report.conclusion);
  await expect(reportPane.getByRole('button',{name:'通过',exact:true})).toBeVisible();
  const message=page.getByRole('textbox',{name:'在群里说话'});
  await message.fill('这段话还没有发出去');
  await page.goto('/#/v3/g/tsk_1');
  await expect(reportPane).toBeHidden();
  const reopen=async()=>{
    await page.getByRole('button',{name:'等你处理 1',exact:true}).click();
    await page.getByRole('region',{name:'我的待办'}).getByRole('link',{name:/去审阅/}).click();
    await expect(reportPane).toContainText(report.conclusion);
    await expect(message).toHaveValue('这段话还没有发出去');
  };
  await reopen();
  await page.getByRole('button',{name:'‹ 任务',exact:true}).click();
  await expect(reportPane).toBeHidden();
  await reopen();
  await page.setViewportSize({width:390,height:844});
  await reportPane.getByRole('button',{name:'回到任务群'}).click();
  await expect(message).toBeVisible();
  await page.locator('main').getByRole('button',{name:'要改…'}).click();
  await expect(message).not.toHaveValue('这段话还没有发出去');
  await message.fill('先补一条跨渠道测试');
  await page.locator('main').getByRole('button',{name:'取消',exact:true}).click();
  await expect(message).toHaveValue('这段话还没有发出去');
  expect(writes).toEqual([]);
});

test('项目页与纪要的导航沿用可见项目，历史对话仍绑定原项目', async ({ page }) => {
  const chat = { id:'11111111-1111-4111-8111-111111111111', projectId:project.id, title:'北区历史讨论',
    createdAt:started(60), updatedAt:started(60) };
  const secondChat = { ...chat, id:'22222222-2222-4222-8222-222222222222', projectId:second.id, title:'南区新对话' };
  const turn = {id:'00000000-0000-4000-8000-000000000001', text:'北区问题', reply:'已答复', state:'completed', createdAt:started(59)};
  const created: unknown[] = [];
  await page.route('**/rd-api/api/**', r => {
    const req = r.request(), path = new URL(req.url()).pathname;
    if (path.endsWith('/overview')) return r.fulfill({json:{projects:[project,second],employees:[staff],
      sessions:{inbox:[],active:[],recent:[prior,other]}}});
    if (path.endsWith('/collaboration')) return r.fulfill({json:{meetings:true}});
    if (path.endsWith('/meetings')) return r.fulfill({json:{notes:[]}});
    if (path.endsWith('/systems')) return r.fulfill({json:{systems:[]}});
    if (path.endsWith('/chats')) {
      if (req.method()==='GET') return r.fulfill({json:{chats:[chat]}});
      created.push(req.postDataJSON());
      return r.fulfill({json:secondChat});
    }
    if (path.endsWith('/messages')) return r.fulfill({json:{...turn,text:'只在南区发送'}});
    if (path.endsWith('/stream')) return r.fulfill({contentType:'text/event-stream',body:'event: snapshot\ndata: '+
      JSON.stringify(path.includes(secondChat.id) ? {chat:secondChat,turns:[{...turn,text:'只在南区发送'}]} : {chat,turns:[turn]})+'\n\n'});
    return r.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3?shell=3');
  const picker = page.getByRole('combobox',{name:'新对话关联项目'});
  const nav = (name:string) => page.getByRole('button',{name,exact:true});
  const input = page.getByLabel('输入消息');
  await expect(picker).toHaveValue('north');
  await input.fill('只在北区发送');
  await picker.selectOption('south');
  await expect(input).toHaveValue('');
  await picker.selectOption('north');
  await expect(input).toHaveValue('只在北区发送');

  await nav(second.name).click();
  await expect(page.getByRole('heading',{name:second.name,level:1})).toBeVisible();
  await nav('会议纪要').click();
  await expect(page).toHaveURL(/#\/v3\/meetings\/south$/);
  await expect(page.locator('.main-head .bind')).toContainText(second.name);
  await page.reload();
  await expect(page.locator('.main-head .bind')).toContainText(second.name);
  await nav('新对话').click();
  await expect(picker).toHaveValue('south');
  await expect(page.getByRole('region',{name:'项目交接'})).toContainText(other.title);
  await nav(chat.title).click();
  await expect(page.locator('.chat-heading .bind')).toContainText(project.name);
  await expect(page.getByText(turn.text,{exact:true})).toBeVisible();
  await expect(picker).toHaveCount(0);
  await nav('会议纪要').click();
  await expect(page).toHaveURL(/#\/v3\/meetings\/north$/);
  await nav(second.name).click();
  await expect(page.getByRole('heading',{name:second.name,level:1})).toBeVisible();
  await nav('新对话').click();
  await expect(picker).toHaveValue('south');
  await input.fill('只在南区发送');
  await input.press('Enter');
  await expect(page.locator('.chat-heading .bind')).toContainText(second.name);
  expect(created).toEqual([{projectId:'south'}]);

  await page.goto('/#/v3/admin/project/revoked/overview');
  await expect(page.getByText('项目不存在或当前账号不可见。')).toBeVisible();
  await expect(nav('会议纪要')).toHaveCount(0);
});

test('活跃任务优先于完成记录，状态更新后显示最新回放，撤权清除上一项目',async({page})=>{
  await page.clock.install();
  const records:State={inbox:[],active:[live],recent:[prior,other]};
  const {box,writes}=await openHome(page,records);
  await expect(box).toContainText(live.title);
  await expect(box).toContainText('验证中');
  await expect(box.getByRole('link',{name:/任务小结/})).toHaveCount(0);
  records.active=[];
  records.recent=[prior,{...live,state:'done'},other];
  await page.clock.fastForward(13000);
  await expect(box.getByRole('link',{name:/任务小结/})).toHaveAttribute('href','#/v3/brief/15?summary=1');
  await expect(box).not.toContainText('已验收');
  records.revoke=true;
  await page.clock.fastForward(13000);
  await expect(box).toContainText(other.title);
  await expect(box).not.toContainText(live.title);
  expect(writes).toEqual([]);
});

test('窄屏只读工作台明确谁可以处理，过长的任务名不挤出入口',async({page})=>{
  await page.setViewportSize({width:360,height:720});
  const {box,writes}=await openHome(page,{inbox:[{...decision,title:'退款'+'c'.repeat(170)}],active:[],recent:[],preview:true});
  await expect(box).toContainText('等待沈工处理');
  await expect(box).not.toContainText('等你处理');
  await expect(box.getByRole('link',{name:/查看任务/})).toBeVisible();
  expect(await box.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  const metadata = await box.locator('article p').boundingBox();
  const action = await box.getByRole('link').boundingBox();
  expect(action!.y).toBeGreaterThanOrEqual(metadata!.y + metadata!.height);
  expect((await new AxeBuilder({page}).include('.work-briefing').analyze()).violations).toEqual([]);
  expect(writes).toEqual([]);
});

test('没有当前项目的进展时不补示例，也不建议不存在的工作',async({page})=>{
  const {box,writes}=await openHome(page,{inbox:[],active:[],recent:[other]});
  await expect(box).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'今天要做什么？'})).toBeVisible();
  expect(writes).toEqual([]);
});

test('刷新失败收回过期动作，恢复后展示新状态，保留未发出的输入',async({page})=>{
  await page.clock.install();
  const records:State={inbox:[review],active:[],recent:[prior]};
  const {box,writes}=await openHome(page,records);
  await expect(box.getByRole('link',{name:/去审阅/})).toBeVisible();
  const input=page.getByLabel('输入消息');
  await input.fill('继续核对');
  records.offline=true;
  await page.clock.fastForward(13000);
  await expect(box).toHaveCount(0);
  await expect(page.getByRole('button', { name: /等你处理/ })).toHaveCount(0);
  await expect(input).toHaveValue('继续核对');
  records.offline=false;
  records.inbox=[];
  await page.clock.fastForward(13000);
  await expect(box.getByRole('link',{name:/任务小结/})).toBeVisible();
  await expect(box).not.toContainText(review.title);
  await expect(input).toHaveValue('继续核对');
  expect(writes).toEqual([]);
});
