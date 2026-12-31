import { expect, test } from '@playwright/test';
import { baseSha, commitSha, dutyView, installRoutes, proposalView, releaseView, sessionView, teamView } from './fixtures/v3';

test('本地模拟工作台忽略企业 WPS 登录入口参数', async ({ page }) => {
  await installRoutes(page);
  const signIns: string[] = [];
  await page.route('**/rd-api/api/auth/**', route => {
    signIns.push(route.request().url());
    return route.abort();
  });
  await page.goto('/?wps=1#/v3');
  await expect(page.getByTestId('simulated-badge')).toHaveText('模拟运行');
  expect(signIns).toEqual([]);
});

test('opens managed repository authorization and drafts work from GitHub intake', async ({ page }) => {
  await installRoutes(page);
  await page.route('**/rd-api/api/repository-connections/options', route => route.fulfill({ json: {
    secureOrigin: true, githubToken: true, githubApp: { repository: 'acme/widget' }, ezoneOrigin: 'https://ezone.example.test',
  } }));
  await page.route('**/rd-api/api/repository-connections', async route => {
    expect(route.request().postDataJSON()).toEqual({ source: 'github-token', repository: 'acme/widget', token: 'fixture-token' });
    await route.fulfill({ status: 201, json: { project: { id: 'prj_demo', name: 'widget' } } });
  });
  await page.route('**/rd-api/api/projects/prj_demo/repository-connection', route => route.fulfill({ json: { connection: {
    source: 'github-token', repository: 'acme/widget', url: 'https://github.com/acme/widget',
    github: { enabled: true, webhookConfigured: false, checkedAt: '2026-12-08T08:00:00Z', pollFailed: false,
      events: [
        { kind: 'issue', number: 7, title: '新问题', actor: 'fixture', receivedAt: '2026-12-08T08:00:00Z', url: 'https://github.com/acme/widget/issues/7' },
        { kind: 'pull_request', number: 8, title: '新评审', actor: 'fixture', receivedAt: '2026-12-08T08:00:00Z', url: 'https://github.com/acme/widget/pull/8' },
      ] },
  } } }));
  await page.goto('/#/v3/desk');
  await page.getByTestId('nav-new-project').click();
  const dialog = page.getByRole('dialog', { name: '接入项目仓库' });
  await expect(dialog.getByRole('button', { name: '前往 GitHub 授权' })).toBeEnabled();
  await dialog.getByRole('button', { name: 'Ezone', exact: true }).click();
  await expect(dialog.getByLabel('Ezone 用户名')).toBeVisible();
  await expect(dialog.getByLabel('Ezone Token')).toHaveAttribute('type', 'password');
  await dialog.getByRole('button', { name: 'GitHub', exact: true }).click();
  await dialog.getByLabel('授权方式', { exact: true }).selectOption('token');
  await dialog.getByLabel('仓库地址').fill('acme/widget');
  await dialog.getByLabel('GitHub Token', { exact: true }).fill('fixture-token');
  await dialog.getByRole('button', { name: '验证并接入' }).click();
  await expect(page).toHaveURL(/\/p\/prj_demo\/run$/);
  const events = page.getByRole('list', { name: 'GitHub 事件' });
  await expect(events.getByRole('link', { name: /Issue #7/ })).toBeVisible();
  await expect(events.getByRole('link', { name: /PR #8/ })).toBeVisible();
  await events.getByRole('listitem').filter({ hasText: '新问题' }).getByRole('button', { name: '起草工作项' }).click();
  await expect(page.getByTestId('ask-box').getByRole('textbox')).toHaveValue('处理 GitHub Issue https://github.com/acme/widget/issues/7');
});

test.describe('P0-B v3 界面修复', () => {
  test('2.1 闸门写明命中的规则、不重复说明；审计显示中文动作与状态；值守空态写明用途', async ({ page }) => {
    await installRoutes(page);
    await page.route('**/rd-api/api/audit*', (route) => route.fulfill({ json: { items: [
      { id: 2, at: '2026-12-01T08:00:00.000Z', action: 'employee.create', summary: '创建员工 阿程 → ready' },
      { id: 1, at: '2026-12-01T07:00:00.000Z', action: 'knowledge.retrieved', summary: '冻结本次会话知识快照（not_configured，0 段）' },
    ], nextBefore: null } }));
    await page.route('**/rd-api/api/triggers', (route) => route.fulfill({ json: { triggers: [] } }));
    await page.goto('/#/v3/w/tsk_1');
    const dock = page.getByTestId('dock');
    await expect(dock).toContainText('命中闸门规则「变更依赖」');
    await expect(dock).not.toContainText('matched rule');
    await expect(dock.getByText(/未批准前不会执行/)).toHaveCount(1);
    await page.goto('/#/v3/settings');
    await page.getByRole('tab', { name: '审计' }).click();
    const rows = page.getByRole('list', { name: '审计记录' });
    await expect(rows).toContainText('创建员工 阿程（在线）');
    await expect(rows).toContainText('冻结本次会话知识快照（未配置知识库，0 段）');
    await expect(rows).toContainText('创建员工');
    await expect(rows).not.toContainText('not_configured');
    await expect(page.getByRole('combobox', { name: '动作' })).toHaveValue('');
  });

  test('T15 工作台在项目未就绪时显示就绪清单，就绪后恢复派活框，指标只占底部一行', async ({ page }) => {
    await installRoutes(page, { projectOverrides: { cloudAllowed: false, commands: [] } });
    await page.goto('/#/v3/desk');
    const checklist = page.getByTestId('readiness-checklist');
    await expect(checklist).toBeVisible();
    await expect(page.getByTestId('ask-box')).toHaveCount(0);
    await expect(checklist.getByTestId('readiness-project')).toContainText('已完成');
    await expect(checklist.getByTestId('readiness-checkout').getByRole('link', { name: '去确认' })).toHaveAttribute('href', '#/v3/p/prj_demo/run');
    await expect(checklist.getByTestId('readiness-tests').getByRole('link', { name: '去配置' })).toHaveAttribute('href', '#/v3/p/prj_demo/run');
    await expect(checklist.getByTestId('readiness-employee')).toContainText('已完成');
    await expect(checklist.getByTestId('readiness-approver')).toHaveCount(0);
    await page.goto('/#/v3/p/prj_demo');
    await expect(page.getByTestId('project-readiness').getByTestId('readiness-checkout')).toContainText('去确认');
  });

  test('T15 没有项目时清单直接打开接入项目；全部就绪时不出现清单', async ({ page }) => {
    await installRoutes(page, { projects: false });
    await page.goto('/#/v3/desk');
    await page.getByTestId('readiness-project').getByRole('button', { name: '接入项目' }).click();
    await expect(page.getByTestId('new-project-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await installRoutes(page);
    await page.reload();
    await expect(page.getByTestId('ask-box')).toBeVisible();
    await expect(page.getByTestId('readiness-checklist')).toHaveCount(0);
    const metrics = page.getByTestId('desk-metrics');
    await expect(metrics).toHaveText(/近 7 天被采纳的成果 3 件.*首次通过率 60%（5 件已评审）/);
    await expect(metrics).not.toContainText('样本不足');
  });

  test('U2 员工履历使用独立 API 并续页', async ({ page }) => {
    await installRoutes(page);
    const cursor = JSON.stringify({ updatedAt: '2026-12-01T00:00:00.000Z', id: 'old' });
    await page.route(/\/rd-api\/api\/sessions\?view=all/, (route) => {
      const params = new URL(route.request().url()).searchParams;
      expect(params.get('employeeId')).toBe('emp_1');
      const before = params.get('before');
      expect([null, cursor]).toContain(before);
      return route.fulfill({ json: { view: 'all', nextBefore: before ? null : cursor, tasks: [
        before ? { id: 'older', title: '第二页工作项', publicNumber: 'W-102' } : { id: 'old', title: '第一页工作项', publicNumber: 'W-101' },
      ] } });
    });
    await page.goto('/#/v3/e/emp_1');
    await page.getByTestId('employee-tab-work').click();
    const history = page.getByTestId('employee-history');
    await expect(history).toContainText('第一页工作项');
    await page.getByRole('button', { name: '加载更多' }).click();
    await expect(history.getByRole('listitem')).toHaveCount(2);
    await expect(history.getByText('第二页工作项')).toHaveAttribute('href', '#/v3/w/W-102');
    await expect(page.getByRole('button', { name: '加载更多' })).toHaveCount(0);
  });

  test('U3 员工记忆用最近的 CAS 版本确认、不采用及遗忘', async ({ page }) => {
    await installRoutes(page);
    type Memory = { id: string; scope: string; text: string; state: string; version: number; revision: number };
    const items: Memory[] = [
      { id: 'confirm', scope: 'employee', text: '确认后生效', state: 'proposed', version: 4, revision: 1 },
      { id: 'reject', scope: 'employee', text: '不采纳建议', state: 'proposed', version: 5, revision: 1 },
      { id: 'forget', scope: 'employee', text: '遗忘旧约定', state: 'active', version: 6, revision: 1 },
    ];
    await page.route(/\/rd-api\/api\/memories\?scope=employee&scopeRef=emp_1$/, (route) => route.fulfill({ json: { memories: items } }));
    const bodyVersions: number[] = [];
    await page.route(/\/rd-api\/api\/memories\/(confirm|reject|forget)\/(confirm|forget)$/, (route) => {
      const [, id, action] = /\/memories\/([^/]+)\/([^/]+)$/.exec(route.request().url())!;
      const item = items.find((item) => item.id === id)!;
      bodyVersions.push(route.request().postDataJSON().expectedVersion as number);
      item.state = action === 'confirm' ? 'active' : 'forgotten';
      item.version += 1;
      return route.fulfill({ json: { memory: item } });
    });
    await page.goto('/#/v3/e/emp_1');
    await page.getByTestId('employee-tab-growth').click();
    await page.getByTestId('employee-memory-confirm').getByRole('button', { name: '确认生效' }).click();
    await expect(page.getByTestId('employee-memory-confirm')).toContainText('已生效');
    await page.getByTestId('employee-memory-reject').getByRole('button', { name: '不采用' }).click();
    await expect(page.getByTestId('employee-memory-reject')).toHaveCount(0);
    await page.getByTestId('employee-memory-forget').getByRole('button', { name: '遗忘' }).click();
    await expect(page.getByTestId('employee-memory-forget')).toHaveCount(0);
    expect(bodyVersions).toEqual([4, 5, 6]);
  });

  test('U4 计划内的记忆显示中文范围', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/w/tsk_1');
    await page.getByTestId('work-tab-plan').click();
    const entry = page.getByRole('listitem').filter({ hasText: '错误码使用下划线' });
    await expect(entry).toContainText('项目');
    await expect(entry).not.toContainText('project');
  });

  test('U5 键盘拒绝闸门支持取消、恢复焦点及提交理由', async ({ page }) => {
    await installRoutes(page);
    let received: { decision: string; note: string } | undefined;
    await page.route('**/rd-api/api/sessions/*/gates/*/decision', (route) => {
      received = route.request().postDataJSON() as { decision: string; note: string };
      return route.fulfill({ json: {} });
    });
    await page.goto('/#/v3/w/tsk_1');
    const dock = page.getByTestId('dock');
    const reject = dock.getByRole('button', { name: '拒绝', exact: true });
    await reject.focus();
    await page.keyboard.press('Enter');
    const reason = dock.getByRole('textbox', { name: '拒绝理由' });
    await expect(reason).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(reason).toHaveCount(0);
    await expect(reject).toBeFocused();
    expect(received).toBeUndefined();
    await page.keyboard.press('Enter');
    await reason.fill(' 先核对依赖来源 ');
    await dock.getByRole('button', { name: '确认拒绝' }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => received).toMatchObject({ decision: 'reject', note: '先核对依赖来源' });
  });

  test('U6 一次性地址弹窗支持键盘复制与 Esc 清除', async ({ page }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await installRoutes(page);
    const url = 'https://login.example.invalid/synthetic';
    await page.route('**/rd-api/api/projects/*/systems/*/login', (route) => route.fulfill({
      json: { url, expiresAt: new Date(Date.now() + 180_000).toISOString() },
    }));
    await page.goto('/#/v3/p/prj_demo/run');
    const trigger = page.getByRole('button', { name: '重新登录' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: '一次性登录地址' });
    await expect(dialog.getByRole('textbox', { name: '登录地址' })).toHaveValue(url);
    await expect(dialog.getByText('有效期至', { exact: false })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: url })).toHaveCount(0);
    await dialog.getByRole('button', { name: '复制地址' }).focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('status')).toHaveText('已复制地址');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(page.locator(`input[value="${url}"]`)).toHaveCount(0);
  });

  test('U7、U10 设置展示实际运行参数，新项目默认使用当前发布器', async ({ page }) => {
    await installRoutes(page);
    let publisher = 'gitlab';
    await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: {
      runtime: { id: 'dsh', simulated: false }, sandbox: { id: 'agentkit-e2b', version: 'pod-v1', isolation: 'container-shared-kernel', network: 'allowlist' },
      model: { name: '已配置的模型', baseConfigured: true },
      publisher, projects: [], employees: [],
    } }));
    await page.goto('/#/v3/settings');
    await page.getByRole('tab', { name: '运行', exact: true }).click();
    await expect(page.locator('.v3-dl-row').filter({ has: page.getByText('运行时', { exact: true }) })).toContainText('DSH 运行时');
    await expect(page.getByText('已配置的模型', { exact: true })).toBeVisible();
    for (const value of ['Kubernetes Pod', '共享内核容器', '白名单']) {
      await expect(page.getByText(value, { exact: true })).toBeVisible();
    }
    await expect(page.getByText('GitLab（真实）')).toBeVisible();
    await page.getByRole('tab', { name: '预算' }).click();
    await expect(page.getByLabel('单个工作项总时长')).toHaveValue('120');
    await expect(page.getByLabel('单次执行超时')).toHaveValue('15');
    await expect(page.getByLabel('单次执行超时')).toBeDisabled();

    await page.getByTestId('nav-new-project').click();
    const platform = page.getByRole('combobox', { name: '代码托管平台' });
    await expect(platform).toHaveValue('gitlab');
    await page.keyboard.press('Escape');
    publisher = 'fake';
    await page.reload();
    await page.getByRole('tab', { name: '运行', exact: true }).click();
    await expect(page.getByText('模拟发布器')).toBeVisible();
    await page.getByTestId('nav-new-project').click();
    await expect(platform).toHaveValue('fake');
  });

  test('U8 员工连接状态映射并兼容未知状态', async ({ page }) => {
    await installRoutes(page);
    await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: { runtime: { id: 'dsh', simulated: false } } }));
    await page.route('**/rd-api/api/employees/emp_1/connections', (route) => route.fulfill({ json: { systems: [
      { name: '监控', state: 'expired' }, { name: '日志', state: 'not_connected' }, { name: '流水线', state: 'unknown' },
    ] } }));
    await page.goto('/#/v3/e/emp_1');
    const workstation = page.locator('section').filter({ has: page.getByRole('heading', { name: '工位', exact: true }) });
    await expect(workstation).toContainText('DSH 运行时');
    await page.getByTestId('employee-tab-connections').click();
    await expect(page.getByRole('cell', { name: '登录已过期' })).toBeVisible();
    await expect(page.getByRole('cell', { name: '未登录' })).toBeVisible();
    await expect(page.getByRole('cell', { name: '状态未知' })).toBeVisible();
  });

  test('U9 移动端主题与菜单都有可访问名称和 SVG', async ({ page }) => {
    await installRoutes(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#/v3');
    const menu = page.getByRole('button', { name: '打开导航' });
    await expect(menu.locator('svg')).toHaveCount(1);
    await menu.click();
    await expect(page.getByRole('dialog', { name: '导航' })).toBeVisible();
    const theme = page.getByRole('button', { name: '切换主题' });
    await expect(theme.locator('svg')).toHaveCount(1);
    await theme.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });
});

