import { WpsMeetingJobs } from './wps-meeting-jobs';
import { MeetingStatusQuery } from '@starmeta-ai/contracts/rd';
import { githubMentionRead, githubMentionWrites } from './github-mentions';
import { onboardingSession, type CardSource } from '../chat/task-start';
import { recordTaskNote } from './task-notes';
import type { TaskNoteBody } from '@starmeta-ai/contracts/rd';
import { chatRoutes, registerChat } from '../chat/http';
import type { ChatService } from '../chat/service';
import type { P1Handoffs } from './handoffs';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PersonalHistory } from '../chat/history-tool';
import { myNotes } from './my-history';
import type { WpsPilotBridge } from './wps-pilot';
import { type WpsCliRead, WpsConnection, WpsConnectionRequest, WpsHostedRequest, WpsHostedResult, WpsMeetingEntry, WpsMeetingConfirmation, WpsMeetingGrant, WpsMeetingImport, WpsMeetingGrantResult } from '@starmeta-ai/contracts/rd';
import { OnboardingRequest, DecideHandoff, HandoffMarkdown, SendHandoff, CandidateAnchor, CreateEmployeeV3Body, EmployeeSkill, ProjectRole, requestHash, type AnswersBody, type AuditQuery, type CallerContext, type CreateSessionBody, type GateDecisionBody } from '@starmeta-ai/contracts/rd';
import { AUTH_LOGIN_COOKIE, AuthError, clearAuthCookie, readAuthCookie, type AuthService, type AuthSession } from '../auth';
import type { WpsWebAuth } from './wps-web';
import type { P1DecisionContext, P1DeliveryDecisions } from './delivery-decisions';
import type { P1DeliveryComments } from './delivery-comments';
import type { P1FalsePass } from './false-pass';
import { p1GrowthReadRoutes, p1GrowthWriteRoutes, registerP1GrowthRoutes, type P1GrowthHttpOptions } from './growth-http';
import { p1IntegrationReadRoutes, p1IntegrationWriteRoutes, registerP1IntegrationRoutes, type P1IntegrationsHttpOptions } from './integrations-http';
import type { P1WorkbenchObservations } from './workbench-observations';
import type { ControlPlane } from '../control-plane';
import { readEmployeeAccess } from '../employee-access';
import type { P1StartRequests } from './start-requests';
import type { P1TaskActions } from './task-actions';
import type { P1GateDecisions } from './gate-decisions';
import type { P1PreviewWorkbench } from './preview-workbench';
import { ProjectAccessError, type ProjectMemberships, type SqliteProjectAccess } from './project-access';
import { ensureEmployeeProjectPermissions, listEmployeeProjectPermissions, updateEmployeeProjectPermission } from './employee-project-permissions';
import { canRegisterProject, projectOwnerDirectory, registerOwnedProject, type PlatformAdmin } from './project-admin';
import type { P1Operations, P1OperationsPort } from './operations';
import { MAX_ATTENTION_ITEMS, type P1Attention } from './attention';
import { P1AttentionRemind } from './attention-remind';
import { githubCallback } from '../connectors/github';
import { myPath,grantPath } from '../connectors/http';
import { repositoryReadRoutes, repositoryWriteRoutes } from '../repositories/http';
import type { RegisterRepository } from '../repositories/connections';
import type { PersonalRepositoryPolicy } from '@starmeta-ai/contracts/rd';
import { RuntimeIntegrations } from './runtime-integrations';

const employeeTemplate = z.object({ id: z.string().min(1).max(120), name: z.string().min(1).max(120), revision: z.string().min(1).max(120),
  position: z.enum(['engineer','test','review']).optional(), skills: z.array(EmployeeSkill).min(1).max(4) }).strict();

export interface P1EmployeeRoleDirectory {
  list(caller: CallerContext, projectIds: readonly string[]): Promise<unknown>;
  hire(caller: CallerContext, body: CreateEmployeeV3Body, template: z.infer<typeof employeeTemplate>, idempotencyKey: string): Promise<{ status: number; body: unknown }>;
}

export interface P1HttpOptions {
  controlPlane?: ControlPlane;
  platformAdmins?: readonly PlatformAdmin[];
  auth: AuthService;
  groupHistory?: WpsPilotBridge['groupHistory'];
  cliRead?: WpsPilotBridge['cliRead'];
  meetingAccess?: WpsPilotBridge['meetingAccess'];
  hosted?: WpsPilotBridge['hosted'];
  wpsMeeting?: Pick<WpsPilotBridge,'hasMeetingGrant'|'importMeeting'> & {readonly importOnly?:boolean};
  wpsWeb?: WpsWebAuth;
  redirectUri: URL;
  access: SqliteProjectAccess;
  memberships: ProjectMemberships;
  decisions: P1DeliveryDecisions;
  comments?: P1DeliveryComments;
  falsePass?: P1FalsePass;
  observations?: P1WorkbenchObservations;
  growth?: P1GrowthHttpOptions;
  /** Release interrupted trial leases even when growth HTTP routes are disabled. */
  trialOperations?: { drain(): Promise<void>; close(): Promise<void> };
  integrations?: P1IntegrationsHttpOptions;
  start?: P1StartRequests;
  taskActions?: P1TaskActions;
  gates?: P1GateDecisions;
  employeeRoles?: P1EmployeeRoleDirectory;
  /** F4 交付后复盘：enqueue 同步、drain 异步；由 boot 的独立定时器驱动。 */
  retrospectives?: { enqueue(limit?: number): { queued: number; skipped: number }; drain(): Promise<{ processed: number }> };
  operations?: P1Operations;
  onMemberChange?: (projectId: string, userId: string) => Promise<void>;
  /** 每次请求新建一个，用于计算待处理事项的可处理人（T13）。 */
  attention?: () => P1Attention;
  handoffs?: P1Handoffs;
  preview?: { preparedAt: string; sourceModifiedAt: string; workbench: P1PreviewWorkbench };
}

const previewReadRoutes = new Set([
  '/api/auth/me', '/api/overview', '/api/projects', '/api/employees', '/api/employees/:id',
  '/api/tasks', '/api/tasks/:id', '/api/sessions', '/api/sessions/:id', '/api/metrics',
]);

const taskReadRoutes = new Set([
  '/api/sessions/:id',
  '/api/tasks/:id',
  '/api/sessions/:id/stream',
  '/api/tasks/:id/stream',
  '/api/sessions/:id/team',
  '/api/sessions/:id/team-timeline',
  '/api/sessions/:id/sandboxes/:sid/output',
  '/api/sessions/:id/sandboxes/:sid/diff',
  '/api/sessions/:id/sandboxes/:sid/stream',
]);

