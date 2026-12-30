import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const createdAt = '2026-12-12T07:00:00.000Z';
const chat = { id:'22345678-1234-4234-9234-123456789abc', title:'渠道对账', projectId:'p1', createdAt, updatedAt:createdAt };
const turnId = '32345678-1234-4234-9234-123456789abc';
const answer = [
  '## 结算明细', '',
  '| 渠道 | 收款 | 退款 | 净额 |', '|---|---:|---:|---:|',
  '| 直营 | 4,780 | 610 | **4,170** |',
  '| 未归属（渠道为空） | 350 | 0 | **350** |',
  '| **合计** | **5,130** | **610** | **4,520** |', '',
  '> 先查 **空渠道**，再查 *退款*。', '',
  '- [x] 只读复核', '  - ~~废弃~~ `旧口径`', '- [ ] 人工确认', '',
  '[说明][ref]', '', '[ref]: https://example.org/guide', '',
  '![远端图像](https://example.org/track.png)', '',
  '[禁用](javascript:alert(1)) [内部](file:///etc) [凭证](https://user@example.org/)', '',
  '<b>原文保留</b>', '',
  '~~~ts', 'const value = 123;', '~~~',
].join('\n');

async function conversation(page: Page, initial: 'completed' | 'running' = 'completed', content = answer, meeting = false) {
  const writes: {path:string; body:unknown}[] = [];
  let state: string = initial;
  await page.route('**/rd-api/api/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice('/rd-api/api/'.length);
    const json = (value: unknown) => route.fulfill({json:value});
    if(request.method() !== 'GET') writes.push({ path, body:request.postDataJSON() });
    if(path === 'overview') return json({projects:[{id:'p1', name:'订单服务'}],employees:[],employeesFailed:false,inbox:[],active:[],recent:[]});
    if(path === 'chats') return json({ chats: [chat] });
    if(path === 'collaboration') return json({});
    if(path === 'chats/' + chat.id + '/cancel') {
      state = 'cancelled';
      return route.fulfill({status:204});
    }
    if(path === 'chats/' + chat.id + '/stream') {
      const turn = {id:turnId, text:'**核对**\n金额', reply:meeting ? '' : initial === 'running' ? '已检查第一笔' : content, state, createdAt,
        ...(meeting && state==='running' ? {meetingProgress:{stage:'reading',found:12,target:5,checked:2,read:1}} : {})};
      return route.fulfill({contentType:'text/event-stream', body:'event: snapshot\ndata: '+JSON.stringify({chat, turns:[turn]})+'\n\n'});
    }
    return route.fulfill({status:404, json:{error:{code:'not_found',message:'任务卡不存在'}}});
  });
  await page.goto('/#/v3/chat/'+chat.id+'?shell=3');
  if (!meeting) await expect(page.locator('.body .shell-answer').first()).toBeVisible();
  return writes;
}

