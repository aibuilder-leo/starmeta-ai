import type { Page } from '@playwright/test';

/** v3 界面回归的合成 API 响应（不启动真实服务；所有提供方均为模拟）。 */
export const baseSha = 'b'.repeat(40);
export const commitSha = 'c'.repeat(40);
export const hash = `sha256:${'a'.repeat(64)}`;

export interface V3FixtureOptions {
  codeHostKind?: 'github' | 'gitlab' | 'fake';
  /** 覆盖演示项目的字段（例如本地路径展示地址与远端仓库标识）。 */
  projectOverrides?: Record<string, unknown>;
  projectRegistration?: { allowed: boolean; issuer: string; selfService?: { secureOrigin: boolean; ezoneOrigin: string | null; connectors?: boolean } };
  sessions?: boolean;
  employees?: boolean;
  projects?: boolean;
  sessionsFailed?: boolean;
  employeesFailed?: boolean;
  killSwitch?: boolean;
  /** 发布环境清单入口未接通（读取失败）：项目页整节不渲染。 */
  deployTargetsOff?: boolean;
  /** 值守读取失败：页面显示读取失败与重试。 */
  dutiesFailed?: boolean;
  /** 增加第二名在线员工用于多选组队派活回归。 */
  secondEmployee?: boolean;
  /** 指定当前账号可管理的项目（OIDC 模式的项目页写操作需显式给出）。 */
  manageableProjectIds?: string[];
}

/** 团队任务板（S5）：平台担任团队权威；成员的沙箱互不可见。 */
export function teamView(overrides: Record<string, unknown> = {}) {
  return {
    rootTaskId: 'tsk_1', workKind: 'code',
    members: [
      { employeeId: 'emp_1', name: '阿程', duty: '实现结算服务', role: 'lead', memberSessionId: 'tsk_1', state: 'working',
        sandboxes: [{ id: 'sbx_1', purpose: 'work', state: 'ready', label: '工作沙箱', employeeId: 'emp_1', hasTerminal: true, hasFiles: true, hasBrowser: false, outputTruncated: false }] },
      { employeeId: 'emp_2', name: '阿审', duty: '评审 MR', role: 'member', memberSessionId: 'tsk_8', state: 'invited', sandboxes: [] },
    ],
    tasks: [
      { id: 'tt_1', key: 'T1', subject: '实现导出', description: '写导出代码', ownerEmployeeId: 'emp_1', state: 'doing',
        blockedBy: [], writeScopes: ['src/export/**'], kind: 'build', revision: 2 },
      { id: 'tt_2', key: 'T2', subject: '评审导出', description: '只读评审', ownerEmployeeId: null, state: 'todo',
        blockedBy: ['T1'], writeScopes: ['src/export/**'], kind: 'review', revision: 1 },
    ],
    handoffs: [{ id: 'th_1', fromEmployeeId: 'emp_1', toEmployeeId: 'emp_2', text: '导出实现完成，请评审', ref: 'T1', at: '2026-11-12T01:10:00.000Z' }],
    gates: [{ employeeId: 'emp_2', sessionId: 'tsk_8', gateId: 'gate_2', ruleId: 'out_of_scope', summary: { ruleIds: ['out_of_scope'] },
      action: { kind: 'write_paths', paths: ['docs/x.md'] }, createdAt: '2026-11-12T01:11:00.000Z' }],
    ...overrides,
  };
}

/** 值守职责（S2）：定时与事件两类；连续失败会显示自动暂停原因。 */
export function dutyView(overrides: Record<string, unknown> = {}) {
  return {
    id: 'trg_1', name: '每 30 分钟检查告警', kind: 'schedule', spec: { kind: 'schedule', cron: '*/30 * * * *', timeZone: 'Asia/Shanghai' },
    workKind: 'code', mode: 'act', duty: true, state: 'enabled', stateReason: null,
    employeeId: 'emp_1', employeeName: '阿程', projectId: 'prj_demo', projectName: '演示项目',
    dailyLimit: 10, maxConcurrency: 2, consecutiveFailureLimit: 3, consecutiveFailures: 0, todayCount: 1,
    nextRunAt: '2026-11-12T02:00:00.000Z',
    lastRun: { id: 'run_1', outcome: 'created', at: '2026-11-12T01:30:00.000Z', session_id: 'tsk_1', public_number: 'W-214' },
    version: 3,
    ...overrides,
  };
}