const handoffCollection = '/api/sessions/:id/handoffs';
const handoffDecision = handoffCollection + '/:handoffId/decision';
const handoffChatCollection = '/api/sessions/:taskId/handoff/chats';

const protectedReadRoutes = new Set([
  '/api/wps/meeting-entry',
  '/api/wps/meeting-grant', '/api/wps/meeting-status',
  '/api/personal-agent', '/api/personal-agent/unread', '/api/personal-agent/tasks', '/api/personal-agent/watch',
  '/api/discovery',
  '/api/goals', '/api/goals/unread', '/api/goals/history',
  '/api/projects/:id/exploration',
  '/api/projects/:id/web-check', '/api/projects/:id/web-check/evidence/:hash',
  '/api/projects/:id/intake',
  '/api/groups/candidates', '/api/groups/:id/works',
  githubMentionRead, '/api/employees/:id/skill-proposals', '/api/collaboration', '/api/meetings', '/api/meetings/status', '/api/meetings/review', '/api/groups', '/api/groups/invitees', '/api/groups/:id', '/api/groups/:id/messages', '/api/groups/:id/stream',
  myPath,grantPath,githubCallback,
  ...repositoryReadRoutes,
  ...chatRoutes().read, ...chatRoutes(handoffChatCollection).read,
  '/api/auth/me',
  '/api/users',
  '/api/audit',
  '/api/overview',
  '/api/projects',
  '/api/projects/:id/systems',
  '/api/projects/:id/deploy-targets',
  '/api/projects/:id/releases', '/api/releases/:id',
  '/api/employees',
  '/api/employees/:id',
  '/api/employees/:id/model',
  '/api/settings/kstaff',
  '/api/settings/kstaff/schedule',
  '/api/employees/:id/stats',
  '/api/employees/:id/connections',
  '/api/employees/:id/project-permissions',
  '/api/employee-templates',
  '/api/duties',
  ...p1GrowthReadRoutes,
  ...p1IntegrationReadRoutes,
  '/api/tasks',
  '/api/sessions',
  '/api/sessions/stream',
  '/api/projects/:id/members',
  '/api/projects/:id/member-candidates',
  '/api/me/notification-prefs', '/api/me/budget', '/api/sessions/:id/budget',
  '/api/settings/integrations',
  ...taskReadRoutes,
  '/api/sessions/:id/deliveries/compare',
  '/api/sessions/:id/deliveries/:deliveryVersion/comments',
  '/api/sessions/:id/deliveries/:deliveryVersion/false-pass',
  '/api/metrics',
  '/api/sessions/:id/observations',
  '/api/sessions/:id/observations/:observationId/screenshot',
]);

const protectedWriteRoutes = new Set([
  'POST /api/wps/connection', 'POST /api/wps/hosted', 'POST /api/wps/meeting-grant', 'POST /api/wps/meeting-import',
  'POST /api/personal-agent', 'POST /api/personal-agent/:id', 'DELETE /api/personal-agent/:id',
  'POST /api/discovery',
  'POST /api/goals',
  'POST /api/projects/:id/exploration',
  'POST /api/projects/:id/web-check',
  'POST /api/projects/:id/intake',
  'POST /api/employees/:id/onboarding', ...githubMentionWrites, 'POST /api/employees/:id/skill-proposals', 'POST /api/speech/transcribe', 'POST /api/meetings', 'POST /api/meetings/trash', 'POST /api/meetings/review', 'POST /api/meetings/watch', 'POST /api/meetings/actions/:id', 'POST /api/groups', 'PATCH /api/groups/:id', 'POST /api/groups/:id/messages',
  'POST /api/groups/:id/messages/:messageId/retry',
  'POST /api/groups/recommend', 'POST /api/groups/auto', 'POST /api/groups/:id/works', 'POST /api/groups/:id/works/:workId/start',
  'POST '+myPath,'POST '+grantPath,
  ...repositoryWriteRoutes,
  ...chatRoutes().write, ...chatRoutes(handoffChatCollection).write,
  'POST ' + handoffCollection, 'POST ' + handoffDecision,
  'POST /api/projects',
  'POST /api/auth/logout',
  ...p1GrowthWriteRoutes,
  ...p1IntegrationWriteRoutes,
  'POST /api/employees',
  'PUT /api/employees/:id/projects/:projectId',
  'DELETE /api/employees/:id/projects/:projectId',
  'PUT /api/employees/:id/project-permissions/:projectId',
  'POST /api/employees/:id/evaluations',
  'POST /api/settings/kstaff',
  'PUT /api/settings/kstaff/schedule',
  'POST /api/sessions',
  'POST /api/tasks',
  'POST /api/projects/:id/cloud',
  'POST /api/projects/:id/knowledge',
  'POST /api/projects/:id/retrospective',
  'POST /api/projects/:id/config',
  'POST /api/settings/kill-switch',
  'PUT /api/settings/integrations',
  'POST /api/employees/:id/model', 'POST /api/employees/:id/model/test',
  'POST /api/employees/:id/state',
  'POST /api/employees/:id/skills',
  'POST /api/employees/:id/setup/retry',
  'POST /api/sessions/:id/gates/:gateId/decision',
  'POST /api/sessions/:id/answers',
  'POST /api/sessions/:id/messages',
  'POST /api/tasks/:id/answers',
  'POST /api/sessions/:id/retry',
  'POST /api/sessions/:id/archive', 'POST /api/sessions/:id/delete', 'POST /api/sessions/:id/dissolve',
  'POST /api/sessions/:id/design-handoff/retry',
  'POST /api/tasks/:id/retry',
  'POST /api/tasks/:id/archive', 'POST /api/tasks/:id/delete', 'POST /api/tasks/:id/dissolve',
  'POST /api/sessions/:id/publish/reconcile',
  'POST /api/sessions/:id/attention/remind',
  'PUT /api/me/notification-prefs', 'PUT /api/me/budget', 'PUT /api/sessions/:id/budget',
  'PUT /api/projects/:id/members/:userId',
  'DELETE /api/projects/:id/members/:userId',
  'PUT /api/sessions/:id/responsible-user',
  'POST /api/sessions/:id/deliveries/:deliveryVersion/decision',
  'POST /api/tasks/:id/deliveries/:deliveryVersion/decision',
  'POST /api/sessions/:id/deliveries/:deliveryVersion/comments',
  'PUT /api/sessions/:id/deliveries/:deliveryVersion/false-pass',
  'DELETE /api/sessions/:id/deliveries/:deliveryVersion/false-pass',
]);