test('多渠道表格、嵌套列表、引用和围栏可读，可核对用户原文且外部 HTML 保持文本', async ({page}) => {
  const external:string[] = [];
  await page.route('https://example.org/**', route => { external.push(route.request().url());return route.abort(); });
  const writes = await conversation(page);
  const body = page.locator('.thread .body .shell-answer');
  const question = page.locator('.bubble');
  await expect(question.locator('strong')).toHaveText('核对');
  await question.getByRole('button',{name:'查看原文'}).click();
  await expect(question).toContainText('**核对**\n金额');
  await question.getByRole('button',{name:'查看排版'}).click();
  await expect(body.getByRole('row')).toHaveCount(4);
  await expect(body.getByRole('columnheader')).toHaveCount(4);
  await expect(body.getByRole('cell', {name:'4,520'})).toHaveCSS('text-align','right');
  await expect(body.locator('tbody tr').last().locator('strong')).toHaveCount(4);
  await expect(body.locator('blockquote em')).toHaveText('退款');
  await expect(body.locator('li li del')).toHaveText('废弃');
  await expect(body.getByRole('checkbox',{name:'已完成'})).toBeChecked();
  await expect(body.getByRole('checkbox',{name:'未完成'})).toBeDisabled();
  await expect(body.getByRole('link')).toHaveCount(1);
  await expect(body.getByRole('link')).toHaveAttribute('href','https://example.org/guide');
  await expect(body.locator('img,script,iframe,b')).toHaveCount(0);
  await expect(body).toContainText('<b>原文保留</b>');
  await expect(body.locator('pre')).toHaveText('const value = 123;');
  await expect(body.locator('pre .v3-code-token').first()).toBeVisible({timeout:10000});
  await expect(body.locator('pre')).toHaveText('const value = 123;');
  await expect(body.getByRole('button',{name:'复制代码'})).toBeVisible();
  await expect(page.getByRole('button',{name:'复制回复'})).toBeVisible();
  await page.setViewportSize({width:360,height:780});
  const viewport = page.getByRole('group',{name:'表格，可横向滚动'});
  await expect(viewport).toBeVisible();
  await expect(viewport).toHaveAttribute('tabindex','0');
  const left = page.getByRole('button',{name:'向左滚动表格'});
  const right = page.getByRole('button',{name:'向右滚动表格'});
  await expect(left).toBeDisabled();
  await right.click();
  await expect(left).toBeEnabled();
  await expect.poll(()=>viewport.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
  await left.click();
  await expect(left).toBeDisabled();
  const gap = await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
  expect(gap).toBeLessThanOrEqual(1);
  const axe = await new AxeBuilder({page}).include('.shell-answer').analyze();
  expect(axe.violations.map(i=>i.id)).toEqual([]);
  expect(external).toEqual([]);
  expect(writes).toEqual([]);
});

test('引用、代码块、Markdown 预览、展开和指令选择均保留为草稿', async ({page}) => {
  const writes=await conversation(page);
  const input = page.getByLabel('输入消息');
  const button = (name:string) => page.getByRole('button',{name,exact:true});
  await button('编辑原问题').click();
  await expect(input).toHaveValue('**核对**\n金额');
  await button('引用').click();
  await expect(input).toHaveValue(/^\*\*核对\*\*\n金额\n\n> ## 结算明细/);
  await input.fill('const amount = 1199;');
  await input.selectText();
  await button('插入代码块').click();
  await expect(input).toHaveValue('```\nconst amount = 1199;\n```\n');
  await button('预览 Markdown').click();
  await expect(page.getByRole('region',{name:'发送前预览'}).locator('pre')).toHaveText('const amount = 1199;');
  await button('返回编辑').click();
  await expect(input).toHaveValue(/const amount/);
  await button('展开输入框').click();
  await expect(button('收起输入框')).toHaveAttribute('aria-expanded','true');
  await button('收起输入框').click();
  await input.fill('/');
  await input.press('ArrowDown');
  await input.press('Enter');
  await expect(input).toHaveValue('/review ');
  await input.fill('检查退款');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('检查退款\n');
  await input.dispatchEvent('keydown',{key:'Enter', isComposing:true});
  await input.fill('分'.repeat(8001));
  await expect(button('发送（Enter）')).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('超出 1 字');
  await input.fill('/do ' + '分'.repeat(4001));
  await expect(button('生成任务卡')).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('超出 1 字');
  await input.fill('本会话未发送');
  await page.getByRole('button',{name:'新对话'}).click();
  await expect(input).toHaveValue('');
  await button(chat.title).click();
  await expect(input).toHaveValue('本会话未发送');
  expect(writes).toEqual([]);
});

test('停止生成只取消当前回合，流更新后保留现有回答和下一条草稿', async ({page}) => {
  const writes=await conversation(page,'running');
  const input=page.getByLabel('输入消息');
  await input.fill('补充说明');
  await input.press('Enter');
  await page.getByRole('button',{name:'停止生成'}).click();
  await expect(page.getByText('已停止生成')).toBeVisible();
  await expect(page.locator('.body .shell-answer')).toHaveText('已检查第一笔');
  await expect(input).toHaveValue('补充说明');
  await expect(page.getByRole('button',{name:'发送（Enter）'})).toBeEnabled();
  expect(writes).toEqual([{path:'chats/'+chat.id+'/cancel',body:{turnId}}]);
});

test('项目加载完成再开放输入，同一权限刷新保留草稿，撤权后清空', async ({page}) => {
  await page.clock.install();
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let name = '订单服务';
  let allowed = true;
  const writes:string[] = [];
  await page.route('**/rd-api/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname.slice('/rd-api/api/'.length);
    if (request.method() !== 'GET') writes.push(path);
    if (path === 'overview') {
      await ready;
      return route.fulfill({json:{projects:allowed?[{id:'p1',name}]:[], employees:[], inbox:[], active:[], recent:[]}});
    }
    return route.fulfill({json:path==='chats'?{chats:[]}:{}});
  });
  await page.goto('/#/v3?shell=3');
  await expect(page.getByRole('button',{name:'新对话'})).toBeVisible();
  const input = page.getByLabel('输入消息');
  await expect(page.getByText('正在读取工作台…')).toBeVisible();
  await expect(input).toHaveCount(0);
  release();
  const binding = page.locator('.composer .bind');
  await expect(binding).toContainText('订单服务');
  await input.fill('/do 增加筛选');
  await expect(input).toHaveValue('/do 增加筛选');
  await expect(page.getByText(/直接整理成任务/)).toBeVisible();
  name = '订单服务二期';
  await page.clock.fastForward(12_100);
  await expect(binding).toContainText(name);
  await expect(input).toHaveValue('/do 增加筛选');
  allowed = false;
  await page.clock.fastForward(12_100);
  await expect(binding).toContainText('未绑定项目');
  await expect(input).toHaveValue('');
  expect(writes).toEqual([]);
});

test('引用后立即选择文本，下一帧仍保留用户选择', async ({page}) => {
  const writes=await conversation(page);
  const input = page.getByLabel('输入消息');
  // Select as soon as the quote appears, before the first frame after the click.
  const selected = await page.getByRole('button',{name:'引用',exact:true}).evaluate(async button => {
    const field = document.querySelector<HTMLTextAreaElement>('.chat-composer textarea')!;
    if (!(button instanceof HTMLButtonElement)) throw Error('未找到引用按钮');
    button.click();
    await Promise.resolve();
    field.focus();
    field.select();
    await new Promise(requestAnimationFrame);
    return { from:field.selectionStart, to:field.selectionEnd, length:field.value.length };
  });
  expect(selected.length).toBeGreaterThan(10);
  expect(selected.from).toBe(0);
  expect(selected.to).toBe(selected.length);
  await page.keyboard.insertText('const amount = 1199;');
  await expect(input).toHaveValue('const amount = 1199;');
  expect(writes).toEqual([]);
});

test('同一页面的答复和预览都能用键盘阅读表格，不会重复声明地标',async({page})=>{
  const writes=await conversation(page);
  await page.setViewportSize({width:390,height:844});
  await page.getByLabel('输入消息').fill(answer);
  await page.getByRole('button',{name:'预览 Markdown'}).click();
  const preview=page.getByRole('region',{name:'发送前预览'});
  await expect(preview.getByRole('table')).toHaveCount(1);
  await expect(page.getByRole('table')).toHaveCount(2);
  const table=preview.getByRole('group',{name:'表格，可横向滚动'});
  await table.focus();
  await table.press('ArrowRight');
  await expect.poll(()=>table.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
  const axe=await new AxeBuilder({page}).analyze();
  expect(axe.violations.map(v=>v.id)).toEqual([]);
  expect(writes).toEqual([]);
});

test('旧回复的列表段落正常排版，原文、引用和输入框保持独立', async ({page}) => {
  const content = [
    '- <p>解释技术问题、概念或代码逻辑</p>',
    '- 列出对账口径',
    '- <p class="trace">带属性的标签</p>',
    '- <p>保留 <b>嵌套</b> 标签</p>',
    '- `<p>行内示例</p>`', '',
    '<p>列表外的原文</p>', '',
    '~~~html', '<p>代码中的示例</p>', '~~~',
  ].join('\n');
  const writes = await conversation(page, 'completed', content);
  const body = page.locator('.thread .body .shell-answer');
  const draft = page.getByRole('textbox', {name:'输入消息'});
  await expect(body.getByRole('listitem').first()).toHaveText('解释技术问题、概念或代码逻辑');
  await expect(body.locator('li p').first()).toHaveText('解释技术问题、概念或代码逻辑');
  await expect(body).toContainText('<p class="trace">带属性的标签</p>');
  await expect(body).toContainText('<p>保留 <b>嵌套</b> 标签</p>');
  await expect(body.locator('li code')).toHaveText('<p>行内示例</p>');
  await expect(body).toContainText('<p>列表外的原文</p>');
  await expect(body.locator('pre')).toHaveText('<p>代码中的示例</p>');
  await expect(body.locator('p.trace, b')).toHaveCount(0);
  await draft.fill('我的核对步骤');
  const source = page.getByRole('button', {name:'查看回复原文'});
  await source.focus();
  await source.press('Enter');
  await expect(page.locator('.answer-source')).toHaveText(content, {useInnerText:false});
  await expect(draft).toHaveValue('我的核对步骤');
  await page.getByRole('button',{name:'返回回复排版'}).click();
  await expect(body.getByRole('listitem').first()).toHaveText('解释技术问题、概念或代码逻辑');
  await page.getByRole('button',{name:'引用',exact:true}).click();
  await expect(draft).toHaveValue('我的核对步骤\n\n'+content.split('\n').map(line=>'> '+line).join('\n')+'\n\n');
  expect(writes).toEqual([]);
});

test('回复原文只显示文本，切换窄屏和排版均不会请求远端资源', async ({page}) => {
  const network:string[] = [];
  await page.route('https://example.org/**',route=>{ network.push(route.request().url()); return route.abort(); });
  const content = '- <p><img src="https://example.org/" alt="示例"></p>\n- <p>没有结束标签\n\n'+answer+'\n\n'+'长行'.repeat(512);
  const writes = await conversation(page, 'completed', content);
  await page.setViewportSize({width:320,height:710});
  await expect(page.locator('.body .shell-answer')).toContainText('<p>没有结束标签');
  await page.getByRole('button',{name:'查看回复原文'}).click();
  const raw = page.locator('.answer-source');
  expect(await raw.textContent()).toBe(content);
  await expect(raw.locator('a, img, script, iframe, table')).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth)).toBeLessThanOrEqual(1);
  await page.getByRole('button',{name:'返回回复排版'}).click();
  await expect(page.getByRole('table')).toBeVisible();
  expect(network).toEqual([]);
  expect(writes).toEqual([]);
});