test('工作台、工作项和员工页的文字在明暗主题均清晰可读', async ({ page }) => {
  await installRoutes(page);
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const path of ['/v3', '/v3/w/tsk_1', '/v3/e/emp_1']) {
      await page.goto('/#' + path);
      const app = page.locator('.v3-app');
      await expect(app).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const ratios = await app.evaluate((element) => {
        const css = getComputedStyle(element);
        const canvas = document.createElement('canvas');
        const brush = canvas.getContext('2d')!;
        function luminance(...tokens: string[]) {
          brush.clearRect(0, 0, 1, 1);
          for (const token of tokens) {
            brush.fillStyle = css.getPropertyValue(token).trim();
            brush.fillRect(0, 0, 1, 1);
          }
          const rgb = Array.from(brush.getImageData(0, 0, 1, 1).data).slice(0, 3).map((channel) => {
            const value = channel / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
        }
        const pairs = [['--fg-3', '--bg-2'], ['--warn', '--warn-bg'], ['--ok', '--ok-bg'], ['--err', '--err-bg']] as const;
        return pairs.map(([fg, bg]) => {
          const a = luminance(fg);
          const b = luminance('--bg', bg);
          return { fg, bg, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
        });
      });
      for (const { fg, bg, ratio } of ratios) expect(ratio, [path, theme, fg, bg].join(' ')).toBeGreaterThanOrEqual(4.5);
      if (path.includes('/w/')) {
        await expect(page.locator('.v3-sandbox-note')).toHaveCSS('font-size', '12.5px');
        await expect(page.getByTestId('stop-work')).toBeVisible();
        await expect(page.getByTestId('timeline').locator('.v3-tiny').first()).toHaveCSS('font-size', '12px');
      }
    }
  }
});

test.describe('v3 常驻研发员工界面', () => {
  test('外壳与工作台：模拟标识、派活框、等你处理与员工卡片', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3');
    await expect(page.getByTestId('simulated-badge')).toHaveText('模拟运行');
    await expect(page.getByTestId('nav-desk')).toHaveClass(/v3-nav-active/);
    await expect(page.getByTestId('ask-box')).toBeVisible();
    await expect(page.getByTestId('ask-box').getByRole('textbox')).toBeVisible();
    await expect(page.getByTestId('inbox-W-214')).toContainText('实现健康检查接口');
    await expect(page.getByTestId('inbox-W-214')).toContainText('需要你确认');
    await expect(page.getByTestId('employee-card-emp_1')).toContainText('阿程');
    await expect(page.getByLabel('阿程 的终端').locator('.v3-term-line')).toHaveText(['$ npm test', 'STARMATE_RESULT passed=1 failed=0']);
    await expect(page.getByRole('link', { name: '阿程 的终端' })).toHaveAttribute('href', '#/v3/w/tsk_1');
    await expect(page.getByTestId('employee-card-emp_1')).toContainText('开发·评审');
    // 工作台数量来自“等你处理 + 失败”。
    await expect(page.getByTestId('nav-desk')).toContainText('1');
    // 标题旁是概况一行；侧栏有“项目”“员工”分组小标题。
    await expect(page.getByTestId('desk-summary')).toHaveText('1 名在线 · 1 件进行中 · 1 件等你');
    await expect(page.getByTestId('desk-metrics')).toContainText('近 7 天被采纳的成果');
    await expect(page.getByTestId('nav-group-projects')).toHaveText('项目');
    await expect(page.getByTestId('nav-group-employees')).toHaveText('员工');
    // “自动指派”与员工按钮同组，且默认选中。
    await expect(page.getByTestId('assignee-auto')).toHaveAttribute('aria-pressed', 'true');
    // “+ 新建员工”不再带浏览器默认粗边框。
    const newEmployeeBorder = await page.getByTestId('nav-new-employee').evaluate((element) => getComputedStyle(element).borderTopWidth);
    expect(newEmployeeBorder).toBe('0px');
  });

  test('读取失败不显示旧数据：员工读取失败显示读取失败与重试', async ({ page }) => {
    await installRoutes(page, { employeesFailed: true });
    await page.goto('/#/v3');
    const section = page.getByTestId('desk-employees-failed');
    await expect(section).toContainText('读取失败');
    await expect(section).not.toContainText('空闲 · 值守中');
    await expect(section.getByRole('button', { name: '重试' })).toBeVisible();
  });

  test('派活框按共享推断发送工作项类型；评审目标从 !编号 解析', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3');
    let body: Record<string, unknown> | undefined;
    await page.route('**/rd-api/api/sessions', (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ task: { id: 'tsk_9', publicNumber: 'W-299' } }) });
    });
    await page.getByTestId('ask-box').getByRole('textbox').fill('评审这个 MR !231');
    await page.getByTestId('ask-box').getByRole('button', { name: '发送' }).click();
    await expect.poll(() => body?.workKind).toBe('review');
    expect(body?.mergeRequestIid).toBe(231);
    expect(body).not.toHaveProperty('reviewTarget');
    expect(body?.memberEmployeeIds).toBeUndefined();
  });

  test('成果待审：停靠区通过/退回返工调用接口；默认打开成果', async ({ page }) => {
    await installRoutes(page);
    let decision: { decision?: string } | undefined;
    const base = sessionView();
    await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sessionView({
      // 有待审交付时服务端的工作项状态是 review（不是等待闸门）。
      task: { ...base.task, state: 'review', waitReason: 'review', deliveryVersion: 1 },
      evidence: { ...base.evidence, id: 'ev_1', deliveryVersion: 1, baseSha, commitSha },
      deliveries: [{ version: 1, kind: 'coding', status: 'submitted', baseSha, commitSha, submittedAt: null, reworkComment: null }],
      session: { gates: [], memories: [], sandboxes: [] },
    })) }));
    await page.route('**/rd-api/api/sessions/tsk_1/deliveries/*/decision', (route) => {
      decision = JSON.parse(route.request().postData() ?? '{}') as { decision?: string };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task: {} }) });
    });
    await page.goto('/#/v3/w/tsk_1');
    // FR-9.1：有待审成果时默认打开“成果”。
    await expect(page.getByTestId('result')).toBeVisible();
    const dock = page.getByTestId('dock');
    await expect(dock).toContainText('成果 v1 待审');
    // 停止只在进行中显示；已到待审不再显示。
    await expect(page.getByTestId('stop-work')).toHaveCount(0);
    await dock.getByRole('button', { name: '通过' }).click();
    await expect.poll(() => decision?.decision).toBe('accept');
  });

  test('返工时按 PR 的提交显示已有验证，缺少匹配证据时不误报失败', async ({ page }) => {
    await installRoutes(page);
    const base = sessionView();
    const evidence = { id:'ev_1', deliveryVersion:1, baseSha, commitSha, passed:true,
      checks:[{text:'核对空字符串',result:'unverified'}] };
    let sha=commitSha;
    await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({json:sessionView({
      task: { ...base.task, state:'running', waitReason:null, deliveryVersion:2 },
      mr:{iid:10,sha,simulated:true,url:null}, evidence:null,
      deliveries:[{version:1,kind:'coding',status:'rejected',baseSha,commitSha,evidence,submittedAt:null,reworkComment:'请补测'}],
      session:{gates:[],memories:[],sandboxes:[]},
    })}));
    await page.goto('/#/v3/w/tsk_1');
    await page.getByTestId('work-tab-result').click();
    const result=page.getByTestId('result');
    await expect(result).toContainText('需人工核对 · 核对空字符串');
    await expect(result).not.toContainText('未通过');
    sha='f'.repeat(40);
    await page.reload();
    await page.getByTestId('work-tab-result').click();
    await expect(result).toContainText('暂无验证记录');
    await expect(result).not.toContainText('需人工核对');
    await expect(result).not.toContainText('未通过');
  });

  test('工作项列表：筛选与列，点击进入详情', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/w');
    await expect(page.getByTestId('work-list-table')).toContainText('W-214');
    await expect(page.getByTestId('work-row-W-215').getByRole('cell', { name: '评审', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '等你处理' }).click();
    await expect(page.getByTestId('work-row-W-214')).toBeVisible();
    await page.getByTestId('work-row-W-214').click();
    await expect(page).toHaveURL(/#\/v3\/w\/W-214/);
  });

  test('手机工作项可用键盘导航，抽屉与弹窗各自归还焦点', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installRoutes(page);
    await page.goto('/#/v3/w');
    const title = page.getByRole('link', { name: '实现健康检查接口', exact: true });
    await expect(title).toBeVisible();
    const menu = page.getByRole('button', { name: '打开导航' });
    await menu.press('Enter');
    const drawer = page.getByRole('dialog', { name: '导航' });
    await expect(drawer.getByRole('button', { name: '关闭导航' })).toBeFocused();
    await expect(drawer.getByTestId('nav-work')).toHaveAttribute('aria-current', 'page');
    const newProject = drawer.getByTestId('nav-new-project');
    await newProject.press('Enter');
    const form = page.getByRole('dialog', { name: '接入项目仓库' });
    await expect(form.getByLabel('项目名称')).toBeFocused();
    await expect(form.getByLabel('代码托管平台')).toHaveValue('fake');
    await page.keyboard.press('Escape');
    await expect(newProject).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await title.press('Enter');
    await expect(page).toHaveURL(/#\/v3\/w\/W-214$/);
  });

  test('详情面板页签支持方向键及首尾跳转', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/w/tsk_1');
    const sandbox = page.getByTestId('work-tab-sandbox');
    await sandbox.press('ArrowRight');
    await expect(page.getByTestId('work-tab-plan')).toBeFocused();
    await page.keyboard.press('End');
    await expect(page.getByTestId('work-tab-result')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Home');
    await expect(sandbox).toBeFocused();
    await expect(page.getByTestId('terminal')).toBeVisible();
  });

  test('工作项详情：过程记录、停靠区（批准/拒绝）、终端输出、计划与成果', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/w/tsk_1');
    await expect(page.getByTestId('timeline')).toContainText('开始分析需求');
    // 阶段进度条：系统阶段收成顶部一条，当前阶段“执行”。
    const phase = page.getByTestId('phase-progress');
    await expect(phase).toContainText('理解');
    await expect(phase).toContainText('执行');
    await expect(phase).toContainText('验证');
    await expect(phase).toContainText('发布');
    await expect(phase.locator('[aria-current="step"]')).toHaveText('执行');
    // 进行中显示停止按钮，且两栏各自滚动（终端随窗口伸缩）。
    await expect(page.getByTestId('stop-work')).toBeVisible();
    expect(await page.getByTestId('timeline').evaluate((element) => getComputedStyle(element).overflowY)).toBe('auto');
    expect(await page.getByTestId('work-grid').evaluate((element) => getComputedStyle(element).display)).toBe('grid');
    expect(await page.getByTestId('terminal').evaluate((element) => getComputedStyle(element).flexGrow)).toBe('1');
    // 工作项页占满主区：页面自身不出现整页纵向滚动（两栏各自滚动）。
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThanOrEqual(0);
    const dock = page.getByTestId('dock');
    await expect(dock).toContainText('需要你确认：变更依赖');
    await expect(dock.getByRole('button', { name: '批准' })).toBeVisible();
    await expect(dock.getByRole('button', { name: '拒绝' })).toBeVisible();
    // 终端：命令回显与结果都在；内容作为文本渲染。
    const terminal = page.getByTestId('terminal');
    await expect(terminal).toContainText('$');
    await expect(terminal).toContainText('STARMATE_RESULT passed=1 failed=0');
    // 计划页签：步骤与授权范围。
    await page.getByTestId('work-tab-plan').click();
    await expect(page.getByRole('region', { name: '工作项面板' })).toContainText('编码');
    await expect(page.getByRole('region', { name: '工作项面板' })).toContainText('可直接做');
    // 文件改动页签。
    await page.getByTestId('work-tab-sandbox').click();
    await page.getByTestId('sandbox-view-files').click();
    await expect(page.getByTestId('diff')).toContainText('src/health.ts');
    // 成果页签：还没有成果。
    await page.getByTestId('work-tab-result').click();
    await expect(page.getByTestId('result')).toContainText('还没有成果');
  });

  test('员工页：能力范围开关、连接与权限只读、记忆与履历三态', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/e/emp_1');
    await expect(page.getByRole('heading', { name: '阿程' })).toBeVisible();
    const metrics = page.getByTestId('employee-metrics');
    await expect(metrics).toContainText('样本不足');
    await expect(metrics).toContainText('60%');
    await expect(metrics).toContainText('费用未知');
    // 能力范围的名称与说明分开、可分别定位。
    await expect(page.locator('.v3-capability-name').first()).toHaveText('写代码并提交合并请求');
    await expect(page.getByText('职责只说明分工，不授予权限', { exact: false })).toBeVisible();
    await expect(page.getByRole('switch', { name: '写代码并提交合并请求' })).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('employee-tab-connections').click();
    await expect(page.getByRole('region', { name: '工作项' })).toHaveCount(0);
    await expect(page.getByText('不能做的事')).toBeVisible();
    await expect(page.getByText('读取或输出凭证')).toBeVisible();
    await page.getByTestId('employee-tab-growth').click();
    await expect(page.getByText('还没有生效的记忆')).toBeVisible();
  });

  test('员工页五个页签可用键盘依次切换，页头保留当前工作和近七天指标', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/e/emp_1');
    const tabs = page.getByRole('tablist');
    const labels = ['概览', '工作', '成长', '值守', '连接与权限'];
    await expect(tabs.getByRole('tab')).toHaveText(labels);
    await tabs.getByRole('tab', { name: '概览' }).focus();
    for (const label of labels.slice(1)) {
      await page.keyboard.press('ArrowRight');
      const tab = tabs.getByRole('tab', { name: label, exact: true });
      await expect(tab).toBeFocused();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
    }
    await expect(page.getByText('不能做的事')).toBeVisible();
    const header = page.getByRole('heading', { name: '阿程' }).locator('xpath=ancestor::header');
    await expect(header.getByRole('link', { name: /W-214.*实现健康检查接口.*等你确认/ })).toHaveAttribute('href', '#/v3/w/W-214');
    const summary = header.getByTestId('employee-metrics-summary');
    await expect(summary.locator('span')).toHaveText(['近 7 天', '采纳 3', '首次通过率 60%', '周用量 2 小时 / 60 小时']);
    await expect(page.getByTestId('employee-metrics')).toHaveCount(0);
    await page.keyboard.press('Home');
    await expect(tabs.getByRole('tab', { name: '概览' })).toBeFocused();
    await expect(page.getByTestId('employee-metrics')).toContainText('无人干预完成率');
  });

  test('员工值守按员工 ID 显示职责，无匹配时显示空态', async ({ page }) => {
    await installRoutes(page);
    const colleagueDuty = dutyView({ id: 'trg_other', name: '同名员工的职责', employeeId: 'emp_2' });
    let duties = [dutyView(), colleagueDuty];
    await page.route('**/rd-api/api/duties', (route) => route.fulfill({ json: { duties } }));
    await page.goto('/#/v3/e/emp_1');
    const dutiesTab = page.getByRole('tab', { name: '值守' });
    await dutiesTab.click();
    await expect(page.getByTestId('duty-trg_1')).toBeVisible();
    await expect(page.getByTestId('duty-trg_other')).toHaveCount(0);
    await expect(page.getByTestId('duty-trg_1').getByRole('button')).toHaveCount(0);
    duties = [colleagueDuty];
    await page.getByRole('tab', { name: '概览' }).click();
    await dutiesTab.click();
    await expect(page.getByTestId('duties-empty')).toHaveText('这名员工还没有值守职责。');
  });

  test('项目页：系统登记卡片与只读确认校验', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/p/prj_demo/run');
    await expect(page.getByTestId('system-card-sys_1')).toContainText('监控');
    await expect(page.getByTestId('system-card-sys_1')).toContainText('只读账号已确认');
    // S4 已接通：发布环境清单以只读核对卡片出现（生产目标只展示，不可发布）。
    await expect(page.getByText('发布环境清单')).toBeVisible();
    await expect(page.getByTestId('project-deploy-targets')).toBeVisible();
    await page.getByRole('button', { name: '登记地址' }).click();
    const dialog = page.getByTestId('system-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('名称').fill('日志');
    await dialog.getByLabel('URL（必须 https）').fill('https://log.example.com');
    // 监控 / 日志未勾选只读确认时不能保存。
    await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
    await dialog.getByLabel('我确认这是只读账号').check();
    // 对应环境也是必填项。
    await expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
    await dialog.getByLabel('对应环境').fill('prod');
    await expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled();
    // 请求体必须符合严格契约：不带 requestId（幂等键走请求头）。
    const request = page.waitForRequest((req) => req.method() === 'POST' && /\/api\/projects\/prj_demo\/systems$/.test(req.url()));
    await dialog.getByRole('button', { name: '保存' }).click();
    const body = (await request).postDataJSON() as Record<string, unknown>;
    expect(body).not.toHaveProperty('requestId');
    expect(body).toMatchObject({ kind: 'monitor', name: '日志', environment: 'prod', readOnlyConfirmed: true });
  });

  test('设置页：紧急停用需要确认，审计可见', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/settings');
    await page.getByRole('tab', { name: '运行', exact: true }).click();
    await expect(page.getByText('模型连接')).toBeVisible();
    await page.getByRole('tab', { name: '审计' }).click();
    await expect(page.getByText('派活 W-214')).toBeVisible();
    await page.getByRole('tab', { name: '预算' }).click();
    await expect(page.getByLabel('每名员工每周工时')).toHaveValue('60');
    await expect(page.getByLabel('每名员工并发工作项')).toHaveValue('2');
    await page.getByRole('checkbox', { name: /平台默认/ }).uncheck();
    await page.getByLabel('单次执行超时').fill('61');
    await expect(page.getByRole('button', { name: '保存预算' })).toBeDisabled();
    await page.getByLabel('单次执行超时').fill('30');
    await page.getByRole('button', { name: '保存预算' }).click();
    await expect(page.getByText('确认调整以下预算')).toBeVisible();
    await expect(page.getByText('30 分钟', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '返回修改' }).click();
    await page.getByRole('tab', { name: '紧急停用' }).click();
    await page.getByRole('switch', { name: '紧急停用' }).click();
    const dialog = page.getByTestId('kill-switch-dialog');
    await expect(dialog).toContainText('立即停用全部员工');
    await expect(dialog.getByRole('button', { name: '立即停用' })).toBeVisible();
  });

  test('设置页区分缺失配置与已关闭，并可重试审计读取', async ({ page }) => {
    await installRoutes(page);
    await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: {
      model: { name: '项目模型' }, runtime: { id: 'future-runtime', simulated: false },
    } }));
    let auditAvailable = false;
    await page.route('**/rd-api/api/audit*', (route) => auditAvailable
      ? route.fulfill({ json: { items: [] } })
      : route.fulfill({ status: 503, json: { error: { message: '审计暂不可用' } } }));
    await page.goto('/#/v3/settings');
    await page.getByRole('tab', { name: '运行', exact: true }).click();
    await expect(page.getByText('项目模型', { exact: true })).toBeVisible();
    for (const label of ['路由配置', '运行时', '工作项沙箱']) {
      const row = page.locator('.v3-dl-row').filter({ has: page.getByText(label, { exact: true }) });
      await expect(row.locator('dd')).toHaveText('待确认');
    }
    await page.getByRole('tab', { name: '紧急停用' }).click();
    await expect(page.getByText('紧急停用状态待确认。')).toBeVisible();
    await expect(page.getByRole('switch', { name: '紧急停用' })).toHaveCount(0);
    await page.getByRole('tab', { name: '审计' }).click();
    const audit = page.locator('section').filter({ has: page.getByRole('heading', { name: '审计', exact: true }) });
    await expect(audit.getByRole('alert')).toContainText('审计暂不可用');
    await expect(audit.locator('[aria-busy="true"]')).toHaveCount(0);
    await expect(audit.getByText('还没有审计记录。')).toHaveCount(0);
    auditAvailable = true;
    await audit.getByRole('button', { name: '重试' }).click();
    await expect(audit.getByText('还没有审计记录。')).toBeVisible();
    await expect(audit.getByRole('alert')).toHaveCount(0);

    await page.route('**/rd-api/api/overview', (route) => route.fulfill({ json: {
      sandbox: null, connections: { model: { baseConfigured: false }, killSwitch: true, publisher: 'github' },
    } }));
    await page.reload();
    await page.getByRole('tab', { name: '紧急停用' }).click();
    await expect(page.getByRole('switch', { name: '紧急停用' })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('tab', { name: '运行', exact: true }).click();
    for (const label of ['路由配置', '工作项沙箱']) {
      const row = page.locator('.v3-dl-row').filter({ has: page.getByText(label, { exact: true }) });
      await expect(row.locator('dd')).toHaveText('未配置');
    }
    await expect(page.getByText('GitHub（真实）', { exact: true })).toBeVisible();
  });

  test('审计按动作与本地日期筛选，前后翻页均保留过滤条件', async ({ page }) => {
    await installRoutes(page);
    const at = '2026-12-01T20:04:05.000Z';
    const requests: URLSearchParams[] = [];
    await page.route('**/rd-api/api/audit*', route => {
      const params = new URL(route.request().url()).searchParams;
      requests.push(params);
      const nextBefore = JSON.stringify({ id: 9, until: params.get('before') });
      const second = params.get('before')?.startsWith('{');
      return route.fulfill({ json: { items: [{ id: second ? 8 : 9, at, action: 'gate.decide',
        summary: second ? '上一条决定' : params.has('action') ? '筛选后的决定' : '初始记录' }],
        nextBefore: params.has('action') && !second ? nextBefore : null } });
    });
    await page.goto('/#/v3/settings');
    const account = page.getByRole('tab', { name: '账号' });
    await expect(account).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('本机工作区', { exact: true })).toBeVisible();
    expect(requests).toHaveLength(0);
    await account.focus();
    await account.press('End');
    const list = page.getByRole('list', { name: '审计记录' });
    await expect(list).toContainText('初始记录');
    const initialRequestCount = requests.length;
    expect(initialRequestCount).toBeGreaterThan(0);
    expect(requests.every(params => params.toString() === '')).toBe(true);
    await page.getByLabel('开始日期').fill('10000-01-01');
    await expect(page.getByRole('alert')).toHaveText('日期超出可查询范围。');
    await expect(page.getByRole('button', { name: '筛选' })).toBeDisabled();
    await expect(list).toContainText('初始记录');
    await page.getByLabel('动作', { exact: true }).selectOption('gate.decide');
    await page.getByLabel('开始日期').fill('2026-12-01');
    await page.getByLabel('结束日期').fill('2026-11-30');
    await expect(page.getByRole('alert')).toHaveText('结束日期应在开始日期当天或之后。');
    expect(requests).toHaveLength(initialRequestCount);
    await page.getByLabel('结束日期').fill('2026-12-02');
    await page.getByRole('button', { name: '筛选', exact: true }).press('Enter');
    await expect(list).toContainText('筛选后的决定');
    const [since, until, formatted] = await page.evaluate(value => [
      new Date('2026-12-01T00:00:00').toISOString(), new Date('2026-12-03T00:00:00').toISOString(),
      new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
        minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(value)),
    ], at);
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ action: 'gate.decide', since, before: until });
    await expect(list.locator('time')).toHaveText(formatted!);
    await expect(list.locator('time')).toHaveAttribute('datetime', at);
    await page.getByRole('button', { name: '下一页' }).press('Enter');
    await expect(list).toContainText('上一条决定');
    expect(Object.fromEntries(requests.at(-1)!)).toEqual({ action: 'gate.decide', since, before: JSON.stringify({ id: 9, until }) });
    await expect(list).not.toContainText('筛选后的决定');
    await page.getByRole('button', { name: '上一页' }).press('Enter');
    await expect(list).toContainText('筛选后的决定');
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      }
    }
  });

  test('过程记录：连续动作折叠为“N 个动作”，员工消息带名字与时间', async ({ page }) => {
    await installRoutes(page);
    await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sessionView({
      timeline: [
        { eventId: 1, type: 'run.opened', summary: '开始理解', at: '2026-11-12T01:00:00.000Z' },
        { eventId: 2, type: 'agent.message', summary: '我先复现一下这个延迟。', at: '2026-11-12T01:00:30.000Z' },
        { eventId: 3, type: 'timeline.step', summary: '读取健康检查接口', at: '2026-11-12T01:01:00.000Z' },
        { eventId: 4, type: 'timeline.step', summary: '跑了一遍验证命令', at: '2026-11-12T01:02:00.000Z' },
        { eventId: 5, type: 'timeline.step', summary: '整理了候选改动', at: '2026-11-12T01:03:00.000Z' },
        { eventId: 6, type: 'input.added', summary: '补充：注意空列表', at: '2026-11-12T01:04:00.000Z' },
      ],
    })) }));
    await page.goto('/#/v3/w/tsk_1');
    const timeline = page.getByTestId('timeline');
    // 关键事件与员工消息逐条保留；员工消息带名字与时间。
    await expect(timeline).toContainText('开始分析需求');
    await expect(timeline).toContainText('我先复现一下这个延迟。');
    await expect(timeline).toContainText('阿程');
    await expect(timeline.locator('time').first()).toBeVisible();
    // 连续动作折叠成一行，展开后逐条可见。
    const actions = page.getByTestId('timeline-actions');
    await expect(actions).toContainText('3 个动作');
    const toggle = actions.getByRole('button');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(actions).toContainText('读取健康检查接口');
    await expect(actions).toContainText('整理了候选改动');
  });

  test('工作台：空闲员工卡片显示在等你数量与最近一次成果', async ({ page }) => {
    await installRoutes(page);
    const card = (publicNumber: string, title: string, state: string, waitReason: string | null) => ({
      id: `tsk_${publicNumber}`, publicNumber, title, state, waitReason, kind: 'coding', workKind: 'code',
      employeeId: 'emp_1', employeeName: '阿程', projectId: 'prj_demo', projectName: '演示项目', version: 3,
      deliveryVersion: 0, updatedAt: '2026-11-12T01:00:00.000Z', goal: title, branch: `starmate/${publicNumber}`,
      employee: { id: 'emp_1', name: '阿程', color: '#6475a6' }, sourceKind: 'web', sourceRef: {}, runnerPref: 'auto',
    });
    await page.route('**/rd-api/api/overview', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      runtime: { id: 'fake', simulated: true }, killSwitch: false,
      model: { name: 'deepseek-v4', baseConfigured: true }, publisher: 'fake',
      sessions: {
        inbox: [card('W-214', '实现健康检查接口', 'waiting', 'gate')],
        active: [],
        recent: [card('W-215', '评审支付 MR', 'review', 'review')],
      },
      employees: [{
        id: 'emp_1', name: '阿程', state: 'ready', templateId: 'fullstack-engineer', projectId: 'prj_demo',
        projectIds: ['prj_demo'], environmentId: 'env_local', version: 2, scopeText: '', responsibility: '负责结算服务的实现与评审',
        skills: ['code', 'review'], skillLabel: '开发·评审',
        caps: { readCode: 'ready', editCode: 'ready', runTests: 'ready', submitReport: 'ready', deliverMr: 'missing' },
        setup: null, activeTaskCount: 0, color: '#6475a6', defaultRunner: 'auto', bio: '',
      }],
      employeesFailed: false,
      projects: [{ id: 'prj_demo', name: '演示项目', displayHttpUrl: 'https://gitlab.example.com/prj/demo', baseBranch: 'main',
        version: 1, commands: [], protectedPaths: ['.git/**'], cloudAllowed: true, cloudFirstApproved: true, conventionsRef: 'README.md' }],
      triggers: [], pending: { count: 1, items: [] }, terminals: {},
    }) }));
    await page.goto('/#/v3');
    await expect(page.getByTestId('employee-card-emp_1')).toContainText('空闲 · 值守中');
    await expect(page.getByTestId('employee-waiting-emp_1')).toHaveText('有 1 件在等你');
    await expect(page.getByTestId('employee-last-emp_1')).toContainText('最近成果：评审支付 MR');
  });

  test('390px 无横向溢出；深色主题与减少动态效果不影响可用性', async ({ page }) => {
    await installRoutes(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.goto('/#/v3');
    await expect(page.getByTestId('ask-box')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.goto('/#/v3/w/tsk_1');
    const detailOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(detailOverflow).toBeLessThanOrEqual(0);
  });

  test('根地址和空白路由默认打开 v3 工作台', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/');
    await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
    await expect(page.getByTestId('simulated-badge')).toBeVisible();
    await page.goto('/#/');
    await expect(page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible();
    await expect(page.getByTestId('simulated-badge')).toBeVisible();
  });

  test('工作项详情：分析报告待看停靠区与成果', async ({ page }) => {
    await installRoutes(page);
    await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sessionView({
      task: { id: 'tsk_1', publicNumber: 'W-214', title: '为什么 P99 变高', kind: 'review', workKind: 'analysis', target: null,
        state: 'review', waitReason: 'review', version: 7, deliveryVersion: 1, employeeId: 'emp_1', employeeName: '阿程',
        projectName: '演示项目', branch: 'starmate/W-214', failure: null },
      session: { gates: [], memories: [], sandboxes: [] },
      deliveries: [{ version: 1, kind: 'report', status: 'submitted', baseSha: 'b'.repeat(40), submittedAt: null, reworkComment: null,
        report: { conclusion: '延迟来自上游超时', confidence: 'medium', claims: [{ text: '上游超时', status: 'confirmed' }], notRuledOut: [], recommendation: '加超时', unreadSystems: ['log'] } }],
      report: { conclusion: '延迟来自上游超时', confidence: 'medium', claims: [{ text: '上游超时', status: 'confirmed' }], notRuledOut: [], recommendation: '加超时', unreadSystems: ['log'] },
    })) }));
    await page.goto('/#/v3/w/tsk_1');
    const dock = page.getByTestId('dock');
    await expect(dock).toContainText('分析报告待你看');
    await expect(dock.getByRole('button', { name: '同意结论，转成开发工作项' })).toBeVisible();
    await page.getByTestId('work-tab-result').click();
    await expect(page.getByTestId('result')).toContainText('可信度');
    await expect(page.getByTestId('result')).toContainText('上游超时');
  });

  test('项目页：发布环境清单核对卡片（入口接通才渲染）', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/p/prj_demo/run');
    await expect(page.getByTestId('project-deploy-targets')).toBeVisible();
    await expect(page.getByTestId('deploy-target-staging')).toContainText('非生产');
    await expect(page.getByTestId('deploy-target-staging')).toContainText('需确认');
    // 生产目标只作核对展示：不可发布。
    await expect(page.getByTestId('deploy-target-prod')).toContainText('生产');
  });

  test('项目页：发布清单读取失败时整节不渲染（入口即能力）', async ({ page }) => {
    await installRoutes(page, { deployTargetsOff: true });
    await page.goto('/#/v3/p/prj_demo/run');
    await expect(page.getByText('监控、日志、流水线地址登记')).toBeVisible();
    await expect(page.getByText('发布环境清单')).toHaveCount(0);
    await expect(page.getByTestId('project-deploy-targets')).toHaveCount(0);
  });

  test('发布记录：核对只读回读，回看没有成功观察时结论为异常', async ({ page }) => {
    await installRoutes(page);
    let reconciled = 0;
    let watched = 0;
    await page.route('**/rd-api/api/releases/rel_1/reconcile', (route) => {
      reconciled += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ release: releaseView({ state: 'succeeded' }), result: 'succeeded' }) });
    });
    await page.route('**/rd-api/api/releases/rel_1/watch', (route) => {
      watched += 1;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        release: releaseView({ state: 'anomaly', outcome: 'anomaly' }), outcome: 'anomaly', missingSystemIds: ['sys_1'] }) });
    });
    await page.goto('/#/v3/releases/rel_1');
    await expect(page.getByTestId('release')).toContainText('非生产');
    await expect(page.getByTestId('release')).toContainText('流水线成功');
    await expect(page.getByTestId('release')).toContainText('deploy');
    await expect(page.getByTestId('release')).toContainText('没有成功的回看观察');
    await page.getByTestId('release-reconcile').click();
    await expect.poll(() => reconciled).toBe(1);
    await page.getByTestId('release-watch').click();
    await expect.poll(() => watched).toBe(1);
    // 回看没有成功的观察时只提示异常，不会写成正常。
    await expect(page.getByRole('status')).toContainText('没有成功的回看观察，发布记录记为异常');
  });
});

