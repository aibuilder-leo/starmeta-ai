import { LocalMemoryListQuery, SkillDecision, type MetricsView, type PersonalAvailability } from '@starmeta-ai/contracts/rd';
import { employeeRoleCatalog } from './agent-config';
import { registerGroups } from './chat/groups';
import { recordDeliverySignal } from './chat/meeting-receipts';
import { registerMeetings } from './chat/meetings';
import type { PersonalAgent } from './personal/agent';
import { registerPersonalAgent } from './personal/http';
import type { GlobalDiscovery } from './discovery/agent';
import type { GoalService } from './goals/service';
import { registerGoals } from './goals/http';
import { discoveryActor, registerDiscovery } from './discovery/http';
import { registerConnectors } from './connectors/http';
import type { ConnectorIntake } from './connectors/intake';
import { registerIntake, intakeAvailability } from './intake/http';
import type { ProjectIntake } from './intake/service';
import type { ProjectExplorations } from './exploration/agent';
import { registerExplorations, explorationAvailability } from './exploration/http';
import { DesktopCommand } from '@starmeta-ai/contracts/rd';
import type { ReadOnlyRounds } from './chat/discussion';
import type { WpsGroupBridge } from './p1/wps-groups';
import type { MeetingNotes } from './chat/meeting-notes';
import { onboardingSession } from './chat/task-start';
import { registerChat } from './chat/http';
import { MinuteLimit, RateLimited } from './limits';
import { EvaluationBody } from './control-plane/employee-evaluations';
import type { ChatService } from './chat/service';
import type { DshChatRuntime } from './chat/runtime';
import { registerEmployeeModels } from './employee-model-http';
import { registerKstaff } from './kstaff-http';
import type { KstaffReporting } from './kstaff-schedule';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { projectSandboxLimit } from './control-plane/sandbox-budget';
import { computeMetrics } from './metrics';
import { readAuditPage } from './audit-page';
import {
  AnswersBody,
  AuditQuery,
  MetricsQuery,
  SessionListQuery,
  CreateEmployeeBody,
  CreateEmployeeV2Body,
  CreateEmployeeV3Body,
  EmployeeProjectChange,
  requestHash,
  OnboardingRequest,
  UpdateEmployeeSkillsBody,
  CreateSessionBody,
  CreateTriggerBody,
  FireTriggerBody,
  GateDecisionBody,
  GatePolicy,
  CreateTaskBody,
  DecisionBody,
  GitlabConnectionBody,
  KillSwitchBody,
  MessageBody,
  TaskNoteBody,
  RdError,
  ResumeBody,
  RetryBody,
  SavePlanBody,
  ChangeWorkKindBody,
  StartBody,
  StopBody,
  RotateTriggerTokenBody, TriggerStateBody,
  UpdateTriggerBody,
  EmployeeStateBody,
  ErrorCodes,
  UpdateEmployeeConfigurationBody,
  UpdateEnvironmentBody,
  CreateProjectBody,
  UpdateProjectBody,
  UpdateProjectCloudBody,
  UpdateProjectRetrospectiveBody,
  UpdateProjectKnowledgeBody,
  SetSessionRunnerBody,
  SetTeamBody, TeamTimelineQuery,
  RecoverSessionBody,
  CreateMemoryBody,
  CorrectMemoryBody,
  ForgetMemoryBody,
  RestoreMemoryBody,
  ConfirmMemoryBody,
  InstallSkillBody,
  WpsAction,
  WpsMessage,
  WpsSettings,
  ReconcilePublishBody,
  DeployTarget,
  ProposalDecisionBody,
} from '@starmeta-ai/contracts/rd';
import { statusOf, type ControlPlane } from './control-plane';
import { readEmployeeAccess } from './employee-access';
import { secretMatches } from './gitlab-inbound';
import { verifyGithubSignature } from './github-inbound';
import { registerRepositoryRoutes, repositoryCallback } from './repositories/http';
import { applyCard, cardEnabled, cardRoute, signedCard } from './p1/wps-cards';
import { registerGithubMentions, receiveMention } from './p1/github-mentions';
import { receiveGithubSource } from './repositories/github-source';
import type { RepositoryConnections } from './repositories/connections';
import type { TaskCards } from './chat/task-cards';
import { registerTaskCards } from './chat/task-card-http';
import { P1Http, sendP1Error, type P1HttpOptions } from './p1/http';
import { WebCheckCommand } from '@starmeta-ai/contracts/rd';
import type { WebChecks } from './web-check/service';
import type { DesktopPilot } from './desktop/pilot';
import { corsOriginAllowed } from './startup-guard';
import { readPersonalBudget, updatePersonalBudget, readTaskBudget, updateTaskBudget } from './work-budget';
import { NotificationPrefs, readNotificationPrefs, writeNotificationPrefs } from './notification-prefs';
import { errorSummary, log } from './log';

export interface Readiness { ok: boolean; checks: Record<string, { ok: boolean; detail?: string }> }

