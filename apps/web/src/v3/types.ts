import type { DesktopTaskView, ManualConfirmation, PersonalAvailability, TeamTaskView } from '@starmeta-ai/contracts/rd/browser';
import type {
  EmployeeAccess, SessionWorkOutput, FailureRetrospectiveView,
  CommandResultCounts, PersonalRepositoryPolicy, PlanReplySummary, AnalysisMode, AnalysisReport, ProjectMemoryTrail, CandidateReview, ParallelView, CodingArtifacts, EmployeeSkill, GateAction, GateRuleId, HandoffInboxItem, PreviewDeliveryVerification, PreviewRecentResult, PreviewWorkbenchInfo, PublisherMode, ReviewReport, SandboxView, SessionAttention, SourceKind, TaskKind, TaskState, WaitReason, WorkHandoffs, WorkKind, WorkTarget,
} from '@starmeta-ai/contracts/rd';
import type { DeliveryBaseline } from '@starmeta-ai/contracts/rd/browser';
import type { EmployeeView, Project, SessionCard, SessionView, TriggerView } from './session-types';

export type { EmployeeView, Project, SessionCard, TriggerView, EmployeeSkill, SandboxView, WorkKind, WorkTarget, SessionAttention };

export interface RuntimeIntegrationsView {
  source: string;
  restartRequired: boolean;
  knowledge: { provider: string; configured: boolean; credentialsPresent: boolean; bindings: Record<string, string>; timeoutMs: number };
  memory: { provider: 'local' | 'mem0' | 'ksmem'; configured: boolean; credentialsPresent: boolean;
    bindings: Record<string, { collectionId: string; namespace: string; sendConfirmed: true; sendTaskGoals: true }> };
  sandbox: { provider: string; configured: boolean; current: {
    namespace: string; image: string; serviceAccount: string; nodeSelector: Record<string, string>; projectLimit: number;
  } | undefined; desired: {
    namespace: string; image: string; serviceAccount: string; nodeSelector: Record<string, string>; projectLimit: number;
  } | null };
}

/** v3 只读视图增量：工作项类型 / 目标 / 沙箱 / 员工能力范围（服务端 V3–V4 已返回）。 */
export type V3SessionCard = SessionCard & {
  groupDissolvedAt?: string | null;
  handling?: AttentionHandling;
  taskKind?: TaskKind;
  workKind?: WorkKind;
  target?: WorkTarget | null;
  sourceCategory?: string;
  failure?: { code: string; message: string; retryable: boolean; recoveryAction: string } | null;
};

export interface GateView {
  id: string;
  ruleId: GateRuleId;
  state: 'pending' | 'approved' | 'approved_with_changes' | 'rejected' | 'superseded';
  action: GateAction;
  summary: { ruleIds: GateRuleId[]; what: string; why: string; scope: string[]; consequence: string };
}

export interface DeliveryView {
  manualConfirmation?: ManualConfirmation;
  continuationEvidenceId?: string;
  version: number;
  kind: PreviewRecentResult['kind'];
  status: PreviewRecentResult['status'];
  baseSha: string;
  commitSha?: string;
  reportHash?: string;
  submittedAt: string | null;
  reworkComment: string | null;
  report?: ReviewReport | AnalysisReport | null;
  codingArtifacts?: CodingArtifacts;
  candidateReview?: CandidateReview;
  evidence?: V3Session['evidence'];
  previewVerification?: PreviewDeliveryVerification;
}

export interface TimelineEvent { eventId: number; type: string; summary: string; at: string; deliveryVersion?: number;
  activity?: { tool: 'read' | 'search' | 'write' | 'command'; path?: string; exitCode?: number; failed?: boolean }; ruleIds?: string[] }

export interface QuestionView { id: string; prompt: string; options: Array<{ id: string; label: string; recommended?: boolean }> }

