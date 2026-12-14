import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { employee, installRoutes } from './fixtures/v3';

async function setup(page: Page, fail = false, searchable = false) {
  const writes: Array<{userIds: string[]; employeeIds: string[]; projectId: string}> = [];
  const lookups: string[] = [];
  const adminReads: string[] = [];
  const alice = { userId: 'u1', displayName: '项目同事甲' };
  const bob = { userId: 'u2', displayName: '项目同事乙' };
  const group = { id: 'g1', name: '对账', projectId: 'a', employeeIds: ['e'], userIds: [bob.userId,alice.userId],
    people: [bob,alice], canManage: true, version: 1, updatedAt: '2026-12-12T10:00:00.000Z' };
  await installRoutes(page);
  await page.route('**/rd-api/api/auth/me', r => r.fulfill({json:{ ...bob, csrfToken: 'test-csrf', platformAdmin:false, features:{} }}));
  await page.route('**/rd-api/api/overview', r => r.fulfill({json:{
    projects: [{id:'read',name:'只读项目'}, {id:'a', name:'对账项目'}, {id:'b', name:'库存项目'}],
    employees: [{...employee('e','小程'), templateName:'fullstack-engineer', projectIds:['a']}],
    dispatchableProjectIds:['a','b'], manageableProjectIds:[], sessions:{inbox:[],active:[],recent:[]},
  }}));
  await page.route('**/rd-api/api/chats', r => r.fulfill({json:{chats:[]}}));
  await page.route('**/rd-api/api/collaboration', r => r.fulfill({json:{groups:true,meetings:true}}));
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.includes('/members') || path.includes('/users') || path.includes('owner-directory')) adminReads.push(path);
  });
  await page.route('**/rd-api/api/groups**', async r => {
    const url = new URL(r.request().url());
    if (url.pathname.endsWith('/invitees')) {
      const projectId = url.searchParams.get('projectId')!;
      lookups.push(projectId);
      if (fail) { fail = false; return r.fulfill({status:503,json:{}}); }
      if (searchable) {
        const query=url.searchParams.get('query');
        return r.fulfill({json:{projectId,members:query ? (query==='丁' ? [{userId:'u4',displayName:'同事丁'}] : []) : [alice],more:!query}});
      }
      return r.fulfill({json:{projectId, members:projectId === 'a' ? [alice] : [{userId:'u3',displayName:'项目同事丙'}], more:false}});
    }
    if (url.pathname.endsWith('/stream')) return r.fulfill({ status:204 });
    if (url.pathname.endsWith('/messages')) return r.fulfill({json:{messages:[]}});
    if (url.pathname.endsWith('/g1')) return r.fulfill({json:group});
    if (r.request().method()==='POST') {
      writes.push(r.request().postDataJSON());
      return r.fulfill({status:201,json:group});
    }
    return r.fulfill({json:{groups:writes.length ? [group] : []}});
  });
  await page.goto('/#/v3?shell=3');
  if ((page.viewportSize()?.width ?? 1280)<901) await page.getByRole('button',{name:'打开导航'}).click();
  await page.getByTitle('新建群组').click();
  const dialog = page.getByRole('dialog',{name:'新建群组'});
  const pick=(name:string) => dialog.getByRole('checkbox',{name,exact:true});
  return {writes,lookups,adminReads,dialog,pick};
}

test('普通成员直接选项目同事，跳过只读默认项目，保存时只提交所选人员', async ({page}) => {
  const {dialog,pick,lookups,adminReads,writes}=await setup(page);
  const select=dialog.getByRole('combobox',{name:'项目'});
  await expect(select).toHaveValue('a');
  await expect(select.getByRole('option',{name:'只读项目'})).toHaveCount(0);
  await expect(dialog).toContainText('全栈研发');
  await pick('小程').check();
  await pick('项目同事甲').check();
  await select.selectOption('b');
  await expect(pick('项目同事甲')).toHaveCount(0);
  await expect(pick('小程')).toHaveCount(0);
  await pick('项目同事丙').check();
  await select.selectOption('a');
  await expect(pick('小程')).not.toBeChecked();
  await expect(pick('项目同事甲')).not.toBeChecked();
  await dialog.getByRole('textbox',{name:'群名称'}).fill('对账');
  await pick('项目同事甲').check();
  await pick('小程').check();
  const issues=(await new AxeBuilder({page}).include('[role="dialog"]').analyze()).violations;
  expect(issues.map(v=>[v.id,v.nodes.map(n=>n.target)])).toEqual([]);
  await dialog.getByRole('button',{name:'创建群组'}).click();
  await expect(page).toHaveURL(/groups\/g1/);
  await page.getByRole('button',{name:'群组成员'}).click();
  await expect(page.getByRole('region',{name:'群组成员'})).toContainText('项目同事甲');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({projectId:'a',userIds:['u1'],employeeIds:['e']});
  expect(writes[0]).not.toHaveProperty('people');
  expect(lookups).toEqual(['a','b','a']);
  expect(adminReads).toEqual([]);
});

test('手机深色建群可以重试，始终能取消，没有项目管理请求', async ({page})=>{
  await page.setViewportSize({width:375,height:720});
  await page.emulateMedia({colorScheme:'dark'});
  const {dialog,pick,writes,adminReads}=await setup(page,true);
  await expect(dialog.getByRole('alert')).toContainText('暂时无法读取本项目同事');
  await dialog.getByRole('button',{name:'重试'}).click();
  await pick('项目同事甲').check();
  await expect(dialog).toContainText('已选 1 人');
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().bottom<=innerHeight)).toBe(true);
  const issues=(await new AxeBuilder({page}).include('[role="dialog"]').analyze()).violations;
  expect(issues.map(v=>[v.id,v.nodes.map(n=>n.target)])).toEqual([]);
  await dialog.getByRole('button',{name:'取消'}).click();
  await expect(dialog).toHaveCount(0);
  expect(adminReads).toEqual([]);
  expect(writes).toEqual([]);
});

test('按姓名筛选只查当前项目，搜索时保留已选人员', async ({page})=>{
  const {dialog,pick,lookups,writes}=await setup(page,false,true);
  await pick('项目同事甲').check();
  const query=dialog.getByRole('searchbox',{name:'搜索项目同事'});
  await query.fill('丁');
  await pick('同事丁').check();
  await expect(pick('项目同事甲')).toBeChecked();
  await query.fill('其他');
  await expect(dialog.getByRole('status')).toContainText('没有同名的项目同事');
  await expect(pick('同事丁')).toBeChecked();
  // This selection disappears immediately because it does not match the current search.
  await pick('项目同事甲').click();
  await expect(pick('项目同事甲')).toHaveCount(0);
  await query.clear();
  await expect(pick('项目同事甲')).toBeVisible();
  await expect(pick('项目同事甲')).not.toBeChecked();
  await expect(pick('同事丁')).toBeChecked();
  expect(lookups.every(p=>p==='a')).toBe(true);
  expect(writes).toEqual([]);
});
