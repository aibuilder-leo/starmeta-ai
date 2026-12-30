import { expect, test, type Page } from '@playwright/test';
import type { DelegatedGoal, GoalCommand, GoalOptions } from '@starmeta-ai/contracts/rd/browser';
import { goalIntent, localDate } from '../src/v3/goals/intent';

const id='e48461c6-b74b-4b6e-8bd1-10d5de78c889';
const at='2026-12-21T08:00:00Z';
const employee={id:'dev',name:'小林',code:true,analyze:true};
const project:GoalOptions={projectId:'board',name:'工作台',employees:[employee]};
function data():DelegatedGoal {
  const step={kind:'code',title:'消除重复导入',instruction:'修复导入并验证',check:'第二次新增零行'} as const;
  return {id,revision:1,version:4,project:project.name,employee:employee.name,employeeRevision:'rev',
    createdAt:at,confirmedAt:at,checkedAt:at,nextAt:null,unread:true,simulated:false,message:'请补充业务观测值',
    state:'blocked',measurement:null,review:null,events:[],
    brief:{projectId:'board',employeeId:employee.id,mode:'delivery',objective:step.title,criterion:step.check,report:'daily',dueAt:null,
      metric:{label:'重复导入客诉',unit:'次',direction:'lte',baseline:4,target:2}},
    plan:{title:'修复导入',planner:'model',approach:'按客户反馈复现',steps:[step],lessons:[]},
    work:[{kind:'code',title:step.title,ref:'1',state:'verified',reason:'候选验证通过',taskId:'t1',number:'T-01',
      accepted:true,delivery:2,commit:'b'.repeat(40),evidenceId:'e2',tests:3}]};
}
async function setup(page:Page,g=data()) {
  const commands:GoalCommand[]=[];
  const state={g,commands,allowed:true};
  await page.route('**/rd-api/api/**',route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if (path.endsWith('/overview')) return route.fulfill({json:{projects:[{id:'board',name:project.name}],
      employees:[],inbox:[],active:[],recent:[],triggers:[],sessions:{inbox:[],active:[],recent:[]},goals:true}});
    if (path.endsWith('/chats')) return route.fulfill({json:{chats:[]}});
    if (path.endsWith('/goals/unread')) return route.fulfill({json:{unread:Number(g.unread)}});
    if (!path.endsWith('/goals')) return route.fulfill({status:404,json:{}});
    if (!state.allowed) return route.fulfill({status:403,json:{error:{message:'权限已变更'}}});
    if (req.method()==='GET') return route.fulfill({json:{goals:[g],projects:[project],simulated:false}});
    const cmd=req.postDataJSON() as GoalCommand;
    commands.push(cmd);
    if (cmd.action==='draft' || cmd.expectedVersion!==g.version || cmd.id!==g.id) return route.fulfill({status:409,json:{}});
    if (cmd.action==='measure') {
      g.measurement={value:cmd.value,source:cmd.source,at};
      g.state=cmd.value<=2?'ready':'blocked';
      g.message=g.state==='ready'?'请验收目标':'业务指标尚未达标';
    }
    if (cmd.action==='accept') {
      g.state='achieved';g.review={at,summary:'核实本版交付',lesson:'检查导入标识。',evidence:['e2'],learnedAt:null};
    }
    if (cmd.action==='learn') {g.review!.learnedAt=at;g.review!.lesson=cmd.lesson!;}
    if (cmd.action==='forget') g.review!.learnedAt=null;
    if (cmd.action==='revise'&&g.plan.recheck) {
      g.plan.recheck.check=cmd.recheck??undefined;
      g.revision++;
    }
    g.version++;
    return route.fulfill({json:g});
  });
  await page.goto('/#/v3/goals/'+id+'?shell=3');
  return state;
}

