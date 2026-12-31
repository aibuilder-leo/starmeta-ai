import { git } from './git';
import { hasRoom } from './control-plane/sandbox-budget';
import type { DesktopPilot } from './desktop/pilot';
import type { ReadOnlyRounds } from './chat/discussion';
import { skillReview, decideSkill } from './control-plane/private-skills';
import type { SkillDecision, TaskCardRules, ParallelRules } from '@starmeta-ai/contracts/rd';
import type { CardSource } from './chat/task-start';
import type { DeliveryDecisionBody, P1DecisionContext } from './p1/delivery-decisions';
import type {
  CallerContext, AnswersBody, AgentCapability, InboundEnvelope, WpsSettings,
} from '@starmeta-ai/contracts/rd';
import type { Db } from './db';
import type { P1GateTransitionInput } from './p1/gate-decisions';
import type { P1TaskActions } from './p1/task-actions';
import type { WorkRequest } from './p1/start-requests';
import type { CompiledEmployeeConfiguration } from './agent-config';
import { SkillCatalog } from './skill-catalog';
import {
  type ExecutionCommand, type GatePolicy, type SessionListQuery, RdError, httpStatusFor,
  type LocalMemoryListQuery, type CreateMemoryBody, type CorrectMemoryBody, type InstallSkillBody, type WpsMessage,
  type WpsAction, type TaskKind, type ProjectCommand, type AcceptanceCheck, type DeliveryKind,
  type TaskListView, type CreateSessionBody, type CreateEmployeeV2Body, type CreateEmployeeV3Body,
  type UpdateEmployeeSkillsBody, type GateDecisionBody, type CreateTriggerBody,
  type FireTriggerBody, type RotateTriggerTokenBody, type TriggerStateBody, type UpdateTriggerBody, type UpdateProjectCloudBody,
  type UpdateProjectRetrospectiveBody,
  type UpdateProjectKnowledgeBody, type SetSessionRunnerBody, type ReconcilePublishBody,
  type SystemKind, type SetTeamBody, type TeamTask, type DeployTarget, type ProposalDecisionBody,
} from '@starmeta-ai/contracts/rd';
import type { Publisher, PublishResult } from './publisher';
import type { AgentRuntime } from './runtime';
import type { CodeHost } from './codehost';
import type { CreateProjectBody } from '@starmeta-ai/contracts/rd';
import type { RepositoryConnections } from './repositories/connections';
import type { EvidenceRow, PlanRow, RunRow, Store, TaskRow } from './store';
import type { TriggerRow } from './automation-store';
import type { InboundOptions, InboundResult } from './inbound';
import type { Workspace } from './workspace';
import { resolveDeliveryBaseline } from './control-plane/delivery-baseline';
import type { DeliveryBaselineRef } from '@starmeta-ai/contracts/rd';
import type { LocalRunner } from './runners/local';
import type { RemoteRunner } from './runners/remote';
import { FakeWorkstationProvider, type WorkstationProvider } from './providers/workstation';
import type { SandboxProvider } from './providers/sandbox';
import { FakeBrowserProvider, type BrowserProvider } from './providers/browser';
import { ObservationService, type ObserveRuntime } from './observations';
import type { TeamToolkit } from './runtime-proxy';
import { FakePipeline, type PipelineProvider } from './pipeline';
import { ReleaseService, type ReleaseToolkit, type ReleaseView } from './release';
import type { BackupManifest } from './backup';
import type { KnowledgeSearchClient } from './knowledge/agentkit';
import { memorySyncClientFromEnv, type RemoteMemorySyncClient } from './knowledge/memory-provider';
import * as sessions from './control-plane/sessions';
import * as authority from './control-plane/authority';
import * as team from './control-plane/team';
import * as maintenance from './control-plane/maintenance';
import * as changeRequests from './control-plane/change-requests';
import { DesignHandoffs } from './control-plane/design-stage';
import * as teamTimelineModule from './control-plane/team-timeline';
import * as employeeStatsModule from './control-plane/employee-stats';
import * as evaluations from './control-plane/employee-evaluations';
import * as sandboxes from './control-plane/sandboxes';
import { hasRoom as hasSandboxRoom } from './control-plane/sandbox-budget';
import * as employees from './control-plane/employees';
import { changeEmployeeProject, stopSuspendedAssignments, type ProjectChange } from './control-plane/employee-projects';
import * as overview from './control-plane/overview';
import * as projects from './control-plane/projects';
import * as systems from './control-plane/systems';
import * as duties from './control-plane/duties';
import * as memory from './control-plane/memory';
import * as sessionView from './control-plane/session-view';
import * as gates from './control-plane/gates';
import * as release from './control-plane/release';
import * as deliveries from './control-plane/deliveries';
import { configuration, environment, type PublishReconcileOutcome } from './control-plane/shared';
import type { ServerConfigView, ControlPlaneDeps } from './control-plane/deps';
import { readRuntimeIntegrations, saveRuntimeIntegrations, type RuntimeIntegrationsValue } from './p1/runtime-integrations';

export type { ServerConfigView } from './control-plane/deps';
export { failureAttentionText, FAILURE_ATTENTION_TEXT, GENERIC_FAILURE_ATTENTION_TEXT } from './control-plane/overview';

export class ControlPlane {
  private readonly deps: ControlPlaneDeps;
  readonly designHandoffs = new DesignHandoffs(this);
  private readonly state: ControlPlaneDeps['state'] = { p1Active: false, shuttingDown: false, reconciling: undefined };
  private readonly configurations = new Map<string, CompiledEmployeeConfiguration>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly drives = new Map<string, Promise<void>>();
  private readonly budgetAborts = new Map<string, 'wall_ms' | 'model_cost'>();
  /** R2: at most one publish reconciliation per session (auto scheduler and manual entry share this). */
  private readonly publishReconciles = new Map<string, Promise<PublishReconcileOutcome>>();

