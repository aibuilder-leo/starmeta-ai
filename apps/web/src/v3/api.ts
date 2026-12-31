import type { TaskNoteBody, TaskNoteReceipt, GrowthFeedbackItem, ManualConfirmation } from '@starmeta-ai/contracts/rd/browser';
import type { EmployeeProjectChange, UpdateProjectKnowledgeBody } from '@starmeta-ai/contracts/rd';
import { browserRequestId } from '../browser-request-id';
import { EmployeeModelStatus, EmployeeModelView, type EmployeeModelChoice, PersonalProjectResult, type PersonalProjectInput, PersonalRepositoryList, PendingRepository, DirectoryAccounts, type FirstProjectOwner, type GithubAppConnection, type RepositoryConnectionOptions,
  type RepositoryConnectionView, type RepositoryTokenConnection } from '@starmeta-ai/contracts/rd/browser';
import { rdFetch } from '../rd-transport';
import { rd, post, writeRequest } from './http';
import { openOverviewStream, openSessionStream } from './stream';
import type { Connections } from './base-types';
import type { AnswersBody, MemoryRecord, MetricsView, SessionListPage } from '@starmeta-ai/contracts/rd';
import { AuditPage, type CreateSessionBody, SandboxOutputChunk } from '@starmeta-ai/contracts/rd/browser';
import { PersonalBudgetView, TaskBudgetView, type PersonalLimits, type WorkTimeLimits } from '@starmeta-ai/contracts/rd/browser';
import type { NotificationPrefs } from './notifications';
import type {
  DeployTargetView, DutyView, Overview, Project, ProjectSystemView, ProposalView, ReleaseView, SandboxDiffView, SandboxOutputPage,
  SessionCard, SystemLoginView, TeamView, TriggerView, V3Employee, V3Session, RuntimeIntegrationsView,
} from './types';

export { rd, post, openOverviewStream, openSessionStream };
export type { Connections };