/** 提议（S3）：平台起草的固定结构，人决定是否开工。 */
export function proposalView(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tsk_9', publicNumber: 'W-300', title: '升级依赖', state: 'review', triggerId: 'trg_1', employeeId: 'emp_1',
    source: { kind: 'gitlab_event', targetRef: 'issue#7', event: 'issue_assigned' },
    reasonFingerprint: `sha256:${'c'.repeat(64)}`,
    report: { title: '升级依赖到 2.0', reason: '依赖公告 CVE-2030-1', impact: '构建与测试', action: '升级依赖并回归',
      risk: '需要重新验证', done: '没有改代码，也没有发布。', reasonFingerprint: `sha256:${'c'.repeat(64)}` },
    version: 4, createdAt: '2026-11-12T01:00:00.000Z',
    ...overrides,
  };
}

/** 非生产发布记录；回看没有成功的观察时结论只能是异常。 */
export function releaseView(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rel_1', taskId: 'tsk_1', targetId: 'staging', targetName: 'staging', class: 'nonprod',
    ref: 'main', sha: commitSha, pipelineId: 'pipeline-1', state: 'succeeded', outcome: 'pending',
    watchSystemIds: ['sys_1'], watchMinutes: 15, watchObservationIds: [], note: '',
    observed: { state: 'success', pipelineId: 'pipeline-1', sha: commitSha, stages: [{ name: 'deploy', state: 'success' }] },
    createdAt: '2026-11-12T01:00:00.000Z', updatedAt: '2026-11-12T01:05:00.000Z',
    ...overrides,
  };
}

export const employee = (id: string, name: string, state = 'ready', skills = ['code', 'review'], label = '开发·评审') => ({
  id, name, state, templateId: 'fullstack-engineer', projectId: 'prj_demo', projectIds: ['prj_demo'],
  environmentId: 'env_local', version: 2, scopeText: '', responsibility: '负责结算服务的实现与评审', skills, skillLabel: label,
  caps: { readCode: 'ready', editCode: 'ready', runTests: 'ready', submitReport: 'ready', deliverMr: 'missing' },
  setup: null, activeTaskCount: 1, color: '#6475a6', defaultRunner: 'auto', bio: '',
});

const project = { id: 'prj_demo', name: '演示项目', displayHttpUrl: 'https://gitlab.example.com/prj/demo', baseBranch: 'main',
  version: 1, commands: [{ id: 'test-1', kind: 'test', command: 'node test/check.mjs', cwd: '.', required: true, timeoutMs: 30000, resultFormat: 'starmate' }],
  protectedPaths: ['.git/**'], cloudAllowed: true, cloudFirstApproved: true, conventionsRef: 'README.md' };

export const sessionCard = (id: string, publicNumber: string, title: string, state: string, waitReason: string | null, extra: Record<string, unknown> = {}) => ({
  id, publicNumber, title, state, waitReason, kind: state === 'review' ? 'review' : 'coding', workKind: 'code',
  employeeId: 'emp_1', employeeName: '阿程', projectId: 'prj_demo', projectName: '演示项目', version: 3,
  deliveryVersion: 0, updatedAt: '2026-11-12T01:00:00.000Z', goal: title, branch: `starmate/${publicNumber}`,
  employee: { id: 'emp_1', name: '阿程', color: '#6475a6' }, sourceKind: 'web', sourceRef: {}, runnerPref: 'auto', ...extra,
});

