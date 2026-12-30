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
