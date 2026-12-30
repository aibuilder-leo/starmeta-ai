import { expect, test, type Page } from '@playwright/test';
import type { WebControl } from '@starmeta-ai/contracts/rd/browser';

async function controls(page: Page): Promise<WebControl[]> {
  const worker = new URL('../../../deploy/web-check/browser.mjs', import.meta.url);
  const { inventory } = await import(worker.href);
  return inventory(page);
}

test('浏览器按实际可访问名称识别符号、引号与标点，跳过重名入口', async ({ page }) => {
  const names = ['/', '//', '\\', '"', '4: 23', '分组 / 预览', '中文'];
  await page.setContent(names.map(name => `<button>${name}</button>`).join('') +
    '<button aria-label="切换视图">图</button><button>重复</button><button>重复</button>');
  const found = await controls(page);
  expect(found.map(c => c.name)).toEqual([...names, '切换视图']);
  expect(found.every(c => !c.blocked)).toBe(true);
});

test('预览操作边界保留结果控件并禁止表单、敏感输入与越界按钮', async ({ page }) => {
  await page.setContent('<input type="text" readonly placeholder="只读结果"/><input type="password" aria-label="登录凭证"/>' +
    '<a href="https://example.invalid/">外站</a><button data-action="delete">项目一</button>' +
    '<form><button>继续</button></form><button>查看</button>');
  const found = await controls(page);
  expect(found.find(c => c.name === '只读结果')).toMatchObject({ readOnly: true });
  expect(found.some(c => c.name.includes('凭证'))).toBe(false);
  expect(found.filter(c => c.blocked).map(c => c.name)).toEqual(['外站', '项目一', '继续']);
  expect(found.find(c => c.name === '查看')).toMatchObject({ blocked: false });
});

test('无文字图标只接受唯一短按钮标识，拒绝表单值、敏感值和危险操作', async ({ page }) => {
  await page.setContent('<button type="button" value="forward"><i></i></button>' +
    '<button type="button" value="*"><i>&#xf000;</i></button>' +
    '<button type="button" value="stable" aria-label="打开详情"></button>' +
    '<button type="button" value="delete"><i></i></button><button type="button" value="secret"></button>' +
    '<button type="button" value="back"></button><button type="button" value="back"></button>' +
    '<button type="button" value="https://example.invalid"></button>' +
    '<form><button type="button" value="hidden"></button></form><input value="private">');
  const found = await controls(page);
  expect(found.filter(c => c.byValue).map(c => [c.name, c.blocked])).toEqual([
    ['forward', false], ['*', false], ['delete', true],
  ]);
  expect(found.some(c => c.name === '打开详情' && !c.byValue)).toBe(true);
  expect(found.some(c => c.name === 'private')).toBe(false);
});

test('互斥组允许切换后名称增加限定词，同时拦下意图或组成员变化', async ({ page }) => {
  const { resolveToggle } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  const render = (first: string, other: string, pressed: boolean) => page.setContent(
    `<div role="group" aria-label="模式"><button aria-pressed="${pressed}">${first}</button>` +
    `<button aria-pressed="${!pressed}">${other}</button></div>`);
  await render('阅读', '编辑', true);
  const peers = await controls(page);
  const name = async () => (await resolveToggle(page, peers[0], peers)).name;
  await render('仅阅读', '编辑', false);
  expect(await name()).toBe('仅阅读');
  await render('删除阅读', '编辑', false);
  expect(await name()).toBe('阅读');
  await render('仅阅读', '新增', false);
  expect(await name()).toBe('阅读');
  await render('仅阅读', '编辑', true);
  expect(await name()).toBe('阅读');
});

test('区分动态结果、空提示与隐形通知，只采集非交互且唯一可见的动态文本', async ({ page }) => {
  await page.setContent('<div role="status" style="opacity:0">隐形提示</div><div role="status"></div>' +
    '<section aria-live="polite"><span id="total">۴۶</span><span id="hidden" hidden>0</span>' +
    '<strong id="other">1</strong><span id="other">2</span><button><span id="action">刷新</span></button></section>' +
    '<section aria-live="assertive"><input id="note" value="草稿"/><span id="secret">0</span></section>');
  const found = (await controls(page)).filter(c => c.role === 'status');
  expect(found).toEqual([expect.objectContaining({ name: 'total · 当前 ۴۶', liveId: 'total', readOnly: true })]);
});