const loginQuery = z.object({ returnTo: z.string().max(2048).optional() }).strict();
export function allowedEnterpriseWrite(method: string, url: string | undefined): boolean {
  return Boolean(url && protectedWriteRoutes.has(method + ' ' + url));
}

const expectedVersion = z.number().int().nonnegative();
const userId = z.string().min(1).max(160);
const memberPut = z.object({ role: ProjectRole, expectedVersion }).strict();
const memberDelete = z.object({ expectedVersion, transferToUserId: userId.optional() }).strict();
const requestKey = (req: FastifyRequest) => z.string().min(1).max(180).regex(/^\S+$/).parse(req.headers['idempotency-key']);
const deliveryVersion = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().positive());
const compareQuery = z.object({ from: deliveryVersion, to: deliveryVersion }).strict();
const commentBody = z.object({ anchor: CandidateAnchor, text: z.string().trim().min(1).max(2000) }).strict();
const falsePassReason = z.string().trim().min(1).max(2000);
const falsePassMark = z.object({ expectedVersion, reason: falsePassReason, evidence: falsePassReason }).strict();
const falsePassRevoke = z.object({ expectedVersion, reason: falsePassReason }).strict();
const deliveryRef = (req: FastifyRequest) => {
  const params = req.params as { id: string; deliveryVersion: string };
  return { taskId: params.id, deliveryVersion: deliveryVersion.parse(params.deliveryVersion) };
};
const assignment = z.object({ userId, expectedVersion: expectedVersion.positive() }).strict();
const projectPermission = z.object({ expectedVersion: expectedVersion.positive(), read: z.boolean(), write: z.boolean(), test: z.boolean(), publish: z.boolean() }).strict();

type Identity = { caller: CallerContext; session: AuthSession };

export function sendP1Error(error: unknown, reply: FastifyReply, auth?: AuthService): boolean {
  if (error instanceof AuthError) {
    if (error.clearTransactionCookie) reply.header('Set-Cookie', auth?.cookies.clearLogin ?? clearAuthCookie(AUTH_LOGIN_COOKIE));
    if (error.code === 'auth_required') reply.header('Link', '<' + (auth?.basePath ?? '') + '/rd-api/api/auth/login>; rel="login"');
    const statuses = { auth_required: 401, auth_unavailable: 503, forbidden: 403, validation: 400 };
    reply.header('Cache-Control', 'no-store').code(statuses[error.code]).send({ error: { code: error.code, message: error.message } });
    return true;
  }
  if (error instanceof ProjectAccessError) {
    const statuses = { not_found: 404, forbidden: 403, version_conflict: 409, idempotency_conflict: 409, validation: 422,
      handoff_pending: 409, handoff_resolved: 409, handoff_changed: 409, handoff_draft_required: 422 };
    reply.code(statuses[error.code]).send({ error: {
      code: error.code, message: error.message,
      ...(error.currentVersion === undefined ? {} : { details: { currentVersion: error.currentVersion } }),
    } });
    return true;
  }
  return false;
}

export class P1Http {
  private readonly identities = new WeakMap<FastifyRequest, Identity>();
  private readonly reminders: P1AttentionRemind | undefined;

  constructor(private readonly options: P1HttpOptions, private readonly chat?: ChatService) {
    const integrations = options.integrations;
    this.reminders = integrations && options.attention && !options.preview
      ? new P1AttentionRemind(integrations.db, options.access, integrations.port, options.attention) : undefined;
  }

  private identity(req: FastifyRequest): Identity {
    const known = this.identities.get(req);
    if (!known) throw new AuthError('auth_required');
    return known;
  }

  private authorizeTask(caller: CallerContext, ref: string): string {
    const task = this.options.access.task(ref);
    this.options.access.require(caller, 'read', { projectId: task.project_id, kind: 'task', taskId: task.id });
    this.options.access.assertTaskRelationships(task.id, task.project_id);
    return task.id;
  }

  private sessionAuth(session: AuthSession) {
    if (session.provider !== 'wps') return this.options.auth;
    if (!this.options.wpsWeb) throw new AuthError('auth_required');
    return this.options.wpsWeb;
  }

  private sessionActive(session: AuthSession) {
    return this.sessionAuth(session).sessionActive(session);
  }

  authorize(req: FastifyRequest): void {
    const route = req.routeOptions.url;
    const web = this.options.wpsWeb;
    if (web?.allowHandshake(req)) return;
    if (req.method === 'GET' && (route === '/api/auth/login' || route === '/api/auth/callback')) return;
    const session = web?.matches(req) ? web.authenticate(req)
      : this.options.auth.authenticate(readAuthCookie(req.headers.cookie, this.options.auth.cookies.session));
    if (!session) throw new AuthError('auth_required');
    const caller: CallerContext = { kind: 'user', subjectId: session.userId, issuer: session.issuer, traceId: randomUUID() };
    this.identities.set(req, { caller, session });
    if (req.method === 'GET' || req.method === 'HEAD') {
      const readable = this.options.preview ? previewReadRoutes : protectedReadRoutes;
      if (!route || !readable.has(route)) throw new ProjectAccessError('not_found');
      if (taskReadRoutes.has(route)) this.authorizeTask(caller, (req.params as { id: string }).id);
    } else {
      this.sessionAuth(session).requireCsrf(session, req.headers['x-csrf-token'] as string | undefined, req.headers.origin);
      if (this.options.preview && !(req.method === 'POST' && route === '/api/auth/logout')) throw new ProjectAccessError('forbidden');
      if (!allowedEnterpriseWrite(req.method, route)) throw new ProjectAccessError('not_found');
    }
  }

  private operations(): P1Operations {
    if (!this.options.operations || this.options.preview) throw new ProjectAccessError('not_found');
    return this.options.operations;
  }

  killSwitch(req: FastifyRequest, port: P1OperationsPort, enabled: boolean) {
    return this.operations().killSwitch(this.identity(req).caller, port, enabled, requestKey(req));
  }

  employeeModelAccess(req: FastifyRequest, employeeId: string) {
    const { caller, session } = this.identity(req);
    if (!this.sessionActive(session)) throw new AuthError('auth_required');
    const editable = this.operations().canManageEmployee(caller, employeeId);
    if (req.method === 'POST' && !editable) throw new ProjectAccessError('forbidden');
    return { editable, actor: requestHash([caller.issuer, caller.subjectId]) };
  }

  employeeState(req: FastifyRequest, port: P1OperationsPort, employeeId: string, body: { expectedVersion: number; state: 'paused' | 'disabled' | 'ready' }) {
    return this.operations().employeeState(this.identity(req).caller, port, employeeId, body, requestKey(req));
  }