  /** 每个工作项串行执行的沙箱回收；调度器与停止路径共享，`shutdown` 会等待全部完成。 */
  private readonly sandboxReleases = new Map<string, Promise<void>>();
  /** 回收未确认的退避：沙箱 id → 已尝试次数与最早重试时间（技术方案 9.2）。 */
  private readonly sandboxReleaseRetries = new Map<string, { attempts: number; nextAt: number }>();
  private readonly skillCatalog: SkillCatalog;
  /** v3 工位提供方；默认本机模拟实现，测试可替换以注入故障（失败只置 needs_setup，不回退）。 */
  workstationProvider: WorkstationProvider = new FakeWorkstationProvider();
  /** v3 工位浏览器提供方；只访问已登记系统的同源页面，测试可替换以注入故障。 */
  readonly browserProvider: BrowserProvider;
  /** v3 页面观察留存（文字 / 截图文件与 `observations` 行）。 */
  readonly observations: ObservationService;
  /** v3 非生产发布的平台规则（清单校验、触发、回读与回看）；默认模拟流水线。 */
  readonly releases: ReleaseService;
  /** 分析报告可引用的“平台读到过的变更”：按工作项记录 `starmate_changes_recent` 的返回值。 */
  private readonly recentChangeRefs = new Map<string, Set<string>>();


  background = false;

  get workTimeoutMs() { return this.runtime.workTimeoutMs ?? null; }

  async dispatchQueued(): Promise<void> {
    return sessions.dispatchQueued(this.deps);
  }
  async reconcileP1Children(): Promise<void> {
    return team.reconcileP1Children(this.deps);
  }

  async shutdown(skipLegacyWork = false) {
    return maintenance.shutdown(this.deps, skipLegacyWork);
  }

  constructor(
    readonly store: Store,
    private readonly runtime: AgentRuntime,
    readonly publisher: Publisher,
    private readonly workspace: Workspace,
    private readonly view: ServerConfigView,
    readonly localRunner: LocalRunner,
    readonly remoteRunner: RemoteRunner,
    private readonly knowledge: KnowledgeSearchClient,
    private readonly integrationHook?: (input: { parentWorkspace: string; home: string; childKey: string }) => void,
    /** v3 沙箱提供方；未装配时 v3 工作项创建与执行都明确失败（不回退本机后端）。 */
    readonly sandboxProvider?: SandboxProvider,
    /** v3 代码托管出口；评审工作项创建、MR 读取与评论发布都只经它（默认模拟实现）。 */
    readonly codeHost?: CodeHost,
    /** v3 流水线出口；发布只经它（默认模拟实现，不发真实请求）。 */
    readonly pipelineProvider: PipelineProvider = new FakePipeline(),
    workstationProvider?: WorkstationProvider,
    browserProvider?: BrowserProvider,
    private readonly memorySync: RemoteMemorySyncClient = memorySyncClientFromEnv(),
    repositoryConnections?: RepositoryConnections,
  ) {
    this.skillCatalog = new SkillCatalog(workspace.dataDir);
    if (workstationProvider) this.workstationProvider = workstationProvider;
    // v3 默认全模拟：工位浏览器与观察留存都在数据目录下，不依赖外部系统。
    this.browserProvider = browserProvider ?? new FakeBrowserProvider({ dataDir: workspace.dataDir });
    this.observations = new ObservationService({ store, dataDir: workspace.dataDir });
    this.releases = new ReleaseService({ store, pipeline: pipelineProvider, ...(codeHost ? { codeHost } : {}) });
    this.deps = {
      store, view, runtime, publisher, localRunner, remoteRunner, repositoryConnections,
      configurations: this.configurations, sandboxProvider, workspace,
      controllers: this.controllers, memorySync, skillCatalog: this.skillCatalog, knowledge,
      state: this.state, sandboxReleases: this.sandboxReleases,
      sandboxReleaseRetries: this.sandboxReleaseRetries, releases: this.releases,
      drives: this.drives, integrationHook, codeHost, observations: this.observations,
      recentChangeRefs: this.recentChangeRefs, publishReconciles: this.publishReconciles,
      inBackground: () => this.background, budgetAborts: this.budgetAborts,
      browserProvider: this.browserProvider, workstationProvider: () => this.workstationProvider,
      inbound: { store, ingestEnvelope: (envelope, triggerId, options) => this.ingestEnvelope(envelope, triggerId, options) },
      lifecycle: {
        drive: (taskId, epoch) => this.drive(taskId, epoch),
        dispatch: (taskId, epoch) => sessions.dispatch(this.deps, taskId, epoch),
        onSessionSettled: (taskId) => sessions.onSessionSettled(this.deps, taskId),
        stop: (ref, body, key) => this.stop(ref, body, key),
        prepareSession: (body, session) => sessions.prepareSession(this.deps, body, session),
        insertPreparedSession: (body, request, prepared, session, sandbox) => sessions.insertPreparedSession(this.deps, body, request, prepared, session, sandbox),
        createSession: (body, key) => this.createSession(body, key),
        answer: (ref, input, key) => this.answer(ref, input, key),
        recover: (ref, body, key) => this.recoverSession(ref, body, key),
        decideGate: (ref, gateId, body, key, via) => this.decideGate(ref, gateId, body, key, via),
        interrupt: (taskId, runId) => sessions.interrupt(this.deps, taskId, runId),
        reworkFromInbound: (task, text) => deliveries.reworkFromInbound(this.deps, task, text),
        gate: (task, runId, allowVerifying) => gates.gate(this.deps, task, runId, allowVerifying),
        beginScopeUpgrade: (task, comment) => sessions.beginScopeUpgrade(this.deps, task, comment),
      },
    };
  }

  enableDesktop(pilot: DesktopPilot) { this.deps.desktop = pilot; }

  enableTeamReview(rounds: ReadOnlyRounds) {
    if (!rounds.simulated) this.deps.reviewRounds = rounds;
  }

  boot(skipLegacyWork = false): void {
    return maintenance.boot(this.deps, skipLegacyWork);
  }

  async recoverP1InterruptedWork(): Promise<void> {
    return sessions.recoverP1InterruptedWork(this.deps);
  }