for (const [state,label] of [['releasing','回收中'],['refreshing','等待同步']] as const)
test(`${label}时保留既有复盘，只允许取消复用，不能新验收或更新指标`,async({page})=>{
  const g=data();
  g.brief={...g.brief,mode:'galaxy',galaxy:{requirement:'62',grantVersion:1,priorities:['P0']}};
  g.grant={assignee:'成员',goalOnly:true,expiresAt:at,repairPaths:['src/**'],submitReview:false};
  g.plan={...g.plan,planner:'rules',steps:[]};
  g.work=[{...g.work[0]!,issue:'1',round:2,state,reason:state==='releasing'?'等待工作沙箱回收':'Galaxy 快照过期'}];
  g.state='rechecking';g.message='暂不确认结果';
  g.review={at,summary:'首次提交复核通过',lesson:'核对返回结果',evidence:['e2'],learnedAt:at};
  g.measurement={at,value:2,source:'本周客服统计'};
  const {commands}=await setup(page,g);
  await expect(page.getByText(label,{exact:true})).toBeVisible();
  await expect(page.getByText('首次提交复核通过')).toBeVisible();
  await expect(page.getByText(/期间不复用本次经验/)).toBeVisible();
  await expect(page.getByRole('button',{name:/验收目标|登记观测|确认经验|暂停跟进/})).toHaveCount(0);
  await page.getByRole('button',{name:'停止复用'}).click();
  await expect(page.getByRole('button',{name:/确认经验|停止复用/})).toHaveCount(0);
  expect(commands.map(c=>c.action)).toEqual(['forget']);
});

test('识别业务目标和相对日期，汇报周期不会生成错误的截止时间',()=>{
  const monday=new Date(2026,11,21,9,0).getTime();
  expect(goalIntent('下周五前让 Galaxy 下 P0 和 P1 缺陷达到可提测，每天汇报',monday))
    .toEqual({mode:'galaxy',priorities:['P0','P1'],deadline:'2027-01-01T17:00',report:'daily'});
  expect(goalIntent('只分析 Galaxy 的 P0 缺陷，每周五汇报进度',monday))
    .toMatchObject({mode:'analysis',report:'weekly',deadline:''});
  expect(goalIntent('两周内修复重复写入',monday)).toMatchObject({mode:'delivery',deadline:'2027-01-04T17:00'});
  expect(goalIntent('本周内跟进 P1 及以上问题',monday))
    .toMatchObject({mode:'galaxy',priorities:['P0','P1'],deadline:'2026-12-27T17:00'});
});

test('研究或取消一种汇报规则时，只采纳另外明确要求的时间',()=>{
  const sunday=new Date(2026,11,27,12,0).getTime();
  for (const text of ['只分析 intent.ts 如何识别每周一汇报，不修改代码。','核对周一上午九点汇报的解析逻辑',
    '每周一上午九点汇报的要求是什么？','周一九点汇报什么内容？','为什么要每天早八点同步进度？',
    '每周一上午九点的汇报有什么要求？','每周一上午九点需要汇报吗？','每周一早九点发周报的要求是什么？',
    '每周一上午9点汇报有哪些要求？','为什么每周一没有收到周报？','每周一汇报和每天汇报有什么区别？',
    '周一要不要汇报？','每周一的周报怎么写？','请问每周一上午九点汇报进展，是自动的吗？',
    '如何设置每周一上午九点汇报','每周一上午九点会自动给我汇报吗？','为什么每周一上午九点没有汇报？',
    '每周一上午九点汇报是自动发的吗？','每周一开会需要汇报什么？',
    '每周三上午十点汇报吗？','每周一上午九点汇报怎么设置','周报的格式是什么？','排查“每周一汇报”未生效的问题','不用每周一上午九点汇报，进展有变化再说'])
    expect(goalIntent(text,sunday),text).toEqual({mode:'analysis',priorities:['P0','P1'],report:'changes',deadline:''});
  expect(goalIntent('明早十点前修复每周一汇报的识别问题，每天中午十二点向我汇报',sunday))
    .toEqual({mode:'delivery',priorities:['P0','P1'],report:'daily',reportTime:'12:00',deadline:'2026-12-28T10:00'});
  expect(goalIntent('每周一上午九点汇报的要求是什么？请每天早八点给我汇报，周五下午三点前完成',sunday))
    .toMatchObject({report:'daily',reportTime:'08:00',deadline:'2027-01-01T15:00'});
  expect(goalIntent('请每周一上午九点汇报本周的要求和风险，今天的缺陷有哪些？',sunday))
    .toMatchObject({report:'weekly',reportWeekday:1,reportTime:'09:00'});
  expect(goalIntent('请每周一上午九点汇报进展，是否需要我授权？',sunday))
    .toMatchObject({report:'weekly',reportWeekday:1,reportTime:'09:00',deadline:''});
  expect(goalIntent('请每周一上午九点汇报哪些缺陷已解决。',sunday))
    .toMatchObject({report:'weekly',reportWeekday:1,reportTime:'09:00'});
  expect(goalIntent('别每周一上午九点汇报，改成每天下午四点汇报。',sunday))
    .toMatchObject({report:'daily',reportTime:'16:00',deadline:''});
  expect(goalIntent('每周一开会，周五下午三点前完成。',sunday))
    .toMatchObject({report:'changes',deadline:'2027-01-01T15:00'});
  expect(goalIntent('只分析识别逻辑，每周一汇报问题数量',sunday))
    .toMatchObject({mode:'analysis',report:'weekly',reportWeekday:1,deadline:''});
});