export interface PlanView {
  replySummary?: PlanReplySummary;
  id: string;
  version: number;
  status: string;
  progress?: { phase: 'understanding' | 'executing' | 'verifying' | 'publishing' } | null;
  stages: Array<{ name: string; detail?: string }>;
  acceptance: string[];
  allowedPaths: string[];
  forbidden: string[];
  /** v1 草稿的交付方式（确认前展示）。 */
  delivery?: 'none' | 'local_commit' | 'push' | 'merge_request' | string;
  extras?: { riskyActions?: Array<{ ruleId: GateRuleId; detail: string }>; assumptions?: string[]; apiChanges?: string[] };
  authorization?: { epoch: number; capabilities: string[]; allowedPaths: string[] } | null;
}

/** 待处理事项的可处理人（企业模式，T13）。 */
export interface AttentionHandling {
  kind: 'gate' | 'review' | 'question' | 'publish' | 'failed'; since: string; actionableByMe: boolean;
  handlers: Array<{ userId: string; displayName: string; role: 'owner' | 'approver' | 'member' | 'viewer' }>;
  reason?: 'initiator_cannot_approve' | 'role_required' | 'responsible_only';
}

export interface V3Session {
  desktop?: DesktopTaskView;
  workHandoffs?: WorkHandoffs;
  p1Features?: { deliveryComments: boolean; falsePass: boolean; observations: boolean; growth?: boolean; readOnlyPreview?: boolean; canDecideDelivery?: boolean; canMessage?:boolean;
    canEditBudget?: boolean; canAnswer?: boolean; canRetry?: boolean; canRetryDesignHandoff?: boolean; canReconcilePublish?: boolean; approvableGateIds?: string[]; canRemind?: boolean };
  handling?: AttentionHandling;
  deliveryDecisions?: Array<{ id: string; deliveryVersion: number; decision: string; comment: string; decidedBy: string; decidedAt: string; reworkState: string | null; needsReconciliation?: number }>;
  task: {
    id: string; publicNumber: string; title: string; kind?: TaskKind; workKind?: WorkKind; analysisMode?: AnalysisMode; target?: WorkTarget | null;
    employeeId?: string; employeeName?: string; projectId?: string; projectName?: string; branch: string; createdAt?: string; goal?: string; baseSha?: string;
    baseline?: DeliveryBaseline;
    state: TaskState; waitReason: WaitReason | null; version: number; deliveryVersion: number; runId?: string | null;
    archivedAt?: string | null; deletedAt?: string | null; groupDissolvedAt?: string | null;
    failure?: { code: string; message: string; retryable: boolean; recoveryAction: string } | null;
  };
  /** 服务端把失败放在顶层（与 task 并列）。 */
  failure?: { code: string; message: string; retryable: boolean; recoveryAction: string } | null;
  plan: PlanView | null;
  timeline: TimelineEvent[];
  deliveries: DeliveryView[];
  questions: QuestionView[];
  report: (ReviewReport | AnalysisReport) | null;
  mr: { iid: number; url: string | null; simulated: boolean; sha: string; changeRequest?: { state: 'open' | 'merged' | 'closed' | 'unknown'; checkedAt: string } } | null;
  evidence: { id?: string; passed: boolean; commitSha?: string; baseSha?: string; deliveryVersion?: number; checks: Array<{ text: string; result: string; basis?: string }>; rangeCheck?: string;
    tests?: Array<Partial<CommandResultCounts> & { commandId: string; simulated?: boolean; cmd?: string; exitCode: number | null; status?: string; durationMs?: number; unknown?: number; notRun?: number; log?: {status:string; text?:string; truncated?:boolean} }> } | null;
  session: {
    /** v1（旧 Studio）任务需要人工确认计划才开始；v2/v3 计划公示后受控执行。 */
    autonomyPolicy?: 'v1_confirm' | 'v2_publish';
    /** 工作从哪里来（WPS 群、定时、事件、提议…），场景标签用。 */
    sourceKind?: SourceKind; triggerName?: string | null;
    sourceRef?: { intakeRef?: { issue: string; delegated: boolean } } | null;
    parallel?: ParallelView | null;
    team?: TeamView;
    taskCard?: { continuedIn?: { taskId: string; publicNumber: string } | null; stage: 'design' | 'build' | 'analysis'; designTaskId: string | null; buildTaskId: string | null; buildEmployeeId: string | null;
      reviewEmployeeId: string | null; designEmployeeId: string | null; handoff: { state: 'pending' | 'done' | 'paused'; pausedReason: string | null } | null } | null;
    children?: SessionView['session']['children'];
    parent?: SessionView['session']['parent'];
    knowledge?: SessionView['session']['knowledge'];
    gates: GateView[];
    memoryTrails?: ProjectMemoryTrail[];
    failureRetrospectives?: FailureRetrospectiveView[];
    memories?: Array<{ id: string; revision: number; scope: string; text: string }>;
    proposedMemories?: Array<{ id: string; text: string; version: number; scope: string }>;
    sandboxes: SandboxView[];
    workOutput?: SessionWorkOutput | null;
  };
}

