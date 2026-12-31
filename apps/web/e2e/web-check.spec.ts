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

test('页内导航要求原段落、可见标题和真实视口位置同时匹配', async ({ page }) => {
  const { sectionAt } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  await page.route('**/probe', r => r.fulfill({ contentType: 'text/html; charset=utf-8',
    body: '<a href="#topics">主题</a><a href="#missing">损坏链接</a><a href="#delete">删除</a>' +
      '<div style="height:1600px"></div><section id="topics"><h2>主题一览</h2></section><div style="height:1200px"></div>' }));
  await page.goto('/probe');
  const list = await controls(page);
  const section = list.find(c => c.name === '主题')?.section;
  expect(section).toEqual({ id: 'topics', title: '主题一览' });
  expect(list.filter(c => c.blocked).map(c => c.name)).toEqual(['损坏链接', '删除']);
  expect(await sectionAt(page, section)).not.toBe('主题一览');
  await page.getByRole('link', { name: '主题' }).click();
  expect(await sectionAt(page, section)).toBe('主题一览');
  await page.evaluate(() => window.scrollTo(0, 0));
  expect(await sectionAt(page, section)).not.toBe('主题一览');
  await page.locator('h2').evaluate(node => { node.style.opacity = '0'; node.scrollIntoView(); });
  expect(await sectionAt(page, section)).not.toBe('主题一览');
});

test('聚焦后才显示的页内链接会真实跳转，聚焦后改指向则停止', async ({ page }) => {
  const { activateSection, sectionAt } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  await page.route('**/skip', r => r.fulfill({ contentType: 'text/html; charset=utf-8',
    body: '<style>a{position:absolute;left:-1200px;top:0}a:focus{left:0}</style>' +
      '<a href="#main">跳至内容</a><div style="height:1500px"></div><main id="main"><h1>正文</h1></main>' }));
  await page.goto('/skip');
  const link = page.getByRole('link', { name: '跳至内容' });
  const target = (await controls(page)).find(c => c.name === '跳至内容');
  expect(target?.section).toEqual({ id: 'main', title: '正文' });
  page.setDefaultTimeout(2600);
  expect(await activateSection(link, target)).toBe(true);
  expect(await sectionAt(page, target?.section)).toBe('正文');
  await page.goto('/skip');
  await link.evaluate(el => el.addEventListener('focus', () => el.setAttribute('download', 'body')));
  expect(await activateSection(link, target)).toBe(false);
  expect(page.url()).not.toContain('#');
});