test.describe('v3 值守与提议（S2–S3）', () => {
  test('值守页：职责总表、连续失败原因与启停调用接口', async ({ page }) => {
    await installRoutes(page);
    let state: Record<string, unknown> | undefined;
    await page.route('**/rd-api/api/triggers/trg_1/state', (route) => {
      state = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        trigger: { ...dutyView({ state: 'paused' }) } }) });
    });
    await page.goto('/#/v3/duties');
    const section = page.getByTestId('duties');
    await expect(section).toContainText('每 30 分钟检查告警');
    await expect(section).toContainText('启用中');
    await expect(section).toContainText('直接做');
    await expect(section).toContainText('员工：阿程');
    await expect(section).toContainText('范围：演示项目');
    await expect(section).toContainText('连续失败 0/3');
    await expect(section).toContainText('最近一次');
    await page.getByTestId('duty-toggle-trg_1').click();
    await expect.poll(() => state?.event).toBe('pause');
    expect(state?.expectedVersion).toBe(3);
    // 侧栏入口存在且高亮。
    await expect(page.getByTestId('nav-duties')).toHaveClass(/v3-nav-active/);
  });

  test('值守页：读取失败不显示旧数据', async ({ page }) => {
    await installRoutes(page, { dutiesFailed: true });
    await page.goto('/#/v3/duties');
    await expect(page.getByTestId('duties-failed')).toContainText('读取失败');
    await expect(page.getByText('每 30 分钟检查告警')).toHaveCount(0);
    await expect(page.getByTestId('duties-failed').getByRole('button', { name: '重试' })).toBeVisible();
  });

  test('旧提议地址重定向到工作项，五种类型可筛选并保留浏览历史', async ({ page }) => {
    await installRoutes(page);
    const kinds = ['code', 'review', 'analysis', 'release', 'proposal'];
    const cards = kinds.map((kind, index) => ({ ...sessionView().task,
      id: 'task_' + kind, publicNumber: 'W-' + index, title: '任务 ' + kind, employee: { id: 'emp_1', name: '阿程' },
      sourceKind: 'web', sourceRef: {}, kind: kind === 'review' ? 'review' : 'coding',
      workKind: index < 2 ? undefined : kind,
    }));
    await page.route('**/rd-api/api/sessions?view=*', (route) => route.fulfill({ json: { tasks: cards } }));
    await page.goto('/#/v3/proposals');
    await expect(page).toHaveURL(/#\/v3\/w\?kind=proposal$/);
    await expect(page.getByRole('navigation').getByRole('link', { name: '提议' })).toHaveCount(0);
    const filter = page.getByRole('combobox', { name: '类型筛选' });
    const titles = page.getByTestId('work-list-table').getByRole('link');
    await expect(filter).toHaveValue('proposal');
    await expect(titles).toHaveText(['任务 proposal']);
    for (const kind of kinds.slice(0, -1)) {
      await filter.selectOption(kind);
      await expect(titles).toHaveText(['任务 ' + kind]);
    }
    await page.goBack();
    await expect(filter).toHaveValue('analysis');
    await filter.selectOption('');
    await expect(titles).toHaveCount(5);
    await page.goto('/#/v3/w?kind=unknown');
    await expect(filter).toHaveValue('');
    await expect(titles).toHaveCount(5);
  });

  test('提议工作项停靠区保留报告和来源，按各提议的版本决定开工或不做', async ({ page }) => {
    await installRoutes(page);
    const proposals = [proposalView(), proposalView({ id: 'tsk_other', publicNumber: 'W-302', version: 8 })];
    await page.route('**/rd-api/api/proposals', (route) => route.fulfill({ json: { proposals: proposals.filter((p) => p.state === 'review') } }));
    const decisions: Array<{ id: string; expectedVersion: number; decision: string; note?: string }> = [];
    for (const proposal of proposals) {
      await page.route('**/rd-api/api/sessions/' + proposal.publicNumber, (route) => route.fulfill({ json: sessionView({
        task: { ...sessionView().task, id: proposal.id, publicNumber: proposal.publicNumber, title: proposal.title,
          state: proposal.state, waitReason: 'review', workKind: 'proposal', version: proposal.version },
        session: { gates: [], sandboxes: [] },
      }) }));
      await page.route('**/rd-api/api/sessions/' + proposal.id + '/proposal/decision', (route) => {
        const body = route.request().postDataJSON();
        decisions.push({ id: proposal.id, ...body });
        proposal.state = body.decision === 'accept' ? 'done' : 'cancelled';
        return route.fulfill({ json: { proposal, session: body.decision === 'accept' ? { id: 'tsk_10', publicNumber: 'W-301' } : null } });
      });
    }
    await page.goto('/#/v3/w/W-300');
    const card = page.getByTestId('dock').getByTestId('proposal-tsk_9');
    await expect(card).toContainText('W-300');
    await expect(card).toContainText('原因');
    await expect(card).toContainText('依赖公告 CVE-2030-1');
    await expect(card).toContainText('没有改代码，也没有发布。');
    await expect(card).toContainText('来源：issue#7');
    await expect(page.getByTestId('proposal-tsk_other')).toHaveCount(0);
    await card.getByRole('button', { name: '不做' }).click();
    await expect(card).toHaveCount(0);
    await page.goto('/#/v3/w/W-302');
    const next = page.getByTestId('proposal-tsk_other');
    await next.getByRole('button', { name: '同意，开工' }).click();
    await expect(next).toHaveCount(0);
    expect(decisions).toEqual([
      { id: 'tsk_9', expectedVersion: 4, decision: 'reject', note: '影响可接受，不做' },
      { id: 'tsk_other', expectedVersion: 8, decision: 'accept' },
    ]);
  });
});