export type V3Employee = EmployeeView & Partial<EmployeeAccess> & { position?: 'engineer' | 'test' | 'review'; positionName?: string; templateName?: string; responsibility?: string; skills?: EmployeeSkill[]; skillLabel?: string };

export interface ProjectSystemView {
  id: string; projectId: string; kind: 'monitor' | 'log' | 'pipeline'; name: string; url: string;
  environment: string; accountLabel: string; howTo: string; readOnlyConfirmed: boolean; version?: number;
}

export interface SystemLoginView { state: 'ok' | 'expired' | 'never' | 'unreachable'; checkedAt: string | null }

export interface SandboxOutputPage {
  sandbox: SandboxView;
  chunks: Array<{ sandboxId: string; seq: number; stream: 'cmd' | 'stdout' | 'stderr' | 'note'; text: string; at: string }>;
  stats: { bytes: number; chunks: number; lastSeq: number; truncated: boolean };
}

export interface SandboxDiffView {
  sandbox: SandboxView; baseSha: string;
  files: Array<{ path: string; additions: number; deletions: number; binary: boolean }>;
  patch: string; redacted: boolean; truncated: boolean;
}

/** 团队任务板（S5）：平台担任团队权威；成员各自的沙箱互不可见。 */
export interface TeamMemberView {
  employeeId: string; name: string; duty: string; role: 'lead' | 'member';
  memberSessionId: string | null; state: 'invited' | 'working' | 'idle' | 'done' | 'left';
  positionName?: string;
  sandboxes: SandboxView[];
}

export type { TeamTaskView };

export interface TeamView {
  rootTaskId: string; workKind: WorkKind;
  members: TeamMemberView[];
  tasks: TeamTaskView[];
  handoffs: Array<{ id: string; fromEmployeeId: string; toEmployeeId: string; text: string; ref: string | null; at: string }>;
  gates: Array<{ employeeId: string; sessionId: string; gateId: string; ruleId: GateRuleId; summary: unknown; action: GateAction; createdAt: string }>;
}

/** 值守职责（S2）：S2 接通后由服务端返回；读取失败不显示旧数据。 */
export interface DutyView {
  id: string; name: string; kind: 'schedule' | 'gitlab_event' | 'api' | 'alert';
  /** API / 告警规则是否已有入站令牌；旧服务端没有此字段。 */
  hasInboundToken?: boolean;
  /** 规则的权限模式；没有工作类型的旧规则据此推断（coding 即编码）。 */
  taskKind?: 'coding' | 'review';
  spec: { kind: string; cron?: string; timeZone?: string; event?: string; provider?: 'gitlab' | 'github'; label?: string; commentPrefix?: string };
  goalTemplate?: string;
  workKind: 'code' | 'review' | 'analysis' | 'release' | 'proposal' | null;
  mode: 'act' | 'propose'; duty: boolean;
  state: 'draft' | 'trial' | 'enabled' | 'paused' | 'auto_paused' | 'disabled';
  stateReason: string | null;
  employeeId: string; employeeName: string | null; projectId: string; projectName: string | null;
  dailyLimit: number; maxConcurrency: number; consecutiveFailureLimit: number; consecutiveFailures: number;
  todayCount: number; nextRunAt: string | null;
  lastRun: { id: string; outcome: string; at: string; session_id: string | null; public_number: string | null } | null;
  version: number;
}