  features() {
    return { killSwitch: Boolean(this.options.operations) && !this.options.preview, employeeState: Boolean(this.options.operations) && !this.options.preview,
      deliveryComments: Boolean(this.options.comments), falsePass: Boolean(this.options.falsePass), observations: Boolean(this.options.observations),
      growth: Boolean(this.options.growth), projectMembers: !this.options.preview, projectIntegrations: Boolean(this.options.integrations),
      employeeRoles: Boolean(this.options.employeeRoles), ...(this.options.preview ? { readOnlyPreview: true } : {}) };
  }

  decision(req: FastifyRequest): P1DecisionContext {
    return { caller: this.identity(req).caller, decisions: this.options.decisions,
      ...(this.options.growth ? { growth: this.options.growth.growth } : {}) };
  }

  requireTaskRead(req: FastifyRequest, ref: string) {
    return this.authorizeTask(this.identity(req).caller, ref);
  }

  cardDispatcher(req: FastifyRequest, projectId: string) {
    const { caller, session } = this.identity(req);
    if (!this.options.start || this.options.preview || caller.kind !== 'user' || !this.sessionActive(session)) throw new ProjectAccessError('forbidden');
    this.options.access.require(caller, 'dispatch', { projectId, kind: 'project' });
    return { kind: 'user' as const, issuer: caller.issuer, subjectId: caller.subjectId };
  }

  start(req: FastifyRequest, body: CreateSessionBody, cardSource?: CardSource, commandReview = false) {
    if (!this.options.start) throw new ProjectAccessError('not_found');
    if (!body.projectId || body.requestId.length > 180) throw new ProjectAccessError('validation');
    const { caller, session } = this.identity(req);
    return this.options.start.start(caller, { ...body, projectId: body.projectId, ...(cardSource ? { cardSource } : {}), ...(commandReview ? { commandReview: true as const } : {}) }, cardSource || commandReview ? body.requestId : requestKey(req), () => {
      if (!this.sessionActive(session)) throw new AuthError('auth_required');
      if (cardSource?.baseline) this.authorizeTask(caller, cardSource.baseline.taskId);
    });
  }

  async decideGate(req: FastifyRequest, taskId: string, gateId: string, body: GateDecisionBody) {
    if (!this.options.gates) throw new ProjectAccessError('not_found');
    const { caller, session } = this.identity(req);
    if (!this.sessionActive(session)) throw new AuthError('auth_required');
    const receipt = this.options.gates.decide(caller, taskId, gateId, body, requestKey(req));
    await this.options.gates.drain(gateId);
    return receipt;
  }

  taskMessage(req: FastifyRequest, ref: string, body: TaskNoteBody) {
    const { caller, session } = this.identity(req);
    if (!this.sessionActive(session)) throw new AuthError('auth_required');
    if (this.options.preview || !this.options.controlPlane) throw new ProjectAccessError('not_found');
    const taskId = this.authorizeTask(caller,ref);
    return recordTaskNote(this.options.controlPlane.store,this.options.access,caller,taskId,body,'web',requestKey(req));
  }

  async taskAction(req: FastifyRequest, ref: string, body: { expectedVersion: number; answers?: AnswersBody['answers'] }) {
    const actions = this.options.taskActions;
    if (!actions) throw new ProjectAccessError('not_found');
    const { caller, session } = this.identity(req);
    if (!this.sessionActive(session)) throw new AuthError('auth_required');
    const task = this.options.access.requireTaskOperator(caller, ref);
    const key = requestKey(req);
    if (body.answers === undefined && this.options.controlPlane && !actions.isBound(task.id) &&
        this.options.controlPlane.getSession(task.id).allowedActions?.includes('retry')) {
      const recovered = await this.options.controlPlane.retry(task.id, body, key);
      return recovered.body;
    }
    const receipt = body.answers === undefined
      ? actions.retry(caller, task.id, body, key)
      : actions.answer(caller, task.id, { expectedVersion: body.expectedVersion, answers: body.answers }, key);
    await actions.drain(receipt.operationId);
    return receipt;
  }

  async reconcilePublish(req: FastifyRequest, cp: ControlPlane, ref: string, body: { expectedVersion: number }) {
    if (!this.options.taskActions) throw new ProjectAccessError('not_found');
    const { caller, session } = this.identity(req);
    const authorize = () => {
      if (!this.sessionActive(session)) throw new AuthError('auth_required');
      return this.options.access.requireTaskOperator(caller, ref);
    };
    const task = authorize();
    if (!this.options.taskActions.isBound(task.id)) throw new ProjectAccessError('not_found');
    const key = 'p1.publish.' + requestHash([caller.issuer, caller.subjectId, task.project_id, task.id, requestKey(req)]);
    const result = await cp.reconcileP1PublishSession(task.id, body, key, authorize);
    authorize();
    return { ...this.sessionView(req, task.id, cp.getSession(task.id)), outcome: result.body.outcome };
  }