test.describe('v3 团队任务板（S5）', () => {
  test('团队任务板：成员与沙箱、共享任务、成员闸门与交接', async ({ page }) => {
    await installRoutes(page);
    let update: Record<string, unknown> | undefined;
    await page.route('**/rd-api/api/sessions/tsk_1/team/tasks/tt_2/update', (route) => {
      update = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(teamView()) });
    });
    await page.goto('/#/v3/team/tsk_1');
    const board = page.getByTestId('team-board');
    await expect(board).toContainText('阿程');
    await expect(board).toContainText('组长');
    await expect(board).toContainText('阿审');
    // 成员沙箱只对本人可见；任务板的写入范围与依赖可见。
    await expect(page.getByTestId('team-member-emp_1')).toContainText('工作沙箱:ready');
    await expect(page.getByTestId('team-task-T1')).toContainText('写代码');
    await expect(page.getByTestId('team-task-T2')).toContainText('依赖：T1');
    // 成员的闸门显示在团队工作项上。
    await expect(board).toContainText('out_of_scope');
    await expect(board).toContainText('导出实现完成，请评审');
    // 领取任务：带 revision 的并发更新。
    await page.getByTestId('team-task-claim-T2').click();
    await expect.poll(() => update?.state).toBe('doing');
    expect(update?.expectedRevision).toBe(1);
  });

  test('V11d 闭环：多选员工组队派活、值守新建职责与项目发布清单编辑', async ({ page }) => {
    await installRoutes(page, { secondEmployee: true });
    let dispatched: Record<string, unknown> | undefined;
    let createdTrigger: Record<string, unknown> | undefined;
    let savedTargets: Record<string, unknown> | undefined;
    await page.route('**/rd-api/api/sessions', async (route) => {
      if (route.request().method() === 'POST') {
        dispatched = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
        return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ task: { id: 'tsk_1', publicNumber: 'tsk_1' } }) });
      }
      return route.fallback();
    });
    await page.route('**/rd-api/api/triggers', async (route) => {
      if (route.request().method() === 'POST') {
        createdTrigger = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
        return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ trigger: dutyView({ id: 'trg_2', name: 'GitHub PR 值守' }) }) });
      }
      return route.fallback();
    });
    await page.route('**/rd-api/api/projects/prj_demo/deploy-targets', async (route) => {
      if (route.request().method() === 'PUT') {
        savedTargets = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ targets: [] }) });
      }
      return route.fallback();
    });

    await page.goto('/#/v3/desk');
    const ask = page.getByTestId('ask-box');
    await ask.getByRole('button', { name: /阿程/ }).click();
    await ask.getByRole('button', { name: /阿审/ }).click();
    await expect(ask.getByRole('button', { name: '交给他们' })).toBeVisible();
    await ask.locator('textarea').fill('实现 URL 校验并协作互审');
    await ask.getByRole('button', { name: '交给他们' }).click();
    await expect.poll(() => dispatched?.memberEmployeeIds).toEqual(['emp_2']);
    await expect(page).toHaveURL(/#\/v3\/w\/tsk_1/);

    await page.goto('/#/v3/duties');
    await page.getByTestId('duty-new-open').click();
    const dutyModal = page.getByTestId('duty-dialog');
    await dutyModal.getByLabel('职责名称').fill('GitHub PR 自动初审');
    await page.getByTestId('duty-dialog-submit').click();
    await expect.poll(() => createdTrigger?.name).toBe('GitHub PR 自动初审');

    await page.goto('/#/v3/p/prj_demo/run');
    await page.getByTestId('edit-deploy-targets-open').click();
    await page.getByTestId('deploy-targets-submit').click();
    await expect.poll(() => Array.isArray(savedTargets?.targets)).toBe(true);
  });
});

