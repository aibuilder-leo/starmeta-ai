import { expect, test } from '@playwright/test';
import { checkWorkspaceAccess } from './shell-accessibility';

const now = '2026-12-10T08:00:00.000Z';
const chatId = '11111111-1111-4111-8111-111111111111';

test('首次调整就能选新评审，刷新仅更新可选员工且不会提交分工', async ({page}) => {
  const chat = {id:chatId, title:'补充测试',projectId:'p1',createdAt:now,updatedAt:now};
  const dev = {id:'dev',name:'小林',state:'ready',skills:['code','review'],projectIds:['p1']};
  const reviewer = {id:'rev',name:'新评审',state:'ready',skills:['review'],projectIds:['p1']};
  const excluded = [{...reviewer,id:'another',projectIds:['p2']},{...reviewer,id:'restricted'}];
  let hired = false, paused = false, version = 1;
  const edits: unknown[] = [];
  await page.route('**/rd-api/api/**', route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path.endsWith('/overview')) return route.fulfill({json:{projects:[{id:'p1',name:'退款对账'}],
      employees:hired ? [dev,...excluded,{...reviewer,state:paused?'paused':'ready'}] : [dev],sessions:{inbox:[],active:[],recent:[]}}});
    if (path.endsWith('/chats')) return route.fulfill({json:{chats:[chat]}});
    if (path.endsWith('/stream')) return route.fulfill({contentType:'text/event-stream',body:'event: snapshot\ndata: '+JSON.stringify({chat,turns:[]})+'\n\n'});
    const card = { id:'card-1', chatId, projectId:'p1', title:chat.title, acceptance:['保留原有测试'], signals:[],
      workType:'feature', needsDesign:false, state:'proposed',version, requestText:chat.title,
      eligibleEmployeeIds:{design:[],build:['dev'],review:hired && !paused ? ['dev','rev','another'] : ['dev']},
      assignments:[{stage:'build',employeeId:'dev'},{stage:'review',employeeId:null}] };
    if (path.endsWith('/task-card') && req.method()==='GET') return route.fulfill({json:card});
    if (path.endsWith('/adjust')) {
      const body=req.postDataJSON();
      edits.push(body);
      return route.fulfill({json:{...card,version:++version,assignments:body.assignments}});
    }
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3/chat/'+chatId+'?shell=3');
  const panel = page.locator('.thread .task-proposal');
  const button = (name:string) => panel.getByRole('button',{name,exact:true});
  const review = panel.getByRole('combobox',{name:'交叉检查'});
  await expect(button('调整分工')).toBeVisible();
  hired = true;
  await button('调整分工').click();
  await expect(review.locator('option')).toHaveText(['不安排交叉检查','新评审']);
  await review.selectOption('rev');
  paused = true;
  await button('刷新名单').click();
  await expect(button('确认分工')).toBeDisabled();
  await expect(panel.getByText(/暂无其他在线员工/)).toBeVisible();
  paused = false;
  await button('刷新名单').click();
  await expect(button('确认分工')).toBeEnabled();
  await expect(review).toHaveValue('rev');
  expect(edits).toEqual([]);
  await button('确认分工').click();
  await expect(button('调整分工')).toBeVisible();
  await expect(panel).toContainText('新评审');
  expect(edits).toEqual([{expectedVersion:1,needsDesign:false,assignments:[
    {stage:'build',employeeId:'dev'},{stage:'review',employeeId:'rev'}]}]);
  version++;
  await button('调整分工').click();
  await expect(page.getByRole('alert')).toContainText('任务卡已更新');
  await expect(review).toHaveCount(0);
  expect(edits).toHaveLength(1);
});