  sessionView(req: FastifyRequest, ref: string, value: ReturnType<ControlPlane['getSession']>) {
    const { caller } = this.identity(req);
    const taskId = this.authorizeTask(caller, ref);
    const task = this.options.access.task(taskId);
    const actions = this.options.taskActions;
    const canOperate = Boolean(actions && !this.options.preview && this.options.access.allows(caller, 'operate_task', {
      projectId: task.project_id, kind: 'task', taskId,
    }));
    const waiting = value.task.state === 'waiting' && value.task.waitReason;
    const canAnswer = Boolean(canOperate && waiting === 'question' && actions?.hasCurrentAuthority(taskId));
    // Tasks created before P1 task bindings still expose the control-plane retry action.
    // Keep them actionable in the P1 workbench and let taskAction route the retry through
    // the existing session recovery path.
    const legacyRetry = Boolean(this.options.controlPlane && actions && !actions.isBound(taskId) && value.allowedActions?.includes('retry'));
    const canRetry = Boolean(canOperate && value.task.state === 'failed' && (actions?.canRetry(taskId) || legacyRetry));
    const canReconcilePublish = Boolean(canOperate && waiting === 'publish' && actions?.hasCurrentAuthority(taskId));
    const canDecideDelivery = !this.options.preview && this.options.access.allows(caller, 'decide_delivery', {
      projectId: task.project_id, kind: 'task', taskId,
    });
    const canRetryDesignHandoff = Boolean(this.options.start && !this.options.preview && caller.kind === 'user' &&
      this.options.access.allows(caller, 'dispatch', { projectId: task.project_id, kind: 'project' }));
    const approvableGateIds = this.options.gates ? value.session.gates.filter(g => g.state === 'pending' &&
      this.options.access.allows(caller, 'approve_gate', { projectId: task.project_id, kind: 'gate', taskId, resourceId: g.id }))
      .map(g => g.id) : [];
    const growth = this.options.growth?.growth;
    const verification = this.options.preview?.workbench.verificationForTask(taskId);
    const deliveries = verification ? value.deliveries.map((delivery) => {
      const version = verification.get(delivery.version);
      return version?.kind === delivery.kind && version.reportHash === delivery.reportHash
        ? { ...delivery, previewVerification: version.verification } : delivery;
    }) : value.deliveries;
    const handling = this.options.preview ? undefined : this.options.attention?.().forTask(caller, taskId);
    const canRemind = Boolean(handling && !handling.actionableByMe && handling.handlers.length && this.reminders?.available(task.project_id));
    const handoffs = this.options.handoffs?.view(caller, task, Boolean(this.chat));
    const canMessage = !!this.options.controlPlane && !this.options.preview && !value.task.archivedAt && !value.task.deletedAt &&
      !value.task.groupDissolvedAt && this.options.access.allows(caller,'operate_task',{projectId:task.project_id,kind:'task',taskId});
    return { ...value, deliveries, ...(handoffs ? { workHandoffs: handoffs } : {}), ...(handling ? { handling } : {}), p1Features: { ...this.features(), canMessage, canDecideDelivery, canRetryDesignHandoff, approvableGateIds, canAnswer, canRetry, canReconcilePublish, canRemind,
      canEditBudget: canOperate && caller.subjectId === task.responsible_user_id }, deliveryDecisions: this.options.decisions.forTask(taskId), session: {
      ...value.session, memoryTrails: this.options.preview ? [] : growth?.visibleMemoryTrails(caller, taskId) ?? [],
      memories: growth?.visibleTaskMemories(taskId) ?? [], proposedMemories: growth?.visibleTaskProposals(taskId) ?? [],
    } };
  }

  streamActive(req: FastifyRequest, ref: string): boolean {
    const known = this.identities.get(req);
    if (!known || !this.sessionActive(known.session)) return false;
    try { this.authorizeTask(known.caller, ref); return true; } catch { return false; }
  }

  budgetCaller(req: FastifyRequest, ref?: string) {
    const { caller, session } = this.identity(req);
    if (!this.sessionActive(session)) throw new AuthError('auth_required');
    if (this.options.preview) throw new ProjectAccessError('forbidden');
    if (ref !== undefined) {
      const task = this.options.access.requireTaskOperator(caller, ref);
      if (task.responsible_user_id !== caller.subjectId) throw new ProjectAccessError('forbidden');
    }
    return caller;
  }

  /** 偏好存储使用的账号键：签发方与账号 ID。 */
  userKey(req: FastifyRequest): string {
    const { caller } = this.identity(req);
    return `${caller.issuer}\u0000${caller.subjectId}`;
  }

  collaborationIdentity(req: FastifyRequest) {
    const { session } = this.identity(req);
    return { userId: session.userId, active: () => this.sessionActive(session) };
  }

  chatIdentity(req: FastifyRequest) {
    const { caller,session } = this.identity(req);
    const active=()=>this.sessionActive(session);
    const {cliRead, preview, controlPlane, access, groupHistory} = this.options;
    const identity = {owner:this.userKey(req), active};
    if (preview || session.provider === 'wps' || caller.kind !== 'user') return identity;
    const history: PersonalHistory = async (op, valid) => {
      if (!active() || !valid() || !controlPlane) return;
      if (op.kind === 'notes') return myNotes(controlPlane.store.database, access, caller, op);
      return groupHistory?.(caller, op, () => active() && valid());
    };
    return {...identity, history, ...(cliRead ? {wps:(operation:WpsCliRead) => cliRead(caller,operation,active)} : {})};
  }

  private handoffChat(req: FastifyRequest, handoffs: P1Handoffs, taskRef: string) {
    const { caller, session } = this.identity(req);
    const task = handoffs.requireDraftAuthority(caller, taskRef);
    return {
      owner: JSON.stringify(['handoff', this.userKey(req), task.id]),
      active: () => this.sessionActive(session) && handoffs.canDraft(caller, task),
      handoff: () => handoffs.draftContext(task.id),
    };
  }

  projectScope(req: FastifyRequest): readonly string[] {
    return this.options.access.visibleProjectIds(this.identity(req).caller);
  }

  employeeViewer(req: FastifyRequest) {
    if (this.options.preview) return undefined;
    const { caller, session } = this.identity(req);
    if (!this.sessionActive(session)) throw new AuthError('auth_required');
    return { userId: session.userId, isAdmin: this.options.operations?.isPlatformAdmin(caller) ?? false };
  }

  employeeProjectPermissions(req: FastifyRequest, cp: ControlPlane, employeeId: string) {
    const viewer = this.employeeViewer(req);
    if (!viewer) throw new ProjectAccessError('not_found');
    const employee = cp.store.getEmployee(employeeId);
    if (!employee) throw new ProjectAccessError('not_found');
    const access = readEmployeeAccess(cp.store, employeeId, viewer.userId, this.projectScope(req), viewer.isAdmin);
    if (!access) throw new ProjectAccessError('forbidden');
    const caller = this.identity(req).caller;
    ensureEmployeeProjectPermissions(cp.store.database);
    const permissions = listEmployeeProjectPermissions(cp.store.database, employeeId).filter(item =>
      this.options.access.allows(caller, 'manage_project', { projectId: item.projectId, kind: 'project' }));
    return { employeeId, version: employee.version, permissions };
  }

  updateEmployeeProjectPermissions(req: FastifyRequest, cp: ControlPlane, employeeId: string, projectId: string) {
    const viewer = this.employeeViewer(req);
    if (!viewer) throw new ProjectAccessError('not_found');
    const access = readEmployeeAccess(cp.store, employeeId, viewer.userId, this.projectScope(req), viewer.isAdmin);
    if (!access) throw new ProjectAccessError('forbidden');
    this.projectOwner(req, projectId);
    const body = projectPermission.parse(req.body);
    try {
      ensureEmployeeProjectPermissions(cp.store.database);
      return updateEmployeeProjectPermission(cp.store.database, employeeId, projectId, body);
    } catch (error) {
      if (error instanceof Error && error.message === 'employee_project_not_assigned') throw new ProjectAccessError('not_found');
      if (error instanceof Error && error.message === 'employee_version_conflict') throw new ProjectAccessError('version_conflict');
      throw error;
    }
  }