export const api = {
  createPersonalProject: async (body: PersonalProjectInput, idempotencyKey: string) => PersonalProjectResult.parse(
    await rd('/api/me/projects', { method: 'POST', body, idempotencyKey })),
  personalRepositories: async (signal: AbortSignal) => PersonalRepositoryList.parse(await rd('/api/me/repositories', { signal })),
  savePersonalRepository: async (url: string, idempotencyKey: string) => {
    const saved = await rd<{ draft: unknown }>('/api/me/repositories', { method: 'POST', body: { url }, idempotencyKey });
    return PendingRepository.parse(saved.draft);
  },
  removePersonalRepository: (id: string) => rd('/api/me/repositories/' + encodeURIComponent(id), { method: 'DELETE', idempotencyKey: browserRequestId() }),
  authorizePersonalRepository: (id: string) => rd<{ url: string }>('/api/me/repositories/' + encodeURIComponent(id) + '/github/start',
    { method: 'POST', body: {}, idempotencyKey: browserRequestId() }),
  repositoryOptions: (signal: AbortSignal) => rd<RepositoryConnectionOptions>('/api/repository-connections/options', { signal }),
  connectRepository: (body: RepositoryTokenConnection, idempotencyKey: string) => rd<{ project: { id: string; name: string } }>(
    '/api/repository-connections', { method: 'POST', body, idempotencyKey }),
  startGithubAuthorization: (body: GithubAppConnection, idempotencyKey: string) => rd<{ url: string }>(
    '/api/repository-connections/github/start', { method: 'POST', body, idempotencyKey }),
  repositoryConnection: (projectId: string, signal?: AbortSignal) => rd<{ connection: RepositoryConnectionView | null }>(
    '/api/projects/' + encodeURIComponent(projectId) + '/repository-connection', { signal }),
  setGithubSource: (projectId: string, enabled: boolean) => rd<unknown>(
    '/api/projects/' + encodeURIComponent(projectId) + '/repository-connection/github-source', { method: 'PUT', body: { enabled } }),
  sessions: (view: 'inbox' | 'active' | 'recent') => rd<{ view: string; tasks: SessionCard[] }>(`/api/sessions?view=${view}`),
  employeeHistory: (employeeId: string, before?: string) => {
    const query = new URLSearchParams({ view: 'all', employeeId });
    if (before) query.set('before', before);
    return rd<SessionListPage<SessionCard>>(`/api/sessions?${query}`);
  },
  metrics: (employeeId?: string, days?: number) => {
    const query = new URLSearchParams();
    if (employeeId) query.set('employeeId', employeeId);
    if (days !== undefined) query.set('days', String(days));
    return rd<MetricsView & { falsePass?: { workItemCount: number; deliveryVersionCount: number;
      deliveries: Array<{ taskId: string; deliveryVersion: number }>; truncated: boolean } }>(`/api/metrics${query.size ? `?${query}` : ''}`);
  },
  session: (id: string) => rd<V3Session>(`/api/sessions/${encodeURIComponent(id)}`),
  createSession: (body: Pick<CreateSessionBody, 'goal' | 'projectId' | 'employeeId' | 'workKind' | 'target' | 'mergeRequestIid' | 'reviewTarget' | 'memberEmployeeIds' | 'desktopMapRevision'> & Partial<Pick<CreateSessionBody, 'runnerPref'>>) =>
    post<{ task: { id: string; publicNumber: string } }>('/api/sessions', body, true),
  message: (id: string, body: TaskNoteBody) => post<Partial<TaskNoteReceipt>>(`/api/sessions/${encodeURIComponent(id)}/messages`, body),
  stop: (id: string, body: { expectedVersion: number; intent: 'pause' | 'cancel' }) => post<unknown>(`/api/sessions/${encodeURIComponent(id)}/stop`, body),
  start: (id: string, body: { expectedVersion: number; planVersionId: string }) => post<unknown>(`/api/tasks/${encodeURIComponent(id)}/start`, body),
  resume: (id: string, body: { expectedVersion: number }) => post<unknown>(`/api/sessions/${encodeURIComponent(id)}/resume`, body),
  decideGate: (id: string, gateId: string, body: { expectedVersion: number; decision: 'approve' | 'reject'; note?: string }) =>
    post<unknown>(`/api/sessions/${encodeURIComponent(id)}/gates/${encodeURIComponent(gateId)}/decision`, body),
  answer: (id: string, body: AnswersBody) =>
    post<unknown>(`/api/sessions/${encodeURIComponent(id)}/answers`, body),
  derive: (id: string, body: { goal?: string } = {}) => post<{ task: { id: string; publicNumber: string } }>(`/api/sessions/${encodeURIComponent(id)}/derive`, body, true),
  sandboxOutput: (id: string, sandboxId: string, after = 0, signal?: AbortSignal) =>
    rd<SandboxOutputPage>(`/api/sessions/${encodeURIComponent(id)}/sandboxes/${encodeURIComponent(sandboxId)}/output?after=${after}`, { signal }),
  overview: (signal?: AbortSignal) => rd<Overview>('/api/overview', { signal }),
  observations: (id: string) => rd<{ observations: Array<{ id: string; systemId: string; url: string; capturedAt: string; textDigest: string; textBytes: number; screenshotArtifactId: string | null; text: string }> }>(`/api/sessions/${encodeURIComponent(id)}/observations`),
  changeWorkKind: (id: string, body: { expectedVersion: number; workKind: 'code' | 'review' | 'analysis'; mergeRequestIid?: number }) =>
    post<unknown>(`/api/sessions/${encodeURIComponent(id)}/work-kind`, body),
  decideDelivery: (id: string, version: number, body: { expectedVersion: number; decision: 'accept' | 'reject' | 'partial'; manualConfirmation?: ManualConfirmation; comment?: string; commentIds?: string[];
    remediationMinutes?: number; memoryFeedback?: GrowthFeedbackItem[]; recurringMemoryRevisionIds?: Array<{ memoryId: string; revision: number }> }) =>
    post<unknown>(`/api/sessions/${encodeURIComponent(id)}/deliveries/${version}/decision`, body),
  retry: (id: string, body: { expectedVersion: number }) => post<unknown>(`/api/sessions/${encodeURIComponent(id)}/retry`, body),
  archive: (id: string, body: { expectedVersion: number }) => post<unknown>(`/api/sessions/${encodeURIComponent(id)}/archive`, body),
  remove: (id: string, body: { expectedVersion: number; confirm: true }) => post<unknown>(`/api/sessions/${encodeURIComponent(id)}/delete`, body),
  dissolveGroup: (id: string, body: { expectedVersion: number }) => post<unknown>(`/api/sessions/${encodeURIComponent(id)}/dissolve`, body),
  reconcilePublish: (id: string, body: { expectedVersion: number }) => post<unknown>(`/api/sessions/${encodeURIComponent(id)}/publish/reconcile`, body),
  sandboxDiff: (id: string, sandboxId: string) =>
    rd<SandboxDiffView>(`/api/sessions/${encodeURIComponent(id)}/sandboxes/${encodeURIComponent(sandboxId)}/diff`),
  employees: () => rd<{ employees: V3Employee[] }>('/api/employees'),
  employee: (id: string) => rd<{ employee: V3Employee }>(`/api/employees/${encodeURIComponent(id)}`),
  employeeTemplates: () => rd<{ templates: Array<{ id: string; name: string; revision: string; position?: 'engineer' | 'test' | 'review'; skills: string[] }> }>('/api/employee-templates'),
  createEmployee: (body: Record<string, unknown>) => post<{ employee: V3Employee }>('/api/employees', body, true),
  changeEmployeeProject: (id: string, projectId: string, method: 'PUT' | 'DELETE', body: EmployeeProjectChange) =>
    writeRequest<{ ok: true }>(`/api/employees/${encodeURIComponent(id)}/projects/${encodeURIComponent(projectId)}`, method, body),
  employeeProjectPermissions: (employeeId: string, signal?: AbortSignal) => rd<{ employeeId: string; version: number; permissions: Array<{ projectId: string; projectName: string; read: boolean; write: boolean; test: boolean; publish: boolean; updatedAt: string }> }>(
    `/api/employees/${encodeURIComponent(employeeId)}/project-permissions`, { signal }),
  updateEmployeeProjectPermissions: (employeeId: string, projectId: string, body: { expectedVersion: number; read: boolean; write: boolean; test: boolean; publish: boolean }) =>
    rd<{ employeeId: string; projectId: string; permissions: { read: boolean; write: boolean; test: boolean; publish: boolean }; version: number }>(
      `/api/employees/${encodeURIComponent(employeeId)}/project-permissions/${encodeURIComponent(projectId)}`, { method: 'PUT', body, idempotencyKey: browserRequestId() }),
  employeeModel: (id: string) => rd<unknown>(`/api/employees/${encodeURIComponent(id)}/model`).then(value => EmployeeModelStatus.parse(value)),
  setEmployeeModel: (id: string, expectedVersion: number, choice: EmployeeModelChoice) =>
    post<unknown>(`/api/employees/${encodeURIComponent(id)}/model`, { expectedVersion, choice }).then(value => EmployeeModelView.parse(value)),
  testEmployeeModel: (id: string, expectedVersion: number, choice: EmployeeModelChoice) =>
    post<{ ok: true; model: string }>(`/api/employees/${encodeURIComponent(id)}/model/test`, { expectedVersion, choice }),
  updateEmployeeSkills: (id: string, body: { expectedVersion: number; skills: string[] }) =>
    post<{ employee: V3Employee }>(`/api/employees/${encodeURIComponent(id)}/skills`, body),
  setEmployeeState: (id: string, body: { expectedVersion: number; state: 'paused' | 'disabled' | 'ready' }) =>
    post<{ employee: V3Employee }>(`/api/employees/${encodeURIComponent(id)}/state`, body),
  retryEmployeeSetup: (id: string) => post<{ employee: V3Employee }>(`/api/employees/${encodeURIComponent(id)}/setup/retry`, {}),
  connections: (id: string) => rd<{ employeeId: string; credentialsAccepted: boolean; codeHost: Record<string, unknown>; systems: Array<Record<string, unknown>>; cannot: string[] }>(`/api/employees/${encodeURIComponent(id)}/connections`),
  projects: () => rd<{ projects: Project[] }>('/api/projects'),
  personalBudget: (signal?: AbortSignal) => rd('/api/me/budget', { signal }).then(data => PersonalBudgetView.parse(data)),
  savePersonalBudget: (expectedVersion: number, limits: PersonalLimits) =>
    rd('/api/me/budget', { method: 'PUT', body: { expectedVersion, limits, confirmed: true },
      idempotencyKey: browserRequestId() }).then(data => PersonalBudgetView.parse(data)),
  taskBudget: (id: string, signal?: AbortSignal) =>
    rd('/api/sessions/' + encodeURIComponent(id) + '/budget', { signal }).then(data => TaskBudgetView.parse(data)),
  saveTaskBudget: (id: string, expectedVersion: number, limits: WorkTimeLimits) =>
    rd('/api/sessions/' + encodeURIComponent(id) + '/budget', { method: 'PUT', body: { expectedVersion, limits, confirmed: true },
      idempotencyKey: browserRequestId() }).then(data => TaskBudgetView.parse(data)),
  notificationPrefs: () => rd<{ prefs: NotificationPrefs }>('/api/me/notification-prefs'),
  saveNotificationPrefs: (prefs: NotificationPrefs) =>
    rd<{ prefs: NotificationPrefs }>('/api/me/notification-prefs', { method: 'PUT', body: prefs, idempotencyKey: browserRequestId() }),
  remindAttention: (taskId: string) => post<{ recipients: number; deduplicated: boolean; remindedAt: string; nextAllowedAt: string }>(
    `/api/sessions/${encodeURIComponent(taskId)}/attention/remind`, {}),
  projectMembers: (projectId: string) => rd<{ version: number; members: Array<{ userId: string; displayName: string; role: 'owner' | 'approver' | 'member' | 'viewer'; version: number }> }>(
    `/api/projects/${encodeURIComponent(projectId)}/members`),
  projectMemberCandidates: (projectId: string, signal?: AbortSignal) => rd<{ candidates: Array<{ userId: string; displayName: string; alreadyMember: boolean }> }>(
    `/api/projects/${encodeURIComponent(projectId)}/member-candidates`, { signal }),
  projectOwnerDirectory: async (query: string, signal: AbortSignal) =>
    DirectoryAccounts.parse(await rd<unknown>('/api/users?' + new URLSearchParams({ query }), { signal })).users,
  createProject: (body: {
    name: string; repoPath: string; displayHttpUrl?: string; firstOwner?: FirstProjectOwner;
    baseBranch?: string; conventionsText?: string; codeHostKind?: 'fake' | 'gitlab' | 'github'; remoteProjectRef?: string;
  }) => post<{ project: Pick<Project, 'id' | 'name'> }>('/api/projects', body, true),
  /** 项目级“代码会检出到云端沙箱”确认（PRD FR-4.2）；首次确认必须带 acknowledgeUpload。 */
  updateProjectCloud: (id: string, body: { expectedVersion: number; allowed: boolean; acknowledgeUpload?: true }) =>
    post<unknown>(`/api/projects/${encodeURIComponent(id)}/cloud`, body),
  /** F4：交付后复盘开关；企业模式下只有项目负责人能改。 */
  saveProjectRetrospective: (id: string, body: { expectedVersion: number; enabled: boolean }) =>
    post<{ project: Project }>(`/api/projects/${encodeURIComponent(id)}/retrospective`, body),
  updateProjectKnowledge: (id: string, body: UpdateProjectKnowledgeBody) =>
    post<{ project: Project }>(`/api/projects/${encodeURIComponent(id)}/knowledge`, body),
  updateProject: (id: string, body: { expectedVersion: number; taskCard?: Project['taskCard']; parallel?: Project['parallel']; name?: string; baseBranch?: string; commands?: unknown[]; protectedPaths?: string[]; egress?: string[]; conventionsText?: string }) =>
    post<{ projects: Project[] }>(`/api/projects/${encodeURIComponent(id)}/config`, body),
  systems: (projectId: string) => rd<{ systems: ProjectSystemView[] }>(`/api/projects/${encodeURIComponent(projectId)}/systems`),
  createSystem: (projectId: string, body: Record<string, unknown>) =>
    post<{ system: ProjectSystemView }>(`/api/projects/${encodeURIComponent(projectId)}/systems`, body),
  updateSystem: (projectId: string, systemId: string, body: Record<string, unknown>) =>
    rd<{ system: ProjectSystemView }>(`/api/projects/${encodeURIComponent(projectId)}/systems/${encodeURIComponent(systemId)}`, { method: 'PUT', body, idempotencyKey: browserRequestId() }),
  deleteSystem: (projectId: string, systemId: string) =>
    rd<unknown>(`/api/projects/${encodeURIComponent(projectId)}/systems/${encodeURIComponent(systemId)}`, { method: 'DELETE', idempotencyKey: browserRequestId() }),
  loginSession: (projectId: string, systemId: string) =>
    post<{ url: string; expiresAt: string }>(`/api/projects/${encodeURIComponent(projectId)}/systems/${encodeURIComponent(systemId)}/login`, {}),
  loginState: (projectId: string, systemId: string, employeeId: string) =>
    rd<{ state: SystemLoginView['state']; checkedAt: string | null }>(`/api/projects/${encodeURIComponent(projectId)}/systems/${encodeURIComponent(systemId)}/login-state?employeeId=${encodeURIComponent(employeeId)}`),
  /** 项目发布环境清单（S4 核对卡片）；读取失败即入口未接通，界面不渲染。 */
  deployTargets: (projectId: string) =>
    rd<{ targets: DeployTargetView[] }>(`/api/projects/${encodeURIComponent(projectId)}/deploy-targets`),
  replaceDeployTargets: (projectId: string, body: { expectedVersion: number; targets: Array<{ id: string; name: string; class: 'nonprod'; trigger: { ref: string; variables: Record<string, string> }; watch: { systemIds: string[]; minutes: number }; autoApprove: boolean }> }) =>
    rd<{ targets: DeployTargetView[] }>(`/api/projects/${encodeURIComponent(projectId)}/deploy-targets`, { method: 'PUT', body, idempotencyKey: browserRequestId() }),
  /** 非生产发布记录：目标、提交、流水线观察与回看结论。 */
  release: (id: string) => rd<{ release: ReleaseView }>(`/api/releases/${encodeURIComponent(id)}`),
  /** 发布结果核对：只读回读远端状态，不重复触发。 */
  reconcileRelease: (id: string) => post<{ release: ReleaseView; result: string }>(`/api/releases/${encodeURIComponent(id)}/reconcile`, {}),
  /** 回看：至少一条成功的观察才算正常。 */
  watchRelease: (id: string, body: { observationIds: string[]; note?: string }) =>
    post<{ release: ReleaseView; outcome: 'ok' | 'anomaly'; missingSystemIds: string[] }>(`/api/releases/${encodeURIComponent(id)}/watch`, body),
  triggers: () => rd<{ triggers: TriggerView[] }>('/api/triggers'),
  createTrigger: (body: Record<string, unknown>) => post<{ trigger: TriggerView; apiToken?: string }>('/api/triggers', body, true),
  rotateTriggerToken: (id: string, expectedVersion: number) => post<{ trigger: TriggerView; apiToken?: string }>(`/api/triggers/${encodeURIComponent(id)}/token`, { expectedVersion }),
  updateTrigger: (id: string, body: Record<string, unknown>) => post<{ trigger: TriggerView }>(`/api/triggers/${encodeURIComponent(id)}/config`, body),
  /** 团队任务板（S5）：成员（含各自沙箱）、共享任务、交接记录与成员闸门。 */
  team: (id: string) => rd<TeamView>(`/api/sessions/${encodeURIComponent(id)}/team`),
  setTeam: (id: string, body: { expectedVersion: number; members: Array<{ employeeId: string; duty: string }> }) =>
    post<TeamView>(`/api/sessions/${encodeURIComponent(id)}/team`, body),
  /** 团队任务板的领取/完成：带 revision 的乐观并发。 */
  teamTaskUpdate: (id: string, taskId: string, body: {
    expectedRevision: number;
    state?: 'todo' | 'doing' | 'done';
    ownerEmployeeId?: string | null;
    subject?: string;
    description?: string;
    kind?: 'build' | 'review' | 'test' | 'other';
    writeScopes?: string[];
    blockedBy?: string[];
  }) =>
    post<unknown>(`/api/sessions/${encodeURIComponent(id)}/team/tasks/${encodeURIComponent(taskId)}/update`, body),
  /** 值守职责总表（S2）：职责、员工、触发、范围、最近一次、累计与失败次数。 */
  duties: () => rd<{ duties: DutyView[] }>('/api/duties'),
  /** 待处理提案（S3）：同一事由未处理期间不重复提案。 */
  proposals: () => rd<{ proposals: ProposalView[] }>('/api/proposals'),
  /** 提案决定：同意开工生成独立开发工作项；不做则关闭。 */
  decideProposal: (id: string, body: { expectedVersion: number; decision: 'accept' | 'reject'; note?: string }) =>
    post<{ proposal: ProposalView; session: { id: string; publicNumber: string } | null }>(`/api/sessions/${encodeURIComponent(id)}/proposal/decision`, body),
  /** 职责启停：首次启用会改代码的职责需要确认自主执行。 */
  setTriggerState: (id: string, body: { expectedVersion: number; event: 'enable' | 'pause' | 'resume' | 'disable'; acknowledgeCodingAutonomy?: true }) =>
    post<{ trigger: TriggerView }>(`/api/triggers/${encodeURIComponent(id)}/state`, body),
  pending: () => rd<{ items: Array<{ id: string; taskId: string; publicNumber: string; type: string; title: string; waitMinutes: number }>; count: number }>('/api/pending'),
  connectionsSettings: () => rd<Connections>('/api/settings/connections'),
  runtimeIntegrations: () => rd<RuntimeIntegrationsView>('/api/settings/integrations'),
  saveRuntimeIntegrations: (body: unknown) => rd<RuntimeIntegrationsView>('/api/settings/integrations', {
    method: 'PUT', body, idempotencyKey: browserRequestId(),
  }),
  gatePolicy: () => rd<{ version: string; rules: Array<{ id: string; level: string; params: Record<string, unknown> }> }>('/api/settings/gate-policy'),
  killSwitch: () => rd<{ enabled: boolean }>('/api/settings/kill-switch/status').catch(() => ({ enabled: false })),
  setKillSwitch: (enabled: boolean) => post<unknown>('/api/settings/kill-switch', { enabled }),
  audit: async (filters: { taskId?: string; action?: string; since?: string; before?: string } = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams(filters).toString();
    return AuditPage.parse(await rd<unknown>('/api/audit' + (query ? '?' + query : ''), signal ? { signal } : {}));
  },
  templates: () => rd<{ templates: Array<{ id: string; name: string; version: string; selectable: boolean }> }>('/api/templates'),
  employeeMemories: (employeeId: string) =>
    rd<{ memories: MemoryRecord[] }>(`/api/memories?${new URLSearchParams({ scope: 'employee', scopeRef: employeeId })}`),
  confirmMemory: (id: string, expectedVersion: number) => post<unknown>(`/api/memories/${encodeURIComponent(id)}/confirm`, { expectedVersion }),
  forgetMemory: (id: string, expectedVersion: number) => post<unknown>(`/api/memories/${encodeURIComponent(id)}/forget`, { expectedVersion }),
};