  /**
   * v2-lite 首包：空数据目录启动时预置唯一的“全栈研发”员工。
   * 已有员工时绝不新增或覆盖；紧急停用时不创建；固定 requestId 保证重复启动幂等。
   * 失败只写审计（不含内部细节）并保留待配置状态，不阻止服务启动。
   *
   * X3（F7）：员工表非空时不再直接返回。若预置员工停在 needs_setup（环境问题导致首次就绪检查失败），
   * 每次启动对它做一次与 retrySetup 相同的就绪检查，用户修好环境后重启即可恢复；
   * 其他员工一律不动，紧急停用开启时不重试，一次启动只重试一次、不循环。
   */
  async ensurePresetEmployee(): Promise<void> {
    return employees.ensurePresetEmployee(this.deps);
  }

  changeEmployeeProject(input: ProjectChange, key: string | undefined, guard: Parameters<typeof changeEmployeeProject>[3]) {
    return changeEmployeeProject(this.deps, input, key, guard);
  }

  stopSuspendedAssignments(projectId: string, userId: string) {
    return stopSuspendedAssignments(this.deps, projectId, userId);
  }

  async reconcileExecutions(now: Date): Promise<void> {
    return sessions.reconcileExecutions(this.deps, now);
  }

  /**
   * 创建员工（PRD FR-3.1～3.4）。同时接受 v2 与 v3 请求体：v3 带 `skills`（能力范围）
   * 与 `responsibility`（职责细化），模板只作为上限；重复提交按 requestId 幂等，
   * 任一步失败都在原记录上重试，不会多出一名员工。
   */
  async createEmployee(body: {
    requestId: string;
    name: string;
    templateId: string;
    scopeText?: string;
    templateVersion?: string;
    projectId: string;
    environmentId: string;
  } | CreateEmployeeV2Body | CreateEmployeeV3Body, key: string | undefined, ownerUserId?: string, guard?: () => void) {
    return employees.createEmployee(this.deps, body, key, ownerUserId, guard);
  }

  async retrySetup(id: string, key: string | undefined) {
    return employees.retrySetup(this.deps, id, key);
  }

  async setEmployeeState(id: string, body: { expectedVersion: number; state: 'paused' | 'disabled' | 'ready' }, key: string | undefined) {
    return employees.setEmployeeState(this.deps, id, body, key);
  }

  async listEmployees(projectIds?: readonly string[], viewer?: overview.EmployeeViewer) {
    return overview.listEmployees(this.deps, projectIds, viewer);
  }

  async getEmployee(id: string, projectIds?: readonly string[], viewer?: overview.EmployeeViewer) {
    return overview.getEmployee(this.deps, id, projectIds, viewer);
  }

  /**
   * 员工“连接与权限”只读视图（PRD FR-3.11～3.13）：逐系统展示账号标识、读范围、
   * 登录状态与“不能做的事”。接口永不接收、不返回凭证；凭证只由管理员通过服务端配置。
   */
  employeeConnections(id: string, visibleProjectIds?: readonly string[], authorized = false) {
    return overview.employeeConnections(this.deps, id, visibleProjectIds, authorized);
  }

  listProjects(projectIds?: readonly string[]) {
    return overview.listProjects(this.deps, projectIds);
  }

  registerProject(id: string, body: {
    requestId: string;
    name: string;
    repoPath: string;
    displayHttpUrl?: string;
    baseBranch?: string;
    commands?: ProjectCommand[];
    protectedPaths?: string[];
    conventionsRef?: string;
    conventionsText?: string;
    codeHostKind?: 'fake' | 'gitlab' | 'github';
    remoteProjectRef?: string;
  }, reuseExisting = false) {
    return projects.registerProject(this.deps, id, body, reuseExisting);
  }

  async createProject(body: Parameters<ControlPlane['registerProject']>[1], key?: string) {
    return projects.createProject(this.deps, body, key);
  }

  registerLocalRepository(id: string, body: CreateProjectBody, save: (projectId: string) => void) {
    return this.store.database.tx(() => {
      const { project } = this.registerProject(id, body);
      save(id);
      projects.recordLocalProject(this.deps, id, body.name);
      return project;
    });
  }

  projectKnowledgeAccess(id: string) {
    return projects.projectKnowledgeAccess(this.deps, id);
  }

  async updateProjectKnowledge(id: string, body: UpdateProjectKnowledgeBody, key?: string, caller?: CallerContext) {
    return projects.updateProjectKnowledge(this.deps, id, body, key, caller);
  }

  listRunners() {
    return overview.listRunners(this.deps);
  }

  async updateProjectCloud(id: string, body: UpdateProjectCloudBody, key?: string, caller?: CallerContext) {
    return projects.updateProjectCloud(this.deps, id, body, key, caller);
  }

  async updateProjectRetrospective(id: string, body: UpdateProjectRetrospectiveBody, key?: string, caller?: CallerContext) {
    return projects.updateProjectRetrospective(this.deps, id, body, key, caller);
  }

  async listTemplates() {
    return overview.listTemplates();
  }

  listEnvironments() {
    return overview.listEnvironments(this.deps);
  }

  async webCheckHead(projectId: string, employeeId: string) {
    const project = this.store.mustProject(projectId);
    authority.assertP1DiscoveryRead(this.deps, project, employeeId);
    const settings = JSON.parse(project.settings_json);
    const origin = git(project.repo_path, ['remote', 'get-url', 'origin'], this.deps.workspace.dataDir).stdout.trim();
    const repositories = this.deps.repositoryConnections;
    if (settings.codeHostKind !== 'github' && !/github\.com[:/]/i.test(origin) &&
        !repositories?.connection(projectId)?.remote.includes('github.com/')) return;
    if (!repositories) throw Error('github_head_unavailable');
    return repositories.analysisHead(project, { deferPublicCheckout: true });
  }

  webCheckCapacity(projectId: string) {
    return hasRoom(this.deps, projectId, undefined, true);
  }