export function sessionView(overrides: Record<string, unknown> = {}) {
  const sandbox = { id: 'sbx_1', purpose: 'work', state: 'ready', label: '工作沙箱', employeeId: 'emp_1',
    hasTerminal: true, hasFiles: true, hasBrowser: false, outputTruncated: false };
  return {
    task: { id: 'tsk_1', publicNumber: 'W-214', title: '实现健康检查接口', kind: 'coding', workKind: 'code', target: null,
      state: 'waiting', waitReason: 'gate', version: 7, deliveryVersion: 0, employeeId: 'emp_1', employeeName: '阿程',
      projectName: '演示项目', branch: 'starmate/W-214', failure: null },
    plan: { id: 'plan_1', version: 1, status: 'published', progress: { phase: 'executing' },
      stages: [{ name: '编码', detail: '在允许路径内实现接口' }, { name: '测试', detail: '由平台复跑命令' }],
      acceptance: ['接口可用'], allowedPaths: ['src/**'], forbidden: ['合并默认分支', '部署'],
      extras: { riskyActions: [{ ruleId: 'dependency_change', detail: '升级依赖' }], assumptions: ['测试命令可用'] },
      authorization: { epoch: 1, capabilities: ['read_code', 'edit_code'], allowedPaths: ['src/**'] } },
    timeline: [
      { eventId: 1, type: 'run.opened', summary: '开始理解', at: '2026-11-12T01:00:00.000Z' },
      { eventId: 2, type: 'timeline.step', summary: '已提交交付意图，等待平台验证', at: '2026-11-12T01:01:00.000Z' },
      { eventId: 3, type: 'input.added', summary: '补充：注意空列表', at: '2026-11-12T01:02:00.000Z' },
    ],
    deliveries: [], questions: [], report: null, mr: null,
    evidence: { passed: true, checks: [{ text: '固定基线与文件行证据完整性', result: 'pass' }] },
    session: { gates: [{ id: 'gate_1', ruleId: 'dependency_change', state: 'pending', action: { kind: 'write_paths', paths: ['package.json'] },
      summary: { ruleIds: ['dependency_change'], what: '变更依赖', why: '匹配规则', scope: ['package.json'], consequence: '未批准前不会执行该操作' } }],
      memories: [{ id: 'mem_1', revision: 1, scope: 'project', text: '错误码使用下划线' }], sandboxes: [sandbox] },
    ...overrides,
  };
}