for (const mode of ['code','analysis'] as const) {
  test('启动前核对验收、保留草稿并尊重交付方式 · ' + mode, async ({page}) => {
    const analysis = mode === 'analysis';
    const stage = analysis ? 'design' : 'build';
    const employee = {id:'e1',name:'小林',templateId:'fullstack-engineer',skills:['observe','code'],state:'ready',projectIds:['p1']};
    const chat = {id:chatId, title:'核对重复退款',projectId:'p1',createdAt:now,updatedAt:now};
    let card = { id:'card-1', chatId, projectId:'p1', title:chat.title, acceptance:['核对退款'], signals:[],
      workType:analysis ? 'analysis' : 'feature', needsDesign:false, state:'proposed',version:1,requestText:'核对重复退款',
      assignments:[{stage,employeeId:'e1'}] };
    const edits: unknown[] = [];
    let starts = 0;
    await page.route('**/rd-api/api/**', route => {
      const req = route.request(), path = new URL(req.url()).pathname.slice('/rd-api'.length);
      if (path === '/api/overview') return route.fulfill({json:{projects:[{id:'p1',name:'退款对账'}],employees:[employee],sessions:{inbox:[],active:[],recent:[]}}});
      if (path === '/api/chats') return route.fulfill({json:{chats:[chat]}});
      if (path.endsWith('/stream')) return route.fulfill({contentType:'text/event-stream',body:'event: snapshot\\ndata: '+JSON.stringify({chat,turns:[]})+'\\n\\n'});
      if (path.endsWith('/task-card')) return route.fulfill({json:card});
      if (path.endsWith('/adjust')) {
        const body = req.postDataJSON();
        edits.push(body);
        if (edits.length===1) return route.fulfill({status:503,json:{error:{message:'暂时无法保存'}}});
        card = {...card, acceptance:body.acceptance, version:2, ...(!analysis ? {diffOnly:body.diffOnly} : {})};
        return route.fulfill({json:card});
      }
      if (path.endsWith('/start')) starts++;
      return route.fulfill({status:404,json:{}});
    });
    await page.goto('/#/v3/chat/'+chatId+'?shell=3');
    const panel = page.locator('.thread .task-proposal');
    const button = (name:string) => panel.getByRole('button',{name,exact:true});
    const edit = button(analysis?'修改验收':'修改验收与交付');
    const box = (n:number) => panel.getByRole('textbox',{name:'验收条件 '+n,exact:true});
    const add = button('＋ 添加条件'), save = button('保存验收');
    await edit.click();
    await expect(box(1)).toBeFocused();
    await expect(button(analysis ? '开始只读分析' : '开始任务')).toHaveCount(0);
    await expect(panel.getByRole('checkbox')).toHaveCount(analysis?0:1);
    await box(1).fill(' ');
    await expect(save).toBeDisabled();
    await box(1).fill('a'.repeat(201));
    await expect(save).toBeDisabled();
    await expect(panel.getByText(/已超出/)).toBeVisible();
    for (let n=2;n<=6;n++) {
      await add.click();
      await expect(box(n)).toBeFocused();
    }
    await expect(add).toBeDisabled();
    await button('删除验收条件 6').click();
    await expect(box(5)).toBeFocused();
    // Changing focus immediately after adding a row must take priority over automatic focus.
    await add.focus();
    await add.evaluate(button => {
      if (!(button instanceof HTMLButtonElement)) throw new Error('缺少添加按钮');
      button.click();
      button.closest('form')!.querySelector('textarea')!.focus();
    });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(box(1)).toBeFocused();
    await button('取消').click();
    await expect(edit).toBeFocused();
    expect(edits).toEqual([]);
    await expect(panel).toContainText('核对退款');
    await edit.click();
    const acceptance = ['同一退款号仅计一次，合计 500 分',analysis?'列明核对依据':'运行 node test/check.mjs'];
    await box(1).fill('  '+acceptance[0]+'  ');
    await add.click();
    await box(2).fill(acceptance[1]!);
    if (!analysis) await panel.getByRole('checkbox').check();
    await checkWorkspaceAccess(page,'任务卡验收表单');
    await save.click();
    await expect(page.getByRole('alert')).toContainText('暂时无法保存');
    await expect(box(2)).toHaveValue(acceptance[1]!);
    await save.click();
    await expect(edit).toBeFocused();
    const expected = {expectedVersion:1,acceptance,...(analysis?{}:{diffOnly:true})};
    expect(edits).toEqual([expected,expected]);
    await page.emulateMedia({colorScheme:'dark'});
    await page.setViewportSize({width:320,height:700});
    await page.reload();
    await expect(panel.getByRole('listitem')).toHaveText(acceptance);
    await expect(panel.getByText('仅交付代码差异')).toHaveCount(analysis?0:1);
    await expect(button(analysis ? '开始只读分析' : '开始任务')).toBeEnabled();
    await checkWorkspaceAccess(page,'窄屏深色任务卡');
    await edit.click();
    await box(1).fill('x'.repeat(200));
    await expect.poll(() => page.locator('.mainpane .thread').evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
    await checkWorkspaceAccess(page,'窄屏深色验收表单');
    expect(starts).toBe(0);
  });
}