  async explorationScope(projectId: string, employeeId: string, enterprise: boolean, mode: 'project'|'global' = 'project',
    extra: readonly AgentCapability[] = []) {
    const project = this.store.mustProject(projectId);
    if (enterprise && mode==='global') authority.assertP1DiscoveryRead(this.deps,project,employeeId);
    else if (enterprise) authority.assertP1StartEnvironment(this.deps, project);
    const employee = this.store.mustEmployee(employeeId);
    const bound = employee.active_revision_id && this.store.revision(employee.active_revision_id);
    const compiled = await configuration(this.deps, employee);
    const env = environment(this.deps);
    if (!bound || !compiled || compiled.manifest.bundleHash !== bound.files_sha256 ||
      compiled.manifest.employeeId !== employee.id || compiled.manifest.revisionId !== employee.active_revision_id ||
      !(['read_code', 'submit_report', ...extra] as const).every(cap => env.capabilities.includes(cap) && compiled.template.capabilityCeiling.includes(cap)))
      throw new Error('exploration_scope_unavailable');
    return [...env.protectedPaths, ...JSON.parse(project.protected_paths_json) as string[]];
  }

  async updateEnvironment(id: string, body: { expectedVersion: number; dependencyPolicy?: 'none' | 'approved_commands'; capabilities?: AgentCapability[]; protectedPaths?: string[] }, key?: string) {
    return projects.updateEnvironment(this.deps, id, body, key);
  }

  async updateProject(id: string, body: {
    taskCard?: TaskCardRules;
    parallel?: ParallelRules;
    expectedVersion: number;
    name?: string;
    baseBranch?: string;
    commands?: ProjectCommand[];
    protectedPaths?: string[];
    egress?: string[];
    conventionsText?: string;
    codeHostKind?: 'fake' | 'gitlab' | 'github';
    remoteProjectRef?: string | null;
  }, key?: string, caller?: CallerContext) {
    return projects.updateProject(this.deps, id, body, key, caller);
  }

  // ---------------------------------------------------------------- v3 系统登记（project_systems）

  listProjectSystems(projectId: string) {
    return systems.listProjectSystems(this.deps, projectId);
  }

  async createProjectSystem(projectId: string, body: {
    kind: SystemKind; name: string; url: string; environment: string; accountLabel: string; howTo: string; readOnlyConfirmed: boolean;
  }, key?: string) {
    return systems.createProjectSystem(this.deps, projectId, body, key);
  }

  async updateProjectSystem(projectId: string, systemId: string, body: { expectedVersion: number } & Partial<{
    kind: SystemKind; name: string; url: string; environment: string; accountLabel: string; howTo: string; readOnlyConfirmed: boolean;
  }>, key?: string) {
    return systems.updateProjectSystem(this.deps, projectId, systemId, body, key);
  }

  async deleteProjectSystem(projectId: string, systemId: string, body: { expectedVersion: number }, key?: string) {
    return systems.deleteProjectSystem(this.deps, projectId, systemId, body, key);
  }

  /** 一次性登录会话地址：只给人打开，不进入模型输入，也不保存任何凭证。 */
  async systemLoginSession(projectId: string, systemId: string) {
    return systems.systemLoginSession(this.deps, projectId, systemId);
  }

  /** 登录状态：每次读取都更新 `system_logins`，不可用时返回明确状态而不是缓存。 */
  async systemLoginState(projectId: string, systemId: string, employeeId: string) {
    return systems.systemLoginState(this.deps, projectId, systemId, employeeId);
  }

  /** 每 10 分钟一次登录状态巡检（技术方案 9.2）；调度器按节拍调用。 */
  async patrolSystemLogins(now = new Date()): Promise<void> {
    return systems.patrolSystemLogins(this.deps, now);
  }

  // ---------------------------------------------------------------- v3 分析流程（页面观察）

  /**
   * 页面观察工具的运行期句柄：每次 `open` / `act` 后检查同源；跳出即关闭页面并记
   * 失败观察。模型只能引用平台留存的观察 id，不能自造。
   */
  observeRuntime(task: TaskRow): ObserveRuntime {
    return systems.observeRuntime(this.deps, task);
  }

  // ---------------------------------------------------------------- v3 分析报告转开发工作项

  /** 报告转开发：新建独立开发工作项，来源标明转入，报告作为不可信前序材料注入。 */
  async deriveSession(ref: string, body: { requestId: string; employeeId?: string; goal?: string }, key?: string) {
    return sessions.deriveSession(this.deps, ref, body, key);
  }

  async updateEmployee(id: string, body: { expectedVersion: number; name?: string; scopeText?: string; templateVersion?: string }, key?: string) {
    return employees.updateEmployee(this.deps, id, body, key);
  }

  /**
   * 修改能力范围（PRD FR-3.8、FR-3.10）：生成新的配置版本，只影响之后的新工作项。
   * 收紧立即生效——失去所需能力的在途工作项在下一个检查点被围栏停止（复用撤权/停用路径）；
   * 放宽不改变在途工作项，只对新工作项生效。
   */
  privateSkills(id: string, owner: (project: string) => string, decision?: SkillDecision) {
    return decision ? decideSkill(this.deps, id, decision, owner) : skillReview(this.deps, id, owner);
  }

  async updateEmployeeSkills(id: string, body: UpdateEmployeeSkillsBody, key?: string, guard?: () => void) {
    return employees.updateEmployeeSkills(this.deps, id, body, key, guard);
  }

  async createTask(body: { goal: string; employeeId: string; projectId: string; requestId: string; taskKind?: TaskKind; sourceTaskId?: string; sourceDeliveryVersion?: number }, key: string | undefined) {
    return sessions.createTask(this.deps, body, key);
  }

  deliveryBaseline(projectId: string, input: DeliveryBaselineRef) {
    return resolveDeliveryBaseline(this.store, this.workspace, projectId, input);
  }

  async createSession(body: CreateSessionBody, key: string | undefined, cardSource?: CardSource) {
    return sessions.createSession(this.deps, body, key, cardSource);
  }

  async prepareP1Start(body: WorkRequest, caller: CallerContext, deferContextFreeze = false) {
    return sessions.prepareP1Start(this.deps, body, caller, deferContextFreeze);
  }