/** 安装 v3 界面所需的所有 API 路由；未列出的读取返回空对象。 */
export async function installRoutes(page: Page, options: V3FixtureOptions = {}): Promise<void> {
  const visibleProjects = options.projects === false ? [] : [{ ...project, codeHostKind: options.codeHostKind,
    displayHttpUrl: options.codeHostKind ? 'https://code.example.test/prj/demo' : project.displayHttpUrl, ...options.projectOverrides }];
  const sessions = [sessionCard('tsk_1', 'W-214', '实现健康检查接口', 'waiting', 'gate'), sessionCard('tsk_2', 'W-215', '评审支付 MR', 'review', 'review', { workKind: 'review' })];
  const employees = options.secondEmployee ? [employee('emp_1', '阿程'), employee('emp_2', '阿审')] : [employee('emp_1', '阿程')];
  const systems = [{ id: 'sys_1', projectId: 'prj_demo', kind: 'monitor', name: '监控', url: 'https://monitor.example.com', environment: 'staging',
    accountLabel: 'starmate-readonly', howTo: '打开页面', readOnlyConfirmed: true, version: 1 }];
  await page.route(/\/rd-api\/api\/sessions\?view=/, (route) => {
    if (options.sessionsFailed) return route.fulfill({ status: 500, body: JSON.stringify({ error: { message: '服务不可用' } }) });
    const view = new URL(route.request().url()).searchParams.get('view');
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ view, tasks: view === 'inbox' ? sessions.slice(0, 1) : view === 'recent' ? sessions.slice(1) : sessions }) });
  });
  await page.route('**/rd-api/api/sessions/stream', (route) => route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: sessions.updated\ndata: {}\n\n' }));
  // T20 通知偏好：GET 返回默认值，PUT 原样回写。
  await page.route('**/rd-api/api/me/notification-prefs', (route) => route.fulfill({ status: 200, json: { prefs: route.request().method() === 'PUT'
    ? route.request().postDataJSON() : { enabled: false, gate: true, review: true, failed: true, question: true } } }));
  await page.route(/\/rd-api\/api\/metrics(?:\?|$)/, (route) => route.fulfill({ status: 200, json: {
    windowDays: 7, generatedAt: '2026-12-01T00:00:00.000Z', sampleSize: { reviewed: 5, accepted: 3 },
    acceptedCount: 3, firstPassRate: 0.6, averageReworkRounds: 0.5, noInterventionRate: null,
    weeklyWallMs: 7_200_000, weeklyWallLimitMs: 216_000_000, modelCostMilli: null,
  } }));
  await page.route('**/rd-api/api/employee-templates', route => route.fulfill({ json: { templates: [
    { id: 'fullstack-engineer', name: '全栈研发', revision: '1.0.0', position: 'engineer', skills: ['code','review','observe','release'] },
    { id: 'test-engineer', name: '测试研发', revision: '1.0.0', position: 'test', skills: ['code'] },
    { id: 'review-engineer', name: '评审研发', revision: '1.1.0', position: 'review', skills: ['review'] },
  ] } }));
  await page.route('**/rd-api/api/me/budget', route => route.fulfill({ json: {
    version: 0, runtimeTimeoutMs: 900_000, usage: [],
    limits: { weeklyWallMs: 216_000_000, maxConcurrentWorkItems: 2, maxWallMs: 7_200_000, attemptTimeoutMs: null },
  } }));
  await page.route('**/rd-api/api/overview', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
    projectRegistration: options.projectRegistration,
    runtime: { id: 'fake', simulated: true }, killSwitch: Boolean(options.killSwitch),
    model: { name: 'deepseek-v4', baseConfigured: true }, publisher: 'fake',
    sessions: { inbox: [sessions[0]], active: [sessions[0]], recent: [sessions[1]] },
    employees: options.employeesFailed ? [] : employees, employeesFailed: Boolean(options.employeesFailed),
    projects: visibleProjects,
    ...(options.manageableProjectIds ? { manageableProjectIds: options.manageableProjectIds } : {}),
    triggers: [], pending: { count: 1, items: [{ id: 'hr_1', taskId: 'tsk_1', publicNumber: 'W-214', type: 'review', title: '实现健康检查接口', waitMinutes: 3 }] },
    terminals: { emp_1: { sessionId: 'tsk_1', publicNumber: 'W-214', tail: ['$ npm test', 'STARMATE_RESULT passed=1 failed=0'] } },
  }) }));
  await page.route('**/rd-api/api/sessions/tsk_1', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sessionView()) }));
  await page.route('**/rd-api/api/sessions/*/sandboxes/*/output*', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ sandbox: sessionView().session.sandboxes[0], chunks: [
      { sandboxId: 'sbx_1', seq: 1, stream: 'cmd', text: '$ git log --oneline -3\n', at: '2026-11-12T01:00:00.000Z' },
      { sandboxId: 'sbx_1', seq: 2, stream: 'stdout', text: 'STARMATE_RESULT passed=1 failed=0\n', at: '2026-11-12T01:00:01.000Z' },
    ], stats: { bytes: 60, chunks: 2, lastSeq: 2, truncated: false } }) }));
  await page.route('**/rd-api/api/sessions/*/sandboxes/*/diff', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ sandbox: sessionView().session.sandboxes[0], baseSha, files: [{ path: 'src/health.ts', additions: 3, deletions: 1, binary: false }],
      patch: 'diff --git a/src/health.ts b/src/health.ts\n+export const health = 1;\n', redacted: false, truncated: false }) }));
  await page.route('**/rd-api/api/sessions/*/team/tasks/*/update', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ team: teamView() }) }));
  await page.route('**/rd-api/api/sessions/*/team', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify(teamView()) }));
  await page.route('**/rd-api/api/sessions/*/gates/*/decision', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task: { id: 'tsk_1' } }) }));
  await page.route('**/rd-api/api/sessions/*/messages', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task: {} }) }));
  await page.route('**/rd-api/api/employees', (route) => options.employeesFailed
    ? route.fulfill({ status: 500, body: JSON.stringify({ error: { message: '员工读取失败' } }) })
    : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ employees }) }));
  await page.route('**/rd-api/api/employees/*/connections', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ employeeId: 'emp_1', credentialsAccepted: false, codeHost: { mode: 'fake' }, systems: [], cannot: ['生产发布', '合并', '读取或输出凭证'] }) }));
  await page.route('**/rd-api/api/employees/emp_1', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ employee: employee('emp_1', '阿程') }) }));
  await page.route('**/rd-api/api/employees/*/skills', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ employee: employee('emp_1', '阿程') }) }));
  await page.route('**/rd-api/api/employees/*/state', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ employee: employee('emp_1', '阿程') }) }));
  await page.route('**/rd-api/api/projects', (route) => route.fulfill({ json: { projects: visibleProjects } }));
  await page.route('**/rd-api/api/projects/*/systems', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ systems }) }));
  // 发布环境清单（S4）：读取失败即入口未接通，项目页不渲染这一节。
  await page.route('**/rd-api/api/projects/*/deploy-targets', (route) => options.deployTargetsOff
    ? route.fulfill({ status: 503, body: JSON.stringify({ error: { message: '发布流水线未接通' } }) })
    : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ targets: [
      { id: 'staging', name: 'staging', class: 'nonprod', ref: 'main', watchSystemIds: ['sys_1'], watchMinutes: 15, autoApprove: false },
      { id: 'prod', name: 'prod', class: 'prod', ref: 'main', watchSystemIds: [], watchMinutes: 0, autoApprove: false },
    ] }) }));
  await page.route('**/rd-api/api/releases/*/reconcile', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ release: releaseView({ state: 'succeeded' }), result: 'succeeded' }) }));
  await page.route('**/rd-api/api/releases/*/watch', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ release: releaseView({ state: 'anomaly', outcome: 'anomaly' }), outcome: 'anomaly', missingSystemIds: ['sys_1'] }) }));
  await page.route('**/rd-api/api/releases/*', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ release: releaseView() }) }));
  await page.route('**/rd-api/api/settings/connections', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ killSwitch: Boolean(options.killSwitch), model: { name: 'deepseek-v4', baseConfigured: true }, publisher: 'fake', runtime: 'fake' }) }));
  await page.route('**/rd-api/api/triggers', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ triggers: [] }) }));
  // 值守与提议（S2–S3）：读取失败即入口未接通，页面显示读取失败而不是旧数据。
  await page.route('**/rd-api/api/duties', (route) => options.dutiesFailed
    ? route.fulfill({ status: 500, body: JSON.stringify({ error: { message: '值守读取失败' } }) })
    : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ duties: [dutyView()] }) }));
  await page.route('**/rd-api/api/proposals', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ proposals: [proposalView()] }) }));
  await page.route('**/rd-api/api/triggers/*/state', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ trigger: dutyView({ state: 'paused' }) }) }));
  await page.route('**/rd-api/api/sessions/*/proposal/decision', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ proposal: proposalView({ state: 'done' }), session: { id: 'tsk_10', publicNumber: 'W-301' } }) }));
  await page.route('**/rd-api/api/pending', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], count: 0 }) }));
  await page.route('**/rd-api/api/memories*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ memories: [] }) }));
  await page.route('**/rd-api/api/audit*', (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ items: [{ id: 1, at: '2026-11-12T01:00:00.000Z', action: 'task.create', summary: '派活 W-214' }] }) }));
}
