import type { Page, Route } from '@playwright/test';
import { defaultGatePolicy } from '@starmeta-ai/contracts/rd/browser';
import { RecentStates, SessionActiveStates, SessionInboxStates } from '@starmeta-ai/contracts/rd';
import type { GatePolicy, SessionAttention, TaskState } from '@starmeta-ai/contracts/rd';
import type { Connections } from '../../src/studio/types';
import type { EmployeeView, Project, SessionCard, SessionView, TriggerView } from '../../src/v2/types';

/** Shared synthetic fixture for `rd-v2.spec.ts` (hidden v2 entry) and `rd-lite.spec.ts` (default entry). */
export const baseSha = 'a'.repeat(40), commitSha = 'b'.repeat(40), hash = `sha256:${'c'.repeat(64)}`;

export const employee: EmployeeView = {
  id: 'emp_1', name: '阿程', state: 'ready', templateId: 'backend-engineer', projectId: 'project_1', projectIds: ['project_1'],
  environmentId: 'env_local', version: 2, scopeText: '', caps: { edit_code: 'ready' }, setup: null, activeTaskCount: 1,
  defaultRunner: 'auto', color: '#7185b8', bio: '',
};
export const project: Project = { id: 'project_1', name: '示例项目', version: 1, baseBranch: 'main', commands: [], protectedPaths: ['.git/**'] };

export function session(): SessionView {
  return {
    task: { id: 'session_1', publicNumber: 'T-2001', title: '升级依赖并补充说明', kind: 'coding', state: 'waiting', waitReason: 'gate', version: 5,
      employeeId: employee.id, employeeName: employee.name, projectId: project.id, projectName: project.name, runId: 'run_1', planVersion: 1, planVersionId: 'plan_1',
      deliveryVersion: 0, location: 'local', goal: '【依赖】升级依赖并补充说明', branch: 'starmate/T-2001', baseSha, budget: { verifyFails: 0, maxVerifyFails: 3 } },
    plan: { id: 'plan_1', version: 1, status: 'published', planHash: hash, goal: '升级依赖', stages: [{ name: '编码', detail: '按计划修改' }], acceptance: ['依赖升级'], allowedPaths: ['src/**', 'package.json'], forbidden: ['部署'], delivery: 'diff' },
    allowedActions: ['cancel', 'message', 'decide_gate'], questions: [], answers: [], timeline: [{ eventId: 1, type: 'plan.published', summary: '计划已公示，按计划执行', at: '2026-11-09T10:00:00.000Z' }],
    evidence: null, mr: null, deliveries: [], pending: { type: 'gate', title: '需要你确认' },
    session: { autonomyPolicy: 'v2_publish', sourceKind: 'web', sourceRef: {}, runnerPref: 'auto', parentId: null, rootId: 'session_1',
      plan: { status: 'published', extras: { riskyActions: [{ ruleId: 'dependency_change', detail: '升级依赖' }], assumptions: ['测试命令可用'] }, authorization: null },
      gates: [{ id: 'gate_1', sessionId: 'session_1', ruleId: 'dependency_change', epoch: 1, planHash: hash, actionDigest: hash,
        action: { kind: 'write_paths', paths: ['package.json'] }, summary: { ruleIds: ['dependency_change'], what: '变更依赖', why: 'matched rule', scope: ['package.json'], consequence: '未批准前不会执行该操作' },
        state: 'pending', decisionNote: null, decidedBy: null, decidedVia: null, createdAt: '2026-11-09T10:00:00.000Z', decidedAt: null }],
      checkpoints: [{ sessionId: 'session_1', runId: 'run_1', epoch: 1, seq: 1, kind: 'plan_published', headSha: null, workspaceDigest: hash, planHash: hash, stageIndex: 0, createdAt: '2026-11-09T10:00:00.000Z' }],
    },
  };
}

export function review(view: SessionView) {
  view.task.state = 'review'; view.task.waitReason = 'review'; view.task.deliveryVersion = 1; view.allowedActions = ['cancel', 'message', 'accept', 'reject'];
  view.session.gates[0]!.state = 'approved';
  const codingArtifacts = { baseSha, commitSha, status: 'available' as const, files: [{ path: 'package.json', additions: 1, deletions: 0, binary: false }],
    filesTruncated: false, totals: { files: 1, additions: 1, deletions: 0, binaryFiles: 0 },
    patch: { status: 'available' as const, text: 'diff --git a/package.json b/package.json\n+  "example": "1.0.0"\n', truncated: false, redacted: false } };
  const evidence = { baseSha, commitSha, passed: true, rangeCheck: 'pass', replayCmd: 'node test.mjs', tests: [{ cmd: 'node test.mjs', exitCode: 0, passed: 1, failed: 0, unknown: 0, status: 'pass' }],
    checks: [{ text: '人工核对依赖语义', result: 'unverified', basis: '需要人工检查' }] };
  view.evidence = evidence; view.deliveries = [{ version: 1, kind: 'coding', status: 'submitted', baseSha, evidence, codingArtifacts, mr: null }];
}