export function formatSse(events: Array<{ id: number; type: string; payload: unknown }>, snapshot?: unknown): string {
  let body = '';
  if (snapshot) body += `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
  for (const event of events) {
    body += `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`;
  }
  return body;
}

/** v3 系统登记请求体：URL 的 https 与 monitor/log 只读确认由控制面契约校验。 */
const ProjectSystemBody = z.object({
  kind: z.enum(['monitor', 'log', 'pipeline']),
  name: z.string().min(1).max(60),
  url: z.string().min(1).max(2000),
  environment: z.string().max(40),
  accountLabel: z.string().max(80),
  howTo: z.string().max(1000),
  readOnlyConfirmed: z.boolean(),
}).strict();
const ProjectSystemUpdateBody = ProjectSystemBody.partial().extend({ expectedVersion: z.number().int().positive() }).strict();
const VersionBody = z.object({ expectedVersion: z.number().int().positive() }).strict();
const ArchiveBody = VersionBody;
const DeleteTaskBody = VersionBody.extend({ confirm: z.literal(true) }).strict();
/** 分析报告转开发：目标文本缺省由平台模板生成（结论 + 建议）。 */
const DeriveSessionBody = z.object({
  requestId: z.string().min(1),
  employeeId: z.string().min(1).optional(),
  goal: z.string().min(1).max(4000).optional(),
}).strict();

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export interface HttpOptions {
  /** 生产单容器托管构建后的 `apps/web/dist` 静态产物；缺省不托管静态文件。 */
  staticDir?: string;
  /** 仅当显式置 true 时才读取受信任反向代理注入的 `x-forwarded-user` 操作人标识。 */
  trustProxyUser?: boolean;
  /** 非企业模式下额外允许跨源调用的来源；回环来源始终允许。 */
  allowedOrigins?: readonly string[];
  /** 就绪探针：数据库可读、启动完成、调度器在近期成功运行。缺省只检查进程存活。 */
  readiness?: () => Readiness;
  operationsMetrics?: (days: number) => MetricsView['operations'];
  p1?: P1HttpOptions;
  chat?: ChatService;
  modelProbe?: Pick<DshChatRuntime, 'probeModel'>;
  kstaff?: KstaffReporting;
  discussion?: ReadOnlyRounds;
  webChecks?: WebChecks;
  desktop?: DesktopPilot;
  wpsGroups?: Pick<WpsGroupBridge, 'source'>;
  meetingNotes?: MeetingNotes;
  personal?: PersonalAgent;
  discovery?: GlobalDiscovery;
  goals?: GoalService;
  explorations?: ProjectExplorations;
  connectorIntake?:ConnectorIntake;
  intake?: ReadonlyMap<string,ProjectIntake>;
  cards?: TaskCards;
  repositories?: RepositoryConnections;
}

export function buildHttp(cp: ControlPlane, authToken: string, options: HttpOptions = {}): FastifyInstance {
  const p1 = options.p1 ? new P1Http(options.p1, options.chat) : undefined;
  const basePath = options.p1?.auth.basePath ?? '';
  const staticRoot = options.staticDir && existsSync(options.staticDir) ? resolve(options.staticDir) : null;
  const app = Fastify({
    logger: false,
    rewriteUrl(req) {
      const raw = req.url ?? '/';
      const url = basePath && raw.startsWith(basePath + '/') ? raw.slice(basePath.length) : raw;
      return url.startsWith('/rd-api/') ? url.slice('/rd-api'.length) : url;
    },
  });
  app.addHook('onRequest', async (req, reply) => {
    // Ingress forwards the original path. Only kubelet probes stay at the host root.
    if (basePath) {
      const path = req.originalUrl.split('?', 1)[0];
      if (path === basePath && (req.method === 'GET' || req.method === 'HEAD')) {
        return reply.redirect(basePath + '/' + req.originalUrl.slice(basePath.length), 308);
      }
      if (path !== '/healthz' && path !== '/readyz' && !path?.startsWith(basePath + '/')) {
        return reply.code(404).send({ error: { code: 'not_found', message: '未找到路由' } });
      }
    }
    reply.header('X-Starmate-API', '1');
    if (p1) reply.header('Cache-Control', 'private, no-store');
    if (!p1 && corsOriginAllowed(req.headers.origin, options.allowedOrigins ?? [])) {
      reply.header('Access-Control-Allow-Origin', req.headers.origin).header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key, Last-Event-ID, X-Forwarded-User');
      reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    }
    if (req.method === 'OPTIONS') return reply.code(204).send();
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (pathname === '/healthz' || pathname === '/readyz') return;
    if (staticRoot && req.method === 'GET' && !pathname.startsWith('/api/') && !pathname.startsWith('/hooks/') && !pathname.startsWith('/internal/')) {
      return;
    }
    if (req.method === 'POST' && (req.routeOptions.url === '/hooks/wps' || req.routeOptions.url === '/hooks/wps/action')) {
      if (p1) return reply.code(404).send({ error: { code: 'not_found', message: '未连接' } });
      if (!process.env.STARMATE_WPS_SIGNING_SECRET || !cp.wpsSettings().enabled) return reply.code(404).send({ error: { code: 'not_found', message: '未连接' } });
      return;
    }
    const route = req.routeOptions.url;
    if (req.method === 'POST' && route === cardRoute) {
      if (!options.p1?.integrations || options.p1.preview || !cardEnabled()) return reply.code(404).send({error:{ code:'not_found' }});
      return;
    }
    if (req.method === 'GET' && route === repositoryCallback && !p1 && options.repositories?.local) return;
    if (req.method === 'POST' && (route === '/hooks/github' || route === '/api/inbound/github')) {
      if (p1 && !options.repositories) return reply.code(404).send({ error: { code: 'not_found', message: '未连接' } });
      return;
    }
    if (req.method === 'POST' && (route === '/api/v1/inbound/:triggerId' || route === '/hooks/gitlab' || route === '/api/inbound/gitlab')) {
      if (p1) return reply.code(404).send({ error: { code: 'not_found', message: '未连接' } });
      return;
    }
    if (p1) {
      p1.authorize(req);
      return;
    }
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (token !== authToken) {
      return reply.code(401).send({ error: { code: 'unauthorized_action', message: '需要本地开发会话' } });
    }
    if (options.trustProxyUser) {
      const rawActor = req.headers['x-forwarded-user'] ?? req.headers['x-auth-request-email'];
      const actor = (Array.isArray(rawActor) ? rawActor[0] : rawActor)?.trim() ?? '';
      if (/^[A-Za-z0-9._@-]{1,120}$/.test(actor)) reply.header('X-Starmate-Actor', actor);
    }
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url;
    if (route === '/healthz' || route === '/readyz') return;
    const fields = { method: req.method, route: route ?? 'unmatched', status: reply.statusCode, ms: Math.round(reply.elapsedTime) };
    if (reply.statusCode >= 500) log.error('http_request', fields);
    else if (reply.statusCode >= 400 || (req.method !== 'GET' && req.method !== 'HEAD')) log.info('http_request', fields);
    else log.debug('http_request', fields);
  });
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof RateLimited) return reply.header('Retry-After', String(error.retryAfter)).code(429)
      .send({ error: { code: 'rate_limited', message: error.message } });
    if (options.p1 && sendP1Error(error, reply, options.p1.auth)) return;
    if (p1 && error instanceof z.ZodError) return reply.code(400).send({ error: { code: 'validation', message: '请求格式无效' } });
    if (p1 && error instanceof RdError && (error.code === ErrorCodes.forbidden || error.code === ErrorCodes.auth_required)) {
      return reply.code(error.code === ErrorCodes.auth_required ? 401 : 403).send({ error: { code: error.code, message: error.message } });
    }
    // Raw runtime/provider errors can contain private content; return only mapped codes.
    const mapped = statusOf(error);
    if (mapped.status >= 500) log.error('http_unhandled_error', { route: req.routeOptions.url ?? 'unmatched', error: errorSummary(error) });
    return reply.code(mapped.status).send(mapped.body);
  });

  const idem = (header: string | string[] | undefined) => (Array.isArray(header) ? header[0] : header);

  p1?.register(app);
  if (options.personal && !options.p1?.preview) registerPersonalAgent(app, options.personal, p1);
  if (options.discovery && !options.p1?.preview) registerDiscovery(app, options.discovery, p1, options.cards, options.goals);
  if (options.goals && !options.p1?.preview) registerGoals(app, options.goals, p1);
  if (options.intake && !options.p1?.preview) registerIntake(app,options.intake,p1);
  if (options.explorations && !options.p1?.preview) registerExplorations(app, options.explorations, p1);
  registerEmployeeModels(app, cp, p1, options.modelProbe);
  if(p1 && options.repositories && options.connectorIntake && !options.p1?.preview) registerConnectors(app,cp,p1,options.repositories,options.connectorIntake);
  if (options.repositories && !options.p1?.preview) registerRepositoryRoutes(app, cp, options.repositories, p1);
  if (options.discussion && !options.p1?.preview) {
    registerGroups(app, cp, options.discussion, p1, options.wpsGroups);
    if (options.meetingNotes) registerMeetings(app, cp.store, options.discussion, options.meetingNotes, p1, options.personal);
  }
  const employeeAccess = (req: FastifyRequest, id: string) => {
    const viewer = p1?.employeeViewer(req);
    if (p1 && !viewer) return undefined;
    return readEmployeeAccess(cp.store, id, viewer?.userId ?? 'local', p1?.projectScope(req) ?? [], viewer?.isAdmin ?? false);
  };
  if (!options.p1?.preview) registerKstaff(app, cp.store, p1, options.kstaff);
  const workScope = (req: FastifyRequest, id: string) => {
    if (!p1) return undefined;
    const access = employeeAccess(req, id);
    if (!access) throw new RdError(ErrorCodes.not_found, '员工不存在');
    return access.projectReadiness.filter(item => item.status !== 'suspended').map(item => item.projectId);
  };
  if (options.chat) registerChat(app, options.chat, (req) => p1?.chatIdentity(req) ?? { owner: 'local', active: () => true }, undefined,
    (req, projectId) => p1 ? p1.projectScope(req).includes(projectId) : Boolean(cp.store.getProject(projectId)),
    (req, employeeId) => employeeAccess(req, employeeId)?.canChat === true,
    (employeeId, chatId) => cp.store.audit('private_chat.created', chatId, { employeeId }), options.p1?.preview ? undefined : options.cards,
    (req,projectId,source)=>{
      const report=options.discovery?.currentReport(discoveryActor(req,p1));
      const idea=report?.ideas.find(i=>i.id===source.ideaId);
      return report?.id===source.reportId && !!idea && (!idea.decision || idea.decision.verdict==='adopt') &&
        report.signals.some(s=>s.projectId===projectId && idea.evidence.includes(s.id));
    });
  const mentions = p1 && !options.p1?.preview && options.repositories && process.env.STARMATE_GITHUB_MENTIONS === '1';
  if (mentions) registerGithubMentions(app, cp, p1!, options.repositories!);
  if (options.cards && !options.p1?.preview) registerTaskCards(app, options.cards, cp, p1);
  if (!options.p1?.preview) app.post('/api/sessions/:id/design-handoff/retry', async req => {
    const task = cp.store.mustTaskByRef((req.params as { id: string }).id);
    const actor = p1?.cardDispatcher(req, task.project_id) ?? { kind: 'local' as const };
    return cp.designHandoffs.retry(task, actor);
  });
  app.get('/healthz', async () => ({ ok: true, service: 'starmate-server' }));
  app.get('/readyz', async (_req, reply) => {
    const value = options.readiness?.() ?? { ok: true, checks: {} };
    return reply.code(value.ok ? 200 : 503).header('Cache-Control', 'no-store').send({ service: 'starmate-server', ...value });
  });
  if (!p1) app.get('/api/employee-templates', async () => ({ templates: await employeeRoleCatalog() }));
  app.get('/api/templates', async () => cp.listTemplates());
  app.get('/api/me/budget', async req => readPersonalBudget(cp.store, p1?.budgetCaller(req).subjectId, cp.workTimeoutMs));
  app.put('/api/me/budget', async req => updatePersonalBudget(cp.store, p1?.budgetCaller(req).subjectId, req.body, cp.workTimeoutMs));
  app.get('/api/sessions/:id/budget', async req => {
    const { id } = req.params as { id: string };
    p1?.budgetCaller(req, id);
    return readTaskBudget(cp.store, id, cp.workTimeoutMs);
  });
  app.put('/api/sessions/:id/budget', async req => {
    const { id } = req.params as { id: string };
    return updateTaskBudget(cp.store, id, req.body, cp.workTimeoutMs, p1?.budgetCaller(req, id));
  });
  const prefsKey = (req: FastifyRequest) => p1 ? p1.userKey(req) : 'local';
  app.get('/api/me/notification-prefs', async (req) => ({ prefs: readNotificationPrefs(cp.store.database, prefsKey(req)) }));
  app.put('/api/me/notification-prefs', async (req) => {
    const parsed = NotificationPrefs.safeParse(req.body);
    if (!parsed.success) throw new RdError(ErrorCodes.validation, '通知偏好格式无效');
    return { prefs: writeNotificationPrefs(cp.store.database, prefsKey(req), parsed.data) };
  });
  if (p1) app.get('/api/users', async (req) => p1.users(req, cp));
  app.get('/api/projects', async (req) => cp.listProjects(p1?.projectScope(req)));
  app.post('/api/projects', async (req, reply) => {
    if (p1) {
      const result = p1.createProject(req, cp);
      return reply.code(result.status).send(result.body);
    }
    return send(reply, cp.createProject(parse(CreateProjectBody, req.body), idem(req.headers['idempotency-key'])));
  });
  app.get('/api/environments', async () => cp.listEnvironments());
  app.post('/api/environments/:id/config', async (req, reply) => send(reply, cp.updateEnvironment((req.params as { id: string }).id, parse(UpdateEnvironmentBody, req.body), idem(req.headers['idempotency-key']))));
  const webChecks = options.webChecks;
  if (webChecks && !options.p1?.preview) {
    const route = '/api/projects/:id/web-check';
    const owner = (req: FastifyRequest) => {
      const { id } = req.params as { id: string };
      return p1 ? p1.webCheckOwner(req, id) : { projectId: id, user: 'local', issuer: '', requireOwner() {} };
    };
    app.get(route, async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return webChecks.view(owner(req), parse(z.object({ run: z.uuid().optional() }), req.query).run);
    });
    app.post(route, async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return webChecks.command(owner(req), parse(WebCheckCommand, req.body));
    });
    app.get(route + '/evidence/:hash', async (req, reply) => {
      const bytes = webChecks.evidence(owner(req), (req.params as { hash: string }).hash);
      reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
      if (bytes[0] === 255 && bytes[1] === 216) return reply.type('image/jpeg').send(bytes);
      return reply.header('Content-Disposition', 'attachment; filename="candidate.patch"').type('application/octet-stream').send(bytes);
    });
  }
  // This pilot uses a dedicated, authenticated local operator, never a shared
  // tenant, reverse proxy or public file URL. Image access uses normal auth.
  const desktop = options.desktop;
  if (desktop && !p1) {
    app.get('/api/projects/:id/desktop', async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return desktop.view((req.params as { id: string }).id);
    });
    app.post('/api/projects/:id/desktop', async req =>
      desktop.command((req.params as { id: string }).id, parse(DesktopCommand, req.body)));
    app.get('/api/projects/:id/desktop/images/:hash', async (req, reply) => {
      const { id, hash } = req.params as { id: string; hash: string };
      const bytes = await desktop.image(id, hash);
      return reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').type('image/png').send(bytes);
    });
  }
  app.post('/api/projects/:id/config', async (req, reply) => {
    const { id } = req.params as { id: string };
    return send(reply, cp.updateProject(id, parse(UpdateProjectBody, req.body),
      idem(req.headers['idempotency-key']), p1?.projectOwner(req, id)));
  });
  app.post('/api/projects/:id/cloud', async (req, reply) => {
    const { id } = req.params as { id: string };
    return send(reply, cp.updateProjectCloud(id, parse(UpdateProjectCloudBody, req.body),
      idem(req.headers['idempotency-key']), p1?.projectOwner(req, id)));
  });
  // F4：交付后复盘开关。企业模式下只允许项目负责人（manage_project）。
  app.post('/api/projects/:id/retrospective', async (req, reply) => {
    const { id } = req.params as { id: string };
    return send(reply, cp.updateProjectRetrospective(id, parse(UpdateProjectRetrospectiveBody, req.body),
      idem(req.headers['idempotency-key']), p1?.projectOwner(req, id)));
  });
  // v3 系统登记（技术方案第 8 章）：监控 / 日志必须只读确认，URL 必须 https，同项目名称唯一。
  app.get('/api/projects/:id/systems', async (req) => {
    const { id } = req.params as { id: string };
    p1?.requireProjectRead(req, id);
    return cp.listProjectSystems(id);
  });
  app.post('/api/projects/:id/systems', async (req, reply) => send(reply,
    cp.createProjectSystem((req.params as { id: string }).id, parse(ProjectSystemBody, req.body), idem(req.headers['idempotency-key']))));
  app.put('/api/projects/:id/systems/:sid', async (req, reply) => {
    const { id, sid } = req.params as { id: string; sid: string };
    return send(reply, cp.updateProjectSystem(id, sid, parse(ProjectSystemUpdateBody, req.body), idem(req.headers['idempotency-key'])));
  });
  app.delete('/api/projects/:id/systems/:sid', async (req, reply) => {
    const { id, sid } = req.params as { id: string; sid: string };
    return send(reply, cp.deleteProjectSystem(id, sid, parse(VersionBody, req.body), idem(req.headers['idempotency-key'])));
  });
  app.post('/api/projects/:id/systems/:sid/login', async (req) => {
    const { id, sid } = req.params as { id: string; sid: string };
    return cp.systemLoginSession(id, sid);
  });
  app.get('/api/projects/:id/systems/:sid/login-state', async (req) => {
    const { id, sid } = req.params as { id: string; sid: string };
    const query = z.object({ employeeId: z.string().min(1) }).strict().parse(req.query);
    return cp.systemLoginState(id, sid, query.employeeId);
  });
  // K1 只读知识库：项目绑定（不接收凭证，凭证只在服务端环境变量）。
  app.post('/api/projects/:id/knowledge', async (req, reply) => {
    const { id } = req.params as { id: string };
    const owner = p1?.projectOwner(req, id);
    return send(reply, cp.updateProjectKnowledge(id, parse(UpdateProjectKnowledgeBody, req.body),
      idem(req.headers['idempotency-key']), owner));
  });
  app.get('/api/runners', async () => cp.listRunners());
  app.get('/api/memories', async (req) => cp.listMemories(parse(LocalMemoryListQuery, req.query)));
  app.get('/api/memories/export', async (req, reply) => {
    const query = z.object({ scope: z.string().optional(), scopeRef: z.string().optional(), format: z.enum(['json', 'md']).optional() }).parse(req.query);
    const output = cp.exportMemories(query);
    return reply.header('Content-Type', output.contentType).header('Content-Disposition', `attachment; filename="memories.${query.format === 'md' ? 'md' : 'json'}"`).send(output.content);
  });
  app.get('/api/memories/:id', async (req) => cp.getMemory((req.params as { id: string }).id));
  app.post('/api/memories', async (req, reply) => send(reply, cp.createMemory(parse(CreateMemoryBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/memories/:id/correct', async (req, reply) => send(reply, cp.correctMemory((req.params as { id: string }).id, parse(CorrectMemoryBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/memories/:id/forget', async (req, reply) => send(reply, cp.changeMemory((req.params as { id: string }).id, parse(ForgetMemoryBody, req.body), 'forget', idem(req.headers['idempotency-key']))));
  app.post('/api/memories/:id/restore', async (req, reply) => send(reply, cp.changeMemory((req.params as { id: string }).id, parse(RestoreMemoryBody, req.body), 'restore', idem(req.headers['idempotency-key']))));
  app.post('/api/memories/:id/confirm', async (req, reply) => send(reply, cp.changeMemory((req.params as { id: string }).id, parse(ConfirmMemoryBody, req.body), 'confirm', idem(req.headers['idempotency-key']))));
  app.get('/api/skills/catalog', async () => cp.listSkillCatalog());
  app.get('/api/skills/installed', async () => cp.listInstalledSkills());
  app.get('/api/skills/local', async () => cp.listLocalSkills());
  app.post('/api/skills/install', async (req, reply) => send(reply, cp.installSkill(parse(InstallSkillBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/skills/installed/:id/remove', async (req, reply) => send(reply, cp.removeSkill((req.params as { id: string }).id, idem(req.headers['idempotency-key']))));
  app.post('/api/sessions/:id/package-skill', async (req, reply) => send(reply, cp.packageSkill((req.params as { id: string }).id, idem(req.headers['idempotency-key']))));
  app.post('/api/skills/local/:id', async (req, reply) => send(reply, cp.editLocalSkill((req.params as { id: string }).id,
    parse(z.object({ expectedVersion: z.number().int().positive(), title: z.string().min(1).max(120),
      summary: z.string().min(1).max(300), content: z.string().min(1).max(8000) }).strict(), req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/skills/local/:id/activate', async (req, reply) => send(reply, cp.activateLocalSkill((req.params as { id: string }).id,
    parse(ConfirmMemoryBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/employees/:id/config', async (req, reply) => send(reply, cp.updateEmployee((req.params as { id: string }).id, parse(UpdateEmployeeConfigurationBody, req.body), idem(req.headers['idempotency-key']))));
  app.get('/api/employees', async (req) => cp.listEmployees(p1?.projectScope(req), p1?.employeeViewer(req)));
  app.get('/api/employees/:id', async (req) => cp.getEmployee((req.params as { id: string }).id, p1?.projectScope(req), p1?.employeeViewer(req)));
  if (!options.p1?.preview) {
    app.route({ method: ['PUT', 'DELETE'], url: '/api/employees/:id/projects/:projectId', async handler(req, reply) {
      const { id, projectId } = req.params as { id: string; projectId: string };
      const { expectedVersion } = parse(EmployeeProjectChange, req.body);
      const add = req.method === 'PUT';
      const guard = () => {
        const caller = p1?.projectOwner(req, projectId);
        const access = employeeAccess(req, id);
        if (!access) throw new RdError(ErrorCodes.not_found, '员工不存在');
        if (add && access.ownership !== 'mine' && !(access.ownership === 'legacy' && access.canManage))
          throw new RdError(ErrorCodes.forbidden, '无权分配该员工');
        return caller;
      };
      const actor = p1?.employeeViewer(req)?.userId ?? 'local';
      return send(reply, cp.changeEmployeeProject({ id, projectId, expectedVersion, add, actor }, idem(req.headers['idempotency-key']), guard));
    } });
  }
  const evaluationLimit = new MinuteLimit(60);
  app.post('/api/employees/:id/evaluations', async (req, reply) => {
    const body = parse(EvaluationBody, req.body);
    // 企业模式只允许该项目负责人写入；本地模式由持有会话令牌的使用者写入。
    const caller = p1?.projectOwner(req, body.projectId);
    cp.store.mustProject(body.projectId);
    evaluationLimit.take(body.projectId);
    return send(reply, Promise.resolve(cp.recordEvaluation((req.params as { id: string }).id, body, caller ? `${caller.issuer}#${caller.subjectId}` : 'local')));
  });
  app.get('/api/employees/:id/stats', async (req) => {
    const { id } = req.params as { id: string };
    return cp.employeeStats(id, Number((req.query as { days?: string }).days ?? 30), workScope(req, id), Boolean(p1));
  });
  // 连接与权限：只读展示账号标识与状态，不接收凭证（PRD FR-3.11～3.13）。
  app.get('/api/employees/:id/connections', async (req) => {
    const { id } = req.params as { id: string };
    return cp.employeeConnections(id, workScope(req, id), Boolean(p1));
  });
  app.post('/api/employees', async (req, reply) => {
    if (p1) {
      const result = await p1.hire(req);
      return reply.code(result.status).send(result.body);
    }
    // v3 请求体带 `skills`（能力范围）；v2 用 projectIds，v1 用 projectId。
    const body = req.body && typeof req.body === 'object' && 'skills' in req.body ? parse(CreateEmployeeV3Body, req.body)
      : req.body && typeof req.body === 'object' && 'projectIds' in req.body ? parse(CreateEmployeeV2Body, req.body)
        : parse(CreateEmployeeBody, req.body);
    if ('skills' in body && body.templateId && body.templateId !== 'fullstack-engineer') {
      const role = (await employeeRoleCatalog()).find(item => item.id === body.templateId);
      if (!role || body.templateVersion !== role.revision || body.skills.some(skill => !role.skills.includes(skill))) {
        throw new RdError(ErrorCodes.validation, '请按当前岗位目录选择已登记的岗位、修订和能力');
      }
    }
    const result = await cp.createEmployee(body, idem(req.headers['idempotency-key']), 'skills' in body ? 'local' : undefined);
    return reply.code(result.status).send(result.body);
  });
  if (!p1) app.post('/api/employees/:id/onboarding', async (req,reply) => {
    const { projectId,requestId } = parse(OnboardingRequest,req.body);
    const employeeId = (req.params as { id:string }).id;
    const { body,source } = onboardingSession(projectId,employeeId,requestId,{kind:'local'});
    return send(reply,cp.createSession(body,idem(req.headers['idempotency-key']),source));
  });
  // 修改能力范围：生成新配置版本；收紧立即生效，放宽只影响新工作项（PRD FR-3.8）。
  if (!options.p1?.preview) {
    const owner = (req: FastifyRequest) => (project: string) => {
      if (!p1) return 'local';
      const caller = p1.projectOwner(req, project);
      if (!employeeAccess(req, (req.params as { id: string }).id)?.canManage)
        throw new RdError(ErrorCodes.forbidden, '无权管理这名员工');
      if (caller.kind !== 'user' || !p1.collaborationIdentity(req).active()) throw new RdError(ErrorCodes.forbidden, '需要项目负责人');
      return caller.subjectId;
    };
    app.get('/api/employees/:id/skill-proposals', async req => cp.privateSkills((req.params as { id: string }).id, owner(req)));
    app.post('/api/employees/:id/skill-proposals', async req => cp.privateSkills((req.params as { id: string }).id, owner(req), SkillDecision.parse(req.body)));
  }
  for (const action of ['skills', 'setup/retry']) app.post('/api/employees/:id/' + action, async (req, reply) => {
    const { id } = req.params as { id: string };
    const guard = () => {
      if (!p1) return;
      const access = employeeAccess(req, id);
      if (!access) throw new RdError(ErrorCodes.not_found, '员工不存在');
      if (!access.canManage) throw new RdError(ErrorCodes.forbidden, '无权管理这名员工');
    };
    guard();
    const raw = idem(req.headers['idempotency-key']);
    const key = p1 && raw ? 'p1.employee.' + requestHash([p1.userKey(req), action, raw]) : raw;
    const update = action === 'skills' ? parse(UpdateEmployeeSkillsBody, req.body) : undefined;
    if (p1 && update) {
      const employee = cp.store.mustEmployee(id);
      const template = (await employeeRoleCatalog()).find(role => role.id === employee.template_id);
      if (!template || update.skills.some(skill => !template.skills.includes(skill)))
        throw new RdError(ErrorCodes.forbidden, '所选能力超出当前岗位范围');
      guard();
    }
    const result = update ? await cp.updateEmployeeSkills(id, update, key, guard) : await cp.retrySetup(id, key);
    if (p1) {
      guard();
      return reply.code(result.status).send(await cp.getEmployee(id, p1.projectScope(req), p1.employeeViewer(req)));
    }
    return reply.code(result.status).send(result.body);
  });
  app.post('/api/employees/:id/state', async (req, reply) => {
    const body = parse(EmployeeStateBody, req.body);
    const { id } = req.params as { id: string };
    if (p1) {
      const changed = await p1.employeeState(req, cp, id, body);
      // 企业模式只返回按调用者项目范围裁剪的员工资料。
      if (changed.status >= 300) return reply.code(changed.status).send(changed.body);
      const scoped = await cp.getEmployee(id, p1.projectScope(req), p1.employeeViewer(req)).catch(() => undefined);
      const row = cp.store.mustEmployee(id);
      return reply.code(changed.status).send(scoped ?? { employee: { id: row.id, name: row.name, state: row.state, version: row.version } });
    }
    const result = await cp.setEmployeeState(id, body, idem(req.headers['idempotency-key']));
    return reply.code(result.status).send(result.body);
  });
  app.get('/api/tasks', async (req) => {
    const view = (req.query as { view?: string }).view;
    if (view !== 'inbox' && view !== 'active' && view !== 'recent') {
      throw new RdError(ErrorCodes.validation, 'view 必须是 inbox、active 或 recent');
    }
    return cp.listTasks(view, p1?.projectScope(req));
  });
  app.get('/api/pending', async () => cp.pending());
  app.get('/api/triggers', async () => cp.listTriggers());
  app.get('/api/triggers/:id', async (req) => cp.getTrigger((req.params as { id: string }).id));
  app.post('/api/triggers', async (req, reply) => send(reply, cp.createTrigger(parse(CreateTriggerBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/triggers/:id/config', async (req, reply) => send(reply, cp.updateTrigger((req.params as { id: string }).id, parse(UpdateTriggerBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/triggers/:id/state', async (req, reply) => send(reply, cp.setTriggerState((req.params as { id: string }).id, parse(TriggerStateBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/triggers/:id/token', async (req, reply) => send(reply, cp.rotateTriggerToken((req.params as { id: string }).id, parse(RotateTriggerTokenBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/v1/inbound/:triggerId', async (req, reply) => {
    const id = (req.params as { triggerId: string }).triggerId;
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!cp.verifyTriggerToken(id, token, authToken)) return reply.code(401).send({ error: { code: 'unauthorized_action', message: '规则令牌无效' } });
    return cp.fireTrigger(id, parse(FireTriggerBody, req.body));
  });
  // GitLab 事件入站（S2）：合成验签 → 事件去重 → 按规则映射 Issue 指派 / MR 创建 / 评论 / 流水线失败。
  const gitlabInbound = async (req: FastifyRequest, reply: FastifyReply) => {
    const secret = process.env.STARMATE_GITLAB_WEBHOOK_SECRET ?? '';
    if (!secret || cp.store.getSetting('inbound.gitlab.enabled') !== true) return reply.code(404).send({ error: { code: 'not_found', message: '未连接' } });
    const supplied = typeof req.headers['x-gitlab-token'] === 'string' ? req.headers['x-gitlab-token'] : '';
    if (!supplied || !secretMatches(supplied, secret)) return reply.code(401).send({ error: { code: 'unauthorized_action', message: '回调认证失败' } });
    const uuid = req.headers['x-gitlab-event-uuid'];
    if (typeof uuid !== 'string' || !uuid.trim() || uuid.length > 200) return reply.code(400).send({ error: { code: 'validation', message: '缺少有效事件 ID' } });
    const event = typeof req.headers['x-gitlab-event'] === 'string' ? req.headers['x-gitlab-event'] : '';
    return cp.ingestGitlabInbound(req.body, event, uuid);
  };
  app.post('/hooks/gitlab', gitlabInbound);
  app.post('/api/inbound/gitlab', gitlabInbound);
  app.register(async (hooks) => {
    hooks.removeContentTypeParser('application/json');
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    const githubInbound = async (req: FastifyRequest, reply: FastifyReply) => {
      const secret = process.env.STARMATE_GITHUB_WEBHOOK_SECRET ?? '';
      const legacy = !p1 && cp.store.getSetting('inbound.github.enabled') === true;
      if (!secret || (!options.repositories && !legacy)) return reply.code(404).send({ error: { code: 'not_found', message: '未连接' } });
      const signature = typeof req.headers['x-hub-signature-256'] === 'string' ? req.headers['x-hub-signature-256'] : '';
      if (!Buffer.isBuffer(req.body) || !verifyGithubSignature(req.body, signature, secret)) {
        return reply.code(401).send({ error: { code: 'unauthorized_action', message: '回调认证失败' } });
      }
      const deliveryId = req.headers['x-github-delivery'];
      if (typeof deliveryId !== 'string' || !deliveryId.trim() || deliveryId.length > 200) return reply.code(400).send({ error: { code: 'validation', message: '缺少有效事件 ID' } });
      const event = typeof req.headers['x-github-event'] === 'string' ? req.headers['x-github-event'] : '';
      let payload: unknown;
      try { payload = JSON.parse(req.body.toString('utf8')) as unknown; }
      catch { throw new RdError(ErrorCodes.validation, '请求字段不正确'); }
      if (mentions && (event === 'issue_comment' || event === 'pull_request_review_comment'))
        return receiveMention(cp, options.p1!, options.repositories!, event, payload);
      const received = options.repositories ? receiveGithubSource(cp.store.database, event, payload)
        + recordDeliverySignal(cp.store.database,event,payload) : 0;
      if (legacy) return cp.ingestGithubInbound(payload, event, deliveryId);
      return { received };
    };
    hooks.post('/hooks/github', githubInbound);
    hooks.post('/api/inbound/github', githubInbound);
  });
  // 值守职责与提议（S2–S3）：职责总表、待处理提案与提案决定。
  app.get('/api/duties', async (req) => cp.listDuties(p1?.projectScope(req)));
  app.get('/api/proposals', async () => cp.listProposals());
  app.post('/api/sessions/:id/proposal/decision', async (req, reply) => send(reply,
    cp.decideProposal((req.params as { id: string }).id, parse(ProposalDecisionBody, req.body), idem(req.headers['idempotency-key']))));
  app.register(async (hooks) => {
    hooks.removeContentTypeParser('application/json');
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    const authorized = (req: FastifyRequest): boolean => {
      const timestamp = req.headers['x-wps-timestamp']; const signature = req.headers['x-wps-signature'];
      const secret = process.env.STARMATE_WPS_SIGNING_SECRET ?? '';
      if (!secret || typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp) ||
        Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300 || typeof signature !== 'string' || !/^[a-fA-F0-9]{64}$/.test(signature) || !Buffer.isBuffer(req.body)) return false;
      // Synthetic callback shape; replace only after the real WPS open-platform mapping is admitted.
      const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(req.body).digest();
      return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
    };
    const decode = (req: FastifyRequest) => {
      try { return JSON.parse((req.body as Buffer).toString('utf8')) as unknown; }
      catch { throw new RdError(ErrorCodes.validation, '请求字段不正确'); }
    };
    hooks.post(cardRoute, async (req,reply) => {
      if (!options.p1 || !signedCard(req)) return reply.code(401).send({ error:{ code:'unauthorized_action',message:'回调认证失败' } });
      return applyCard(cp,options.p1,decode(req));
    });
    hooks.post('/hooks/wps', async (req, reply) => {
      if (!process.env.STARMATE_WPS_SIGNING_SECRET || !cp.wpsSettings().enabled) return reply.code(404).send({ error: { code: 'not_found', message: '未连接' } });
      if (!authorized(req)) return reply.code(401).send({ error: { code: 'unauthorized_action', message: '回调认证失败' } });
      return cp.ingestWps(parse(WpsMessage, decode(req)));
    });
    hooks.post('/hooks/wps/action', async (req, reply) => {
      if (!process.env.STARMATE_WPS_SIGNING_SECRET || !cp.wpsSettings().enabled) return reply.code(404).send({ error: { code: 'not_found', message: '未连接' } });
      if (!authorized(req)) return reply.code(401).send({ error: { code: 'unauthorized_action', message: '回调认证失败' } });
      return cp.actWps(parse(WpsAction, decode(req)));
    });
  });
  app.post('/api/tasks', async (req, reply) => {
    const body = parse(CreateTaskBody, req.body);
    if (p1) return reply.code(202).send(await p1.start(req, { ...body, runnerPref: 'auto' }));
    const result = await cp.createTask(body, idem(req.headers['idempotency-key']));
    return reply.code(result.status).send(result.body);
  });
  app.get('/api/tasks/:id', async (req) => cp.getTask((req.params as { id: string }).id));
  app.get('/api/sessions', async (req) => cp.listSessions(parse(SessionListQuery, req.query), p1?.projectScope(req)));
  app.get('/api/metrics', async (req) => {
    const query = parse(MetricsQuery, req.query);
    const input = { ...query, now: new Date() };
    const result = computeMetrics(cp.store, p1 ? { ...input, ...p1.metricsScope(req, query.projectId) } : input);
    const global = !query.projectId && !query.employeeId && (!p1 || p1.platformMetrics(req));
    return { ...result, maxProjectSandboxes: projectSandboxLimit(), ...(global && options.operationsMetrics ? { operations: options.operationsMetrics(query.days) } : {}) };
  });
  app.post('/api/sessions', async (req, reply) => {
    const body = parse(CreateSessionBody, req.body);
    if (p1 && body.desktopMapRevision) throw new RdError(ErrorCodes.unauthorized_action, '企业工作台不支持本机桌面验收');
    if (p1) return reply.code(202).send(await p1.start(req, body));
    return send(reply, cp.createSession(body, idem(req.headers['idempotency-key'])));
  });
  // v3 分析报告转开发工作项：新工作项有独立授权与计划，来源标明转入。
  app.post('/api/sessions/:id/derive', async (req, reply) => {
    const { id } = req.params as { id: string };
    return send(reply, cp.deriveSession(id, parse(DeriveSessionBody, req.body), idem(req.headers['idempotency-key'])));
  });
  app.get('/api/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    const session = cp.getSession(id);
    return p1 ? p1.sessionView(req, id, session) : session;
  });
  app.post('/api/sessions/:id/gates/:gateId/decision', async (req, reply) => {
    const { id, gateId } = req.params as { id: string; gateId: string };
    const body = parse(GateDecisionBody, req.body);
    return p1 ? p1.decideGate(req, id, gateId, body) : send(reply, cp.decideGate(id, gateId, body, idem(req.headers['idempotency-key'])));
  });
  const answerQuestions = async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const body = parse(AnswersBody, req.body);
    return p1 ? p1.taskAction(req, id, body) : send(reply, cp.answer(id, body, idem(req.headers['idempotency-key'])));
  };
  const retryTask = async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const body = parse(RetryBody, req.body);
    return p1 ? p1.taskAction(req, id, body) : send(reply, cp.retry(id, body, idem(req.headers['idempotency-key'])));
  };
  app.post('/api/sessions/:id/answers', answerQuestions);
  app.post('/api/sessions/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    return p1 ? p1.taskMessage(req,id,parse(TaskNoteBody,req.body))
      : send(reply, cp.message(id,parse(MessageBody,req.body),idem(req.headers['idempotency-key'])));
  });
  app.post('/api/sessions/:id/stop', async (req, reply) => send(reply, cp.stop((req.params as { id: string }).id, parse(StopBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/sessions/:id/resume', async (req, reply) => send(reply, cp.resume((req.params as { id: string }).id, parse(ResumeBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/sessions/:id/runner', async (req, reply) => send(reply, cp.setSessionRunner((req.params as { id: string }).id, parse(SetSessionRunnerBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/sessions/:id/recover', async (req, reply) => send(reply, cp.recoverSession((req.params as { id: string }).id, parse(RecoverSessionBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/sessions/:id/retry', retryTask);
  app.post('/api/sessions/:id/archive', async (req, reply) => {
    const { id } = req.params as { id: string };
    p1?.requireTaskRead(req, id);
    return send(reply, cp.archive(id, parse(ArchiveBody, req.body), idem(req.headers['idempotency-key']), p1?.collaborationIdentity(req).userId));
  });
  app.post('/api/sessions/:id/delete', async (req, reply) => {
    const { id } = req.params as { id: string };
    p1?.requireTaskRead(req, id);
    return send(reply, cp.remove(id, parse(DeleteTaskBody, req.body), idem(req.headers['idempotency-key']), p1?.collaborationIdentity(req).userId));
  });
  app.post('/api/sessions/:id/dissolve', async (req, reply) => {
    const { id } = req.params as { id: string };
    p1?.requireTaskRead(req, id);
    return send(reply, cp.dissolveGroup(id, parse(ArchiveBody, req.body), idem(req.headers['idempotency-key']), p1?.collaborationIdentity(req).userId));
  });
  app.post('/api/sessions/:id/publish/reconcile', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = parse(ReconcilePublishBody, req.body);
    return p1 ? p1.reconcilePublish(req, cp, id, body) : send(reply, cp.reconcilePublishSession(id, body, idem(req.headers['idempotency-key'])));
  });
  app.post('/api/sessions/:id/deliveries/:deliveryVersion/decision', async (req, reply) => {
    const params = req.params as { id: string; deliveryVersion: string };
    return send(reply, cp.decide(params.id, Number(params.deliveryVersion), parse(DecisionBody, req.body), idem(req.headers['idempotency-key']), p1?.decision(req)));
  });
  app.post('/api/tasks/:id/answers', answerQuestions);
  app.post('/api/tasks/:id/plan', async (req, reply) => send(reply, cp.savePlan((req.params as { id: string }).id, parse(SavePlanBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/tasks/:id/start', async (req, reply) => send(reply, cp.start((req.params as { id: string }).id, parse(StartBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/tasks/:id/messages', async (req, reply) => send(reply, cp.message((req.params as { id: string }).id, parse(MessageBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/tasks/:id/stop', async (req, reply) => send(reply, cp.stop((req.params as { id: string }).id, parse(StopBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/tasks/:id/resume', async (req, reply) => send(reply, cp.resume((req.params as { id: string }).id, parse(ResumeBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/tasks/:id/retry', retryTask);
  app.post('/api/tasks/:id/archive', async (req, reply) => {
    const { id } = req.params as { id: string };
    p1?.requireTaskRead(req, id);
    return send(reply, cp.archive(id, parse(ArchiveBody, req.body), idem(req.headers['idempotency-key']), p1?.collaborationIdentity(req).userId));
  });
  app.post('/api/tasks/:id/delete', async (req, reply) => {
    const { id } = req.params as { id: string };
    p1?.requireTaskRead(req, id);
    return send(reply, cp.remove(id, parse(DeleteTaskBody, req.body), idem(req.headers['idempotency-key']), p1?.collaborationIdentity(req).userId));
  });
  app.post('/api/tasks/:id/dissolve', async (req, reply) => {
    const { id } = req.params as { id: string };
    p1?.requireTaskRead(req, id);
    return send(reply, cp.dissolveGroup(id, parse(ArchiveBody, req.body), idem(req.headers['idempotency-key']), p1?.collaborationIdentity(req).userId));
  });
  app.post('/api/tasks/:id/deliveries/:deliveryVersion/decision', async (req, reply) => {
    const params = req.params as { id: string; deliveryVersion: string };
    return send(reply, cp.decide(params.id, Number(params.deliveryVersion), parse(DecisionBody, req.body), idem(req.headers['idempotency-key']), p1?.decision(req)));
  });
  app.post('/internal/publish', async (req, reply) => {
    const body = parse(z.object({ taskId: z.string().min(1) }).strict(), req.body);
    return send(reply, cp.replayPublish(body.taskId, idem(req.headers['idempotency-key'])));
  });
  // Hijacked SSE responses must end before Fastify can drain sockets and
  // release the single-writer database lock. Leave ordinary requests alone.
  const streams = new Set<() => void>();
  const trackStream = (reply: FastifyReply, timer: ReturnType<typeof setInterval>) => {
    const end = () => {
      clearInterval(timer);
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
    };
    streams.add(end);
    reply.raw.once('close', () => { clearInterval(timer); streams.delete(end); });
  };
  app.addHook('preClose', async () => { for (const end of streams) end(); });
  app.get('/api/sessions/stream', async (req, reply) => {
    let projects = p1?.projectScope(req);
    let cursor = cp.store.latestEventId(projects);
    const notification = () => formatSse([{ id: cursor, type: 'sessions.updated', payload: {} }]);
    if ((req.query as { replay?: string }).replay === '1') return reply.type('text/event-stream').send(notification());
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': p1 ? 'private, no-store' : 'no-cache',
      'X-Starmate-API': '1',
    });
    reply.raw.write(notification());
    const timer = setInterval(() => {
      const current = p1?.streamScope(req);
      if (p1 && current === undefined) { reply.raw.end(); return; }
      const scopeChanged = JSON.stringify(projects) !== JSON.stringify(current);
      projects = current;
      const latest = cp.store.latestEventId(projects);
      if (!scopeChanged && latest <= cursor) return;
      cursor = latest;
      reply.raw.write(notification());
    }, 400);
    trackStream(reply, timer);
  });
  const stream = async (req: FastifyRequest, reply: FastifyReply) => {
    const id = (req.params as { id: string }).id;
    const last = Number(req.headers['last-event-id'] ?? 0);
    const replay = (req.query as { replay?: string }).replay === '1';
    const events = cp.eventsAfter(id, Number.isFinite(last) ? last : 0);
    const known = cp.eventsAfter(id, 0);
    const gap = last > 0 && (known.length === 0 || (known[0] && known[0].id > last + 1));
    const safeEvents = (items: typeof events) => p1 ? items.filter((item) => item.type !== 'memory.remembered') : items;
    let snapshot;
    if (gap) {
      if (req.routeOptions.url === '/api/sessions/:id/stream') {
        const session = cp.getSession(id);
        snapshot = p1 ? p1.sessionView(req, id, session) : session;
      } else snapshot = cp.getTask(id);
    }
    const body = formatSse(safeEvents(events), snapshot);
    if (replay) return reply.type('text/event-stream').send(body);
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': p1 ? 'private, no-store' : 'no-cache',
      'X-Starmate-API': '1',
    });
    reply.raw.write(body);
    let cursor = events.at(-1)?.id ?? last;
    const timer = setInterval(() => {
      if (p1 && !p1.streamActive(req, id)) { reply.raw.end(); return; }
      const more = cp.eventsAfter(id, cursor);
      if (more.length === 0) return;
      const safe = safeEvents(more);
      if (safe.length) reply.raw.write(formatSse(safe));
      cursor = more.at(-1)?.id ?? cursor;
    }, 400);
    trackStream(reply, timer);
  };
  app.get('/api/tasks/:id/stream', stream);
  app.get('/api/sessions/:id/stream', stream);
  app.get('/api/settings/gate-policy', async () => cp.getGatePolicy());
  app.get('/api/settings/integrations', async (req) => {
    if (!p1) throw new RdError(ErrorCodes.not_found, '未找到路由');
    return p1.runtimeIntegrations(req, cp);
  });
  app.get('/api/settings/inbound', async () => cp.inboundSettings());
  app.put('/api/settings/inbound/wps', async (req) => cp.updateWpsSettings(parse(WpsSettings, req.body)));
  app.get('/api/sessions/:id/source', async (req) => cp.getWpsSource((req.params as { id: string }).id));
  // v3 组队（S5）：团队成员、共享任务板与成员消息；平台担任团队权威（假设 A7）。
  app.get('/api/sessions/:id/team', async (req) => cp.teamView((req.params as { id: string }).id));
  app.get('/api/sessions/:id/team-timeline', async (req) => {
    const { after, before, view } = parse(TeamTimelineQuery, req.query);
    return cp.teamTimeline((req.params as { id: string }).id, after, before, view);
  });
  app.post('/api/sessions/:id/team', async (req, reply) => send(reply,
    cp.setTeam((req.params as { id: string }).id, parse(SetTeamBody, req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/sessions/:id/team/tasks', async (req, reply) => send(reply,
    cp.createTeamTask((req.params as { id: string }).id, parse(z.object({
      key: z.string().regex(/^T\d{1,3}$/).optional(), subject: z.string().min(1).max(200), description: z.string().min(1).max(2000),
      kind: z.enum(['build', 'review', 'test', 'other']), ownerEmployeeId: z.string().min(1).nullable().optional(),
      writeScopes: z.array(z.string().min(1)).max(20).optional(), blockedBy: z.array(z.string().min(1)).max(20).optional(),
    }).strict(), req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/sessions/:id/team/tasks/:taskId/update', async (req, reply) => send(reply,
    cp.updateTeamTask((req.params as { id: string }).id, (req.params as { taskId: string }).taskId, parse(z.object({
      expectedRevision: z.number().int().positive(), subject: z.string().min(1).max(200).optional(),
      description: z.string().min(1).max(2000).optional(), ownerEmployeeId: z.string().min(1).nullable().optional(),
      state: z.enum(['todo', 'doing', 'done']).optional(), kind: z.enum(['build', 'review', 'test', 'other']).optional(),
      writeScopes: z.array(z.string().min(1)).max(20).optional(), blockedBy: z.array(z.string().min(1)).max(20).optional(),
    }).strict(), req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/sessions/:id/team/handoffs', async (req, reply) => send(reply,
    cp.teamHandoff((req.params as { id: string }).id, parse(z.object({
      fromEmployeeId: z.string().min(1), toEmployeeId: z.string().min(1), text: z.string().min(1).max(1000),
      ref: z.string().max(100).nullable().optional(),
    }).strict(), req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/sessions/:id/team/spawn', async (req, reply) => send(reply,
    cp.spawnTeammate((req.params as { id: string }).id, parse(z.object({
      employeeId: z.string().min(1), requestId: z.string().min(1).optional(), taskId: z.string().min(1).optional(),
    }).strict(), req.body), idem(req.headers['idempotency-key']))));
  // v3 沙箱实况（技术方案第 8 章）：留存输出分页、SSE 与相对基线的有界脱敏 diff。
  // v3 非生产发布（S4）：清单外与生产环境由契约层拒绝；未设免确认时先开 nonprod_release 闸门。
  app.get('/api/projects/:id/deploy-targets', async (req) => {
    const { id } = req.params as { id: string };
    p1?.requireProjectRead(req, id);
    return cp.listDeployTargets(id);
  });
  app.put('/api/projects/:id/deploy-targets', async (req, reply) => send(reply,
    cp.replaceDeployTargets((req.params as { id: string }).id, parse(z.object({
      expectedVersion: z.number().int().positive(),
      targets: z.array(DeployTarget).max(20),
    }).strict(), req.body), idem(req.headers['idempotency-key']))));
  app.post('/api/releases', async (req, reply) => {
    const body = parse(z.object({
      sessionId: z.string().min(1), targetId: z.string().min(1), sha: z.string().min(7).max(64),
      expectedVersion: z.number().int().positive().optional(),
    }).strict(), req.body);
    return send(reply, cp.requestRelease(body.sessionId, {
      targetId: body.targetId, sha: body.sha,
      ...(body.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
    }));
  });
  app.get('/api/projects/:id/releases', async req => {
    const projectId = (req.params as { id: string }).id;
    p1?.requireProjectRead(req, projectId);
    cp.store.mustProject(projectId);
    const rows = cp.store.database.all<{ id: string }>(
      'SELECT r.id FROM releases r JOIN tasks t ON t.id=r.task_id WHERE t.project_id=? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 100', projectId);
    return { releases: rows.map(row => cp.getRelease(row.id).release) };
  });
  app.get('/api/releases/:id', async req => {
    const id = (req.params as { id: string }).id;
    const row = cp.store.v3.mustRelease(id);
    p1?.requireProjectRead(req, cp.store.mustTask(row.task_id).project_id);
    return cp.getRelease(id);
  });
  app.post('/api/releases/:id/reconcile', async (req, reply) => send(reply,
    cp.reconcileRelease((req.params as { id: string }).id, idem(req.headers['idempotency-key']))));
  // 回看：至少一条成功的观察才算正常，否则发布记录只能是异常并转“等你处理”。
  app.post('/api/releases/:id/watch', async (req, reply) => send(reply,
    cp.watchRelease((req.params as { id: string }).id, parse(z.object({
      observationIds: z.array(z.string().min(1)).min(0).max(50), note: z.string().max(1000).optional(),
    }).strict(), req.body), idem(req.headers['idempotency-key']))));
  // A workbench refresh can outlive its HTTP socket when the window closes.
  // Drain those reads before boot releases the SQLite store.
  const pendingOverviews = new Set<Promise<unknown>>();
  app.addHook('onClose', async () => { await Promise.allSettled(pendingOverviews); });
  const readOverview = async (req: FastifyRequest) => {
    const value = await (p1 ? p1.overview(req, cp, options.repositories?.personalPolicy) : cp.overview());
    const availability: PersonalAvailability & { intakeProjectIds?: string[]; webCheckProjectIds?: string[]; goals?:true } = options.personal ? { personalAgent: true } : {};
    if (options.goals && !options.p1?.preview && options.goals.available(discoveryActor(req,p1))) availability.goals=true;
    if (options.discovery && !options.p1?.preview && options.discovery.available(discoveryActor(req,p1))) availability.discovery = true;
    if (options.intake && !options.p1?.preview) availability.intakeProjectIds = intakeAvailability(req,value.projects ?? [],options.intake,p1);
    if (webChecks && !options.p1?.preview) {
      availability.webCheckProjectIds = (value.projects ?? []).flatMap(p => {
        try { p1?.webCheckOwner(req, p.id); return [p.id]; } catch { return []; }
      });
    }
    if (options.explorations && !options.p1?.preview) {
      const ids = explorationAvailability(req, value.projects ?? [], options.explorations, p1);
      if (ids.length) return { ...value, ...availability, explorationProjectIds: ids };
    }
    return { ...value, ...availability };
  };
  app.get('/api/overview', async req => {
    const reading = readOverview(req);
    pendingOverviews.add(reading);
    try { return await reading; }
    finally { pendingOverviews.delete(reading); }
  });
  app.get('/api/sessions/:id/observations', async (req) => {
    const { id } = req.params as { id: string };
    return p1 ? p1.observations(req, id) : cp.listObservations(id);
  });
  app.post('/api/sessions/:id/work-kind', async (req, reply) => send(reply, cp.changeWorkKind((req.params as { id: string }).id, parse(ChangeWorkKindBody, req.body), idem(req.headers['idempotency-key']))));
  app.get('/api/sessions/:id/sandboxes/:sid/output', async (req) => {
    const { id, sid } = req.params as { id: string; sid: string };
    const after = Number((req.query as { after?: string }).after ?? 0);
    return cp.sandboxOutputView(id, sid, Number.isFinite(after) ? after : 0);
  });
  app.get('/api/sessions/:id/sandboxes/:sid/diff', async (req) => {
    const { id, sid } = req.params as { id: string; sid: string };
    return cp.sandboxDiff(id, sid);
  });
  app.get('/api/sessions/:id/sandboxes/:sid/stream', async (req, reply) => {
    const { id, sid } = req.params as { id: string; sid: string };
    const query = req.query as { after?: string; replay?: string };
    const lastEventId = Number(req.headers['last-event-id'] ?? query.after ?? 0);
    let cursor = Number.isFinite(lastEventId) && lastEventId > 0 ? lastEventId : 0;
    // 断线重连：`Last-Event-ID` / `after` 指定已收到的最后一条 seq，只补发之后的分片。
    if (p1 && !p1.streamActive(req, id)) throw new RdError(ErrorCodes.not_found, '工作项不存在');
    const snapshot = cp.sandboxOutputView(id, sid, cursor);
    let state = JSON.stringify(snapshot.sandbox);
    const chunksBody = (chunks: typeof snapshot.chunks) => chunks
      .map((chunk) => `id: ${chunk.seq}\nevent: output\ndata: ${JSON.stringify(chunk)}\n\n`).join('');
    const body = `event: state\ndata: ${state}\n\n${chunksBody(snapshot.chunks)}`;
    if (query.replay === '1') return reply.type('text/event-stream').send(body);
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': p1 ? 'private, no-store' : 'no-cache',
      'X-Starmate-API': '1',
    });
    reply.raw.write(body);
    cursor = snapshot.chunks.at(-1)?.seq ?? cursor;
    const timer = setInterval(() => {
      try {
        if (p1 && !p1.streamActive(req, id)) { reply.raw.end(); return; }
        const next = cp.sandboxOutputView(id, sid, cursor);
        if (next.chunks.length) {
          reply.raw.write(chunksBody(next.chunks));
          cursor = Math.max(cursor, ...next.chunks.map((chunk) => chunk.seq));
        }
        const nextState = JSON.stringify(next.sandbox);
        if (nextState !== state) {
          state = nextState;
          reply.raw.write(`event: state\ndata: ${state}\n\n`);
        }
      } catch {
        clearInterval(timer);
        reply.raw.end();
      }
    }, 400);
    trackStream(reply, timer);
  });
  app.put('/api/settings/gate-policy', async (req, reply) => send(reply, cp.updateGatePolicy(parse(GatePolicy, req.body), idem(req.headers['idempotency-key']))));
  app.put('/api/settings/integrations', async (req) => {
    if (!p1) throw new RdError(ErrorCodes.not_found, '未找到路由');
    return p1.updateRuntimeIntegrations(req, cp);
  });
  app.get('/api/settings/connections', async () => cp.connections());
  app.post('/api/settings/connections/gitlab', async (req) => {
    parse(GitlabConnectionBody, req.body ?? {});
    return {
      accepted: false,
      message: 'GitLab 令牌只能通过服务端环境变量 GITLAB_TOKEN 配置，接口不接收令牌。',
    };
  });
  app.post('/api/settings/kill-switch', async (req, reply) => {
    const body = parse(KillSwitchBody, req.body);
    if (p1) return send(reply, p1.killSwitch(req, cp, body.enabled));
    return send(reply, cp.setKillSwitch(body.enabled, idem(req.headers['idempotency-key'])));
  });
  app.get('/api/audit', async (req) => {
    const query = AuditQuery.safeParse(req.query);
    if (!query.success) throw new RdError(ErrorCodes.validation, '审计筛选条件无效');
    return p1 ? p1.audit(req, query.data) : readAuditPage(cp.store.database, query.data);
  });
  if (staticRoot) {
    app.setNotFoundHandler(async (req, reply) => {
      const pathname = (req.url ?? '/').split('?')[0] ?? '/';
      if (req.method !== 'GET' || pathname.startsWith('/api/') || pathname.startsWith('/hooks/') || pathname.startsWith('/internal/')) {
        return reply.code(404).send({ error: { code: 'not_found', message: '未找到路由' } });
      }
      const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const candidate = resolve(staticRoot, relativePath);
      const target = candidate.startsWith(staticRoot + sep) && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate : join(staticRoot, 'index.html');
      if (!existsSync(target)) return reply.code(404).send({ error: { code: 'not_found', message: '前端构建产物不存在' } });
      const mime = STATIC_MIME[extname(target).toLowerCase()] ?? 'application/octet-stream';
      if (target === join(staticRoot, 'index.html')) {
        const choice = process.env.STARMATE_SHELL_DEFAULT;
        const mode = choice === 'on' || choice === 'off' ? choice : 'opt-in';
        const base = basePath ? '<base href="' + basePath + '/">' : '';
        return reply.header('Cache-Control', 'no-store').type(mime).send(readFileSync(target, 'utf8')
          .replace('<head>', '<head>' + base + '<meta name="starmate-shell" content="' + mode + '">'));
      }
      return reply.type(mime).send(readFileSync(target));
    });
  }
  return app;
}

function parse<T>(schema: { parse: (value: unknown) => T }, value: unknown): T {
  const result = (schema as z.ZodType<T>).safeParse(value);
  if (!result.success) {
    throw new RdError(ErrorCodes.validation, '请求字段不正确', { issues: result.error.issues.map((issue) => issue.message) });
  }
  return result.data;
}

async function send(reply: { code: (n: number) => { send: (body: unknown) => unknown } }, pending: Promise<{ status: number; body: unknown }>) {
  const result = await pending;
  return reply.code(result.status).send(result.body);
}