/** 沙箱输出流：从 `after` 续读，只追加新分片（复核 F8）。 */
export function openSandboxStream(sessionId: string, sandboxId: string, after: number, onChunk: (chunk: SandboxOutputPage['chunks'][number]) => void, signal: AbortSignal): void {
  void (async () => {
    let last = after;
    while (!signal.aborted) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const response = await rdFetch(`/api/sessions/${encodeURIComponent(sessionId)}/sandboxes/${encodeURIComponent(sandboxId)}/stream?after=${last}`, {
          headers: { Accept: 'text/event-stream' }, signal,
        });
        if (response.status === 401) return;
        if (!response.ok || !response.body) throw new Error('stream unavailable');
        reader = response.body.getReader();
        const decoder = new TextDecoder(); let buffer = '';
        while (!signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/); buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const lines = frame.split(/\r?\n/);
            const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
            const data = lines.find(line => line.startsWith('data:'));
            if (!data || (event && event !== 'output')) continue;
            try {
              const payload = JSON.parse(data.slice(5));
              const parsed = SandboxOutputChunk.safeParse(payload?.type === 'output' ? payload.chunk : event === 'output' ? payload : null);
              if (!parsed.success || parsed.data.sandboxId !== sandboxId || parsed.data.seq <= last) continue;
              last = parsed.data.seq;
              onChunk(parsed.data);
            } catch { /* 忽略非 JSON 帧 */ }
          }
        }
      } catch { /* 断线重连 */ }
      finally { await reader?.cancel().catch(() => undefined); reader?.releaseLock(); }
      if (signal.aborted) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    }
  })();
}