/** 提议（S3）：平台起草的固定结构，人决定是否开工。 */
export interface ProposalView {
  id: string; publicNumber: string; title: string; state: string; triggerId: string | null; employeeId: string;
  source: { kind: string; targetRef: string | null; event: string | null };
  reasonFingerprint: string | null;
  report: { title: string; reason: string; impact: string; action: string; risk: string; done: string; reasonFingerprint: string } | null;
  version: number; createdAt: string;
}

/** 非生产发布记录（S4）：目标、提交、流水线观察与回看结论。 */
export interface ReleaseView {
  id: string; taskId: string; targetId: string; targetName: string; class: 'nonprod' | 'prod';
  ref: string; sha: string; pipelineId: string | null;
  state: 'requested' | 'triggered' | 'unknown' | 'not_triggered' | 'in_progress' | 'succeeded' | 'failed' | 'conflict' | 'ok' | 'anomaly';
  outcome: 'pending' | 'ok' | 'anomaly';
  watchSystemIds: string[]; watchMinutes: number; watchObservationIds: string[]; note: string;
  observed: { state: string; pipelineId: string | null; sha: string | null; stages: Array<{ name: string; state: string }> } | null;
  createdAt: string; updatedAt: string;
}

/** 项目发布环境清单条目（核对卡片；生产环境不可发布）。 */
export interface DeployTargetView {
  id: string; name: string; class: 'nonprod' | 'prod'; ref: string;
  watchSystemIds: string[]; watchMinutes: number; autoApprove: boolean;
}

export interface Overview extends PersonalAvailability {
  handoffInbox?: HandoffInboxItem[];
  dispatchableProjectIds?: string[];
  manageableProjectIds?: string[];
  explorationProjectIds?: string[];
  webCheckProjectIds?: string[];
  goals?: true;
  intakeProjectIds?: string[];
  projectRegistration?: { wpsConnector?:boolean; allowed: boolean; issuer: string; selfService?: PersonalRepositoryPolicy };
  preview?: PreviewWorkbenchInfo;
  inbox: V3SessionCard[] | null; active: V3SessionCard[] | null; recent: V3SessionCard[] | null;
  employees: V3Employee[] | null; employeesFailed: boolean; projects: Project[] | null;
  connections: { killSwitch?: boolean; model?: { name?: string | null; baseConfigured?: boolean }; publisher?: string } | null;
  triggers: TriggerView[] | null; errors: string[];
  sessions?: { inbox: V3SessionCard[]; active: V3SessionCard[]; recent: V3SessionCard[] };
  runtime?: { id: 'fake' | 'dsh'; simulated: boolean } | null;
  sandbox?: { id: string; version?: string; isolation: string; network: string } | null;
  capabilities?: {
    knowledge: { provider: string; configured: boolean; bindingCount?: number };
    memory: { provider: string; configured: boolean; bindingCount?: number };
    sandbox: { configured: boolean; provider: string; namespace?: string; projectLimit?: number };
  };
  model?: { name?: string | null; baseConfigured?: boolean };
  publisher?: PublisherMode;
  killSwitch?: boolean;
  pending?: { count: number; items: Array<{ id: string; taskId: string; publicNumber: string; type: string; title: string; waitMinutes: number }> };
  terminals?: Record<string, { sessionId: string; publicNumber: string; tail: string[] }>;
}
