import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { CreateTriggerBody } from '@starmeta-ai/contracts/rd';
import { build } from 'vite';
import { createAuthService } from '../../rd-server/src/auth';
import { openServer, type OpenedServer } from '../../rd-server/src/boot';
import { kstaffClient } from '../../rd-server/src/kstaff-client';
import { createWritableP1 } from '../../rd-server/src/p1/writable';
import { removeTestDir } from '../../rd-server/test/helpers';
import { adminLink, projectTabs, settingsTabs, shellLink } from '../src/v3/shell/route';

const hostname = 'rd.example.invalid';
const basePath = process.argv.includes('--shared') ? '/starmeta' : '';
const port = basePath ? 5298 : 5297;
const origin = `http://${hostname}:${port}`;
const issuer = 'https://identity.example.invalid';
const entry = origin + basePath;
const redirectUri = new URL(basePath + '/rd-api/api/auth/callback', origin);
const dir = mkdtempSync(join(tmpdir(), 'starmate-p1-browser-'));
const staticDir = join(dir, 'dist');
const webRoot = fileURLToPath(new URL('..', import.meta.url));
const project = 'prj_demo';
const originalBindings = process.env.STARMATE_KNOWLEDGE_BINDINGS;
const knowledgeBaseId = 'kb.integration';
const projectName = '合成体验项目';
const employee = 'emp_1';
const workGoal = '补充演示项目说明';
const dutyName = '合成项目值守草稿';
const failedRequests: string[] = [];
const pageErrors: string[] = [];
let browser: Browser | undefined;
let opened: OpenedServer | undefined;
let nextSubject = 'owner';
const pending = new Map<string, { state: string; nonce: string; codeChallenge: string; subject: string }>();