test.describe('工作项操作失败的行内反馈', () => {
  const gateApi = '**/rd-api/api/sessions/*/gates/*/decision';
  const failure = (message: string) => ({ status: 503, json: { error: { code: 'unavailable', message } } });

  test('刷新团队任务后保留其他行的错误，切换团队清除旧错误', async ({ page }) => {
    await installRoutes(page);
    const team = teamView();
    await page.route('**/rd-api/api/sessions/tsk_1/team', route => route.fulfill({ json: team }));
    await page.route('**/rd-api/api/sessions/*/team/tasks/tt_2/update', route => route.fulfill(failure('任务领取失败')));
    await page.route('**/rd-api/api/sessions/*/team/tasks/tt_1/update', route => {
      team.tasks[0]!.state = 'done';
      return route.fulfill({ json: team });
    });
    await page.goto('/#/v3/team/tsk_1');
    await page.getByTestId('team-task-claim-T2').click();
    const error = page.getByTestId('team-task-T2').getByRole('alert');
    await expect(error).toHaveText(/任务领取失败/);
    await page.getByTestId('team-task-complete-T1').click();
    await expect(page.getByTestId('team-task-T1')).toContainText('已完成');
    await expect(error).toBeVisible();
    await page.evaluate(() => { location.hash = '#/v3/team/tsk_2'; });
    await expect(page.getByTestId('team-task-complete-T1')).toBeVisible();
    await expect(error).toHaveCount(0);
  });

  test('改正类型失败后保留实际类型，可重试，转为只读后收起错误', async ({ page }) => {
    await installRoutes(page);
    const base = sessionView();
    let kind = 'code';
    let readOnly = false;
    const requests: string[] = [];
    await page.route('**/rd-api/api/sessions/tsk_1', route => route.fulfill({ json: sessionView({
      plan: null, task: { ...base.task, workKind: kind }, session: { ...base.session, gates: [], sandboxes: [] },
      p1Features: { readOnlyPreview: readOnly },
    }) }));
    await page.route('**/rd-api/api/sessions/tsk_1/stream', route => route.fulfill({ status: 204 }));
    await page.route('**/rd-api/api/sessions/tsk_1/work-kind', route => {
      requests.push(route.request().postDataJSON().workKind);
      if (requests.length !== 2) return route.fulfill(failure('类型改正失败'));
      kind = requests[1]!;
      return route.fulfill({ json: {} });
    });
    await page.route('**/rd-api/api/sessions/tsk_1/messages', route => {
      readOnly = true;
      return route.fulfill({ json: {} });
    });
    await page.goto('/#/v3/w/tsk_1');
    const select = page.getByRole('combobox', { name: '改正工作项类型' });
    const error = page.getByRole('alert').filter({ hasText: '类型改正失败' });
    await select.selectOption('analysis');
    await expect(error).toBeVisible();
    await expect(select).toHaveValue('code');
    await error.getByRole('button', { name: '重试' }).click();
    await expect(select).toHaveValue('analysis');
    await expect(error).toHaveCount(0);
    expect(requests).toEqual(['analysis', 'analysis']);
    await select.selectOption('code');
    await expect(error).toBeVisible();
    await page.getByPlaceholder(/添加任务备注/).fill('刷新工作项');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(select).toHaveCount(0);
    await expect(error).toHaveCount(0);
  });

  test('闸门批准失败后错误常驻直到关闭', async ({ page }) => {
    await installRoutes(page);
    await page.route(gateApi, route => route.fulfill(failure('审批暂时不可用')));
    await page.clock.install();
    await page.goto('/#/v3/w/tsk_1');
    const dock = page.getByTestId('dock');
    await dock.getByRole('button', { name: '批准', exact: true }).click();
    const alert = dock.getByRole('alert');
    await expect(alert).toContainText('审批暂时不可用');
    await page.clock.fastForward(3000);
    await expect(alert).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: '审批暂时不可用' })).toHaveCount(0);
    await alert.getByRole('button', { name: '关闭' }).click();
    await expect(alert).toHaveCount(0);
  });

  test('重试同一闸门成功后清除错误', async ({ page }) => {
    await installRoutes(page);
    const decisions: unknown[] = [];
    await page.route(gateApi, route => {
      decisions.push(route.request().postDataJSON());
      return route.fulfill(decisions.length === 1 ? failure('稍后再试') : { json: {} });
    });
    await page.goto('/#/v3/w/tsk_1');
    const dock = page.getByTestId('dock');
    await dock.getByRole('button', { name: '批准', exact: true }).click();
    await dock.getByRole('alert').getByRole('button', { name: '重试' }).click();
    await expect(dock.getByRole('alert')).toHaveCount(0);
    expect(decisions).toHaveLength(2);
    expect(decisions[1]).toEqual(decisions[0]);
    await expect(page.getByRole('status').filter({ hasText: '已批准' })).toBeVisible();
  });

  test('审批和发送备注同时失败时可以分别关闭', async ({ page }) => {
    await installRoutes(page);
    await page.route(gateApi, route => route.fulfill(failure('审批未成功')));
    await page.route('**/rd-api/api/sessions/*/messages', route => route.fulfill(failure('发送未成功')));
    await page.goto('/#/v3/w/tsk_1');
    await page.getByTestId('dock').getByRole('button', { name: '批准', exact: true }).click();
    await page.getByPlaceholder(/添加任务备注/).fill('请核对变更');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const gateError = page.getByRole('alert').filter({ hasText: '审批未成功' });
    const sendError = page.getByRole('alert').filter({ hasText: '发送未成功' });
    await expect(gateError).toBeVisible();
    await expect(sendError).toBeVisible();
    await gateError.getByRole('button', { name: '关闭' }).click();
    await expect(gateError).toHaveCount(0);
    await expect(sendError).toBeVisible();
    await expect(page.getByPlaceholder(/添加任务备注/)).toHaveValue('请核对变更');
    await sendError.getByRole('button', { name: '关闭' }).click();
    await expect(sendError).toHaveCount(0);
  });
});

