import { chromium } from '@playwright/test';
const base = 'http://127.0.0.1:5173/#/v3';
const out = '/tmp/sm-shots2';
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
const p = await ctx.newPage();
const errors = [];
p.on('pageerror', (e) => errors.push(String(e)));
p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
const shot = async (name, pg = p) => { await pg.waitForTimeout(900); await pg.screenshot({ path: `${out}/${name}.png`, fullPage: true }); console.log('shot', name); };
const waitDock = async (re, ms = 30000) => { await p.getByTestId('dock').filter({ hasText: re }).waitFor({ timeout: ms }); };
if (process.env.RESUME) { await p.goto(`${base}/w/T-1001`); await p.getByTestId('dock').getByRole('button', { name: '批准' }).click();
  await waitDock(/v2 待审/, 90000); await shot('07-v2-review'); await p.getByTestId('dock').getByRole('button', { name: '通过' }).click(); await p.waitForTimeout(2500); await shot('08-accepted'); }
else {
await p.goto(`${base}/desk`); await shot('01-desk-checklist');
await p.getByTestId('readiness-checkout').getByRole('link', { name: '去确认' }).click();
await p.getByRole('button', { name: '确认', exact: true }).click();
await p.waitForTimeout(800);
const again = p.getByRole('dialog').getByRole('button', { name: /确认/ }); if (await again.count()) await again.first().click();
await p.goto(`${base}/desk`); await shot('02-desk-ready');
await p.getByTestId('ask-box').getByRole('textbox').fill('修复导出 CSV 时中文乱码的问题【依赖】');
await p.getByTestId('ask-box').getByRole('button', { name: '发送' }).click();
await waitDock(/需要你确认/); await shot('03-work-gate');
await p.getByTestId('dock').getByRole('button', { name: '批准' }).click();
await waitDock(/待审/, 60000); await shot('04-work-review');
await p.getByTestId('dock-summary').getByRole('button', { name: '查看改动' }).click(); await shot('05-review-workbench');
await p.getByRole('tab', { name: '沙箱实况' }).click(); await shot('06-terminal-blocks');
await p.getByTestId('dock').getByRole('button', { name: '退回返工' }).click();
await p.getByLabel('返工理由').fill('Excel 打开还是乱码，请加 BOM');
await p.getByRole('button', { name: '确认退回' }).click();
await waitDock(/需要你确认|v2 待审/, 90000);
if (await p.getByTestId('dock').filter({ hasText: /需要你确认/ }).count()) { await shot('07a-rework-gate'); await p.getByTestId('dock').getByRole('button', { name: '批准' }).click(); }
await waitDock(/v2 待审/, 90000); await shot('07-v2-review');
await p.getByTestId('dock').getByRole('button', { name: '通过' }).click();
await p.waitForTimeout(2500); await shot('08-accepted');
}
const work = p.url();
await p.goto(`${base}/desk`); await shot('09-desk-after');
await p.goto(`${base}/settings`); await p.getByRole('tab', { name: '审计' }).click(); await shot('10-audit');
await p.goto(`${base}/settings`); await shot('11-settings-account');
const d = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' })).newPage();
await d.goto(work); await shot('12-dark-work', d);
await d.goto(`${base}/desk`); await shot('13-dark-desk', d);
const m = await (await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light' })).newPage();
await m.goto(work); await shot('14-mobile-work', m);
await m.goto(`${base}/desk`); await shot('15-mobile-desk', m);
console.log('errors', JSON.stringify(errors.slice(0, 10)));
await browser.close();