test('分开识别本地截止时间、北京时间汇报周期和无法自动安排的日期',()=>{
  const sunday=new Date(2026,11,27,23,20).getTime();
  expect(goalIntent('明天上午十点前修复重复导入，每周一汇报。',sunday)).toMatchObject({
    deadline:'2026-12-28T10:00',report:'weekly',reportWeekday:1,mode:'delivery'});
  expect(goalIntent('每天早上八点半汇报，下周五 22:05 前完成',sunday))
    .toMatchObject({deadline:'2027-01-01T22:05',report:'daily',reportTime:'08:30'});
  expect(goalIntent('明天下午三点前完成，每周日上午九点十五分汇报',sunday))
    .toMatchObject({deadline:'2026-12-28T15:00',reportWeekday:0,reportTime:'09:15'});
  expect(goalIntent('本周日晚上十一点四十五分前交付，每周一、周三汇报',sunday))
    .toMatchObject({deadline:'2026-12-27T23:45',chooseReport:true});
  expect(goalIntent('明早十点完成，每月汇报',new Date(2026,11,31).getTime()))
    .toMatchObject({deadline:'2027-01-01T10:00',chooseReport:true});
  expect(goalIntent('北京时间 2027年1月1日凌晨一点前完成',sunday).deadline)
    .toBe(localDate(Date.parse('2026-12-31T17:00:00Z')));
  expect(goalIntent('明天25:10前完成',sunday)).toMatchObject({deadline:'',chooseDeadline:true});
  expect(goalIntent('周一上午十点汇报，周五下午三点前完成',sunday))
    .toMatchObject({deadline:'2027-01-01T15:00',report:'weekly',reportWeekday:1,reportTime:'10:00'});
  expect(goalIntent('每周一、周四上午九点汇报，周五中午十二点交付',sunday))
    .toMatchObject({deadline:'2027-01-01T12:00',chooseReport:true});
  for (const description of ['每周一和周五汇报','每周一三五汇报','每两周一汇报','每天早八点和每周三晚上九点汇报',
    '明早十点汇报一次','下周一上午九点向我汇报','每月三号汇报'])
    expect(goalIntent(description,sunday),description).toMatchObject({deadline:'',chooseReport:true});
  expect(goalIntent('明天下午五点前交付，每周1早九点汇报',sunday))
    .toMatchObject({deadline:'2026-12-28T17:00',reportWeekday:1,reportTime:'09:00'});
  expect(goalIntent('每周一早九点发周报',sunday))
    .toEqual({mode:'analysis',priorities:['P0','P1'],deadline:'',report:'weekly',reportWeekday:1,reportTime:'09:00'});
});

