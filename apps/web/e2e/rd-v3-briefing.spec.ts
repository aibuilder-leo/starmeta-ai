import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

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

type State = {inbox:unknown[]; active:unknown[]; recent:unknown[]; preview?:boolean; revoke?:boolean; offline?:boolean};
async function openHome(page:Page, records:State){
  const writes:string[]=[];
  await page.route('**/rd-api/api/**',r=>{
    const req=r.request(),path=new URL(req.url()).pathname;
    if (req.method()!=='GET') writes.push(req.method());
    if(records.offline && path.endsWith('/overview'))return r.fulfill({status:503,json:{}});
    if(path.endsWith('/overview'))return r.fulfill({json:{
      projects:records.revoke?[second]:[project,second],employees:records.revoke?[]:[staff],
      sessions:{inbox:records.inbox,active:records.active,recent:records.recent},
      ...(records.preview ? {preview:{readOnly:true}} : {}),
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

test('首页先显示我能处理的最早待办，分清同事的权限，切换项目不会混入旧记录',async({page})=>{
  const {box,writes}=await openHome(page,{inbox:[decision,review,answer],active:[answer,live],recent:[review,prior,other]});
  await expect(box).toBeVisible({timeout:3500});
  await expect(box).toContainText('2 项等你处理');
  await expect(box).toContainText(answer.title);
  await expect(box).toContainText('已等 1 小时');
  await expect(box.getByRole('link',{name:/去回答/})).toHaveAttribute('href','#/v3/g/12');
  await expect(box).not.toContainText(other.title);
  await expect(box).not.toContainText('被替换的历史待办');
  await expect(box.getByRole('link',{name:/去审阅/})).toHaveAttribute('href','#/v3/g/13');
  await box.getByRole('button',{name:'查看其余 1 项'}).click();
  await expect(box.getByText(answer.title,{exact:true})).toHaveCount(1);
  await expect(box).toContainText('沈工');
  await expect(box).toContainText('发起人不能批准自己的高风险操作');
  await expect(box).not.toContainText('需要你确认');
  await expect(box.locator('a[href="#/v3/g/10"]')).toHaveAccessibleName(/查看任务/);
  expect((await new AxeBuilder({page}).include('.work-briefing').analyze()).violations).toEqual([]);
  await page.getByRole('combobox',{name:'新对话关联项目'}).selectOption('south');
  await expect(box).toContainText(other.title);
  await expect(box).not.toContainText(answer.title);
  await expect(box).not.toContainText('沈工');
  await expect(box.getByRole('link',{name:/任务小结/})).toHaveAttribute('href','#/v3/brief/8?summary=1');
  expect(writes).toEqual([]);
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
  await expect(input).toHaveValue('继续核对');
  records.offline=false;
  records.inbox=[];
  await page.clock.fastForward(13000);
  await expect(box.getByRole('link',{name:/任务小结/})).toBeVisible();
  await expect(box).not.toContainText(review.title);
  await expect(input).toHaveValue('继续核对');
  expect(writes).toEqual([]);
});