  async wakeP1Start(command: Extract<ExecutionCommand, { kind: 'start' }>): Promise<void> {
    return sessions.wakeP1Start(this.deps, command);
  }

  listTriggers() {
    return overview.listTriggers(this.deps);
  }
  getTrigger(id: string) {
    return overview.getTrigger(this.deps, id);
  }
  inboundSettings() {
    return duties.inboundSettings(this.deps);
  }

  wpsSettings(): WpsSettings {
    return duties.wpsSettings(this.deps);
  }

  updateWpsSettings(settings: WpsSettings) {
    return duties.updateWpsSettings(this.deps, settings);
  }

  async ingestWps(message: WpsMessage): Promise<InboundResult> {
    return duties.ingestWps(this.deps, message);
  }

  async actWps(action: WpsAction) {
    return duties.actWps(this.deps, action);
  }

  getWpsSource(ref: string) {
    return duties.getWpsSource(this.deps, ref);
  }

  async createTrigger(body: CreateTriggerBody, key: string | undefined) {
    return duties.createTrigger(this.deps, body, key);
  }

  async updateTrigger(id: string, body: UpdateTriggerBody, key: string | undefined) {
    return duties.updateTrigger(this.deps, id, body, key);
  }

  async rotateTriggerToken(id: string, body: RotateTriggerTokenBody, key: string | undefined) {
    return duties.rotateTriggerToken(this.deps, id, body, key);
  }

  async setTriggerState(id: string, body: TriggerStateBody, key: string | undefined) {
    return duties.setTriggerState(this.deps, id, body, key);
  }

  verifyTriggerToken(triggerId: string, token: string, localToken: string): boolean {
    return duties.verifyTriggerToken(this.deps, triggerId, token, localToken);
  }

  async fireTrigger(triggerId: string, body: FireTriggerBody) {
    return duties.fireTrigger(this.deps, triggerId, body);
  }

  async ingestEnvelope(envelope: InboundEnvelope, triggerId: string, options: InboundOptions = {}) {
    return duties.ingestEnvelope(this.deps, envelope, triggerId, options);
  }

  // ---------------------------------------------------------------- 值守职责与提议（S2–S3）

  /** 值守页：职责总表（FR-7.5）。只读；连续失败与最近一次运行一起返回。 */
  listDuties(projectIds?: readonly string[]) {
    return duties.listDuties(this.deps, projectIds);
  }

  private proposalView(task: TaskRow) {
    return duties.proposalView(this.deps, task);
  }

  /** 待处理提案：未处理期间同一事由不重复提案（FR-6.28）。 */
  listProposals() {
    return duties.listProposals(this.deps);
  }

  /**
   * 提案决定（FR-6.27）：同意开工生成独立的开发工作项（独立授权与计划）；不做则关闭。
   * 两种决定都不改提案本身的工作项类型，也不产生仓库写入。
   */
  async decideProposal(ref: string, body: ProposalDecisionBody, key: string | undefined): Promise<{
    status: number; body: { proposal: ReturnType<ControlPlane['proposalView']>; session: unknown };
  }> {
    return duties.decideProposal(this.deps, ref, body, key);
  }

  /** 统一入站入口（S2）：GitLab 事件由合成验签、去重后按规则映射；正文只作数据。 */
  async ingestGitlabInbound(payload: unknown, eventType: string, uuid: string) {
    return duties.ingestGitlabInbound(this.deps, payload, eventType, uuid);
  }

  /** GitHub Webhook 入站入口：HMAC-SHA256 验签后按同一去重/限流/类型锁规则投递。 */
  async ingestGithubInbound(payload: unknown, eventType: string, deliveryId: string) {
    return duties.ingestGithubInbound(this.deps, payload, eventType, deliveryId);
  }

  /**
   * 值守轮询（FR-7.6）：连续失败达到规则的连续失败上限时自动暂停，由人恢复；
   * 成功一次即清零。只改规则状态，不重跑失败的工作项。
   */
  async patrolTriggerFailures(): Promise<void> {
    return duties.patrolTriggerFailures(this.deps);
  }

  /**
   * 每日备份（技术方案 9.1）：`VACUUM INTO` 一致快照 + 摘要清单 + 完整性校验，
   * 只保留最近 7 份。同一 UTC 日期只做一次；失败只记审计（不含路径与错误原文）。
   */
  /** T19：每 10 分钟只读核对一次已通过交付的 PR/MR 合并状态。 */
  private changeRequestSync: Promise<number> | undefined;
  async syncChangeRequests(now = new Date(), force = false): Promise<number> {
    if (this.changeRequestSync) return 0;
    const last = this.deps.state.lastChangeRequestSyncAt;
    if (!force && last !== undefined && now.getTime() - last < changeRequests.CHANGE_REQUEST_SYNC_INTERVAL_MS) return 0;
    this.deps.state.lastChangeRequestSyncAt = now.getTime();
    this.changeRequestSync = changeRequests.syncChangeRequests(this.deps, now);
    try { return await this.changeRequestSync; } finally { this.changeRequestSync = undefined; }
  }

  async runDailyBackup(now = new Date()): Promise<BackupManifest | null> {
    return maintenance.runDailyBackupIfDue(this.deps, now);
  }

  /** 跳过的定时只记一次运行记录，不补跑（FR-7.8）：调度器在没有可创建工作项时调用。 */
  recordMissedSlot(trigger: TriggerRow, slotKey: string, at: Date): void {
    return duties.recordMissedSlot(this.deps, trigger, slotKey, at);
  }

  async timeoutQuestions(now: Date, timeoutMs: number): Promise<void> {
    return sessions.timeoutQuestions(this.deps, now, timeoutMs);
  }

  /** 分页读取留存输出（`after` 为上一页最后一条的 seq）。 */
  sandboxOutputView(sessionRef: string, sandboxId: string, afterSeq = 0) {
    return sandboxes.sandboxOutputView(this.deps, sessionRef, sandboxId, afterSeq);
  }