test('历史对话的工作动态按实际绑定展示，未绑定时不借用其他项目', async ({page})=>{
  const projects = [{id:'p0',name:'默认项目'}, {id:'p1',name:'历史订单'}];
  let linked = true;
  await page.route('**/rd-api/api/**', route => {
    const key = new URL(route.request().url()).pathname.split('/').pop();
    if(key==='overview') return route.fulfill({json:{projects,employees:[],inbox:[],active:[],recent:[]}});
    if(key==='chats') return route.fulfill({json:{chats:[]}});
    if(key==='stream') {
      const turn = {id:turnId, text:'核对', reply:'我已收到。', state:'completed', createdAt};
      const view = {chat:{...chat,projectId:linked?'p1':null},turns:[turn]};
      return route.fulfill({contentType:'text/event-stream',body:'event: snapshot\ndata: '+JSON.stringify(view)+'\n\n'});
    }
    return route.fulfill({status:404,json:{}});
  });
  await page.goto('/#/v3/chat/'+chat.id+'?shell=3');
  const expand = page.getByRole('button',{name:'工作动态',exact:true});
  await expand.click();
  const activity = page.getByRole('region',{name:'工作动态'});
  await expect(activity.getByRole('region',{name:'项目进展'})).toContainText('历史订单');
  await expect(activity).not.toContainText('默认项目');
  linked = false;
  await page.reload();
  await expect(page.getByText('我已收到。')).toBeVisible();
  await expand.click();
  await expect(activity).toContainText('选择项目后');
  await expect(activity).not.toContainText('默认项目');
});