/** 工作台一次读取（各读取独立失败；失败不显示旧数据）。 */
export async function readOverview(signal: AbortSignal): Promise<Overview> {
  void signal;
  const values = await Promise.allSettled([
    api.sessions('inbox'), api.sessions('active'), api.sessions('recent'),
    api.employees(), api.projects(), api.connectionsSettings(), api.triggers(),
  ] as const);
  const pick = <T>(index: number, read: (value: never) => T): T | null => {
    const result = values[index];
    return result && result.status === 'fulfilled' ? read(result.value as never) : null;
  };
  return {
    inbox: pick(0, (value: { tasks: SessionCard[] }) => value.tasks),
    active: pick(1, (value: { tasks: SessionCard[] }) => value.tasks),
    recent: pick(2, (value: { tasks: SessionCard[] }) => value.tasks),
    employees: pick(3, (value: { employees: V3Employee[] }) => value.employees),
    employeesFailed: values[3]?.status === 'rejected',
    projects: pick(4, (value: { projects: Project[] }) => value.projects),
    connections: pick(5, (value: Connections) => value),
    triggers: pick(6, (value: { triggers: TriggerView[] }) => value.triggers),
    errors: values.filter((result) => result.status === 'rejected').map((result) => (result as PromiseRejectedResult).reason instanceof Error ? (result as PromiseRejectedResult).reason.message : '读取失败'),
  };
}