test('T20 浏览器通知默认关闭，授权后只为新出现的待处理事项弹一次', async ({ page, context }) => {
  await context.grantPermissions(['notifications']);
  await page.addInitScript(() => {
    const shown: string[] = [];
    (window as unknown as { __shown: string[] }).__shown = shown;
    class FakeNotification { static permission = 'granted'; static requestPermission = async () => 'granted'; onclick: (() => void) | null = null;
      constructor(title: string) { shown.push(title); } close() { /* synthetic */ } }
    (window as unknown as { Notification: unknown }).Notification = FakeNotification;
  });
  await installRoutes(page);
  await page.goto('/#/v3/settings');
  const toggle = page.getByRole('switch', { name: '浏览器通知' });
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(page.getByRole('switch', { name: '有成果等我审阅' })).toHaveAttribute('aria-checked', 'true');
  await page.goto('/#/v3/desk');
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as unknown as { __shown: string[] }).__shown)).toEqual([]);
});

test('就绪清单不挡只读评审：缺验证命令时保留派活框并提示去配置', async ({ page }) => {
  await installRoutes(page, { projectOverrides: { commands: [] } });
  await page.goto('/#/v3/desk');
  await expect(page.getByTestId('ask-box')).toBeVisible();
  await expect(page.getByTestId('readiness-checklist')).toHaveCount(0);
  await expect(page.getByTestId('readiness-hint')).toContainText('去配置');
});