async function verifyLearning(server: OpenedServer, owner: Page, withMemory: boolean) {
  // Historical reviews in this disposable project exercise both the SQL aggregation and the authenticated HTTP routes.
  const db = server.cp.store.database;
  const subject = db.get<{ id: string }>('SELECT id FROM auth_users WHERE issuer=? AND sub=?', issuer, 'owner')!.id;
  const reason = withMemory ? '网络超时后重试导入会写入两笔订单' : '相同文件重复导入会写入两笔订单';
  const now = new Date().toISOString();
  db.tx(() => {
    if (withMemory) {
      db.run(`INSERT INTO memories(id,scope,scope_ref,text,state,revision,version,source_kind,origin_project_id,created_at,updated_at)
        VALUES ('mem_order','project',?,?,'active',1,1,'manual',?,?,?)`, project, reason, project, now, now);
      db.run(`INSERT INTO memory_revisions(memory_id,revision,text,scope,scope_ref,reason,actor,at)
        VALUES ('mem_order',1,?,'project',?,'test','owner',?)`, reason, project, now);
    }
    for (const number of [9101, 9102]) {
      const id = 'tsk_growth_' + number;
      db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
        created_at,updated_at,responsible_user_id,root_task_id,work_kind)
        VALUES (?,?,?,?,?,?,'done',?,?,'{}',?,?,?,NULL,'code')`,
      id, 'T-' + number, '检查订单导入', '检查重复导入', employee, project, 'review-' + number, id, now, now, subject);
      db.run(`INSERT INTO reviews(id,task_id,delivery_version,decision,comment,scope_change,decided_by,decided_at)
        VALUES (?,?,1,'reject',?,'none',?,?)`, 'review-' + number, id, reason, subject, now);
      db.run(`INSERT INTO p1_delivery_decision_requests(actor_kind,actor_issuer,actor_subject,project_id,task_id,
        delivery_version,idempotency_key,request_hash,decision_id,response_json,remediation_minutes)
        VALUES ('user',?,?,?,?,1,?,'historical',?,'{}',?)`, issuer, subject, project, id, 'decision-' + number, 'review-' + number,
      number === 9101 ? 18 : null);
      if (withMemory) {
        db.run("INSERT INTO memory_uses(memory_id,revision,session_id,at) VALUES ('mem_order',1,?,?)", id, now);
        db.run('INSERT INTO p1_growth_freezes(task_id,project_id,root_task_id) VALUES (?,?,?)', id, project, id);
        db.run(`INSERT INTO memory_recurrences(project_id,memory_id,memory_revision,root_task_id,review_id,actor_user_id,outcome)
          VALUES (?,'mem_order',1,?,?,?,'same_cause')`, project, id, 'review-' + number, subject);
      }
    }
  });
  await owner.goto(entry + '/#/v3/dm/' + employee + '?shell=3');
  const profile = owner.getByRole('region', { name: '员工档案' });
  const tab = profile.getByRole('button', { name: '成长', exact: true });
  await tab.click();
  await expect(profile.getByRole('region', { name: '成长证据' })).toContainText(withMemory ? '同一原因 2' : '未关联经验 2');
  const proposal = profile.getByRole('article').filter({ hasText: reason });
  const inspect = proposal.getByRole('button', { name: new RegExp(reason) });
  await inspect.click();
  await expect(proposal).toContainText('2 项主任务');
  await expect(proposal).toContainText('2 项任务中，有 1 项记录了人工补救用时，共 18 分钟。');
  await proposal.getByRole('button', { name: '标为待练习' }).click();
  await expect(proposal.getByText('待练习', { exact: true })).toBeVisible();
  const preparation = proposal.getByText(withMemory ? '检查经验选得对不对，准备独立考题' : '对照修复前后的结果，准备独立考题');
  await preparation.click();
  if (withMemory) {
    const recall = proposal.getByRole('region', { name: '公开练习的本地检索' });
    await expect(recall).toContainText('经验 v1');
    await expect(recall).toContainText('第 2 题 · 排除题');
    await expect(recall).toContainText('不适用，却选中了');
  } else {
    await expect(proposal).toContainText('还缺少能对照的独立验证记录');
  }
  const form = proposal.getByRole('form', { name: '封存独立检查' });
  const hidden = '同一租户弱网下重试整批上传';
  await form.getByLabel('独立任务').fill(hidden);
  await form.getByLabel('验收依据').fill('不重复创建已有记录，正常新记录可写入');
  await form.getByRole('button', { name: '封存检查题' }).click();
  await expect(proposal.getByText('已封存，仅供独立检查。')).toBeVisible();
  await expect(form.getByLabel('独立任务')).toHaveValue('');
  await owner.reload();
  await tab.click();
  await expect(inspect).toContainText('待练习');
  await inspect.click();
  await expect(proposal).not.toContainText(hidden);
  await preparation.click();
  await expect(form.getByRole('button', { name: '撤下本题' })).toBeVisible();
  const hiddenExtra = '审核员仅查询最新发货单的汇总数量';
  const trials = proposal.getByText('影子试验 · 比较方法选入');
  await trials.click();
  const panel = proposal.getByRole('region', { name: '影子试验详情' });
  await expect(panel).toContainText(withMemory ? '原版 · 本地经验检索' : '原版 · 草稿触发条件');
  await expect(panel).toContainText('请先在上方分别封存');
  await panel.getByText('补充封存题（已封存 0 题）').click();
  const extra = panel.getByRole('textbox');
  await extra.fill('反例 | S01 | ' + hiddenExtra);
  await panel.getByRole('button', { name: '封存补充题' }).click();
  await expect(panel).toContainText('已封存 1 题');
  await expect(extra).toHaveValue('');
  await trials.click();
  for (const [kind, task, expected] of [
    ['negative', '汇总导出历史批次的每日笔数', '不触发批量写入检查'],
    ['regression', '旧版上传入口继续保持单号格式兼容', '维持原版选择'],
  ] as const) {
    await form.getByLabel('封存题类型').selectOption(kind);
    await form.getByLabel('独立任务').fill(task);
    await form.getByLabel('验收依据').fill(expected);
    await form.getByRole('button', { name: '封存检查题' }).click();
    await expect(form.getByRole('button', { name: '撤下本题' })).toBeVisible();
  }
  await trials.click();
  await expect(panel).toContainText('已封存 1 题');
  await expect(panel).toContainText('独立验证沙箱不可用');
  await expect(panel.getByRole('button', { name: '启动三组对照' })).toHaveCount(0);
  await expect(proposal).not.toContainText(hiddenExtra);
  expect(db.all('SELECT id FROM p1_trial_runs')).toHaveLength(0);
  if (withMemory) {
    expect(db.all("SELECT session_id FROM memory_uses WHERE memory_id='mem_order'")).toHaveLength(2);
    await expect(proposal).not.toContainText(hidden);
  }
  expect(db.all('SELECT state,version FROM p1_learning_reviews WHERE employee_id=? AND project_id=?', employee, project))
    .toEqual([{ state: 'ready', version: 2 }]);
}

async function verifyPersonalBudget(page: Page) {
  await page.goto(entry + '/#/v3/admin/settings/budget?shell=3');
  const weekly = page.getByLabel('每名员工每周工时', { exact: true });
  const concurrent = page.getByLabel('每名员工并发工作项', { exact: true });
  const single = page.getByLabel('单个工作项总时长', { exact: true });
  const timeout = page.getByLabel('单次执行超时', { exact: true });
  const save = page.getByRole('button', { name: '保存预算' });
  const confirm = page.getByRole('button', { name: '确认保存', exact: true });
  await expect(weekly).toHaveValue('60');
  await concurrent.fill('21');
  await expect(save).toBeDisabled();
  await weekly.fill('42');
  await concurrent.fill('3');
  await single.fill('150');
  await page.getByRole('checkbox', { name: /平台默认/ }).uncheck();
  await timeout.fill('30');
  await save.click();
  await expect(page.getByText('确认调整以下预算')).toBeVisible();
  await page.getByRole('button', { name: '返回修改' }).click();
  await expect(timeout).toHaveValue('30');
  await save.click();
  await confirm.click();
  await expect(page.getByText('已保存。新工作项将使用这份预算。')).toBeVisible();
  await page.reload();
  await expect(weekly).toHaveValue('42');
  await expect(concurrent).toHaveValue('3');
  await expect(single).toHaveValue('150');
  await expect(timeout).toHaveValue('30');
  await page.getByRole('button', { name: '恢复默认值' }).click();
  await save.click();
  await confirm.click();
  await expect(page.getByText('已保存。新工作项将使用这份预算。')).toBeVisible();
  await expect(weekly).toHaveValue('60');
  await expect(page.getByRole('checkbox', { name: /平台默认/ })).toBeChecked();
}

async function verifyTaskBudget(page: Page) {
  const start = await page.evaluate(async body => {
    const { csrfToken } = await (await fetch('./rd-api/api/auth/me')).json();
    const response = await fetch('./rd-api/api/sessions', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, 'idempotency-key': body.requestId },
      body: JSON.stringify(body) });
    if (!response.ok) throw Error('Budget fixture failed ' + response.status);
    return (await response.json() as { task: { id: string } }).task.id;
  }, { requestId: 'budget-task', projectId: project, employeeId: employee, workKind: 'code',
    runnerPref: 'auto', goal: '【需要澄清】补充演示项目的测试' });
  await expect.poll(() => opened?.cp.store.mustTask(start).state, { timeout: 35_000 }).toBe('waiting');
  await page.goto(entry + '/#/v3/g/' + start + '?shell=3');
  const open = page.getByRole('button', { name: '调整预算', exact: true });
  await open.click();
  const dialog = page.getByRole('dialog', { name: /调整预算/ });
  await expect(dialog.getByLabel('每名员工每周工时')).toHaveCount(0);
  await dialog.getByLabel('单个工作项总时长').fill('160');
  await dialog.getByRole('checkbox', { name: /平台默认/ }).uncheck();
  await dialog.getByLabel('单次执行超时').fill('35');
  await dialog.getByRole('button', { name: '保存预算' }).click();
  await dialog.getByRole('button', { name: '确认保存' }).click();
  await expect(dialog.getByText(/已保存。下次执行/)).toBeVisible();
  await page.reload();
  await open.click();
  await expect(dialog.getByLabel('单次执行超时')).toHaveValue('35');
  await expect(dialog.getByLabel('单个工作项总时长')).toHaveValue('160');
  expect(opened?.cp.store.mustTask(start).state).toBe('waiting');
  expect(opened?.cp.store.listRuns(start)).toHaveLength(1);
}

async function login(page: Page) {
  await page.goto(entry);
  await expect(page.getByRole('heading', { name: '登录 SkyCoder', exact: true })).toBeVisible();
  await page.getByRole('link', { name: '使用公司账号登录' }).click();
  await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
  await expect(page.getByTestId('simulated-badge')).toHaveText('模拟运行');
  await expect(page.getByTestId('desk-metrics')).toBeVisible();
}

try {
  await build({
    root: webRoot, configFile: join(webRoot, 'vite.config.ts'), envDir: false, logLevel: 'error',
    define: { 'import.meta.env.VITE_RD_AUTH_MODE': JSON.stringify('oidc') },
    build: { outDir: staticDir },
  });
  const writable = createWritableP1(dir, {
    redirectUri,
    existingProjectOwners: [{ projectId: project, issuer, sub: 'owner' }],
    platformAdmins: [{ issuer, sub: 'admin' }],
    auth: (repository) => createAuthService({
      repository, publicOrigin: origin, basePath, allowHttpStaging: true,
      challengeKeys: { activeId: 'challenge', keys: { challenge: randomBytes(32) } },
      csrfKeys: { activeId: 'csrf', keys: { csrf: randomBytes(32) } },
      oidc: {
        // Only the identity provider is synthetic. The callback, session, CSRF and application routes are real.
        async authorize(request) {
          const code = randomBytes(16).toString('hex');
          pending.set(code, { ...request, subject: nextSubject });
          return `${redirectUri.href}?${new URLSearchParams({ code, state: request.state })}`;
        },
        async exchange({ url, state, nonce, codeVerifier }) {
          const code = url.searchParams.get('code') ?? '';
          const login = pending.get(code);
          pending.delete(code);
          expect(login).toMatchObject({ state, nonce, codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url') });
          if (!login) throw new Error('Missing OIDC test challenge');
          return { issuer, sub: login.subject, displayName: login.subject, expiresAt: Date.now() + 10 * 60_000 };
        },
      },
    }),
  });
  process.env.STARMATE_KNOWLEDGE_BINDINGS = JSON.stringify({ [project]: knowledgeBaseId });
  const reportRequests: string[] = [];
  const client = kstaffClient({ KSTAFF_BASE_URL: 'https://reports.example.test', KSTAFF_REPORT_TOKEN: 'test-only' }, async url => {
    const path = new URL(String(url)).pathname;
    reportRequests.push(path);
    const pending = path.endsWith('/work-report') || (basePath && reportRequests.length <= 5);
    return Response.json({ code: 200, data: { status: pending ? 'pending' : 'success', record_id: 42 } });
  });
  let polls = 0;
  opened = openServer(dir, {
    kstaff: { client, wait: async () => {}, product: { employeeCode: 'demo', metricIds: { reviewed: 4, accepted: 5, firstPassRate: 6 } } },
    knowledgeClient: { id: 'agentkit-http', configured: true, async search() { return { ok: true, hits: [] }; } },
    staticDir, p1: writable, projectName, presetEmployee: true, backgroundTasks: true,
    repositories: { origin, basePath, local: false, key: randomBytes(32), personalEnrollment: true,
      sealedBinding: true, ezoneOrigin: 'https://code.example.test', galaxyOrigin: 'https://issues.example.test',
      githubUser: { clientId: 'example-client', device: true },
      fetchImpl: async input => {
        switch (new URL(String(input)).pathname) {
          case '/login/device/code': return Response.json({ device_code: 'server-only-code', user_code: 'TEST-1234',
            expires_in: 90, interval: 1, verification_uri: 'https://github.com/login/device' });
          case '/login/oauth/access_token':
            if (++polls === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
            return Response.json({ access_token: randomBytes(24).toString('hex') });
          case '/user': return Response.json({ login: 'fixture-owner' });
          case '/v1/base/bpm/user': return Response.json({ code: 0, data: { username: 'fixture-git', companyName: 'team' } });
          case '/v1/code/v2/repos': return Response.json({ code: 0, data: [] });
          case '/galaxy-api/project/getProjectList': return Response.json({ code: 200, data: { list: [] } });
          default: return new Response(null, {status: 404});
        }
      } },
  });
  await opened.ready;
  await opened.cp.createTrigger(CreateTriggerBody.parse({ requestId: 'project-duty', name: dutyName,
    spec: { kind: 'schedule', cron: '0 9 * * 1-5', timeZone: 'Asia/Shanghai' },
    goalTemplate: '检查合成项目状态', employeeId: employee, projectId: project, taskKind: 'review', mode: 'propose', duty: true,
    budget: { maxWallMs: 60_000, maxModelCostMilli: 0, maxRetries: 1 },
  }), 'project-duty');
  await opened.app.listen({ host: '127.0.0.1', port });

  browser = await chromium.launch({ args: [`--host-resolver-rules=MAP ${hostname} 127.0.0.1`, '--no-proxy-server'] });
  const owner = await browser.newPage();
  owner.on('pageerror', (error) => pageErrors.push(error.message));
  if (basePath) {
    const { app } = opened;
    const canonical = await app.inject(basePath + '?shell=3');
    expect(canonical.statusCode).toBe(308);
    expect(canonical.headers.location).toBe(basePath + '/?shell=3');
    expect((await app.inject('/healthz')).statusCode).toBe(200);
    for (const outside of ['/', '/rd-api/api/auth/me', basePath + '-other/', '/other/']) {
      expect((await app.inject(outside)).statusCode).toBe(404);
    }
    const me = await app.inject({ url: basePath + '/rd-api/api/auth/me', headers: { 'x-forwarded-prefix': '/other' } });
    expect(me.statusCode).toBe(401);
    expect(me.headers.link).toBe('<' + basePath + '/rd-api/api/auth/login>; rel="login"');
    owner.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === origin && url.pathname !== basePath && !url.pathname.startsWith(basePath + '/')) {
        failedRequests.push('Unexpected root request ' + url.pathname);
      }
    });
  }
  await login(owner);
  expect(await owner.evaluate(() => ({ secure: isSecureContext, uuid: typeof crypto.randomUUID }))).toEqual({ secure: false, uuid: 'undefined' });
  // No WebCrypto subtle API on this HTTP origin. Inspect the requests, not just the confirmation message.
  const payloads: string[] = [];
  const connectors = await browser.newPage({ storageState: await owner.context().storageState() });
  connectors.on('request',req => {
    if (req.method()==='POST' && new URL(req.url()).pathname===basePath+'/rd-api/api/me/connectors')
      payloads.push(req.postData() || '');
  });
  await connectors.goto(entry + '/#/v3/admin/settings/connectors?shell=3');
  const github = connectors.getByRole('region', {name:'GitHub',exact:true});
  await connectors.context().route('https://github.com/login/device',route=>route.fulfill({contentType:'text/html',body:'GitHub device sign in'}));
  const popup = connectors.waitForEvent('popup');
  await github.getByRole('button',{name:'连接 GitHub'}).click();
  const auth = await popup;
  await expect(auth).toHaveURL('https://github.com/login/device');
  await expect(github.getByText('TEST-1234')).toBeVisible();
  await expect(github.getByText(/GitHub 连接暂时中断/)).toBeVisible();
  await expect(github.getByText('TEST-1234')).toBeVisible();
  await expect(github.getByText('fixture-owner')).toBeVisible();
  await expect(github.getByText(/GitHub 连接暂时中断/)).toHaveCount(0);
  await auth.close();
  const fixture = randomBytes(24).toString('hex');
  await connectors.getByRole('button',{name:'连接 Galaxy'}).click();
  for (const name of ['EzOne','Galaxy']) {
    const card = connectors.getByRole('region',{name,exact:true});
    await card.getByRole('button',{name:'连接 '+name}).click();
    await expect(connectors.locator('input[type=password]')).toHaveCount(1);
    await expect(card.locator('input')).toHaveCount(1);
    const key = card.getByLabel(name+' 个人 Key');
    await expect(key).toHaveValue('');
    await key.fill((name==='Galaxy'?'glx_':'') + fixture);
    await card.getByRole('button',{name:'验证并保存'}).click();
    await expect(card.getByRole('button',{name:'更换凭据'})).toBeEnabled();
  }
  await connectors.reload();
  await expect(connectors.getByText('fixture-git')).toBeVisible();
  await expect(github.getByText('fixture-owner')).toBeVisible();
  await expect(connectors.getByText('Galaxy 个人 Key',{exact:true})).toBeVisible();
  const ezone = connectors.getByRole('region',{name:'EzOne',exact:true});
  await ezone.getByRole('button',{name:'更换凭据'}).click();
  await expect(ezone.getByLabel('EzOne 个人 Key')).toHaveValue('');
  await ezone.getByRole('button',{name:'取消'}).click();
  await github.getByRole('button',{name:'改用个人 Token'}).click();
  await github.getByLabel('GitHub 个人 Token').fill(fixture);
  await github.getByRole('button',{name:'验证并保存'}).click();
  await expect(github.getByRole('button',{name:'改用个人 Token'})).toBeEnabled();
  expect(payloads.join('')).not.toContain(fixture);
  expect(payloads.map(body=>JSON.parse(body).action)).toEqual(['github-login','github-poll','github-poll','prepare','sealed','prepare','sealed','prepare','sealed']);
  await connectors.close();
  const session = async () => (await owner.context().cookies(entry + '/rd-api/api/auth/me')).find(c => c.name.endsWith('-session'));
  expect(await session()).toMatchObject({ httpOnly: true, secure: false, path: basePath || '/' });
  if (basePath) {
    await expect(owner.locator('link[rel="icon"]')).toHaveAttribute('href', /^(data:image\/|\.\/assets\/|\/starmeta\/)/);
    expect(await owner.context().cookies(origin + '/other/')).toEqual([]);
    await owner.getByTestId('nav-work').click();
    await expect(owner.getByTestId('work-list-empty')).toBeVisible();
    const deepLink = owner.url();
    await owner.getByTestId('account-logout').click();
    const loginLink = owner.getByRole('link', { name: '使用公司账号登录' });
    await expect(loginLink).toBeVisible();
    expect(await session()).toBeUndefined();
    await loginLink.click();
    await expect(owner).toHaveURL(deepLink);
    await expect(owner.getByTestId('work-list-empty')).toBeVisible();
    expect(await session()).toMatchObject({ path: basePath });
  }
  owner.on('response', (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith(basePath + '/rd-api/api/') && response.status() >= 400) {
      failedRequests.push(`${response.request().method()} ${pathname} ${response.status()}`);
    }
  });

  const nav = owner.getByRole('navigation', { name: '研发工作台' });
  await owner.getByTestId('nav-work').click();
  await expect(owner.getByRole('heading', { name: '工作项', exact: true })).toBeVisible();
  await expect(owner.getByTestId('work-list-empty')).toBeVisible();
  await owner.getByTestId('nav-duties').click();
  await expect(owner.getByText(dutyName, { exact: true })).toBeVisible();
  await nav.getByRole('link', { name: projectName }).click();
  await owner.getByRole('tab', { name: '成员', exact: true }).click();
  await expect(owner.getByRole('list', { name: '项目成员列表' })).toContainText('负责人');
  await owner.getByRole('tab', { name: '运行', exact: true }).click();
  await expect(owner.getByTestId('project-systems-empty')).toBeVisible();
  await expect(owner.getByTestId('project-deploy-targets-empty')).toBeVisible();
  await owner.getByRole('button', { name: '编辑验证配置' }).click();
  const commands = owner.getByRole('dialog', { name: '编辑验证配置' });
  await commands.getByRole('button', { name: '添加验证命令' }).click();
  await commands.getByRole('textbox', { name: '命令', exact: true }).last().fill('node --version');
  await commands.getByRole('button', { name: '保存验证配置' }).click();
  await expect(commands).toBeHidden();
  await owner.reload();
  await expect(owner.getByText(/node --version/)).toBeVisible();

  // Only the disposable built-in repository is authorized in this fixture.
  await owner.getByTestId('cloud-confirm-open').click();
  await owner.getByTestId('cloud-confirm-submit').click();
  await expect(owner.getByRole('button', { name: '撤销确认' })).toBeVisible();
  await owner.getByRole('tab', { name: '约定与知识' }).click();
  await expect(owner.getByRole('heading', { name: '项目约定' })).toBeVisible();
  await owner.getByRole('button', { name: '＋ 接入', exact: true }).click();
  const knowledge = owner.getByRole('dialog', { name: '项目知识库' });
  await expect(knowledge.getByLabel('知识库 ID')).toHaveValue(knowledgeBaseId);
  await expect(knowledge.getByLabel('知识库 ID')).not.toBeEditable();
  await expect(knowledge.getByRole('button', { name: '启用接入' })).toBeDisabled();
  await knowledge.getByRole('checkbox').check();
  await knowledge.getByRole('button', { name: '启用接入' }).click();
  await expect(owner.getByText('kb.integration · 已启用')).toBeVisible();
  await owner.reload();
  await owner.getByRole('button', { name: '管理接入' }).click();
  await knowledge.getByRole('button', { name: '停用接入' }).click();
  await expect(owner.getByText('kb.integration · 已停用')).toBeVisible();
  await owner.getByRole('button', { name: '管理接入' }).click();
  await knowledge.getByRole('button', { name: '解除绑定' }).click();
  await expect(owner.getByRole('button', { name: '＋ 接入', exact: true })).toBeVisible();

  await nav.getByRole('link', { name: /全栈研发/ }).click();
  await expect(owner.getByTestId('employee-metrics')).toBeVisible();
  await owner.getByRole('tab', { name: '工作', exact: true }).click();
  await expect(owner.getByText('还没有履历记录', { exact: true })).toBeVisible();
  await owner.getByRole('tab', { name: '成长', exact: true }).click();
  await expect(owner.getByText('这个项目还没有成长记录。')).toBeVisible();
  await owner.getByRole('tab', { name: '值守', exact: true }).click();
  await expect(owner.getByText(dutyName, { exact: true })).toBeVisible();
  await owner.getByRole('tab', { name: '连接与权限', exact: true }).click();
  await expect(owner.getByText('还没有登记任何系统。')).toBeVisible();
  await expect(owner.getByText('当前环境未连接真实模型。')).toBeVisible();
  await expect(owner.getByRole('region', { name: 'SkyCoder 工作报告' })).toHaveCount(0);
  await expect(owner.getByText('KStaff 周期报告')).toHaveCount(0);

  // Reporting belongs to the platform, even when the administrator owns no projects or employees.
  nextSubject = 'admin';
  const admin = await browser.newPage();
  await login(admin);
  await admin.getByTestId('nav-settings').click();
  await admin.getByRole('tab', { name: 'SkyCoder 报告' }).click();
  const reports = admin.getByRole('region', { name: 'SkyCoder 工作报告' });
  await expect(reports.getByRole('combobox')).toHaveCount(1);
  await expect(reports.getByText('报送项目')).toHaveCount(0);
  await expect(reports).toContainText('SkyCoder 工号 demo');
  await expect(reports.getByRole('group', { name: '每日接单和验收' })).toContainText('暂无接单');
  await reports.getByRole('button', { name: '自动上报 · 关闭' }).click();
  const weekly = reports.getByRole('switch', { name: '自动上报周报' });
  await expect(weekly).not.toBeChecked();
  await weekly.click();
  await reports.getByLabel('周报时间').fill('09:15');
  await reports.getByRole('button', { name: '保存排期' }).click();
  await expect(reports).toContainText('无需逐项确认');
  await reports.getByRole('button', { name: '确认开启' }).click();
  await expect(reports).toContainText('已保存排期');
  await reports.getByRole('button', { name: '返回报告' }).click();
  await expect(reports.getByRole('button', { name: '自动上报 · 已开启' })).toBeEnabled();
  await expect(reports).toContainText('只报两项计数');
  await expect(reports).toContainText('本期没有新确认且仍有效的经验');
  await expect(reports.getByRole('button', { name: '上报成长记录' })).toHaveCount(0);
  await reports.getByRole('button', { name: '上报核心指标' }).click();
  await reports.getByRole('button', { name: '取消' }).click();
  await reports.getByRole('button', { name: '上报工作记录' }).click();
  await expect(reports).toContainText('覆盖同周期已有记录');
  expect(reportRequests).toEqual([]);
  await reports.getByRole('button', { name: '确认上报' }).click();
  if (basePath) {
    await expect(reports).toContainText('等待回执');
    await expect(reports.getByRole('button', { name: '上报工作记录' })).toHaveCount(0);
    await reports.getByRole('button', { name: '核验回执' }).click();
  }
  await expect(reports).toContainText('已入库');
  expect(reportRequests).toEqual(['/api/open/v1/upload/work-report', ...Array(basePath ? 5 : 1).fill('/api/open/v1/data/receipt/42')]);
  await owner.getByTestId('nav-new-employee').click();
  await expect(owner.getByLabel('岗位').locator('option:checked')).toContainText('全栈');
  await owner.getByTestId('new-employee-dialog').getByRole('button', { name: '取消' }).click();

  await owner.getByTestId('nav-settings').click();
  await expect(owner.getByRole('tab', { name: 'SkyCoder 报告' })).toHaveCount(0);
  await owner.getByRole('tab', { name: '运行', exact: true }).click();
  await expect(owner.getByText('模拟发布器', { exact: true })).toBeVisible();
  await owner.getByRole('tab', { name: '审计', exact: true }).click();
  await expect(owner.getByText('更新项目配置', { exact: true })).toBeVisible();
  await owner.getByRole('tab', { name: '紧急停用', exact: true }).click();
  await expect(owner.getByRole('switch', { name: '紧急停用' })).toHaveCount(0);
  await owner.getByTestId('nav-desk').click();
  const ask = owner.getByTestId('ask-box');
  const readOnlyGoal = '帮我分析这个项目的登录逻辑，只给修复建议，不要修改代码';
  const beforeDraft = opened.cp.store.database.all('SELECT id FROM tasks');
  await ask.getByRole('textbox').fill(readOnlyGoal);
  await ask.getByRole('button',{name:'起草只读分析'}).click();
  const analysis = owner.getByRole('dialog',{name:'确认任务范围'});
  await expect(analysis.getByRole('button',{name:'开始只读分析'})).toBeEnabled();
  expect(opened.cp.store.database.all('SELECT id FROM tasks')).toEqual(beforeDraft);
  await analysis.getByRole('button',{name:'返回修改'}).click();
  await expect(ask.getByRole('textbox')).toHaveValue(readOnlyGoal);
  await ask.getByRole('textbox').fill(workGoal);
  await ask.getByRole('button', { name: '发送' }).click();
  await expect(owner.getByRole('heading', { name: workGoal })).toBeVisible({ timeout: 35_000 });
  await expect(owner.getByText('成果 v1 待审')).toBeVisible({ timeout: 35_000 });
  await expect(owner.getByRole('tab', { name: '成果', exact: true })).toBeVisible();
  expect(failedRequests).toEqual([]);
  expect(pageErrors).toEqual([]);

  nextSubject = 'colleague';
  const colleague = await browser.newPage();
  colleague.on('pageerror', error => pageErrors.push(error.message));
  await login(colleague);
  const colleagueId = await colleague.evaluate(async () => {
    const me = await fetch('./rd-api/api/auth/me');
    return (await me.json() as { userId: string }).userId;
  });
  const memberStatus = await owner.evaluate(async ({ project, colleagueId }) => {
    const members = './rd-api/api/projects/' + encodeURIComponent(project) + '/members';
    const [me, roster] = await Promise.all([fetch('./rd-api/api/auth/me'), fetch(members)]);
    if (!me.ok || !roster.ok) throw new Error('Fixture request failed');
    const { csrfToken } = await me.json() as { csrfToken: string };
    const { version } = await roster.json() as { version: number };
    return (await fetch(members + '/' + encodeURIComponent(colleagueId), {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken, 'idempotency-key': 'handoff-fixture-member' },
      body: JSON.stringify({ role: 'member', expectedVersion: version }),
    })).status;
  }, { project, colleagueId });
  expect(memberStatus).toBe(200);

  const workHash = new URL(owner.url()).hash;
  await owner.getByRole('link', { name: '交接给同事', exact: true }).click();
  const handoff = owner.getByRole('textbox', { name: '告诉 SkyCoder 要交接的内容…' });
  await expect(owner.getByLabel('接手人').getByRole('option', { name: 'colleague', exact: true })).toBeAttached();
  await handoff.fill('把这个任务交给 colleague');
  await handoff.press('Enter');
  const senderPreview = owner.locator('[data-sidebar-right-panel][data-sidebar-right-open]');
  await expect(senderPreview.getByRole('tab', { name: /交接草稿\.md/ })).toBeVisible({ timeout: 15_000 });
  await expect(senderPreview.getByText('把这个任务交给 colleague', { exact: true })).toBeVisible();
  await expect(owner.getByLabel('接手人')).toHaveValue(colleagueId);
  await owner.getByRole('button', { name: '确认发起交接', exact: true }).click();
  await expect(owner.getByText('待接手', { exact: true })).toBeVisible();
  await expect(owner.locator('.v3-handoff-owner')).toHaveText('负责人 owner');

  // The shell preference lives in localStorage. Keep it independent of the legacy work page.
  const shell = await browser.newPage({ storageState: await colleague.context().storageState() });
  await verifyPersonalBudget(shell);
  await shell.goto(entry + '/#/v3?shell=3');
  const inbox = shell.getByRole('region', { name: '项目交接' });
  await inbox.getByRole('button', { name: '查看交接并接手' }).click();
  await expect(inbox.getByText('把这个任务交给 colleague', { exact: true })).toBeVisible();
  await expect(inbox.getByRole('button', { name: '确认接手' })).toBeVisible();
  await shell.close();

  await colleague.reload();
  await colleague.getByTestId('desk-inbox-mine').getByRole('link', { name: /待接手/ }).click();
  expect(new URL(colleague.url()).hash.split('?')[0]).toBe(workHash);
  const recipientPreview = colleague.locator('[data-sidebar-right-panel][data-sidebar-right-open]');
  await expect(recipientPreview.getByRole('tab', { name: /交接说明\.md/ })).toBeVisible();
  await expect(recipientPreview.getByText('把这个任务交给 colleague', { exact: true })).toBeVisible();
  await colleague.getByRole('button', { name: '确认接手', exact: true }).click();
  await expect(colleague.locator('.v3-handoff-owner')).toHaveText('负责人 colleague');
  await expect(owner.locator('.v3-handoff-owner')).toHaveText('负责人 colleague');
  expect(failedRequests).toEqual([]);
  expect(pageErrors).toEqual([]);

  nextSubject = 'unassigned';
  const visitor = await browser.newPage();
  await login(visitor);
  await expect(visitor.getByRole('link', { name: projectName })).toHaveCount(0);
  await expect(visitor.getByTestId('ask-box').getByRole('textbox')).toBeDisabled();
  const foreign = await visitor.evaluate(async ({ project, employee }) => {
    const paths = [`/projects/${project}/systems`, `/projects/${project}/deploy-targets`, `/employees/${employee}/connections`,
      `/employees/${employee}/kstaff?projectId=${project}&periodType=weekly&period=2026-01-01`,
      `/employees/${employee}/growth/learning?projectId=${project}`,
      '/settings/kstaff?periodType=weekly&period=2026-01-01'];
    return Promise.all(paths.map(async (path) => (await fetch('./rd-api/api' + path)).status));
  }, { project, employee });
  expect(foreign).toEqual([404, 404, 404, 404, 404, 403]);
  await visitor.getByTestId('nav-duties').click();
  await expect(visitor.getByTestId('duties-empty')).toBeVisible();
  await expect(visitor.getByText(dutyName, { exact: true })).toHaveCount(0);

  // Use the real writable routes and the already authorized, disposable project. No chat history is shared.
  await verifyLearning(opened, owner, Boolean(basePath));
  const privateInput = owner.getByRole('textbox', { name: '私聊输入' });
  await expect(owner.getByRole('button', { name: '自动组队' })).toBeVisible();
  await owner.getByRole('region', { name: '员工档案' }).getByRole('button', { name: '设置', exact: true }).click();
  await expect(owner.getByRole('region', { name: 'SkyCoder 工作报告' })).toHaveCount(0);
  await expect(owner.getByText('KStaff 周期报告')).toHaveCount(0);
  await admin.goto(entry + '/#/v3/admin/settings/kstaff?shell=3');
  await expect(admin.getByRole('tab', { name: 'SkyCoder 报告' })).toHaveAttribute('aria-selected', 'true');
  await expect(reports).toContainText('回执 42');
  opened.cp.store.setSetting('kill_switch', true);
  await admin.reload();
  await reports.getByRole('button', { name: '自动上报 · 已暂停' }).click();
  await expect(reports).toContainText('平台已紧急停用');
  await expect(weekly).toBeChecked();
  await expect(reports.getByLabel('周报时间')).toHaveValue('09:15');
  await weekly.click();
  await reports.getByRole('button', { name: '关闭自动上报' }).click();
  await expect(reports).toContainText('已关闭自动上报');
  opened.cp.store.setSetting('kill_switch', false);
  await reports.getByRole('button', { name: '返回报告' }).click();
  await expect(reports).toContainText('回执 42');
  await expect(reports.getByRole('button', { name: '上报工作记录' })).toHaveCount(0);
  await reports.getByRole('combobox', { name: '周期', exact: true }).selectOption('daily');
  await expect(reports).not.toContainText('回执 42');
  await expect(reports.locator('.kr-story').getByRole('heading').first()).toBeVisible();
  await expect(reports.locator('.kr-story p').first()).not.toBeEmpty();
  await expect(reports).not.toContainText('核心指标');
  expect(await reports.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(reportRequests).toHaveLength(basePath ? 6 : 2);
  await privateInput.fill('请自动组队：补充演示项目的空输入测试');
  await owner.getByRole('checkbox', { name: '仅交付代码差异' }).check();
  const [auto] = await Promise.all([
    owner.waitForResponse(r => r.url() === entry + '/rd-api/api/groups/auto'),
    privateInput.press('Enter'),
  ]);
  expect(auto.status(), await auto.text()).toBe(201);
  const started = await auto.json();
  expect(started).toMatchObject({ leadEmployeeId: employee, diffOnly: true, canStart: false, taskId: expect.any(String) });
  const team = owner.getByRole('article', { name: '群内分工' });
  await expect(team.getByRole('link')).toHaveAttribute('href', '#/v3/g/' + started.taskId);
  await expect(team.getByRole('button', { name: '确认分工并开始' })).toHaveCount(0);
  await expect(team.getByRole('link', { name: '查看交付' })).toBeVisible({ timeout: 35_000 });

  await team.getByRole('link', { name: '查看交付' }).click();
  const [workFeed] = await Promise.all([
    owner.waitForResponse(r => r.url().includes('/sessions/' + started.taskId + '/team-timeline?view=work')),
    owner.getByRole('button', { name: '协作现场' }).click(),
  ]);
  expect(workFeed.status()).toBe(200);
  const room = owner.getByRole('dialog', { name: '协作现场' });
  await expect(room.getByRole('button', { name: /牵头/ }).first()).toBeVisible();
  await expect(room.getByRole('button', { name: '播放事件' })).toBeEnabled();
  await room.getByRole('button', { name: '上一条事件' }).click();
  await expect(room.getByText('事件回放', { exact: true })).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(room).toHaveCount(0);

  await owner.getByRole('button', { name: '新建群组' }).click();
  const dialog = owner.getByRole('dialog', { name: '新建群组' });
  await dialog.getByRole('button', { name: '手动组队' }).click();
  await dialog.getByRole('textbox', { name: '群名称' }).fill('手动演示组');
  await dialog.getByRole('combobox', { name: '主 Agent' }).selectOption(employee);
  await dialog.getByRole('button', { name: '创建群组' }).click();
  await owner.getByRole('button', { name: '提需求' }).click();
  const request = owner.getByRole('textbox', { name: '群消息' });
  await request.pressSequentially('补充演示项目的输入长度测试');
  const [manual] = await Promise.all([
    owner.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/works')),
    request.press('Enter'),
  ]);
  expect(manual.status(), await manual.text()).toBe(201);
  const followup = await manual.json();
  expect(followup).toMatchObject({ leadEmployeeId: employee, diffOnly: false, canStart: false, taskId: expect.any(String) });
  expect(followup.groupId).not.toBe(started.groupId);
  await expect(team.getByRole('link')).toHaveAttribute('href', '#/v3/g/' + followup.taskId);
  await expect(team.getByRole('link', { name: '查看交付' })).toBeVisible({ timeout: 35_000 });
  expect(failedRequests).toEqual([]);
  expect(pageErrors).toEqual([]);

  await verifyTaskBudget(owner);
  expect(failedRequests).toEqual([]);
  expect(pageErrors).toEqual([]);

  // A fresh browser must return to this project after the company login callback.
  nextSubject = 'owner';
  const check = await browser.newPage();
  const checkLink = entry + '/' + shellLink('/check/' + project);
  await check.goto(checkLink + '?shell=3');
  const signIn = check.getByRole('link', { name: '使用公司账号登录' });
  await expect(signIn).toBeVisible();
  expect(new URL(await signIn.getAttribute('href') ?? '', entry).searchParams.get('returnTo')).toBe(checkLink.slice(origin.length));
  await signIn.click();
  await expect(check.getByRole('main', { name: 'SkyCoder 自我走查' })).toBeVisible();
  await expect(check).toHaveURL(checkLink);
  await check.close();

  // Exercise every link produced by the two menus, including tabs hidden from this test user.
  for (const link of [
    shellLink('/explore'), shellLink('/check'), shellLink('/check/' + project),
    ...Object.keys(projectTabs).map(tab => adminLink('project', tab, project)),
    ...Object.keys(settingsTabs).map(tab => adminLink('settings', tab)),
  ]) {
    const returnTo = basePath + '/' + link + '?shell=3';
    const login = await opened.app.inject(basePath + '/rd-api/api/auth/login?' + new URLSearchParams({ returnTo }));
    expect(login.statusCode, link).toBe(303);
    const callback = new URL(login.headers.location!);
    const result = await opened.app.inject({
      url: callback.pathname + callback.search,
      cookies: Object.fromEntries(login.cookies.map(({ name, value }) => [name, value])),
    });
    expect(result.statusCode, link).toBe(303);
    expect(result.headers.location, link).toBe(returnTo);
  }
  process.stdout.write('Writable HTTP OIDC: six navigation sections, verification settings, fake dispatch, native DSH handoff, StarMate-wide reporting, foreign project access, automatic and manual team delivery, growth evidence and reviewed practice drafts passed.\n');
} finally {
  if (originalBindings === undefined) delete process.env.STARMATE_KNOWLEDGE_BINDINGS;
  else process.env.STARMATE_KNOWLEDGE_BINDINGS = originalBindings;
  await browser?.close();
  await opened?.release();
  removeTestDir(dir);
}
