import { chromium } from '@playwright/test';
const b = await chromium.launch(); const p = await (await b.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
await p.goto('http://127.0.0.1:5173/#/v3/w/T-1001'); await p.waitForTimeout(2000);
await p.screenshot({ path: '/tmp/sm-shots2/peek.png', fullPage: true });
console.log((await p.getByTestId('timeline').innerText()).slice(-800));
console.log('DOCK:', await p.getByTestId('dock').count() ? await p.getByTestId('dock').innerText() : 'none');
await b.close();
