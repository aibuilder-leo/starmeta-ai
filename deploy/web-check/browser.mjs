// Trusted executable. The application and its dependencies run in another container.
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';

let plan;
const origin = 'http://127.0.0.1:5173';

const sensitive = /password|api.?key|secret|access.?token|authorization|bearer\s|private.?key|cookie|密码|令牌|密钥|验证码|凭证|手机号|邮箱|[\w.-]+@[\w.-]+\.\w+/i;
const risk = /删除|移除|发送|提交|购买|支付|充值|保存|部署|发布|合并|确认|执行|派发|授权|注册|登录|登出|退出|邀请|上传|下载|清[空除]|同步|绑定|重置|注销|启用|停用|审批|通过申请|归档|撤销|新建群组|接入项目|新建项目|创建项目|分享|反馈|保存|重试|重新运行|\b(delete|remove|destroy|clear|submit|send|publish|buy|pay|order|checkout|save|install|deploy|merge|upload|download|login|logout|register|invite|sync|confirm|sign in|sign out|share|archive|reset|approve|purchase)\b/i;
const text = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const safe = s => sensitive.test(s) ? '[隐藏]' : s.slice(0, 240);
const isUnsafe = el => el.evaluate(node => ({
  submit: !!node.form && (node.type === 'submit' || node.tagName === 'INPUT' && node.type === 'image'),
  private: node.tagName === 'INPUT' && /^(password|email|file|tel|hidden)$/i.test(node.type) ||
    !!node.closest('[autocomplete*="password"],[autocomplete="one-time-code"]'),
  other: node.tagName === 'A' && (node.origin !== node.ownerDocument.location.origin || node.hasAttribute('download') || node.target === '_blank'),
  id: [node.getAttribute('name'), node.getAttribute('data-action'), node.id, node.getAttribute('title'), node.getAttribute('aria-label'),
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
export async function inventory(page) {
  const items = await page.locator('button:visible, a[href]:visible, input:visible, textarea:visible, select:visible, output:visible, [role]:visible, [contenteditable="true"]:visible').all();
  const controls = [];
  for (const el of items.slice(0, 180)) {
    const row = (await el.ariaSnapshot({ timeout: 1200 })).split('\n')[0].replace(/^- /, '');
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
    const located = find(page, { role, name, unnamed, byValue });
    if (await located.count() !== 1 || await located.and(el).count() !== 1) continue;
    const control = { key: 'c' + (controls.length + 1), role, name, blocked: await deniedControl(el, name) };
    if (unnamed) control.unnamed = true;
    if (byValue) control.byValue = true;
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
  await addLiveResults(page, controls);
  return controls;
}
function find(page, control) {
  if (control.liveId) return page.locator(liveLeaves).and(page.locator('[id=' + JSON.stringify(control.liveId) + ']'));
  if (control.byValue) return page.getByRole('button').and(page.locator('button[type=button][value=' + JSON.stringify(control.name) + ']'));
  if (control.unnamed) return page.getByRole(control.role, { name: '', exact: true });
  const el = page.getByRole(control.role, { name: control.name, exact: true });
  if (!['textbox', 'searchbox', 'spinbutton'].includes(control.role)) return el;
  return el.or(page.getByPlaceholder(control.name, { exact: true }).and(page.getByRole(control.role)));
}
async function frame(page, action) {
  const image = await page.screenshot({ type: 'jpeg', quality: 76, animations: 'disabled', timeout: 6500,
    mask: [page.locator('input[type=password],input[type=email],input[type=tel],[autocomplete*=password],[autocomplete=one-time-code]'),
      page.getByText(sensitive), page.getByText(/\/Users\/|\/home\/|\/private\/var\/|\/workspace\/|[A-Za-z0-9_-]{45,}/)],
    maskColor: '#cbd5e1' });
  if (image.length > 460800) throw Error('frame_size');
  return { action, at: new Date().toISOString(), image: image.toString('base64'), observations: [] };
}

async function open(browser) {
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block',
    viewport: { width: 1440, height: 918 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' });
  const stats = { denied: 0, noAccess: false };
  await context.route('**/*', route => {
    const req = route.request();
    if (!['GET', 'HEAD'].includes(req.method())) { stats.denied++; return route.abort(); }
    if (new URL(req.url()).origin !== origin) return route.abort();
    return route.continue();
  });
  await context.routeWebSocket('**/*', () => {});
  context.on('response', response => { if ([401, 403].includes(response.status())) stats.noAccess = true; });
  const page = await context.newPage();
  page.on('dialog', d => d.dismiss());
  page.setDefaultTimeout(3000);
  await page.goto(origin + plan.entry, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.locator('button:visible, a[href]:visible, textarea:visible, input:visible, select:visible, [role=button]:visible').first().waitFor({ timeout: 9000 }).catch(() => {});
  await delay(650);
  if (stats.noAccess || await page.locator('input[type=password]:visible').count()) throw Error('identity');
  return { context, page, stats };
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
async function observe(page, [key, test, expected]) {
  const target = control(key);
  let actual = '未找到';
  if (key === 'page') {
    const exists = text(await page.locator('body').innerText()).includes(text(expected));
    actual = exists ? expected : '未出现';
    return { check: test === 'text' ? '页面包含' : '页面不含', expected, actual, ok: test === 'text' ? exists : !exists };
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
  const { context, page, stats } = await open(browser);
  const frames = [await frame(page, '打开隔离预览')];
  let outcome = 'blocked', note = '';
  try {
    if (path.expect.every(([, op]) => ['visible', 'text', 'absent', 'content'].includes(op)) &&
        (await Promise.all(path.expect.map(e => observe(page, e)))).every(o => o.ok)) {
      note = '执行前已满足全部页面预期，缺少有效变化'; throw Error('no_change');
    }
    for (const [key, op, value] of path.actions) {
      const target = op === 'click' ? await resolveToggle(page, control(key), plan.controls) : control(key);
      const el = find(page, target);
      if (target.blocked || target.readOnly || await el.count() !== 1 || !await el.isVisible() || await deniedControl(el, target.name)) {
        note = '入口受限或已变化，需重新建图'; break;
      }
      if (op === 'click') await el.click();
      else if (op === 'fill') await el.fill(value);
      else if (op === 'select') await el.selectOption({ label: value });
      else if (op === 'enter' && target.role === 'searchbox' && !await el.evaluate(node => !!node.form)) await el.press('Enter');
      else { note = '禁止提交表单'; break; }
      await delay(300);
      const verb = { click: '点击', fill: '输入', select: '选择', enter: '回车' }[op];
      frames.push(await frame(page, verb + ' · ' + target.name + (value ? ' → ' + value : '')));
      if (stats.denied || stats.noAccess) { note = stats.noAccess ? '缺少测试身份' : '写请求已拦截'; break; }
    }
    if (!note) {
      for (let n = 0; n < 5; n++) {
        const observations = await Promise.all(path.expect.map(e => observe(page, e)));
        frames.at(-1).observations = observations;
        outcome = observations.every(o => o.ok) ? 'pass' : 'fail';
        if (outcome === 'pass') break;
        await delay(230);
      }
      const final = frames.at(-1);
      if (final.observations.some((o, i) =>
        (!o.ok && o.actual === '未找到' && path.expect[i][0] !== 'page') || (path.expect[i][1] === 'content' && !o.actual))) {
        note = '当前没有可核对的结果区域，需重新建图';
        outcome = 'blocked';
      }
      frames[frames.length - 1] = { ...await frame(page, final.action), observations: final.observations };
    }
  } catch { note ||= '交互不可用或页面超时'; outcome = 'blocked'; }
  finally { await context.close(); }
  if (stats.noAccess || stats.denied) { outcome = 'blocked'; note = stats.noAccess ? '缺少测试身份' : '写请求已拦截'; }
  return { id: randomUUID(), variant: path.variant, route: path.id, frames, outcome, note, denied: stats.denied };
}

async function main() {
  const { chromium } = createRequire('/app/apps/rd-server/package.json')('playwright-core');
  plan = JSON.parse(inflateRawSync(Buffer.from(process.argv[2], 'base64url'), { maxOutputLength: 65536 }));
  if (!/^\/(?:#\/[a-z0-9_/?=&.-]{0,96})?$/i.test(plan.entry)) throw Error('entry');
  let browser;
  try {
    for (let n = 0; n < 88; n++) {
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
    const { context, page, stats } = await open(browser);
    const controls = plan.paths.length ? [] : await inventory(page);
    const entry = await frame(page, '打开隔离预览');
    const labels = (await page.locator('body').innerText()).split('\n').map(text)
      .filter(s => s && s.length <= 110 && !sensitive.test(s) && !/[a-z0-9_-]{32,}|(?:\/home|\/Users|\/workspace)\//i.test(s))
      .join('\n').slice(0, 1200);
    if (stats.noAccess) throw Error('identity');
    if (stats.denied) throw Error('write');
    await context.close();
    const walks = [];
    for (const path of plan.paths) walks.push(await walk(browser, path));
    process.stdout.write(JSON.stringify({ browser: 'Chromium ' + browser.version(), controls, labels, entry, walks }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: ['identity', 'write', 'preview'].includes(error.message) ? error.message : 'browser' }));
  } finally { await browser?.close(); }
}

if (import.meta.main) await main();