  async overview(req: FastifyRequest, cp: ControlPlane, selfService?: PersonalRepositoryPolicy) {
    const before = this.streamScope(req);
    if (!before) throw new AuthError('auth_required');
    const value = await cp.overview(before, this.employeeViewer(req));
    const after = this.streamScope(req);
    if (!after) throw new AuthError('auth_required');
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new ProjectAccessError('forbidden');
    const preview = this.options.preview;
    const { caller } = this.identity(req);
    const manageableProjectIds = new Set(preview ? [] : after.filter((projectId) =>
      this.options.access.allows(caller, 'manage_project', { projectId, kind: 'project' })));
    return preview ? { ...value, preview: {
      preparedAt: preview.preparedAt,
      sourceModifiedAt: preview.sourceModifiedAt,
      recentResults: preview.workbench.recentResults(after),
    } } : { ...value, ...this.withHandling(caller, value), ...cp.runtimeStatus(), ...(this.options.handoffs ? { handoffInbox: this.options.handoffs.inbox(caller) } : {}),
      dispatchableProjectIds: this.options.start ? after.filter((projectId) =>
      this.options.access.allows(caller, 'dispatch', { projectId, kind: 'project' })) : [],
    manageableProjectIds: [...manageableProjectIds],
    projects: value.projects.map(project => manageableProjectIds.has(project.id)
      ? { ...project, knowledgeAccess: cp.projectKnowledgeAccess(project.id) } : project),
    projectRegistration: {
      ...(this.options.meetingAccess?{wpsConnector:true}:{}),
      ...(selfService ? { selfService } : {}),
      allowed: canRegisterProject(cp.store.database, caller, this.options.platformAdmins ?? []),
      issuer: caller.issuer,
    } };
  }

  private withHandling(caller: CallerContext, value: { sessions?: { inbox: Array<{ id: string }>; active: Array<{ id: string }>; recent: Array<{ id: string }> } }) {
    const attention = this.options.attention?.();
    if (!attention || !value.sessions) return {};
    let budget = MAX_ATTENTION_ITEMS;
    const add = <T extends { id: string }>(items: T[]) => items.map((item) => {
      if (budget <= 0) return item;
      budget -= 1;
      const handling = attention.forTask(caller, item.id);
      return handling ? { ...item, handling } : item;
    });
    return { sessions: { inbox: add(value.sessions.inbox), active: value.sessions.active, recent: value.sessions.recent } };
  }

  users(req: FastifyRequest, cp: ControlPlane) {
    return projectOwnerDirectory(cp.store.database, this.identity(req).caller, this.options.platformAdmins ?? [], req.query);
  }

  createProject(req: FastifyRequest, cp: ControlPlane) {
    const { caller, session } = this.identity(req);
    if (!this.sessionActive(session)) throw new AuthError('auth_required');
    return registerOwnedProject(cp, caller, this.options.platformAdmins ?? [], req.body, requestKey(req));
  }

  personalRepositorySession(req: FastifyRequest,oidcOnly=false) {
    const { caller, session } = this.identity(req);
    const guard = () => {
      if (this.options.preview || (oidcOnly&&session.provider==='wps') || caller.kind !== 'user' || !this.sessionActive(session)) throw new AuthError('auth_required');
    };
    guard();
    return { caller, guard, sessionHash: session.tokenHash };
  }

  repositoryActor(req: FastifyRequest, cp: ControlPlane) {
    const { caller, session } = this.identity(req);
    const admins = this.options.platformAdmins ?? [];
    const guard = () => {
      if (!this.sessionActive(session)) throw new AuthError('auth_required');
      if (!canRegisterProject(cp.store.database, caller, admins)) throw new ProjectAccessError('forbidden');
    };
    const register: RegisterRepository = (body, save) => {
      const result = registerOwnedProject(cp, caller, admins, body, body.requestId, save);
      return (result.body as { project: { id: string; name: string } }).project;
    };
    guard();
    return { actor: this.userKey(req), guard, register };
  }

  webCheckOwner(req: FastifyRequest, projectId: string) {
    const { caller, session } = this.identity(req);
    const requireOwner = (employeeId?: string) => {
      if (!this.sessionActive(session) || this.options.preview) throw new ProjectAccessError('forbidden');
      this.options.access.require(caller, 'manage_project', { projectId, kind: 'project' });
      if (employeeId) this.options.access.require(caller, 'dispatch', { projectId, resourceId: employeeId, kind: 'employee' });
    };
    requireOwner();
    return { projectId, user: caller.subjectId, issuer: caller.issuer, requireOwner };
  }

  projectOwner(req: FastifyRequest, projectId: string): CallerContext {
    const { caller } = this.identity(req);
    this.options.access.require(caller, 'manage_project', { projectId, kind: 'project' });
    return caller;
  }

  requireProjectRead(req: FastifyRequest, projectId: string): void {
    this.options.access.require(this.identity(req).caller, 'read', { projectId, kind: 'project' });
  }

  streamScope(req: FastifyRequest): readonly string[] | undefined {
    const known = this.identities.get(req);
    if (!known || !this.sessionActive(known.session)) return undefined;
    return this.options.access.visibleProjectIds(known.caller);
  }

  async hire(req: FastifyRequest) {
    const roles = this.options.employeeRoles;
    if (!roles) throw new ProjectAccessError('not_found');
    const body = CreateEmployeeV3Body.parse(req.body);
    const { caller, session } = this.identity(req);
    const verifyProjects = () => {
      for (const projectId of body.projectIds) this.options.access.require(caller, 'manage_project', { projectId, kind: 'project' });
    };
    verifyProjects();
    const templates = z.array(employeeTemplate).max(100).parse(await roles.list(caller, body.projectIds));
    if (!this.sessionActive(session)) throw new AuthError('auth_required');
    verifyProjects();
    const template = templates.find((item) => item.id === (body.templateId ?? 'fullstack-engineer'));
    if (!template || (body.templateVersion && body.templateVersion !== template.revision) || !body.skills.every((skill) => template.skills.includes(skill))) throw new ProjectAccessError('forbidden');
    return roles.hire(caller, { ...body, templateId: template.id }, template, requestKey(req));
  }

  platformMetrics(req: FastifyRequest): boolean {
    return !this.options.preview && Boolean(this.options.operations?.isPlatformAdmin(this.identity(req).caller));
  }

  requirePlatformAdmin(req: FastifyRequest): CallerContext {
    const { caller, session } = this.identity(req);
    if (!this.sessionActive(session)) throw new AuthError('auth_required');
    if (!this.platformMetrics(req)) throw new ProjectAccessError('forbidden');
    return caller;
  }

  runtimeIntegrations(req: FastifyRequest, cp: ControlPlane) {
    if (!this.platformMetrics(req)) throw new ProjectAccessError('forbidden');
    return cp.runtimeIntegrations();
  }