test('切出对话再回来保留文字和仅聊天选择，发送后不会恢复，其他输入框不串稿', async ({page}) => {
  const writes=await conversation(page);
  const draft='帮我修复渠道对账的回调，覆盖空渠道';
  const box=page.getByRole('textbox',{name:'输入消息'});
  const nav=page.getByRole('complementary',{name:'工作台导航'});
  await box.fill(draft);
  await page.getByRole('button',{name:'仅聊天',exact:true}).click();
  await page.goto('/#/v3/assistant');
  await expect(box).toHaveCount(0);
  await nav.getByRole('button',{name:'新对话',exact:true}).click();
  await expect(box).toHaveValue('');
  await box.fill('另一条草稿');
  await nav.getByRole('button',{name:chat.title,exact:true}).click();
  await expect(box).toHaveValue(draft);
  await expect(page.getByRole('button',{name:'聊天',exact:true})).toHaveAttribute('aria-pressed','true');
  const stored=await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]));
  expect(stored).not.toContain(draft);
  expect(writes).toEqual([]);
  await page.route('**/api/chats/'+chat.id+'/messages',r=>r.fulfill({json:{id:turnId,text:draft,reply:'',createdAt,state:'running'}}));
  await box.press('Enter');
  await expect(box).toHaveValue('');
  await nav.getByRole('button',{name:'新对话',exact:true}).click();
  await expect(box).toHaveValue('另一条草稿');
  await nav.getByRole('button',{name:chat.title,exact:true}).click();
  await expect(box).toHaveValue('');
});