export interface Call { path: string; method: string; body: Record<string, unknown>; key?: string }
export interface FixtureOptions {
  customize?: (view: SessionView) => void;
  detailFailure?: boolean;
  /** Merge one project override (v2 spec) or provide an explicit project list (lite spec). */
  project?: Partial<Project>;
  projects?: Project[];
  projectFailure?: boolean;
  /** X3: explicit `GET /api/employees` list. Defaults to ready employees so existing tests can dispatch. */
  employees?: EmployeeView[];
  /** X8: server-computed `attention` summary for the main session card (absent by default). */
  attention?: SessionAttention;
  extraCards?: SessionCard[];
  onMutation?: (route: Route, call: Call, view: SessionView) => Promise<boolean>;
  connections?: Partial<Connections>;
  killSwitch?: boolean;
}

const stateIn = (states: TaskState[], card: { state: TaskState }) => states.includes(card.state);

export async function fixture(page: Page, options: FixtureOptions = {}) {
  const view = session(); options.customize?.(view);
  const currentProject = { ...project, ...options.project };
  const calls: Call[] = [];
  const triggers: TriggerView[] = [];
  let policy = defaultGatePolicy();
  let killSwitch = options.killSwitch ?? false;
  const projectList = () => options.projects ? [...options.projects] : [currentProject];
  const card = (): SessionCard => ({ ...view.task, autonomyPolicy: 'v2_publish', sourceKind: view.session.sourceKind,
    sourceRef: view.session.sourceRef, triggerName: view.session.triggerName, trial: view.session.trial,
    runnerPref: 'auto', runner: view.session.runner, parentId: view.session.parentId, queueReason: view.session.queueReason ?? null,
    ...(options.attention ? { attention: options.attention } : {}),
    employee: { id: employee.id, name: employee.name, color: employee.color } });
  await page.route('**/rd-api/api/**', async (route) => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/rd-api', '');
    const ok = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (request.method() !== 'GET') {
      const call: Call = { path, method: request.method(), body: request.postData() ? request.postDataJSON() as Record<string, unknown> : {}, key: request.headers()['idempotency-key'] };
      calls.push(call);
      if (await options.onMutation?.(route, call, view)) return;
      if (path === '/api/sessions') return ok({ task: view.task, assignment: { employeeId: 'emp_1', via: 'auto', reassignedFrom: 'emp_2', reassignReason: 'not_bound' } }, 202);
      if (path === '/api/employees') return ok({ employee }, 201);
      if (path === '/api/settings/gate-policy') { policy = call.body as GatePolicy; return ok(policy); }
      if (path === '/api/settings/kill-switch') { killSwitch = Boolean(call.body.enabled); return ok({ killSwitch }); }
      if (/^\/api\/projects\/[^/]+\/config$/.test(path)) {
        const target = projectList().find((item) => item.id === decodeURIComponent(path.split('/')[3] ?? '')) ?? currentProject;
        if (typeof call.body.baseBranch === 'string') target.baseBranch = call.body.baseBranch;
        if (Array.isArray(call.body.commands)) target.commands = call.body.commands as Project['commands'];
        target.version += 1;
        return ok({ projects: projectList() });
      }
      if (path === '/api/triggers') {
        const rule: TriggerView = {
          id: `trigger_${triggers.length + 1}`, name: String(call.body.name), spec: call.body.spec as TriggerView['spec'],
          kind: (call.body.spec as TriggerView['spec']).kind, taskKind: call.body.taskKind as TriggerView['taskKind'], employeeId: employee.id,
          employee: { id: employee.id, name: employee.name, color: employee.color }, projectId: project.id, project: { id: project.id, name: project.name },
          goalTemplate: String(call.body.goalTemplate), runnerPref: 'auto', budget: call.body.budget as TriggerView['budget'],
          dailyLimit: Number(call.body.dailyLimit), maxConcurrency: Number(call.body.maxConcurrency), consecutiveFailureLimit: 3,
          state: 'draft', stateReason: null, nextRunAt: null, nextRunPreview: null, consecutiveFailures: 0, version: 1, todayCount: 0, lastRun: null, runs: [],
        };
        triggers.push(rule); return ok({ trigger: rule, ...(rule.kind === 'api' ? { apiToken: 'synthetic-once-token' } : {}) }, 201);
      }
      if (/^\/api\/triggers\/[^/]+\/state$/.test(path)) {
        const rule = triggers.find((item) => path.includes(item.id))!;
        rule.state = call.body.event === 'enable' || call.body.event === 'resume' ? 'enabled' : call.body.event === 'start_trial' ? 'trial' : call.body.event === 'pause' ? 'paused' : 'disabled';
        rule.version++; return ok({ trigger: rule });
      }
      return ok(view);
    }
    if (path === '/api/settings/connections') return ok({ productName: '星伴', runtime: 'fake', killSwitch, gitlab: { mode: 'fake', configured: false, tokenPresent: false, probe: 'fake' }, reserved: {}, environment: { id: 'env_local', status: 'ready' }, modelProxy: { configured: true, mode: 'proxy', name: 'synthetic-model', apiKeyPresent: true }, ...options.connections });
    if (path === '/api/runners') return ok({ local: { available: true, freeSlots: 2, capacity: 3, running: 1, label: '本地' },
      cloud: { available: true, freeSlots: 3, label: '模拟云端（开发）', simulated: true } });
    if (path === '/api/settings/gate-policy') return ok(policy);
    if (path === '/api/settings/inbound') return ok({ gitlab: { enabled: false, secretConfigured: false },
      wps: { enabled: false, secretConfigured: false, ownerUserIds: [], botName: '星伴', chatProjects: {} } });
    if (path === '/api/memories') return ok({ memories: [] });
    if (['/api/skills/catalog', '/api/skills/installed', '/api/skills/local'].includes(path)) return ok({ skills: [] });
    if (path === '/api/triggers') return ok({ triggers });
    if (path.startsWith('/api/triggers/')) return ok({ trigger: triggers.find((item) => path.endsWith(item.id)) });
    if (path === '/api/audit') return ok({ items: [] });
    if (path === '/api/employees') return ok({ employees: options.employees ?? [employee, { ...employee, id: 'emp_2', name: '阿审', projectIds: [] }] });
    if (path === '/api/employees/emp_1') return ok({ employee });
    if (path === '/api/projects') return options.projectFailure ? ok({ error: { message: '项目不可用' } }, 500) : ok({ projects: projectList() });
    if (path === '/api/templates') return ok({ templates: [{ id: 'backend-engineer', name: '后端工程师', version: '1.0.0' }] });
    if (path === '/api/sessions') {
      const selected = url.searchParams.get('view');
      const states = selected === 'inbox' ? SessionInboxStates : selected === 'active' ? SessionActiveStates : RecentStates;
      // The main card keeps the historical view membership the v2 regression assertions were written against.
      const belongs = !options.detailFailure && (selected === 'inbox' && ['waiting', 'review', 'failed'].includes(view.task.state)
        || selected === 'active' && ['queued', 'running', 'verifying', 'understanding'].includes(view.task.state)
        || selected === 'recent' && view.task.state === 'done');
      const known = new Set<string>([...SessionInboxStates, ...SessionActiveStates, ...RecentStates]);
      // Unknown states are defensive UI data only; deliver them through every view so the
      // client can prove it shows "状态未知" instead of guessing.
      const others = (options.extraCards ?? []).filter((item) => stateIn(states, item) || !known.has(item.state));
      return ok({ view: selected, tasks: [...(belongs ? [card()] : []), ...others] });
    }
    if (path.endsWith('/stream')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': synthetic\n\n' });
    if (path === '/api/sessions/session_1' || path === '/api/sessions/T-2001') return options.detailFailure ? ok({ error: { message: '服务器不可用' } }, 500) : ok(view);
    const detail = /^\/api\/sessions\/([^/]+)$/.exec(path);
    if (detail?.[1]) {
      const ref = decodeURIComponent(detail[1]);
      const extra = (options.extraCards ?? []).find((item) => item.id === ref || item.publicNumber === ref);
      if (extra) return ok({
        ...view,
        task: { ...view.task, id: extra.id, publicNumber: extra.publicNumber, title: extra.title, state: extra.state, waitReason: extra.waitReason, kind: extra.kind ?? view.task.kind, queueReason: extra.queueReason ?? null },
        timeline: [], questions: [], allowedActions: [],
        session: { ...view.session, gates: [], checkpoints: [], children: [], parent: null, queueReason: extra.queueReason ?? null },
      });
    }
    return ok({ error: { message: `unexpected ${path}` } }, 404);
  });
  return { view, calls, triggers, currentProject, projectList };
}

/** Build an extra sidebar card for status-group and filtering tests. */
export function extraCard(title: string, state: TaskState, overrides: Partial<SessionCard> = {}): SessionCard {
  const base = session().task;
  return {
    ...base, id: `session_${title.replace(/[^a-z0-9]/gi, '_')}`, publicNumber: `T-${Math.floor(Math.random() * 9000) + 1000}`, title,
    state, waitReason: state === 'waiting' ? 'gate' : null, autonomyPolicy: 'v2_publish', sourceKind: 'web', sourceRef: {},
    runnerPref: 'auto', employee: { id: employee.id, name: employee.name, color: employee.color }, ...overrides,
  };
}
