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
  await page.getByRole('button',{name:'主动接单'}).click();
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
  await expect(page.getByText(/已回读确认/)).toBeVisible();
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
  const owner=page.getByLabel('负责员工');
  await page.getByLabel('接单方式').selectOption('auto');
  await expect(page.getByText(/直连 Galaxy/)).toContainText('无需打开卡片或保持浏览器登录');
  await expect(page.getByText(/上次读取/)).toBeVisible();
  await expect(page.getByText(/已过期，等待/)).toHaveCount(0);
  await expect(patch).toHaveCount(0);
  await owner.selectOption('dev');
  await expect(patch).not.toBeChecked();
  await patch.check();
  const unlimited=page.getByRole('checkbox',{name:/不限接单量/});
  await expect(unlimited).not.toBeChecked();
  await unlimited.check();
  await expect(page.getByText(/允许修改/)).toContainText(paths.join('、'));
  await owner.selectOption('reader');
  await owner.selectOption('dev');
  await expect(patch).not.toBeChecked();
  await expect(unlimited).not.toBeChecked();
  await unlimited.check();
  await patch.check();
  await page.clock.setFixedTime(new Date('2026-08-31T09:00:00Z'));
  await page.getByLabel('授权时长').selectOption('6m');
  await page.getByRole('button',{name:'授权自动接单'}).click();
  await expect(page.getByText('成果待审',{exact:true})).toBeVisible();
  expect(requests).toMatchObject([{action:'configure',includeExisting:false,rule:{employeeId:'dev',mode:'auto',repairPaths:paths,
    dailyLimit:'unlimited',expiresAt:'2027-02-28T09:00:00.000Z'}}]);
  await expect(page.getByText(/研发 · 生成修复补丁/)).toContainText('不限接单量');
  const pickup=page.getByRole('switch',{name:'自动接单'});
  await expect(pickup).toBeChecked();
  await pickup.click();
  await expect(pickup).not.toBeChecked();
  await expect(page.getByText(/重新核验积压的新卡/)).toBeVisible();
  await expect(page.getByText('成果待审',{exact:true})).toBeVisible();
  await pickup.click();
  await expect(pickup).toBeChecked();
  expect(requests.slice(1)).toEqual([
    {action:'set_auto',expectedVersion:1,expectedSwitch:null,enabled:false},
    {action:'set_auto',expectedVersion:1,expectedSwitch:'62bca9be-f6af-4afe-a07b-7fa61611a171',enabled:true},
  ]);
  await expect(page.getByRole('button',{name:'核对 EzOne 基线'})).toHaveCount(0);
});