test.describe('UI 体验升级：快捷跳转、动态标题与安全 Markdown', () => {
  test('快捷跳转面板支持 ⌘/Ctrl+K 搜索跳转，页面标题随路由同步', async ({ page }) => {
    await installRoutes(page);
    await page.goto('/#/v3/desk');
    await expect(page).toHaveTitle('工作台 - SkyCoder');
    await page.getByTestId('open-command-palette').click();
    const palette = page.getByTestId('command-palette');
    await expect(palette).toBeVisible();
    const input = palette.getByRole('searchbox', { name: '搜索跳转目标' });
    await input.fill('W-214');
    await expect(palette.getByRole('option').first()).toContainText('实现健康检查接口');
    await input.press('Enter');
    await expect(palette).toBeHidden();
    await expect(page).toHaveURL(/#\/v3\/w\/W-214$/);
    await expect(page).toHaveTitle('工作项 W-214 - SkyCoder');
    await page.keyboard.press('Control+k');
    await expect(palette).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
  });

  test('过程记录支持安全 Markdown 排版，且不执行不安全链接协议', async ({ page }) => {
    await installRoutes(page);
    await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(sessionView({
        timeline: [
          {
            eventId: 1,
            type: 'agent.message',
            summary: '### 检查结论\n\n- 已修复 **健康检查** 路由 `GET /healthz`\n- 文档：[查看说明](https://example.com/docs) 与 [拦截](javascript:alert(1))\n\n```ts\nexport const ok = true;\n```',
            at: new Date().toISOString(),
          },
        ],
      })),
    }));
    await page.goto('/#/v3/w/tsk_1');
    const timeline = page.getByTestId('timeline');
    await expect(timeline.locator('h5.v3-md-heading')).toHaveText('检查结论');
    await expect(timeline.locator('strong', { hasText: '健康检查' })).toBeVisible();
    await expect(timeline.locator('code.v3-md-code', { hasText: 'GET /healthz' })).toBeVisible();
    await expect(timeline.locator('pre.v3-md-pre')).toContainText('export const ok = true;');
    const safeLink = timeline.getByRole('link', { name: '查看说明' });
    await expect(safeLink).toHaveAttribute('href', 'https://example.com/docs');
    await expect(timeline.getByRole('link', { name: '拦截' })).toHaveCount(0);
  });
});


