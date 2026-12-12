import { expect, test } from '@playwright/test';
import { installRoutes } from './fixtures/v3';

test('edits project verification timeout and Pod allowlist', async ({ page }) => {
  await installRoutes(page);
  let saved: { expectedVersion?: number; commands?: Array<{ command: string; timeoutMs: number }>; egress?: string[] } | undefined;
  await page.route('**/rd-api/api/projects/prj_demo/config', async (route) => {
    saved = route.request().postDataJSON() as typeof saved;
    await route.fulfill({ json: { projects: [] } });
  });
  await page.goto('/#/v3/p/prj_demo');
  await expect(page.getByRole('tab', { name: '概览' })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: '运行' }).click();
  await page.getByRole('button', { name: '编辑验证配置' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑验证配置' });
  await dialog.getByRole('button', { name: '添加验证命令' }).click();
  await dialog.getByRole('textbox', { name: '命令', exact: true }).last().fill('pnpm test');
  await dialog.getByRole('spinbutton', { name: '超时（秒）' }).last().fill('650');
  await dialog.getByRole('textbox', { name: '沙箱出网白名单' }).fill('192.0.2.0/24:8443');
  await dialog.getByRole('button', { name: '保存验证配置' }).click();
  await expect.poll(() => saved?.commands?.at(-1)).toMatchObject({ command: 'pnpm test', timeoutMs: 650_000 });
  expect(saved?.egress).toEqual(['192.0.2.0/24:8443']);
  await expect(dialog).toBeHidden();
});

test('工作台选择生效后回到原地址，刷新保留选择，不丢失深链接参数', async ({ page }) => {
  await installRoutes(page);
  await page.goto('/#/v3?shell=3');
  await expect(page.getByRole('heading',{name:'今天要做什么？'})).toBeVisible();
  await expect(page).toHaveURL(/\/#\/v3$/);
  await page.reload();
  await expect(page.locator('.sm-shell')).toBeVisible();
  await page.goto('/?ref=work#/v3/admin/project/prj_demo/overview?source=team&shell=3&focus=diff');
  await expect(page).toHaveURL(/\/\?ref=work#\/v3\/admin\/project\/prj_demo\/overview\?source=team&focus=diff$/);
  await expect(page.getByRole('tab',{name:'概览'})).toHaveAttribute('aria-selected','true');
  await page.goto('/?ref=work&shell=0#/v3');
  await expect(page.locator('.v3-app')).toBeVisible();
  await expect(page).toHaveURL(/\/\?ref=work#\/v3$/);
  await page.reload();
  await expect(page.locator('.v3-app')).toBeVisible();
});

test('工作台无法保存偏好时保留显式入口，刷新仍可查看三栏', async ({page})=>{
  await page.addInitScript(()=>{Object.defineProperty(window,'localStorage',{get(){throw new Error('storage unavailable');}});});
  await installRoutes(page);
  await page.goto('/#/v3?shell=3');
  await expect(page.locator('.sm-shell')).toBeVisible();
  await expect(page).toHaveURL(/#\/v3\?shell=3$/);
  await page.reload();
  await expect(page.locator('.sm-shell')).toBeVisible();
});

test('工作台直接接入已有检出，取消时保留对话，接入后定位到新项目', async ({page})=>{
  await installRoutes(page);
  const created={id:'proj_new',name:'回款对账',baseBranch:'trunk',commands:[]};
  const writes: unknown[]=[];
  await page.route('**/rd-api/api/overview',route=>route.fulfill({json:{publisher:'fake',
    employees:[],projects:writes.length?[created]:[]}}));
  await page.route('**/rd-api/api/repository-connections/options',route=>route.fulfill({json:{
    secureOrigin:true,githubToken:false,githubApp:null,ezoneOrigin:'https://git.example.test',
  }}));
  await page.route('**/rd-api/api/projects',route=>{
    if(route.request().method()!=='POST')return route.fallback();
    writes.push(route.request().postDataJSON());
    return route.fulfill({json:{project:created}});
  });
  await page.goto('/#/v3?shell=3');
  const draft=page.getByLabel('输入消息',{exact:true});
  await draft.fill('新项目先分析，再确认');
  const launch=page.getByRole('button',{name:'接入项目',exact:true});
  await launch.click();
  const dialog=page.getByRole('dialog',{name:'接入项目仓库'});
  await dialog.getByRole('button',{name:'Ezone'}).click();
  await expect(dialog.getByLabel('Ezone 用户名')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(launch).toBeFocused();
  await expect(draft).toHaveValue('新项目先分析，再确认');
  expect(writes).toHaveLength(0);
  await launch.click();
  await dialog.getByRole('button',{name:'已有检出'}).click();
  await dialog.getByLabel('项目名称').fill(created.name);
  await dialog.getByLabel('本地 Git 仓库路径').fill('/work/settlement');
  await dialog.getByLabel('基线分支').fill(created.baseBranch);
  await dialog.getByRole('button',{name:'接入',exact:true}).click();
  await expect(page).toHaveURL(/#\/v3\/admin\/project\/proj_new\/run$/);
  await expect(page.getByRole('tab',{name:'运行'})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('heading',{name:created.name})).toBeVisible();
  expect(writes).toEqual([{
    requestId:expect.stringMatching(/^[a-f0-9-]{36}$/), name:created.name, repoPath:'/work/settlement',
    baseBranch:'trunk', codeHostKind:'fake',
  }]);
});