  /** 相对固定基线的改动：有界、脱敏；读取失败即不可用，不返回缓存的旧内容。 */
  sandboxDiff(sessionRef: string, sandboxId: string) {
    return sandboxes.sandboxDiff(this.deps, sessionRef, sandboxId);
  }

  /** 等待本进程内所有沙箱回收结束（停止、关机与测试用）。 */
  async settleSandboxReleases(): Promise<void> {
    return sandboxes.settleSandboxReleases(this.deps);
  }

  canReserveTrial(projectId: string) {
    return !this.deps.state.shuttingDown && hasSandboxRoom(this.deps, projectId);
  }

  /**
   * 沙箱对账（技术方案 9.2）：启动时与每分钟对 `acquiring` / `releasing` /
   * `release_unconfirmed` 调用提供方 `reconcile`；回收未确认的按退避持续重试。
   */
  async reconcileSandboxes(now = new Date(), p1Only = false): Promise<void> {
    return sandboxes.reconcileSandboxes(this.deps, now, p1Only);
  }

  /** 孤儿沙箱：工作项已终态但沙箱未 `released` 的，发起回收。 */
  async reclaimOrphanSandboxes(p1Only = false): Promise<void> {
    return sandboxes.reclaimOrphanSandboxes(this.deps, p1Only);
  }

  getTask(ref: string) {
    return overview.getTask(this.deps, ref);
  }

  listTasks(view: TaskListView, projectIds?: readonly string[]) {
    return overview.listTasks(this.deps, view, projectIds);
  }

  listSessions(value: TaskListView | SessionListQuery, projectIds?: readonly string[]) {
    return overview.listSessions(this.deps, value, projectIds);
  }

  getSession(ref: string) {
    return sessionView.getSession(this.deps, ref);
  }

  // ---------------------------------------------------------------- 团队（S5，平台权威 A7）

  /** 团队视图：成员（含各自沙箱）、共享任务板、交接记录与成员会话上待处理的闸门。 */
  recordEvaluation(id: string, body: evaluations.EvaluationBody, createdBy: string) {
    return evaluations.recordEvaluation(this.deps, id, body, createdBy);
  }

  employeeStats(id: string, days: number, projectIds?: readonly string[], authorized = false) {
    return employeeStatsModule.employeeStats(this.deps, id, days, projectIds, undefined, authorized);
  }

  teamTimeline(ref: string, after?: string, before?: string, view?: 'conversation' | 'work') {
    return teamTimelineModule.teamTimeline(this.deps, ref, after, before, view);
  }

  teamView(ref: string) {
    return team.teamView(this.deps, ref);
  }

  /** 设置团队成员（组长固定为根工作项员工）；成员必须就绪并绑定同一项目。 */
  async setTeam(ref: string, body: SetTeamBody, key: string | undefined) {
    return team.setTeam(this.deps, ref, body, key);
  }

  async createTeamTask(ref: string, body: { key?: string; subject: string; description: string; kind: TeamTask['kind'];
    ownerEmployeeId?: string | null; writeScopes?: string[]; blockedBy?: string[] }, key: string | undefined) {
    return team.createTeamTask(this.deps, ref, body, key);
  }

  async updateTeamTask(ref: string, teamTaskId: string, body: { expectedRevision: number; subject?: string; description?: string;
    ownerEmployeeId?: string | null; state?: TeamTask['state']; kind?: TeamTask['kind']; writeScopes?: string[]; blockedBy?: string[] }, key: string | undefined) {
    return team.updateTeamTask(this.deps, ref, teamTaskId, body, key);
  }

  /** 成员消息（send_message）：落到 `team_handoffs`，由成员会话的下一个回合作为不可信同事消息注入。 */
  async teamHandoff(ref: string, body: { fromEmployeeId: string; toEmployeeId: string; text: string; ref?: string | null }, key: string | undefined) {
    return team.teamHandoff(this.deps, ref, body, key);
  }

  /**
   * 为团队成员创建子会话（spawn_teammate）：员工是成员自己，授权快照取
   * “成员能力 ∩ 任务写入范围 ∩ 根工作项计划范围”，在自己的沙箱里执行。
   */
  async spawnTeammate(ref: string, body: { employeeId: string; requestId?: string; taskId?: string }, key: string | undefined) {
    return team.spawnTeammate(this.deps, ref, body, key);
  }

  /** 团队工具名到平台团队权威的映射；成员名必须是名单内成员。 */
  teamToolkitFor(task: TaskRow): TeamToolkit | undefined {
    return team.teamToolkitFor(this.deps, task);
  }

  getGatePolicy() {
    return gates.getGatePolicy(this.deps);
  }

  // ---------------------------------------------------------------- 非生产发布（S4）

  releaseToolkitFor(task: TaskRow): ReleaseToolkit | undefined {
    return release.releaseToolkitFor(this.deps, task);
  }

  /** 项目发布环境清单（只读）；Web 发布目标核对卡片据此渲染，生产目标不可发布。 */
  listDeployTargets(projectId: string) {
    return release.listDeployTargets(this.deps, projectId);
  }

  /** 整体替换发布环境清单（S4）；`expectedVersion` 是项目版本，避免覆盖别人的清单。 */
  async replaceDeployTargets(projectId: string, body: { expectedVersion: number; targets: DeployTarget[] }, key: string | undefined) {
    return release.replaceDeployTargets(this.deps, projectId, body, key);
  }

  /** 发布记录视图：目标是清单里的条目；清单被删时按存储值展示，不伪造清单内。 */
  getRelease(releaseId: string): { release: ReleaseView } {
    return release.getRelease(this.deps, releaseId);
  }

  /**
   * 请求发布（技术方案 7.4）：
   * 1. 清单外 / 生产 / 未验证提交 / 不可达提交一律拒绝，流水线触发次数为 0；
   * 2. `autoApprove=false` 时开 `nonprod_release` 闸门（卡片字段全部由平台生成），未批准不触发；
   * 3. 写发布记录后触发；结果不明进入 `waiting/publish`，先只读回读，不重复触发。
   */
  async requestRelease(ref: string, body: { targetId: string; sha: string; expectedVersion?: number }): Promise<{
    status: number; body: { release: ReleaseView };
  }> {
    return release.requestRelease(this.deps, ref, body);
  }

