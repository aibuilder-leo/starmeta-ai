import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer, type ViteDevServer } from 'vite';
import { dshClientBundle } from '../dsh-client-bundle';
import { openServer } from '../../rd-server/src/boot';
import { acknowledgeCloud, removeTestDir } from '../../rd-server/test/helpers';

const webRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const output=join(webRoot,'playwright-report','goals');
mkdirSync(output,{recursive:true});
const dir=mkdtempSync(join(tmpdir(),'starmate-goal-browser-'));
const server=openServer(dir,{backgroundTasks:false,authToken:'dev-session'});
let web:ViteDevServer|undefined,browser:Browser|undefined,page:Page|undefined;
const errors:string[]=[];
try {
  await server.ready;
  acknowledgeCloud(server);
  await server.cp.createEmployee({name:'小林',requestId:'goal-employee',templateId:'fullstack-engineer',
    skills:['code','observe'],responsibility:'研发',projectIds:['prj_demo']},'goal-employee');
  const backend=await server.app.listen({host:'127.0.0.1',port:0});
  web=await createServer({
    root:webRoot,configFile:false,envDir:dir,plugins:[dshClientBundle(),react()],logLevel:'error',
    resolve:{dedupe:['react','react-dom','@deepseek-ai/cordis']},
    define:{'import.meta.env.VITE_RD_API':JSON.stringify('/rd-api'),'import.meta.env.VITE_STARMATE_DEV_SESSION':JSON.stringify('dev-session')},
    server:{host:'127.0.0.1',port:0,strictPort:false,proxy:{'/rd-api':{target:backend,rewrite:path=>path.replace(/^\/rd-api/,'')}}},
  });
  await web.listen();
  const address=web.httpServer?.address();
  if (!address || typeof address==='string') throw new Error('Missing frontend listener');
  const root='http://127.0.0.1:'+address.port;
  browser=await chromium.launch();
  page=await browser.newPage({viewport:{width:1380,height:920}});
  const p=page;
  p.setDefaultTimeout(20000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('response',response=>{
    const path=new URL(response.url()).pathname;
    if (path.startsWith('/rd-api/api/') && response.status()>=400)
      process.stderr.write('HTTP '+response.status()+' '+path+'\n');
  });
  const button=(name:string)=>p.getByRole('button',{name,exact:true});
  const capture=(name:string)=>p.screenshot({path:join(output,name+'.png')});
  await p.goto(root+'/#/v3?shell=3');
  const draft=p.getByRole('textbox',{name:'输入消息'});
  const question='核对上次退回的重复导入，先查一下失败原因';
  await draft.fill(question);
  await button('分析代码库').click();
  await button('目标中心').click();
  await expect(draft).toHaveCount(0);
  await button('新对话').click();
  await expect(draft).toHaveValue(question);
  await expect(button('分析代码库')).toHaveAttribute('aria-pressed','true');
  await capture('restored-draft');
  await draft.fill('');
  await button('目标中心').click();
  await p.getByRole('link',{name:'委托目标'}).click();
  await button('交付修复').click();
  await expect(p.getByLabel('工作类型')).toHaveValue('delivery');
  await expect(p.getByLabel('责任员工')).toHaveCount(0);
  await expect(button('生成工作计划')).toBeEnabled();
  await expect(p.getByLabel('进展汇报')).toHaveValue('daily');
  await capture('new');
  await button('生成工作计划').click();
  await expect(button('确认委托')).toBeVisible({timeout:20000});
  expect(server.cp.store.database.all('SELECT id FROM tasks')).toHaveLength(0);
  await button('编辑里程碑').click();
  await p.getByLabel('验证方法').fill('同一文件再次导入新增 0 行。');
  await button('保存计划').click();
  await expect(p.getByText(/第 2 版 · 模拟规划/)).toBeVisible();
  await capture('draft');
  await button('查看历史版本').click();
  const past=p.getByRole('region',{name:'目标历史快照'});
  await expect(past).toContainText('计划第 1 版');
  await expect(past.getByRole('button',{name:'确认委托'})).toHaveCount(0);
  await button('收起历史').click();
  await button('确认委托').click();
  await expect(button('暂停跟进')).toBeVisible();
  await p.goto('about:blank');
  await server.scheduler.tick(new Date(Date.now()+45000));
  expect(server.cp.store.database.all('SELECT task FROM goal_tasks')).toHaveLength(1);
  await p.goto(root+'/#/v3/goals?shell=3');
  await p.locator('.goal-card').first().click();
  await button('立即核对').click();
  await expect(p.getByRole('link',{name:/查看任务与证据/})).toBeVisible({timeout:20000});
  await expect(button('验收目标')).toHaveCount(0);
  await capture('active');
  await button('切换深浅模式').click();
  await expect(p.locator('html')).toHaveAttribute('data-theme','dark');
  await p.setViewportSize({width:390,height:844});
  await expect(button('打开导航')).toBeVisible();
  await capture('narrow');
  expect(await p.locator('.goal-scroll').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await button('暂停跟进').click();
  await expect(button('恢复跟进')).toBeVisible();
  await p.reload();
  await expect(button('恢复跟进')).toBeVisible({timeout:15000});
  await button('恢复跟进').click();
  await expect(button('暂停跟进')).toBeVisible();
  await p.setViewportSize({width:1380,height:900});
  await p.goto('about:blank');
  await p.goto(root+'/#/v3/goals?shell=0');
  await expect(p.getByRole('heading',{name:'我的目标'})).toBeVisible({timeout:15000});
  await capture('legacy');
  await p.getByRole('link',{name:'委托目标'}).click();
  const goal=p.getByLabel('希望 SkyCoder 负责什么');
  await goal.fill('先分析登录故障原因，再修复并补上回归测试，明天下午三点前完成，每周一上午十点汇报。');
  await button('从描述识别类型和周期').click();
  await expect(p.getByLabel('工作类型')).toHaveValue('delivery');
  await expect(p.getByLabel('截止时间')).toHaveValue(/T15:00$/);
  await expect(p.getByLabel('汇报日')).toHaveValue('1');
  await expect(p.getByLabel('汇报时间')).toHaveValue('10:00');
  await capture('staged-schedule');
  await button('生成工作计划').click();
  await expect(button('确认委托')).toBeVisible();
  await expect(p.getByText(/每周一 10:00/)).toBeVisible();
  await expect(p.getByText('先分析原因',{exact:true})).toBeVisible();
  await expect(p.getByText('按已验收的分析结果修复并回归',{exact:true})).toBeVisible();
  await capture('staged-plan');
  expect(errors).toEqual([]);
  expect(server.cp.store.database.all('SELECT * FROM goal_tasks')).toHaveLength(1);
  process.stdout.write('goal browser ok http=real sqlite=real runtime=simulated tasks=1\n');
} catch (error) {
  await page?.screenshot({path:join(output,'failure.png'),fullPage:true}).catch(()=>undefined);
  throw error;
} finally {
  await browser?.close();
  await web?.close();
  await server.release();
  removeTestDir(dir);
}
