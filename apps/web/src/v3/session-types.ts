import type { TaskCardRules, ParallelRules } from '@starmeta-ai/contracts/rd';
import type { AuthorizationSnapshot, Checkpoint, ExecutionHandleState, GateAction, GateRuleId, GateState, PlanProgress, RunnerKind, RunnerPreference, RuntimeLoadReceipt, SessionAttention, SessionBudget, SourceKind, TaskKind, TaskState, TriggerSpec, TriggerState, WaitReason } from '@starmeta-ai/contracts/rd';
import type { Connections, Employee, Plan, Project as StudioProject, TaskCard, TaskView, TemplateView } from './base-types';
import type { KnowledgeBinding, KnowledgeSnapshot } from '@starmeta-ai/contracts/rd';

export type { Connections, TemplateView };
export type Project = StudioProject & {
  desktopPilot?: boolean;
  taskCard?: TaskCardRules;
  parallel?: ParallelRules; cloudAllowed?: boolean; cloudFirstApproved?: boolean; knowledge?: KnowledgeBinding | null;
  /** F4：交付后复盘开关；只下发 enabled，展示由 identity.features.growth 决定。 */
  retrospective?: { enabled: boolean }; };
export interface KnowledgeHitView {
  knowledgeBaseId: string; documentId: string; chunkId: string; title: string;
  sourceUri?: string; locator?: string; text: string; contentHash: string; score?: number;
}
export interface KnowledgeView {
  snapshotId: string; status: 'ready' | 'empty' | 'not_configured' | 'disabled' | 'unavailable';
  provider: 'agentkit' | null; knowledgeBaseId: string | null; queryHash: string; hits: KnowledgeHitView[];
  meetings?: KnowledgeSnapshot['meetings'];
  reason?: 'timeout' | 'unauthorized' | 'not_found' | 'invalid_response' | 'upstream' | 'not_configured';
  snapshotHash: string; createdAt: string;
}
export interface Runners {
  local: { available: boolean; freeSlots: number; capacity: number; running: number; label: string };
  cloud: { available: boolean; freeSlots: number; reason?: string; label: string; simulated: boolean };
}
export type EmployeeView = Employee & { projectIds: string[]; defaultRunner: RunnerPreference; color: string | null; bio: string };
export type SessionCard = Omit<TaskCard, 'state' | 'waitReason'> & {
  state: TaskState; waitReason: WaitReason | null; autonomyPolicy: 'v1_confirm' | 'v2_publish';
  sourceKind: SourceKind; sourceRef?: Record<string, string>; triggerName?: string | null; trial?: boolean;
  runnerPref: RunnerPreference; runner?: RunnerKind | null; queueReason?: string | null;
  parentId?: string | null; childKey?: string | null; childAttention?: string | null;
  /** X8: one-line "needs you" summary computed by the server list query (platform fields only). */
  attention?: SessionAttention;
  employee: { id: string; name: string; color: string | null };
};
export type GatePhase = 'execute' | 'verify';
/** Contract-driven view of a mass-deletion gate action (design §2.1). */
export type GateDeletePathsAction = Extract<GateAction, { kind: 'delete_paths' }>;
/** Contract-driven view of a budget-exhaustion gate action (design §2.3). */
export type GateBudgetAction = Extract<GateAction, { kind: 'budget' }>;
export type BudgetDimension = GateBudgetAction['dimension'];
export interface GateView {
  id: string; sessionId: string; ruleId: GateRuleId; epoch: number; planHash: string; actionDigest: string;
  action: GateAction;
  summary: { ruleIds: GateRuleId[]; what: string; why: string; scope: string[]; consequence: string; phase?: GatePhase };
  state: GateState; decisionNote: string | null; decidedBy: string | null; decidedVia: string | null;
  createdAt: string; decidedAt: string | null;
}
/** `getSession().publishReconcile` for R2 publish reconciliation; non-null only while waiting/publish. */
export interface PublishReconcileView {
  /** Publish operation that lost its confirmation: push / merge_request / interrupted. */
  operation: string;
  /** Completed automatic read-only reconciliations. */
  attempts: number;
  /** Next scheduled automatic reconciliation (ISO timestamp), null once exhausted. */
  nextAt: string | null;
  /** Last completed reconciliation, or null before the first one. */
  lastCheckedAt: string | null;
  /** Automatic reconciliation stopped at its bound; the manual action stays available. */
  autoExhausted: boolean;
}
/** Gate budget parameters visible on the session view (subset of the persisted Budget). */
export interface SessionBudgetView {
  verifyFails: number; maxVerifyFails: number;
  spentMs?: number; maxWallMs?: number;
  maxModelCostMilli?: number; spentModelCostMilli?: number; budgetExtensions?: number; costUnknown?: boolean;
}
export interface Assignment {
  employeeId: string; via: 'explicit' | 'mention' | 'auto'; reassignedFrom?: string;
  reassignReason?: 'not_bound' | 'kind_mismatch' | 'not_ready';
}
export type SessionView = Omit<TaskView, 'task' | 'timeline' | 'plan'> & {
  task: Omit<TaskCard, 'state' | 'waitReason'> & { state: TaskState; waitReason: WaitReason | null };
  /** `progress` is a read-only X8 addition: coarse platform-derived phase, never model-reported. */
  plan: (Plan & { progress?: PlanProgress | null }) | null;
  /** `deliveryVersion` is a read-only X2 addition: verify.finished events bound to their delivery version. */
  timeline: Array<{ eventId: number; type: string; summary: string; at: string; deliveryVersion?: number }>;
  runtimeReceipt?: RuntimeLoadReceipt | null;
  assignment?: Assignment;
  publishReconcile?: PublishReconcileView | null;
  session: {
    autonomyPolicy: 'v1_confirm' | 'v2_publish'; sourceKind: SourceKind; sourceRef: Record<string, string>;
    triggerId?: string | null; triggerName?: string | null; trial?: boolean;
    runnerPref: RunnerPreference; parentId: string | null; rootId: string;
    runner?: RunnerKind | null; queueReason?: string | null; childKey?: string | null;
    memories?: Array<{ id: string; revision: number; scope: string; text: string }>;
    proposedMemories?: Array<{ id: string; text: string; version: number; scope: string }>;
    skills?: Array<{ skillId: string; version: string; contentHash: string; source: 'catalog' | 'local' }>;
    knowledge?: KnowledgeView | null;
    parent?: { id: string; publicNumber: string } | null;
    children?: Array<{ id: string; publicNumber: string; childKey: string; goal: string; state: TaskState; waitReason: WaitReason | null; runner: RunnerKind | null; runnerPref: RunnerPreference; queueReason: string | null }>;
    executionHandles?: Array<{ id: string; runnerId: string; runnerKind: RunnerKind; state: ExecutionHandleState; epoch: number; leaseUntil: string | null; cursor: number }>;
    plan: { status: string; extras: { riskyActions?: Array<{ ruleId: GateRuleId; detail: string }>; assumptions?: string[]; apiChanges?: string[] }; authorization: AuthorizationSnapshot | null } | null;
    gates: GateView[]; checkpoints: Checkpoint[];
  };
};
export interface Overview {
  inbox: SessionCard[] | null; active: SessionCard[] | null; recent: SessionCard[] | null;
  employees: EmployeeView[] | null; projects: Project[] | null; templates: TemplateView[] | null;
  connections: Connections | null; triggers: TriggerView[] | null; runners: Runners | null; errors: string[];
}
export interface TriggerView {
  id: string; name: string; kind: TriggerSpec['kind']; spec: TriggerSpec; taskKind: TaskKind;
  employeeId: string; employee: { id: string; name: string; color: string | null } | null;
  projectId: string; project: { id: string; name: string } | null; goalTemplate: string; runnerPref: RunnerPreference;
  budget: SessionBudget; dailyLimit: number; maxConcurrency: number; consecutiveFailureLimit: number;
  state: TriggerState; stateReason: string | null; nextRunAt: string | null; nextRunPreview: string | null;
  consecutiveFailures: number; version: number; todayCount: number;
  lastRun: TriggerRun | null; runs?: TriggerRun[];
}
export interface TriggerRun {
  id: string; outcome: string; at: string; trial: number; session_id: string | null; public_number: string | null;
}
