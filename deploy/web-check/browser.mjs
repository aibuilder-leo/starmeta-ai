// Trusted executable. The application and its dependencies run in another container.
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';

let plan;
let launchToken;
const origin = 'http://127.0.0.1:5173';

const sensitive = /[?&]token=|password|api.?key|secret|access.?token|authorization|bearer\s|private.?key|cookie|密码|令牌|密钥|验证码|凭证|手机号|邮箱|[\w.-]+@[\w.-]+\.\w+/i;
const risk = /(?:取消)?固定|添加工作区|添加文件|删除|移除|重命名|改名|发送|提交|购买|支付|充值|保存|部署|发布|合并|确认|执行|派发|授权|注册|登录|登出|退出|邀请|上传|下载|清[空除]|同步|绑定|重置|注销|启用|停用|审批|通过申请|归档|撤销|新建群组|接入项目|新建项目|创建项目|分享|反馈|保存|重试|更改权限|移出|允许检出|外发|终止|导出|打印|订阅|新建|新增|立即开通|创建|下单|运行任务|更新配置|加入|开启|终止|通知|更改|退出|\b(new|rename|export|print|record|generate|void|create|add\s+\w+|unsubscribe|subscribe|join|launch|enable|disable|start job|connect|execute|terminate|delete|remove|destroy|clear|submit|send|publish|buy|pay|order|checkout|save|install|deploy|merge|upload|download|login|logout|register|invite|sync|confirm|sign in|sign out|share|archive|reset|approve|purchase)\b/i;
const text = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const safe = s => sensitive.test(s) ? '[隐藏]' : s.slice(0, 240);
const isUnsafe = el => el.evaluate(node => ({
  submit: !!node.form && (node.type === 'submit' || node.tagName === 'INPUT' && node.type === 'image'),
  private: node.tagName === 'INPUT' && /^(password|email|file|tel|hidden)$/i.test(node.type) ||
    !!node.closest('[autocomplete*="password"],[autocomplete="one-time-code"]'),
  other: node.tagName === 'A' && (node.origin !== node.ownerDocument.location.origin || node.hasAttribute('download') || node.target === '_blank'),
  id: [node.getAttribute('name'), node.getAttribute('data-action'), node.getAttribute('data-tab'), node.id, node.getAttribute('title'), node.getAttribute('aria-label'),
    node.tagName === 'A' ? [node.pathname, node.search, node.hash].join(' ') : '',
    node.tagName === 'BUTTON' ? [node.value, node.innerText, node.querySelector('i,svg')?.getAttribute('class')].join(' ') : ''].join(' '),
}));
async function deniedControl(el, name) {
  const flags = await isUnsafe(el);
  return flags.private || flags.submit || flags.other || risk.test(name) || sensitive.test(name) ||
    sensitive.test(flags.id) || risk.test(flags.id);
}
const roles = /^(button|link|tab|textbox|combobox|checkbox|radio|switch|spinbutton|searchbox|status)$/;
// The Playwright :visible pseudo-class includes zero-opacity toasts. A
// transient announcement is not evidence of a visible product result.
const visibleText = el => el.evaluate(node =>
  node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ? node.innerText : '');
const live = ':is([aria-live="polite"],[aria-live="assertive"])';
const leaf = ':is(span,div,p,b,strong,em)[id]:not([role]):not([contenteditable]):not(:has(*))';
const liveLeaves = live + ' ' + leaf + ',' + live + leaf;

async function addLiveResults(page, controls) {
  // Only a stable, unique, visible text leaf in a declared live region can
  // provide a result. Keep the identifier out of the action vocabulary.
  for (const el of (await page.locator(liveLeaves).all()).slice(0, 24)) {
    if (controls.length >= 160) break;
    const liveId = await el.getAttribute('id');
    if (!/^[A-Za-z][\w-]{0,39}$/.test(liveId ?? '') || sensitive.test(liveId)) continue;
    const current = text(await visibleText(el));
    if (!current || current.length > 65 || sensitive.test(current) ||
      await el.evaluate(n => !!n.closest('button,a,form,[role=button],[role=link],[contenteditable],[aria-hidden=true]'))) continue;
    const control = { key: 'c' + (controls.length + 1), role: 'status', name: liveId + ' · 当前 ' + current,
      readOnly: true, liveId, blocked: false };
    const located = find(page, control);
    if (await page.locator('[id=' + JSON.stringify(liveId) + ']').count() === 1 &&
        await located.count() === 1 && await located.and(el).count() === 1) controls.push(control);
  }
}