  updateRuntimeIntegrations(req: FastifyRequest, cp: ControlPlane) {
    if (!this.platformMetrics(req)) throw new ProjectAccessError('forbidden');
    const value = RuntimeIntegrations.parse(req.body);
    return cp.saveRuntimeIntegrations(value);
  }

  metricsScope(req: FastifyRequest, projectId?: string): { authorizedProjectIds: readonly string[]; includeFalsePass: boolean } {
    const { caller } = this.identity(req);
    if (projectId !== undefined) this.options.access.require(caller, 'read', { projectId, kind: 'project' });
    return { authorizedProjectIds: this.options.access.visibleProjectIds(caller), includeFalsePass: !this.options.preview && Boolean(this.options.falsePass) };
  }

  audit(req: FastifyRequest, query: AuditQuery) {
    const { caller } = this.identity(req);
    const scopedQuery = query.taskId === undefined ? query : { ...query, taskId: this.authorizeTask(caller, query.taskId) };
    return this.options.access.auditForProjects(this.projectScope(req), scopedQuery);
  }

  observations(req: FastifyRequest, taskId: string) {
    if (!this.options.observations) throw new ProjectAccessError('not_found');
    return this.options.observations.list(this.identity(req).caller, taskId);
  }

  register(app: FastifyInstance): void {
    const meetingJobs = new WpsMeetingJobs();
    app.addHook('onClose', () => meetingJobs.close());
    this.options.wpsWeb?.register(app, meetingJobs);
    app.get('/api/wps/meeting-status', async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { session } = this.identity(req);
      const query = MeetingStatusQuery.safeParse(req.query).data;
      if (!query) throw new ProjectAccessError('validation');
      this.requireProjectRead(req, query.projectId);
      return meetingJobs.status(reply, session, query.projectId, query.requestId);
    });
    const roles = this.options.employeeRoles;
    if (roles && this.options.start && !this.options.preview) app.post('/api/employees/:id/onboarding', async (req, reply) => {
      const { projectId, requestId } = OnboardingRequest.parse(req.body);
      const employeeId = (req.params as {id:string}).id;
      const startedBy = this.cardDispatcher(req,projectId);
      const { body,source } = onboardingSession(projectId,employeeId,requestId,startedBy);
      const result = await this.start(req,body,source);
      return reply.code(202).send(result);
    });
    if (roles) app.get('/api/employee-templates', async (req) => {
      const { caller, session } = this.identity(req);
      const projects = this.projectScope(req);
      const templates = z.array(employeeTemplate).max(100).parse(await roles.list(caller, projects));
      if (!this.sessionActive(session)) throw new AuthError('auth_required');
      if (JSON.stringify(projects) !== JSON.stringify(this.projectScope(req))) throw new ProjectAccessError('forbidden');
      return { templates };
    });
    if (this.options.growth) registerP1GrowthRoutes(app, this.options.growth, (req) => this.identity(req).caller);
    if (this.options.integrations) registerP1IntegrationRoutes(app, this.options.integrations, (req) => {
      const { caller, session } = this.identity(req);
      return { caller, sessionActive: () => this.sessionActive(session) };
    });
    app.get('/api/auth/login', async (req, reply) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
      const { returnTo } = loginQuery.parse(req.query);
      if (this.options.wpsWeb?.matches(req)) {
        const target = new URL('login', this.options.redirectUri);
        if (returnTo) target.searchParams.set('returnTo', returnTo);
        return reply.header('Location', target.href).code(303).send();
      }
      const transactionToken = readAuthCookie(req.headers.cookie, this.options.auth.cookies.login);
      const result = await this.options.auth.login({ ...(returnTo === undefined ? {} : { returnTo }), ...(transactionToken ? { transactionToken } : {}) });
      return reply.header('Set-Cookie', result.cookies).header('Location', result.location).code(303).send();
    });
    app.get('/api/auth/callback', async (req, reply) => {
      if (this.options.wpsWeb?.matches(req)) throw new AuthError('forbidden');
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
      const url = new URL(this.options.redirectUri);
      const queryStart = req.url.indexOf('?');
      if (queryStart !== -1) url.search = req.url.slice(queryStart);
      const transactionToken = readAuthCookie(req.headers.cookie, this.options.auth.cookies.login);
      const sessionToken = readAuthCookie(req.headers.cookie, this.options.auth.cookies.session);
      const result = await this.options.auth.callback({ url, ...(transactionToken ? { transactionToken } : {}), ...(sessionToken ? { sessionToken } : {}) });
      return reply.header('Set-Cookie', result.cookies).header('Location', result.location).code(303).send();
    });
    app.post('/api/wps/connection', async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { caller, session } = this.identity(req);
      const form = WpsConnectionRequest.safeParse(req.body).data;
      if (!form || req.url.includes('?')) throw new AuthError('validation');
      if(session.provider==='wps' || this.options.preview)throw new AuthError('forbidden');
      const result = await this.options.meetingAccess?.(caller, form, () => this.sessionActive(session));
      if (!result || !this.sessionActive(session)) throw new AuthError('forbidden');
      return WpsConnection.parse(result);
    });
    app.post('/api/wps/hosted', async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { caller, session } = this.identity(req);
      const form = WpsHostedRequest.safeParse(req.body).data;
      if (!form || req.url.includes('?')) throw new AuthError('validation');
      this.cardDispatcher(req, form.projectId);
      const read = async () => {
        const result = await this.options.hosted?.(caller, form, () => this.sessionActive(session));
        if (!result || !this.sessionActive(session)) throw new AuthError('forbidden');
        return WpsHostedResult.parse(result);
      };
      return form.ticket ? meetingJobs.run(req, reply, session, form.projectId, read) : read();
    });
    app.post('/api/wps/meeting-import', { bodyLimit: 192 * 1024 }, async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { caller, session } = this.identity(req);
      const meetings=this.options.wpsMeeting??this.options.wpsWeb;
      if (!meetings || session.provider === 'wps' || this.options.preview) throw new AuthError('forbidden');
      const form = WpsMeetingImport.safeParse(req.body).data ??
        (this.options.wpsMeeting && WpsMeetingConfirmation.safeParse(req.body).data);
      if (!form || req.url.includes('?')) throw new AuthError('validation');
      this.cardDispatcher(req, form.projectId);
      return meetingJobs.run(req, reply, session, form.projectId, async () => {
        const result = await meetings.importMeeting(caller, form, () => this.sessionActive(session));
        if (!result || !this.sessionActive(session)) throw new AuthError('forbidden');
        return WpsMeetingGrantResult.parse(result);
      });
    });
    app.get('/api/wps/meeting-entry', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { caller, session } = this.identity(req);
      const query = WpsMeetingGrant.pick({ projectId: true }).safeParse(req.query).data;
      if (!query) throw new AuthError('validation');
      if(session.provider==='wps'||this.options.preview)return {launch:null};
      if(this.options.wpsMeeting){
        return this.options.wpsMeeting.hasMeetingGrant(caller,query.projectId) ? {launch:null,personal:this.options.wpsMeeting.importOnly?'import_only':true} : {launch:null};
      }
      const launch = this.options.wpsWeb?.meetingEntry(caller, query.projectId) ?? null;
      return WpsMeetingEntry.parse({ launch });
    });
    app.get('/api/auth/me', async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { caller, session: { userId, displayName, csrfToken, provider } } = this.identity(req);
      const platformAdmin = Boolean(this.options.operations?.isPlatformAdmin(caller)) && !this.options.preview;
      return { userId, displayName, csrfToken, platformAdmin, features: this.features(), ...(provider === 'wps' ? { provider } : {}) };
    });
    app.post('/api/auth/logout', async (req, reply) => {
      const { session } = this.identity(req);
      return reply.header('Cache-Control', 'no-store').header('Set-Cookie', this.sessionAuth(session).logout(session)).code(204).send();
    });
    app.get('/api/projects/:id/members', async (req) => {
      return this.options.memberships.list(this.identity(req).caller, (req.params as { id: string }).id);
    });
    app.get('/api/projects/:id/member-candidates', async (req) => {
      return this.options.memberships.candidates(this.identity(req).caller, (req.params as { id: string }).id);
    });
    app.get('/api/employees/:id/project-permissions', async (req) => {
      return this.employeeProjectPermissions(req, this.options.controlPlane!, (req.params as { id: string }).id);
    });
    app.put('/api/employees/:id/project-permissions/:projectId', async (req) => {
      const params = req.params as { id: string; projectId: string };
      return this.updateEmployeeProjectPermissions(req, this.options.controlPlane!, params.id, params.projectId);
    });
    app.put('/api/projects/:id/members/:userId', async (req) => {
      const { id, userId: target } = req.params as { id: string; userId: string };
      const result = this.options.memberships.put(this.identity(req).caller, id, target, memberPut.parse(req.body), requestKey(req));
      await this.options.onMemberChange?.(id, target);
      return result;
    });
    app.delete('/api/projects/:id/members/:userId', async (req) => {
      const { id, userId: target } = req.params as { id: string; userId: string };
      const data = memberDelete.parse(req.body);
      const result = this.options.memberships.delete(this.identity(req).caller, id, target, {
        expectedVersion: data.expectedVersion, ...(data.transferToUserId ? { transferToUserId: data.transferToUserId } : {}),
      }, requestKey(req));
      await this.options.onMemberChange?.(id, target);
      return result;
    });
    app.post('/api/sessions/:id/attention/remind', async (req) => {
      if (!this.reminders) throw new ProjectAccessError('not_found');
      requestKey(req);
      return this.reminders.remind(this.identity(req).caller, (req.params as { id: string }).id);
    });
    app.put('/api/sessions/:id/responsible-user', async (req) => {
      return this.options.memberships.assign(this.identity(req).caller, (req.params as { id: string }).id, assignment.parse(req.body), requestKey(req));
    });
    const handoffs = this.options.handoffs;
    if (handoffs) {
      app.post(handoffDecision, async (req, reply) => {
        const { id, handoffId } = req.params as { id: string; handoffId: string };
        handoffs.decide(this.identity(req).caller, id, z.uuid().parse(handoffId), DecideHandoff.parse(req.body).decision);
        return reply.code(204).send();
      });
      const chat = this.chat;
      if (chat) {
        registerChat(app, chat, (req) => this.handoffChat(req, handoffs, (req.params as { taskId: string }).taskId), handoffChatCollection);
        app.post(handoffCollection, async (req, reply) => {
          const { id } = req.params as { id: string };
          const body = SendHandoff.parse(req.body);
          const scope = this.handoffChat(req, handoffs, id);
          const turn = chat.get(scope.owner, body.chatId).turns.find(turn => turn.id === body.turnId);
          if (turn?.state !== 'completed') throw new ProjectAccessError('handoff_draft_required');
          const draft = HandoffMarkdown.safeParse(turn.reply);
          if (!draft.success) throw new ProjectAccessError('handoff_draft_required');
          handoffs.send(this.identity(req).caller, id, body, draft.data);
          return reply.code(204).send();
        });
      }
    }
    const comments = this.options.comments;
    if (comments) {
      app.get('/api/sessions/:id/deliveries/compare', async (req) => {
        const { from, to } = compareQuery.parse(req.query);
        return comments.compare(this.identity(req).caller, { taskId: (req.params as { id: string }).id, fromVersion: from, toVersion: to });
      });
      app.get('/api/sessions/:id/deliveries/:deliveryVersion/comments', async (req) => ({ comments: comments.list(this.identity(req).caller, deliveryRef(req)) }));
      app.post('/api/sessions/:id/deliveries/:deliveryVersion/comments', async (req) => comments.add(this.identity(req).caller,
        { ...deliveryRef(req), ...commentBody.parse(req.body) }, requestKey(req)));
    }
    const falsePass = this.options.falsePass;
    if (falsePass) {
      app.get('/api/sessions/:id/deliveries/:deliveryVersion/false-pass', async (req) => falsePass.history(this.identity(req).caller, deliveryRef(req)));
      app.put('/api/sessions/:id/deliveries/:deliveryVersion/false-pass', async (req) => falsePass.mark(this.identity(req).caller,
        { ...deliveryRef(req), ...falsePassMark.parse(req.body) }, requestKey(req)));
      app.delete('/api/sessions/:id/deliveries/:deliveryVersion/false-pass', async (req) => falsePass.revoke(this.identity(req).caller,
        { ...deliveryRef(req), ...falsePassRevoke.parse(req.body) }, requestKey(req)));
    }
    const observations = this.options.observations;
    if (observations) app.get('/api/sessions/:id/observations/:observationId/screenshot', async (req, reply) => {
      const { id, observationId } = req.params as { id: string; observationId: string };
      reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
      const { caller, session } = this.identity(req);
      const result = await observations.readScreenshot(caller, id, observationId, () => this.sessionActive(session));
      if (result.status !== 'available') throw new ProjectAccessError('not_found');
      return reply.header('Content-Length', result.byteLength).type(result.contentType).send(result.stream);
    });
  }
}
