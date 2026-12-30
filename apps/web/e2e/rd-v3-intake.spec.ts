import { expect, test } from '@playwright/test';
import type { IntakeCommand, IntakeView } from '@starmeta-ai/contracts/rd/browser';

test.use({ timezoneId:'Asia/Shanghai' });

test('only shows configured intake and approves the exact preview after an explicit decision', async ({ page }) => {
  const project = {id:'north',name:'北区结算'};
  const employee = {id:'worker',name:'小审',state:'ready',projectIds:['north']};
  const date = new Date().toISOString();
  const later = new Date(Date.now()+3600000).toISOString();
  const sha = 'a'.repeat(40), repository = 'team/billing',branch = 'starmate-galaxy-11-893456102edf';
  const writes: IntakeCommand[] = [];
  const view: IntakeView = { projectId:project.id,galaxyProject:'7',assignee:'owner',requirement:'8',repository,
    lastSync:date,capturedAt:date,validUntil:later,problem:null,version:0,employees:[employee],rule:null,canCreateBranch:true,
    requirements:['8'],items:[] };
  await page.route('**/rd-api/api/**',async route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if (path.endsWith('/overview')) return route.fulfill({json:{
      projects:[project],employees:[employee],intakeProjectIds:[project.id],
      sessions:{inbox:[],active:[],recent:[]},inbox:[],active:[],recent:[],triggers:[],
    }});
    if (path.endsWith('/chats')) return route.fulfill({json:{chats:[]}});
    if (!path.endsWith('/projects/north/intake')) return route.fulfill({status:404,json:{}});
    if (req.method()==='POST') {
      const cmd = req.postDataJSON() as IntakeCommand;
      writes.push(cmd);
      if (cmd.action==='configure') {
        view.version++;
        view.rule = cmd.rule;
        view.items = [{issue:'11',title:'导出后文件无法打开',url:'https://example.test/issue/7/11',status:'new',
          assigned:true,priority:'P1',round:1,requirement:'8',verified:true,decision:'accepted',updatedAt:date,
          reason:'员工已自动接单，只读分析',taskId:'t',taskState:'review',taskNumber:'T-17',version:2,branch:null,branchEligible:true}];
      } else if(cmd.action==='prepare_branch') {
        view.items[0]!.branch={branch,repository,base:'main',sha,state:'preview'};
        view.items[0]!.version++;
      } else if(cmd.action==='create_branch') view.items[0]!.branch!.state='confirmed';
    }
    return route.fulfill({json:view});
  });
  await page.goto('/#/v3?shell=3');
  await page.getByRole('button',{name:'主动工作'}).click();
  await expect(page.getByRole('link',{name:'主动探索'})).toHaveCount(0);
  const mode=page.getByLabel('接单方式');
  await expect(mode).toHaveValue('observe');
  await mode.selectOption('auto');
  await expect(page.getByRole('checkbox',{name:/启用前/})).not.toBeChecked();
  await page.getByRole('button',{name:'授权自动接单'}).click();
  await expect(page.getByRole('link',{name:/查看任务/})).toHaveAttribute('href','#/v3/g/t');
  await page.getByRole('button',{name:'核对 EzOne 基线'}).click();
  await page.getByRole('button',{name:'创建验收分支'}).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(sha);
  await expect(dialog).toContainText(branch);
  await dialog.getByRole('button',{name:'取消'}).click();
  expect(writes.map(c=>c.action)).toEqual(['configure','prepare_branch']);
  await page.getByRole('button',{name:'创建验收分支'}).click();
  await dialog.getByRole('button',{name:'确认'}).click();
  await expect(page.getByText(/已确认分支/)).toBeVisible();
  expect(writes.at(-1)).toEqual({action:'create_branch',issue:'11',expectedVersion:3,branch,expectedSha:sha});
  await expect(page.getByRole('button',{name:'创建验收分支'})).toHaveCount(0);
  await page.setViewportSize({width:390,height:844});
  const section=page.getByRole('region',{name:'Galaxy 主动接单'});
  await expect(section).toBeVisible();
  expect(await section.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
});
test('makes patch generation an explicit scoped choice and shows the current result',async({page})=>{
  const project={id:'app',name:'应用'};
  const employees=[{id:'reader',name:'评审'},{id:'dev',name:'研发',canRepair:true}];
  const date=new Date().toISOString(), paths=['src/client/**','tests/selection.test.mjs'];
  const view:IntakeView={projectId:'app',galaxyProject:'7',requirement:'8',assignee:'user',watch:true,source:'api',repairPaths:paths,
    lastSync:date,capturedAt:date,validUntil:new Date(Date.now()-60000).toISOString(),version:0,canCreateBranch:false,
    problem:null,employees,repository:'team/app',rule:null,requirements:[],items:[]};
  const requests:IntakeCommand[]=[];
  await page.route('**/rd-api/api/**',async route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(path.endsWith('/overview'))return route.fulfill({json:{projects:[project],employees:[],intakeProjectIds:['app'],
      sessions:{inbox:[],active:[],recent:[]},inbox:[],active:[],recent:[],triggers:[]}});
    if(path.endsWith('/chats'))return route.fulfill({json:{chats:[]}});
    if(!path.endsWith('/projects/app/intake'))return route.fulfill({status:404,json:{}});
    if(req.method()==='POST'){
      const command=req.postDataJSON() as IntakeCommand;
      requests.push(command);
      if(command.action==='set_auto')view.autoSwitch={enabled:command.enabled,revision:'62bca9be-f6af-4afe-a07b-7fa61611a171'};
      if(command.action==='configure'){
        view.autoSwitch={enabled:true,revision:null};
        view.version++;
        view.rule=command.rule;
        view.validUntil=new Date(Date.now()+600000).toISOString();
        view.items=[{issue:'21',title:'筛选器数据混合',url:'https://example.test/issue/7/21',status:'new',
          assigned:true,priority:'P1',round:1,requirement:'8',verified:true,decision:'accepted',updatedAt:date,
          reason:'员工已自动接单，分析并生成修复补丁',taskId:'t',taskState:'review',taskNumber:'T-21',version:2,branch:null,branchEligible:false}];
      }
    }
    return route.fulfill({json:view});
  });
  await page.goto('/#/v3/admin/project/app/intake?shell=3');
  const patch=page.getByRole('checkbox',{name:/分析并生成/});
  await expect(page.getByLabel('负责员工')).toHaveCount(0);
  await page.getByLabel('接单方式').selectOption('auto');
  await expect(page.getByText(/直连 Galaxy/)).toContainText('无需打开卡片或保持浏览器登录');
  await expect(page.getByText(/上次读取/)).toBeVisible();
  await expect(page.getByText(/已过期，等待/)).toHaveCount(0);
  await expect(patch).toBeVisible();
  await expect(patch).not.toBeChecked();
  await patch.check();
  const unlimited=page.getByRole('checkbox',{name:/不限接单量/});
  await expect(unlimited).not.toBeChecked();
  await unlimited.check();
  await expect(page.getByText(/允许修改/)).toContainText(paths.join('、'));
  await page.getByLabel('接单方式').selectOption('observe');
  await expect(patch).toHaveCount(0);
  await page.getByLabel('接单方式').selectOption('auto');
  await expect(patch).not.toBeChecked();
  await expect(unlimited).not.toBeChecked();
  await patch.check();
  await unlimited.check();
  await page.clock.setFixedTime(new Date('2026-08-31T09:00:00Z'));
  await page.getByLabel('授权时长').selectOption('6m');
  await page.getByRole('button',{name:'授权自动接单'}).click();
  await expect(page.getByText('成果待审',{exact:true})).toBeVisible();
  expect(requests).toMatchObject([{action:'configure',includeExisting:false,rule:{employeeId:'dev',mode:'auto',repairPaths:paths,
    dailyLimit:'unlimited',expiresAt:'2027-02-28T09:00:00.000Z'}}]);
  await expect(page.getByText(/SkyCoder · 生成修复补丁/)).toContainText('不限接单量');
  const pickup=page.getByRole('switch',{name:'自动接单'});
  await expect(pickup).toBeChecked();
  await pickup.click();
  await expect(pickup).not.toBeChecked();
  await expect(page.getByText(/重新开启后，会再检查这段时间收到的新卡/)).toBeVisible();
  await expect(page.getByText('成果待审',{exact:true})).toBeVisible();
  await pickup.click();
  await expect(pickup).toBeChecked();
  expect(requests.slice(1)).toEqual([
    {action:'set_auto',expectedVersion:1,expectedSwitch:null,enabled:false},
    {action:'set_auto',expectedVersion:1,expectedSwitch:'62bca9be-f6af-4afe-a07b-7fa61611a171',enabled:true},
  ]);
  await expect(page.getByRole('button',{name:'核对 EzOne 基线'})).toHaveCount(0);
});