test('当前版交付与业务结果分别核实，负责人二次确认后可修改复盘并停止复用',async({page})=>{
  const {commands}=await setup(page);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const record=async(value:string)=>{
    await page.getByLabel('实测值').fill(value);
    await page.getByLabel('来源与统计周期').fill('本周客服统计');
    await button('登记观测').click();
  };
  await expect(page.getByRole('link',{name:/查看任务与证据/})).toHaveAttribute('href','#/v3/g/t1');
  await expect(page.locator('.goal-work')).toContainText('第 2 版');
  await record('3');
  await expect(page.getByText('业务指标尚未达标',{exact:true})).toBeVisible();
  await expect(button('验收目标')).toHaveCount(0);
  await record('2');
  await button('验收目标').click();
  expect(commands.map(c=>c.action)).toEqual(['measure','measure']);
  await button('确认验收并复盘').click();
  await expect(page.getByRole('heading',{name:'目标复盘'})).toBeVisible();
  await page.getByLabel('可修改后确认').fill('核对请求编号的复用范围。');
  await button('确认经验').click();
  await expect(page.getByText('已确认经验',{exact:true})).toBeVisible();
  await button('停止复用').click();
  await expect(page.getByLabel('可修改后确认')).toHaveValue('核对请求编号的复用范围。');
  expect(commands.slice(2)).toEqual([{id,action:'accept',expectedVersion:6},
    {id,action:'learn',expectedVersion:7,lesson:'核对请求编号的复用范围。'},{id,action:'forget',expectedVersion:8}]);
});

test('参考经验由本人选择自检项，本版只有匹配到通过的命令才显示对应测试',async({page})=>{
  const g=data();
  g.state='draft';g.confirmedAt=null;g.work=[{kind:'code',title:'消除重复导入',ref:'1',state:'planned',reason:'待推进'}];
  const source='e48461c6-b74b-4b6e-8bd1-10d5de78c888';
  g.plan.lessons=['上次漏掉了跨批次重试。'];
  g.plan.recheck={source,learnedAt:at,previous:'同批次内去重',delivery:1};
  const {commands}=await setup(page,g);
  await expect(page.getByText(/上次漏掉了跨批次/)).toBeVisible();
  await expect(page.getByRole('link',{name:'查看或更正原经验'})).toHaveAttribute('href',new RegExp(source));
  expect(commands).toEqual([]);
  await page.getByLabel('本次要额外核对什么？').fill('跨批次重试不新增记录');
  await page.getByRole('button',{name:'纳入本次自检'}).click();
  await expect(page.getByText('本次自检 · 跨批次重试不新增记录')).toBeVisible();
  expect(commands).toEqual([{id,action:'revise',expectedVersion:4,steps:g.plan.steps,recheck:'跨批次重试不新增记录'}]);
  g.state='blocked';g.confirmedAt=at;g.work=data().work;g.version++;
  const refresh=()=>page.getByRole('button',{name:'刷新',exact:true}).click();
  await refresh();
  await expect(page.getByText(/还没找到能证明这一项通过的测试结果/)).toBeVisible();
  g.work[0]!.recheckCommands=['batch-retry'];g.version++;
  await refresh();
  await expect(page.getByText(/对应测试已通过.*batch-retry/)).toBeVisible();
  await expect(page.getByText(/还没找到能证明这一项通过的测试结果/)).toHaveCount(0);
});

test('刷新收到新证据时撤销旧确认框，失去访问权限后清空私人内容',async({page})=>{
  const state=await setup(page);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  await expect(page.getByLabel('实测值')).toBeVisible();
  state.g.state='ready';state.g.measurement={at,value:1,source:'本周客服统计'};state.g.version++;
  await button('刷新').click();
  await button('验收目标').click();
  await expect(button('确认验收并复盘')).toBeVisible();
  state.g.state='blocked';state.g.version++;
  state.g.work[0]!.state='unknown';state.g.measurement=null;
  state.g.message='本版记录失效';
  await button('刷新').click();
  await expect(page.getByText('本版记录失效')).toBeVisible();
  await expect(button('确认验收并复盘')).toHaveCount(0);
  expect(state.commands).toEqual([]);
  state.allowed=false;
  await button('刷新').click();
  await expect(page.getByRole('alert')).toContainText('目标暂时无法读取');
  await expect(page.locator('.goal-work')).toHaveCount(0);
  await expect(page.locator('.goal-center')).not.toContainText('消除重复导入');
});