// The accessibility snapshot is YAML. Names can be JSON strings, plain
// scalars or quoted together with the role. Validate any fallback against
// the original element and require a unique accessible name on the page.
// A fragment alone is not proof of navigation. Pin a unique heading and
// observe the viewport after clicking the original same-document link.
async function sectionFor(el) {
  const href = await el.getAttribute('href');
  if (!/^#[a-zA-Z][\w-]{0,63}$/.test(href ?? '') || risk.test(href) || sensitive.test(href)) return;
  const id = href.slice(1);
  const section = await el.evaluate((link, id) => {
    if (link.tagName !== 'A' || link.href.split('#')[0] !== link.ownerDocument.location.href.split('#')[0]) return;
    const matches = link.ownerDocument.querySelectorAll('#' + id);
    if (matches.length !== 1) return;
    const node = matches[0];
    const title = node.matches('h1,h2,h3') ? node : node.querySelector('h1,h2,h3');
    if (title && !title.closest('[aria-hidden=true]')) return title.textContent;
  }, id);
  const title = text(section);
  if (title && title.length <= 110 && safe(title) === title && !/[\w-]{32,}|\/(?:home|Users|workspace)\//.test(title))
    return { id, title };
}

// Skip links may be off screen until focused. Re-check the link after any focus handlers run.
export async function activateSection(el, target) {
  if ((await sectionFor(el))?.id !== target.section.id) return false;
  const outside = await el.evaluate(node => {
    const r = node.getBoundingClientRect();
    return r.right <= 0 || r.bottom <= 0 || r.left >= globalThis.innerWidth || r.top >= globalThis.innerHeight;
  });
  if (outside) {
    await el.focus();
    if (await el.count() !== 1 || !await el.isVisible() || !await el.evaluate(node => node.matches(':focus')) ||
      await deniedControl(el, target.name) || (await sectionFor(el))?.id !== target.section.id) return false;
  }
  await el.click();
  return true;
}

export async function sectionAt(page, section) {
  if (!section || !/^[a-zA-Z][\w-]{0,63}$/.test(section.id) ||
      new URL(page.url()).hash !== '#' + section.id) return '未定位到目标段落';
  const title = await page.evaluate(id => {
    const nodes = globalThis.document.querySelectorAll('#' + id);
    if (nodes.length !== 1) return;
    const root = nodes[0];
    const el = root.matches('h1,h2,h3') ? root : root.querySelector('h1,h2,h3');
    if (!el || el.closest('[aria-hidden=true]') || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
    const r = el.getBoundingClientRect();
    const hit = globalThis.document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    if (r.width > 0 && r.height > 0 && hit && el.contains(hit)) return el.textContent;
  }, section.id);
  if (!title) return '目标标题未进入视口';
  return text(title) === section.title ? section.title : '目标标题已变化';
}

// Some sites use plain sibling list items for tabs. Require both the
// original short key and exact visible label, with no nested controls.
// The class name (e.g. "active") is never evidence of a selected state.
const listTabs = ':is(ul,ol):has(> li[data-tab] ~ li[data-tab]) > li[data-tab]' +
  ':not([role],[contenteditable],[aria-hidden=true],[aria-disabled=true],form *,[inert] *)' +
  ':not(:has(a,button,input,select,textarea,form,[role],[contenteditable],[data-action])):visible';

async function addListTabs(page, controls) {
  for (const el of (await page.locator(listTabs).all()).slice(0, 24)) {
    if (controls.length >= 160) break;
    const listTab = await el.getAttribute('data-tab');
    if (!/^[A-Za-z][\w-]{0,39}$/.test(listTab ?? '') || sensitive.test(listTab)) continue;
    const name = text(await visibleText(el));
    if (!cleanLine(name)) continue;
    const tab = { key: 'c' + (controls.length + 1), role: 'tab', name, listTab, blocked: await deniedControl(el, name) };
    const located = find(page, tab);
    if (await located.count() === 1 && await located.and(el).count() === 1) controls.push(tab);
  }
}

// Resolve a repeated glyph through its own visible heading, never its index.
// Recheck the collapsed option group before every click in a fresh browser.
const arrow = /^[▶▸►▹▷⯈]$/u;
async function disclosureTitle(el) {
  const name = await el.evaluate(node => {
    const row = node.parentElement, panel = row?.nextElementSibling;
    const visible = item => item.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    if (!node.matches('button:not([aria-pressed],[aria-selected])') || node.form || node.closest('form') ||
        !visible(node) || row?.childElementCount !== 2 || !panel || visible(panel) ||
        !panel.querySelector('input:is([type=checkbox],[type=radio])')) return '';
    const label = node.nextElementSibling || node.previousElementSibling;
    return label?.matches('p,span,b,strong,h2,h3,h4,h5,h6') && visible(label) ? label.innerText : '';
  });
  const title = text(name);
  return title.length <= 60 && /\p{L}/u.test(title) && !sensitive.test(title) ? title : '';
}

export async function inventory(page) {
  const items = await page.locator('button:visible, a[href]:visible, input:visible, textarea:visible, select:visible, output:visible, [role]:visible, [contenteditable="true"]:visible').all();
  const controls = [];
  for (const el of items.slice(0, 180)) {
    // Rerenders can detach a previously visible item. A detached item has
    // no usable name and cannot invalidate the rest of the page.
    const snapshot = await el.ariaSnapshot({ timeout: 850 }).catch(() => '');
    if (!snapshot) continue;
    const row = snapshot.split('\n')[0].replace(/^- /, '');
    const scalar = row.startsWith("'") ? row.slice(1).replaceAll("''", "'") : row;
    const match = /^(\w+)(?: ("(?:\\.|[^"])*"))?/.exec(scalar);
    if (!match || !roles.test(match[1])) continue;
    const role = match[1];
    if (role === 'status' && !text(await visibleText(el))) continue;
    let label = '';
    try { if (match[2]) label = text(JSON.parse(match[2])); } catch { /* use the exact control label */ }
    if (!label) label = text(await el.evaluate(node => node.getAttribute('aria-label') ||
      node.getAttribute('placeholder') || (['button', 'link', 'tab'].includes(node.getAttribute('role')) ||
        ['BUTTON', 'A'].includes(node.tagName) ? node.innerText : node.type === 'button' ? node.value : '')));
    // An icon-only native button may expose a short operation value. Never
    // use fields, form submission values or arbitrary attributes as input.
    const disclosure = role === 'button' && arrow.test(label);
    if (disclosure) {
      label = await disclosureTitle(el);
      if (!label) continue;
    }
    let byValue = false;
    if (role === 'button' && /^[\uE000-\uF8FF\s]*$/u.test(label)) {
      const symbol = await el.evaluate(node => node.matches('button[type=button][value]') && !node.form ? node.value : '');
      if (!/^\p{L}[\p{L}_-]{0,19}$|^[\p{Sm}*/%.-]$/u.test(symbol)) continue;
      label = symbol;
      byValue = true;
    }
    const unnamed = !label && ['textbox', 'searchbox', 'spinbutton', 'status', 'combobox'].includes(role);
    const name = label || (unnamed ? '唯一未命名控件 · ' + role : '');
    if (!name || name.length > 120 || sensitive.test(name)) continue;
    const located = find(page, { role, name, unnamed, byValue, disclosure });
    if (await located.count() !== 1 || await located.and(el).count() !== 1) continue;
    const control = { key: 'c' + (controls.length + 1), role, name, blocked: await deniedControl(el, name) };
    if (role === 'link' && !control.blocked) {
      const section = await sectionFor(el);
      if (section) control.section = section;
      else if ((await el.getAttribute('href'))?.startsWith('#') && !/^#\//.test(await el.getAttribute('href'))) control.blocked = true;
    }
    if (role === 'textbox' || role === 'searchbox') {
      const limit = await el.evaluate(node => node.maxLength);
      if (Number.isInteger(limit) && limit > 0 && limit <= 240) control.maxLength = limit;
    }
    if (unnamed) control.unnamed = true;
    if (byValue) control.byValue = true;
    if (disclosure) control.disclosure = true;
    if (role === 'status' || !await el.isEnabled() || await el.evaluate(node => node.readOnly === true)) control.readOnly = true;
    const group = text(await el.evaluate(node => node.closest('[role=group],[role=tablist],fieldset')?.getAttribute('aria-label')));
    const pressed = await el.getAttribute('aria-pressed') ?? await el.getAttribute('aria-selected');
    if (group && group.length <= 120 && !sensitive.test(group)) control.group = group;
    if (pressed !== null) control.pressed = pressed === 'true';
    if (role === 'combobox') {
      const options = (await el.locator('option').allTextContents()).map(text);
      const selected = text((await el.locator('option:checked').allTextContents())[0]);
      if (selected && !sensitive.test(selected) && selected.length <= 120) control.selected = selected;
      control.options = options.filter(s => s && !sensitive.test(s) && s.length <= 120).slice(0, 32);
    }
    controls.push(control);
    if (controls.length >= 160) break;
  }
  await addListTabs(page, controls);
  await addLiveResults(page, controls);
  return controls;
}
function find(page, control) {
  if (control.disclosure) return page.getByText(control.name, { exact: true }).locator('..')
    .locator(':scope > button').and(page.getByRole('button', { name: arrow }));
  if (control.listTab) return page.locator(listTabs + '[data-tab=' + JSON.stringify(control.listTab) + ']')
    .and(page.getByText(control.name, { exact: true }));
  if (control.liveId) return page.locator(liveLeaves).and(page.locator('[id=' + JSON.stringify(control.liveId) + ']'));
  if (control.byValue) return page.getByRole('button').and(page.locator('button[type=button][value=' + JSON.stringify(control.name) + ']'));
  if (control.unnamed) return page.getByRole(control.role, { name: '', exact: true });
  const el = page.getByRole(control.role, { name: control.name, exact: true });
  if (!['textbox', 'searchbox', 'spinbutton'].includes(control.role)) return el;
  return el.or(page.getByPlaceholder(control.name, { exact: true }).and(page.getByRole(control.role)));
}
async function frame(page, action, state) {
  const image = await page.screenshot({ type: 'jpeg', quality: 76, animations: 'disabled', timeout: 6500,
    mask: [page.locator('input[type=password],input[type=email],input[type=tel],[autocomplete*=password],[autocomplete=one-time-code]'),
      page.getByText(sensitive), page.getByText(/\/Users\/|\/home\/|\/private\/var\/|\/workspace\/|[A-Za-z0-9_-]{45,}/)],
    maskColor: '#cbd5e1' });
  if (image.length > 460800) throw Error('frame_size');
  return { action, state, at: new Date().toISOString(), image: image.toString('base64'), observations: [] };
}

// Only the offline DSH runtime uses RPC for reads and for bootstrapping its
// disposable empty profile. A Web project never gets a POST or socket grant.
export function localRpc(path, payload) {
  // The empty host profile asks whether references are configured at startup.
  // No credential value, provider data or write methods are needed.
  if (path === '/api/credentials/describe') return true;
  if (!/^\/[\w-]+\/(?:[\w-]+\/){0,4}[\w-]+$/.test(path) ||
      /\/(?:auth|token|secrets?|password|billing|admin|credentials?|permissions?)\//i.test(path)) return false;
  const verb = path.split('/').at(-1);
  if (path.endsWith('/server/action')) {
    if (payload?.payload?.action && payload?.action && payload.payload.action !== payload.action) return false;
    const action = payload?.payload?.action ?? payload?.action;
    return ['settings/get', 'models/credential-status', 'models/sync-credential'].includes(action);
  }
  return /^(?:list(?:[A-Z]\w*)?|[a-z]+-list|overview|describe|status|inventory|catalog|get|inspect|discoverModels|cloud-session-native-target)$/.test(verb) ||
    ['/api/dynamicCordisRunner/syncInspectManifest', '/api/deviceHub/reportRecognition',
      '/api/deviceHub/reportBrowserDetails', '/api/workspace/initializeDefault'].includes(path);
}
async function bootHost() {
  for (let n = 0; n < 240; n++) {
    const response = await fetch('http://127.0.0.1:5174/launch', { redirect: 'error', signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (!response) { await delay(500); continue; }
    if (!response.ok || Number(response.headers.get('content-length')) > 256) break;
    const token = await response.text();
    if (/^[\w-]{16,256}$/.test(token)) return token;
    break;
  }
  throw Error('preview');
}

async function readyHost(page) {
  const later = page.getByRole('button', { name: /^(?:稍后设置|Set up later|Maybe later)$/i });
  await page.locator('button:visible').first().waitFor({ timeout: 15000 }).catch(() => {});
  await delay(900);
  if (await later.count() === 1 && await later.isVisible() && !await deniedControl(later, await later.innerText())) {
    await later.click();
    await delay(550);
  }
  if (!await page.locator('button:visible').count() ||
      /Failed to load plugins|web boot:.*did not activate|加载插件失败/i.test(await page.locator('body').innerText()))
    throw Error('preview');
}

// A dev server can serve the shell before its API is listening. Only retry
// the initial GET navigation, never a user action or a denied request.
export async function openPreview(browser, entry, dev, base = origin) {
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block',
    viewport: { width: 1440, height: 918 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' });
  const stats = { denied: 0, noAccess: false, unstable: false, retries: 0 };
  await context.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (!['GET', 'HEAD'].includes(req.method())) {
      let allowed = false;
      if (launchToken && req.method() === 'POST' && url.origin === origin && !url.search &&
          req.postDataBuffer()?.length <= 65536) {
        try { allowed = localRpc(url.pathname, req.postDataJSON()); } catch { /* malformed RPC */ }
      }
      if (!allowed) { stats.denied++; return route.abort(); }
    }
    if (url.origin !== base) return route.abort();
    return route.continue();
  });
  await context.routeWebSocket('**/*', ws => {
    const url = new URL(ws.url());
    if (launchToken && url.origin === 'ws://127.0.0.1:5173' && url.pathname === '/api/remote.mux') ws.connectToServer();
  });
  const needed = req => ['document', 'fetch', 'xhr', 'script'].includes(req.resourceType()) &&
    req.method() === 'GET' && new URL(req.url()).origin === base;
  context.on('response', response => {
    if ([401, 403].includes(response.status())) stats.noAccess = true;
    if ((response.status() >= 500 || response.status() >= 400 && response.request().resourceType() === 'document') && needed(response.request())) stats.unstable = true;
  });
  context.on('requestfailed', req => {
    if (needed(req) && req.failure()?.errorText !== 'net::ERR_ABORTED') stats.unstable = true;
  });
  const page = await context.newPage();
  page.on('dialog', d => d.dismiss());
  page.setDefaultTimeout(3000);
  try {
    for (;;) {
      stats.unstable = false;
      await page.goto(launchToken ? origin + '/?token=' + launchToken : base + entry, { waitUntil: 'domcontentloaded', timeout: 20000 });
      if (launchToken) await readyHost(page);
      else if (!stats.unstable)
        await page.locator('button:visible, a[href]:visible, textarea:visible, input:visible, select:visible, [role=button]:visible, ' + listTabs)
          .first().waitFor({ timeout: 5200 }).catch(() => {});
      await delay(700);
      if (stats.noAccess || await page.locator('input[type=password]:visible').count()) throw Error('identity');
      if (stats.denied) throw Error('write');
      const notices = await page.locator('[role=status]:visible,[role=alert]:visible').allTextContents();
      if (notices.some(n => /暂时无法读取|(?:接口|账号|项目|数据|服务)(?:暂时)?(?:不可用|加载失败)|failed to (?:load|fetch)|service unavailable/i.test(n)))
        stats.unstable = true;
      if (!stats.unstable || !dev || stats.retries >= 4) break;
      await delay(1100 * ++stats.retries);
      if (stats.denied) throw Error('write');
      if (stats.noAccess) throw Error('identity');
    }
    return { context, page, stats };
  } catch (error) {
    await context.close();
    throw error;
  }
}

const cleanLine = s => s && s.length <= 110 && !sensitive.test(s) &&
  !/[a-z0-9_-]{32,}|(?:\/home|\/Users|\/workspace|\/private\/var)\//i.test(s);
// A ticking clock alone does not prove we reached another view.
const clockOnly = /^(?:上午|下午|am|pm)?\s*\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?$/i;
const contentLines = async page => (await page.locator('body').innerText()).split('\n').map(text)
  .filter(s => cleanLine(s) && !clockOnly.test(s));
const cosmetics = /外观|深浅|主题|收起|折叠|展开导航|返回|关闭|刷新|退出|撤销|\b(theme|dark mode|collapse|close|back|refresh|reload|undo)\b/i;

// Rank structural navigation ahead of incidental controls. Only follow a
// single safe link, tab or navigation button from a fresh, unauthenticated page.
async function navigation(page, controls) {
  const candidates = [];
  for (const c of controls) {
    if (c.blocked || c.readOnly || c.unnamed || c.byValue || c.pressed ||
      !['link', 'tab', 'button'].includes(c.role) || cosmetics.test(c.name)) continue;
    const el = find(page, c);
    const nav = await el.evaluate(node => ({
      primary: !!node.closest('nav,aside,[role=navigation],[role=tablist]'),
      header: !!node.closest('header,[role=banner]'),
      panel: node.hasAttribute('aria-controls') || node.hasAttribute('aria-haspopup'),
      current: node.matches('[aria-current]:not([aria-current=false]),[aria-expanded=true]'),
    }));
    if (nav.current) continue;
    const score = c.section || c.role === 'tab' ? 6 : nav.primary ? 5 : c.disclosure || c.role === 'link' ? 4 :
      nav.header || nav.panel ? 3 : /查看|搜索|列表|筛选|详情|设置|菜单|帮助|\b(view|search|browse|show|filter|menu|help|details|settings)\b/i.test(c.name) ? 2 : 0;
    if (score || launchToken && c.role === 'button') candidates.push({ c, score });
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 10).map(item => item.c);
}

const sameControl = (a, b) => a.role === b.role && a.name === b.name && a.liveId === b.liveId &&
  a.unnamed === b.unnamed && a.byValue === b.byValue && a.listTab === b.listTab && a.disclosure === b.disclosure;

// Never follow an externally supplied locator or trust an earlier name
// after navigation. Re-open from the entry for each independent branch.
async function openBranch(browser, entry, dev, base, c) {
  const opened = await openPreview(browser, entry, dev, base);
  const { page, context, stats } = opened;
  const clean = async () => !stats.unstable && !stats.denied && !stats.noAccess &&
    context.pages().length === 1 && new URL(page.url()).origin === base &&
    !await page.locator('input[type=password]:visible').count();
  try {
    const el = find(page, c);
    if (!await clean() || await el.count() !== 1 || !await el.isVisible() || !await el.isEnabled() ||
        await deniedControl(el, c.name) || c.disclosure && await disclosureTitle(el) !== c.name ||
        c.section && (await sectionFor(el))?.id !== c.section.id) throw Error('restricted');
    const original = new Set(await contentLines(page));
    await el.click();
    await delay(launchToken ? 1000 : 600);
    if (!await clean() || c.section && (await sectionAt(page, c.section)) !== c.section.title) throw Error('unavailable');
    return { ...opened, original, clean };
  } catch (e) {
    await context.close();
    throw e;
  }
}

const nextStep = c => !c.blocked && !c.readOnly && !c.unnamed && (c.role === 'tab' && c.pressed === false ||
  c.role === 'combobox' && c.selected && c.options?.length > 1 &&
    /筛选|分类|排序|过滤|状态|范围|类别|\b(?:filter|sort|category|status|range|group by)\b/i.test(c.name));

async function extendBranch(browser, entry, dev, base, first, child) {
  const { context, page, clean } = await openBranch(browser, entry, dev, base, first);
  try {
    const el = find(page, child);
    if (await el.count() !== 1 || !await el.isEnabled() || !await el.isVisible() || await deniedControl(el, child.name) ||
      await el.evaluate(n => !!n.form || !!n.closest('form'))) return;
    let action;
    if (child.role === 'combobox') {
      const option = child.options.find(s => s !== child.selected && !risk.test(s) && cleanLine(s));
      if (!option || text(await el.locator('option:checked').innerText()) !== child.selected) return;
      await el.selectOption({ label: option });
      action = '选择 · ' + child.name + ' → ' + option;
    } else {
      if (await el.getAttribute('aria-selected') !== 'false') return;
      await el.click();
      action = '点击 · ' + child.name;
    }
    await delay(480);
    if (!await clean()) return;
    const shot = await frame(page, action, await describeState(page, child));
    if (await clean()) return { key: child.key, frame: shot };
  } finally { await context.close(); }
}

export async function explore(browser, entry, dev, controls, candidates, base = origin) {
  const scenes = [];
  const destinations = new Map();
  const start = Date.now();
  for (const c of candidates.slice(0, 10)) {
    if (Date.now() - start > 93000 || scenes.length >= 8) break;
    if (c.blocked || c.readOnly || c.after || !['button', 'link', 'tab'].includes(c.role)) continue;
    let context;
    try {
      const opened = await openBranch(browser, entry, dev, base, c);
      context = opened.context;
      const { page, original, clean } = opened;
      const labels = [...new Set((await contentLines(page)).filter(s => !original.has(s)))].slice(0, 14);
      const headings = (await page.getByRole('heading').allInnerTexts()).map(text);
      const children = c.section ? [] : (await inventory(page).catch(() => [])).filter(child => !controls.some(
        old => !old.after && sameControl(old, child))).slice(0, 24);
      if (!c.section && !labels.length && children.every(child => child.blocked)) continue;
      const title = c.section?.title ?? headings.find(h => cleanLine(h) && !original.has(h) &&
        !/^(?:说明|帮助|返回|back|help|description)$/i.test(h)) ?? c.name;
      const capture = await frame(page, '点击 · ' + c.name, title);
      if (!await clean()) continue;
      // An address is not a state. Keep different tabs/selections at the same
      // URL, but collapse duplicate links to the exact same observed content.
      const fingerprint = JSON.stringify([page.url(), c.section?.title, labels, children, await contentLines(page)]);
      const alias = destinations.get(fingerprint);
      if (alias) {
        (alias.aliases ??= []).push(c.key);
        continue;
      }
      const scene = { via: c.key, title, labels, frame: capture };
      destinations.set(fingerprint, scene);
      scenes.push(scene);
      for (const child of children.slice(0, 160 - controls.length))
        controls.push({ ...child, key: 'c' + (controls.length + 1), after: c.key });
    } catch { /* Missing or changed destinations do not supply evidence. */ }
    finally { await context?.close(); }
  }
  // Give multiple areas a turn before exploring a third control on one page.
  let attempts = 0;
  for (let i = 0; i < 3; i++) for (const scene of scenes) {
    const child = controls.filter(c => c.after === scene.via && nextStep(c))[i];
    if (!child) continue;
    if (attempts++ >= 6 || Date.now() - start > 148000) return scenes;
    const first = controls.find(c => c.key === scene.via);
    const step = await extendBranch(browser, entry, dev, base, first, child).catch(() => undefined);
    if (step && step.frame.image !== scene.frame.image) (scene.next ??= []).push(step);
  }
  return scenes;
}

async function describeState(page, target) {
  if (target.section) return sectionAt(page, target.section);
  const current = find(page, target);
  if (await current.count() === 1) {
    const pressed = await current.getAttribute('aria-pressed') ?? await current.getAttribute('aria-selected');
    if (pressed != null) return target.name + (pressed === 'true' ? ' 已选中' : ' 未选中');
    if (target.role === 'combobox') {
      const option = text((await current.locator('option:checked').allTextContents())[0]);
      if (cleanLine(option)) return '当前选项 · ' + option;
    }
  }
  const titles = (await page.locator('dialog[open], [role=dialog], main, [role=main]').getByRole('heading').allInnerTexts()).map(text);
  const title = titles.find(cleanLine);
  if (title) return '页面标题 · ' + title;
}

const control = key => plan.controls.find(c => c.key === key);
// Some toggles add a qualifier to their label on a state change. Only
// rebind a unique, safe toggle in an otherwise unchanged named group.
export async function resolveToggle(page, target, controls) {
  if (!target.group || target.pressed === undefined || target.role !== 'button' ||
    target.byValue || target.blocked || target.readOnly || await find(page, target).count()) return target;
  const peers = controls.filter(c => c.role === target.role && c.group === target.group);
  const group = page.getByRole('group', { name: target.group, exact: true });
  const buttons = group.getByRole(target.role);
  const idx = peers.indexOf(target);
  if (peers.length < 2 || idx < 0 || await group.count() !== 1 || await buttons.count() !== peers.length) return target;
  for (const [i, peer] of peers.entries()) {
    if (i !== idx && await buttons.nth(i).and(find(page, peer)).count() !== 1) return target;
  }
  const el = buttons.nth(idx);
  const name = text(await el.evaluate(node => node.getAttribute('aria-label') || node.innerText));
  const pressed = await el.getAttribute('aria-pressed');
  if (!name.includes(target.name) || name.length > 120 || pressed !== String(!target.pressed) ||
    !await el.isEnabled() || await deniedControl(el, name)) return target;
  const changed = { ...target, name };
  const exact = find(page, changed);
  return await exact.count() === 1 && await exact.and(el).count() === 1 ? changed : target;
}
// Only compare an unambiguous, visible result count. A changed total, a
// blank list or an unrelated empty-state message is not proof of filtering.
const countLine = /^(?:showing|displaying|显示|已显示|正在显示)\s*(\d{1,9})\s*(?:of|\/|，?共)\s*(\d{1,9})\s*([\p{L} ]{0,36})[.。]?$/iu;
// A local count such as "4 items" has no denominator. Bind it to the
// search box's own toolbar. The numeric element may remount while searching.
async function adjacentCount(field) {
  return field.evaluate(input => {
    const box = input.parentElement;
    if (!input.isConnected || !box || box.children.length > 18 ||
        box.querySelectorAll('input,textarea,[role=searchbox]').length !== 1) return;
    const matches = Array.from(box.children).flatMap(node => {
      if (node === input || !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
        node.matches('a, button, [role=button], input, select') || node.querySelector('button,a,input')) return [];
      const match = /^(\d{1,9})\s*(项|条|条结果|items?|results?)$/i.exec(node.innerText?.trim() ?? '');
      return match ? [{ shown: Number(match[1]), unit: match[2].toLowerCase().replace(/s$/, '') }] : [];
    });
    return matches.length === 1 ? matches[0] : undefined;
  });
}

export async function resultCounter(page, search) {
  if (search) {
    const field = await search.elementHandle({ timeout: 700 });
    const local = await adjacentCount(field);
    if (local) return { field, ...local };
  }
  const matches = await page.getByText(countLine).all();
  if (matches.length > 12) return;
  let count;
  for (const item of matches) {
    if (!await item.isVisible()) continue;
    const element = await item.elementHandle({ timeout: 700 });
    const match = countLine.exec(text(await visibleText(element)));
    if (!match) continue;
    const shown = Number(match[1]), total = Number(match[2]);
    if (count || !total || shown > total) return;
    count = { element, shown, total, unit: match[3].toLowerCase() };
  }
  return count;
}

async function currentTotal(page, before) {
  if (before.field) {
    const local = await adjacentCount(before.field);
    return local?.unit === before.unit ? local.shown : undefined;
  }
  const after = await resultCounter(page);
  if (after) {
    if (before.total === after.total && before.unit === after.unit &&
        await before.element.evaluate((node, other) => node === other, after.element)) return after.shown;
    return;
  }
  if (!await before.element.isVisible()) return;
  const line = text((await visibleText(before.element)).split('\n')[0]);
  if (/^(?:no (?:[\p{L} ]{1,36} )?(?:match(?:es)?(?: (?:your |the )?(?:filters?|search|criteria|query))?|found)|无匹配项|未找到(?:符合条件的|匹配的)?(?:结果|记录|商品))[.。!！]?$/iu.test(line)) return 0;
}

export async function compareResults(page, before, expected, middle) {
  const restore = expected === '恢复初始数量';
  const shown = before?.shown ? await currentTotal(page, before) : undefined;
  if (shown === undefined || restore && middle === undefined) {
    return { check: '结果数', expected, actual: '未找到', ok: false };
  }
  const steps = restore ? [before.shown, middle, shown] : [before.shown, shown];
  const actual = steps.map(n => before.field ? n + ' 项' : n + '/' + before.total).join(' → ');
  const narrowed = steps[1] > 0 && steps[1] < before.shown;
  const ok = expected === '无匹配项' ? shown === 0 : restore ? narrowed && shown === before.shown :
    expected === '减少且非空' && narrowed;
  return { check: '结果数', expected, actual, ok };
}

async function observe(page, [key, test, expected], before, middle) {
  if (test === 'results') return compareResults(page, before, expected, middle);
  const target = control(key);
  let actual = '未找到';
  if (key === 'page') {
    const exists = text(await page.locator('body').innerText()).includes(text(expected));
    actual = exists ? expected : '未出现';
    return { check: test === 'text' ? '页面包含' : '页面不含', expected, actual, ok: test === 'text' ? exists : !exists };
  }
  if (test === 'section') {
    actual = await sectionAt(page, target.section);
    return { check: target.name.slice(0, 92) + ' · 定位并看到标题', expected, actual, ok: actual === expected };
  }
  const el = find(page, test === 'pressed' ? await resolveToggle(page, target, plan.controls) : target);
  const visible = await el.count() === 1 && await el.isVisible();
  if (test === 'visible') actual = String(visible);
  else if (visible) {
    if (test === 'value') actual = await el.inputValue();
    if (test === 'content') actual = text(await visibleText(el));
    if (test === 'checked') actual = String(await el.isChecked());
    if (test === 'selected') actual = text(await el.locator('option:checked').innerText());
    if (test === 'pressed') actual = await el.getAttribute('aria-pressed') ?? await el.getAttribute('aria-selected') ?? '未标注';
  }
  if (actual !== safe(actual)) throw Error('redacted');
  const label = { value: '输入值', pressed: '选中', checked: '勾选', selected: '选项', visible: '可见', content: '结果' }[test];
  return { check: (target.name.slice(0, 100) + ' · ' + label), expected, actual, ok: actual === expected };
}
async function walk(browser, path) {
  const { context, page, stats } = await openPreview(browser, plan.entry, plan.preview === 'dev');
  const frames = [await frame(page, '打开隔离预览')];
  let outcome = 'blocked', note = '';
  try {
    if (stats.unstable) { note = '页面或依赖服务未就绪'; throw Error('startup'); }
    const compare = path.expect.some(([, rule]) => rule === 'results');
    const restore = path.expect.some(([, rule, value]) => rule === 'results' && value === '恢复初始数量');
    let middle, before;
    if (path.expect.every(([, op]) => ['visible', 'text', 'absent', 'content', 'section'].includes(op)) &&
        (await Promise.all(path.expect.map(e => observe(page, e)))).every(o => o.ok)) {
      note = '执行前已满足全部页面预期，缺少有效变化'; throw Error('no_change');
    }
    for (const [key, op, value] of path.actions) {
      const target = op === 'click' ? await resolveToggle(page, control(key), plan.controls) : control(key);
      const el = find(page, target);
      if (target.blocked || target.readOnly || await el.count() !== 1 || !await el.isVisible() ||
          await deniedControl(el, target.name) || target.disclosure && await disclosureTitle(el) !== target.name) {
        note = '入口受限或已变化，需重新建图'; break;
      }
      // Navigate before taking the baseline and pin it just before the
      // first filter. A count on the landing page belongs to another view.
      if (compare && !before && (op === 'fill' || op === 'select' || ['checkbox', 'radio'].includes(target.role))) {
        before = await resultCounter(page, op === 'fill' && target.role === 'searchbox' ? el : undefined);
        if (!before?.shown) { note = '无法唯一核对筛选前的结果数量'; break; }
      }
      if (target.section) {
        if (op !== 'click' || !await activateSection(el, target)) { note = '定位链接已变化，请重新建图'; break; }
      } else if (op === 'click') await el.click();
      else if (op === 'fill') await el.fill(value);
      else if (op === 'select') await el.selectOption({ label: value });
      else if (op === 'enter' && target.role === 'searchbox' && !await el.evaluate(node => !!node.form)) await el.press('Enter');
      else { note = '禁止提交表单'; break; }
      await delay(launchToken ? 900 : target.section ? 650 : 360);
      if (stats.denied || stats.noAccess || stats.unstable || await page.locator('input[type=password]:visible').count() ||
          context.pages().length !== 1 || new URL(page.url()).origin !== origin) {
        note = stats.denied ? '写请求已拦截' : '页面受限或未就绪'; break;
      }
      if (restore && frames.length === path.actions.length - 1) {
        if (target.role !== 'checkbox' || !await el.isChecked()) {
          note = '无法核实勾选后的筛选状态'; break;
        }
        // Capture the reduced list before undoing this one selection.
        for (let n = 0; n < 5; n++) {
          middle = await currentTotal(page, before);
          if (middle !== undefined && middle !== before.shown) break;
          await delay(230);
        }
      }
      const verb = { click: '点击', fill: '输入', select: '选择', enter: '回车' }[op];
      const state = restore && frames.length === path.actions.length - 1 && middle !== undefined ?
        target.name + ' 已勾选 · 结果数 ' + middle + '/' + before.total : await describeState(page, target);
      frames.push(await frame(page, verb + ' · ' + target.name + (value ? ' → ' + value : ''), state));
      if (stats.denied || stats.noAccess) { note = stats.noAccess ? '缺少测试身份' : '写请求已拦截'; break; }
    }
    if (!note) {
      for (let n = 0; n < 5; n++) {
        const observations = await Promise.all(path.expect.map(e => observe(page, e, before, middle)));
        frames.at(-1).observations = observations;
        outcome = observations.every(o => o.ok) ? 'pass' : 'fail';
        if (outcome === 'pass') break;
        await delay(230);
      }
      const final = frames.at(-1);
      if (final.observations.some((o, i) =>
        (!o.ok && o.actual === '未找到' && (path.expect[i][0] !== 'page' || path.expect[i][1] === 'results')) || (path.expect[i][1] === 'content' && !o.actual))) {
        note = '当前没有可核对的结果区域，需重新建图';
        outcome = 'blocked';
      }
      frames[frames.length - 1] = { ...await frame(page, final.action, await describeState(page, control(path.actions.at(-1)[0]))), observations: final.observations };
    }
  } catch { note ||= '交互不可用或页面超时'; outcome = 'blocked'; }
  finally { await context.close(); }
  if (stats.unstable) { outcome = 'blocked'; note = '页面或依赖服务未就绪'; }
  if (stats.noAccess || stats.denied) { outcome = 'blocked'; note = stats.noAccess ? '缺少测试身份' : '写请求已拦截'; }
  return { id: randomUUID(), variant: path.variant, route: path.id, frames, outcome, note, denied: stats.denied };
}

async function main() {
  const { chromium } = createRequire('/app/apps/rd-server/package.json')('playwright-core');
  plan = JSON.parse(inflateRawSync(Buffer.from(process.argv[2], 'base64url'), { maxOutputLength: 65536 }));
  if (!/^\/(?:#\/[a-z0-9_/?=&.-]{0,96})?$/i.test(plan.entry)) throw Error('entry');
  let browser;
  try {
    if (plan.preview === 'dsh') launchToken = await bootHost();
    for (let n = 0; !launchToken && n < 88; n++) {
      const res = await fetch(origin, { redirect: 'manual', signal: AbortSignal.timeout(1000) }).catch(() => undefined);
      if (res) {
        await res.body?.cancel();
        if ([401, 403].includes(res.status)) throw Error('identity');
        if (res.ok) break;
      }
      if (n === 87) throw Error('preview');
      await delay(500);
    }
    if (plan.preview === 'dev') await delay(6500);
    browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--disable-background-networking'] });
    const { context, page, stats } = await openPreview(browser, plan.entry, plan.preview === 'dev');
    const controls = plan.paths.length || stats.unstable ? [] : await inventory(page);
    const entry = await frame(page, '打开隔离预览');
    const labels = (await contentLines(page)).join('\n').slice(0, 1200);
    const candidates = await navigation(page, controls);
    if (stats.noAccess) throw Error('identity');
    if (stats.denied) throw Error('write');
    await context.close();
    const startupRetries = stats.retries || undefined;
    if (stats.unstable) {
      process.stdout.write(JSON.stringify({ error: 'startup', browser: 'Chromium ' + browser.version(),
        controls: [], labels: '', entry, walks: [], startupRetries }));
      return;
    }
    const scenes = await explore(browser, plan.entry, plan.preview === 'dev', controls, candidates);
    const walks = [];
    for (const path of plan.paths) walks.push(await walk(browser, path));
    process.stdout.write(JSON.stringify({ browser: 'Chromium ' + browser.version(), controls, labels, scenes, entry, walks, startupRetries }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: ['identity', 'write', 'preview'].includes(error.message) ? error.message : 'browser' }));
  } finally { await browser?.close(); }
}

if (import.meta.main) await main();