test('生成中的对话删除被拒绝，取消后仍可在新旧对话间切换草稿', async ({page}) => {
  await conversation(page);
  const field = page.getByRole('textbox', { name:'输入消息' });
  await field.fill('原对话草稿');
  const nav = page.getByRole('complementary', { name:'工作台导航' });
  const remove = nav.getByRole('button', { name:'删除对话 ' + chat.title });
  const confirm = page.getByRole('dialog', { name:'删除对话' });
  await page.route('**/api/chats/' + chat.id, route => {
    expect(route.request().method()).toBe('DELETE');
    return route.fulfill({ status:409, json:{error:{code:'conflict',message:'请先停止回复，再删除对话'}} });
  });
  await remove.click();
  await confirm.getByRole('button', { name:'永久删除' }).click();
  await expect(confirm.getByRole('alert')).toHaveText('请先停止回复，再删除对话');
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  await expect(field).toHaveValue('原对话草稿');
  await nav.getByRole('button', { name:'新对话', exact:true }).click();
  await field.fill('新对话草稿');
  await expect(page.getByRole('heading', { name:'今天要做什么？' })).toBeVisible();
  await expect(field).toHaveValue('新对话草稿');
  await nav.getByRole('button', { name:chat.title, exact:true }).click();
  await expect(field).toHaveValue('原对话草稿');
});

test('会议进度按本人查询计数，停止后不把进度当作回答',async({page})=>{
  const writes=await conversation(page,'running','',true);
  const status=page.getByRole('status').filter({hasText:'正在读取第 3 / 5 场转写'});
  await expect(status).toContainText('查到 12 场 · 已读 1 场');
  await expect(page.getByRole('progressbar',{name:'已检查的会议'})).toHaveAttribute('value','2');
  await page.getByRole('button',{name:'停止生成'}).click();
  await expect(page.getByText('已停止生成')).toBeVisible();
  await expect(status).toHaveCount(0);
  await expect(page.getByRole('button',{name:'复制回复'})).toHaveCount(0);
  expect(writes).toEqual([{path:'chats/'+chat.id+'/cancel',body:{turnId}}]);
});