  /**
   * 只读核对：`in_progress` / `succeeded` 视为已触发，不重复触发；`conflict` 失败；
   * `not_triggered` 才允许重新请求。
   */
  async reconcileRelease(releaseId: string, key: string | undefined) {
    return release.reconcileRelease(this.deps, releaseId, key);
  }

  /**
   * 回看（技术方案 7.4 第 5 条）：至少一条成功的观察才算正常；否则记录只能是
   * `anomaly` 并转“等你处理”。回看不改变已发布的提交，也不调用回滚。
   */
  async watchRelease(releaseId: string, body: { observationIds: string[]; note?: string }, key: string | undefined) {
    return release.watchRelease(this.deps, releaseId, body, key);
  }

  listMemories(filter: LocalMemoryListQuery = {}) {
    return memory.listMemories(this.deps, filter);
  }

  getMemory(id: string) {
    return memory.getMemory(this.deps, id);
  }

  createMemory(body: CreateMemoryBody, key?: string) {
    return memory.createMemory(this.deps, body, key);
  }

  correctMemory(id: string, body: CorrectMemoryBody, key?: string) {
    return memory.correctMemory(this.deps, id, body, key);
  }

  async changeMemory(id: string, body: { expectedVersion: number; purge?: boolean }, event: 'forget' | 'restore' | 'confirm', key?: string) {
    return memory.changeMemory(this.deps, id, body, event, key);
  }

  async finalizeMemoryPurges(): Promise<void> {
    return memory.finalizeMemoryPurges(this.deps);
  }

  exportMemories(filter: { scope?: string; scopeRef?: string; format?: string }) {
    return memory.exportMemories(this.deps, filter);
  }

  listSkillCatalog() {
    return memory.listSkillCatalog(this.deps);
  }
  listInstalledSkills() {
    return memory.listInstalledSkills(this.deps);
  }
  listLocalSkills() {
    return memory.listLocalSkills(this.deps);
  }
  async installSkill(body: InstallSkillBody, key?: string) {
    return memory.installSkill(this.deps, body, key);
  }
  async removeSkill(id: string, key?: string) {
    return memory.removeSkill(this.deps, id, key);
  }
  async packageSkill(ref: string, key?: string) {
    return memory.packageSkill(this.deps, ref, key);
  }
  async editLocalSkill(id: string, body: { expectedVersion: number; title: string; summary: string; content: string }, key?: string) {
    return memory.editLocalSkill(this.deps, id, body, key);
  }
  async activateLocalSkill(id: string, body: { expectedVersion: number }, key?: string) {
    return memory.activateLocalSkill(this.deps, id, body, key);
  }

  async updateGatePolicy(policy: GatePolicy, key: string | undefined) {
    return gates.updateGatePolicy(this.deps, policy, key);
  }

  async decideGate(ref: string, gateId: string, body: GateDecisionBody, key: string | undefined, via: 'web' | 'im_wps' = 'web') {
    return gates.decideGate(this.deps, ref, gateId, body, key, via);
  }

  applyP1Gate(db: Db, input: Readonly<P1GateTransitionInput>): number {
    return gates.applyP1Gate(this.deps, db, input);
  }

  async wakeP1Gate(taskId: string, version: number, epoch: number): Promise<void> {
    return gates.wakeP1Gate(this.deps, taskId, version, epoch);
  }

  pending(projectIds?: readonly string[]) {
    return overview.pending(this.deps, projectIds);
  }

  /** Persist the answer and continue the same run. Dispatch happens only after commit. */
  applyP1Answer(task: TaskRow, answers: AnswersBody['answers'], assumed: boolean, now: Date): void {
    return sessions.applyP1Answer(this.deps, task, answers, assumed, now);
  }

  async answer(ref: string, input: AnswersBody, key: string | undefined) {
    return sessions.answer(this.deps, ref, input, key);
  }

  async savePlan(ref: string, body: { expectedVersion: number; acceptance?: string[]; acceptanceChecks?: AcceptanceCheck[]; allowedPaths?: string[]; delivery?: DeliveryKind }, key: string | undefined) {
    return sessions.savePlan(this.deps, ref, body, key);
  }

  async start(ref: string, body: { expectedVersion: number; planVersionId: string }, key: string | undefined) {
    return sessions.start(this.deps, ref, body, key);
  }

  async message(ref: string, body: { expectedVersion: number; text: string; upgrade?: boolean; openRelated?: boolean; forceContinue?: boolean }, key: string | undefined) {
    return sessions.message(this.deps, ref, body, key);
  }

  async stop(ref: string, body: { expectedVersion: number; intent: 'pause' | 'cancel' }, key: string | undefined) {
    return sessions.stop(this.deps, ref, body, key);
  }

  async resume(ref: string, body: { expectedVersion: number }, key: string | undefined) {
    return sessions.resume(this.deps, ref, body, key);
  }

  async retry(ref: string, body: { expectedVersion: number }, key: string | undefined) {
    return sessions.retry(this.deps, ref, body, key);
  }

  async setSessionRunner(ref: string, body: SetSessionRunnerBody, key: string | undefined) {
    return sessions.setSessionRunner(this.deps, ref, body, key);
  }

  canRetryP1(task: TaskRow): boolean {
    return sessions.canRetryP1(this.deps, task);
  }


  async autoRetryFailedP1(now = new Date(), actions?: Pick<P1TaskActions, 'retryAutomatically'>): Promise<number> {
    return sessions.autoRetryFailedP1(this.deps, now, actions);
  }

  /** Called inside the same transaction as the retry operation. Workspace and sandbox IO happens after commit. */
  applyP1Retry(task: TaskRow, previous: RunRow, operationId: string): { runId: string; sourceEvidenceId: string | null } {
    return sessions.applyP1Retry(this.deps, task, previous, operationId);
  }

  async wakeP1TaskAction(taskId: string, runId: string, epoch: number, operationId: string): Promise<void> {
    return sessions.wakeP1TaskAction(this.deps, taskId, runId, epoch, operationId);
  }