test('开发预览仅重试加载，遇到身份限制或写请求立即停止', async ({ browser }) => {
  const { createServer } = await import('node:http');
  const { openPreview } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  let visits = 0, writes = 0;
  const server = createServer((req, res) => {
    if (req.method !== 'GET') ++writes;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/login') { res.statusCode = 401; res.end('<input type="password"><button>进入</button>'); }
    else if (req.url === '/submit') res.end('<button>菜单</button><script>fetch("/save",{method:"POST"}).catch(()=>{})</script>');
    else if (req.url === '/warm' && !visits++) res.end('<p role="status">数据加载失败</p><button>重试</button>');
    else if (req.url === '/error') { res.statusCode = 503; res.end('<button>菜单</button>'); }
    else res.end('<button>控制台</button>');
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('missing port');
    const base = 'http://127.0.0.1:' + addr.port;
    const healthy = await openPreview(browser, '/warm', true, base);
    try {
      expect(healthy.stats).toMatchObject({ unstable: false, retries: 1 });
      await expect(healthy.page.getByRole('button', { name: '控制台' })).toBeVisible();
    } finally { await healthy.context.close(); }
    const broken = await openPreview(browser, '/error', false, base);
    try { expect(broken.stats.unstable).toBe(true); } finally { await broken.context.close(); }
    await expect(openPreview(browser, '/submit', true, base)).rejects.toThrow('write');
    expect(writes).toBe(0);
    await expect(openPreview(browser, '/login', true, base)).rejects.toThrow('identity');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('直接打开和刷新保留走查项目，基线故障可重查且不会误派任务', async ({ page }) => {
  const projects = [{ id: 'east', name: '外站' }, { id: 'west', name: '服务中心' }];
  let connected = false;
  const requests: string[] = [];
  await page.route('**/rd-api/api/**', route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path.endsWith('/overview')) return route.fulfill({ json: { projects, employees: [], webCheckProjectIds: ['east', 'west'],
      intakeProjectIds: ['east'], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/chats')) return route.fulfill({ json: { chats: [] } });
    if (path.endsWith('/web-check')) {
      requests.push(req.method() + ' ' + path);
      return route.fulfill({ json: { employees: [{ id: 'e1', name: '小研', repair: false }], history: [],
        ...(connected ? { enabled: true, sha: 'a'.repeat(40), source: 'github' } : { enabled: false, reason: '仓库暂时不可用' }) } });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/check/west?shell=3');
  await expect(page.getByText('仓库暂时不可用')).toBeVisible();
  const discover = page.getByRole('button', { name: '自动建图' });
  await expect(discover).toBeDisabled();
  connected = true;
  await page.getByRole('button', { name: '重新检查' }).click();
  await expect(discover).toBeEnabled();
  await page.reload();
  await expect(page.getByRole('combobox', { name: '走查项目' })).toHaveValue('west');
  await expect(discover).toBeEnabled();
  expect(requests.every(item => item === 'GET /rd-api/api/projects/west/web-check')).toBe(true);
});

test('列表式页签以原标识和可见名称绑定，拒绝热替换、表单及写操作', async ({ browser }) => {
  const { createServer } = await import('node:http');
  const { openPreview, inventory, explore } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  let replaced = false;
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<ul><li data-tab="inbox" class="active" onclick="document.querySelector('time').textContent='10:15:09 PM'">收件箱</li>
      <li data-tab="schedule" onclick="document.querySelector('h1').textContent='本周日程'"><i></i> ${replaced ? '通讯录' : '日程'}</li>
      <li data-tab="delete">清理</li><li data-tab="../a">路径</li>
      <li data-tab="submit"><button>提交</button></li></ul>
      <ul><li data-tab="single">单项</li></ul>
      <form><ol><li data-tab="a">A</li><li data-tab="b">B</li></ol></form>
      <time>10:15:08 PM</time><h1>收件箱</h1><button>Add meeting</button><button>Rename folder</button>`);
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('missing port');
    const base = 'http://127.0.0.1:' + addr.port;
    const opened = await openPreview(browser, '/', false, base);
    const visible: WebControl[] = await inventory(opened.page).finally(() => opened.context.close());
    const tabs = visible.filter(c => c.listTab);
    expect(tabs.map(t => t.name)).toEqual(['收件箱', '日程', '清理']);
    expect(tabs[0]!.pressed).toBeUndefined();
    expect(tabs[2]!.blocked).toBe(true);
    expect(visible.find(c => c.name === 'Add meeting')?.blocked).toBe(true);
    expect(visible.find(c => c.name === 'Rename folder')?.blocked).toBe(true);
    const scenes = await explore(browser, '/', false, visible, tabs, base);
    expect(scenes).toMatchObject([{ via: tabs[1]!.key, title: '本周日程', labels: ['本周日程'] }]);
    replaced = true;
    expect(await explore(browser, '/', false, visible, [tabs[1]], base)).toEqual([]);
  } finally { server.closeAllConnections(); server.close(); }
});

test('相同箭头按相邻可见分组区分，重名、表单与受限入口不会被探索', async ({ browser }) => {
  const { createServer } = await import('node:http');
  const { openPreview, inventory, explore } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  const group = (name: string, option: string) => `<section><div>
    <button onclick="this.parentElement.nextElementSibling.hidden=false">▶</button><span>${name}</span></div>
    <div hidden><label><input type="checkbox">${option}</label></div></section>`;
  let page = group('语言', '中文') + group('地区', '本地') + group('删除', '确认') +
    group('大小', '大') + group('大小', '小') + '<form>' + group('隐藏', '测试') + '</form>';
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(page);
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('missing port');
    const base = 'http://127.0.0.1:' + addr.port;
    const opened = await openPreview(browser, '/', false, base);
    const all: WebControl[] = await inventory(opened.page).finally(() => opened.context.close());
    const safe = all.filter(c => !c.blocked && c.disclosure);
    expect(safe.map(c => c.name)).toEqual(['语言', '地区']);
    expect(await explore(browser, '/', false, all, [...safe], base)).toHaveLength(2);
    expect(all.filter(c => c.after).map(c => [c.name, c.after])).toEqual([['中文', safe[0]!.key], ['本地', safe[1]!.key]]);
    page = group('语言', '中文').replace('<div hidden>', '<div>') +
      group('地区', '本地').replace('<button ', '<button data-action="remove" ');
    expect(await explore(browser, '/', false, all, [...safe], base)).toEqual([]);
  } finally { server.close(); }
});

test('筛选结果使用页面可见数量变化，不能用输入回显、过期计数或隐藏元素代替', async ({ page }) => {
  const { resultCounter, compareResults } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  await page.setContent('<input type="search"><p hidden>Showing 9 of 9 records</p><p id="count">Showing 8 of 8 records</p>');
  const before = await resultCounter(page);
  await page.getByRole('searchbox').fill('example');
  expect(await compareResults(page, before, '减少且非空')).toMatchObject({ actual: '8/8 → 8/8', ok: false });
  const set = (value: string) => page.locator('#count').evaluate((el, v) => { el.textContent = v; }, value);
  await set('Showing 3 of 8 records');
  expect(await compareResults(page, before, '减少且非空')).toMatchObject({ actual: '8/8 → 3/8', ok: true });
  await set('Showing 3 of 5 records');
  expect(await compareResults(page, before, '减少且非空')).toMatchObject({ ok: false, actual: '未找到' });
  await set('No records match your filters.');
  expect(await compareResults(page, before, '无匹配项')).toMatchObject({ actual: '8/8 → 0/8', ok: true });
  await set('');
  expect(await compareResults(page, before, '无匹配项')).toMatchObject({ actual: '未找到', ok: false });
  await set('Showing 8 of 8 records');
  expect(await compareResults(page, before, '恢复初始数量', 3)).toMatchObject({ ok: true, actual: '8/8 → 3/8 → 8/8' });
  expect(await compareResults(page, before, '恢复初始数量', 8)).toMatchObject({ ok: false });
  expect(await compareResults(page, before, '恢复初始数量')).toMatchObject({ ok: false });
  await page.locator('#count').evaluate(el => el.outerHTML = '<span>Showing 2 of 8 records</span>');
  expect(await compareResults(page, before, '减少且非空')).toMatchObject({ ok: false, actual: '未找到' });
  await page.setContent('<p>Showing 5 of 5 records</p><p>Showing 7 of 7 records</p>');
  expect(await resultCounter(page)).toBeUndefined();
  await page.setContent('<p style="opacity:0">Showing 3 of 9 records</p><p>1/10</p>');
  expect(await resultCounter(page)).toBeUndefined();
});

test('探索相同目的地只保留一份页面，深入筛选并拦下写入', async ({ browser }) => {
  const { createServer } = await import('node:http');
  const { openPreview, inventory, explore } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  let writes = 0;
  const server = createServer((req, res) => {
    if (req.method !== 'GET') writes++;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/tasks') res.end('<main><h1>协作列表</h1><select aria-label="按状态筛选"><option>全部</option><option>待处理</option></select><button>导出</button></main>');
    else res.end('<nav><a href="/tasks">任务</a><a href="/tasks">所有任务</a><button onclick="fetch(\'/write\',{method:\'POST\'})">其他页面</button></nav>');
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('missing port');
    const base = 'http://127.0.0.1:' + addr.port;
    const opened = await openPreview(browser, '/', false, base);
    const visible: WebControl[] = await inventory(opened.page).finally(() => opened.context.close());
    const scenes = await explore(browser, '/', false, visible, [...visible], base);
    expect(scenes).toHaveLength(1);
    expect(scenes[0]).toMatchObject({ via: 'c1', title: '协作列表', aliases: ['c2'],
      next: [{ frame: { action: '选择 · 按状态筛选 → 待处理', state: '当前选项 · 待处理', observations: [] } }] });
    expect(scenes[0].next[0].frame.image).not.toEqual(scenes[0].frame.image);
    expect(visible.find(c => c.name === '按状态筛选')).toMatchObject({ after: 'c1' });
    expect(visible.find(c => c.name === '导出')).toMatchObject({ blocked: true });
    expect(writes).toBe(0);
  } finally { server.closeAllConnections(); server.close(); }
});

test('受阻的浏览器观察和已实拍的候选都能逐步回放，不能替代独立走查', async ({ page }) => {
  const projects = [{ id: 'board', name: '计划台' }];
  const stamp = new Date().toISOString();
  const image = (c: string) => 'sha256:' + c.repeat(64);
  const capture = (action: string, id: string) => ({ action, image: image(id), at: stamp, observations: [] });
  const first = capture('打开隔离预览', '1');
  const second = capture('点击 · 日历', '2');
  const survey = { entry: first.image, preview: 'static', entryPath: '/', sources: ['index.html'],
    controls: [{ key: 'c1', name: '日历', role: 'link', blocked: false }, { key: 'c2', name: '提交', role: 'button', blocked: true }],
    scenes: [{ via: 'c1', title: '本周计划', labels: ['星期一'], frame: second }] };
  const sha = 'a'.repeat(40);
  const run = { id: 'demo', startedAt: stamp, sha, calls: [], candidates: [], passes: [] };
  const route = { id: 'w1', area: '计划', title: '查看本周计划', goal: '可以查看日历', actions: [['c1', 'click', '']], expect: [['page', 'text', '本周计划']] };
  const sample = { id: 'sample', route: 'w1', outcome: 'pass', frames: [first, second] };
  let drafted = false;
  let rejected = false;
  let mixed = false;
  const blocked = { ...sample, outcome: 'blocked', denied: 1, note: '写请求已拦截' };
  await page.setContent('<h1>计划台</h1>');
  const jpg = await page.screenshot({ type: 'jpeg' });
  await page.route('**/rd-api/api/**', r => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith('/overview')) return r.fulfill({ json: { projects, employees: [], webCheckProjectIds: ['board'],
      intakeProjectIds: [], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/chats')) return r.fulfill({ json: { chats: [] } });
    if (path.includes('/web-check/evidence/')) return r.fulfill({ contentType: 'image/jpeg', body: jpg });
    if (path.endsWith('/web-check')) return r.fulfill({ json: { enabled: true, sha, history: [],
      employees: [{ id: 'e1', name: '小研', repair: false }],
      ...(drafted ? { current: { ...run, mapRevision: image('3'), status: 'draft', message: '候选已生成' },
        map: { ...survey, sha, revision: image('3'), at: stamp, discovery: { summary: '建图依据' },
          routes: mixed ? [route, { ...route, id: 'w2', title: '核对下周计划' }] : [route],
          samples: mixed ? [blocked, { ...sample, route: 'w2', outcome: 'fail' }] : [rejected ? blocked : sample] } } :
        { current: { ...run, status: 'blocked', message: '模型服务返回 HTTP 403', survey } }) } });
    return r.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/check/board?shell=3');
  const details = page.getByRole('region', { name: '路径详情' });
  await expect(page.getByText('模型服务返回 HTTP 403')).toBeVisible();
  await expect(details.getByText('仅观察')).toBeVisible();
  await expect(details.getByRole('img', { name: '点击 · 日历' })).toBeVisible();
  await details.getByRole('button', { name: '上一步' }).click();
  await expect(details.getByRole('img', { name: '打开隔离预览' })).toBeVisible();
  await page.getByRole('button', { name: '受限 1' }).click();
  await expect(details.getByText('受限入口')).toBeVisible();
  await expect(page.getByRole('button', { name: '走查这条路径' })).toHaveCount(0);
  drafted = true;
  await page.reload();
  await expect(details.getByText('已实拍')).toBeVisible();
  await expect(page.getByText('走查通过')).toHaveCount(0);
  await details.getByRole('button', { name: '走查这条路径' }).click();
  await expect(page.getByRole('dialog').getByText('查看本周计划')).toBeVisible();
  await expect(page.getByRole('dialog').getByRole('checkbox').first()).not.toBeChecked();

  // A stored draft from before blocked paths were distinguished must be safe to reopen.
  rejected = true;
  await page.reload();
  await expect(page.getByText(/全部 1 条候选路径受阻/)).toBeVisible();
  await expect(details.getByRole('img', { name: '点击 · 日历' })).toBeVisible();
  await expect(details.getByText('写请求已拦截')).toBeVisible();
  await expect(page.getByRole('button', { name: '重新建图' })).toBeEnabled();
  await expect(page.getByRole('button', { name: /走查这条路径|选择全部|走查所选路径/ })).toHaveCount(0);
  await page.getByRole('button', { name: '建图依据' }).click();
  await expect(page.getByRole('dialog').getByText(/其中 1 条受阻/)).toBeVisible();

  mixed = true;
  await page.reload();
  await expect(page.getByText(/1 条受阻，只能回看/)).toBeVisible();
  await expect(page.getByRole('checkbox', { name: '走查 查看本周计划' })).toHaveCount(0);
  await page.getByRole('button', { name: '选择全部' }).click();
  await page.getByRole('button', { name: '走查所选路径 · 1' }).click();
  await expect(page.getByRole('dialog').getByText('核对下周计划')).toBeVisible();
  await expect(page.getByRole('dialog').getByText('查看本周计划')).toHaveCount(0);
});

test('同版多批走查可追溯到原记录，重复执行取最新结论，不拼接其他地图与候选', async ({ page }) => {
  const sha = 'a'.repeat(40), revision = 'r1', environment = 'qa', worker = 'web';
  const stamp = new Date().toISOString();
  const image = 'sha256:' + '1'.repeat(64);
  const map = { revision, sha, projectId: 'board', environment, at: stamp, entry: image, discovery: { summary: '路径' }, sources: ['index.html'],
    controls: [{ key: 'c1', name: '日历', role: 'link', blocked: false }],
    routes: ['w2', 'w1', 'w3'].map(id => ({ id, title: '日历' + id, area: '日历', actions: [['c1', 'click', '']], expect: [['page', 'text', id]] })) };
  const batch = (id: string, key: string) => ({ id, startedAt: stamp, sha, projectId: 'board', environment, worker, scope: [key],
    calls: [], candidates: [], status: 'passed', message: '记录 ' + id, mapRevision: revision, passes: [{ id, sha, phase: 'walk', startedAt: stamp, endedAt: stamp,
      walks: [{ id, route: key, variant: false, denied: 0, outcome: 'pass', frames: [{ at: stamp, image, action: '打开', observations: [] },
        { at: stamp, image, action: '点击 · 日历', observations: [{ check: '页面包含', expected: key, actual: key, ok: true }] }] }] }] });
  const current = batch('now', 'w2'), previous = batch('prev', 'w1');
  let retry = false;
  await page.route('**/rd-api/api/**', r => {
    const { pathname, searchParams } = new URL(r.request().url());
    if (pathname.endsWith('/overview')) return r.fulfill({ json: { projects: [{ id: 'board', name: '计划台' }], employees: [],
      webCheckProjectIds: ['board'], intakeProjectIds: [], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (pathname.endsWith('/chats')) return r.fulfill({ json: { chats: [] } });
    const other = batch('other', 'w3');
    if (pathname.endsWith('/web-check')) return r.fulfill({ json: { enabled: true, sha, employees: [], map,
      current: searchParams.get('run') === 'prev' ? previous : current,
      history: searchParams.get('run') === 'prev' ? [current] : [...(retry ? [{ ...batch('retry', 'w1'), status: 'blocked' }] : []), previous,
        { ...other, mapRevision: 'old' }, { ...other, id: 'different', sha: 'b'.repeat(40) },
        { ...other, id: 'qa2', environment: 'qa2' }, { ...other, id: 'different-worker', worker: 'other' },
        { ...other, id: 'repair', status: 'review' }] } });
    return r.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/check/board?shell=3');
  await expect(page.getByText('本次通过 1 条')).toBeVisible();
  const overview = page.getByText('同版累计通过 2 / 3');
  await overview.click();
  await page.getByRole('button', { name: '查看 W1 的走查记录' }).click();
  await expect(page.getByRole('status').filter({ hasText: '记录 prev' })).toBeVisible();
  await expect(overview).toHaveCount(0);
  await expect(page.getByRole('region', { name: '路径详情' }).getByRole('heading', { name: '日历w1' })).toBeVisible();
  retry = true;
  await page.getByRole('button', { name: '回到最新' }).click();
  await expect(page.getByText('同版累计通过 1 / 3')).toBeVisible();
});

test('输入边界取自浏览器实际控件，只读取可复验的范围', async ({ page }) => {
  await page.setContent('<input aria-label="标题" maxlength="120"><textarea aria-label="详情" maxlength="5000"></textarea>');
  const fields = await controls(page);
  expect(fields.find(c => c.name === '标题')?.maxLength).toBe(120);
  expect(fields.find(c => c.name === '详情')?.maxLength).toBeUndefined();
  const title = page.getByRole('textbox', { name: '标题' });
  await title.fill('测'.repeat(120));
  await expect(title).toHaveValue('测'.repeat(120));
  await page.setContent('<input aria-label="标题" maxlength="60">');
  await title.fill('测'.repeat(120));
  await expect(title).toHaveValue('测'.repeat(60));
});

test('后端和桌面源码路径可查依据，由旧宣传页生成的记录不可再走查', async ({ page }) => {
  const sha = 'b'.repeat(40);
  const run = { id: 'outline', startedAt: new Date().toISOString(), sha, calls: [], candidates: [], passes: [] };
  const projects = [{ id: 'service', name: '仓储服务' }];
  const reference = { file: 'routes/items.py', line: 21, title: 'GET /items' };
  const outline = { kind: 'service', excluded: ['docs/landing/index.html'], paths: [
    { title: '列出库存', goal: '能查到仓库中的物料', steps: [{ ...reference,
      test: { file: 'tests/test_items.py', line: 13, title: 'test_inventory' } }] },
    { title: '查看库区', goal: '返回库区详情', steps: [{ ...reference, title: 'GET /area' }] },
  ] };
  const old = { revision: 'old', site: { entry: 'docs/landing/index.html', unbuilt: [] }, sources: ['docs/landing/index.html'],
    entry: 'sha256:' + sha, controls: [], routes: [], scenes: [], discovery: { summary: '导航' }, sha };
  await page.route('**/rd-api/api/**', r => {
    const url = new URL(r.request().url());
    if (url.pathname.endsWith('/overview')) return r.fulfill({ json: { projects, employees: [], webCheckProjectIds: ['service'],
      intakeProjectIds: [], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (url.pathname.endsWith('/chats')) return r.fulfill({ json: { chats: [] } });
    if (url.pathname.endsWith('/web-check')) {
      const history = { ...run, id: 'old', status: 'passed', mapRevision: old.revision, message: '通过' };
      return r.fulfill({ json: { sha, enabled: true, history: url.searchParams.get('run') ? [] : [history], employees: [{ id: 'e1', name: '小研' }], map: old,
        current: url.searchParams.get('run') ? history : { ...run, status: 'outline', outline, message: '尚未执行' } } });
    }
    return r.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/check/service?shell=3');
  const source = page.getByRole('region', { name: '产品源码地图' });
  await expect(source.getByText('未执行', { exact: true })).toBeVisible();
  await expect(source.getByText('1 条路径有测试线索')).toBeVisible();
  await source.getByText(/历史文件线索 · test_inventory/).click();
  await expect(source.getByText(/旧地图未核实具体用例/)).toBeVisible();
  await expect(source.getByText('tests/test_items.py#L13')).toBeVisible();
  await source.getByRole('searchbox').fill('/area');
  await expect(source.getByText('GET /area')).toBeVisible();
  await source.getByRole('button', { name: '有关联测试' }).click();
  await source.getByRole('button', { name: '清除筛选' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(source.getByText('GET /items')).toBeVisible();
  expect(await source.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByLabel('历史走查').selectOption('old');
  await expect(page.getByText('历史辅助页面')).toBeVisible();
  await expect(page.getByRole('button', { name: /走查所选路径|走查这条路径/ })).toHaveCount(0);
});

test('后端路径回放使用真实字段语义，不请求虚构的页面截图', async ({ page }) => {
  const projects = [{ id: 'notes', name: '笔记服务' }];
  const at = new Date().toISOString();
  const sha = 'a'.repeat(40), digest = 'sha256:' + '3'.repeat(64);
  const http = { method: 'GET', path: '/openapi.json', status: 200, fields: [], digest, elapsedMs: 14, bytes: 1439, operations: 6, coverage: { selected: 1, restricted: 3, inputs: 2, other: 0 } };
  const entry = { action: '读取本次服务的接口声明', http, at, observations: [] };
  const operation = { method: 'POST', path: '/v1/ListNotes', kind: 'page' };
  const example = { action: 'POST /v1/ListNotes', at, http: {
    ...http, method: 'POST', path: operation.path, operations: undefined, coverage: undefined, requested: { page: 1, pageSize: 100 }, fields: ['Notes', 'Page'], page: 1, pageSize: 100, count: 2, total: 2, code: 0,
  }, observations: [{ check: 'ListNotes', actual: '分页契约一致', expected: '分页契约一致', ok: true }] };
  const sample = { id: 'sample', route: 'w1', outcome: 'pass', frames: [entry, example], note: '', denied: 0 };
  const map = { entry: digest, preview: 'asgi', http, sha, revision: digest, at, entryPath: '/', sources: ['app/main.py'],
    controls: [{ key: 'c1', role: 'operation', name: 'ListNotes', api: operation, blocked: false }],
    routes: [{ id: 'w1', area: '笔记', title: '查看全部笔记', goal: '列表可以分页', actions: [['c1', 'request', '']], expect: [['c1', 'http', '分页契约一致']] }],
    samples: [sample], discovery: { summary: '列表契约' } };
  const images: string[] = [];
  await page.route('**/rd-api/api/**', r => {
    const path = new URL(r.request().url()).pathname;
    if (path.endsWith('/overview')) return r.fulfill({ json: { projects, employees: [], webCheckProjectIds: ['notes'],
      intakeProjectIds: [], sessions: { inbox: [], active: [], recent: [] }, inbox: [], active: [], recent: [], triggers: [] } });
    if (path.endsWith('/chats')) return r.fulfill({ json: { chats: [] } });
    if (path.includes('/web-check/evidence/')) images.push(path);
    if (path.endsWith('/web-check')) return r.fulfill({ json: { enabled: true, sha, history: [], map,
      employees: [{ id: 'e1', name: '小研', repair: false }], current: {
        id: 'service', status: 'draft', startedAt: at, sha, calls: [], passes: [], candidates: [], mapRevision: digest, message: '已实测',
      } } });
    return r.fulfill({ status: 404, json: {} });
  });
  await page.goto('/#/v3/check/notes?shell=3');
  const detail = page.getByRole('region', { name: '路径详情' });
  const receipt = detail.getByRole('region', { name: '接口回执' });
  await expect(receipt.getByText('/v1/ListNotes')).toBeVisible();
  await expect(receipt.getByText('业务码')).toBeVisible();
  await expect(receipt.getByText('返回 2 条 · 共 2 条')).toBeVisible();
  await detail.getByRole('button', { name: '上一步' }).click();
  await expect(receipt.getByText('/openapi.json')).toBeVisible();
  await detail.getByRole('button', { name: '1 ListNotes' }).click();
  await expect(receipt.getByText('请求第 1 页 · 每页 100 条')).toBeVisible();
  await expect(receipt.getByText('返回第 1 页 · 每页 100 条')).toBeVisible();
  await page.getByRole('button', { name: '建图依据' }).click();
  await expect(page.getByRole('dialog').getByText('3受限或已排除')).toBeVisible();
  await page.keyboard.press('Escape');
  await detail.getByRole('button', { name: '走查这条路径' }).click();
  await expect(page.getByRole('dialog').getByText('请求 · ListNotes')).toBeVisible();
  await expect(page.getByText(/远端同步和外部系统不在验收范围/)).toBeVisible();
  expect(images).toEqual([]);
});

test('仅离线 Host 的限定启动与读取 RPC 可以使用本地通道', async () => {
  const { localRpc } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  expect(localRpc('/api/session/list')).toBe(true);
  expect(localRpc('/api/settings/describe')).toBe(true);
  expect(localRpc('/api/credentials/describe')).toBe(true);
  expect(localRpc('/api/credentials/get')).toBe(false);
  expect(localRpc('/api/credentials/set')).toBe(false);
  expect(localRpc('/bundle/server/action', { action: 'settings/update', payload: { action: 'settings/get' } })).toBe(false);
  expect(localRpc('/bundle/server/action', { payload: { action: 'settings/get' } })).toBe(true);
  for (const path of ['/api/session/delete', 'https://example.org/api/session/list', '/api/../list', '/api/session/send', '/api/workspace/create'])
    expect(localRpc(path)).toBe(false);
  expect(localRpc('/bundle/server/action', { payload: { action: 'settings/update' } })).toBe(false);
});

test('进入功能页后只核对搜索框相邻的可见结果数量，不借用其他区域的数值', async ({ page }) => {
  const { resultCounter, compareResults } = await import(new URL('../../../deploy/web-check/browser.mjs', import.meta.url).href);
  await page.setContent('<section>展示首页</section><div id="bar"><span>1 项</span><input type="search"></div><footer>Showing 3 of 10 records</footer>');
  const search = page.getByRole('searchbox');
  const before = await resultCounter(page, search);
  await search.fill('zero');
  expect((await compareResults(page, before, '无匹配项')).ok).toBe(false);
  await page.locator('span').evaluate(node => node.outerHTML = '<span>0 项</span>');
  expect(await compareResults(page, before, '无匹配项')).toMatchObject({ ok: true, actual: '1 项 → 0 项' });
  await page.locator('span').evaluate(node => node.outerHTML = '<span>1 项</span><span>0 项</span>');
  expect(await compareResults(page, before, '无匹配项')).toMatchObject({ ok: false, actual: '未找到' });
});