test('主动工作入口按单列显示，切换项目和探索不产生授权，找不到的项目不能借用其他项目', async ({page})=>{
  const projects=[{id:'east',name:'东区结算'},{id:'west',name:'西区结算'},{id:'locked',name:'只读项目'}];
  const staff=['小研','小审','全栈研发'].map((name,i)=>({id:'e'+i,name,state:'ready',projectIds:['east']}));
  const reads:string[]=[], writes:string[]=[];
  await page.route('**/rd-api/api/**',async route=>{
    const req=route.request(), path=new URL(req.url()).pathname.split('/api/').at(-1)!;
    if(req.method()!=='GET') writes.push(path);
    if(path==='overview')return route.fulfill({json:{projects,employees:staff,goals:true,personalAgent:true,
      intakeProjectIds:['east','west'],explorationProjectIds:['east'],sessions:{inbox:[],active:[],recent:[]},errors:[],triggers:[]}});
    if(path==='chats')return route.fulfill({json:{chats:[]}});
    if(path.endsWith('/unread'))return route.fulfill({json:{unread:3}});
    if(path.endsWith('/intake')){
      reads.push(path);
      return route.fulfill({json:{projectId:path.split('/')[1],galaxyProject:'7',requirement:'9',assignee:'owner',
        version:0,rule:null,items:[],employees:staff,requirements:['9']}});
    }
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3?shell=3');
  const sidebar=page.getByRole('complementary',{name:'工作台导航'});
  const entry=sidebar.getByRole('button',{name:'主动工作',exact:true});
  await expect(entry).toBeVisible();
  await expect(sidebar.getByText(/主动探索|主动接单|小研|小审|全栈研发/)).toHaveCount(0);
  await expect(sidebar.getByRole('button',{name:/数字员工|SkyCoder 主 Agent/})).toHaveCount(0);
  await expect(sidebar.getByRole('button',{name:/我的助理/})).toHaveAttribute('aria-current','page');
  await expect(sidebar.getByRole('button',{name:'新建员工'})).toHaveCount(0);
  const items=sidebar.getByRole('button',{name:/我的助理|工作回放|目标中心|主动工作/});
  await expect(items).toHaveCount(4);
  const rects=await items.evaluateAll(els=>els.map(el=>el.getBoundingClientRect().toJSON()));
  expect(rects.every((r,i)=>r.x===rects[0].x && r.width===rects[0].width && (!i||r.top>=rects[i-1].bottom))).toBe(true);
  await entry.click();
  const nav=page.getByRole('navigation',{name:'主动工作'});
  await expect(nav.getByRole('link',{name:'主动探索'})).toHaveAttribute('aria-current','page');
  expect(reads).toEqual([]);
  await nav.getByRole('link',{name:'主动接单'}).click();
  await expect(entry).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('region',{name:'Galaxy 主动接单'})).toBeVisible();
  const project=page.getByLabel('接单项目');
  await expect(project).toHaveValue('east');
  await expect(project.locator('option')).toHaveText(['东区结算','西区结算']);
  await page.getByLabel('接单方式').selectOption('auto');
  await project.selectOption('west');
  await expect(page.getByLabel('接单方式')).toHaveValue('observe');
  expect([...new Set(reads)]).toEqual(['projects/east/intake','projects/west/intake']);
  const readCount=reads.length;
  await page.setViewportSize({width:360,height:740});
  await expect(nav.getByRole('link',{name:'主动接单'})).toHaveAttribute('aria-current','page');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await nav.getByRole('link',{name:'主动探索'}).click();
  await expect(page).toHaveURL(/#\/v3\/explore$/);
  await page.goto('/#/v3/intake/locked');
  await expect(page.getByText(/该项目未开放接单/)).toBeVisible();
  expect(reads).toHaveLength(readCount);
  expect(writes).toEqual([]);
});