  async retireP1TaskAction(taskId: string, runId: string, epoch: number, operationId: string): Promise<void> {
    return sessions.retireP1TaskAction(this.deps, taskId, runId, epoch, operationId);
  }

  async recoverSession(ref: string, body: { expectedVersion: number; runner?: 'local' | 'cloud' }, key: string | undefined) {
    return sessions.recoverSession(this.deps, ref, body, key);
  }

  async decide(ref: string, deliveryVersion: number, body: DeliveryDecisionBody, key: string | undefined, context?: P1DecisionContext) {
    const result = await deliveries.decide(this.deps, ref, deliveryVersion, body, key, context);
    if (body.decision === 'accept') await this.designHandoffs.accepted(this.store.mustTaskByRef(ref), deliveryVersion);
    return result;
  }

  /** Upgrade queued intents from the previous P1 format before their first dispatch. Historical uncertain writes stay in reconciliation. */
  bindLegacyQueuedRework(command: Extract<ExecutionCommand, { kind: 'rework' }>): void {
    return deliveries.bindLegacyQueuedRework(this.deps, command);
  }

  isDrivingTask(taskId: string): boolean {
    return sessions.isDrivingTask(this.deps, taskId);
  }

  /** Claim the transaction-bound run. A restart can resume an acknowledged run only before its first attempt. */
  async wakeP1Rework(command: ExecutionCommand): Promise<void> {
    return deliveries.wakeP1Rework(this.deps, command);
  }

  async replayPublish(ref: string, key: string | undefined) {
    return deliveries.replayPublish(this.deps, ref, key);
  }

  eventsAfter(ref: string, afterId: number) {
    return overview.eventsAfter(this.deps, ref, afterId);
  }

  // ---------------------------------------------------------------- v3 界面聚合与改正（复核 F7/F10/F15）

  /**
   * 工作台一次读取（复核 F7）：把会话、员工、项目、连接、值守与“等你处理”聚合成一个响应，
   * 并带每名有在途工作项的员工的终端末 4 行。只读；任何子读取失败都只影响对应字段。
   */
  async overview(projectIds?: readonly string[], viewer?: overview.EmployeeViewer) {
    return overview.overview(this.deps, projectIds, viewer);
  }

  runtimeStatus() {
    return overview.runtimeStatus(this.deps);
  }

  runtimeIntegrations() {
    return readRuntimeIntegrations({ store: this.store, knowledge: this.knowledge, sandboxProvider: this.sandboxProvider });
  }

  saveRuntimeIntegrations(value: RuntimeIntegrationsValue) {
    saveRuntimeIntegrations(this.store, value);
    return this.runtimeIntegrations();
  }

  /** 分析工作项的页面观察留存（复核 F10）：文字只作数据返回，截图给 artifact 引用。 */
  listObservations(ref: string) {
    return overview.listObservations(this.deps, ref);
  }

  /**
   * 创建后 1 分钟内改正工作项类型（FR-5.4，复核 F15）：只允许 v3 工作项、尚未公示计划、
   * 且类型映射后的`taskKind`与当前一致或可安全转换；改类型只影响之后的理解与执行。
   */
  async changeWorkKind(ref: string, body: { expectedVersion: number; workKind: 'code' | 'review' | 'analysis'; mergeRequestIid?: number }, key: string | undefined) {
    return sessions.changeWorkKind(this.deps, ref, body, key);
  }

  archive(ref: string, body: { expectedVersion: number }, key: string | undefined, actor?: string) {
    return sessions.archive(this.deps, ref, body, key, actor);
  }

  remove(ref: string, body: { expectedVersion: number; confirm: true }, key: string | undefined, actor?: string) {
    return sessions.remove(this.deps, ref, body, key, actor);
  }

  dissolveGroup(ref: string, body: { expectedVersion: number }, key: string | undefined, actor?: string) {
    return sessions.dissolveGroup(this.deps, ref, body, key, actor);
  }

  connections() {
    return overview.connections(this.deps);
  }

  async setKillSwitch(enabled: boolean, key: string | undefined) {
    return sessions.setKillSwitch(this.deps, enabled, key);
  }

  audit(taskId?: string) {
    return overview.audit(this.deps, taskId);
  }

  private async drive(taskId: string, epoch: number): Promise<void> {
    return sessions.drive(this.deps, taskId, epoch);
  }

  private assertEpoch(taskId: string, epoch: number): void {
    return authority.assertEpoch(this.deps, taskId, epoch);
  }

  private async reconcilePublish(task: TaskRow, plan: PlanRow, evidence: EvidenceRow, authorize?: () => void): Promise<PublishResult> {
    return deliveries.reconcilePublish(this.deps, task, plan, evidence, authorize);
  }

  // ---------------------------------------------------------------------------
  // R2 发布结果核对（设计 §3.4 C/D）
  // ---------------------------------------------------------------------------

  /** 手动入口：POST /api/sessions/:id/publish/reconcile（需要 Idempotency-Key）。 */
  async reconcilePublishSession(ref: string, body: ReconcilePublishBody, key: string | undefined) {
    return deliveries.reconcilePublishSession(this.deps, ref, body, key);
  }

  async reconcileP1PublishSession(ref: string, body: ReconcilePublishBody, key: string | undefined, authorize: () => void) {
    return deliveries.reconcileP1PublishSession(this.deps, ref, body, key, authorize);
  }

  /** 自动核对：对到期的 waiting/publish 会话做只读核对（Scheduler 在 reconcileExecutions 之后调用）。 */
  async reconcilePublishes(now: Date, p1Only = false): Promise<void> {
    return deliveries.reconcilePublishes(this.deps, now, p1Only);
  }

}

export function statusOf(error: unknown): { status: number; body: { error: { code: string; message: string; details?: Record<string, unknown> } } } {
  if (error instanceof RdError) {
    return {
      status: httpStatusFor(error.code),
      body: { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } },
    };
  }
  const message = '内部错误，请查看任务失败记录后重试';
  return { status: 500, body: { error: { code: 'conflict', message } } };
}
