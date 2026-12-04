import { reworkBinding, requireReworkAuthority, type DeliveryDecisionBody, type P1DecisionContext } from './p1/delivery-decisions';
import { recordP1Audit, SqliteProjectAccess } from './p1/project-access';
import {
  adoptP1ChildTrees, bindP1Child, bindP1ChildRetry, childReady, p1ChildBinding,
  p1ChildSource, p1IntegrationProof, rebindP1ChildParent, registeredChildTasks,
} from './p1/child-execution';
import type { CallerContext } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';
import type { P1GateTransitionInput } from './p1/gate-decisions';
import type { WorkRequest } from './p1/start-requests';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { compileEmployeeConfiguration, loadEmployeeConfiguration, readEmployeeTemplate, templateRoot, TEMPLATE_ROOTS, DEFAULT_TEMPLATE_ID, type CompiledEmployeeConfiguration } from './agent-config';
import { verifyReviewReport, renderReviewReport, ReviewReportError, type ReviewCheck } from './review-report';
import { acceptanceMappingProblem } from './acceptance-mapping';
import { git, gitOk } from './git';
import { sanitizeEvidenceText } from './evidence-text';
import { publishDescription, reviewNotes, extractReviewMarker } from './publish-description';
import { SkillCatalog, skillContentHash } from './skill-catalog';
import type { FrozenMemory, FrozenSkill, MemoryRow } from './knowledge-store';
import { sandboxAvailable, sandboxPlatform } from './runtime-sandbox';
import {
  ErrorCodes,
  AnswersBody,
  type ExecutionCommand,
  EmployeeSkill,
  EnvironmentDefinition,
  AgentCapability,
  AuthorizationSnapshot,
  degradeSnapshotReadOnly,
  GateAction,
  type GatePolicy,
  gateActionDigest,
  chooseRunner,
  validateChildSessions,
  aggregateChildren,
  pathWithin,
  inferTaskKind,
  taskKindOf,
  skillLabel,
  InboundEnvelope,
  nextCronSlot,
  parseMention,
  renderGoalTemplate,
  resolveAssignee,
  snapshotCapabilities,
  canStartReplacementExecution,
  validatePolicyTightening,
  transitionGate,
  canonicalJson,
  budgetExceeded,
  classifyPublish,
  deletionGateRules,
  deletionStats,
  initialMemoryState,
  KnowledgeBinding,
  memoryToMarkdown,
  nextBudgetLimit,
  sha256,
  SessionActiveStates,
  SessionInboxStates,
  RecentStates,
  TaskStates,
  DEFAULT_SESSION_PAGE_LIMIT,
  type SessionListQuery,
  type ReadinessCheck,
  RdError,
  SINGLE_NODE_TYPES,
  httpStatusFor,
  inheritBudget,
  initialBudget,
  planHash,
  requestHash,
  runOpenFor,
  statesForView,
  transitionEmployee,
  transitionTask,
  transitionTrigger,
  requiresFirstEnableApproval,
  type TriggerDefinition,
  type CreateMemoryBody,
  type CorrectMemoryBody,
  type MemoryScope,
  type InstallSkillBody,
  type KnowledgeHit,
  type KnowledgeSnapshot,
  WpsSettings,
  WPS_CONTEXT_HEADING,
  type WpsMessage,
  type WpsAction,
  type Budget,
  type TaskKind,
  type ProjectCommand,
  type AcceptanceCheck,
  type RuntimeBinding,
  type RuntimeLoadReceipt,
  type ReviewReport,
  type DeliveryKind,
  type TaskListView,
  type TaskState,
  type WaitReason,
  type WorkKind,
  WorkTarget,
  type PlanProgress,
  type SessionAttention,
  type SessionPhase,
  type CreateSessionBody,
  type ReviewTarget,
  type CreateEmployeeV2Body,
  type CreateEmployeeV3Body,
  type UpdateEmployeeSkillsBody,
  type GateDecisionBody,
  type GateRuleId,
  type Checkpoint,
  type SessionBudget,
  type CreateTriggerBody,
  type FireTriggerBody,
  type TriggerStateBody,
  type TriggerSpec,
  type UpdateTriggerBody,
  type UpdateProjectCloudBody,
  type UpdateProjectKnowledgeBody,
  type SetSessionRunnerBody,
  type ChildSessionRequest,
  type SourceKind,
  type PublishObservation,
  type ReconcilePublishBody,
  type SandboxView,
  AnalysisReport,
  analysisReportIssues,
  confidenceCeiling,
  sameOrigin,
  ProjectSystem,
  type SystemKind,
  type SystemLoginState,
  type SetTeamBody,
  teamTaskIssues,
  type TeamTask,
  type TeamHandoff,
  type DeployTarget,
  type ReleaseRecord,
  ProposalReport,
  type ProposalDecisionBody,
} from '@starmeta-ai/contracts/rd';
import type { Publisher, PublishRequest, PublishResult } from './publisher';
import type { AgentRuntime, AttemptContext, PlanDraft, Question, ReviewRuntime } from './runtime';
import type { CodeHost } from './codehost';
import { bindReviewRepository, codeHostProjectRef, reviewSessionRequest, type ReviewProjectSnapshot } from './review-target';
import { FakeRuntime, GatePendingError, RuntimeFailure } from './runtime';
import { CONFIRM_ASSUMPTIONS_QUESTION, answerSummary, platformQuestion, untrustedQuestion, validateQuestionAnswers, type StoredQuestion } from './platform-questions';
import type {
  EmployeeRow,
  EvidenceRow,
  GateRow,
  NodeRow,
  PlanRow,
  ProjectRow,
  RunRow,
  Store,
  TaskRow,
} from './store';
import type { TriggerRow } from './automation-store';
import { ingest, ingestDirect, proposalReasonFingerprint, skipReasonText, type InboundOptions, type InboundResult } from './inbound';
import { ingestGitlab } from './gitlab-inbound';
import { ingestGithub } from './github-inbound';
import { verifyCandidate, type VerifyResult } from './verify';
import { describeSandboxVerifyRunner, describeSelectedRunner, runSandboxVerification } from './command-runners';
import { readOnlyProbe, type Workspace } from './workspace';
import { persistedCodingArtifacts } from './coding-artifacts';
import { persistedTestEvidence } from './evidence-text';
import { currentGatePolicy, gateForAttempt, gateRuleLabels, openCandidateGates, openPlatformGate } from './gates';
import { deletionEntriesFromCommit } from './deletion';
import type { LocalRunner } from './runners/local';
import { RemoteOutcomeUnknown, type RemoteRunner } from './runners/remote';
import { FakeRemoteClient } from './runners/fake-remote';
import { FakeWorkstationProvider, type WorkstationProvider } from './providers/workstation';
import { SANDBOX_LIMITS, type SandboxProvider, type SandboxReconcileState } from './providers/sandbox';
import { BrowserProviderError, FakeBrowserProvider, type BrowserProvider } from './providers/browser';
import { AnalysisReportFailure, OBSERVE_UNAVAILABLE_MESSAGE, ObservationFailure, ObservationService, renderAnalysisReport, type ObserveRuntime } from './observations';
import { createSandboxOutput } from './sandbox-output';
import { contentHash, localWorkspaceBackend, sandboxWorkspaceBackend } from './runtime-files';
import { buildRepoMap } from './repo-map';
import type { ProjectSystemRow, SandboxRow, TeamMemberInput, TeamTaskRow } from './v3-store';
import type { TeamToolkit } from './runtime-proxy';
import { FakePipeline, type PipelineProvider } from './pipeline';
import { ReleaseService, deployTargetOf, releaseView, type ReleaseToolkit, type ReleaseView } from './release';
import { exportBundle, importCandidate } from './runners/bundle';
import { isP1BoundRun, p1RunAuthority } from './p1/run-authority';
import { p1ActionReadyToResume } from './p1/task-action-binding';
import { runDailyBackup, type BackupManifest } from './backup';
import type { KnowledgeSearchClient } from './knowledge/agentkit';
import { memorySyncClientFromEnv, type RemoteMemorySyncClient } from './knowledge/memory-provider';
import { knowledgeBindingAllowsSnapshot, knowledgeQuery, retrieveKnowledge } from './knowledge/service';

export interface ServerConfigView {
  gitlab: { baseUrl: string; tokenPresent: boolean; projectId: string; httpRemoteConfigured: boolean };
  github?: { baseUrl: string; tokenPresent: boolean; repo: string; httpRemoteConfigured: boolean };
  runtime: 'fake' | 'dsh';
  publisher: 'fake' | 'gitlab' | 'github';
  model?: { name: string | null; baseConfigured: boolean; apiKeyPresent: boolean };
  knowledge?: { configured: boolean };
}

const SCOPE_RE = /顺便|另外再|再加一个|另外做/;

/** `GET /api/sessions/:id/sandboxes/:sid/diff` 的单次返回上限；超出部分只标记省略。 */
const SANDBOX_DIFF_MAX_BYTES = 64 * 1024;

function projectKnowledge(settingsJson: string): KnowledgeBinding | null {
  try {
    const raw = (JSON.parse(settingsJson) as { knowledge?: unknown }).knowledge;
    const parsed = KnowledgeBinding.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function titleOf(goal: string): string {
  const line = goal.split('\n')[0]?.trim() || '未命名任务';
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
}

function budgetOf(task: TaskRow): Budget & { maxModelCostMilli?: number } {
  return JSON.parse(task.budget_json) as Budget & { maxModelCostMilli?: number };
}

/** v2-lite 预置员工的固定幂等标识（创建、重启自愈识别都用它）。 */
const PRESET_EMPLOYEE_REQUEST_ID = 'preset:fullstack-engineer';

/** R2 发布核对退避：15 s、1 min、5 min、15 min、60 min；用完 5 次后只保留手动入口。 */
const PUBLISH_RECONCILE_BACKOFF_MS = [15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const PUBLISH_RECONCILE_MAX_ATTEMPTS = PUBLISH_RECONCILE_BACKOFF_MS.length;
type PublishReconcileOutcome = 'published' | 'retried' | 'conflict' | 'still_unknown';

/** `external_ops.result_json` 中的发布核对记录（只在 waiting/publish 期间存在）。 */
interface PublishReconcileRecord {
  operation: string;
  reconcile: { attempts: number; nextAt: string | null; lastCheckedAt: string | null; autoExhausted: boolean };
}
function publishReconcileRecord(resultJson: string | null): PublishReconcileRecord {
  try {
    const parsed = resultJson ? JSON.parse(resultJson) as { operation?: unknown; reconcile?: Partial<PublishReconcileRecord['reconcile']> } : {};
    const reconcile = parsed.reconcile ?? {};
    return {
      operation: typeof parsed.operation === 'string' ? parsed.operation : 'publish',
      reconcile: {
        attempts: typeof reconcile.attempts === 'number' && Number.isFinite(reconcile.attempts) ? reconcile.attempts : 0,
        nextAt: typeof reconcile.nextAt === 'string' ? reconcile.nextAt : null,
        lastCheckedAt: typeof reconcile.lastCheckedAt === 'string' ? reconcile.lastCheckedAt : null,
        autoExhausted: reconcile.autoExhausted === true,
      },
    };
  } catch { return { operation: 'publish', reconcile: { attempts: 0, nextAt: null, lastCheckedAt: null, autoExhausted: false } }; }
}
const shortShaOf = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : null);

/**
 * X8/Y1-8: fixed failure-attention copy per platform failure code (never the raw failure message).
 * Covers the runtime failure codes, the review-report verification codes and the platform failure
 * codes this control plane writes; any other code falls back to one generic platform sentence.
 */
export const FAILURE_ATTENTION_TEXT: Record<string, string> = {
  budget_exhausted: '预算已耗尽，需要新会话',
  execution_timeout: '执行超时已停止',
  integration_conflict: '并行子会话集成冲突',
  publish_conflict: '远端分支已被他人改动，平台未覆盖',
  fenced: '任务已停止或授权失效',
  execution_failed: '执行失败，已保留上下文，可重试或新开会话',
  verification_failed: '平台验证未通过，需要人工核对证据',
  // RuntimeFailureCode（运行时按码给出固定诊断，控制面再转成失败摘要）。
  runtime_max_tokens: '模型输出达到令牌上限，未形成交付',
  runtime_model_upstream: '模型服务调用失败或上游错误，请稍后再试',
  runtime_model_budget: '模型调用次数达到上限，需要新会话',
  runtime_missing_finish: '模型回合结束但未提交结构化交付',
  runtime_cancelled: '运行已取消',
  runtime_timeout: '运行超时已停止',
  runtime_child_exited: '运行单元提前退出',
  runtime_turn_blocked: '模型回合受阻，未形成交付',
  runtime_task_configuration_changed: '平台规则已升级，请新开会话',
  // ReviewReportError（评审报告证据校验未通过）。
  invalid_report: '评审报告格式未通过平台校验',
  baseline_mismatch: '评审报告基线与冻结基线不一致',
  invalid_evidence_path: '评审报告证据路径未通过校验',
  invalid_evidence_lines: '评审报告证据行号未通过校验',
  invalid_evidence_quote: '评审报告证据引文与基线不一致',
  missing_required_section: '评审报告缺少必需章节',
  evidence_unavailable: '评审报告证据不可用',
};

/** Y1-8: only platform-generated copy is ever shown; unknown codes never echo `failure.message`. */
export const GENERIC_FAILURE_ATTENTION_TEXT = '执行失败，可重试或新开会话';
export function failureAttentionText(code: string | undefined): string {
  return (code ? FAILURE_ATTENTION_TEXT[code] : undefined) ?? GENERIC_FAILURE_ATTENTION_TEXT;
}

/** X8: question-title prefix for the list summary; 60 characters, never the full question. */
function attentionQuestionText(prompt: string | undefined): string | null {
  const clean = prompt?.replace(/\s+/g, ' ').trim();
  return clean ? Array.from(clean).slice(0, 60).join('') : null;
}

interface InsertSessionBody {
  goal: string; employeeId: string; projectId: string; requestId: string; taskKind?: TaskKind;
  sourceTaskId?: string; sourceDeliveryVersion?: number;
  /** v3 契约字段：任一出现即按 v3 工作项创建（沙箱后端）；v2-lite 不传。 */
  workKind?: WorkKind; target?: unknown; memberEmployeeIds?: string[]; mergeRequestIid?: number;
  reviewTarget?: ReviewTarget;
}
interface SessionInsertOptions {
  assignment: { employeeId: string; via: string; reassignedFrom?: string; reassignReason?: string };
  runnerPref: string;
  sourceKind?: SourceKind;
  sourceRef?: InboundEnvelope['refs'];
  inboundEventId?: string;
  triggerId?: string;
  trial?: boolean;
  budget?: SessionBudget;
  parentTaskId?: string;
  rootTaskId?: string;
  childKey?: string;
  childScope?: string[];
  /** Company dispatch commits the task before its work sandbox is acquired. */
  p1Start?: { traceId: string; deferContextFreeze?: boolean };
}
/** 创建工作项时已拉取的沙箱；任务 id 预先分配，保证沙箱行能引用真实工作项。 */
interface AcquiredSandbox {
  taskId: string;
  sandboxId: string;
  provider: SandboxProvider;
}
interface PreparedSession {
  employee: EmployeeRow; project: ReviewProjectSnapshot; environment: EnvironmentDefinition;
  configuration: CompiledEmployeeConfiguration; baseSha: string; knowledge: KnowledgeSnapshot;
}

class IntegrationConflict extends Error {
  constructor(readonly paths: string[]) { super('integration_conflict'); }
}

function caps(ready: boolean, projectBound: boolean) {
  const code = ready && projectBound ? 'ready' : 'missing';
  return { readCode: ready ? 'ready' : 'missing', editCode: code, runTests: code, deliverMr: code };
}

/**
 * 模拟提供方把沙箱放在本机 Git 工作区，暴露 `workspacePath` / `sandboxHome` 供模型回合
 * 的 Git 操作使用；真实提供方没有这两个方法，返回 `undefined` 时保持控制面工作区。
 */
function sandboxLocalWorkspace(provider: SandboxProvider, sandboxId: string): { cwd: string; home: string } | undefined {
  const candidate = provider as unknown as { workspacePath?: (id: string) => string; sandboxHome?: (id: string) => string };
  if (typeof candidate.workspacePath !== 'function') return undefined;
  try {
    const cwd = candidate.workspacePath(sandboxId);
    const home = typeof candidate.sandboxHome === 'function' ? candidate.sandboxHome(sandboxId) : cwd;
    return { cwd, home };
  } catch {
    return undefined;
  }
}

/** 各工作项类型用于“是否仍具备该能力”的代表能力（与技术方案 3.2 的能力范围一致）。 */
const WORK_KIND_CAPABILITY: Record<WorkKind, AgentCapability> = {
  code: 'edit_code', review: 'comment_mr', analysis: 'observe_systems', release: 'trigger_pipeline', proposal: 'edit_code',
};

/** 员工能力范围（v3）；空值或无法解析时按 v2 的“整模板上限”处理，避免意外扩权或崩溃。 */
function parseEmployeeSkills(skillsJson: string | null | undefined): EmployeeSkill[] {
  if (!skillsJson) return [];
  try {
    const parsed: unknown = JSON.parse(skillsJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is EmployeeSkill => typeof value === 'string' && EmployeeSkill.safeParse(value).success);
  } catch {
    return [];
  }
}

export class ControlPlane {
  private readonly configurations = new Map<string, CompiledEmployeeConfiguration>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly drives = new Map<string, Promise<void>>();
  private readonly budgetAborts = new Map<string, 'wall_ms' | 'model_cost'>();
  /** R2: at most one publish reconciliation per session (auto scheduler and manual entry share this). */
  private readonly publishReconciles = new Map<string, Promise<PublishReconcileOutcome>>();
  private reconciling: Promise<void> | undefined;
  private shuttingDown = false;
  private p1Active = false;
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
  /** 最近一次登录状态巡检时间；调度器每 10 分钟最多巡检一次（技术方案 9.2）。 */
  private lastLoginPatrolAt: Date | undefined;
  /** 每日备份：同一 UTC 日期只做一次（技术方案 9.1）。 */
  private lastBackupDay: string | undefined;
  background = false;

  private async dispatch(taskId: string, epoch: number): Promise<void> {
    const task = this.store.mustTask(taskId);
    if (task.lease_epoch !== epoch) return;
    if (this.p1Active && task.parent_task_id) {
      const run = this.store.openRun(task.id);
      if (!p1ChildBinding(this.store.database, task.id, run.id)) {
        throw new RdError(ErrorCodes.fenced, '子任务缺少与原计划匹配的企业执行记录');
      }
      p1RunAuthority(this.store.database, task.id, run.id);
      if (task.state === 'queued' || task.state === 'understanding') {
        const reason = childReady(this.store.database, task, run.id, this.workspace, this.projectSnapshot(task).repo_path);
        if (reason) {
          if (task.queue_reason !== reason) {
            this.store.systemPatch(task.id, { queue_reason: reason });
            this.store.event({ taskId, runId: run.id, type: 'session.queued', payload: { reason, summary: reason } });
            this.store.event({ taskId: task.parent_task_id, runId: null, type: 'children.updated', payload: { childId: task.id, summary: reason } });
          }
          return;
        }
      }
    }
    if (task.autonomy_policy === 'v2_publish' && task.state === 'queued') {
      if (this.store.knowledge.hasPending(JSON.parse(task.memory_set_json) as FrozenMemory[])) return;
      if (this.killSwitch() || this.store.mustEmployee(task.employee_id).state !== 'ready') return;
      if (task.parent_task_id) {
        const root = this.store.mustTask(task.root_task_id ?? task.parent_task_id);
        if (root.stopping || ['stopped', 'failed', 'cancelled', 'done'].includes(root.state)) return;
        const deps = (JSON.parse(task.source_ref_json) as { dependsOn?: string }).dependsOn;
        const required = deps ? JSON.parse(deps) as string[] : [];
        const siblings = this.store.children(task.parent_task_id);
        if (required.some((key) => !siblings.some((sibling) => sibling.child_key === key && sibling.state === 'done'))) {
          if (task.queue_reason !== '等待依赖子会话') {
            this.store.systemPatch(task.id, { queue_reason: '等待依赖子会话' });
            this.store.event({ taskId, runId: this.store.openRun(taskId).id, type: 'session.queued', payload: { reason: '等待依赖子会话', summary: '排队中：等待依赖子会话' } });
          }
          return;
        }
      }
      const project = this.store.mustProject(task.project_id);
      const settings = JSON.parse(project.settings_json) as { cloudAllowed?: boolean; cloudFirstApproved?: boolean };
      const activeLocal = [...this.drives.keys()].filter((id) => {
        const active = this.store.getTask(id);
        return active?.autonomy_policy === 'v2_publish' && active.selected_runner === 'local';
      }).length;
      const local = this.localRunner.health();
      const cloud = this.remoteRunner.health();
      const activeCloud = [...this.drives.keys()].filter((id) => {
        const active = this.store.getTask(id);
        return active?.autonomy_policy === 'v2_publish' && active.selected_runner === 'cloud';
      }).length;
      const remoteInFlight = this.store.executions.countRunning(this.remoteRunner.id);
      const choice = chooseRunner({ pref: task.runner_pref as 'auto' | 'local' | 'cloud',
        projectCloudAllowed: settings.cloudAllowed === true, cloudFirstApproved: settings.cloudFirstApproved === true,
        preferCloud: Boolean(task.parent_task_id && task.runner_pref === 'auto' &&
          this.store.children(task.parent_task_id).some((child) => child.id !== task.id && child.selected_runner === 'local')),
        local: { ...local, freeSlots: Math.min(local.freeSlots, Math.max(0, this.localRunner.capacity - activeLocal)) },
        cloud: { ...cloud, freeSlots: Math.min(cloud.freeSlots, Math.max(0, cloud.freeSlots + remoteInFlight - activeCloud)) } });
      let reason: string | null = null;
      if (choice.kind === 'queue') reason = choice.reason === 'no_capacity' ? '运行器容量已满' : '运行器不可用';
      if (choice.kind === 'gate') reason = '等待首次上传确认';
      if (choice.kind === 'reject') reason = '该项目不允许云端运行';
      if (!reason && task.task_kind !== 'review') {
        const holder = project.write_lock_holder_task_id;
        if (holder && holder !== (task.root_task_id ?? task.id)) reason = '项目写锁被占用';
      }
      if (reason || choice.kind !== 'run') {
        const message = reason ?? '运行器不可用';
        if (task.queue_reason !== message) {
          this.store.systemPatch(task.id, { queue_reason: message });
          this.store.event({ taskId, runId: this.store.openRun(taskId).id, type: 'session.queued', payload: { reason: message, summary: `排队中：${message}` } });
        }
        return;
      }
      if (task.task_kind !== 'review' && !this.store.acquireWriteLock(task.id, 'queued')) return;
      const event = task.resume_node === 'verify' ? 'dispatch_verify' : task.resume_node && task.resume_node !== 'understand' ? 'dispatch_execute' : 'dispatch';
      const next = transitionTask(task.state, task.wait_reason, event, task.autonomy_policy);
      this.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, queue_reason: null, selected_runner: choice.runner, resume_node: null });
      this.store.event({ taskId, runId: this.store.openRun(taskId).id, type: 'session.dispatched',
        payload: { runner: choice.runner, summary: choice.runner === 'cloud' ? '已派往模拟云端' : '已派往本地' } });
    }
    const previous = this.drives.get(taskId);
    const work = (previous ?? Promise.resolve()).then(() => this.drive(taskId, epoch));
    this.drives.set(taskId, work);
    void work.finally(() => {
      if (this.drives.get(taskId) === work) this.drives.delete(taskId);
      if (this.background && !this.shuttingDown) void this.dispatchQueued();
    });
    if (!this.background) await work;
  }

  async dispatchQueued(): Promise<void> {
    // Company dispatch has its own authorization and durable operation queue, including recovery.
    if (this.p1Active) return;
    const queued = this.store.tasksIn(['queued']).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.public_number.localeCompare(b.public_number));
    for (const task of queued) await this.dispatch(task.id, task.lease_epoch);
  }
  async reconcileP1Children(): Promise<void> {
    if (!this.p1Active || this.shuttingDown) return;
    adoptP1ChildTrees(this.store, (parent, runId) => {
      p1RunAuthority(this.store.database, parent.id, runId);
      this.assertP1StartEnvironment(this.store.mustProject(parent.project_id));
    });
    for (const id of registeredChildTasks(this.store.database)) {
      const task = this.store.mustTask(id);
      if (!['queued', 'understanding'].includes(task.state) || this.drives.has(id)) continue;
      const run = this.store.openRun(id);
      // An explicit human retry owns its workspace recovery, authorization and first wake.
      if (p1ActionReadyToResume(this.store.database, task.id, run.id)) continue;
      try { await this.dispatch(id, task.lease_epoch); }
      catch (error) {
        if (this.store.mustTask(id).state !== task.state || this.store.mustTask(id).lease_epoch !== task.lease_epoch) continue;
        const message = error instanceof RdError && error.code === ErrorCodes.conflict ? '前置子任务的候选无法合并' : '子任务运行授权或候选校验失败';
        this.store.systemPatch(id, { state: 'failed', queue_reason: null, failure_json: JSON.stringify({ code: 'child_dispatch_failed', message, retryable: true }) });
        this.store.patchRun(run.id, { status: 'failed', ended_at: new Date().toISOString(), end_reason: 'child_dispatch_failed' });
        this.store.event({ taskId: id, runId: run.id, type: 'task.failed', payload: { summary: message } });
        this.onSessionSettled(id);
      }
    }
  }

  async shutdown(skipLegacyWork = false) {
    this.shuttingDown = true;
    for (const controller of this.controllers.values()) controller.abort();
    await this.runtime.close?.();
    await Promise.allSettled([...this.drives.values()]);
    await this.reconciling?.catch(() => undefined);
    // 关机回收全部沙箱；未确认的保留 `release_unconfirmed`，下次启动由调度器对账。
    await this.releaseAllSandboxes(skipLegacyWork);
  }

  private async releaseAllSandboxes(p1Only = false): Promise<void> {
    const provider = this.sandboxProvider;
    if (!provider) return;
    for (const sandbox of this.store.v3.sandboxesInStates(['acquiring', 'ready', 'releasing', 'release_unconfirmed'])) {
      if (p1Only && !this.isP1Sandbox(sandbox, provider.id)) continue;
      await this.releaseSandboxWithProvider(provider, sandbox).catch(() => undefined);
    }
    await this.settleSandboxReleases();
  }

  private async interrupt(taskId: string, runId?: string) {
    this.controllers.get(taskId)?.abort();
    const epoch = this.store.mustTask(taskId).lease_epoch;
    for (let handle of this.store.executions.forSession(taskId).filter((item) =>
      item.runner_kind === 'cloud' && (!runId || (item.run_id === runId && item.runner_id === this.remoteRunner.id)) && !canStartReplacementExecution(item.state))) {
      if (!handle.remote_ref || handle.state === 'submitting') continue;
      if (handle.state === 'accepted' || handle.state === 'running' || handle.state === 'reconciling') {
        handle = this.store.executions.transition(handle.id, 'cancel');
      } else if (handle.state === 'stop_unconfirmed') {
        handle = this.store.executions.transition(handle.id, 'lost');
        handle = this.store.executions.transition(handle.id, 'cancel');
      }
      if (handle.state !== 'cancel_requested') continue;
      try {
        try {
          await this.remoteRunner.client.cancel(handle.remote_ref!, runId ? Math.max(epoch, handle.epoch + 1) : epoch);
        } catch (error) {
          // A lost stop acknowledgement may still leave the old execution observably terminal.
          if (!runId) throw error;
        }
        const settled = await this.remoteRunner.client.reconcile(handle.remote_ref!);
        if (settled.state === 'stopped_confirmed') this.store.executions.transition(handle.id, 'confirm_stop');
        else if (settled.state === 'succeeded' || settled.state === 'failed') {
          this.store.executions.transition(handle.id, 'lost');
          this.store.executions.transition(handle.id, settled.state === 'succeeded' ? 'reconciled_succeeded' : 'reconciled_failed', { result: settled.result });
        } else this.store.executions.transition(handle.id, 'stop_timeout');
      } catch {
        if (this.store.executions.must(handle.id).state === 'cancel_requested') this.store.executions.transition(handle.id, 'stop_timeout');
      }
    }
    await this.runtime.stop?.(taskId);
  }

  private projectSnapshot(task: TaskRow): ReviewProjectSnapshot {
    return task.project_snapshot_json ? JSON.parse(task.project_snapshot_json) as ReviewProjectSnapshot : this.store.mustProject(task.project_id);
  }

  private async configuration(employee: EmployeeRow): Promise<CompiledEmployeeConfiguration | null> {
    const revision = employee.active_revision_id ? this.store.revision(employee.active_revision_id) : undefined;
    if (!revision?.bundle_path) return null;
    const loaded = await loadEmployeeConfiguration(revision.bundle_path);
    this.configurations.set(employee.id, loaded);
    return loaded;
  }

  /**
   * Model readiness must match the fields `modelConfigFromEnv` requires (base URL + model name).
   * An API key is optional: routes without authentication are still usable. Never infer readiness
   * from key presence alone, and share this predicate across setup and employee readiness checks.
   */
  private modelRouteConfigured(): boolean {
    return this.view.model?.baseConfigured === true && Boolean(this.view.model.name);
  }

  private async setup(employee: EmployeeRow, templateVersion?: string) {
    const project = employee.project_id ? this.store.getProject(employee.project_id) : undefined;
    const envOk = employee.environment_id === 'env_local' && (this.runtime.id === 'fake' || sandboxAvailable());
    let message = '未绑定项目或执行环境不可用';
    let ready: boolean;
    let revisionId: string | null;
    // 失败步骤（PRD FR-3.4）：配置 → 工位 → 仓库/模型检查；失败可在原记录重试，不新增员工。
    let failedStep = 'configuration';
    try {
      let configuration: CompiledEmployeeConfiguration;
      const revision = employee.active_revision_id ? this.store.revision(employee.active_revision_id) : undefined;
      const placeholder = revision?.template_version === 'v1' && !revision.bundle_path && !revision.files_sha256;
      if (employee.active_revision_id && !revision) throw new Error('configuration.missing');
      if (revision && !revision.bundle_path && !placeholder) throw new Error('configuration.missing');
      if (revision?.bundle_path && templateVersion === undefined) {
        revisionId = revision.id;
        configuration = await loadEmployeeConfiguration(revision.bundle_path);
        if (configuration.manifest.bundleHash !== revision.files_sha256 || configuration.manifest.employeeId !== employee.id ||
          configuration.manifest.revisionId !== revision.id || configuration.manifest.templateVersion !== revision.template_version ||
          revision.employee_id !== employee.id) throw new Error('configuration.binding_mismatch');
      } else {
        revisionId = this.store.reserveRevision(employee.id);
        configuration = await compileEmployeeConfiguration({ employeeId: employee.id, revisionId, name: employee.name,
          scopeText: employee.scope_text, responsibility: employee.responsibility, skills: parseEmployeeSkills(employee.skills_json),
          templateVersion, templateRoot: templateRoot(employee.template_id),
          outputRoot: join(this.workspace.dataDir, 'employee-configs') });
        this.store.completeRevision(revisionId, { templateVersion: configuration.manifest.templateVersion, bundlePath: configuration.bundlePath, hash: configuration.manifest.bundleHash, manifest: configuration.manifest });
      }
      this.configurations.set(employee.id, configuration);
      // 拉起工位（V3 步骤 3）：提供方不可用即失败，不回退到无工位执行。
      failedStep = 'workstation';
      await this.ensureWorkstation(employee);
      failedStep = 'configuration';
      const probe = project && envOk ? readOnlyProbe(project.repo_path) : { ok: false, message };
      ready = Boolean(project && envOk && probe.ok);
      message = probe.message;
      if (ready && this.runtime.id === 'dsh') {
        if (!this.modelRouteConfigured()) { ready = false; message = '模型路由未配置'; }
        else {
          const baseSha = this.workspace.resolveBaseline(project!.repo_path, project!.base_branch);
          const place = this.workspace.readView({ repoPath: project!.repo_path, publicNumber: `setup-${employee.id}-${revisionId}`, baseSha });
          if (!this.runtime.probe) throw new Error('setup.probe_unavailable');
          await this.runtime.probe({ employeeId: employee.id, revisionId, bundlePath: configuration.bundlePath, bundleHash: configuration.manifest.bundleHash }, place.cwd);
          message = '岗位、技能、沙箱与只读启动检查通过；模型调用在任务中验证';
        }
      }
    } catch {
      ready = false;
      revisionId = employee.active_revision_id;
      this.configurations.delete(employee.id);
      await this.configuration(employee).catch(() => null);
      message = failedStep === 'workstation' ? '工位拉起失败，可在原记录重试' : '员工配置编译或运行时检查失败，可重试';
    }
    const current = this.store.mustEmployee(employee.id);
    return this.store.patchEmployee(employee.id, current.version, { state: ready ? 'ready' : 'needs_setup', active_revision_id: revisionId,
      setup_json: JSON.stringify({ projectBound: Boolean(project), environment: envOk, readOnlyProbe: ready, failedStep: ready ? null : failedStep, message }),
      caps_json: JSON.stringify(caps(ready, Boolean(project))) });
  }

  /** 幂等拉起工位并登记工位行；失败抛错由 setup 置为 needs_setup（不新增员工）。 */
  private async ensureWorkstation(employee: EmployeeRow): Promise<void> {
    const spec = { name: employee.name, templateId: employee.template_id, projectIds: this.store.employeeProjects(employee.id) };
    const ensured = await this.workstationProvider.ensure(employee.id, spec);
    this.store.v3.upsertWorkstation({ employeeId: employee.id, provider: this.workstationProvider.id, remoteRef: ensured.remoteRef,
      state: ensured.state, spec, lastSeenAt: new Date().toISOString() });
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
  ) {
    this.skillCatalog = new SkillCatalog(workspace.dataDir);
    if (workstationProvider) this.workstationProvider = workstationProvider;
    // v3 默认全模拟：工位浏览器与观察留存都在数据目录下，不依赖外部系统。
    this.browserProvider = browserProvider ?? new FakeBrowserProvider({ dataDir: workspace.dataDir });
    this.observations = new ObservationService({ store, dataDir: workspace.dataDir });
    this.releases = new ReleaseService({ store, pipeline: pipelineProvider, ...(codeHost ? { codeHost } : {}) });
  }

  boot(skipLegacyWork = false): void {
    this.p1Active = skipLegacyWork;
    for (const employee of this.store.listEmployees().filter((item) => item.state === 'creating')) {
      this.store.patchEmployee(employee.id, employee.version, { state: 'needs_setup', setup_json: JSON.stringify({ failedStep: 'interrupted', message: '服务重启中断初始化，请重试就绪检查' }) });
    }
    this.store.clearIncompleteIdempotency();
    if (skipLegacyWork) {
      this.stageP1Restart();
      return;
    }
    this.store.markLostAttempts();
    this.store.executions.settleLocalAfterRestart();
    for (const task of this.store.tasksIn(['understanding', 'running', 'verifying'])) {
      const handle = this.store.executions.last(task.id);
      if (task.autonomy_policy === 'v2_publish' && handle?.runner_kind === 'cloud' &&
        this.store.mustAttempt(handle.attempt_id).status === 'running') continue;
      // R2: a restart in the middle of a publish becomes an explicit "publish unconfirmed" wait,
      // not a generic resource wait, so the remote state can be reconciled read-only.
      if (task.state === 'verifying' && task.autonomy_policy === 'v2_publish') {
        const interrupted = this.interruptedPublishOp(task);
        if (interrupted) { this.enterPublishWait(task.id, 'interrupted'); continue; }
      }
      const next = transitionTask(task.state, task.wait_reason, 'block', task.autonomy_policy);
      this.store.releaseSlot(task.id);
      const run = this.store.listRuns(task.id).find((item) => item.ended_at === null);
      if (run) this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
      this.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, stopping: 0 });
      this.store.openHuman(task.id, 'resource', { title: '进程重启，执行已中断', message: '等待中的任务不会自动恢复执行' });
      this.store.event({
        taskId: task.id,
        runId: run?.id ?? null,
        type: 'attempt.lost',
        payload: { reason: 'server_restart', summary: '服务重启，执行没有自动恢复' },
      });
    }
  }

  private boundP1Run(task: TaskRow): RunRow | undefined {
    const run = this.store.listRuns(task.id).at(-1);
    return run && !run.ended_at && isP1BoundRun(this.store.database, task.id, run.id) ? run : undefined;
  }

  /** Called once under the data-directory lock, before any new attempt is dispatched. */
  private stageP1Restart(): void {
    const db = this.store.database;
    for (const task of this.store.tasksIn(['understanding', 'running', 'verifying'])) {
      const run = this.boundP1Run(task);
      if (!run) continue;
      if (this.p1TeamContinuation(task) || p1ActionReadyToResume(db, task.id, run.id)) continue;
      if (!db.get('SELECT 1 FROM attempts WHERE run_id=?', run.id)) continue;
      const gateResume = db.get(`SELECT 1 FROM run_events e WHERE e.task_id=? AND e.run_id=? AND e.type='p1.gate.resume'
        AND json_extract(e.payload_json,'$.epoch')=? AND json_extract(e.payload_json,'$.version')=?
        AND NOT EXISTS(SELECT 1 FROM attempts a WHERE a.run_id=e.run_id AND a.rowid>json_extract(e.payload_json,'$.lastAttempt'))`,
      task.id, run.id, task.lease_epoch, task.version);
      if (gateResume) continue;
      this.store.atomic(() => {
        this.store.markLostAttempts(run.id);
        this.store.executions.settleLocalAfterRestart(run.id);
        const evidence = this.store.latestEvidence(task.id);
        if (task.state === 'verifying' && evidence?.passed && evidence.delivery_version === (task.delivery_version || 1) &&
          db.get("SELECT 1 FROM run_events WHERE run_id=? AND type='verify.finished' AND json_extract(payload_json,'$.evidenceId')=?", run.id, evidence.id)) {
          const key = `push:${task.branch}:${evidence.commit_sha}`;
          const op = this.store.getOp(key);
          if (op && ['pending', 'unknown', 'done'].includes(op.state)) {
            // A done remote write can precede the local delivery transaction. Re-read it, never replay the model.
            this.store.updateOp(key, 'unknown', { operation: 'interrupted' });
            this.enterPublishWait(task.id, 'interrupted');
            return;
          }
        }
        this.store.stopAttempts(task.id, 'server_restart', run.id);
        this.store.patchRun(run.id, { status: 'waiting' });
        this.store.systemPatch(task.id, { state: 'waiting', wait_reason: 'resource', stopping: 1 });
        this.store.event({ taskId: task.id, runId: run.id, type: 'p1.restart.interrupted', payload: { epoch: task.lease_epoch } });
        this.store.openHuman(task.id, 'resource', { title: '执行中断，正在核对工作沙箱' });
      });
    }
  }

  private p1TeamContinuation(task: TaskRow): boolean {
    if (task.state !== 'running' || task.stopping || !this.store.children(task.id).length) return false;
    const node = this.store.nodes(task.id).find(item => item.status === 'active');
    // Children are durably created before the root prepares its workspace. Restarting this
    // idempotent platform step also covers a process exit while waiting for child dispatch.
    return node?.type === 'await_children' || node?.type === 'integrate' || (node?.type === 'prepare_workspace' && task.delivery_version < 2);
  }

  async recoverP1InterruptedWork(): Promise<void> {
    const failures: unknown[] = [];
    for (const task of this.store.tasksIn(['waiting', 'running'])) {
      try { await this.recoverP1Task(task); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
  }

  private async recoverP1Task(task: TaskRow): Promise<void> {
    const db = this.store.database;
    const run = this.boundP1Run(task);
    if (!run || this.drives.has(task.id)) return;
    if (this.p1TeamContinuation(task)) {
      const children = this.store.children(task.id);
      if (aggregateChildren(children.map(child => ({ state: child.state, waitReason: child.wait_reason }))).settled) {
        p1RunAuthority(db, task.id, run.id);
        await this.dispatch(task.id, task.lease_epoch);
      }
      return;
    }
    if (task.state !== 'waiting' || task.wait_reason !== 'resource') return;
    const interruption = db.get<{ type: string }>(`SELECT type FROM run_events WHERE run_id=?
      AND type IN ('p1.restart.interrupted','p1.action.revoked') AND json_extract(payload_json,'$.epoch')=? ORDER BY id DESC LIMIT 1`, run.id, task.lease_epoch);
    if (!interruption) return;
    // Resolve ambiguous submission by its existing operation id before asking the matching runner to stop.
    for (const handle of this.store.executions.forSession(task.id)) {
      if (handle.run_id !== run.id || handle.runner_kind !== 'cloud' || handle.runner_id !== this.remoteRunner.id || handle.state !== 'submitting') continue;
      const known = await this.remoteRunner.client.lookupSubmission(handle.submission_id);
      if (known) this.store.executions.transition(handle.id, 'accept', { remoteRef: known.executionId });
      // The simulator registers synchronously in this data directory; no previous process can submit after boot.
      else if (this.remoteRunner.client instanceof FakeRemoteClient) this.store.executions.transition(handle.id, 'reject');
    }
    if (this.store.executions.forSession(task.id).some(handle =>
      handle.run_id === run.id && handle.runner_kind === 'cloud' && !canStartReplacementExecution(handle.state))) {
      await this.interrupt(task.id, run.id);
    }
    const provider = this.sandboxProvider;
    if (!provider) return;
    // A crash can fall between Pod creation and recording its handle. Use the provider's task labels as well.
    if (provider.listSandboxPods) {
      const pods = (await provider.listSandboxPods()).filter(pod => pod.taskId === task.id);
      if (pods.length) {
        for (const pod of pods) await provider.release(pod.sandboxId);
        return;
      }
    } else if (provider.id !== 'fake') return;
    for (const box of this.store.v3.sandboxesForTask(task.id)) {
      if (box.state === 'released' || box.state === 'failed' || box.provider !== provider.id) continue;
      await this.releaseSandboxWithProvider(provider, box);
    }
    if (this.store.v3.sandboxesForTask(task.id).some(box => box.state !== 'released' && box.state !== 'failed') ||
      this.store.executions.forSession(task.id).some(handle => !canStartReplacementExecution(handle.state))) return;
    const current = this.store.mustTask(task.id);
    if (current.state !== 'waiting' || current.wait_reason !== 'resource' || current.lease_epoch !== task.lease_epoch ||
      this.boundP1Run(current)?.id !== run.id) return;
    this.store.atomic(() => {
      this.store.resolveHuman(task.id, 'resource');
      const revoked = interruption.type === 'p1.action.revoked';
      const reason = revoked ? 'authorization_revoked' : 'server_restart';
      this.store.stopAttempts(task.id, reason, run.id);
      this.store.patchRun(run.id, { status: 'failed', ended_at: new Date().toISOString(), end_reason: reason });
      this.store.systemPatch(task.id, { state: 'failed', wait_reason: null, stopping: 0,
        failure_json: JSON.stringify({ code: revoked ? reason : 'execution_failed',
          message: revoked ? '任务操作授权已变化。已回收旧执行，现任负责人可重新发起重试。' : '服务重启中断执行，旧运行已停止，可重试。',
          recoveryAction: 'retry', retryable: true, checkpoint: task.checkpoint }) });
      this.store.releaseSlot(task.id);
      this.store.event({ taskId: task.id, runId: run.id, type: revoked ? 'task.failed' : 'attempt.lost',
        payload: { reason, summary: '已核对中断执行并释放资源' } });
    });
    this.onSessionSettled(task.id);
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
    const preset = this.store.employeeByRequest(PRESET_EMPLOYEE_REQUEST_ID);
    if (this.store.listEmployees().length > 0) {
      if (preset?.state === 'needs_setup' && !this.killSwitch()) await this.retryPresetSetup(preset);
      return;
    }
    try {
      if (this.killSwitch()) return;
      const projectIds = this.store.listProjects().map((project) => project.id);
      if (projectIds.length === 0) return;
      await this.createEmployee({
        requestId: PRESET_EMPLOYEE_REQUEST_ID,
        name: '全栈研发',
        responsibility: '负责全栈研发：编码实现与交付、代码评审、基于监控与日志的运行问题分析。',
        skills: ['code', 'review', 'observe'],
        projectIds,
      }, PRESET_EMPLOYEE_REQUEST_ID);
    } catch {
      // Startup must survive a failed preset; the employee (if created) stays needs_setup.
      this.store.audit('employee.preset_failed', '预置员工创建失败，员工停在待配置状态', {});
    }
  }

  /**
   * X3: one startup attempt to re-check the preset employee's readiness (same path as retrySetup).
   * Never throws to the caller and writes one audit without internal error detail on failure.
   */
  private async retryPresetSetup(employee: EmployeeRow): Promise<void> {
    try {
      const settled = await this.attemptSetup(employee);
      this.store.audit(settled.state === 'ready' ? 'employee.preset_retry_ready' : 'employee.preset_retry_failed',
        settled.state === 'ready' ? '预置员工就绪检查通过，已自动恢复为就绪' : '预置员工就绪检查仍未通过，保持待配置',
        { employeeId: employee.id });
    } catch {
      // A thrown setup must not block startup; keep the employee retryable for the next restart.
      this.store.audit('employee.preset_retry_failed', '预置员工就绪检查仍未通过，保持待配置', { employeeId: employee.id });
      try {
        const current = this.store.getEmployee(employee.id);
        if (current?.state === 'creating') this.store.patchEmployee(current.id, current.version, { state: 'needs_setup' });
      } catch { /* A concurrent change or write wins; boot() still repairs `creating` on the next start. */ }
    }
  }

  /** Shared by retrySetup and the X3 startup retry: needs_setup → creating → readiness check. */
  private async attemptSetup(employee: EmployeeRow): Promise<EmployeeRow> {
    transitionEmployee(employee.state, 'retry');
    const creating = this.store.patchEmployee(employee.id, employee.version, { state: 'creating' });
    return this.setup(creating);
  }

  async reconcileExecutions(now: Date): Promise<void> {
    if (this.reconciling) return this.reconciling;
    this.reconciling = this.reconcileRemoteExecutions(now);
    try { await this.reconciling; } finally { this.reconciling = undefined; }
  }

  private async reconcileRemoteExecutions(now: Date): Promise<void> {
    for (let handle of this.store.executions.unsettled().filter((item) => item.runner_kind === 'cloud')) {
      let task = this.store.mustTask(handle.session_id);
      if (handle.state === 'submitting') {
        if (task.lease_epoch === handle.epoch && ['understanding', 'running'].includes(task.state)) {
          const deadline = this.store.executions.request(handle.id).spec.deadlineAt;
          if (now.getTime() >= Date.parse(deadline)) {
            this.markRunnerLost(task);
            task = this.store.mustTask(task.id);
          } else {
            if (!this.drives.has(task.id)) await this.dispatch(task.id, task.lease_epoch);
            continue;
          }
        }
        try {
          const known = await this.remoteRunner.client.lookupSubmission(handle.submission_id);
          if (!known) continue;
          handle = this.store.executions.transition(handle.id, 'accept', { remoteRef: known.executionId });
        } catch {
          continue;
        }
      }
      if (!handle.remote_ref) continue;
      if (task.lease_epoch === handle.epoch && !['understanding', 'running'].includes(task.state)) {
        this.store.bumpEpoch(task.id);
        task = this.store.systemPatch(task.id, { stopping: 1 });
      }
      if ((handle.state === 'running' || handle.state === 'accepted') && task.lease_epoch === handle.epoch &&
        ['understanding', 'running'].includes(task.state) && (!handle.lease_until || Date.parse(handle.lease_until) > now.getTime())) {
        try {
          const lease = await this.remoteRunner.client.renewLease(handle.remote_ref, handle.epoch);
          this.store.executions.renew(handle.id, handle.epoch, lease.leaseUntil);
          if (!this.drives.has(task.id) && ['understanding', 'running'].includes(task.state)) await this.dispatch(task.id, task.lease_epoch);
          continue;
        } catch {
          if (handle.lease_until && Date.parse(handle.lease_until) > now.getTime()) {
            try {
              const remote = await this.remoteRunner.client.reconcile(handle.remote_ref);
              if (remote.state === 'running' || remote.state === 'accepted') continue;
            } catch { continue; }
          }
        }
      }
      if (handle.state === 'accepted' || handle.state === 'running' || handle.state === 'stop_unconfirmed' || handle.state === 'cancel_requested') {
        handle = this.store.executions.transition(handle.id, 'lost');
      }
      if (handle.state !== 'reconciling') continue;
      try {
        const remote = await this.remoteRunner.client.reconcile(handle.remote_ref!);
        task = this.store.mustTask(handle.session_id);
        if (remote.state === 'succeeded' || remote.state === 'failed' || remote.state === 'stopped_confirmed') {
          const event = remote.state === 'succeeded' ? 'reconciled_succeeded' : remote.state === 'failed' ? 'reconciled_failed' : 'reconciled_stopped';
          handle = this.store.executions.transition(handle.id, event, { result: remote.result });
          if (task.lease_epoch === handle.epoch && ['understanding', 'running'].includes(task.state)) {
            if (remote.state === 'succeeded') await this.dispatch(task.id, task.lease_epoch);
            else this.markRunnerLost(task);
          } else this.releaseConfirmedTreeLock(task);
        } else if (remote.state === 'running' || remote.state === 'accepted') {
          if (task.lease_epoch === handle.epoch && ['understanding', 'running'].includes(task.state)) {
            this.store.executions.transition(handle.id, 'reconciled_running');
            if (!this.drives.has(task.id)) await this.dispatch(task.id, task.lease_epoch);
          } else {
            handle = this.store.executions.transition(handle.id, 'cancel');
            try {
              await this.remoteRunner.client.cancel(handle.remote_ref!, task.lease_epoch);
              const after = await this.remoteRunner.client.reconcile(handle.remote_ref!);
              if (after.state === 'stopped_confirmed') {
                this.store.executions.transition(handle.id, 'confirm_stop'); this.releaseConfirmedTreeLock(task);
              } else this.store.executions.transition(handle.id, 'stop_timeout');
            } catch { this.store.executions.transition(handle.id, 'stop_timeout'); }
          }
        } else {
          this.store.executions.transition(handle.id, 'stop_timeout');
          this.markRunnerLost(task);
        }
      } catch {
        if (this.store.executions.must(handle.id).state === 'reconciling') this.store.executions.transition(handle.id, 'stop_timeout');
        this.markRunnerLost(this.store.mustTask(handle.session_id));
      }
    }
    for (const task of this.store.tasksIn(['understanding', 'running'])) {
      const handle = this.store.executions.last(task.id);
      if (handle?.runner_kind === 'cloud' && handle.state === 'succeeded' && handle.epoch === task.lease_epoch &&
        this.store.mustAttempt(handle.attempt_id).status === 'running' && !this.drives.has(task.id)) await this.dispatch(task.id, task.lease_epoch);
    }
    if (this.remoteRunner.client instanceof FakeRemoteClient) {
      const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
      for (const handle of this.store.executions.settledBefore(cutoff)) {
        const attempt = this.store.mustAttempt(handle.attempt_id);
        if (!handle.remote_ref || ['starting', 'running', 'stopping'].includes(attempt.status)) continue;
        try { this.remoteRunner.client.purge(handle.remote_ref, this.store.executions.sourceBundlePath(handle.id)); }
        catch { /* Retain uncertain data rather than removing an unsafe path. */ }
      }
    }
  }

  private markRunnerLost(task: TaskRow): void {
    if (!['understanding', 'running', 'verifying'].includes(task.state)) return;
    const next = transitionTask(task.state, task.wait_reason, 'runner_lost', task.autonomy_policy);
    this.store.bumpEpoch(task.id);
    const run = this.store.listRuns(task.id).find((item) => item.ended_at === null);
    if (run) this.store.patchRun(run.id, { status: 'paused', end_reason: 'runner_lost' });
    this.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, stopping: 1 });
    this.store.event({ taskId: task.id, runId: run?.id ?? null, type: 'runner.lost',
      payload: { summary: '运行器失联，停止确认中' } });
    if (task.parent_task_id) this.onSessionSettled(task.id);
  }

  private releaseConfirmedTreeLock(task: TaskRow): void {
    if (this.p1Active && task.state === 'waiting' && task.wait_reason === 'resource' &&
      this.store.database.get(`SELECT 1 FROM run_events e JOIN runs r ON r.id=e.run_id AND r.ended_at IS NULL
        WHERE e.task_id=? AND e.type IN ('p1.restart.interrupted','p1.action.revoked') AND json_extract(e.payload_json,'$.epoch')=?`, task.id, task.lease_epoch)) return;
    const handles = this.store.executions.forSession(task.id);
    for (const handle of handles.filter((item) => canStartReplacementExecution(item.state))) {
      const attempt = this.store.mustAttempt(handle.attempt_id);
      if (attempt.status === 'stopping') this.store.finishAttempt(attempt.id, 'stopped', 'remote_confirmed');
    }
    if (handles.every((item) => canStartReplacementExecution(item.state))) {
      this.store.systemPatch(task.id, { stopping: 0 });
    }
    const root = task.root_task_id ?? task.id;
    const parent = this.store.mustTask(root);
    if (['stopped', 'failed', 'cancelled', 'done'].includes(parent.state) && !this.replacementBlocked(parent)) {
      if (parent.stopping) this.store.systemPatch(root, { stopping: 0 });
      this.store.releaseSlot(root);
    }
  }

  private replacementBlocked(task: TaskRow): boolean {
    const sessions = task.parent_task_id ? [task] : this.store.tree(task.id);
    // 沙箱回收未确认时保持写锁（技术方案 5.1：停止未确认不释放锁）。
    if (sessions.some((session) => this.store.v3.sandboxesForTask(session.id)
      .some((sandbox) => sandbox.state === 'releasing' || sandbox.state === 'release_unconfirmed'))) return true;
    return sessions.some((session) => this.store.executions.forSession(session.id).some((handle) => !canStartReplacementExecution(handle.state)));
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
  } | CreateEmployeeV2Body | CreateEmployeeV3Body, key: string | undefined) {
    return this.idempotent(key, { op: 'create_employee', ...body }, async () => {
      // v3 请求体带 `skills`；v2 请求体带 `projectIds`（v1 用 projectId）。
      const v3: CreateEmployeeV3Body | undefined = 'skills' in body ? body as CreateEmployeeV3Body : undefined;
      const v2: CreateEmployeeV2Body | undefined = !v3 && 'projectIds' in body ? body as CreateEmployeeV2Body : undefined;
      const projectId = (v2 ?? v3)?.projectIds[0] ?? ('projectId' in body ? body.projectId : '');
      const environmentId = 'environmentId' in body ? body.environmentId ?? 'env_local' : 'env_local';
      const templateId = ('templateId' in body ? body.templateId : undefined) ?? DEFAULT_TEMPLATE_ID;
      const templateVersion = 'templateVersion' in body ? body.templateVersion : undefined;
      if (v2) for (const id of v2.projectIds) this.store.mustProject(id);
      if (v3) for (const id of v3.projectIds) this.store.mustProject(id);
      if (!Object.hasOwn(TEMPLATE_ROOTS, templateId)) {
        throw new RdError(ErrorCodes.validation, '岗位模板不存在');
      }
      if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能创建员工');
      const previous = this.store.employeeByRequest(body.requestId);
      if (previous) {
        if (previous.request_hash !== requestHash(body)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同请求');
        await this.configuration(previous);
        return { status: 201, body: { employee: this.employeeJson(previous) } };
      }
      const created = this.store.atomic(() => {
        const employee = this.store.insertEmployee({ name: body.name, templateId, scopeText: 'scopeText' in body ? body.scopeText ?? '' : '',
          projectId, environmentId, state: 'creating', setup: null,
          caps: caps(false, false), requestId: body.requestId, requestHash: requestHash(body) });
        if (v2) this.store.setEmployeeV2(employee.id, v2);
        if (v3) {
          this.store.setEmployeeV2(employee.id, { projectIds: v3.projectIds, defaultRunner: 'auto' });
          return this.store.patchEmployee(employee.id, employee.version, { responsibility: v3.responsibility, skills_json: JSON.stringify(v3.skills) });
        }
        return employee;
      });
      const employee = await this.setup(created, templateVersion);
      this.store.audit('employee.create', `创建员工 ${employee.name} → ${employee.state}`, { employeeId: employee.id });
      return { status: 201, body: { employee: this.employeeJson(employee) } };
    });
  }

  async retrySetup(id: string, key: string | undefined) {
    return this.idempotent(key, { op: 'retry_setup', id }, async () => {
      const current = this.store.mustEmployee(id);
      const employee = await this.attemptSetup(current);
      return { status: 200, body: { employee: this.employeeJson(employee) } };
    });
  }

  async setEmployeeState(id: string, body: { expectedVersion: number; state: 'paused' | 'disabled' | 'ready' }, key: string | undefined) {
    return this.idempotent(key, { op: 'employee_state', id, ...body }, async () => {
      const current = this.store.mustEmployee(id);
      if (current.version !== body.expectedVersion) {
        throw new RdError(ErrorCodes.version_conflict, '员工已被更新，请刷新后重试', { currentVersion: current.version });
      }
      // v3：offline 是工位失联状态，恢复在线走 go_online，其余迁移沿用 pause/disable/resume。
      const event = body.state === 'paused' ? 'pause' : body.state === 'disabled' ? 'disable' : current.state === 'offline' ? 'go_online' : 'resume';
      const state = transitionEmployee(current.state, event);
      const employee = this.store.patchEmployee(id, current.version, { state });
      if (state !== 'ready') {
        const tasks = this.activeSessionsOf(id);
        for (const id of new Set(tasks.map((task) => task.root_task_id ?? task.id))) this.fenceTreeRoot(id);
        for (const task of tasks) {
          const fresh = this.store.mustTask(task.id);
          if (!['stopped', 'failed', 'done', 'cancelled'].includes(fresh.state)) await this.stop(fresh.id, { expectedVersion: fresh.version, intent: 'pause' }, `employee-${randomUUID()}`);
        }
      }
      this.store.audit('employee.state', `员工状态 ${state}`, { employeeId: id });
      return { status: 200, body: { employee: this.employeeJson(employee) } };
    });
  }

  async listEmployees(projectIds?: readonly string[]) {
    const employees = this.store.listEmployees(projectIds);
    if (projectIds !== undefined) return { employees: employees.map((employee) => this.employeeJson(employee, projectIds)) };
    await Promise.all(employees.map((employee) => this.configuration(employee).catch(() => null)));
    return { employees: this.store.listEmployees().map((employee) => this.employeeJson(employee)) };
  }

  async getEmployee(id: string, projectIds?: readonly string[]) {
    if (projectIds !== undefined) {
      const employee = this.store.getEmployee(id);
      if (!employee || !this.store.employeeProjects(id).some((projectId) => projectIds.includes(projectId))) throw new RdError(ErrorCodes.not_found, '员工不存在');
      return { employee: this.employeeJson(employee, projectIds) };
    }
    await this.configuration(this.store.mustEmployee(id));
    return { employee: this.employeeJson(this.store.mustEmployee(id)) };
  }

  /**
   * 员工“连接与权限”只读视图（PRD FR-3.11～3.13）：逐系统展示账号标识、读范围、
   * 登录状态与“不能做的事”。接口永不接收、不返回凭证；凭证只由管理员通过服务端配置。
   */
  employeeConnections(id: string, visibleProjectIds?: readonly string[]) {
    const employee = this.store.mustEmployee(id);
    const projectIds = this.store.employeeProjects(id).filter((projectId) => visibleProjectIds?.includes(projectId) ?? true);
    if (visibleProjectIds && !projectIds.length) throw new RdError(ErrorCodes.not_found, '员工不存在');
    const logins = this.store.v3.listSystemLogins(id);
    const systems = projectIds.flatMap((projectId) =>
      this.store.v3.systemsForProject(projectId).map((system) => {
        const login = logins.find((row) => row.system_id === system.id);
        return {
          id: system.id, projectId, kind: system.kind, name: system.name, url: system.url, environment: system.environment,
          accountLabel: system.account_label, howTo: system.how_to, readOnlyConfirmed: system.read_only_confirmed === 1,
          state: login?.state ?? 'not_connected', checkedAt: login?.checked_at ?? null,
        };
      }));
    return {
      employeeId: employee.id,
      // 只读：不接受凭证，也不把凭证回传给界面。
      credentialsAccepted: false,
      codeHost: {
        mode: this.view.publisher === 'fake' ? 'fake' : 'real',
        configured: this.view.publisher !== 'fake',
        ...(visibleProjectIds === undefined ? {
          projectId: (this.view.publisher === 'github' ? this.view.github?.repo : this.view.gitlab.projectId) || null,
          tokenPresent: this.view.publisher === 'github' ? Boolean(this.view.github?.tokenPresent) : this.view.gitlab.tokenPresent,
        } : {}),
        accountLabel: null,
      },
      systems,
      cannot: ['生产发布', '合并', '推送受保护分支', '删除远端分支', '读取或输出凭证', '修改监控告警规则'],
    };
  }

  private projectViewOf(project: ProjectRow) {
    const settings = JSON.parse(project.settings_json || '{}') as {
      cloudAllowed?: boolean;
      cloudFirstApproved?: boolean;
      conventionsText?: string;
      codeHostKind?: 'fake' | 'gitlab' | 'github';
      remoteProjectRef?: string | null;
    };
    return {
      id: project.id,
      name: project.name,
      displayHttpUrl: project.display_http_url,
      baseBranch: project.base_branch,
      version: project.version,
      commands: JSON.parse(project.commands_json) as ProjectCommand[],
      protectedPaths: JSON.parse(project.protected_paths_json) as string[],
      conventionsRef: project.conventions_ref,
      conventionsText: typeof settings.conventionsText === 'string' ? settings.conventionsText : '',
      codeHostKind: settings.codeHostKind ?? null,
      remoteProjectRef: settings.remoteProjectRef === undefined ? project.gitlab_id : settings.remoteProjectRef,
      egress: this.sandboxEgress(project),
      cloudAllowed: settings.cloudAllowed === true,
      cloudFirstApproved: settings.cloudFirstApproved === true,
      knowledge: projectKnowledge(project.settings_json),
    };
  }

  listProjects(projectIds?: readonly string[]) {
    return {
      projects: this.store.listProjects(projectIds).map((project) => this.projectViewOf(project)),
    };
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
    const resolvedPath = resolve(body.repoPath.trim());
    if (!existsSync(resolvedPath)) throw new RdError(ErrorCodes.validation, '仓库本地路径不存在');
    const baseBranch = (body.baseBranch ?? 'main').trim();
    try {
      this.workspace.resolveBaseline(resolvedPath, baseBranch);
    } catch {
      throw new RdError(ErrorCodes.validation, '无法在该路径解析有效的 Git 基线分支');
    }
    const existing = this.store.getProject(id);
    if (existing) {
      if (!reuseExisting) throw new RdError(ErrorCodes.conflict, '项目已存在');
      return { project: this.projectViewOf(existing), inserted: false };
    }
    const commands = body.commands ?? [{ id: 'test-1', kind: 'test' as const, command: 'node --version', cwd: '.', required: false, timeoutMs: 30000, resultFormat: 'exit_code' as const }];
    this.store.insertProject({
      id,
      name: body.name.trim(),
      displayHttpUrl: body.displayHttpUrl?.trim() || resolvedPath,
      baseBranch,
      repoPath: resolvedPath,
      testCommands: commands.map((c) => c.command),
      protectedPaths: body.protectedPaths ?? ['.git/**'],
      conventionsRef: body.conventionsRef ?? 'README.md',
      gitlabId: body.remoteProjectRef ?? null,
      commands,
      settings: {
        ...(body.conventionsText ? { conventionsText: body.conventionsText } : {}),
        ...(body.codeHostKind ? { codeHostKind: body.codeHostKind } : {}),
        ...(body.remoteProjectRef ? { remoteProjectRef: body.remoteProjectRef } : {}),
      },
    });
    return { project: this.projectViewOf(this.store.mustProject(id)), inserted: true };
  }

  async createProject(body: Parameters<ControlPlane['registerProject']>[1], key?: string) {
    return this.idempotent(key ?? body.requestId, { op: 'project.create', ...body }, async () => {
      const id = `prj_${contentHash(`${body.requestId}:${resolve(body.repoPath.trim())}`).slice(-10)}`;
      const { project, inserted } = this.registerProject(id, body, true);
      if (inserted) {
        for (const emp of this.store.listEmployees()) {
          if (emp.request_id === PRESET_EMPLOYEE_REQUEST_ID) this.store.bindEmployeeProject(emp.id, id);
        }
        this.store.audit('project.created', `接入项目 ${body.name.trim()}`, {});
      }
      return { status: 201, body: { project, projects: this.listProjects().projects } };
    });
  }

  async updateProjectKnowledge(id: string, body: UpdateProjectKnowledgeBody, key?: string) {
    return this.idempotent(key, { op: 'project.knowledge', id, ...body }, async () => {
      const current = this.store.mustProject(id);
      if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '项目配置已变化');
      const settings = JSON.parse(current.settings_json) as Record<string, unknown>;
      if (body.knowledgeBaseId === null) {
        delete settings.knowledge;
      } else {
        const existing = projectKnowledge(current.settings_json);
        const destinationChanged = existing?.knowledgeBaseId !== body.knowledgeBaseId;
        const acknowledged = destinationChanged ? body.acknowledgeExternalContent === true : existing?.externalContentAcknowledged === true;
        if (body.enabled && !acknowledged) throw new RdError(ErrorCodes.unauthorized_action, '启用知识库前需要确认内容会发送到外部服务');
        settings.knowledge = KnowledgeBinding.parse({
          provider: 'agentkit', knowledgeBaseId: body.knowledgeBaseId, enabled: body.enabled,
          externalContentAcknowledged: acknowledged,
        });
      }
      const updated = this.store.updateProject(id, body.expectedVersion, { settings });
      this.store.audit('project.knowledge', body.knowledgeBaseId ? (body.enabled ? '绑定知识库' : '停用知识库') : '解除知识库绑定', {});
      return { status: 200, body: { project: this.listProjects().projects.find((item) => item.id === updated.id) } };
    });
  }

  listRunners() {
    const local = this.localRunner.health(); const cloud = this.remoteRunner.health();
    return { local: { ...local, id: this.localRunner.id, capacity: this.localRunner.capacity,
      running: this.store.executions.countRunning(this.localRunner.id), label: '本地' },
    cloud: { ...cloud, id: this.remoteRunner.id, label: cloud.reason === 'agentkit_not_admitted' ? 'AgentKit 未准入' : '模拟云端（开发）',
      simulated: cloud.reason !== 'agentkit_not_admitted' } };
  }

  async updateProjectCloud(id: string, body: UpdateProjectCloudBody, key?: string, caller?: CallerContext) {
    const operationKey = caller && key ? 'p1.cloud.' + requestHash([caller.issuer, caller.subjectId, id, key]) : key;
    return this.idempotent(operationKey, { op: 'project.cloud', id, ...body }, async () => {
      const current = this.store.mustProject(id);
      if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '项目配置已变化');
      const settings = JSON.parse(current.settings_json) as Record<string, unknown>;
      if (body.allowed && settings.cloudAllowed !== true && body.acknowledgeUpload !== true) {
        throw new RdError(ErrorCodes.unauthorized_action, '首次上传需要确认');
      }
      const updated = this.store.atomic(() => {
        const project = this.store.updateProject(id, body.expectedVersion, { settings: { ...settings, cloudAllowed: body.allowed,
          cloudFirstApproved: body.allowed ? true : settings.cloudFirstApproved === true } });
        if (caller) recordP1Audit(this.store.database, caller, { projectId: id, action: 'project.cloud', targetType: 'project',
          targetId: id, version: project.version, summary: body.allowed ? '确认项目云端检出' : '撤销项目云端检出' }, new Date().toISOString());
        return project;
      });
      if (body.allowed && body.acknowledgeUpload) this.store.audit('project.cloud_upload_ack', '确认上传项目代码到运行器', {});
      if (!body.allowed) {
        const active = this.store.tasksIn(['understanding', 'running', 'verifying'])
          .filter((task) => task.project_id === id && task.selected_runner === 'cloud')
          .sort((a, b) => Number(Boolean(b.parent_task_id)) - Number(Boolean(a.parent_task_id)));
        const roots = [...new Set(active.map((task) => task.root_task_id ?? task.id))];
        for (const root of roots) this.fenceTreeRoot(root);
        for (const root of roots) {
          const fresh = this.store.mustTask(root);
          if (['understanding', 'running', 'verifying'].includes(fresh.state)) {
            await this.stop(fresh.id, { expectedVersion: fresh.version, intent: 'pause' }, `cloud-off-${randomUUID()}`);
          }
        }
      }
      this.store.audit('project.cloud', body.allowed ? '允许云端运行' : '项目改为仅本地', {});
      return { status: 200, body: { project: this.listProjects().projects.find((item) => item.id === updated.id) } };
    });
  }

  async listTemplates() {
    const templates = [];
    for (const id of Object.keys(TEMPLATE_ROOTS)) {
      const value = await readEmployeeTemplate(templateRoot(id));
      templates.push({ id: value.template.templateId, name: value.template.displayName, selectable: true,
        version: value.template.templateVersion, roleDocs: value.prompts, skills: value.skills });
    }
    return { templates };
  }

  private environment(): EnvironmentDefinition {
    return EnvironmentDefinition.parse(this.store.getSetting('environment_local') ?? { schemaVersion: 1, environmentId: 'env_local', version: 1,
      executor: 'local', profileVersion: '1.0.0', modelRouteRef: 'default', capabilities: [...AgentCapability.options], dependencyPolicy: 'approved_commands', protectedPaths: ['.git/**'] });
  }

  listEnvironments() {
    const environment = this.environment();
    const ready = this.runtime.id === 'fake' || sandboxAvailable();
    return { environments: [{ ...environment, id: 'env_local', name: '本地隔离执行环境', status: ready ? 'ready' : 'blocked',
      readiness: [{ code: 'os_sandbox', status: ready ? 'ready' : 'unsupported', message: this.runtime.id === 'fake' ? '模拟环境' : 'macOS Seatbelt', retryable: false }] }] };
  }

  async updateEnvironment(id: string, body: { expectedVersion: number; dependencyPolicy?: 'none' | 'approved_commands'; capabilities?: AgentCapability[]; protectedPaths?: string[] }, key?: string) {
    return this.idempotent(key, { id, ...body }, async () => {
      if (id !== 'env_local') throw new RdError(ErrorCodes.not_found, '环境不存在');
      const current = this.environment();
      if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '环境配置已更新，请刷新');
      const next = EnvironmentDefinition.parse({ ...current, version: current.version + 1,
        dependencyPolicy: body.dependencyPolicy ?? current.dependencyPolicy, capabilities: body.capabilities ?? current.capabilities,
        protectedPaths: [...new Set(['.git/**', ...(body.protectedPaths ?? current.protectedPaths)])] });
      this.store.setSetting('environment_local', next);
      const reduced = current.capabilities.some((capability) => !next.capabilities.includes(capability)) || (current.dependencyPolicy === 'approved_commands' && next.dependencyPolicy === 'none') || next.protectedPaths.some((path) => !current.protectedPaths.includes(path));
      if (reduced) {
        const active = this.store.tasksIn(['understanding', 'running', 'verifying'])
          .sort((a, b) => Number(Boolean(b.parent_task_id)) - Number(Boolean(a.parent_task_id)));
        for (const task of active) {
          this.store.bumpEpoch(task.id);
          this.store.stopAttempts(task.id, 'environment_authorization_reduced');
          this.store.releaseSlot(task.id);
          const run = this.store.listRuns(task.id).find((item) => item.ended_at === null);
          if (run) this.store.patchRun(run.id, { status: 'paused', ended_at: null, end_reason: 'environment_authorization_reduced' });
          this.store.systemPatch(task.id, { state: 'stopped', wait_reason: null, stopping: 1 });
        }
        for (const task of active) await this.interrupt(task.id);
        for (const task of active) this.releaseConfirmedTreeLock(this.store.mustTask(task.id));
      }
      return { status: 200, body: this.listEnvironments() };
    });
  }

  async updateProject(id: string, body: {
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
    const operationKey = caller && key ? 'p1.project.' + requestHash([caller.issuer, caller.subjectId, id, key]) : key;
    return this.idempotent(operationKey, { id, ...body }, async () => {
      const current = this.store.mustProject(id);
      if (body.baseBranch) this.workspace.resolveBaseline(current.repo_path, body.baseBranch);
      const settings = JSON.parse(current.settings_json || '{}') as Record<string, unknown>;
      const nextSettings = {
        ...settings,
        ...(body.egress !== undefined ? { egress: body.egress } : {}),
        ...(body.conventionsText !== undefined ? { conventionsText: body.conventionsText } : {}),
        ...(body.codeHostKind !== undefined ? { codeHostKind: body.codeHostKind } : {}),
        ...(body.remoteProjectRef !== undefined ? { remoteProjectRef: body.remoteProjectRef } : {}),
      };
      this.store.atomic(() => {
        const updated = this.store.updateProject(id, body.expectedVersion, {
          ...(body.name !== undefined ? { name: body.name.trim() } : {}),
          ...(body.baseBranch !== undefined ? { baseBranch: body.baseBranch } : {}),
          ...(body.commands !== undefined ? { commands: body.commands } : {}),
          ...(body.protectedPaths !== undefined ? { protectedPaths: body.protectedPaths } : {}),
          settings: nextSettings,
        });
        if (caller) recordP1Audit(this.store.database, caller, { projectId: id, action: 'project.config', targetType: 'project',
          targetId: id, version: updated.version, summary: '更新项目配置' }, new Date().toISOString());
      });
      return { status: 200, body: this.listProjects(caller ? [id] : undefined) };
    });
  }

  // ---------------------------------------------------------------- v3 系统登记（project_systems）

  private projectSystemView(system: ProjectSystemRow) {
    return {
      id: system.id, projectId: system.project_id, kind: system.kind, name: system.name, url: system.url,
      environment: system.environment, accountLabel: system.account_label, howTo: system.how_to,
      readOnlyConfirmed: Boolean(system.read_only_confirmed), version: system.version,
      createdAt: system.created_at, updatedAt: system.updated_at,
    };
  }

  /** 契约校验（https、monitor / log 必须只读确认）+ 同项目名称唯一。 */
  private projectSystemInput(projectId: string, input: {
    kind: SystemKind; name: string; url: string; environment: string; accountLabel: string; howTo: string; readOnlyConfirmed: boolean;
  }, selfId?: string): ProjectSystem {
    const result = ProjectSystem.safeParse({ id: selfId ?? 'pending', ...input });
    if (!result.success) {
      throw new RdError(ErrorCodes.validation, '系统登记字段不正确', {
        issues: result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      });
    }
    const parsed = result.data;
    const duplicate = this.store.v3.systemsForProject(projectId).find((system) => system.name === parsed.name && system.id !== (selfId ?? ''));
    if (duplicate) throw new RdError(ErrorCodes.conflict, '同一项目内系统名称不能重复', { systemId: duplicate.id });
    return parsed;
  }

  private mustProjectSystem(projectId: string, systemId: string): ProjectSystemRow {
    const system = this.store.v3.mustSystem(systemId);
    if (system.project_id !== projectId) throw new RdError(ErrorCodes.not_found, '系统登记不存在');
    return system;
  }

  /** 提供方只需要登记字段；数据库行不进入提供方接口。 */
  private clientSystem(row: ProjectSystemRow): ProjectSystem {
    return {
      id: row.id, kind: row.kind, name: row.name, url: row.url, environment: row.environment,
      accountLabel: row.account_label, howTo: row.how_to, readOnlyConfirmed: Boolean(row.read_only_confirmed),
    };
  }

  listProjectSystems(projectId: string) {
    this.store.mustProject(projectId);
    return { systems: this.store.v3.systemsForProject(projectId).map((system) => this.projectSystemView(system)) };
  }

  async createProjectSystem(projectId: string, body: {
    kind: SystemKind; name: string; url: string; environment: string; accountLabel: string; howTo: string; readOnlyConfirmed: boolean;
  }, key?: string) {
    return this.idempotent(key, { op: 'create_project_system', projectId, ...body }, async () => {
      this.store.mustProject(projectId);
      const parsed = this.projectSystemInput(projectId, body);
      const row = this.store.v3.insertSystem({ projectId, kind: parsed.kind, name: parsed.name, url: parsed.url,
        environment: parsed.environment, accountLabel: parsed.accountLabel, howTo: parsed.howTo, readOnlyConfirmed: parsed.readOnlyConfirmed });
      this.store.audit('project.system.create', `登记系统 ${parsed.name}`, {});
      return { status: 201, body: this.projectSystemView(row) };
    });
  }

  async updateProjectSystem(projectId: string, systemId: string, body: { expectedVersion: number } & Partial<{
    kind: SystemKind; name: string; url: string; environment: string; accountLabel: string; howTo: string; readOnlyConfirmed: boolean;
  }>, key?: string) {
    return this.idempotent(key, { op: 'update_project_system', projectId, systemId, ...body }, async () => {
      const current = this.mustProjectSystem(projectId, systemId);
      // 合并后再整体校验：只读确认不能通过只改 kind 绕过。
      const merged = this.projectSystemInput(projectId, {
        kind: body.kind ?? current.kind, name: body.name ?? current.name, url: body.url ?? current.url,
        environment: body.environment ?? current.environment, accountLabel: body.accountLabel ?? current.account_label,
        howTo: body.howTo ?? current.how_to, readOnlyConfirmed: body.readOnlyConfirmed ?? Boolean(current.read_only_confirmed),
      }, systemId);
      const row = this.store.v3.updateSystem(systemId, body.expectedVersion, { kind: merged.kind, name: merged.name, url: merged.url,
        environment: merged.environment, accountLabel: merged.accountLabel, howTo: merged.howTo, readOnlyConfirmed: merged.readOnlyConfirmed });
      this.store.audit('project.system.update', `修改系统登记 ${merged.name}`, {});
      return { status: 200, body: this.projectSystemView(row) };
    });
  }

  async deleteProjectSystem(projectId: string, systemId: string, body: { expectedVersion: number }, key?: string) {
    return this.idempotent(key, { op: 'delete_project_system', projectId, systemId, ...body }, async () => {
      const current = this.mustProjectSystem(projectId, systemId);
      this.store.v3.deleteSystem(systemId, body.expectedVersion);
      this.store.audit('project.system.delete', `删除系统登记 ${current.name}`, {});
      return { status: 200, body: { ok: true, systemId } };
    });
  }

  /** 一次性登录会话地址：只给人打开，不进入模型输入，也不保存任何凭证。 */
  async systemLoginSession(projectId: string, systemId: string) {
    const system = this.mustProjectSystem(projectId, systemId);
    const employee = this.store.listEmployees().find((item) => this.store.employeeProjects(item.id).includes(projectId));
    if (!employee) throw new RdError(ErrorCodes.not_ready, '项目没有绑定员工，不能创建登录会话');
    const session = await this.browserProvider.loginSession(employee.id, this.clientSystem(system));
    this.store.audit('project.system.login_session', `打开系统登录会话 ${system.name}`, { employeeId: employee.id });
    return { systemId, url: session.url, expiresAt: session.expiresAt, simulated: this.browserProvider.id === 'fake' };
  }

  /** 登录状态：每次读取都更新 `system_logins`，不可用时返回明确状态而不是缓存。 */
  async systemLoginState(projectId: string, systemId: string, employeeId: string) {
    const system = this.mustProjectSystem(projectId, systemId);
    this.store.mustEmployee(employeeId);
    if (!this.store.employeeProjects(employeeId).includes(projectId)) throw new RdError(ErrorCodes.unauthorized_action, '员工未绑定该项目');
    const state = await this.browserProvider.loginState(employeeId, this.clientSystem(system));
    const row = this.store.v3.setSystemLogin({ systemId, employeeId, state });
    return { systemId, employeeId, state: row.state, checkedAt: row.checked_at };
  }

  /** 每 10 分钟一次登录状态巡检（技术方案 9.2）；调度器按节拍调用。 */
  async patrolSystemLogins(now = new Date()): Promise<void> {
    if (this.lastLoginPatrolAt && now.getTime() - this.lastLoginPatrolAt.getTime() < 10 * 60_000) return;
    this.lastLoginPatrolAt = now;
    for (const project of this.store.listProjects()) {
      const employees = this.store.listEmployees().filter((employee) => employee.state !== 'disabled' && this.store.employeeProjects(employee.id).includes(project.id));
      for (const system of this.store.v3.systemsForProject(project.id)) {
        for (const employee of employees) {
          let state: SystemLoginState;
          try { state = await this.browserProvider.loginState(employee.id, this.clientSystem(system)); }
          catch { state = 'unreachable'; }
          this.store.v3.setSystemLogin({ systemId: system.id, employeeId: employee.id, state, checkedAt: now.toISOString() });
        }
      }
    }
  }

  // ---------------------------------------------------------------- v3 分析流程（页面观察）

  /**
   * 页面观察工具的运行期句柄：每次 `open` / `act` 后检查同源；跳出即关闭页面并记
   * 失败观察。模型只能引用平台留存的观察 id，不能自造。
   */
  observeRuntime(task: TaskRow): ObserveRuntime {
    const employeeId = task.employee_id;
    const projectId = task.project_id;
    let refs = this.recentChangeRefs.get(task.id);
    if (!refs) { refs = new Set<string>(); this.recentChangeRefs.set(task.id, refs); }
    const changes = refs;
    const pages = new Map<string, ProjectSystemRow>();
    const systemOfPage = (pageId: string): ProjectSystemRow => {
      const system = pages.get(pageId);
      if (!system) throw new RdError(ErrorCodes.not_found, '页面不存在或已关闭');
      return system;
    };
    /** 读取失败也留一条失败观察（文字为空），并返回固定错误；调用方不得把失败当成功。 */
    const failObservation = (system: ProjectSystemRow, url: string, reason: string): RdError => {
      this.observations.recordFailure({ taskId: task.id, systemId: system.id, url, reason });
      const summary = reason === 'cross_origin'
        ? '页面跳出已登记系统的同源范围，已关闭并记录失败观察'
        : `系统页面读取失败（${reason}），已记录失败观察`;
      this.store.event({ taskId: task.id, runId: null, type: 'observe.failed', payload: { summary, systemId: system.id } });
      return new ObservationFailure(summary);
    };
    const assertObservedOrigin = async (system: ProjectSystemRow, pageId: string, url: string, login?: SystemLoginState): Promise<void> => {
      const same = sameOrigin(system.url, url);
      const loginOk = login === undefined || login === 'ok';
      if (same && loginOk) {
        this.store.v3.setSystemLogin({ systemId: system.id, employeeId, state: 'ok' });
        return;
      }
      await this.browserProvider.close(pageId).catch(() => undefined);
      pages.delete(pageId);
      throw failObservation(system, url, same ? `login_${login}` : 'cross_origin');
    };
    const providerReason = (error: unknown): string => error instanceof BrowserProviderError ? error.code : 'provider_failed';
    return {
      systems: async () => this.store.v3.systemsForProject(projectId)
        .map((system) => ({ id: system.id, kind: system.kind, name: system.name, environment: system.environment })),
      open: async ({ systemId, pathAndQuery }) => {
        const system = this.mustProjectSystem(projectId, systemId);
        let page;
        try { page = await this.browserProvider.open(employeeId, this.clientSystem(system), pathAndQuery ?? '/'); }
        catch (error) { throw failObservation(system, system.url, providerReason(error)); }
        await assertObservedOrigin(system, page.pageId, page.url, page.login);
        pages.set(page.pageId, system);
        return page;
      },
      act: async ({ pageId, action }) => {
        const system = systemOfPage(pageId);
        let result;
        try { result = await this.browserProvider.act(pageId, action); }
        catch (error) {
          await this.browserProvider.close(pageId).catch(() => undefined);
          pages.delete(pageId);
          throw failObservation(system, system.url, providerReason(error));
        }
        await assertObservedOrigin(system, pageId, result.url);
        pages.set(pageId, system);
        return result;
      },
      capture: async ({ pageId }) => {
        const system = systemOfPage(pageId);
        let captured;
        try { captured = await this.browserProvider.capture(pageId); }
        catch (error) { throw failObservation(system, system.url, providerReason(error)); }
        await assertObservedOrigin(system, pageId, captured.url);
        pages.set(pageId, system);
        const stored = this.observations.capture({ taskId: task.id, systemId: system.id, url: captured.url,
          text: captured.text, screenshotPath: captured.screenshotPath });
        this.store.v3.setSystemLogin({ systemId: system.id, employeeId, state: 'ok' });
        return { observationId: stored.row.id, url: captured.url, modelText: stored.modelText, textBytes: stored.textBytes, truncated: stored.truncated };
      },
      changesRecent: async ({ hours }) => {
        const recent = this.recentChangesFor(task, hours);
        // 平台记录“模型实际看到过的变更”，分析报告只能引用这些 ref。
        for (const change of recent) { changes.add(change.ref); changes.add(change.sha); }
        return recent;
      },
    };
  }

  /** 模拟代码托管的近期变更：确定性合成数据，只读，不含凭证与真实地址。 */
  private recentChangesFor(task: TaskRow, hours: number): Array<{ ref: string; title: string; mergedAt: string; sha: string }> {
    const project = this.store.mustProject(task.project_id);
    const baseSha = this.workspace.resolveBaseline(project.repo_path, project.base_branch);
    const mergedAt = new Date(Date.now() - Math.max(1, Math.min(hours, 1)) * 60 * 60 * 1000).toISOString();
    return [{ ref: 'MR!1', title: '合成变更：上游超时修复', mergedAt, sha: baseSha }];
  }

  // ---------------------------------------------------------------- v3 分析报告转开发工作项

  /** 报告转开发：新建独立开发工作项，来源标明转入，报告作为不可信前序材料注入。 */
  async deriveSession(ref: string, body: { requestId: string; employeeId?: string; goal?: string }, key?: string) {
    return this.idempotent(key, { op: 'derive_session', ref, ...body }, async () => {
      const source = this.store.mustTaskByRef(ref);
      if (source.work_kind !== 'analysis') throw new RdError(ErrorCodes.validation, '只有分析工作项可以转为开发工作项');
      if (!['review', 'done'].includes(source.state)) throw new RdError(ErrorCodes.conflict, '分析报告尚未通过平台校验，不能转开发');
      const artifact = this.store.artifacts(source.id).find((item) => item.kind === 'report');
      if (!artifact) throw new RdError(ErrorCodes.conflict, '分析报告不存在');
      const parsedReport = AnalysisReport.safeParse(JSON.parse(artifact.data_json));
      if (!parsedReport.success) throw new RdError(ErrorCodes.validation, '分析报告字段不合法，不能转开发');
      const report = parsedReport.data;
      const goal = body.goal?.trim() || `【转入开发】${report.conclusion}\n\n建议：${report.recommendation || '按分析结论修复'}`;
      // 转开发是独立授权的工作项：按 code 类型的正常指派规则选人（源员工可能只有 observe 能力）。
      const result = await this.createSession({
        requestId: body.requestId, goal, projectId: source.project_id,
        ...(body.employeeId ? { employeeId: body.employeeId } : {}),
        workKind: 'code', sourceTaskId: source.id, sourceDeliveryVersion: artifact.delivery_version, runnerPref: 'auto',
      }, `${key ?? 'derive'}:session`);
      this.store.systemPatch(result.body.task.id, { derived_from: source.id, source_kind: 'derived',
        source_ref_json: JSON.stringify({ derivedFrom: source.id, analysisReportHash: artifact.sha256 }) });
      this.store.event({ taskId: result.body.task.id, runId: null, type: 'session.derived',
        payload: { summary: `由分析工作项 ${source.public_number} 转入`, derivedFrom: source.id } });
      this.store.event({ taskId: source.id, runId: null, type: 'task.derived',
        payload: { summary: `已转为开发工作项 ${result.body.task.publicNumber}`, derivedTo: result.body.task.id } });
      return result;
    });
  }

  async updateEmployee(id: string, body: { expectedVersion: number; name?: string; scopeText?: string; templateVersion?: string }, key?: string) {
    return this.idempotent(key, { id, ...body }, async () => {
      const current = this.store.mustEmployee(id);
      if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工配置已更新，请刷新');
      const revisionId = this.store.reserveRevision(id);
      let configuration: CompiledEmployeeConfiguration;
      try {
        const active = current.active_revision_id ? this.store.revision(current.active_revision_id) : undefined;
        const placeholder = active?.template_version === 'v1' && !active.bundle_path && !active.files_sha256;
        if (current.active_revision_id && !active) throw new Error('configuration.missing');
        if (active && !active.bundle_path && !placeholder) throw new Error('configuration.missing');
        const previous = active?.bundle_path && (body.templateVersion === undefined || body.templateVersion === active.template_version) ? active : undefined;
        if (previous?.bundle_path) {
          const frozen = await loadEmployeeConfiguration(previous.bundle_path);
          if (frozen.manifest.bundleHash !== previous.files_sha256 || frozen.manifest.employeeId !== id ||
            frozen.manifest.revisionId !== previous.id || frozen.manifest.templateVersion !== previous.template_version ||
            previous.employee_id !== id) throw new Error('configuration.binding_mismatch');
        }
        configuration = await compileEmployeeConfiguration({ employeeId: id, revisionId, name: body.name ?? current.name, scopeText: body.scopeText ?? current.scope_text,
          responsibility: current.responsibility, skills: parseEmployeeSkills(current.skills_json),
          templateVersion: body.templateVersion, baseBundlePath: previous?.bundle_path ?? undefined, outputRoot: join(this.workspace.dataDir, 'employee-configs') });
      } catch { throw new RdError(ErrorCodes.validation, '配置升级失败，当前生效版本保持不变'); }
      if (this.store.mustEmployee(id).version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工配置已更新，请刷新');
      this.store.completeRevision(revisionId, { templateVersion: configuration.manifest.templateVersion, bundlePath: configuration.bundlePath, hash: configuration.manifest.bundleHash, manifest: configuration.manifest });
      const employee = this.store.patchEmployee(id, body.expectedVersion, { name: body.name ?? current.name, scope_text: body.scopeText ?? current.scope_text, active_revision_id: revisionId });
      this.configurations.set(id, configuration);
      return { status: 200, body: { employee: this.employeeJson(employee) } };
    });
  }

  /**
   * 修改能力范围（PRD FR-3.8、FR-3.10）：生成新的配置版本，只影响之后的新工作项。
   * 收紧立即生效——失去所需能力的在途工作项在下一个检查点被围栏停止（复用撤权/停用路径）；
   * 放宽不改变在途工作项，只对新工作项生效。
   */
  async updateEmployeeSkills(id: string, body: UpdateEmployeeSkillsBody, key?: string) {
    return this.idempotent(key, { op: 'employee_skills', id, ...body }, async () => {
      const current = this.store.mustEmployee(id);
      if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工配置已更新，请刷新');
      const revisionId = this.store.reserveRevision(id);
      let configuration: CompiledEmployeeConfiguration;
      try {
        const active = current.active_revision_id ? this.store.revision(current.active_revision_id) : undefined;
        const placeholder = active?.template_version === 'v1' && !active.bundle_path && !active.files_sha256;
        if (current.active_revision_id && !active) throw new Error('configuration.missing');
        if (active && !active.bundle_path && !placeholder) throw new Error('configuration.missing');
        const frozen = active?.bundle_path ? await loadEmployeeConfiguration(active.bundle_path) : undefined;
        if (frozen && (frozen.manifest.bundleHash !== active!.files_sha256 || frozen.manifest.employeeId !== id ||
          frozen.manifest.revisionId !== active!.id || frozen.manifest.templateVersion !== active!.template_version ||
          active!.employee_id !== id)) throw new Error('configuration.binding_mismatch');
        configuration = await compileEmployeeConfiguration({ employeeId: id, revisionId,
          name: frozen?.employee.name ?? current.name,
          scopeText: frozen?.employee.scopeText ?? current.scope_text,
          responsibility: frozen?.employee.responsibility ?? current.responsibility,
          skills: body.skills, baseBundlePath: frozen?.bundlePath,
          outputRoot: join(this.workspace.dataDir, 'employee-configs') });
      } catch { throw new RdError(ErrorCodes.validation, '配置升级失败，当前生效版本保持不变'); }
      if (this.store.mustEmployee(id).version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '员工配置已更新，请刷新');
      this.store.completeRevision(revisionId, { templateVersion: configuration.manifest.templateVersion, bundlePath: configuration.bundlePath, hash: configuration.manifest.bundleHash, manifest: configuration.manifest });
      const employee = this.store.patchEmployee(id, body.expectedVersion, { skills_json: JSON.stringify(body.skills), active_revision_id: revisionId });
      this.configurations.set(id, configuration);
      await this.revokeSessionsLosingCapability(id, configuration.template.capabilityCeiling);
      this.store.audit('employee.skills', `员工能力范围更新为 ${skillLabel(body.skills)}`, { employeeId: id });
      return { status: 200, body: { employee: this.employeeJson(employee) } };
    });
  }

  /** 该员工进行中的工作项；停用/撤权/收紧能力共用同一筛选。 */
  private activeSessionsOf(employeeId: string): TaskRow[] {
    return this.store.tasksIn(['queued', 'understanding', 'running', 'verifying', 'waiting'])
      .filter((item) => item.employee_id === employeeId && (item.autonomy_policy === 'v2_publish'
        ? item.state !== 'waiting' || Boolean(item.parent_task_id) || this.store.children(item.id).length > 0 ||
          this.store.executions.forSession(item.id).some((handle) => !canStartReplacementExecution(handle.state))
        : ['understanding', 'running', 'verifying'].includes(item.state)))
      .sort((a, b) => Number(Boolean(b.parent_task_id)) - Number(Boolean(a.parent_task_id)));
  }

  /** 判断在途工作项是否仍具备能力时使用的代表能力：v3 按 work_kind，v2 按 task_kind。 */
  private requiredCapabilityOf(task: TaskRow): AgentCapability {
    if (task.work_kind === 'code' && task.task_kind === 'review') return 'submit_report';
    return WORK_KIND_CAPABILITY[task.work_kind];
  }

  /** 收紧能力范围：围栏并停止失去所需能力的在途工作项；放宽不触碰在途。 */
  private async revokeSessionsLosingCapability(employeeId: string, ceiling: readonly AgentCapability[]): Promise<void> {
    const losing = this.activeSessionsOf(employeeId).filter((task) => !ceiling.includes(this.requiredCapabilityOf(task)));
    for (const rootId of new Set(losing.map((task) => task.root_task_id ?? task.id))) this.fenceTreeRoot(rootId);
    for (const task of losing) {
      const fresh = this.store.mustTask(task.id);
      if (!['stopped', 'failed', 'done', 'cancelled'].includes(fresh.state)) {
        await this.stop(fresh.id, { expectedVersion: fresh.version, intent: 'pause' }, `employee-capability-${randomUUID()}`);
      }
    }
  }

  async createTask(body: { goal: string; employeeId: string; projectId: string; requestId: string; taskKind?: TaskKind; sourceTaskId?: string; sourceDeliveryVersion?: number }, key: string | undefined) {
    return this.idempotent(key, { op: 'create_task', ...body }, async () => {
      return this.insertSession(body, body);
    });
  }

  async createSession(body: CreateSessionBody, key: string | undefined) {
    return this.idempotent(key, { op: 'create_session', ...body }, async () => {
      const previous = this.store.taskByRequest(body.requestId);
      if (previous) {
        if (previous.request_hash !== requestHash(body)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同请求');
        return { status: this.background ? 202 : 201, body: { ...this.project(previous.id), assignment: this.sessionAssignment(previous.id) } };
      }
      if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能派新任务');
      const projects = this.store.listProjects();
      const projectId = body.projectId ?? (projects.length === 1 ? projects[0]!.id : undefined);
      if (!projectId) throw new RdError(ErrorCodes.validation, '请选择项目');
      this.store.mustProject(projectId);
      const { assignedBody, assignment } = await this.assignSession(reviewSessionRequest(body), projectId);
      const result = await this.insertSession(assignedBody, body, { assignment, runnerPref: body.runnerPref });
      return { ...result, body: { ...result.body, assignment: this.sessionAssignment(result.body.task.id) ?? assignment } };
    });
  }

  private async assignSession(body: CreateSessionBody, projectId: string, projectOnly = false) {
      // v3：显式 workKind 决定所需能力；缺省 taskKind 时按工作项类型推导，避免只读类型被要求写权限。
      const taskKind = body.taskKind ?? (body.workKind ? taskKindOf(body.workKind) : inferTaskKind(body.goal));
      const records = this.store.listEmployees().filter(employee => !projectOnly || this.store.employeeProjects(employee.id).includes(projectId));
      const employees = await Promise.all(records.map(async (employee) => {
        const configuration = await this.configuration(employee).catch(() => null);
        return { id: employee.id, name: employee.name, state: configuration ? employee.state : 'needs_setup' as const,
          projectIds: this.store.employeeProjects(employee.id), capabilityCeiling: configuration?.template.capabilityCeiling ?? [] };
      }));
      // 自动指派：只选在线、已绑定项目、具备对应能力的员工；并列时取进行中工作项最少的。
      const assignment = resolveAssignee({ goal: body.goal, explicitEmployeeId: body.employeeId, projectId, taskKind,
        workKind: body.workKind, activeCount: (employeeId) => this.activeWorkCount(employeeId), employees });
      if (!assignment.ok) throw new RdError(ErrorCodes.not_ready, '没有可接活的员工', { reason: assignment.reason });
      const assigned = { employeeId: assignment.employeeId, via: assignment.via,
        ...(assignment.reassignedFrom ? { reassignedFrom: assignment.reassignedFrom } : {}),
        ...(assignment.reassignReason ? { reassignReason: assignment.reassignReason } : {}) };
      const mention = body.employeeId ? null : parseMention(body.goal, employees.map((employee) => employee.name));
      if (mention && !mention.goalWithoutMention) throw new RdError(ErrorCodes.validation, '请输入任务目标');
      return { assignedBody: { ...body, goal: mention?.goalWithoutMention ?? body.goal, taskKind, employeeId: assignment.employeeId, projectId },
        assignment: assigned };
  }

  async prepareP1Start(body: WorkRequest, caller: CallerContext, deferContextFreeze = false) {
    if ((body.workKind && body.workKind !== 'code') || body.taskKind === 'review' || body.memberEmployeeIds?.length ||
      (body.target && body.target.type !== 'none') || body.mergeRequestIid || body.reviewTarget || body.runnerPref === 'cloud') {
      throw new RdError(ErrorCodes.validation, '此工作台支持向单名员工派发开发任务');
    }
    const { assignedBody, assignment } = await this.assignSession({ ...body, workKind: 'code', taskKind: 'coding' }, body.projectId, true);
    const session = { assignment, runnerPref: 'local', p1Start: { traceId: caller.traceId, deferContextFreeze } };
    const prepared = await this.prepareSession(assignedBody, session);
    const internalRequestId = 'p1:' + requestHash([body.projectId, caller.issuer, caller.subjectId, body.requestId]);
    return () => {
      const project = this.store.mustProject(body.projectId);
      const employee = this.store.mustEmployee(assignedBody.employeeId);
      if (employee.version !== prepared.employee.version || employee.active_revision_id !== prepared.employee.active_revision_id ||
        employee.state !== 'ready' || project.version !== prepared.project.version ||
        prepared.environment.version !== this.environment().version) throw new RdError(ErrorCodes.version_conflict, '项目或员工配置已变化，请重新派活');
      this.assertP1StartEnvironment(project);
      const task = this.insertPreparedSession({ ...assignedBody, requestId: internalRequestId }, body, prepared, session);
      const runId = this.store.openRun(task.id).id;
      this.store.event({ taskId: task.id, runId, type: 'p1.start.spec', payload: { epoch: task.lease_epoch,
        projectId: project.id, employeeId: employee.id, revisionId: employee.active_revision_id, baseSha: task.base_sha } });
      return { taskId: task.id, executionSpecId: runId };
    };
  }

  private assertP1StartEnvironment(project: ProjectRow): void {
    if ((JSON.parse(project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true) {
      throw new RdError(ErrorCodes.conflict, '项目未确认代码会检出到云端沙箱', { reason: 'cloud_upload_not_confirmed' });
    }
    if (!this.sandboxProvider?.health().available) throw new RdError(ErrorCodes.not_ready, '工作沙箱不可用');
    if (!this.sandboxProvider.health('verify').available) throw new RdError(ErrorCodes.not_ready, '当前沙箱提供方尚不支持独立候选验证');
    this.assertP1Repository(project);
  }

  private assertP1Repository(project: ProjectRow): void {
    const settings = JSON.parse(project.settings_json) as { codeHostKind?: string; remoteProjectRef?: string };
    if (this.publisher.mode === 'fake') {
      if (settings.codeHostKind === 'github' || settings.codeHostKind === 'gitlab' || settings.remoteProjectRef) {
        throw new RdError(ErrorCodes.not_ready, '项目已登记远端仓库，请配置对应的代码发布连接');
      }
      return;
    }
    const origin = git(project.repo_path, ['remote', 'get-url', 'origin'], this.workspace.dataDir);
    if (this.runtime.id !== 'dsh' || !this.sandboxProvider || this.sandboxProvider.id === 'fake' ||
      settings.codeHostKind !== this.publisher.mode || !project.gitlab_id || project.gitlab_id !== settings.remoteProjectRef ||
      origin.status !== 0 || !this.publisher.matchesRepository?.(project.gitlab_id, origin.stdout.trim())) {
      throw new RdError(ErrorCodes.unauthorized_action, '项目仓库、真实运行环境与发布连接尚未匹配');
    }
  }

  private assertP1PublishActor(task: TaskRow): void {
    const run = this.store.openRun(task.id);
    p1RunAuthority(this.store.database, task.id, run.id);
  }

  async wakeP1Start(command: Extract<ExecutionCommand, { kind: 'start' }>): Promise<void> {
    const task = this.store.mustTask(command.taskId);
    const run = this.store.mustRun(command.payload.executionSpecId);
    if (task.stopping || task.project_id !== command.projectId || run.task_id !== task.id || run.ended_at ||
      this.drives.has(task.id) || this.shuttingDown || this.store.listRuns(task.id).at(-1)?.id !== run.id) return;
    const db = this.store.database;
    const spec = db.get(`SELECT 1 FROM run_events WHERE task_id=? AND run_id=? AND type='p1.start.spec'
      AND json_extract(payload_json,'$.epoch')=? AND json_extract(payload_json,'$.baseSha')=?
      AND json_extract(payload_json,'$.revisionId')=? AND json_extract(payload_json,'$.employeeId')=?`,
    task.id, run.id, task.lease_epoch, task.base_sha, task.revision_id, task.employee_id);
    if (!spec) throw new RdError(ErrorCodes.conflict, '派活运行与冻结执行规格不符');
    if (task.state !== 'queued' && (task.state !== 'understanding' || db.get('SELECT 1 FROM attempts WHERE run_id=?', run.id))) return;
    this.assertP1StartEnvironment(this.store.mustProject(task.project_id));
    this.assertEpoch(task.id, task.lease_epoch);
    await this.dispatch(task.id, task.lease_epoch);
  }

  /** 自动指派并列时的负载：该员工进行中（排队/理解/执行/验证）的工作项数。 */
  private activeWorkCount(employeeId: string): number {
    return this.store.tasksIn(['queued', 'understanding', 'running', 'verifying']).filter((task) => task.employee_id === employeeId).length;
  }

  private sessionAssignment(taskId: string) {
    const event = this.store.eventsAfter(taskId, 0).find((item) => item.type === 'session.assigned');
    return event ? JSON.parse(event.payload_json) as { employeeId: string; via: string; reassignedFrom?: string; reassignReason?: string } : null;
  }

  private triggerJson(trigger: TriggerRow, detail = false) {
    const employee = this.store.getEmployee(trigger.employee_id);
    const project = this.store.getProject(trigger.project_id);
    const runs = this.store.automation.runs(trigger.id);
    const spec = JSON.parse(trigger.spec_json) as TriggerSpec;
    return {
      id: trigger.id, name: trigger.name, kind: trigger.kind, spec, taskKind: trigger.task_kind,
      employeeId: trigger.employee_id, employee: employee ? { id: employee.id, name: employee.name, color: employee.color } : null,
      projectId: trigger.project_id, project: project ? { id: project.id, name: project.name } : null,
      goalTemplate: trigger.goal_template, runnerPref: trigger.runner_pref, budget: JSON.parse(trigger.budget_json) as SessionBudget,
      dailyLimit: trigger.daily_limit, maxConcurrency: trigger.max_concurrency, consecutiveFailureLimit: trigger.consecutive_failure_limit,
      state: trigger.state, stateReason: trigger.state_reason, nextRunAt: trigger.next_run_at,
      nextRunPreview: spec.kind === 'schedule' ? nextCronSlot(spec.cron, new Date(), spec.timeZone)?.toISOString() ?? null : null,
      consecutiveFailures: trigger.consecutive_failures, approvedVersion: trigger.approved_version, version: trigger.version,
      todayCount: this.store.automation.dailyCreated(trigger.id, new Date()), lastRun: runs[0] ?? null,
      createdAt: trigger.created_at, updatedAt: trigger.updated_at,
      ...(detail ? { runs, events: this.store.automation.triggerEvents(trigger.id).map((event) => ({
        id: event.id, type: event.type, payload: JSON.parse(event.payload_json) as unknown, at: event.at,
      })) } : {}),
    };
  }

  listTriggers() { return { triggers: this.store.automation.triggers().map((trigger) => this.triggerJson(trigger)) }; }
  getTrigger(id: string) { return { trigger: this.triggerJson(this.store.automation.mustTrigger(id), true) }; }
  inboundSettings() {
    return { gitlab: { enabled: this.store.getSetting('inbound.gitlab.enabled') === true, secretConfigured: Boolean(process.env.STARMATE_GITLAB_WEBHOOK_SECRET) },
      wps: { ...this.wpsSettings(), secretConfigured: Boolean(process.env.STARMATE_WPS_SIGNING_SECRET) } };
  }

  wpsSettings(): WpsSettings {
    return WpsSettings.parse({ enabled: this.store.getSetting('inbound.wps.enabled') === true,
      ownerUserIds: this.store.getSetting('inbound.wps.ownerUserIds') ?? [],
      botName: this.store.getSetting('inbound.wps.botName') ?? '星伴',
      chatProjects: this.store.getSetting('inbound.wps.chatProjects') ?? {} });
  }

  updateWpsSettings(settings: WpsSettings) {
    for (const projectId of Object.values(settings.chatProjects)) this.store.mustProject(projectId);
    this.store.atomic(() => {
      this.store.setSetting('inbound.wps.enabled', settings.enabled);
      this.store.setSetting('inbound.wps.ownerUserIds', settings.ownerUserIds);
      this.store.setSetting('inbound.wps.botName', settings.botName);
      this.store.setSetting('inbound.wps.chatProjects', settings.chatProjects);
      this.store.audit('wps.settings', '更新 WPS 模拟连接设置', {});
    });
    return this.inboundSettings();
  }

  async ingestWps(message: WpsMessage): Promise<InboundResult> {
    const settings = this.wpsSettings();
    if (!settings.ownerUserIds.includes(message.sender.userId)) {
      this.store.atomic(() => {
        const key = `im_wps:${message.messageId}`;
        if (this.store.automation.inboundByKey(key)) return;
        const envelope = InboundEnvelope.parse({ source: 'im_wps', dedupeKey: key, occurredAt: message.sentAt,
          actor: { kind: 'im_user', externalId: message.sender.userId }, text: '', refs: { chatId: message.chatId, messageId: message.messageId } });
        const inbound = this.store.automation.insertInbound(envelope, null, new Date().toISOString(), sha256(canonicalJson(message.context)));
        this.store.automation.setInboundOutcome(inbound.id, 'ignored', null);
        this.store.audit('wps.ignored', '忽略未映射的 WPS 发送者', {});
      });
      return { outcome: 'ignored' };
    }
    const employees = this.store.listEmployees();
    const allowedNames = [settings.botName, ...employees.map((employee) => employee.name)]
      .filter((name) => message.mentions.some((mention) => mention.name === name));
    const mention = parseMention(message.text, allowedNames);
    const projectId = Object.prototype.hasOwnProperty.call(settings.chatProjects, message.chatId) ? settings.chatProjects[message.chatId] :
      this.store.listProjects().length === 1 ? this.store.listProjects()[0]!.id : undefined;
    const original = mention?.goalWithoutMention.trim() ?? '';
    // The synthetic sender supplies only pre-mention context; every line remains untrusted data.
    const lines = message.context.slice(-20).map((item) => {
      const name = typeof item.sender === 'string' ? item.sender : item.sender.name;
      return sanitizeEvidenceText(`${name}: ${item.text}`, { maxBytes: 17000 }).text.replace(/[\r\n]+/g, ' ').slice(0, 200);
    });
    const goal = `${original}${lines.length ? `\n\n${WPS_CONTEXT_HEADING}\n${lines.join('\n')}` : ''}`.slice(0, 4000);
    const envelope = InboundEnvelope.parse({ source: 'im_wps', dedupeKey: `im_wps:${message.messageId}`, occurredAt: message.sentAt,
      actor: { kind: 'im_user', externalId: message.sender.userId }, text: goal, refs: { chatId: message.chatId, messageId: message.messageId },
      ...(projectId ? { projectHint: projectId } : {}) });
    const contextDigest = sha256(canonicalJson(message.context));
    const explicit = mention && mention.name !== settings.botName ? employees.find((employee) => employee.name === mention.name) : undefined;
    const disposition = !mention || !original ? 'ignored' : !projectId ? 'needs_project' : 'create';
    return ingestDirect({
      store: this.store, killSwitch: () => this.killSwitch(),
      authorized: () => {
        const current = this.wpsSettings();
        return current.enabled && current.ownerUserIds.includes(message.sender.userId);
      },
      prepare: async () => {
        const taskKind = inferTaskKind(original);
        const candidates = await Promise.all(this.store.listEmployees().map(async (employee) => {
          const configuration = await this.configuration(employee).catch(() => null);
          return { id: employee.id, name: employee.name, state: configuration ? employee.state : 'needs_setup' as const,
            projectIds: this.store.employeeProjects(employee.id), capabilityCeiling: configuration?.template.capabilityCeiling ?? [] };
        }));
        const assignment = resolveAssignee({ goal: '', explicitEmployeeId: explicit?.id, projectId: projectId!, taskKind, employees: candidates });
        if (!assignment.ok) throw new RdError(ErrorCodes.not_ready, '没有可接活的员工');
        const body: InsertSessionBody = { goal, employeeId: assignment.employeeId, projectId: projectId!, taskKind, requestId: `inbound:${envelope.dedupeKey}` };
        const assigned = { employeeId: assignment.employeeId, via: assignment.via,
          ...(assignment.reassignedFrom ? { reassignedFrom: assignment.reassignedFrom } : {}),
          ...(assignment.reassignReason ? { reassignReason: assignment.reassignReason } : {}) };
        return { body, assignment: assigned, prepared: await this.prepareSession(body) };
      },
      insert: (prepared, inboundId) => {
        const employee = this.store.mustEmployee(prepared.body.employeeId);
        const current = this.wpsSettings();
        const projects = this.store.listProjects();
        const currentProject = Object.prototype.hasOwnProperty.call(current.chatProjects, message.chatId) ? current.chatProjects[message.chatId] :
          projects.length === 1 ? projects[0]!.id : undefined;
        if (employee.state !== 'ready' || employee.active_revision_id !== prepared.prepared.employee.active_revision_id ||
          currentProject !== prepared.body.projectId ||
          !this.store.employeeProjects(employee.id).includes(prepared.body.projectId) ||
          this.store.mustProject(prepared.body.projectId).version !== prepared.prepared.project.version ||
          this.environment().version !== prepared.prepared.environment.version) throw new RdError(ErrorCodes.version_conflict, '来源配置已变化，请重试');
        return this.insertPreparedSession(prepared.body, prepared.body, prepared.prepared, {
          assignment: prepared.assignment, runnerPref: 'auto', sourceKind: 'im_wps', sourceRef: envelope.refs, inboundEventId: inboundId,
        });
      },
      dispatch: (task) => this.dispatch(task.id, task.lease_epoch),
    }, envelope, contextDigest, disposition);
  }

  async actWps(action: WpsAction) {
    if (!this.wpsSettings().ownerUserIds.includes(action.sender.userId)) {
      const key = `wps-action:${action.actionId}`;
      if (!this.store.getIdem(key)) {
        await this.idempotent(key, action, async () => {
          this.store.audit('wps.action_ignored', '忽略未映射的 WPS 操作', {});
          return { status: 200, body: { outcome: 'ignored' } };
        });
      }
      return { outcome: 'ignored' };
    }
    const result = await this.idempotent<{ outcome: string; summary?: string }>(`wps-action:${action.actionId}`, action, async () => {
      if (this.killSwitch() || !this.wpsSettings().enabled || !this.wpsSettings().ownerUserIds.includes(action.sender.userId)) {
        return { status: 200, body: { outcome: 'ignored' } };
      }
      const task = this.store.mustTaskByRef(action.sessionId);
      if (task.source_kind !== 'im_wps') throw new RdError(ErrorCodes.unauthorized_action, '来源不支持 WPS 操作');
      const cardKey = action.kind === 'gate_decision' ? `${task.id}:gate.opened:${action.gateId}` :
        this.store.automation.outboxForSession(task.id).filter((row) => row.kind === 'question.asked').at(-1)?.dedupe_key ?? '';
      const knownMessage = action.messageId && this.store.automation.outboxForSession(task.id)
        .some((row) => row.dedupe_key === cardKey && row.external_ref === action.messageId) ? action.messageId : undefined;
      let outcome = 'applied';
      if (action.kind === 'gate_decision') {
        const gate = this.store.gates(task.id).find((item) => item.id === action.gateId);
        if (!gate || gate.state !== 'pending' || gate.epoch !== task.lease_epoch || task.version !== action.expectedVersion ||
          task.state !== 'waiting' || task.wait_reason !== 'gate') outcome = 'stale';
        else {
          const rules = (JSON.parse(gate.summary_json) as { ruleIds: string[] }).ruleIds;
          const gateAction = GateAction.parse(JSON.parse(gate.action_json));
          if (rules.includes('out_of_scope') || gateAction.kind === 'push' || gateAction.kind === 'delete_paths' || gateAction.kind === 'budget') outcome = 'web_required';
        }
      }
      if (outcome === 'applied') {
        try {
          if (action.kind === 'gate_decision') await this.decideGate(task.id, action.gateId,
            { expectedVersion: action.expectedVersion, decision: action.decision, note: action.note }, `wps-gate:${action.actionId}`, 'im_wps');
          else await this.answer(task.id, { expectedVersion: action.expectedVersion, answers: action.answers }, `wps-answer:${action.actionId}`);
        } catch (error) {
          if (error instanceof RdError && ['version_conflict', 'conflict', 'illegal_transition', 'fenced'].includes(error.code)) outcome = 'stale';
          else throw error;
        }
      }
      const summary = outcome === 'stale' ? '状态已变化，请到 Web 查看' : outcome === 'web_required' ? '请到 Web 处理' : '已处理';
      this.store.automation.enqueueWpsUpdate(task, action.actionId, knownMessage, cardKey, summary);
      this.store.audit('wps.action', summary, { taskId: task.id });
      return { status: 200, body: { outcome, summary } };
    });
    return result.body;
  }

  getWpsSource(ref: string) {
    const task = this.store.mustTaskByRef(ref);
    if (task.source_kind !== 'im_wps') throw new RdError(ErrorCodes.not_found, '没有 WPS 来源');
    const source = JSON.parse(task.source_ref_json) as { chatId: string; messageId: string };
    const inbound = task.inbound_event_id ? this.store.automation.inboundById(task.inbound_event_id) : undefined;
    return { source: { ...source, sentAt: inbound?.occurred_at ?? task.created_at, goal: task.goal },
      cards: this.store.automation.outboxForSession(task.id).map((row) => ({ kind: row.kind, state: row.state,
        at: row.created_at, summary: (JSON.parse(row.payload_json) as { summary: string }).summary,
        card: JSON.parse(row.payload_json) as unknown })) };
  }

  async createTrigger(body: CreateTriggerBody, key: string | undefined) {
    return this.idempotent(key, { op: 'create_trigger', ...body }, async () => {
      const previous = this.store.automation.triggerByRequest(body.requestId);
      if (previous) {
        if (previous.request_hash !== requestHash(body)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同规则');
        return { status: 201, body: { trigger: this.triggerJson(previous), apiToken: undefined as string | undefined } };
      }
      const employee = this.store.mustEmployee(body.employeeId);
      this.store.mustProject(body.projectId);
      if (!this.store.employeeProjects(employee.id).includes(body.projectId)) throw new RdError(ErrorCodes.unauthorized_action, '员工未绑定该项目');
      const token = body.spec.kind === 'api' ? randomBytes(32).toString('base64url') : undefined;
      const created = this.store.atomic(() => {
        const trigger = this.store.automation.insertTrigger(body, body.requestId, requestHash(body), token ? sha256(token) : null);
        this.store.automation.triggerEvent(trigger.id, 'trigger.created', { state: 'draft' });
        this.store.audit('trigger.create', `创建自动规则 ${trigger.name}`, { employeeId: employee.id });
        return trigger;
      });
      return { status: 201, body: { trigger: this.triggerJson(created), apiToken: token } };
    }, ({ trigger }) => ({ trigger }));
  }

  async updateTrigger(id: string, body: UpdateTriggerBody, key: string | undefined) {
    return this.idempotent(key, { op: 'update_trigger', id, ...body }, async () => {
      const current = this.store.automation.mustTrigger(id);
      if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '规则已变化，请刷新后重试');
      if (current.state === 'disabled') throw new RdError(ErrorCodes.illegal_transition, '已停用的规则不能修改');
      if (body.spec && body.spec.kind !== current.kind) throw new RdError(ErrorCodes.validation, '改变规则类型需要新建规则');
      const patch: Record<string, string | number | null> = {};
      if (body.name !== undefined) patch.name = body.name;
      if (body.spec !== undefined) { patch.spec_json = JSON.stringify(body.spec); patch.next_run_at = null; }
      if (body.goalTemplate !== undefined) patch.goal_template = body.goalTemplate;
      if (body.runnerPref !== undefined) patch.runner_pref = body.runnerPref;
      if (body.budget !== undefined) patch.budget_json = JSON.stringify(body.budget);
      if (body.dailyLimit !== undefined) patch.daily_limit = body.dailyLimit;
      if (body.maxConcurrency !== undefined) patch.max_concurrency = body.maxConcurrency;
      if (body.consecutiveFailureLimit !== undefined) patch.consecutive_failure_limit = body.consecutiveFailureLimit;
      // v3 值守字段：类型、处理方式（直接做 / 只提议）与是否算值守职责。
      if (body.workKind !== undefined) patch.work_kind = body.workKind;
      if (body.mode !== undefined) patch.mode = body.mode;
      if (body.duty !== undefined) patch.duty = body.duty ? 1 : 0;
      if (current.state === 'enabled' && current.task_kind === 'coding') { patch.state = 'paused'; patch.state_reason = 'needs_reconfirm'; }
      const updated = this.store.atomic(() => {
        const rule = this.store.automation.patchTrigger(id, current.version, patch);
        this.store.automation.triggerEvent(id, 'trigger.config_updated', { version: rule.version, state: rule.state });
        this.store.audit('trigger.update', '更新自动规则', { employeeId: rule.employee_id });
        return rule;
      });
      return { status: 200, body: { trigger: this.triggerJson(updated, true) } };
    });
  }

  async setTriggerState(id: string, body: TriggerStateBody, key: string | undefined) {
    return this.idempotent<{ trigger: ReturnType<ControlPlane['triggerJson']>; trial?: InboundResult }>(key, { op: 'trigger_state', id, ...body }, async () => {
      const current = this.store.automation.mustTrigger(id);
      if (current.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '规则已变化，请刷新后重试');
      if (body.event === 'start_trial') {
        transitionTrigger(current.state, body.event);
        const spec = JSON.parse(current.spec_json) as TriggerSpec;
        const now = new Date();
        const envelope = InboundEnvelope.parse({
          source: spec.kind, dedupeKey: `trial:${id}:${current.version + 1}`, occurredAt: now.toISOString(),
          actor: { kind: 'local_user', externalId: 'owner' },
          text: spec.kind === 'schedule' ? '' : body.sample?.text ?? '', refs: body.sample?.refs ?? {}, triggerId: id,
        });
        const result = await this.ingestEnvelope(envelope, id, { trial: true, expectedVersion: current.version, now });
        return { status: 200, body: { trigger: this.triggerJson(this.store.automation.mustTrigger(id), true), trial: result } };
      }
      const next = transitionTrigger(current.state, body.event);
      const enabling = next === 'enabled';
      // 首次启用需要人确认：只有“直接做且会改代码”的职责或发布职责（技术方案 3.7）。
      // 只提议（mode='propose'）不写代码、不发布，因此不需要这次确认。
      const needsApproval = requiresFirstEnableApproval({
        workKind: current.work_kind ?? undefined, taskKind: current.task_kind, mode: current.mode,
      } as TriggerDefinition);
      if (enabling && needsApproval && current.work_kind !== 'release' &&
        currentGatePolicy(this.store).rules.find((rule) => rule.id === 'first_coding_trigger')?.level !== 'confirm') {
        throw new RdError(ErrorCodes.unauthorized_action, '自动改代码已被闸门策略禁止');
      }
      const needsAck = enabling && needsApproval && current.approved_version !== current.version;
      if (needsAck && body.acknowledgeCodingAutonomy !== true) throw new RdError(ErrorCodes.unauthorized_action, '启用自动改代码规则需要确认自主执行');
      const approved = current.approved_version === current.version || (needsAck && body.acknowledgeCodingAutonomy === true);
      const interrupted: string[] = [];
      const updated = this.store.atomic(() => {
        const rule = this.store.automation.patchTrigger(id, current.version, {
          state: next, state_reason: body.event === 'auto_pause' ? 'consecutive_failures' : null,
          approved_version: approved ? current.version + 1 : current.approved_version,
        });
        this.store.automation.triggerEvent(id, 'trigger.state_changed', { state: next, event: body.event });
        if (needsAck) {
          // first_coding_trigger is rule-bound, so its approval is audited rather than stored in session gates.
          this.store.audit('trigger.coding_enable_ack', '已确认自动改代码', { employeeId: current.employee_id });
          this.store.automation.triggerEvent(id, 'trigger.coding_enable_ack', { version: rule.version });
        }
        this.store.audit('trigger.state', `规则状态 ${next}`, { employeeId: current.employee_id });
        if (next === 'disabled') {
          const affected = this.store.tasksIn(['queued', 'understanding', 'running', 'verifying', 'waiting', 'review', 'failed', 'stopped'])
            .filter((task) => task.trigger_id === id);
          for (const task of affected) {
            this.store.bumpEpoch(task.id);
            if (['understanding', 'running', 'verifying'].includes(task.state)) {
              const stopped = transitionTask(task.state, task.wait_reason, 'pause', task.autonomy_policy);
              this.store.stopAttempts(task.id, 'trigger_disabled');
              this.store.releaseSlot(task.id);
              const run = this.store.listRuns(task.id).find((item) => item.ended_at === null);
              if (run) this.store.patchRun(run.id, { status: 'paused', end_reason: 'trigger_disabled' });
              this.store.systemPatch(task.id, { state: stopped.state, wait_reason: stopped.waitReason, stopping: 0 });
              interrupted.push(task.id);
            }
            this.store.event({ taskId: task.id, runId: null, type: 'trigger.disabled', payload: { summary: '来源规则已停用，自动授权已撤回' } });
          }
        }
        return rule;
      });
      await Promise.all(interrupted.map((taskId) => this.interrupt(taskId)));
      return { status: 200, body: { trigger: this.triggerJson(updated, true) } };
    });
  }

  verifyTriggerToken(triggerId: string, token: string, localToken: string): boolean {
    const trigger = this.store.automation.getTrigger(triggerId);
    if (!token || token === localToken || trigger?.kind !== 'api' || !trigger.api_token_hash) return false;
    const actual = Buffer.from(sha256(token)); const expected = Buffer.from(trigger.api_token_hash);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  async fireTrigger(triggerId: string, body: FireTriggerBody) {
    const trigger = this.store.automation.mustTrigger(triggerId);
    if (trigger.kind !== 'api') throw new RdError(ErrorCodes.validation, '该规则不是 API 规则');
    const envelope = InboundEnvelope.parse({
      source: 'api', dedupeKey: `api:${triggerId}:${body.externalId}`, occurredAt: new Date().toISOString(),
      actor: { kind: 'api_client', externalId: triggerId }, text: body.text,
      refs: { ...body.refs, ...(body.targetRef !== undefined ? { targetRef: body.targetRef } : {}) }, triggerId,
    });
    return this.ingestEnvelope(envelope, triggerId);
  }

  async ingestEnvelope(envelope: InboundEnvelope, triggerId: string, options: InboundOptions = {}) {
    return ingest({
      store: this.store,
      killSwitch: () => this.killSwitch(),
      prepare: async (trigger, event) => {
        const goal = renderGoalTemplate(trigger.goal_template, { text: event.text, ...event.refs });
        if (!goal.trim()) throw new RdError(ErrorCodes.validation, '自动规则生成的目标不能为空');
        // 工作项类型只来自规则配置：事件正文是外部数据，不能改变类型或权限（AC-V3-16）。
        const mergeRequestIid = event.refs.mergeRequestIid ? Number(event.refs.mergeRequestIid) : undefined;
        const body: InsertSessionBody = { goal, employeeId: trigger.employee_id, projectId: trigger.project_id,
          // 只提议的职责把提案本身作为工作项（只读类型）；直接做则用规则配置的工作项类型。
          taskKind: trigger.mode === 'propose' ? taskKindOf('proposal') : trigger.task_kind, requestId: `inbound:${event.dedupeKey}`,
          ...(trigger.mode === 'propose' ? { workKind: 'proposal' as const } : trigger.work_kind ? { workKind: trigger.work_kind } : {}),
          ...(mergeRequestIid && Number.isInteger(mergeRequestIid) && mergeRequestIid > 0 ? { mergeRequestIid } : {}) };
        return { body, prepared: await this.prepareSession(body) };
      },
      insert: (trigger, event, prepared, inboundId, trial) => {
        const task = this.insertPreparedSession(prepared.body, prepared.body, prepared.prepared, {
          assignment: { employeeId: trigger.employee_id, via: 'explicit' }, runnerPref: trigger.runner_pref,
          sourceKind: event.source, sourceRef: { ...event.refs, ...(trigger.mode === 'propose' ? { reasonFingerprint: proposalReasonFingerprint(event) } : {}) },
          inboundEventId: inboundId, triggerId: trigger.id, trial,
          budget: JSON.parse(trigger.budget_json) as SessionBudget,
        });
        // 只提议：平台按固定结构起草提案，工作项停在“等你决定”，不跑模型回合、不写代码、不发布。
        if (trigger.mode === 'propose') this.recordProposal(task, trigger, event);
        return task;
      },
      rework: (task, text) => this.reworkFromInbound(task, text),
      dispatch: (task) => this.dispatch(task.id, task.lease_epoch),
    }, envelope, triggerId, options);
  }

  // ---------------------------------------------------------------- 值守职责与提议（S2–S3）

  /** 值守页：职责总表（FR-7.5）。只读；连续失败与最近一次运行一起返回。 */
  listDuties(projectIds?: readonly string[]) {
    const duties = this.store.automation.triggers().filter((trigger) => trigger.duty === 1 && (projectIds?.includes(trigger.project_id) ?? true));
    return {
      duties: duties.map((trigger) => {
        const employee = this.store.getEmployee(trigger.employee_id);
        const project = this.store.getProject(trigger.project_id);
        const runs = this.store.automation.runs(trigger.id, projectIds === undefined ? undefined : trigger.project_id);
        return {
          id: trigger.id, name: trigger.name, kind: trigger.kind, spec: JSON.parse(trigger.spec_json) as TriggerSpec,
          goalTemplate: trigger.goal_template,
          workKind: trigger.work_kind, mode: trigger.mode, duty: trigger.duty === 1, state: trigger.state,
          stateReason: trigger.state_reason,
          employeeId: trigger.employee_id, employeeName: employee?.name ?? null,
          projectId: trigger.project_id, projectName: project?.name ?? null,
          dailyLimit: trigger.daily_limit, maxConcurrency: trigger.max_concurrency,
          consecutiveFailureLimit: trigger.consecutive_failure_limit, consecutiveFailures: trigger.consecutive_failures,
          todayCount: this.store.automation.dailyCreated(trigger.id, new Date()),
          nextRunAt: trigger.next_run_at, lastRun: runs[0] ?? null, version: trigger.version,
        };
      }),
    };
  }

  /** 提案视图（FR-6.26 的固定结构由平台生成并校验）。 */
  private proposalView(task: TaskRow) {
    const artifact = this.store.artifacts(task.id).find((item) => item.kind === 'proposal');
    const report = artifact ? ProposalReport.safeParse(JSON.parse(artifact.data_json)) : null;
    const refs = JSON.parse(task.source_ref_json) as { reasonFingerprint?: string; targetRef?: string; event?: string };
    return {
      id: task.id, publicNumber: task.public_number, title: task.title, state: task.state,
      triggerId: task.trigger_id, employeeId: task.employee_id,
      source: { kind: task.source_kind, targetRef: refs.targetRef ?? null, event: refs.event ?? null },
      reasonFingerprint: report?.success ? report.data.reasonFingerprint : refs.reasonFingerprint ?? null,
      report: report?.success ? report.data : null,
      version: task.version, createdAt: task.created_at,
    };
  }

  /** 待处理提案：未处理期间同一事由不重复提案（FR-6.28）。 */
  listProposals() {
    return { proposals: this.store.tasksIn(['understanding', 'waiting', 'review', 'running'])
      .filter((task) => task.work_kind === 'proposal')
      .sort((a, b) => b.created_at.localeCompare(a.created_at)).map((task) => this.proposalView(task)) };
  }

  /**
   * 平台起草提案（FR-6.26 / FR-6.27）：固定结构，正文只作不可信引用；
   * 工作项停在 `review` 等人决定，**不写代码、不发布**。重复提案由 `openProposal` 去重。
   */
  private recordProposal(task: TaskRow, trigger: TriggerRow, envelope: InboundEnvelope): void {
    const project = this.store.getProject(trigger.project_id);
    let matchedPaths: string[] = [];
    if (project?.repo_path && existsSync(project.repo_path)) {
      try {
        const files = gitOk(project.repo_path, ['ls-files'], this.workspace.dataDir).split('\n').filter(Boolean);
        const tokens = `${trigger.goal_template} ${envelope.text}`.toLowerCase().match(/[a-z0-9_.-]{3,40}/g) ?? [];
        const needleSet = new Set(tokens);
        matchedPaths = files.filter((file) => {
          const lower = file.toLowerCase();
          const base = lower.split('/').at(-1)?.replace(/\.[a-z0-9]+$/, '') ?? '';
          return (base.length >= 3 && needleSet.has(base)) || [...needleSet].some((tok) => tok.includes('/') && lower.includes(tok));
        }).slice(0, 6);
      } catch { /* fallback to metadata-only impact */ }
    }
    const impactSuffix = matchedPaths.length ? `；关联代码文件：${matchedPaths.join('、')}` : '';
    const report: ProposalReport = {
      title: titleOf(trigger.name),
      reason: `来源：${envelope.source}${envelope.refs.targetRef ? ` ${envelope.refs.targetRef}` : ''}。${envelope.text.trim().slice(0, 500) || '事件未提供正文'}`.slice(0, 2000),
      impact: `项目：${project?.name ?? trigger.project_id}；规则：${trigger.name}${impactSuffix}`.slice(0, 2000),
      action: renderGoalTemplate(trigger.goal_template, { text: envelope.text, ...envelope.refs }).slice(0, 2000) || '按事由评估后开工',
      risk: '需要人决定是否开工；提案本身不改代码、不发布。',
      done: '没有改代码，也没有发布。',
      reasonFingerprint: proposalReasonFingerprint(envelope),
    };
    this.store.putArtifact({ taskId: task.id, deliveryVersion: task.delivery_version || 1, kind: 'proposal', path: '', sha256: '',
      baseSha: task.base_sha ?? '', data: report });
    // 第一条过程记录写明来源与原始链接（FR-7.3）。
    this.store.event({ taskId: task.id, runId: null, type: 'session.source',
      payload: { summary: `来源：${envelope.source}${envelope.refs.targetRef ? ` ${envelope.refs.targetRef}` : ''}`, source: envelope.source, targetRef: envelope.refs.targetRef ?? null } });
    this.store.event({ taskId: task.id, runId: null, type: 'proposal.drafted', payload: { summary: '已起草提案，等你决定', reasonFingerprint: report.reasonFingerprint } });
    this.store.systemPatch(task.id, { state: 'review', wait_reason: 'review', work_kind: 'proposal' });
    const run = this.store.listRuns(task.id).find((item) => item.ended_at === null);
    if (run) this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
    this.store.openHuman(task.id, 'review', { title: '提案待你决定' });
    this.store.event({ taskId: task.id, runId: null, type: 'request.opened', payload: { type: 'review', summary: '提案待你决定' } });
    this.store.audit('proposal.drafted', `起草提案 ${task.public_number}`, { taskId: task.id, employeeId: task.employee_id });
  }

  /**
   * 提案决定（FR-6.27）：同意开工生成独立的开发工作项（独立授权与计划）；不做则关闭。
   * 两种决定都不改提案本身的工作项类型，也不产生仓库写入。
   */
  async decideProposal(ref: string, body: ProposalDecisionBody, key: string | undefined): Promise<{
    status: number; body: { proposal: ReturnType<ControlPlane['proposalView']>; session: unknown };
  }> {
    return this.idempotent<{ proposal: ReturnType<ControlPlane['proposalView']>; session: unknown }>(key, { op: 'proposal.decide', ref, ...body }, async () => {
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      if (task.work_kind !== 'proposal') throw new RdError(ErrorCodes.validation, '只有提案可以这样处理');
      if (!['review', 'waiting'].includes(task.state)) throw new RdError(ErrorCodes.conflict, '提案已处理，请刷新后重试');
      const artifact = this.store.artifacts(task.id).find((item) => item.kind === 'proposal');
      const report = artifact ? ProposalReport.safeParse(JSON.parse(artifact.data_json)) : null;
      if (body.decision === 'reject') {
        const cancelled = transitionTask(task.state, task.wait_reason, 'cancel', task.autonomy_policy);
        this.store.resolveHuman(task.id, 'review');
        this.store.systemPatch(task.id, { state: cancelled.state, wait_reason: cancelled.waitReason });
        this.store.event({ taskId: task.id, runId: null, type: 'proposal.rejected', payload: { summary: '提案不做，已关闭', note: body.note?.slice(0, 1000) ?? '' } });
        this.store.audit('proposal.reject', `提案不做 ${task.public_number}`, { taskId: task.id, employeeId: task.employee_id });
        return { status: 200, body: { proposal: this.proposalView(this.store.mustTask(task.id)), session: null } };
      }
      const goal = report?.success
        ? `【由提案 ${task.public_number} 开工】${report.data.title}

${report.data.action}`
        : `【由提案 ${task.public_number} 开工】${task.goal}`;
      // 同意开工：新建独立的开发工作项（独立授权与计划），来源标明由提案转入。
      const derived = await this.createSession({ requestId: `proposal:${task.id}`, goal: goal.slice(0, 4000),
        projectId: task.project_id, workKind: 'code', runnerPref: 'auto' }, `${key ?? 'proposal'}:session`);
      this.store.systemPatch(derived.body.task.id, { derived_from: task.id, source_kind: 'derived',
        source_ref_json: JSON.stringify({ derivedFrom: task.id, proposalId: task.id }) });
      this.store.event({ taskId: derived.body.task.id, runId: null, type: 'session.derived',
        payload: { summary: `由提案 ${task.public_number} 开工`, derivedFrom: task.id } });
      this.store.resolveHuman(task.id, 'review');
      this.store.event({ taskId: task.id, runId: null, type: 'proposal.accepted',
        payload: { summary: `同意开工，已转为开发工作项 ${derived.body.task.publicNumber}`, derivedTo: derived.body.task.id } });
      const done = transitionTask(this.store.mustTask(task.id).state, 'review', 'mark_done', task.autonomy_policy);
      this.store.systemPatch(task.id, { state: done.state, wait_reason: done.waitReason });
      this.store.audit('proposal.accept', `同意开工 ${task.public_number}`, { taskId: task.id, employeeId: task.employee_id });
      return { status: 200, body: { proposal: this.proposalView(this.store.mustTask(task.id)), session: derived.body.task } };
    });
  }

  /** 统一入站入口（S2）：GitLab 事件由合成验签、去重后按规则映射；正文只作数据。 */
  async ingestGitlabInbound(payload: unknown, eventType: string, uuid: string) {
    return ingestGitlab(this, payload, eventType, uuid);
  }

  /** GitHub Webhook 入站入口：HMAC-SHA256 验签后按同一去重/限流/类型锁规则投递。 */
  async ingestGithubInbound(payload: unknown, eventType: string, deliveryId: string) {
    return ingestGithub(this, payload, eventType, deliveryId);
  }

  /**
   * 值守轮询（FR-7.6）：连续失败达到规则的连续失败上限时自动暂停，由人恢复；
   * 成功一次即清零。只改规则状态，不重跑失败的工作项。
   */
  async patrolTriggerFailures(): Promise<void> {
    for (const trigger of this.store.automation.triggers()) {
      const failures = this.store.automation.consecutiveFailures(trigger.id);
      if (trigger.state === 'enabled' && failures >= trigger.consecutive_failure_limit) {
        this.store.atomic(() => {
          const current = this.store.automation.mustTrigger(trigger.id);
          if (current.state !== 'enabled') return;
          const next = transitionTrigger(current.state, 'auto_pause');
          this.store.automation.patchTrigger(trigger.id, current.version, { state: next, state_reason: 'consecutive_failures',
            consecutive_failures: failures, next_run_at: null });
          this.store.automation.triggerEvent(trigger.id, 'trigger.auto_paused', { failures, limit: current.consecutive_failure_limit });
          this.store.audit('trigger.auto_pause', '连续失败已自动暂停', { employeeId: current.employee_id });
        });
        continue;
      }
      if (trigger.consecutive_failures !== failures) {
        this.store.atomic(() => {
          const current = this.store.automation.mustTrigger(trigger.id);
          if (current.consecutive_failures === failures) return;
          this.store.automation.patchTrigger(trigger.id, current.version, { consecutive_failures: failures });
        });
      }
    }
  }

  /**
   * 每日备份（技术方案 9.1）：`VACUUM INTO` 一致快照 + 摘要清单 + 完整性校验，
   * 只保留最近 7 份。同一 UTC 日期只做一次；失败只记审计（不含路径与错误原文）。
   */
  async runDailyBackup(now = new Date()): Promise<BackupManifest | null> {
    const day = now.toISOString().slice(0, 10);
    if (this.lastBackupDay === day) return null;
    try {
      const { manifest } = runDailyBackup(this.store.database, { dataDir: this.workspace.dataDir, now: () => now });
      this.lastBackupDay = day;
      this.store.audit('backup.daily', '每日备份完成', {});
      return manifest;
    } catch {
      this.store.audit('backup.failed', '每日备份失败', {});
      return null;
    }
  }

  /** 跳过的定时只记一次运行记录，不补跑（FR-7.8）：调度器在没有可创建工作项时调用。 */
  recordMissedSlot(trigger: TriggerRow, slotKey: string, at: Date): void {
    this.store.atomic(() => {
      const inbound = this.store.automation.inboundByKey(slotKey);
      if (inbound) return;
      const envelope = InboundEnvelope.parse({ source: 'schedule', dedupeKey: slotKey, occurredAt: at.toISOString(),
        actor: { kind: 'system', externalId: 'scheduler' }, text: '', refs: { scheduledAt: at.toISOString() }, triggerId: trigger.id });
      const row = this.store.automation.insertInbound(envelope, trigger.id, new Date().toISOString());
      this.store.automation.setInboundOutcome(row.id, 'skipped_missed', null, 'skipped_missed');
      this.store.automation.insertRun({ triggerId: trigger.id, inboundId: row.id, outcome: 'skipped_missed', at: new Date().toISOString() });
      this.store.automation.triggerEvent(trigger.id, 'trigger.limit', { outcome: 'skipped_missed' });
      this.store.audit('trigger.limit', skipReasonText('skipped_missed'), { employeeId: trigger.employee_id });
    });
  }

  async timeoutQuestions(now: Date, timeoutMs: number): Promise<void> {
    for (const waiting of this.store.automation.questionWaits()) {
      if (now.getTime() - Date.parse(waiting.human_created_at) < timeoutMs) continue;
      if (this.killSwitch() || this.store.mustEmployee(waiting.employee_id).state !== 'ready' ||
        (waiting.trigger_id && this.store.automation.getTrigger(waiting.trigger_id)?.state === 'disabled')) continue;
      const questions = (JSON.parse(waiting.human_payload) as { questions: Question[] }).questions;
      if (!questions.length || questions.some((question) => question.noAssume || !question.options.some((option) => option.recommended))) {
        const last = this.store.automation.lastReminderAt(waiting.id);
        if (!last || now.getTime() - Date.parse(last) >= 60 * 60 * 1000) {
          this.store.event({ taskId: waiting.id, runId: this.store.listRuns(waiting.id).at(-1)?.id ?? null,
            type: 'question.reminder', payload: { summary: '仍需要人工回答', reminderAt: now.toISOString() } });
        }
        continue;
      }
      const answers = questions.map((question) => ({ questionId: question.id, optionId: question.options.find((option) => option.recommended)!.id }));
      const resumed = this.store.atomic(() => {
        const task = this.store.mustTask(waiting.id);
        const human = this.store.openHumanOf(task.id, 'question');
        if (task.state !== 'waiting' || task.wait_reason !== 'question' || human?.id !== waiting.human_id) return null;
        const run = this.store.openRun(task.id);
        this.store.saveAnswers(task.id, answers, true);
        this.store.resolveHuman(task.id, 'question');
        const next = transitionTask(task.state, task.wait_reason, 'question_timeout', task.autonomy_policy);
        this.store.patchNode(this.store.nodeByType(task.id, 'understand').id, { status: 'active', ended_at: null, started_at: now.toISOString() });
        this.store.patchRun(run.id, { status: 'running', ended_at: null });
        const updated = this.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, read_only_reason: 'question_timeout' });
        this.store.event({ taskId: task.id, runId: run.id, type: 'question.assumed', payload: {
          summary: '超时后按推荐选项作只读假设', assumptions: questions.map((question, index) => ({
            questionId: question.id, prompt: question.prompt, optionId: answers[index]!.optionId,
            label: question.options.find((option) => option.id === answers[index]!.optionId)!.label,
          })),
        } });
        return updated;
      });
      if (resumed) await this.dispatch(resumed.id, resumed.lease_epoch);
    }
  }

  private async knowledgeForSession(project: ProjectRow, body: InsertSessionBody, session?: SessionInsertOptions): Promise<KnowledgeSnapshot> {
      const binding = projectKnowledge(project.settings_json);
      if (session?.rootTaskId) {
        const root = this.store.knowledgeSnapshots.forTask(session.rootTaskId);
        if (!root) throw new RdError(ErrorCodes.conflict, '根会话知识快照缺失');
        if (!knowledgeBindingAllowsSnapshot(root.snapshot, binding)) {
          throw new RdError(ErrorCodes.conflict, '知识库绑定已变更，请新开会话');
        }
        return root.snapshot;
      }
      return retrieveKnowledge({ binding, client: this.knowledge,
        query: knowledgeQuery(body.goal, body.taskKind ?? 'coding', project.name),
        createdAt: new Date().toISOString() });
  }

  private async prepareSession(body: InsertSessionBody, session?: SessionInsertOptions): Promise<PreparedSession> {
      if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能派新任务');
      const employee = this.store.mustEmployee(body.employeeId);
      if (employee.state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工尚未就绪，不能派代码任务', { state: employee.state });
      const registeredProject = this.store.mustProject(body.projectId);
      if (!this.store.employeeProjects(employee.id).includes(registeredProject.id)) throw new RdError(ErrorCodes.unauthorized_action, '员工未绑定该项目');
      const project = bindReviewRepository(registeredProject, body.reviewTarget, this.codeHost?.mode);
      const environment = this.environment();
      // v3 分析类工作项需要观察系统的能力；评审只读，编码需要写入与测试能力；发布需要触发流水线。
      const workKind = body.workKind ?? (body.taskKind === 'review' ? 'review' : 'code');
      const required: AgentCapability[] = workKind === 'analysis' ? ['read_code', 'submit_report', 'observe_systems']
        : workKind === 'release' ? ['read_code', 'submit_report', 'observe_systems', 'trigger_pipeline']
          // 提案由平台起草：只需要读代码能力（提案本身不改代码、不发布）。
          : workKind === 'proposal' ? ['read_code']
            : body.taskKind === 'review' ? ['read_code', 'submit_report'] : ['read_code', 'edit_code'];
      if (body.taskKind !== 'review' && (environment.dependencyPolicy !== 'approved_commands' || !environment.capabilities.includes('run_tests') || !(JSON.parse(project.commands_json) as ProjectCommand[]).some((command) => command.kind === 'test' && command.required))) throw new RdError(ErrorCodes.not_ready, '编码任务需要环境执行授权和必需测试命令');
      if (!required.every((capability) => environment.capabilities.includes(capability))) throw new RdError(ErrorCodes.not_ready, '环境没有当前任务需要的能力');
      const configuration = await this.configuration(employee);
      if (!configuration || !employee.active_revision_id) throw new RdError(ErrorCodes.not_ready, '员工配置尚未编译');
      const ceiling: AgentCapability[] = workKind === 'analysis' ? ['read_code', 'submit_report', 'observe_systems']
        : workKind === 'release' ? ['read_code', 'submit_report', 'observe_systems', 'trigger_pipeline']
          : workKind === 'proposal' ? ['read_code']
            : body.taskKind === 'review' ? ['read_code', 'submit_report'] : ['read_code', 'edit_code', 'run_tests'];
      if (!ceiling.every((capability) => configuration.template.capabilityCeiling.includes(capability as AgentCapability))) throw new RdError(ErrorCodes.not_ready, '员工岗位没有当前任务需要的能力');
      if (body.sourceTaskId) {
        const source = this.store.mustTaskByRef(body.sourceTaskId);
        if (body.taskKind === 'review' || source.task_kind !== 'review' || source.project_id !== project.id || !this.store.artifacts(source.id).some((item) => item.kind === 'report' && item.delivery_version === body.sourceDeliveryVersion)) throw new RdError(ErrorCodes.validation, '关联报告不存在或项目不匹配');
      }
      // v3 分析：没有登记任何监控 / 日志系统时不能开工（AC-V3-09 / FR-6.14），
      // 在拉取沙箱和模型回合之前就失败关闭，避免“跑完才失败”。
      if (workKind === 'analysis' && !this.store.v3.systemsForProject(project.id).some((system) => system.kind === 'monitor' || system.kind === 'log')) {
        throw new RdError(ErrorCodes.not_ready, '项目没有登记监控或日志系统，无法开始分析', { reason: 'no_registered_systems' });
      }
      // v3 评审：创建时由 CodeHost 回读 MR 并冻结头提交，工作沙箱只读检出该提交。
      const baseSha = body.workKind === 'review'
        ? await this.freezeReviewHead(project, this.parseReviewTarget(body.mergeRequestIid ? { iid: body.mergeRequestIid } : body.target))
        : this.workspace.resolveBaseline(project.repo_path, project.base_branch);
      // K1 只读知识：绑定与快照在创建时冻结，之后的绑定变化只影响新会话。
      const knowledge = await this.knowledgeForSession(project, body, session);
      return { employee, project, environment, configuration, baseSha, knowledge };
  }

  /**
   * v3 评审工作项必须绑定一个 MR。界面只给 MR 编号（没有头提交），头提交由
   * `freezeReviewHead` 从代码托管回读并冻结；显式给出头提交时必须与回读一致。
   */
  private parseReviewTarget(target: unknown): { iid: number; headSha?: string } {
    const parsed = WorkTarget.safeParse(target);
    if (parsed.success && parsed.data.type === 'merge_request') return { iid: parsed.data.iid, headSha: parsed.data.headSha };
    const raw = target as { iid?: unknown; headSha?: unknown } | null;
    if (raw && typeof raw.iid === 'number' && Number.isInteger(raw.iid) && raw.iid > 0 &&
      (raw.headSha === undefined || (typeof raw.headSha === 'string' && /^[0-9a-f]{40,64}$/.test(raw.headSha)))) {
      return { iid: raw.iid, ...(raw.headSha === undefined ? {} : { headSha: raw.headSha as string }) };
    }
    throw new RdError(ErrorCodes.validation, '评审工作项必须绑定一个 MR');
  }

  /**
   * 创建评审工作项时冻结 MR 头提交（技术方案 7.2 第 1 条）：只读回读确认 MR 仍打开，
   * 且头提交与调用方给出的一致；头提交已变化即失败，避免评审错提交。
   */
  private async freezeReviewHead(project: ReviewProjectSnapshot, target: { iid: number; headSha?: string }): Promise<string> {
    const codeHost = this.codeHost;
    if (!codeHost) throw new RdError(ErrorCodes.not_ready, '代码托管提供方不可用，未创建工作项', { reason: 'code_host_not_configured' });
    let mergeRequest: { state: string; headSha: string };
    try {
      mergeRequest = await codeHost.mergeRequest(codeHostProjectRef(project), target.iid);
    } catch (error) {
      if (error instanceof RdError) throw error;
      throw new RdError(ErrorCodes.conflict, '读取 MR 失败，未创建工作项');
    }
    if (mergeRequest.state !== 'opened') throw new RdError(ErrorCodes.conflict, 'MR 已关闭或合并，不能创建评审工作项');
    if (target.headSha !== undefined && mergeRequest.headSha !== target.headSha) {
      throw new RdError(ErrorCodes.conflict, 'MR 头提交已变化，请刷新后重新创建评审', { expected: target.headSha, actual: mergeRequest.headSha });
    }
    return mergeRequest.headSha;
  }

  /** 评审评论以该员工的账号发出（账号标识即员工 id；令牌只从服务端环境变量读取）。 */
  private reviewAccount(task: TaskRow): string {
    return task.employee_id;
  }

  private reviewCommentsOpKey(taskId: string, deliveryVersion: number): string {
    return `review_comments:${taskId}:v${deliveryVersion}`;
  }

  /**
   * `starmate_mr_read` 的只读数据：冻结的 MR 与 diff 由 CodeHost 回读，平台验证结果取
   * 该工作项最近一次证据（没有则 `not_run`）。评审类不注册写入 / 命令工具。
   */
  private async reviewRuntime(task: TaskRow): Promise<ReviewRuntime | undefined> {
    if (task.work_kind !== 'review' || this.sandboxBackendOf(task) !== 'sandbox') return undefined;
    const codeHost = this.codeHost;
    if (!codeHost) throw new RdError(ErrorCodes.not_ready, '代码托管提供方不可用，不能读取评审 MR', { reason: 'code_host_not_configured' });
    const target = this.parseReviewTarget(task.target_json ? JSON.parse(task.target_json) : null);
    const project = this.projectSnapshot(task);
    const projectRef = codeHostProjectRef(project);
    const [mergeRequest, diff] = await Promise.all([
      codeHost.mergeRequest(projectRef, target.iid),
      codeHost.mergeRequestDiff(projectRef, target.iid),
    ]);
    const evidence = this.store.latestEvidence(task.id);
    return {
      mergeRequest: {
        iid: mergeRequest.iid, title: mergeRequest.title, description: mergeRequest.description,
        sourceBranch: mergeRequest.sourceBranch, targetBranch: mergeRequest.targetBranch, headSha: mergeRequest.headSha,
        state: mergeRequest.state, author: mergeRequest.author,
      },
      diff: { files: diff.files },
      verification: evidence
        ? { status: evidence.passed === 1 ? 'passed' : 'failed', tests: JSON.parse(evidence.tests_json) as unknown[], evidenceId: evidence.id }
        : { status: 'not_run', tests: [], evidenceId: null },
    };
  }

  private async insertSession(body: InsertSessionBody, request: unknown, session?: SessionInsertOptions) {
      const previous = this.store.taskByRequest(body.requestId);
      if (previous) {
        if (previous.request_hash !== requestHash(request)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同请求');
        return { status: this.background ? 202 : 201, body: this.project(previous.id) };
      }
      const prepared = await this.prepareSession(body, session);
      const raced = this.store.taskByRequest(body.requestId);
      if (raced) {
        if (raced.request_hash !== requestHash(request)) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同请求');
        return { status: this.background ? 202 : 201, body: this.project(raced.id) };
      }
      // v3 工作项：先拉取沙箱并导入基线，再落工作项；失败即失败，不回退本机后端。
      const sandbox = await this.acquireSessionSandbox(body, prepared);
      let task: TaskRow;
      try {
        task = this.store.atomic(() => this.insertPreparedSession(body, request, prepared, session, sandbox));
      } catch (error) {
        if (sandbox) await this.releaseSandboxWithProvider(sandbox.provider, this.store.v3.mustSandbox(sandbox.sandboxId)).catch(() => undefined);
        throw error;
      }
      await this.dispatch(task.id, task.lease_epoch);
      return { status: this.background ? 202 : 201, body: this.project(task.id) };
  }

  /** v3 契约字段任一出现即视为 v3 工作项；v2-lite 请求体不带这些字段。 */
  private requestedSandbox(body: InsertSessionBody): boolean {
    return body.workKind !== undefined || body.target !== undefined || body.memberEmployeeIds !== undefined;
  }

  private sandboxEgress(project: ProjectRow): string[] {
    const settings = JSON.parse(project.settings_json) as { egress?: unknown };
    return Array.isArray(settings.egress) ? settings.egress.filter((value): value is string => typeof value === 'string') : [];
  }

  /**
   * 创建工作项前拉取沙箱并导入固定基线（技术方案 2.3 / 5.1）：提供方未装配或
   * `health().available=false` 时明确失败，绝不回退到本机无隔离执行。
   */
  private async acquireSessionSandbox(body: InsertSessionBody, prepared: PreparedSession): Promise<AcquiredSandbox | undefined> {
    if (!this.requestedSandbox(body)) return undefined;
    // 提案只由平台起草、不跑模型回合，不需要沙箱，也不写仓库（FR-6.27）。
    if (body.workKind === 'proposal') return undefined;
    // AC-V3-12：项目未确认“代码会检出到云端沙箱”时不能创建工作项；界面不能绕过。
    if ((JSON.parse(prepared.project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true) {
      throw new RdError(ErrorCodes.conflict, '项目未确认代码会检出到云端沙箱，不能创建会检出代码的工作项', { reason: 'cloud_upload_not_confirmed' });
    }
    const provider = this.sandboxProvider;
    if (!provider) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，未创建工作项', { reason: 'sandbox_provider_not_configured' });
    const health = provider.health();
    if (!health.available) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，未创建工作项', { reason: health.reason ?? 'sandbox_provider_unavailable' });
    const taskId = this.storeId();
    const sandboxId = await this.provisionSandbox({ taskId, employeeId: prepared.employee.id, project: prepared.project,
      baseSha: prepared.baseSha, epoch: 1 });
    return { taskId, sandboxId, provider };
  }

  /** 拉取沙箱 → 记 `acquiring` 行 → 导入固定基线 → `ready`；任何一步失败都不回退本机后端。 */
  private async provisionSandbox(input: { taskId: string; employeeId: string; project: ProjectRow; baseSha: string; epoch: number; sourceRepo?: string }): Promise<string> {
    const provider = this.sandboxProvider;
    if (!provider) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，未创建工作项', { reason: 'sandbox_provider_not_configured' });
    const health = provider.health();
    if (!health.available) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，未创建工作项', { reason: health.reason ?? 'sandbox_provider_unavailable' });
    let handle: { sandboxId: string; remoteRef: string };
    try {
      handle = await provider.acquire({ taskId: input.taskId, employeeId: input.employeeId, purpose: 'work', epoch: input.epoch,
        egress: this.sandboxEgress(input.project), limits: SANDBOX_LIMITS });
    } catch {
      throw new RdError(ErrorCodes.not_ready, '沙箱拉取失败，未创建工作项', { reason: 'sandbox_acquire_failed' });
    }
    const sandbox = this.store.v3.insertSandbox({ id: handle.sandboxId, taskId: input.taskId, employeeId: input.employeeId, purpose: 'work',
      provider: provider.id, remoteRef: handle.remoteRef, state: 'acquiring', imageRef: provider.describe().id, baseSha: input.baseSha });
    this.recordReworkSandbox(input.taskId, input.epoch, sandbox.id);
    try {
      const bundle = this.exportBaselineBundle(input.sourceRepo ?? input.project.repo_path, input.baseSha, handle.sandboxId);
      await provider.importBundle(handle.sandboxId, bundle.path, bundle.digest, input.baseSha);
      this.store.v3.updateSandbox(handle.sandboxId, { state: 'ready' });
    } catch {
      await this.releaseSandboxWithProvider(provider, sandbox);
      throw new RdError(ErrorCodes.not_ready, '沙箱基线导入失败，未创建工作项', { reason: 'sandbox_import_failed' });
    }
    return handle.sandboxId;
  }

  /** 基线 bundle 由控制面导出并绑定摘要；沙箱只按摘要检出固定基线。 */
  private exportBaselineBundle(repoPath: string, baseSha: string, sandboxId: string): { path: string; digest: string } {
    const home = join(this.workspace.dataDir, 'sandbox-homes', `baseline-${sandboxId}`);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    return exportBundle(repoPath, home, this.workspace.dataDir, baseSha);
  }

  /** 工作项是否显式绑定沙箱后端；缺失即本机后端（v2/v2-lite 旧行不受影响）。 */
  private childInputRepository(task: TaskRow, project: ProjectRow): string {
    return (this.p1Active && task.parent_task_id ? p1ChildSource(this.store.database, task) : undefined) ?? project.repo_path;
  }

  private sandboxBackendOf(task: TaskRow): 'sandbox' | 'local' {
    if (!task.runtime_binding_json) return 'local';
    try {
      const binding = JSON.parse(task.runtime_binding_json) as { workspaceBackend?: unknown };
      return binding.workspaceBackend === 'sandbox' ? 'sandbox' : 'local';
    } catch {
      return 'local';
    }
  }

  /**
   * 尝试上下文注入：只有显式沙箱后端的工作项才拿到 `WorkspaceBackend` 与执行句柄。
   * 提供方不可用时失败关闭（不回退本机无隔离执行）；停止后继续 / 失败重试会按同一
   * 固定基线重新拉取沙箱。
   */
  private async attemptSandbox(task: TaskRow, seed?: { sha: string; repo: string }): Promise<{ sandboxId: string; provider: SandboxProvider } | undefined> {
    if (this.sandboxBackendOf(task) !== 'sandbox') return undefined;
    if (this.p1Active && task.parent_task_id) {
      this.assertEpoch(task.id, task.lease_epoch);
      this.assertP1StartEnvironment(this.store.mustProject(task.project_id));
    }
    const provider = this.sandboxProvider;
    if (!provider) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，不能执行', { reason: 'sandbox_provider_not_configured' });
    const health = provider.health();
    if (!health.available) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，不能执行', { reason: health.reason ?? 'sandbox_provider_unavailable' });
    const existing = this.store.v3.sandboxesForTask(task.id).find((row) => row.purpose === 'work' && ['acquiring', 'ready'].includes(row.state));
    if (existing && (!seed || existing.base_sha === seed.sha)) {
      this.recordReworkSandbox(task.id, task.lease_epoch, existing.id);
      return { sandboxId: existing.id, provider };
    }
    if (existing) {
      await this.releaseSandboxWithProvider(provider, existing);
      if (this.store.v3.mustSandbox(existing.id).state !== 'released') throw new RdError(ErrorCodes.not_ready, '上一版工作沙箱尚未确认回收');
    }
    const project = this.store.mustProject(task.project_id);
    if (!task.base_sha) throw new RdError(ErrorCodes.conflict, '固定基线缺失，不能拉取沙箱');
    const sandboxId = await this.provisionSandbox({ taskId: task.id, employeeId: task.employee_id, project,
      baseSha: seed?.sha ?? task.base_sha, epoch: task.lease_epoch, sourceRepo: seed?.repo ?? this.childInputRepository(task, project) });
    this.store.event({ taskId: task.id, runId: null, type: 'sandbox.acquired', payload: { sandboxId, summary: '已重新拉取工作沙箱' } });
    return { sandboxId, provider };
  }

  /** A bound rework edits the frozen rejected delivery. The original task base remains the policy and verification baseline. */
  private reworkSandboxSeed(task: TaskRow, run: RunRow): { sha: string; repo: string } | undefined {
    if (this.p1Active && run.trigger === 'retry' && task.workspace_path && task.home_path) {
      const sha = this.p1RetrySeedSha(task, run.id);
      if (gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path) !== sha ||
          gitOk(task.workspace_path, ['status', '--porcelain'], task.home_path)) {
        throw new RdError(ErrorCodes.fenced, '重试工作区与冻结候选不一致');
      }
      return { sha, repo: task.workspace_path };
    }
    if (this.p1Active && run.trigger === 'start' && task.workspace_path && task.home_path && this.sandboxBackendOf(task) === 'sandbox') {
      const failed = this.failedP1Candidate(task, run.id);
      if (failed) {
        if (gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path) !== failed.sha ||
            gitOk(task.workspace_path, ['status', '--porcelain'], task.home_path)) {
          throw new RdError(ErrorCodes.fenced, '工作区与本次验证失败的候选不一致');
        }
        return { sha: failed.sha, repo: task.workspace_path };
      }
    }
    if (task.work_kind !== 'code' || task.delivery_version < 2 || this.sandboxBackendOf(task) !== 'sandbox') return;
    const opening = this.store.database.get<{ decisionId: string }>(
      "SELECT json_extract(payload_json,'$.decisionId') AS decisionId FROM run_events WHERE run_id=? AND type='run.opened' AND json_extract(payload_json,'$.operationId') IS NOT NULL",
      run.id);
    if (!opening) return;
    const proof = this.store.database.get<{ sha: string }>(`
      SELECT e.commit_sha AS sha FROM reviews r
      JOIN evidence e ON e.id=r.evidence_id AND e.task_id=r.task_id AND e.delivery_version=r.delivery_version
      JOIN artifacts a ON a.evidence_id=e.id AND a.task_id=r.task_id AND a.delivery_version=r.delivery_version
      WHERE r.id=? AND r.task_id=? AND r.delivery_version=? AND r.decision='reject' AND e.passed=1
        AND a.kind='coding_delivery' AND a.sha256=e.commit_sha AND a.base_sha=e.base_sha AND e.base_sha=?`,
      opening.decisionId, task.id, task.delivery_version - 1, task.base_sha);
    // A verification retry within this same run continues its last platform-tested candidate.
    const retry = this.store.database.get<{ sha: string }>(`
      SELECT e.commit_sha AS sha FROM run_events v JOIN evidence e ON e.id=json_extract(v.payload_json,'$.evidenceId')
      WHERE v.task_id=? AND v.run_id=? AND v.type='verify.finished' AND e.task_id=v.task_id AND e.delivery_version=?
        AND e.passed=0 AND e.base_sha=? AND e.commit_sha=json_extract(v.payload_json,'$.sha') ORDER BY v.id DESC LIMIT 1`,
      task.id, run.id, task.delivery_version, task.base_sha);
    const sha = retry?.sha ?? proof?.sha;
    if (!proof || !sha || !task.workspace_path || !task.home_path ||
      gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path) !== sha ||
      (retry && git(task.workspace_path, ['merge-base', '--is-ancestor', proof.sha, sha], task.home_path).status !== 0) ||
      gitOk(task.workspace_path, ['status', '--porcelain'], task.home_path)) {
      throw new RdError(ErrorCodes.conflict, '返工工作区与已验证的上一版交付不一致');
    }
    return { sha, repo: task.workspace_path };
  }

  /** 把沙箱句柄与文件后端注入模型回合上下文；没有沙箱时保持本机后端。 */
  private attachSandboxContext(context: AttemptContext, sandbox: { sandboxId: string; provider: SandboxProvider }): void {
    const output = createSandboxOutput({ sandboxId: sandbox.sandboxId, store: this.store, paths: [this.workspace.dataDir] });
    context.sandbox = { sandboxId: sandbox.sandboxId, provider: sandbox.provider, output };
    context.workspaceBackend = sandboxWorkspaceBackend(context, sandbox.provider, sandbox.sandboxId);
    // 模拟提供方的沙箱是本机 Git 工作区：FakeRuntime 的提交与 `git log` 必须落在沙箱内，
    // 才能得到真实的候选提交与 diff。真实提供方不暴露本机路径，保持控制面工作区不变。
    const local = sandboxLocalWorkspace(sandbox.provider, sandbox.sandboxId);
    if (local) { context.cwd = local.cwd; context.home = local.home; }
  }

  private sandboxView(sandbox: SandboxRow): SandboxView {
    return {
      id: sandbox.id,
      purpose: sandbox.purpose,
      state: sandbox.state,
      label: sandbox.purpose === 'verify' ? '验证沙箱' : '工作沙箱',
      employeeId: sandbox.employee_id,
      hasTerminal: true,
      hasFiles: true,
      hasBrowser: false,
      outputTruncated: Boolean(sandbox.output_truncated),
    };
  }

  private sandboxOf(sessionRef: string, sandboxId: string): { task: TaskRow; sandbox: SandboxRow } {
    const task = this.store.mustTaskByRef(sessionRef);
    const sandbox = this.store.v3.mustSandbox(sandboxId);
    if (sandbox.task_id !== task.id) throw new RdError(ErrorCodes.not_found, '沙箱不存在');
    return { task, sandbox };
  }

  /** 分页读取留存输出（`after` 为上一页最后一条的 seq）。 */
  sandboxOutputView(sessionRef: string, sandboxId: string, afterSeq = 0) {
    const { sandbox } = this.sandboxOf(sessionRef, sandboxId);
    const chunks = this.store.v3.sandboxOutput(sandbox.id, Number.isFinite(afterSeq) ? Math.max(0, Math.trunc(afterSeq)) : 0);
    return {
      sandbox: this.sandboxView(sandbox),
      chunks: chunks.map((row) => ({ sandboxId: row.sandbox_id, seq: row.seq, stream: row.stream, text: row.text, at: row.at })),
      stats: this.store.v3.sandboxOutputStats(sandbox.id),
    };
  }

  /** 相对固定基线的改动：有界、脱敏；读取失败即不可用，不返回缓存的旧内容。 */
  sandboxDiff(sessionRef: string, sandboxId: string) {
    const { task, sandbox } = this.sandboxOf(sessionRef, sandboxId);
    if (!task.workspace_path || !task.home_path || !task.base_sha) throw new RdError(ErrorCodes.conflict, '工作区尚未准备');
    const baseSha = task.base_sha;
    const raw = gitOk(task.workspace_path, ['diff', '--no-color', '--unified=3', baseSha], task.home_path);
    const sanitized = sanitizeEvidenceText(raw, { maxBytes: SANDBOX_DIFF_MAX_BYTES, paths: [this.workspace.dataDir] });
    const numstat = gitOk(task.workspace_path, ['diff', '--numstat', baseSha], task.home_path);
    const files = numstat.split('\n').filter(Boolean).slice(0, 200).map((line) => {
      const [additions, deletions, ...rest] = line.split('\t');
      return { path: rest.join('\t'), additions: additions === '-' ? 0 : Number(additions) || 0,
        deletions: deletions === '-' ? 0 : Number(deletions) || 0, binary: additions === '-' };
    });
    return { sandbox: this.sandboxView(sandbox), baseSha, files, patch: sanitized.text,
      redacted: sanitized.redacted, truncated: sanitized.truncated };
  }

  /** 串行化每个工作项的沙箱回收；停止路径与调度器共享同一个 Promise。 */
  private scheduleSandboxRelease(taskId: string): Promise<void> {
    const previous = this.sandboxReleases.get(taskId) ?? Promise.resolve();
    const work = previous.catch(() => undefined).then(() => this.releaseTaskSandboxes(taskId));
    this.sandboxReleases.set(taskId, work);
    void work.catch(() => undefined).finally(() => {
      if (this.sandboxReleases.get(taskId) === work) this.sandboxReleases.delete(taskId);
    });
    return work;
  }

  private recordReworkSandbox(taskId: string, epoch: number, sandboxId: string): void {
    const claim = this.store.database.get<{ run_id: string }>(`
      SELECT run_id FROM run_events WHERE task_id=? AND type='p1.rework.woken'
      AND json_extract(payload_json,'$.epoch')=? AND NOT EXISTS (
        SELECT 1 FROM run_events WHERE task_id=? AND type='p1.rework.sandbox' AND json_extract(payload_json,'$.sandboxId')=?)`,
    taskId, epoch, taskId, sandboxId);
    if (claim) this.store.event({ taskId, runId: claim.run_id, type: 'p1.rework.sandbox', payload: { sandboxId, epoch } });
  }

  private isP1Sandbox(sandbox: SandboxRow, providerId: string): boolean {
    if (sandbox.provider !== providerId) return false;
    const child = this.store.getTask(sandbox.task_id);
    if (child?.parent_task_id && this.store.listRuns(child.id).some(run => p1ChildBinding(this.store.database, child.id, run.id))) return true;
    return Boolean(this.store.database.get(`SELECT 1 FROM run_events WHERE task_id=?
      AND (type='p1.start.spec' OR (type='p1.rework.sandbox' AND json_extract(payload_json,'$.sandboxId')=?))`, sandbox.task_id, sandbox.id));
  }

  private async releaseTaskSandboxes(taskId: string, p1Only = false): Promise<void> {
    const provider = this.sandboxProvider;
    if (!provider) return;
    for (const sandbox of this.store.v3.sandboxesForTask(taskId).filter((row) => !['released', 'failed'].includes(row.state))) {
      if (p1Only && !this.isP1Sandbox(sandbox, provider.id)) continue;
      await this.releaseSandboxWithProvider(provider, sandbox);
    }
    const task = this.store.getTask(taskId);
    if (task) this.releaseConfirmedTreeLock(task);
  }

  /** 回收一个沙箱：未确认时保持 `release_unconfirmed` 与写锁，由调度器退避重试。 */
  private async releaseSandboxWithProvider(provider: SandboxProvider, sandbox: SandboxRow): Promise<void> {
    if (!sandbox.remote_ref) {
      this.store.v3.updateSandbox(sandbox.id, { state: 'failed', releasedAt: new Date().toISOString() });
      return;
    }
    this.store.v3.updateSandbox(sandbox.id, { state: 'releasing' });
    let confirmed: boolean;
    try {
      confirmed = (await provider.release(sandbox.id)).confirmed;
    } catch {
      confirmed = false;
    }
    if (confirmed) {
      this.store.v3.updateSandbox(sandbox.id, { state: 'released', releasedAt: new Date().toISOString() });
      this.sandboxReleaseRetries.delete(sandbox.id);
      // 回收确认后释放该工作项的写锁；未确认时保持锁，由调度器退避重试（技术方案 5.1 / 9.3）。
      const task = this.store.getTask(sandbox.task_id);
      if (task) this.releaseConfirmedTreeLock(task);
      return;
    }
    this.store.v3.updateSandbox(sandbox.id, { state: 'release_unconfirmed' });
    const attempts = (this.sandboxReleaseRetries.get(sandbox.id)?.attempts ?? 0) + 1;
    const backoff = Math.min(60_000 * 2 ** (attempts - 1), 15 * 60_000);
    this.sandboxReleaseRetries.set(sandbox.id, { attempts, nextAt: Date.now() + backoff });
  }

  /** 等待本进程内所有沙箱回收结束（停止、关机与测试用）。 */
  async settleSandboxReleases(): Promise<void> {
    await Promise.allSettled([...this.sandboxReleases.values()]);
  }

  /**
   * 沙箱对账（技术方案 9.2）：启动时与每分钟对 `acquiring` / `releasing` /
   * `release_unconfirmed` 调用提供方 `reconcile`；回收未确认的按退避持续重试。
   */
  async reconcileSandboxes(now = new Date(), p1Only = false): Promise<void> {
    const provider = this.sandboxProvider;
    if (!provider) return;
    const failures: unknown[] = [];
    for (const sandbox of this.store.v3.sandboxesInStates(['acquiring', 'releasing', 'release_unconfirmed'])) {
      if (p1Only && !this.isP1Sandbox(sandbox, provider.id)) continue;
      // Work sandboxes are recorded before their task is inserted. Only acquisition can still be in progress.
      if (sandbox.state === 'acquiring' && !this.store.getTask(sandbox.task_id)) continue;
      const retry = this.sandboxReleaseRetries.get(sandbox.id);
      if (retry && now.getTime() < retry.nextAt) continue;
      let state: SandboxReconcileState;
      try {
        state = sandbox.remote_ref ? await provider.reconcile(sandbox.remote_ref) : 'unknown';
      } catch {
        state = 'unknown';
      }
      try {
        if (sandbox.state === 'acquiring') {
          if (state === 'alive') this.store.v3.updateSandbox(sandbox.id, { state: 'ready' });
          else if (state === 'gone') this.store.v3.updateSandbox(sandbox.id, { state: 'failed', releasedAt: now.toISOString() });
          continue;
        }
        if (state === 'gone') {
          this.store.v3.updateSandbox(sandbox.id, { state: 'released', releasedAt: now.toISOString() });
          this.sandboxReleaseRetries.delete(sandbox.id);
          const task = this.store.getTask(sandbox.task_id);
          if (task) this.releaseConfirmedTreeLock(task);
          continue;
        }
        await this.releaseSandboxWithProvider(provider, this.store.v3.mustSandbox(sandbox.id));
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  }

  /** 孤儿沙箱：工作项已终态但沙箱未 `released` 的，发起回收。 */
  async reclaimOrphanSandboxes(p1Only = false): Promise<void> {
    const provider = this.sandboxProvider;
    if (!provider) return;
    for (const sandbox of this.store.v3.sandboxesInStates(['acquiring', 'ready', 'releasing', 'release_unconfirmed'])) {
      if (p1Only && !this.isP1Sandbox(sandbox, provider.id)) continue;
      const task = this.store.getTask(sandbox.task_id);
      if (!task || !['done', 'partial', 'cancelled'].includes(task.state)) continue;
      if (this.sandboxReleaseRetries.has(sandbox.id)) continue;
      await this.releaseSandboxWithProvider(provider, sandbox);
    }
  }

  private insertPreparedSession(body: InsertSessionBody, request: unknown, prepared: PreparedSession, session?: SessionInsertOptions, sandbox?: AcquiredSandbox): TaskRow {
      const { employee, project, environment, configuration, baseSha } = prepared;
      if (session?.runnerPref === 'cloud' && (JSON.parse(project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true) {
        throw new RdError(ErrorCodes.conflict, '该项目不允许云端运行');
      }
      const publicNumber = this.store.nextPublicNumber();
      const task = this.store.insertTask({
        id: sandbox?.taskId ?? this.storeId(),
        public_number: publicNumber,
        title: titleOf(body.goal),
        goal: body.goal,
        employee_id: employee.id,
        project_id: project.id,
        revision_id: employee.active_revision_id,
        state: session ? 'queued' : 'understanding',
        wait_reason: null,
        plan_version_id: null,
        delivery_version: 0,
        base_sha: baseSha,
        branch: `starmate/${publicNumber}`,
        trace_id: session?.p1Start?.traceId ?? randomUUID(),
        budget_json: JSON.stringify(session?.budget ? initialBudget({ maxWallMs: session.budget.maxWallMs, maxVerifyFails: session.budget.maxRetries, maxModelCostMilli: session.budget.maxModelCostMilli }) : initialBudget()),
        workspace_path: null,
        home_path: null,
        task_kind: body.taskKind ?? 'coding', request_id: body.requestId, request_hash: requestHash(request),
        project_snapshot_json: JSON.stringify({ ...project, environment }),
      });
      this.store.systemPatch(task.id, { runtime_binding_json: JSON.stringify({ employeeId: employee.id, revisionId: employee.active_revision_id,
        bundlePath: configuration.bundlePath, bundleHash: configuration.manifest.bundleHash, environmentVersion: String(environment.version), profileVersion: environment.profileVersion,
        // v3 会话标记：只有显式沙箱后端的会话才注入 `workspaceBackend`（缺失即本机后端）。
        workspaceBackend: sandbox || session?.p1Start ? 'sandbox' : 'local' }),
        ...(this.requestedSandbox(body) ? { work_kind: body.workKind ?? (body.taskKind === 'review' ? 'review' : 'code'),
          // 评审只给 MR 编号时，存下创建时冻结的头提交（= baseSha），理解与执行阶段据此绑定同一个 MR。
          target_json: JSON.stringify(body.workKind === 'review' && body.mergeRequestIid
            ? { type: 'merge_request', iid: body.mergeRequestIid, headSha: baseSha }
            : body.target ?? { type: 'none' }) } : {}),
        // `runner_pref` 是 NOT NULL 列；直接调用控制面（不经 HTTP 解析）时缺省为 auto。
        ...(session ? { autonomy_policy: 'v2_publish', runner_pref: session.runnerPref ?? 'auto', root_task_id: session.rootTaskId ?? task.id,
          parent_task_id: session.parentTaskId ?? null, child_key: session.childKey ?? null,
          child_scope_json: session.childScope ? JSON.stringify(session.childScope) : null,
          source_kind: session.sourceKind ?? 'web', source_ref_json: JSON.stringify(session.sourceRef ?? {}),
          inbound_event_id: session.inboundEventId ?? null, trigger_id: session.triggerId ?? null, trial: session.trial ? 1 : 0 } : {}) });
      if (session && !session.p1Start?.deferContextFreeze) this.store.knowledge.freeze(task.id, { projectId: project.id, employeeId: employee.id,
        templateId: employee.template_id, rootId: session.rootTaskId });
      const knowledgeSnapshot = this.store.knowledgeSnapshots.insert(task.id, project.id, prepared.knowledge);
      this.store.audit('knowledge.retrieved', `冻结本次会话知识快照（${knowledgeSnapshot.snapshot.status}，${knowledgeSnapshot.snapshot.hits.length} 段）`,
        { taskId: task.id });
      if (body.sourceTaskId) this.store.addInput(task.id, 'source_report', JSON.stringify({ taskId: body.sourceTaskId, deliveryVersion: body.sourceDeliveryVersion }));
      this.store.createWorkflow(task.id, SINGLE_NODE_TYPES);
      const run = this.store.insertRun({ taskId: task.id, parentRunId: null, trigger: runOpenFor('create').trigger ?? 'start' });
      if (session) this.store.event({ taskId: task.id, runId: run.id, type: 'session.assigned', payload: session.assignment });
      this.store.event({ taskId: task.id, runId: run.id, type: 'run.opened', payload: { runId: run.id, parentRunId: null, trigger: 'start', summary: '开始理解' } });
      this.store.event({ taskId: task.id, runId: run.id, type: 'timeline.step', payload: { summary: '正在理解目标', stage: 'understand' } });
      this.store.automation.enqueue(this.store.mustTask(task.id), 'session.created', '1', '会话已创建');
      if (!session?.p1Start) this.store.audit('task.create', `派活 ${publicNumber}`, { taskId: task.id, employeeId: employee.id });
      return this.store.mustTask(task.id);
  }

  getTask(ref: string) {
    return this.project(this.store.mustTaskByRef(ref).id);
  }

  listTasks(view: TaskListView, projectIds?: readonly string[]) {
    const tasks = this.store.listTasks(statesForView(view), { projectIds });
    return {
      view,
      tasks: tasks.map((task) => this.taskCard(task)),
    };
  }

  listSessions(value: TaskListView | SessionListQuery, projectIds?: readonly string[]) {
    const { view, employeeId, before, limit: requestedLimit } = typeof value === 'string' ? { view: value } : value;
    const states = view === 'all' ? TaskStates : view === 'inbox' ? SessionInboxStates : view === 'active' ? SessionActiveStates : RecentStates;
    const paged = view === 'all' || employeeId !== undefined || before !== undefined || requestedLimit !== undefined;
    const limit = requestedLimit ?? DEFAULT_SESSION_PAGE_LIMIT;
    const rows = this.store.listTasks(states, { employeeId, before, limit: paged ? limit + 1 : undefined, projectIds });
    const page = paged ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    const nextBefore = rows.length > page.length && last ? JSON.stringify({ updatedAt: last.updated_at, id: last.id }) : null;
    return { view, ...(paged ? { nextBefore } : {}), tasks: page.map((task) => {
      const employee = this.store.mustEmployee(task.employee_id);
      const children = this.store.children(task.id).filter((child) => projectIds === undefined || child.project_id === task.project_id);
      const aggregate = aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason })));
      const attention = this.sessionAttention(task);
      const trigger = task.trigger_id ? this.store.automation.getTrigger(task.trigger_id) : undefined;
      const scopedTrigger = projectIds === undefined || trigger?.project_id === task.project_id;
      const scopedParent = projectIds === undefined || (task.parent_task_id ? this.store.getTask(task.parent_task_id)?.project_id === task.project_id : true);
      return { ...this.taskCard(task), autonomyPolicy: task.autonomy_policy, sourceKind: task.source_kind,
        sourceRef: scopedTrigger ? JSON.parse(task.source_ref_json) as unknown : null, triggerId: scopedTrigger ? task.trigger_id : null,
        triggerName: scopedTrigger ? trigger?.name ?? null : null, trial: Boolean(task.trial),
        runnerPref: task.runner_pref, runner: task.selected_runner, queueReason: task.queue_reason,
        parentId: scopedParent ? task.parent_task_id : null, childKey: scopedParent ? task.child_key : null,
        childAttention: children.length && aggregate.needsAttention
          ? children.find((child) => child.state === 'waiting' || child.state === 'failed' || child.state === 'stopped')?.public_number ?? null : null,
        ...(attention ? { attention } : {}),
        employee: { id: employee.id, name: employee.name, color: employee.color } };
    }) };
  }

  getSession(ref: string) {
    const task = this.store.mustTaskByRef(ref);
    const plan = task.plan_version_id ? this.store.getPlan(task.plan_version_id) : undefined;
    return { ...this.project(task.id), session: {
      autonomyPolicy: task.autonomy_policy, sourceKind: task.source_kind, sourceRef: JSON.parse(task.source_ref_json) as unknown,
      triggerId: task.trigger_id, triggerName: task.trigger_id ? this.store.automation.getTrigger(task.trigger_id)?.name ?? null : null, trial: Boolean(task.trial),
      runnerPref: task.runner_pref, parentId: task.parent_task_id, rootId: task.root_task_id ?? task.id,
      runner: task.selected_runner, queueReason: task.queue_reason,
      memories: JSON.parse(task.memory_set_json) as FrozenMemory[],
      proposedMemories: this.store.knowledge.memories()
        .filter((row) => row.source_session_id === task.id && row.state === 'proposed' && !row.purge_pending)
        .map((row) => ({ id: row.id, text: row.text, version: row.version, scope: row.scope })),
      skills: JSON.parse(task.skill_set_json) as FrozenSkill[],
      knowledge: this.knowledgeView(task.id),
      parent: task.parent_task_id ? { id: task.parent_task_id, publicNumber: this.store.mustTask(task.parent_task_id).public_number } : null,
      childKey: task.child_key,
      children: this.store.children(task.id).map((child) => ({ id: child.id, publicNumber: child.public_number,
        childKey: child.child_key, goal: child.goal, state: child.state, waitReason: child.wait_reason,
        runner: child.selected_runner, runnerPref: child.runner_pref, queueReason: child.queue_reason })),
      executionHandles: this.store.executions.forSession(task.id).map((handle) => ({
        id: handle.id, runnerId: handle.runner_id, runnerKind: handle.runner_kind, state: handle.state,
        epoch: handle.epoch, leaseUntil: handle.lease_until, cursor: handle.cursor,
        createdAt: handle.created_at, updatedAt: handle.updated_at,
      })),
      sandboxes: this.store.v3.sandboxesForTask(task.id).map((sandbox) => this.sandboxView(sandbox)),
      team: this.teamView(task.id),
      plan: plan ? { status: plan.status, extras: JSON.parse(plan.extras_json) as unknown,
        authorization: plan.authorization_json ? AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json)) : null } : null,
      gates: this.store.gates(task.id).map((gate) => ({
        id: gate.id, sessionId: gate.session_id, ruleId: gate.rule_id, epoch: gate.epoch, planHash: gate.plan_hash,
        actionDigest: gate.action_digest, action: GateAction.parse(JSON.parse(gate.action_json)), summary: JSON.parse(gate.summary_json) as unknown,
        state: gate.state, decisionNote: gate.decision_note, decidedBy: gate.decided_by, decidedVia: gate.decided_via,
        createdAt: gate.created_at, decidedAt: gate.decided_at,
      })),
      checkpoints: this.store.checkpoints(task.id),
    } };
  }

  // ---------------------------------------------------------------- 团队（S5，平台权威 A7）

  /** 团队成员、任务板与交接记录都挂在根工作项上；成员子会话通过 root_task_id 汇总。 */
  private teamRootOf(task: TaskRow): TaskRow {
    return task.root_task_id && task.root_task_id !== task.id ? this.store.mustTask(task.root_task_id) : task;
  }

  private teamTaskJson(row: TeamTaskRow): TeamTask {
    return {
      id: row.id,
      key: row.key,
      subject: row.subject,
      description: row.description,
      ownerEmployeeId: row.owner_employee_id,
      state: row.state,
      blockedBy: JSON.parse(row.blocked_by_json) as string[],
      writeScopes: JSON.parse(row.write_scopes_json) as string[],
      kind: row.kind,
      revision: row.revision,
    };
  }

  /** 团队视图：成员（含各自沙箱）、共享任务板、交接记录与成员会话上待处理的闸门。 */
  teamView(ref: string) {
    const task = this.store.mustTaskByRef(ref);
    const root = this.teamRootOf(task);
    const members = this.store.v3.teamMembers(root.id).map((row) => {
      const employee = this.store.mustEmployee(row.employee_id);
      return {
        employeeId: row.employee_id,
        name: employee.name,
        duty: employee.responsibility || '',
        role: row.role,
        memberSessionId: row.member_task_id,
        state: row.state,
        sandboxes: row.member_task_id ? this.store.v3.sandboxesForTask(row.member_task_id).map((sandbox) => this.sandboxView(sandbox)) : [],
      };
    });
    const memberIds = new Set(members.map((member) => member.memberSessionId).filter((id): id is string => Boolean(id)));
    const gates = [...memberIds].flatMap((sessionId) => this.store.gates(sessionId)
      .filter((gate) => gate.state === 'pending')
      .map((gate) => ({ employeeId: this.store.mustTask(sessionId).employee_id, sessionId, gateId: gate.id,
        ruleId: gate.rule_id, summary: JSON.parse(gate.summary_json) as unknown, action: GateAction.parse(JSON.parse(gate.action_json)),
        createdAt: gate.created_at })));
    return {
      rootTaskId: root.id,
      workKind: root.work_kind,
      members,
      tasks: this.store.v3.teamTasks(root.id).map((row) => this.teamTaskJson(row)),
      handoffs: this.store.v3.teamHandoffs(root.id).map((row): TeamHandoff => ({
        id: row.id, fromEmployeeId: row.from_employee_id, toEmployeeId: row.to_employee_id,
        text: row.text, ref: row.ref, at: row.at,
      })),
      gates,
    };
  }

  /** 设置团队成员（组长固定为根工作项员工）；成员必须就绪并绑定同一项目。 */
  async setTeam(ref: string, body: SetTeamBody, key: string | undefined) {
    return this.idempotent(key, { op: 'set_team', ref, ...body }, async () => {
      if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能组队');
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      const root = this.teamRootOf(task);
      if (root.id !== task.id) throw new RdError(ErrorCodes.unauthorized_action, '只能在根工作项上设置团队');
      if (!['queued', 'understanding', 'running', 'verifying', 'waiting', 'review'].includes(root.state)) {
        throw new RdError(ErrorCodes.conflict, '当前状态不能组队');
      }
      const memberIds = [...new Set(body.memberEmployeeIds)].filter((employeeId) => employeeId !== root.employee_id);
      const members: TeamMemberInput[] = [
        { employeeId: root.employee_id, role: 'lead', state: 'working' },
      ];
      for (const employeeId of memberIds) {
        const employee = this.store.mustEmployee(employeeId);
        if (employee.state !== 'ready') throw new RdError(ErrorCodes.not_ready, '成员尚未就绪，不能加入团队', { employeeId });
        if (!this.store.employeeProjects(employee.id).includes(root.project_id)) throw new RdError(ErrorCodes.unauthorized_action, '成员未绑定该项目', { employeeId });
        const configuration = await this.configuration(employee);
        if (!configuration) throw new RdError(ErrorCodes.not_ready, '成员配置尚未编译', { employeeId });
        members.push({ employeeId, role: 'member', state: 'invited' });
      }
      // `setTeamMembers` 自带事务（整体替换），不能再包一层事务。
      this.store.v3.setTeamMembers(root.id, members);
      this.store.event({ taskId: root.id, runId: null, type: 'team.updated', payload: { summary: `团队已设置：${members.length} 人`, memberEmployeeIds: memberIds } });
      this.store.audit('team.set', '设置团队成员', { taskId: root.id });
      return { status: 200, body: this.teamView(root.id) };
    });
  }

  /** 成员能力必须覆盖任务类型所需能力（成员能力 ∩ 根工作项授权能力）。 */
  private async assertTeamTaskCapability(root: TaskRow, kind: TeamTask['kind'], ownerEmployeeId: string | null): Promise<void> {
    if (!ownerEmployeeId) return;
    const employee = this.store.mustEmployee(ownerEmployeeId);
    const configuration = await this.configuration(employee);
    const required: AgentCapability = kind === 'build' ? 'edit_code' : kind === 'review' ? 'submit_report' : kind === 'test' ? 'run_tests' : 'read_code';
    const plan = root.plan_version_id ? this.store.getPlan(root.plan_version_id) : undefined;
    const authorization = plan?.authorization_json ? AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json)) : undefined;
    const ceiling = configuration?.template.capabilityCeiling ?? [];
    const allowed = ceiling.includes(required) && (!authorization || authorization.capabilities.includes(required));
    if (!allowed) throw new RdError(ErrorCodes.unauthorized_action, `成员能力不包含 ${required}，不能分配该任务`, { employeeId: ownerEmployeeId, required, kind });
  }

  /** 任务写入范围必须落在根计划范围内；团队任务板本身再校验重叠、依赖与复核人。 */
  private assertTeamWriteScopes(root: TaskRow, scopes: string[]): void {
    const plan = root.plan_version_id ? this.store.getPlan(root.plan_version_id) : undefined;
    const planPaths = plan ? JSON.parse(plan.allowed_paths_json) as string[] : [];
    if (planPaths.length === 0) return;
    for (const scope of scopes) {
      if (!pathWithin(scope.endsWith('/**') ? scope.slice(0, -3) : scope, planPaths)) {
        throw new RdError(ErrorCodes.unauthorized_action, '写入范围超出根工作项计划范围', { scope, allowedPaths: planPaths });
      }
    }
  }

  async createTeamTask(ref: string, body: { key?: string; subject: string; description: string; kind: TeamTask['kind'];
    ownerEmployeeId?: string | null; writeScopes?: string[]; blockedBy?: string[] }, key: string | undefined) {
    return this.idempotent(key, { op: 'create_team_task', ref, ...body }, async () => {
      const task = this.store.mustTaskByRef(ref);
      const root = this.teamRootOf(task);
      const team = this.store.v3.teamMembers(root.id);
      if (team.length === 0) throw new RdError(ErrorCodes.conflict, '还没有团队，不能创建共享任务');
      const owner = body.ownerEmployeeId ?? null;
      if (owner && !team.some((member) => member.employee_id === owner)) throw new RdError(ErrorCodes.validation, '负责人不是团队成员');
      await this.assertTeamTaskCapability(root, body.kind, owner);
      const writeScopes = body.writeScopes ?? [];
      this.assertTeamWriteScopes(root, writeScopes);
      const existing = this.store.v3.teamTasks(root.id).map((row) => this.teamTaskJson(row));
      const teamKey = body.key?.trim() || `T${existing.length + 1}`;
      const draft: TeamTask = { id: `draft_${randomUUID()}`, key: teamKey, subject: body.subject, description: body.description,
        ownerEmployeeId: owner, state: 'todo', blockedBy: body.blockedBy ?? [], writeScopes, kind: body.kind, revision: 1 };
      const issues = teamTaskIssues([...existing, draft]);
      if (issues.length) throw new RdError(ErrorCodes.validation, '团队任务板校验未通过', { issues });
      const row = this.store.v3.insertTeamTask({ rootTaskId: root.id, key: teamKey, subject: body.subject, description: body.description,
        ownerEmployeeId: owner, state: 'todo', blockedBy: body.blockedBy ?? [], writeScopes, kind: body.kind });
      this.store.event({ taskId: root.id, runId: null, type: 'team.task_created', payload: { taskKey: row.key, subject: row.subject, summary: `新建团队任务 ${row.key}` } });
      return { status: 201, body: { task: this.teamTaskJson(row), team: this.teamView(root.id) } };
    });
  }

  async updateTeamTask(ref: string, teamTaskId: string, body: { expectedRevision: number; subject?: string; description?: string;
    ownerEmployeeId?: string | null; state?: TeamTask['state']; kind?: TeamTask['kind']; writeScopes?: string[]; blockedBy?: string[] }, key: string | undefined) {
    return this.idempotent(key, { op: 'update_team_task', ref, teamTaskId, ...body }, async () => {
      const task = this.store.mustTaskByRef(ref);
      const root = this.teamRootOf(task);
      const current = this.store.v3.mustTeamTask(teamTaskId);
      if (current.root_task_id !== root.id) throw new RdError(ErrorCodes.not_found, '团队任务不存在');
      const team = this.store.v3.teamMembers(root.id);
      if (body.ownerEmployeeId && !team.some((member) => member.employee_id === body.ownerEmployeeId)) {
        throw new RdError(ErrorCodes.validation, '负责人不是团队成员');
      }
      if (body.ownerEmployeeId) await this.assertTeamTaskCapability(root, body.kind ?? current.kind, body.ownerEmployeeId);
      const writeScopes = body.writeScopes ?? (JSON.parse(current.write_scopes_json) as string[]);
      if (body.writeScopes) this.assertTeamWriteScopes(root, writeScopes);
      const merged = this.teamTaskJson({ ...current, ...(body.state ? { state: body.state } : {}) });
      const draft: TeamTask = { ...merged, writeScopes, blockedBy: body.blockedBy ?? merged.blockedBy,
        kind: body.kind ?? merged.kind,
        ownerEmployeeId: body.ownerEmployeeId === undefined ? merged.ownerEmployeeId : body.ownerEmployeeId };
      const issues = teamTaskIssues(this.store.v3.teamTasks(root.id)
        .map((row) => row.id === current.id ? draft : this.teamTaskJson(row)));
      if (issues.length) throw new RdError(ErrorCodes.validation, '团队任务板校验未通过', { issues });
      const row = this.store.v3.updateTeamTask(teamTaskId, body.expectedRevision, {
        ...(body.subject === undefined ? {} : { subject: body.subject }),
        ...(body.description === undefined ? {} : { description: body.description }),
        ...(body.ownerEmployeeId === undefined ? {} : { ownerEmployeeId: body.ownerEmployeeId }),
        ...(body.state === undefined ? {} : { state: body.state }),
        ...(body.writeScopes === undefined ? {} : { writeScopes: body.writeScopes }),
        ...(body.blockedBy === undefined ? {} : { blockedBy: body.blockedBy }),
        ...(body.kind === undefined ? {} : { kind: body.kind }),
      });
      this.store.event({ taskId: root.id, runId: null, type: 'team.task_updated', payload: { taskKey: row.key, state: row.state, summary: `更新团队任务 ${row.key}` } });
      return { status: 200, body: { task: this.teamTaskJson(row), team: this.teamView(root.id) } };
    });
  }

  /** 成员消息（send_message）：落到 `team_handoffs`，由成员会话的下一个回合作为不可信同事消息注入。 */
  async teamHandoff(ref: string, body: { fromEmployeeId: string; toEmployeeId: string; text: string; ref?: string | null }, key: string | undefined) {
    return this.idempotent(key, { op: 'team_handoff', ref, ...body }, async () => {
      const task = this.store.mustTaskByRef(ref);
      const root = this.teamRootOf(task);
      const team = new Set(this.store.v3.teamMembers(root.id).map((member) => member.employee_id));
      if (!team.has(body.fromEmployeeId) || !team.has(body.toEmployeeId)) throw new RdError(ErrorCodes.validation, '消息双方必须是团队成员');
      if (body.fromEmployeeId === body.toEmployeeId) throw new RdError(ErrorCodes.validation, '不能给自己发消息');
      const text = sanitizeEvidenceText(body.text.trim(), { maxBytes: 4000, paths: [this.workspace.dataDir] }).text;
      if (!text) throw new RdError(ErrorCodes.validation, '消息不能为空');
      const row = this.store.v3.insertTeamHandoff({ rootTaskId: root.id, fromEmployeeId: body.fromEmployeeId, toEmployeeId: body.toEmployeeId, text, ref: body.ref ?? null });
      this.store.event({ taskId: root.id, runId: null, type: 'team.handoff', payload: { fromEmployeeId: body.fromEmployeeId, toEmployeeId: body.toEmployeeId, summary: '成员消息已记录' } });
      return { status: 201, body: { handoff: { id: row.id, fromEmployeeId: row.from_employee_id, toEmployeeId: row.to_employee_id, text: row.text, ref: row.ref, at: row.at } } };
    });
  }

  /**
   * 为团队成员创建子会话（spawn_teammate）：员工是成员自己，授权快照取
   * “成员能力 ∩ 任务写入范围 ∩ 根工作项计划范围”，在自己的沙箱里执行。
   */
  async spawnTeammate(ref: string, body: { employeeId: string; requestId?: string; taskId?: string }, key: string | undefined) {
    return this.idempotent(key, { op: 'spawn_teammate', ref, ...body }, async () => {
      if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能启动成员');
      const task = this.store.mustTaskByRef(ref);
      const root = this.teamRootOf(task);
      const member = this.store.v3.teamMembers(root.id).find((row) => row.employee_id === body.employeeId);
      if (!member || member.role !== 'member') throw new RdError(ErrorCodes.validation, '只能启动团队成员');
      const employee = this.store.mustEmployee(body.employeeId);
      const configuration = await this.configuration(employee);
      if (!configuration || employee.state !== 'ready') throw new RdError(ErrorCodes.not_ready, '成员尚未就绪', { employeeId: employee.id });
      const teamTask = body.taskId ? this.store.v3.mustTeamTask(body.taskId) : undefined;
      if (teamTask && teamTask.root_task_id !== root.id) throw new RdError(ErrorCodes.not_found, '团队任务不存在');
      await this.assertTeamTaskCapability(root, teamTask?.kind ?? 'build', employee.id);
      const plan = root.plan_version_id ? this.store.getPlan(root.plan_version_id) : undefined;
      const planPaths = plan ? JSON.parse(plan.allowed_paths_json) as string[] : [];
      const taskScopes = teamTask ? JSON.parse(teamTask.write_scopes_json) as string[] : planPaths;
      const childScope = taskScopes.filter((scope) => planPaths.length === 0 ||
        pathWithin(scope.endsWith('/**') ? scope.slice(0, -3) : scope, planPaths));
      if (taskScopes.length > 0 && childScope.length === 0) throw new RdError(ErrorCodes.unauthorized_action, '任务写入范围超出根工作项计划范围');
      const project = this.projectSnapshot(root);
      const environment = (project as ProjectRow & { environment?: EnvironmentDefinition }).environment ?? this.environment();
      // 成员子会话复用根工作项的知识快照（K1：快照在创建时冻结，绑定变化只影响新会话）。
      const knowledge = await this.knowledgeForSession(project,
        { goal: teamTask?.subject ?? root.goal, taskKind: root.task_kind } as InsertSessionBody,
        { rootTaskId: root.id } as SessionInsertOptions);
      const prepared: PreparedSession = { employee, project, environment, configuration, baseSha: root.base_sha!, knowledge };
      const provider = this.sandboxProvider;
      if (!provider) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，不能启动成员', { reason: 'sandbox_provider_not_configured' });
      if (!provider.health().available) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，不能启动成员', { reason: provider.health().reason ?? 'sandbox_provider_unavailable' });
      const taskId = this.storeId();
      const sandboxId = await this.provisionSandbox({ taskId, employeeId: employee.id, project, baseSha: root.base_sha!, epoch: 1 });
      const sandbox: AcquiredSandbox = { taskId, sandboxId, provider };
      const insertBody: InsertSessionBody = {
        goal: teamTask?.subject ?? `团队任务：${root.goal}`,
        employeeId: employee.id,
        projectId: root.project_id,
        requestId: body.requestId ?? `team:${root.id}:${employee.id}:${teamTask?.id ?? 'general'}`,
        taskKind: root.task_kind,
        workKind: root.work_kind,
        target: root.target_json ? JSON.parse(root.target_json) as unknown : { type: 'none' },
        memberEmployeeIds: [],
      };
      const inserted = this.insertPreparedSession(insertBody, insertBody, prepared, {
        assignment: { employeeId: employee.id, via: 'explicit' },
        runnerPref: 'auto',
        sourceKind: 'parent',
        sourceRef: teamTask ? { taskId: teamTask.id } : {},
        parentTaskId: root.id,
        rootTaskId: root.id,
        childKey: teamTask?.key ?? employee.id,
        childScope,
        trial: Boolean(root.trial),
      }, sandbox);
      this.store.v3.updateTeamMember(root.id, employee.id, { memberTaskId: inserted.id, state: 'working' });
      this.store.event({ taskId: root.id, runId: null, type: 'team.member_spawned', payload: { employeeId: employee.id, childTaskId: inserted.id, summary: `已启动成员 ${employee.name}` } });
      await this.dispatch(inserted.id, inserted.lease_epoch);
      return { status: 201, body: { ...this.project(inserted.id), team: this.teamView(root.id) } };
    });
  }

  /** 把团队工具注入模型回合；只有团队成员存在时才有句柄（S5）。 */
  private attachTeamToolkit(context: AttemptContext, task: TaskRow): void {
    const toolkit = this.teamToolkitFor(task);
    if (toolkit) (context as AttemptContext & { team?: TeamToolkit }).team = toolkit;
  }

  /** 团队工具名到平台团队权威的映射；成员名必须是名单内成员。 */
  teamToolkitFor(task: TaskRow): TeamToolkit | undefined {
    const root = this.teamRootOf(task);
    const members = this.store.v3.teamMembers(root.id);
    if (members.length === 0) return undefined;
    const ref = root.id;
    const employeeIdOf = (nameOrId: string): string => {
      const member = members.find((row) => row.employee_id === nameOrId) ??
        members.find((row) => this.store.mustEmployee(row.employee_id).name === nameOrId);
      if (!member) throw new RdError(ErrorCodes.validation, '成员不在团队名单内', { target: nameOrId });
      return member.employee_id;
    };
    return {
      listAgents: () => this.teamView(ref),
      spawnTeammate: async (input) => this.spawnTeammate(ref, { employeeId: employeeIdOf(input.name) }, `team-spawn-${randomUUID()}`),
      sendMessage: async (input) => this.teamHandoff(ref, { fromEmployeeId: task.employee_id,
        toEmployeeId: employeeIdOf(input.target), text: input.message }, `team-msg-${randomUUID()}`),
      waitAgent: async (input) => {
        const deadline = Date.now() + Math.max(10_000, Math.min(60_000, input.timeoutMs));
        const live = ['queued', 'understanding', 'running', 'verifying'];
        while (Date.now() < deadline) {
          const running = this.teamView(ref).members.filter((member) => member.memberSessionId &&
            live.includes(this.store.mustTask(member.memberSessionId).state));
          if (running.length === 0) return { noProgress: true, message: '没有活跃成员，请检查报告或发送消息唤醒成员' };
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        return { noProgress: true, message: '等待超时，稍后再试' };
      },
      createTask: async (input) => this.createTeamTask(ref, { subject: input.subject, description: input.description,
        kind: 'build', blockedBy: input.blockedBy, writeScopes: input.writeScopes }, `team-task-${randomUUID()}`),
      listTasks: () => this.teamView(ref).tasks,
      getTask: (teamTaskId) => this.teamTaskJson(this.store.v3.mustTeamTask(teamTaskId)),
      updateTask: async (input) => {
        const current = this.store.v3.mustTeamTask(input.taskId);
        const fields: Parameters<ControlPlane['updateTeamTask']>[2] = { expectedRevision: input.expectedRevision };
        if (input.action === 'claim') fields.ownerEmployeeId = task.employee_id;
        else if (input.action === 'release') fields.ownerEmployeeId = null;
        else if (input.action === 'complete') fields.state = 'done';
        else if (input.action === 'reopen') fields.state = 'todo';
        else if (input.action === 'reassign') fields.ownerEmployeeId = input.owner ? employeeIdOf(input.owner) : null;
        else if (input.action === 'edit') {
          if (input.subject) fields.subject = input.subject;
          if (input.description) fields.description = input.description;
        } else if (input.action === 'set_dependencies') fields.blockedBy = input.blockedBy ?? [];
        if (input.writeScopes) fields.writeScopes = input.writeScopes;
        if (input.blockedBy && input.action !== 'set_dependencies') fields.blockedBy = input.blockedBy;
        return this.updateTeamTask(ref, current.id, fields, `team-task-update-${randomUUID()}`);
      },
    };
  }

  getGatePolicy() { return currentGatePolicy(this.store); }

  // ---------------------------------------------------------------- 非生产发布（S4）

  /** 发布工具注入模型回合；只有发布类工作项才有句柄。 */
  private attachReleaseToolkit(context: AttemptContext, task: TaskRow): void {
    const toolkit = this.releaseToolkitFor(task);
    if (toolkit) (context as AttemptContext & { release?: ReleaseToolkit }).release = toolkit;
  }

  releaseToolkitFor(task: TaskRow): ReleaseToolkit | undefined {
    if (task.work_kind !== 'release') return undefined;
    return {
      request: async (input) => {
        const result = await this.requestRelease(task.id, { targetId: input.targetId, sha: input.sha });
        return {
          releaseId: result.body.release.id, state: result.body.release.state,
          pipelineId: result.body.release.pipelineId, gatePending: result.status === 202, outcomeUnknown: result.body.release.state === 'unknown',
        };
      },
      status: async (input) => {
        const view = this.getRelease(input.releaseId).release;
        return { releaseId: view.id, state: view.state, pipelineId: view.pipelineId, observation: view.observed };
      },
      targets: () => this.releases.targets(task.project_id).filter((target) => target.class === 'nonprod')
        .map((target) => ({ id: target.id, name: target.name, ref: target.trigger.ref })),
    };
  }

  /** 项目发布环境清单（只读）；Web 发布目标核对卡片据此渲染，生产目标不可发布。 */
  listDeployTargets(projectId: string) {
    this.store.mustProject(projectId);
    return {
      targets: this.releases.targets(projectId).map((target) => ({
        id: target.id, name: target.name, class: target.class, ref: target.trigger.ref,
        watchSystemIds: target.watch.systemIds, watchMinutes: target.watch.minutes, autoApprove: target.autoApprove,
      })),
    };
  }

  /** 整体替换发布环境清单（S4）；`expectedVersion` 是项目版本，避免覆盖别人的清单。 */
  async replaceDeployTargets(projectId: string, body: { expectedVersion: number; targets: DeployTarget[] }, key: string | undefined) {
    return this.idempotent(key, { op: 'replace_deploy_targets', projectId, ...body }, async () => {
      const project = this.store.mustProject(projectId);
      if (project.version !== body.expectedVersion) {
        throw new RdError(ErrorCodes.version_conflict, '项目配置已变化，请刷新后重试', { currentVersion: project.version });
      }
      const names = body.targets.map((target) => target.name);
      if (new Set(names).size !== names.length) throw new RdError(ErrorCodes.validation, '发布环境名称不能重复');
      this.store.v3.replaceDeployTargets(projectId, body.targets.map((target) => ({
        id: target.id, name: target.name, class: target.class, trigger: target.trigger, watch: target.watch, autoApprove: target.autoApprove,
      })));
      this.store.audit('project.deploy_targets', '更新发布环境清单', { employeeId: null });
      return { status: 200, body: this.listDeployTargets(projectId) };
    });
  }

  /** 发布记录视图：目标是清单里的条目；清单被删时按存储值展示，不伪造清单内。 */
  getRelease(releaseId: string): { release: ReleaseView } {
    const row = this.store.v3.mustRelease(releaseId);
    return { release: releaseView(row, this.store.v3.getDeployTarget(row.target_id) ?? null) };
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
    if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能发布');
    const task = this.store.mustTaskByRef(ref);
    if (body.expectedVersion !== undefined) this.assertVersion(task, body.expectedVersion);
    const employee = this.store.mustEmployee(task.employee_id);
    if (employee.state !== 'ready') throw new RdError(ErrorCodes.unauthorized_action, '员工不在线，不能发布', { state: employee.state });
    const authorization = await this.releases.authorize({ task, targetId: body.targetId, sha: body.sha });
    const existing = authorization.existing;
    // 同一 (taskId, targetId, sha) 已有记录：只回读，不再触发（幂等键就是发布粒度）。
    if (existing) {
      if (existing.state === 'conflict') throw new RdError(ErrorCodes.conflict, '发布记录已标记冲突，不能再次触发', { releaseId: existing.id });
      if (existing.state !== 'not_triggered' && existing.state !== 'failed') {
        return { status: 200, body: this.getRelease(existing.id) };
      }
    }
    const openRun = this.store.listRuns(task.id).find((item) => item.ended_at === null) ?? this.store.openRun(task.id);
    if (!authorization.target.autoApprove) {
      // 未设免确认：开闸门。批准前不会有发布记录，也不会有任何流水线调用。
      // 闸门打开后工作项进入 waiting/gate；无论调用方是模型工具还是接口，状态都一致。
      try {
        this.gate(task, openRun.id)({ action: { kind: 'release', targetId: authorization.target.id, sha: body.sha }, ruleIds: ['nonprod_release'] });
      } catch (error) {
        if (!(error instanceof GatePendingError)) throw error;
        const current = this.store.mustTask(task.id);
        if (!['waiting', 'stopped', 'failed'].includes(current.state)) {
          const next = transitionTask(current.state, current.wait_reason, 'gate_open', current.autonomy_policy);
          this.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason });
        }
        this.store.patchNode(this.store.nodeByType(task.id, 'execute').id, { status: 'waiting', ended_at: null });
        this.store.patchRun(openRun.id, { status: 'waiting', ended_at: null });
        this.store.event({ taskId: task.id, runId: openRun.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: error.gateId } });
        throw error;
      }
    }
    const record = this.releases.createRecord({ task, target: authorization.target, sha: body.sha, opKey: authorization.opKey });
    this.store.event({ taskId: task.id, runId: openRun.id, type: 'release.requested',
      payload: { summary: `请求发布到 ${authorization.target.name}`, releaseId: record.id, targetId: authorization.target.id, sha: shortShaOf(body.sha) } });
    const triggered = await this.releases.triggerRecord({
      task, target: authorization.target, release: record, account: this.reviewAccount(task),
    });
    if (triggered.unknown) {
      this.enterReleaseWait(task.id, record.id, openRun.id);
      return { status: 202, body: this.getRelease(record.id) };
    }
    this.store.event({ taskId: task.id, runId: openRun.id, type: 'release.triggered',
      payload: { summary: `已触发发布到 ${authorization.target.name}`, releaseId: record.id, pipelineId: triggered.pipelineId } });
    this.store.audit('release.triggered', '触发非生产发布', { taskId: task.id });
    return { status: 201, body: this.getRelease(record.id) };
  }

  /** 触发结果不明：进入 `waiting/publish`，先只读回读；不重试触发。 */
  private enterReleaseWait(taskId: string, releaseId: string, runId: string): void {
    const task = this.store.mustTask(taskId);
    const next = transitionTask(task.state, task.wait_reason, 'publish_unknown', task.autonomy_policy);
    this.store.systemPatch(taskId, { state: next.state, wait_reason: next.waitReason });
    this.store.patchRun(runId, { status: 'waiting', ended_at: null });
    this.store.releaseSlot(taskId);
    this.store.openHuman(taskId, 'publish', { title: '发布结果待核对', releaseId, operation: 'release' });
    this.store.event({ taskId, runId, type: 'release.unknown', payload: { summary: '发布结果尚未确认，先核对远端状态', releaseId } });
    this.store.event({ taskId, runId, type: 'request.opened', payload: { type: 'publish', summary: '发布结果待核对' } });
  }

  /**
   * 只读核对：`in_progress` / `succeeded` 视为已触发，不重复触发；`conflict` 失败；
   * `not_triggered` 才允许重新请求。
   */
  async reconcileRelease(releaseId: string, key: string | undefined) {
    return this.idempotent(key, { op: 'reconcile_release', releaseId }, async () => {
      const release = this.store.v3.mustRelease(releaseId);
      const task = this.store.mustTask(release.task_id);
      const { result, observation, release: updated } = await this.releases.reconcile({ task, release });
      const runId = this.store.listRuns(task.id).find((item) => item.ended_at === null)?.id ?? task.id;
      this.store.event({ taskId: task.id, runId, type: 'release.reconciled',
        payload: { summary: `发布核对结果：${result}`, releaseId, result } });
      if (result === 'conflict' && !['failed', 'done', 'cancelled'].includes(task.state)) {
        const next = transitionTask(task.state, task.wait_reason, 'publish_conflict', task.autonomy_policy);
        this.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason });
        this.store.event({ taskId: task.id, runId, type: 'release.conflict',
          payload: { summary: '流水线运行的提交与批准的提交不一致', releaseId, observationSha: shortShaOf(observation.sha ?? '') } });
      }
      return { status: 200, body: { release: releaseView(updated, this.store.v3.getDeployTarget(release.target_id) ?? null), result } };
    });
  }

  /**
   * 回看（技术方案 7.4 第 5 条）：至少一条成功的观察才算正常；否则记录只能是
   * `anomaly` 并转“等你处理”。回看不改变已发布的提交，也不调用回滚。
   */
  async watchRelease(releaseId: string, body: { observationIds: string[]; note?: string }, key: string | undefined) {
    return this.idempotent(key, { op: 'watch_release', releaseId, ...body }, async () => {
      const release = this.store.v3.mustRelease(releaseId);
      const task = this.store.mustTask(release.task_id);
      const { release: updated, outcome, missingSystemIds } = this.releases.watch({
        task, release, observationIds: body.observationIds, ...(body.note === undefined ? {} : { note: body.note }),
      });
      const runId = this.store.listRuns(task.id).find((item) => item.ended_at === null)?.id ?? task.id;
      if (outcome === 'ok') {
        this.store.event({ taskId: task.id, runId, type: 'release.watched',
          payload: { summary: '发布后回看正常', releaseId, observationIds: body.observationIds.length } });
      } else {
        this.store.openHuman(task.id, 'publish', { title: '发布后回看没有成功的观察', releaseId, missingSystemIds });
        this.store.event({ taskId: task.id, runId, type: 'release.anomaly',
          payload: { summary: '没有一条成功的回看观察，发布记录记为异常', releaseId, missingSystemIds } });
      }
      return { status: 200, body: { release: releaseView(updated, this.store.v3.getDeployTarget(release.target_id) ?? null), outcome, missingSystemIds } };
    });
  }

  /** 发布记录提交（`starmate_finish(release_record)`）：平台核对目标、提交与回看观察后才落记录。 */
  private finishRelease(task: TaskRow, record: ReleaseRecord, runId: string, nodeId: string): void {
    if (task.work_kind !== 'release') throw new RdError(ErrorCodes.unauthorized_action, '只有发布类工作项可以提交发布记录');
    const accepted = this.releases.acceptRecord({ task, record });
    this.store.putArtifact({ taskId: task.id, deliveryVersion: task.delivery_version || 1, kind: 'release_record', path: '', sha256: '',
      baseSha: task.base_sha!, data: accepted.record });
    this.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
    this.store.event({ taskId: task.id, runId, type: 'release.recorded',
      payload: { summary: accepted.record.outcome === 'ok' ? '发布记录已提交' : '发布记录记为异常，等你处理', releaseId: accepted.release.id } });
    if (accepted.record.outcome === 'ok') {
      const done = transitionTask('review', 'review', 'mark_done', task.autonomy_policy);
      this.store.systemPatch(task.id, { state: done.state, wait_reason: done.waitReason });
      this.store.releaseSlot(task.id);
      this.store.event({ taskId: task.id, runId, type: 'task.updated', payload: { summary: '发布工作项已完成' } });
      return;
    }
    // 回看没有成功的观察：记录只能是异常并转“等你处理”，不能写成正常完成。
    const waiting = transitionTask(task.state, task.wait_reason, 'publish_unknown', task.autonomy_policy);
    this.store.systemPatch(task.id, { state: waiting.state, wait_reason: waiting.waitReason });
    this.store.releaseSlot(task.id);
    this.store.openHuman(task.id, 'publish', { title: '发布后回看没有成功的观察', releaseId: accepted.release.id });
    this.store.event({ taskId: task.id, runId, type: 'request.opened', payload: { type: 'publish', summary: '发布后回看没有成功的观察' } });
  }

  private memoryText(text: string, max = 500): string {
    const sanitized = sanitizeEvidenceText(text.trim(), { maxBytes: max * 4, paths: [this.workspace.dataDir] }).text.trim().slice(0, max);
    if (!sanitized) throw new RdError(ErrorCodes.validation, '内容不能为空');
    return sanitized;
  }

  private assertMemoryScope(scope: MemoryScope, scopeRef: string | null): void {
    if (scope === 'global' && scopeRef !== null) throw new RdError(ErrorCodes.validation, '全局记忆不需要范围');
    if (scope !== 'global' && !scopeRef) throw new RdError(ErrorCodes.validation, '请选择范围');
    if (scope === 'project' && scopeRef) this.store.mustProject(scopeRef);
    if (scope === 'employee' && scopeRef) this.store.mustEmployee(scopeRef);
  }

  listMemories(filter: { scope?: string; scopeRef?: string; state?: string; q?: string } = {}) {
    return { memories: this.store.knowledge.memories().filter((row) =>
      (!filter.scope || row.scope === filter.scope) && (!filter.scopeRef || row.scope_ref === filter.scopeRef) &&
      (!filter.state || row.state === filter.state) && (!filter.q || row.text.toLowerCase().includes(filter.q.toLowerCase())))
      .map((row) => this.store.knowledge.memoryJson(row)) };
  }

  private knowledgeView(taskId: string) {
    const stored = this.store.knowledgeSnapshots.forTask(taskId);
    if (!stored) return null;
    const { status, provider, knowledgeBaseId, queryHash, hits, reason, snapshotHash, createdAt } = stored.snapshot;
    return { snapshotId: stored.id, status, provider, knowledgeBaseId, queryHash, hits,
      ...(reason ? { reason } : {}), snapshotHash, createdAt };
  }

  private knowledgeHits(task: TaskRow): KnowledgeHit[] {
    const stored = this.store.knowledgeSnapshots.forTask(task.id);
    if (!stored || stored.snapshot.status !== 'ready') return [];
    const binding = projectKnowledge(this.store.mustProject(task.project_id).settings_json);
    if (!knowledgeBindingAllowsSnapshot(stored.snapshot, binding)) {
      throw new RdError(ErrorCodes.conflict, '知识库绑定已变更，请新开会话');
    }
    return stored.snapshot.hits;
  }

  getMemory(id: string) {
    const row = this.store.knowledge.mustMemory(id);
    return { memory: this.store.knowledge.memoryJson(row), revisions: this.store.knowledge.revisions(id),
      uses: this.store.knowledge.uses(id), events: this.store.knowledge.events(id) };
  }

  createMemory(body: CreateMemoryBody, key?: string) {
    return this.idempotent(key, { op: 'memory.create', ...body }, async () => {
      const hash = requestHash(body); const old = this.store.knowledge.memoryByRequest(body.requestId);
      if (old) {
        if (old.request_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同记忆');
        return { status: 200, body: this.getMemory(old.id) };
      }
      this.assertMemoryScope(body.scope, body.scopeRef ?? null);
      const row = this.store.atomic(() => {
        const created = this.store.knowledge.createMemory({ scope: body.scope, scopeRef: body.scopeRef ?? null,
          text: this.memoryText(body.text), state: 'active', sourceKind: 'manual', requestId: body.requestId, requestHash: hash });
        this.store.audit('memory.create', '创建记忆', {}); return created;
      });
      return { status: 201, body: this.getMemory(row.id) };
    });
  }

  correctMemory(id: string, body: CorrectMemoryBody, key?: string) {
    return this.idempotent(key, { op: 'memory.correct', id, ...body }, async () => {
      const row = this.store.knowledge.mustMemory(id);
      if (row.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '记忆已变化');
      const scope = body.scope ?? row.scope;
      const scopeRef = body.scopeRef === undefined ? (scope === 'global' ? null : row.scope_ref) : body.scopeRef;
      this.assertMemoryScope(scope, scopeRef);
      this.store.atomic(() => { this.store.knowledge.revise(row, { text: this.memoryText(body.text), scope, scopeRef });
        this.store.audit('memory.correct', '纠正记忆', {}); });
      return { status: 200, body: this.getMemory(id) };
    });
  }

  private remember(task: TaskRow, runId: string, text: string, scope: 'project' | 'employee', callId: string) {
    this.assertEpoch(task.id, task.lease_epoch);
    const key = `${runId}:${callId}`;
    return this.store.atomic(() => {
      const previous = this.store.knowledge.rememberCall(key);
      if (previous) return { accepted: true, memoryId: previous };
      if (this.store.knowledge.rememberCount(runId) >= 3) throw new RdError(ErrorCodes.unauthorized_action, '每个运行最多记住三条');
      const value = this.memoryText(text);
      const project = this.store.mustProject(task.project_id);
      const state = initialMemoryState(JSON.parse(project.settings_json) as { memory?: { requireConfirm?: boolean } });
      const created = this.store.knowledge.createMemory({ scope, scopeRef: scope === 'project' ? task.project_id : task.employee_id,
        text: value, state, sourceKind: 'session_summary', sessionId: task.id });
      this.store.knowledge.recordRemember(key, runId, created.id);
      this.store.event({ taskId: task.id, runId, type: 'memory.remembered',
        payload: { memoryId: created.id, summary: state === 'active' ? `已记住：${value}` : '已记录待确认的项目约定' } });
      return { accepted: true, memoryId: created.id };
    });
  }

  private rememberReview(task: TaskRow, text: string): void {
    const value = this.memoryText(text);
    const settings = JSON.parse(this.store.mustProject(task.project_id).settings_json) as { memory?: { requireConfirm?: boolean } };
    const state = initialMemoryState(settings);
    const created = this.store.knowledge.createMemory({ scope: 'project', scopeRef: task.project_id, text: value,
      state, sourceKind: 'review_comment', sessionId: task.id, quote: value });
    this.store.event({ taskId: task.id, runId: this.store.listRuns(task.id).at(-1)?.id ?? null, type: 'memory.remembered',
      payload: { memoryId: created.id, summary: state === 'active' ? `已记住：${value}` : '已记录待确认的项目约定' } });
  }

  private async canRemember(task: TaskRow): Promise<boolean> {
    if (task.autonomy_policy !== 'v2_publish') return false;
    if (!task.runtime_binding_json) throw new RdError(ErrorCodes.conflict, '会话工程师配置缺失');
    const binding = JSON.parse(task.runtime_binding_json) as RuntimeBinding;
    const configuration = await loadEmployeeConfiguration(binding.bundlePath);
    if (configuration.manifest.bundleHash !== binding.bundleHash || configuration.manifest.employeeId !== task.employee_id ||
      configuration.manifest.revisionId !== binding.revisionId) throw new RdError(ErrorCodes.conflict, '会话工程师配置不匹配');
    return configuration.template.toolCeiling.includes('starmate_remember');
  }

  async changeMemory(id: string, body: { expectedVersion: number; purge?: boolean }, event: 'forget' | 'restore' | 'confirm', key?: string) {
    return this.idempotent<ReturnType<ControlPlane['getMemory']> | { status: 'purge_pending'; affectedSessions: Array<{ id: string; publicNumber: string }> }>(key, { op: `memory.${event}`, id, ...body }, async () => {
      const row = this.store.knowledge.mustMemory(id);
      if (row.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '记忆已变化');
      if (event === 'forget' && body.purge) {
        if (row.state === 'purged' || row.purge_pending) throw new RdError(ErrorCodes.conflict, '记忆已清除或正在清除');
        const affected = this.store.knowledge.tasksUsing(id).map((item) => this.store.mustTask(item.id));
        const live = affected.filter((task) => ['understanding', 'running', 'verifying'].includes(task.state) ||
          this.store.executions.forSession(task.id).some((handle) => !canStartReplacementExecution(handle.state)));
        if (live.length) {
          this.store.atomic(() => {
            this.store.knowledge.changeMemory(row, 'purge', true);
            for (const task of live.filter((item) => ['understanding', 'running', 'verifying'].includes(item.state))) {
              this.store.bumpEpoch(task.id); this.store.systemPatch(task.id, { stopping: 1 }); this.controllers.get(task.id)?.abort();
            }
          });
          const roots = [...new Set(live.map((task) => task.root_task_id ?? task.id))];
          for (const root of roots) {
            const task = this.store.mustTask(root);
            if (['queued', 'understanding', 'running', 'verifying', 'waiting'].includes(task.state) &&
              (task.state !== 'waiting' || ['gate', 'question'].includes(task.wait_reason ?? ''))) {
              await this.stop(root, { expectedVersion: task.version, intent: 'pause' }, `purge-${randomUUID()}`);
            }
          }
          return { status: 202, body: { status: 'purge_pending', affectedSessions: affected.map((task) => ({ id: task.id, publicNumber: task.public_number })) } };
        }
        this.finalizeMemoryPurge(row);
        await this.memorySync.deleteMemory(id, row.scope, row.scope_ref);
        return { status: 200, body: this.getMemory(id) };
      }
      this.store.atomic(() => { this.store.knowledge.changeMemory(row, event); this.store.audit(`memory.${event}`, '更新记忆', {}); });
      const updated = this.store.knowledge.mustMemory(id);
      if (event === 'confirm' || event === 'restore') await this.memorySync.saveConfirmed(this.store.knowledge.memoryJson(updated));
      if (event === 'forget') await this.memorySync.deleteMemory(id, updated.scope, updated.scope_ref);
      return { status: 200, body: this.getMemory(id) };
    });
  }

  private finalizeMemoryPurge(row: MemoryRow): void {
    const client = this.remoteRunner.client instanceof FakeRemoteClient ? this.remoteRunner.client : new FakeRemoteClient(this.workspace.dataDir);
    for (const request of this.store.knowledge.requestsUsing(row.id)) {
      if (!canStartReplacementExecution(request.state as Parameters<typeof canStartReplacementExecution>[0])) throw new RdError(ErrorCodes.conflict, '执行尚未确认停止');
      if (request.remote_ref?.startsWith('sim_')) client.redactMemory(request.remote_ref, row.id);
    }
    for (const call of this.store.knowledge.rememberedExecutions(row.id)) {
      if (call.remote_ref.startsWith('sim_')) client.redactRemember(call.remote_ref, call.request_key.slice(call.run_id.length + 1));
    }
    this.store.atomic(() => { this.store.knowledge.finalizePurge(row); this.store.audit('memory.purge', '清除记忆原文', {}); });
  }

  async finalizeMemoryPurges(): Promise<void> {
    for (const row of this.store.knowledge.pending()) {
      const tasks = this.store.knowledge.tasksUsing(row.id).map((item) => this.store.mustTask(item.id));
      if (tasks.some((task) => this.store.executions.forSession(task.id).some((handle) => !canStartReplacementExecution(handle.state)))) continue;
      this.finalizeMemoryPurge(row);
    }
  }

  exportMemories(filter: { scope?: string; scopeRef?: string; format?: string }) {
    const items = this.listMemories(filter).memories.filter((item) => item.state !== 'purged');
    if (filter.format === 'md') return { contentType: 'text/markdown; charset=utf-8', content: memoryToMarkdown(items) };
    if (filter.format && filter.format !== 'json') throw new RdError(ErrorCodes.validation, '导出格式无效');
    const scope = filter.scope && ['global', 'project', 'employee'].includes(filter.scope) ? filter.scope as MemoryScope : undefined;
    return { contentType: 'application/json; charset=utf-8', content: JSON.stringify({ schemaVersion: 1, exportedAt: new Date().toISOString(),
      ...(scope ? { scope } : {}), items }, null, 2) };
  }

  listSkillCatalog() {
    return { skills: this.skillCatalog.list().map(({ package: _pkg, ...item }) => item) };
  }
  listInstalledSkills() {
    return { skills: this.store.knowledge.installed().map((item) => ({ id: item.id, skillId: item.skill_id, version: item.version,
      contentHash: item.content_hash, scope: item.scope, scopeRef: item.scope_ref, source: item.source, installedAt: item.installed_at })) };
  }
  listLocalSkills() {
    return { skills: this.store.knowledge.localSkills().map((row) => ({ id: row.id, skillId: row.skill_id, version: row.version,
      title: row.title, summary: row.summary, category: row.category, content: row.content, contentHash: row.content_hash,
      sourceSessionId: row.source_session_id, state: row.state, createdAt: row.created_at, updatedAt: row.updated_at, versionNo: row.version_no })) };
  }
  async installSkill(body: InstallSkillBody, key?: string) {
    return this.idempotent(key, { op: 'skill.install', ...body }, async () => {
      const hash = requestHash(body); const previous = this.store.knowledge.installByRequest(body.requestId);
      if (previous) {
        if (previous.request_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同安装');
        return { status: 200, body: { install: this.listInstalledSkills().skills.find((item) => item.id === previous.id) ?? null } };
      }
      if (body.scope === 'global' && body.scopeRef) throw new RdError(ErrorCodes.validation, '全局安装不需要范围');
      if (body.scope === 'project' && body.scopeRef) this.store.mustProject(body.scopeRef);
      if (body.scope === 'engineer_config' && !Object.hasOwn(TEMPLATE_ROOTS, body.scopeRef ?? '')) throw new RdError(ErrorCodes.not_found, '岗位模板不存在');
      const local = this.store.knowledge.localSkillVersion(body.skillId, body.version);
      const installed = local
        ? this.skillCatalog.installLocal({ skillId: local.skill_id, version: local.version, content: local.content, contentHash: local.content_hash })
        : this.skillCatalog.installCatalog(body.skillId, body.version);
      const row = this.store.atomic(() => {
        const created = this.store.knowledge.insertInstall({ skillId: body.skillId, version: body.version,
          contentHash: installed.manifest.contentHash!, scope: body.scope, scopeRef: body.scopeRef ?? null, source: installed.source,
          requestId: body.requestId, requestHash: hash });
        this.store.audit('skill.install', '安装技能', {}); return created;
      });
      return { status: 201, body: { install: this.listInstalledSkills().skills.find((item) => item.id === row.id) ?? null } };
    });
  }
  async removeSkill(id: string, key?: string) {
    return this.idempotent(key, { op: 'skill.remove', id }, async () => {
      this.store.atomic(() => { this.store.knowledge.removeInstall(id); this.store.audit('skill.remove', '移除技能', {}); });
      return { status: 200, body: { removed: true } };
    });
  }
  async packageSkill(ref: string, key?: string) {
    return this.idempotent(key, { op: 'skill.package', ref }, async () => {
      const task = this.store.mustTaskByRef(ref);
      if (task.autonomy_policy !== 'v2_publish' || !['review', 'done'].includes(task.state) || !task.delivery_version || !task.plan_version_id) {
        throw new RdError(ErrorCodes.conflict, '只有已交付的 v2 会话可以打包技能');
      }
      const plan = this.store.mustPlan(task.plan_version_id);
      const stages = JSON.parse(plan.stages_json) as Array<{ name: string; detail: string }>;
      const acceptance = JSON.parse(plan.acceptance_json) as string[];
      const title = this.memoryText(task.title, 120);
      const summary = this.memoryText(task.goal, 300);
      const content = this.memoryText(`# ${title}\n\n${summary}\n\n## 方法\n${stages.map((stage) => `- ${stage.name}: ${stage.detail}`).join('\n')}\n\n## 检查\n${acceptance.map((item) => `- ${item}`).join('\n')}`, 8000);
      const contentHash = skillContentHash([{ relativePath: 'SKILL.md', sha256: sha256(content) }]);
      const row = this.store.atomic(() => {
        const created = this.store.knowledge.insertLocal({ skillId: `local-${randomUUID()}`, version: '1.0.0',
          title, summary, category: 'other', content, contentHash, sourceSessionId: task.id });
        this.store.audit('skill.package', '创建本地技能草稿', { taskId: task.id }); return created;
      });
      return { status: 201, body: { skill: this.listLocalSkills().skills.find((item) => item.id === row.id) } };
    });
  }
  async editLocalSkill(id: string, body: { expectedVersion: number; title: string; summary: string; content: string }, key?: string) {
    return this.idempotent(key, { op: 'skill.edit', id, ...body }, async () => {
      const row = this.store.knowledge.localSkill(id);
      if (!row) throw new RdError(ErrorCodes.not_found, '技能草稿不存在');
      if (row.version_no !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '草稿已变化');
      const content = this.memoryText(body.content, 8000);
      this.store.atomic(() => { this.store.knowledge.editLocal(row, { title: this.memoryText(body.title, 120),
        summary: this.memoryText(body.summary, 300), content, contentHash: skillContentHash([{ relativePath: 'SKILL.md', sha256: sha256(content) }]) });
        this.store.audit('skill.edit', '编辑本地技能草稿', {}); });
      return { status: 200, body: { skill: this.listLocalSkills().skills.find((item) => item.id === id) } };
    });
  }
  async activateLocalSkill(id: string, body: { expectedVersion: number }, key?: string) {
    return this.idempotent(key, { op: 'skill.activate', id, ...body }, async () => {
      const row = this.store.knowledge.localSkill(id);
      if (!row) throw new RdError(ErrorCodes.not_found, '技能草稿不存在');
      if (row.version_no !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '草稿已变化');
      this.store.atomic(() => { this.store.knowledge.activateLocal(row); this.store.audit('skill.activate', '确认本地技能', {}); });
      return { status: 200, body: { skill: this.listLocalSkills().skills.find((item) => item.id === id) } };
    });
  }

  async updateGatePolicy(policy: GatePolicy, key: string | undefined) {
    return this.idempotent(key, { op: 'gate_policy.update', policy }, async () => {
      const previous = currentGatePolicy(this.store);
      const validation = validatePolicyTightening(previous, policy);
      if (!validation.ok) throw new RdError(ErrorCodes.validation, '闸门策略不能放宽', { issues: validation.issues });
      this.store.atomic(() => {
        this.store.setSetting('gate_policy', policy);
        if (policy.rules.find((rule) => rule.id === 'first_coding_trigger')?.level === 'forbid') {
          for (const trigger of this.store.automation.triggers().filter((item) => item.state === 'enabled' && item.task_kind === 'coding')) {
            this.store.automation.patchTrigger(trigger.id, trigger.version, { state: transitionTrigger(trigger.state, 'pause'),
              state_reason: 'policy_forbidden', approved_version: trigger.approved_version === trigger.version ? trigger.version + 1 : trigger.approved_version });
            this.store.automation.triggerEvent(trigger.id, 'trigger.policy_paused', { reason: 'policy_forbidden' });
            this.store.audit('trigger.policy_pause', '闸门策略禁止自动改代码', { employeeId: trigger.employee_id });
          }
        }
        this.store.audit('gate_policy.update', '更新闸门策略', {});
      });
      if (canonicalJson(previous) !== canonicalJson(policy)) {
        const roots = [...new Set(this.store.executions.unsettled().filter((handle) => handle.runner_kind === 'cloud')
          .map((handle) => {
            const task = this.store.mustTask(handle.session_id);
            return task.root_task_id ?? task.id;
          }))];
        for (const root of roots) this.fenceTreeRoot(root);
        for (const root of roots) {
          const task = this.store.mustTask(root);
          if (['queued', 'understanding', 'running', 'verifying', 'waiting'].includes(task.state) &&
            (task.state !== 'waiting' || task.wait_reason === 'gate' || task.wait_reason === 'question')) {
            await this.stop(task.id, { expectedVersion: task.version, intent: 'pause' }, `policy-tighten-${randomUUID()}`);
          }
        }
      }
      return { status: 200, body: policy };
    });
  }

  async decideGate(ref: string, gateId: string, body: GateDecisionBody, key: string | undefined, via: 'web' | 'im_wps' = 'web') {
    return this.idempotent(key, { op: 'gate.decide', ref, gateId, ...body, via }, async () => {
      const result = this.store.atomic(() => this.applyWorkflowGate(ref, gateId, body, via));
      if (result.stopped) this.onSessionSettled(result.taskId);
      else await this.dispatch(result.taskId, result.epoch);
      return { status: 200, body: this.getSession(result.taskId) };
    });
  }

  applyP1Gate(db: Db, input: Readonly<P1GateTransitionInput>): number {
    if (db !== this.store.database || !db.raw.isTransaction) throw new Error('p1_gate_transaction_required');
    const result = this.applyWorkflowGate(input.taskId, input.gateId, input.request, 'web', input);
    const task = this.store.mustTask(input.taskId);
    if (!result.stopped) {
      const runId = this.store.openRun(task.id).id;
      const lastAttempt = db.get<{ id: number }>('SELECT COALESCE(MAX(rowid),0) AS id FROM attempts WHERE run_id=?', runId)!.id;
      this.store.event({ taskId: task.id, runId, type: 'p1.gate.resume',
        payload: { gateId: input.gateId, version: task.version, epoch: task.lease_epoch, lastAttempt } });
    }
    return task.version;
  }

  async wakeP1Gate(taskId: string, version: number, epoch: number): Promise<void> {
    const task = this.store.mustTask(taskId);
    if (this.shuttingDown || this.drives.has(taskId) || task.stopping || task.version !== version ||
      task.lease_epoch !== epoch || !['running', 'verifying'].includes(task.state) || this.killSwitch() ||
      this.store.mustEmployee(task.employee_id).state !== 'ready') return;
    this.assertEpoch(taskId, epoch);
    await this.dispatch(taskId, epoch);
  }

  private applyWorkflowGate(ref: string, gateId: string, body: GateDecisionBody, via: 'web' | 'im_wps', p1?: Readonly<P1GateTransitionInput>) {
    if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能批准');
    const task = this.store.mustTaskByRef(ref);
    this.assertVersion(task, body.expectedVersion);
    this.assertCurrentTaskAuthorization(task);
    if (this.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能继续任务');
    if (runOpenFor('gate_decision').newRun) throw new RdError(ErrorCodes.conflict, '闸门决定不能新开 Run');
    const gate = this.store.mustGate(gateId);
    if (task.state !== 'waiting' || task.wait_reason !== 'gate' || gate.state !== (p1?.state ?? 'pending') || gate.session_id !== task.id || gate.epoch !== task.lease_epoch) throw new RdError(ErrorCodes.conflict, '闸门已失效');
    const plan = this.currentPlan(task);
    if (gate.plan_hash !== plan.plan_hash) throw new RdError(ErrorCodes.conflict, '闸门计划已失效');
    const run = this.store.openRun(task.id);
    const action = GateAction.parse(JSON.parse(gate.action_json));
    const summary = JSON.parse(gate.summary_json) as { ruleIds: GateRuleId[]; phase?: 'execute' | 'verify' };
    const ruleIds = summary.ruleIds;
    // A child may extend its budget only within the parent's remaining share; otherwise treat the request as rejected.
    let budgetCapReason: string | null = null;
    if (body.decision !== 'reject' && action.kind === 'budget') {
      if (action.dimension === 'retries') throw new RdError(ErrorCodes.validation, '重试次数预算不支持追加');
      if (task.parent_task_id) {
        const parentBudget = budgetOf(this.store.mustTask(task.parent_task_id));
        const remaining = action.dimension === 'wall_ms'
          ? Math.max(0, parentBudget.maxWallMs - parentBudget.spentMs)
          : Math.max(0, (parentBudget.maxModelCostMilli ?? 0) - (parentBudget.spentModelCostMilli ?? 0));
        const budget = budgetOf(task);
        const base = action.dimension === 'wall_ms'
          ? budget.baseWallMs ?? budget.maxWallMs
          : budget.baseModelCostMilli ?? budget.maxModelCostMilli ?? 0;
        // Cumulative extensions, not just this approval, must stay within the parent's remaining share.
        const cumulative = Math.max(0, action.limit - base);
        if (cumulative > remaining) budgetCapReason = '子会话追加预算不能超过父会话剩余份额';
      }
    }
    const approved = body.decision !== 'reject' && !budgetCapReason;
    const effectiveDecision = body.decision !== 'reject' && budgetCapReason ? 'reject' as const : body.decision;
    const decisionNote = budgetCapReason ? (body.note ?? budgetCapReason) : body.note;
    if (p1 && budgetCapReason) throw new RdError(ErrorCodes.validation, budgetCapReason);
    if (!p1) this.store.decideGate(gate.id, transitionGate(gate.state, effectiveDecision), decisionNote, via);
    this.store.resolveHuman(task.id, 'gate');
    let planId = plan.id;
    let budgetJson: string | null = null;
    if (approved && action.kind === 'budget') {
      const budget = budgetOf(task);
      const nextBudget = { ...budget, budgetExtensions: (budget.budgetExtensions ?? 0) + 1 };
      if (action.dimension === 'wall_ms') nextBudget.maxWallMs = action.limit;
      else nextBudget.maxModelCostMilli = action.limit;
      budgetJson = JSON.stringify(nextBudget);
    }
    if (approved && ruleIds.includes('out_of_scope')) {
      if (action.kind !== 'write_paths' && action.kind !== 'delete_paths') throw new RdError(ErrorCodes.validation, '闸门不含路径');
      const allowedPaths = [...new Set([...(JSON.parse(plan.allowed_paths_json) as string[]), ...action.paths])];
      if (task.parent_task_id) {
        const scope = JSON.parse(task.child_scope_json ?? '[]') as string[];
        if (allowedPaths.some((path) => !pathWithin(path.endsWith('/**') ? path.slice(0, -3) : path, scope))) {
          throw new RdError(ErrorCodes.unauthorized_action, '子会话不能扩大分配范围');
        }
      }
      const draft = { goal: plan.goal, context: JSON.parse(plan.context_json) as unknown,
        stages: JSON.parse(plan.stages_json) as unknown, acceptance: JSON.parse(plan.acceptance_json) as unknown,
        acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as unknown, allowedPaths,
        forbidden: JSON.parse(plan.forbidden_json) as unknown, delivery: plan.delivery,
        children: (JSON.parse(plan.extras_json) as { children?: ChildSessionRequest[] }).children ?? [] };
      const hash = planHash(draft);
      const oldAuthorization = AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json ?? 'null'));
      const authorization = AuthorizationSnapshot.parse({ ...oldAuthorization, planHash: hash, allowedPaths,
        approvedGateIds: [...new Set([...oldAuthorization.approvedGateIds, gate.id])] });
      const revised = this.store.insertPlan({ taskId: task.id, ...draft, planHash: hash, status: 'published',
        authorization, extras: JSON.parse(plan.extras_json) as unknown });
      planId = revised.id;
      this.store.supersedeGates(task.id);
      this.store.event({ taskId: task.id, runId: run.id, type: 'plan.revised',
        payload: { fromPlanId: plan.id, toPlanId: revised.id, planHash: hash, reason: 'gate_approved', gateId: gate.id } });
    }
    if (body.note) this.store.addInput(task.id, approved ? 'note' : 'gate_rejected', body.note);
    if (action.kind === 'budget' && !approved) {
      const stopped = transitionTask(task.state, task.wait_reason, 'budget_stop', task.autonomy_policy);
      const reason = budgetCapReason ?? '预算追加被拒绝';
      this.store.patchTask(task.id, task.version, { state: stopped.state, wait_reason: stopped.waitReason,
        failure_json: JSON.stringify({ code: 'budget_exhausted', message: reason, retryable: false, recoveryAction: 'new_session', checkpoint: task.checkpoint }) });
      this.store.patchRun(run.id, { status: 'failed', ended_at: new Date().toISOString(), end_reason: 'budget_exhausted' });
      this.store.releaseSlot(task.id);
      this.store.event({ taskId: task.id, runId: run.id, type: 'budget.rejected', payload: {
        dimension: action.dimension, reason, summary: budgetCapReason ?? '预算追加被拒绝' } });
      this.store.event({ taskId: task.id, runId: run.id, type: 'task.updated', payload: { summary: reason, code: 'budget_exhausted' } });
      this.store.audit('gate.budget_stop', '拒绝预算追加，任务结束', { taskId: task.id });
      return { taskId: task.id, epoch: task.lease_epoch, stopped: true };
    }
    const next = transitionTask(task.state, task.wait_reason, approved ? 'gate_approve' : 'gate_reject', task.autonomy_policy);
    this.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, plan_version_id: planId,
      ...(budgetJson ? { budget_json: budgetJson } : {}) });
    if (budgetJson) {
      this.store.event({ taskId: task.id, runId: run.id, type: 'budget.extended', payload: {
        dimension: action.kind === 'budget' ? action.dimension : null,
        limit: action.kind === 'budget' ? action.limit : null, summary: '已追加预算' } });
    }
    this.store.patchRun(run.id, { status: 'running', ended_at: null });
    const verify = approved && (summary.phase === 'verify' || (summary.phase === undefined && action.kind === 'push'));
    // Resume the node that was suspended, so budget gates opened during understand/prepare continue correctly.
    const resumeNode = verify ? 'verify'
      : task.checkpoint === 'understand' ? 'understand'
        : task.checkpoint === 'prepare' ? 'prepare_workspace' : 'execute';
    this.store.patchNode(this.store.nodeByType(task.id, resumeNode).id, { status: 'active', ended_at: null });
    if (verify) {
      const verifying = transitionTask('running', null, 'start_verify', task.autonomy_policy);
      this.store.systemPatch(task.id, { state: verifying.state, wait_reason: verifying.waitReason });
    }
    this.store.event({ taskId: task.id, runId: run.id, type: 'gate.decided', payload: { gateId, decision: effectiveDecision, summary: '已处理闸门' } });
    if (!p1) this.store.audit('gate.decide', '处理闸门', { taskId: task.id });
    return { taskId: task.id, epoch: task.lease_epoch, stopped: false };
  }

  pending(projectIds?: readonly string[]) {
    const items = this.store.pending(projectIds).map((row) => {
      const payload = JSON.parse(row.payload_json) as { title?: string };
      const wait = Math.max(0, Math.round((Date.now() - Date.parse(row.created_at)) / 60000));
      return {
        id: row.id,
        taskId: row.task_id,
        publicNumber: row.public_number,
        type: row.type,
        title: payload.title ?? row.title,
        waitMinutes: wait,
      };
    });
    return { items, count: items.length };
  }

  /** Persist the answer and continue the same run. Dispatch happens only after commit. */
  applyP1Answer(task: TaskRow, answers: AnswersBody['answers'], assumed: boolean, now: Date): void {
    this.assertEpoch(task.id, task.lease_epoch);
    this.applyAnswer(task, answers, assumed, now);
  }

  private applyAnswer(task: TaskRow, answers: AnswersBody['answers'], assumed: boolean, now: Date) {
    if (task.stopping || task.state !== 'waiting' || task.wait_reason !== 'question') {
      throw new RdError(ErrorCodes.illegal_transition, '当前不是在等澄清');
    }
    if (runOpenFor('answer').newRun) throw new RdError(ErrorCodes.conflict, '回答问题不能新开 Run');
    const human = this.store.openHumanOf(task.id, 'question');
    const questions = human ? (JSON.parse(human.payload_json) as { questions: StoredQuestion[] }).questions : [];
    if (!questions.length) throw new RdError(ErrorCodes.validation, '当前没有待回答的问题');
    const { confirmsAssumptions } = validateQuestionAnswers(questions, answers);
    const assumptions = assumed ? questions.map((question) => {
      const answer = answers.find((item) => item.questionId === question.id);
      const option = answer && 'optionId' in answer && !question.noAssume
        ? question.options.find((item) => item.id === answer.optionId && item.recommended) : undefined;
      if (!option) throw new RdError(ErrorCodes.validation, '超时只能使用允许假设的推荐选项');
      return { questionId: question.id, prompt: question.prompt, optionId: option.id, label: option.label };
    }) : undefined;

    const run = this.store.openRun(task.id);
    this.store.saveAnswers(task.id, answers, assumed);
    this.store.resolveHuman(task.id, 'question');
    const next = transitionTask(task.state, task.wait_reason, assumed ? 'question_timeout' : 'resume_understand', task.autonomy_policy);
    this.store.patchNode(this.store.nodeByType(task.id, 'understand').id, { status: 'active', ended_at: null, started_at: now.toISOString() });
    this.store.patchRun(run.id, { status: 'running', ended_at: null });
    const updated = this.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason,
      ...(assumed ? { read_only_reason: 'question_timeout' } : confirmsAssumptions && task.read_only_reason === 'question_timeout' ? { read_only_reason: null } : {}) });
    const summary = assumed ? '超时后按推荐选项作只读假设'
      : answerSummary(answers, '已收到澄清，继续整理计划');
    if (assumptions) {
      this.store.event({ taskId: task.id, runId: run.id, type: 'question.assumed', payload: { summary, assumptions } });
    } else {
      this.store.event({ taskId: task.id, runId: run.id, type: 'timeline.step', payload: { summary, runId: run.id } });
    }
    return { updated, summary };
  }

  async answer(ref: string, input: AnswersBody, key: string | undefined) {
    const parsed = AnswersBody.safeParse(input);
    if (!parsed.success) throw new RdError(ErrorCodes.validation, '回答格式无效');
    const body = parsed.data;
    return this.idempotent(key, { op: 'answer', ref, ...body }, async () => {
      const task = this.store.atomic(() => {
        const current = this.store.mustTaskByRef(ref);
        this.assertVersion(current, body.expectedVersion);
        this.assertCurrentTaskAuthorization(current);
        const { updated, summary } = this.applyAnswer(current, body.answers, false, new Date());
        this.store.audit('question.answer', summary, { taskId: current.id });
        return updated;
      });
      await this.dispatch(task.id, task.lease_epoch);
      return { status: 200, body: this.project(task.id) };
    });
  }

  async savePlan(ref: string, body: { expectedVersion: number; acceptance?: string[]; acceptanceChecks?: AcceptanceCheck[]; allowedPaths?: string[]; delivery?: DeliveryKind }, key: string | undefined) {
    return this.idempotent(key, { op: 'save_plan', ref, ...body }, async () => {
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      if (!(task.state === 'waiting' && task.wait_reason === 'plan')) {
        throw new RdError(ErrorCodes.illegal_transition, '当前不能修改计划');
      }
      const plan = this.currentPlan(task);
      if (plan.status !== 'draft') throw new RdError(ErrorCodes.conflict, '计划已锁定');
      const acceptance = body.acceptance ?? JSON.parse(plan.acceptance_json) as string[];
      const acceptanceChecks = body.acceptanceChecks ?? JSON.parse(plan.acceptance_checks_json) as AcceptanceCheck[];
      const allowedPaths = body.allowedPaths ?? JSON.parse(plan.allowed_paths_json) as string[];
      const delivery = body.delivery ?? plan.delivery as DeliveryKind;
      this.assertDelivery(task, delivery);
      if (task.task_kind === 'review' && (delivery !== (task.work_kind === 'analysis' ? 'analysis_report'
        : task.work_kind === 'release' ? 'release_record' : 'report') || allowedPaths.length > 0)) throw new RdError(ErrorCodes.unauthorized_action, '只读任务只能交付报告，编码请新建关联任务');
      if (task.task_kind === 'coding' && delivery === 'report') throw new RdError(ErrorCodes.validation, '编码任务不能改为报告任务');
      const mappingProblem = acceptanceMappingProblem(acceptance, acceptanceChecks,
        (this.snapshot(task).commands ?? []).map((command) => command.id));
      if (mappingProblem) throw new RdError(ErrorCodes.validation, mappingProblem);
      const hash = planHash({
        goal: plan.goal,
        context: JSON.parse(plan.context_json) as unknown,
        stages: JSON.parse(plan.stages_json) as unknown,
        acceptance,
        acceptanceChecks,
        allowedPaths,
        forbidden: JSON.parse(plan.forbidden_json) as unknown,
        delivery,
      });
      this.store.updatePlan(plan.id, { acceptance, acceptanceChecks, allowedPaths, delivery, planHash: hash });
      this.store.patchTask(task.id, task.version, { plan_version_id: plan.id });
      const run = this.store.openRun(task.id);
      this.store.event({ taskId: task.id, runId: run.id, type: 'plan.drafted', payload: { planId: plan.id, planHash: hash, summary: '已保存计划草稿' } });
      return { status: 200, body: this.project(task.id) };
    });
  }

  async start(ref: string, body: { expectedVersion: number; planVersionId: string }, key: string | undefined) {
    return this.idempotent(key, { op: 'start', ref, ...body }, async () => {
      if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能开始执行');
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      this.assertCurrentTaskAuthorization(task);
      if (!(task.state === 'waiting' && task.wait_reason === 'plan')) {
        throw new RdError(ErrorCodes.illegal_transition, '当前不能确认计划');
      }
      if (this.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能开始执行');
      const plan = this.currentPlan(task);
      if (plan.id !== body.planVersionId) {
        throw new RdError(ErrorCodes.version_conflict, '计划已变化，请刷新后重试', { currentVersion: task.version });
      }
      this.assertDelivery(task, plan.delivery as DeliveryKind);
      if (runOpenFor('confirm').newRun) throw new RdError(ErrorCodes.conflict, '确认计划不能新开 Run');
      const run = this.store.openRun(task.id);
      this.store.insertApproval({ taskId: task.id, planVersionId: plan.id, planHash: plan.plan_hash });
      this.store.updatePlan(plan.id, { planHash: plan.plan_hash, status: 'confirmed', confirmedAt: new Date().toISOString() });
      this.store.patchNode(this.store.nodeByType(task.id, 'await_plan_approval').id, { status: 'succeeded', ended_at: new Date().toISOString() });
      this.store.patchNode(this.store.nodeByType(task.id, task.workspace_path ? 'execute' : 'prepare_workspace').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
      this.store.resolveHuman(task.id, 'plan');
      const next = transitionTask(task.state, task.wait_reason, 'confirm', task.autonomy_policy);
      this.store.patchRun(run.id, { status: 'running', ended_at: null });
      this.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, plan_version_id: plan.id });
      this.store.event({ taskId: task.id, runId: run.id, type: 'plan.confirmed', payload: { planHash: plan.plan_hash, planVersion: plan.version, runId: run.id, summary: '计划已确认' } });
      this.store.audit('task.confirm', `确认计划 ${plan.plan_hash}`, { taskId: task.id });
      await this.dispatch(task.id, this.store.mustTask(task.id).lease_epoch);
      return { status: 200, body: this.project(task.id) };
    });
  }

  async message(ref: string, body: { expectedVersion: number; text: string; upgrade?: boolean; openRelated?: boolean; forceContinue?: boolean }, key: string | undefined) {
    return this.idempotent(key, { op: 'message', ref, ...body }, async () => {
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      const expand = SCOPE_RE.test(body.text);
      if (body.forceContinue) {
        this.store.audit('task.force_continue_rejected', '真实模式拒绝未经升级的扩范围执行', { taskId: task.id });
        throw new RdError(ErrorCodes.unauthorized_action, '真实模式拒绝在未升级计划时强制扩大范围');
      }
      if (expand && !body.upgrade && !body.openRelated) {
        this.store.addInput(task.id, 'pending_scope', body.text);
        return { status: 200, body: { ...this.project(task.id), requires: 'plan_upgrade' } };
      }
      if (body.openRelated) {
        return { status: 200, body: { ...this.project(task.id), relatedTaskOffer: { suggestedGoal: body.text } } };
      }
      if (body.upgrade || expand) {
        await this.beginScopeUpgrade(task, body.text);
        this.store.addInput(task.id, 'approved_scope', body.text);
        return { status: 200, body: this.project(task.id) };
      }
      this.store.addInput(task.id, 'note', body.text);
      const run = this.store.listRuns(task.id).at(-1);
      this.store.patchTask(task.id, task.version, { stopping: task.stopping });
      this.store.event({ taskId: task.id, runId: run?.id ?? null, type: 'timeline.step', payload: { summary: '已记录补充说明', stage: 'note' } });
      return { status: 200, body: this.project(task.id) };
    });
  }

  async stop(ref: string, body: { expectedVersion: number; intent: 'pause' | 'cancel' }, key: string | undefined) {
    return this.idempotent(key, { op: 'stop', ref, ...body }, async () => {
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      if (!task.parent_task_id) {
        this.fenceTreeRoot(task.id);
        for (const child of this.store.children(task.id).filter((item) => !['done', 'cancelled'].includes(item.state) && !(body.intent === 'pause' && ['failed', 'stopped'].includes(item.state)))) {
          await this.stop(child.id, { expectedVersion: child.version, intent: body.intent }, `tree-stop-${randomUUID()}`);
        }
        // AC-V3-22：已终态的成员子会话不会再次进入 stop，回收其沙箱并等待确认。
        for (const child of this.store.children(task.id)) await this.scheduleSandboxRelease(child.id);
      }
      if (body.intent === 'pause') {
        const next = transitionTask(task.state, task.wait_reason, 'pause', task.autonomy_policy);
        const stoppingEpoch = this.store.bumpEpoch(task.id);
        await this.interrupt(task.id);
        if (this.store.mustTask(task.id).lease_epoch !== stoppingEpoch) return { status: 200, body: this.project(task.id) };
        this.store.stopAttempts(task.id, 'pause');
        this.store.releaseSlot(task.id);
        const run = this.store.openRun(task.id);
        this.store.patchRun(run.id, { status: 'paused', ended_at: null, end_reason: 'pause' });
        // 停止触发沙箱回收；未确认时保持写锁，由调度器重试（技术方案 5.1 / 9.3）。
        await this.scheduleSandboxRelease(task.id);
        const unconfirmed = this.replacementBlocked(this.store.mustTask(task.id));
        this.store.patchTask(task.id, this.store.mustTask(task.id).version, { state: next.state, wait_reason: next.waitReason, stopping: unconfirmed ? 1 : 0 });
        if (!unconfirmed) this.releaseConfirmedTreeLock(this.store.mustTask(task.id));
        if (task.parent_task_id) this.onSessionSettled(task.id);
        this.store.event({ taskId: task.id, runId: run.id, type: 'task.updated', payload: { state: 'stopped', runId: run.id, summary: unconfirmed ? '停止确认中' : '已暂停' } });
        this.store.audit('task.pause', '暂停', { taskId: task.id });
        return { status: 200, body: this.project(task.id) };
      }
      const next = transitionTask(task.state, task.wait_reason, 'cancel', task.autonomy_policy);
      const stoppingEpoch = this.store.bumpEpoch(task.id);
        await this.interrupt(task.id);
        if (this.store.mustTask(task.id).lease_epoch !== stoppingEpoch) return { status: 200, body: this.project(task.id) };
      this.store.stopAttempts(task.id, 'cancel');
      this.store.releaseSlot(task.id);
      const run = this.store.listRuns(task.id).find((item) => item.ended_at === null);
      if (run) this.store.patchRun(run.id, { status: 'cancelled', ended_at: new Date().toISOString(), end_reason: 'cancel' });
      this.store.resolveHuman(task.id);
      for (const node of this.store.nodes(task.id)) {
        if (node.status === 'pending' || node.status === 'active' || node.status === 'waiting') {
          this.store.patchNode(node.id, { status: 'cancelled', ended_at: new Date().toISOString() });
        }
      }
      // 停止触发沙箱回收；未确认时保持写锁，由调度器重试（技术方案 5.1 / 9.3）。
      await this.scheduleSandboxRelease(task.id);
      const unconfirmed = this.replacementBlocked(this.store.mustTask(task.id));
      this.store.patchTask(task.id, this.store.mustTask(task.id).version, { state: next.state, wait_reason: next.waitReason, stopping: unconfirmed ? 1 : 0 });
      if (!unconfirmed) this.releaseConfirmedTreeLock(this.store.mustTask(task.id));
      this.store.audit('task.cancel', '取消', { taskId: task.id });
      if (task.parent_task_id) this.onSessionSettled(task.id);
      return { status: 200, body: this.project(task.id) };
    });
  }

  async resume(ref: string, body: { expectedVersion: number }, key: string | undefined) {
    return this.idempotent(key, { op: 'resume', ref, ...body }, async () => {
      if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能继续');
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      this.assertCurrentTaskAuthorization(task);
      if (task.autonomy_policy === 'v2_publish' && this.replacementBlocked(task)) {
        throw new RdError(ErrorCodes.conflict, '原执行尚未确认停止');
      }
      if (task.autonomy_policy === 'v2_publish' && this.store.knowledge.hasPending(JSON.parse(task.memory_set_json) as FrozenMemory[])) {
        throw new RdError(ErrorCodes.conflict, '记忆清除中，请等待停止确认');
      }
      const event = task.checkpoint === 'understand' ? 'resume_understand' : task.checkpoint === 'verify' ? 'resume_verify' : 'resume';
      const next = transitionTask(task.state, task.wait_reason, event, task.autonomy_policy);
      if (runOpenFor('resume').newRun) throw new RdError(ErrorCodes.conflict, '继续不能新开 Run');
      const employee = this.store.mustEmployee(task.employee_id);
      if (employee.state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能继续任务', { state: employee.state });
      const run = this.store.openRun(task.id);
      this.store.patchRun(run.id, { status: 'running', ended_at: null });
      this.store.resolveHuman(task.id, 'resource');
      this.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, stopping: 0, failure_json: null });
      this.renewAuthorization(this.store.mustTask(task.id), run.id);
      this.store.audit('task.resume', '继续', { taskId: task.id });
      await this.dispatch(task.id, this.store.mustTask(task.id).lease_epoch);
      return { status: 200, body: this.project(task.id) };
    });
  }

  async retry(ref: string, body: { expectedVersion: number }, key: string | undefined) {
    if (this.store.mustTaskByRef(ref).autonomy_policy === 'v2_publish') return this.recoverSession(ref, body, key);
    return this.idempotent(key, { op: 'retry', ref, ...body }, async () => {
      if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能重试');
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      this.assertCurrentTaskAuthorization(task);
      const retryNode = task.checkpoint === 'understand' ? 'understand' : task.checkpoint === 'verify' ? 'verify' : task.checkpoint === 'prepare' || !task.workspace_path ? 'prepare_workspace' : 'execute';
      const next = transitionTask(task.state, task.wait_reason, retryNode === 'understand' ? 'retry_understand' : retryNode === 'verify' ? 'retry_verify' : 'retry', task.autonomy_policy);
      const open = runOpenFor('retry');
      const previous = this.store.listRuns(task.id).at(-1);
      const budget = inheritBudget(budgetOf(task));
      if (budgetExceeded(budget).length) throw new RdError(ErrorCodes.unauthorized_action, '任务累计预算已耗尽，需要新任务授权');
      if (this.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能重试');
      budget.humanRetries += 1;
      const run = this.store.insertRun({ taskId: task.id, parentRunId: previous?.id ?? null, trigger: open.trigger ?? 'retry' });
      this.store.patchNode(this.store.nodeByType(task.id, retryNode).id, { status: 'active', ended_at: null, started_at: new Date().toISOString() });
      this.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason, budget_json: JSON.stringify(budget) });
      this.store.event({ taskId: task.id, runId: run.id, type: 'run.opened', payload: { runId: run.id, parentRunId: previous?.id ?? null, trigger: 'retry', summary: '失败重试' } });
      this.store.audit('task.retry', '重试', { taskId: task.id });
      await this.dispatch(task.id, this.store.mustTask(task.id).lease_epoch);
      return { status: 200, body: this.project(task.id) };
    });
  }

  async setSessionRunner(ref: string, body: SetSessionRunnerBody, key: string | undefined) {
    return this.recoverSession(ref, { expectedVersion: body.expectedVersion, runner: body.runner }, key);
  }

  canRetryP1(task: TaskRow): boolean {
    const failure = task.failure_json ? JSON.parse(task.failure_json) as { code?: string; retryable?: boolean } : undefined;
    return task.autonomy_policy === 'v2_publish' && task.state === 'failed' && !task.stopping &&
      failure?.retryable === true && failure.code !== 'publish_conflict' && failure.code !== 'budget_exhausted' &&
      !this.killSwitch() && this.store.mustEmployee(task.employee_id).state === 'ready' &&
      !budgetExceeded(budgetOf(task)).length && !this.replacementBlocked(task);
  }

  private failedP1Candidate(task: TaskRow, runId: string): { id: string; sha: string } | undefined {
    return this.store.database.get<{ id: string; sha: string }>(`SELECT e.id, e.commit_sha AS sha FROM run_events v
      JOIN evidence e ON e.id=json_extract(v.payload_json,'$.evidenceId') AND e.task_id=v.task_id AND e.commit_sha=json_extract(v.payload_json,'$.sha')
      WHERE v.task_id=? AND v.run_id=? AND v.type='verify.finished' AND e.passed=0 AND e.delivery_version=? AND e.base_sha=?
      ORDER BY v.id DESC LIMIT 1`, task.id, runId, task.delivery_version || 1, task.base_sha);
  }

  private p1RetrySeedSha(task: TaskRow, runId: string): string {
    const db = this.store.database;
    const binding = db.get<{ source_evidence_id: string | null }>(
      "SELECT source_evidence_id FROM p1_task_actions WHERE task_id=? AND run_id=? AND kind='retry'", task.id, runId);
    if (!binding || !task.base_sha) throw new RdError(ErrorCodes.fenced, '缺少本次重试的候选绑定');
    // A further automatic repair in this run continues its own, most recently verified candidate.
    const recent = this.failedP1Candidate(task, runId);
    if (recent) return recent.sha;
    if (binding.source_evidence_id) {
      const source = db.get<{ sha: string }>(`SELECT commit_sha AS sha FROM evidence
        WHERE id=? AND task_id=? AND delivery_version=? AND base_sha=? AND passed=0`,
      binding.source_evidence_id, task.id, task.delivery_version || 1, task.base_sha);
      if (!source) throw new RdError(ErrorCodes.fenced, '重试候选证据不匹配');
      return source.sha;
    }
    if (task.delivery_version < 2) return task.base_sha;
    const rejected = db.get<{ sha: string }>(`SELECT e.commit_sha AS sha FROM reviews r JOIN evidence e
      ON e.id=r.evidence_id AND e.task_id=r.task_id AND e.delivery_version=r.delivery_version
      JOIN artifacts a ON a.evidence_id=e.id AND a.task_id=e.task_id AND a.delivery_version=e.delivery_version
      WHERE r.task_id=? AND r.delivery_version=? AND r.decision='reject' AND e.base_sha=? AND e.passed=1
        AND a.kind='coding_delivery' AND a.sha256=e.commit_sha AND a.base_sha=e.base_sha`,
    task.id, task.delivery_version - 1, task.base_sha);
    if (!rejected) throw new RdError(ErrorCodes.fenced, '重试未找到原退回版本');
    return rejected.sha;
  }

  /** Called inside the same transaction as the retry operation. Workspace and sandbox IO happens after commit. */
  applyP1Retry(task: TaskRow, previous: RunRow, operationId: string): { runId: string; sourceEvidenceId: string | null } {
    if (!this.canRetryP1(task) || !previous.ended_at || previous.status !== 'failed' ||
        this.store.knowledge.hasPending(JSON.parse(task.memory_set_json) as FrozenMemory[])) {
      throw new RdError(ErrorCodes.conflict, '当前工作项不能重试，请先核对原执行');
    }
    this.assertCurrentTaskAuthorization(task);
    this.assertP1StartEnvironment(this.store.mustProject(task.project_id));
    const failure = JSON.parse(task.failure_json!) as { code: string };
    const source = this.failedP1Candidate(task, previous.id);
    if (failure.code === 'verification_failed' && !source) throw new RdError(ErrorCodes.fenced, '未找到该运行的失败候选');
    const children = this.store.children(task.id);
    const node = !task.plan_version_id || task.checkpoint === 'understand' ? 'understand' : !task.workspace_path ? 'prepare_workspace'
      : task.delivery_version < 2 && children.length ? (aggregateChildren(children.map(child => ({ state: child.state, waitReason: child.wait_reason }))).settled ? 'integrate' : 'await_children')
      : 'execute';
    const run = this.store.insertRun({ taskId: task.id, parentRunId: previous.id, trigger: 'retry' });
    const epoch = this.store.bumpEpoch(task.id);
    const resumed = transitionTask(task.state, task.wait_reason, node === 'understand' ? 'retry_understand' : 'retry', task.autonomy_policy);
    const queued = transitionTask(resumed.state, resumed.waitReason, 'requeue', task.autonomy_policy);
    for (const old of this.store.nodes(task.id).filter(n => n.status === 'active' || n.status === 'waiting')) {
      this.store.patchNode(old.id, { status: 'pending', ended_at: null });
    }
    this.store.patchNode(this.store.nodeByType(task.id, node).id, { status: 'active', ended_at: null, started_at: new Date().toISOString() });
    const budget = inheritBudget(budgetOf(task));
    budget.humanRetries++;
    const current = this.store.systemPatch(task.id, { state: queued.state, wait_reason: queued.waitReason, resume_node: node,
      failure_json: null, stopping: 0, budget_json: JSON.stringify(budget) });
    this.renewAuthorization(current, run.id, true);
    if (task.parent_task_id) bindP1ChildRetry(this.store.database, task.id, previous.id, run.id, epoch);
    if (children.length) rebindP1ChildParent(this.store.database, task.id, previous.id, run.id, epoch);
    this.store.event({ taskId: task.id, runId: run.id, type: 'run.opened', payload: {
      runId: run.id, parentRunId: previous.id, trigger: 'retry', summary: '按本次授权重试' } });
    this.store.event({ taskId: task.id, runId: run.id, type: 'p1.retry.bound', payload: { operationId, epoch, sourceRunId: previous.id } });
    const prior = previous.trigger === 'retry' ? this.store.database.get<{ source_evidence_id: string | null }>(
      "SELECT source_evidence_id FROM p1_task_actions WHERE kind='retry' AND task_id=? AND run_id=?", task.id, previous.id) : undefined;
    return { runId: run.id, sourceEvidenceId: source?.id ?? prior?.source_evidence_id ?? null };
  }

  async wakeP1TaskAction(taskId: string, runId: string, epoch: number, operationId: string): Promise<void> {
    const task = this.store.mustTask(taskId);
    if (this.shuttingDown || this.drives.has(task.id) || task.stopping || task.lease_epoch !== epoch ||
        !p1ActionReadyToResume(this.store.database, taskId, runId, operationId)) return;
    this.assertP1StartEnvironment(this.store.mustProject(task.project_id));
    this.assertEpoch(task.id, epoch);
    if (task.queue_reason && task.state !== 'queued') this.store.systemPatch(task.id, { queue_reason: null });
    if (task.state === 'queued' && task.resume_node !== 'understand' && task.workspace_path && task.home_path &&
        this.store.mustRun(runId).trigger === 'retry') {
      const sha = this.p1RetrySeedSha(task, runId);
      const recovered = this.workspace.recover({ source: task.workspace_path, publicNumber: task.public_number,
        sha, branch: task.branch, epoch, readOnly: task.task_kind === 'review' });
      if (task.workspace_path !== recovered.cwd) this.store.systemPatch(task.id, { workspace_path: recovered.cwd, home_path: recovered.home });
    }
    await this.dispatch(task.id, epoch);
  }

  async retireP1TaskAction(taskId: string, runId: string, epoch: number, operationId: string): Promise<void> {
    const db = this.store.database;
    const stopped = db.tx(() => {
      const task = this.store.mustTask(taskId);
      if (this.drives.has(taskId) || task.lease_epoch !== epoch || !p1ActionReadyToResume(db, taskId, runId, operationId)) return;
      this.store.patchRun(runId, { status: 'waiting' });
      const waiting = this.store.systemPatch(taskId, { state: 'waiting', wait_reason: 'resource', stopping: 1 });
      this.store.event({ taskId, runId, type: 'p1.action.revoked', payload: { operationId, epoch, summary: '原操作授权已变化，正在回收旧执行' } });
      this.store.openHuman(taskId, 'resource', { title: '操作授权已变化，正在核对工作沙箱' });
      return waiting;
    });
    if (stopped) await this.recoverP1Task(stopped);
  }

  async recoverSession(ref: string, body: { expectedVersion: number; runner?: 'local' | 'cloud' }, key: string | undefined) {
    return this.idempotent(key, { op: 'session.recover', ref, ...body }, async () => {
      if (this.killSwitch()) throw new RdError(ErrorCodes.unauthorized_action, '紧急停用中，不能恢复');
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      if (task.autonomy_policy !== 'v2_publish' || !['stopped', 'failed'].includes(task.state)) throw new RdError(ErrorCodes.illegal_transition, '当前会话不能从检查点恢复');
      if (this.replacementBlocked(task)) {
        throw new RdError(ErrorCodes.conflict, '原执行尚未确认停止');
      }
      if (this.store.knowledge.hasPending(JSON.parse(task.memory_set_json) as FrozenMemory[])) throw new RdError(ErrorCodes.conflict, '记忆清除中，请等待停止确认');
      const failure = task.failure_json ? JSON.parse(task.failure_json) as { code?: string } : null;
      // R2: a remote publish conflict must be resolved by a human; retrying would bypass the fence.
      if (failure?.code === 'publish_conflict') {
        throw new RdError(ErrorCodes.unauthorized_action, '远端分支已被他人改动，平台未覆盖；请人工处理后新开会话');
      }
      if (failure?.code === 'budget_exhausted' || budgetExceeded(inheritBudget(budgetOf(task))).length) {
        throw new RdError(ErrorCodes.unauthorized_action, '任务累计预算已耗尽，需要新会话授权');
      }
      this.assertCurrentTaskAuthorization(task);
      if (this.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工当前不能继续任务');
      const target = body.runner ?? task.selected_runner ?? (task.runner_pref === 'cloud' ? 'cloud' : 'local');
      const project = this.store.mustProject(task.project_id);
      if (target === 'cloud' && (JSON.parse(project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true) {
        throw new RdError(ErrorCodes.conflict, '该项目不允许云端运行');
      }
      const latest = this.store.checkpoints(task.id).filter((item) => item.kind !== 'before_runner_switch').at(-1);
      const plan = task.plan_version_id ? this.store.getPlan(task.plan_version_id) : undefined;
      const children = this.store.children(task.id);
      const nodeType = !plan || task.checkpoint === 'understand' ? 'understand'
        : latest?.kind === 'verify_done' ? 'verify' : task.workspace_path
          ? (children.length ? (aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason }))).settled ? 'integrate' : 'await_children') : 'execute')
          : 'prepare_workspace';
      const previous = this.store.listRuns(task.id).at(-1);
      const run = task.state === 'failed'
        ? this.store.insertRun({ taskId: task.id, parentRunId: previous?.id ?? null, trigger: 'retry' })
        : this.store.openRun(task.id);
      this.store.bumpEpoch(task.id);
      let current = this.store.mustTask(task.id);
      this.checkpoint(current, run.id, 'before_runner_switch', latest?.stageIndex ?? 0, plan?.plan_hash ?? sha256('no-plan'));
      let workspace: { cwd: string; home: string } | undefined;
      if (current.workspace_path && current.home_path && nodeType !== 'understand') {
        const head = gitOk(current.workspace_path, ['rev-parse', 'HEAD'], current.home_path);
        workspace = this.workspace.recover({ source: current.workspace_path, publicNumber: current.public_number,
          branch: current.branch, sha: head, epoch: current.lease_epoch, readOnly: current.task_kind === 'review' });
      }
      const next = task.state === 'failed'
        ? transitionTask(task.state, task.wait_reason, nodeType === 'understand' ? 'retry_understand' : nodeType === 'verify' ? 'retry_verify' : 'retry', task.autonomy_policy)
        : transitionTask(task.state, task.wait_reason, 'recover', task.autonomy_policy);
      const resumed = task.state === 'stopped' && nodeType === 'understand' ? transitionTask(next.state, next.waitReason, 'recover_understand', task.autonomy_policy)
        : task.state === 'stopped' && nodeType === 'verify' ? transitionTask(next.state, next.waitReason, 'recover_verify', task.autonomy_policy) : next;
      const queued = transitionTask(resumed.state, resumed.waitReason, 'requeue', task.autonomy_policy);
      for (const node of this.store.nodes(task.id).filter((item) => item.status === 'active' || item.status === 'waiting')) {
        this.store.patchNode(node.id, { status: 'pending', ended_at: null });
      }
      this.store.patchNode(this.store.nodeByType(task.id, nodeType).id, { status: 'active', ended_at: null, started_at: new Date().toISOString() });
      this.store.patchRun(run.id, { status: 'running', ended_at: null, end_reason: null });
      current = this.store.systemPatch(task.id, { state: queued.state, wait_reason: queued.waitReason, runner_pref: target,
        selected_runner: target, resume_node: nodeType, stopping: 0, failure_json: null,
        ...(workspace ? { workspace_path: workspace.cwd, home_path: workspace.home } : {}) });
      this.renewAuthorization(current, run.id);
      this.store.event({ taskId: task.id, runId: run.id, type: 'session.recovered',
        payload: { runner: target, checkpoint: latest?.kind ?? 'understand', summary: '从检查点恢复' } });
      this.store.audit(body.runner ? 'session.runner_switch' : 'session.recover', '从检查点恢复会话', { taskId: task.id });
      await this.dispatch(task.id, this.store.mustTask(task.id).lease_epoch);
      return { status: 200, body: this.getSession(task.id) };
    });
  }

  async decide(ref: string, deliveryVersion: number, body: DeliveryDecisionBody, key: string | undefined, context?: P1DecisionContext) {
    if (context) return this.decideP1(ref, deliveryVersion, body, key, context);
    const { commentIds, recurringMemoryRevisionIds, ...legacyBody } = body;
    if (commentIds?.length || recurringMemoryRevisionIds?.length) throw new RdError(ErrorCodes.validation, '此决定尚未启用批注或经验关联');
    return this.idempotent(key, { op: 'decide', ref, ...legacyBody, deliveryVersion }, async () => {
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      if (task.state !== 'review' || task.delivery_version !== deliveryVersion) {
        throw new RdError(ErrorCodes.illegal_transition, '当前交付版本不能验收');
      }
      if (task.autonomy_policy === 'v2_publish' && body.decision === 'partial') throw new RdError(ErrorCodes.conflict, 'v2 会话不支持部分完成');
      if (body.decision === 'reject' && (this.killSwitch() || this.store.mustEmployee(task.employee_id).state !== 'ready')) throw new RdError(ErrorCodes.not_ready, '员工或环境当前不能返工');
      if (body.decision === 'reject') this.assertCurrentTaskAuthorization(task);
      const evidence = this.store.latestEvidence(task.id);
      const checks = evidence ? JSON.parse(evidence.checks_json) as Array<{ result: string }> : [];
      if (body.decision === 'partial' && !checks.some((check) => check.result === 'unverified')) {
        throw new RdError(ErrorCodes.unauthorized_action, '没有未验证项，不能标记部分完成');
      }
      this.store.addInput(task.id, 'review', body.comment ?? body.decision);
      if (task.autonomy_policy === 'v2_publish' && body.decision === 'reject' && body.comment?.trim()) {
        this.store.atomic(() => this.rememberReview(task, body.comment!));
      }
      this.store.insertReview({
        taskId: task.id,
        deliveryVersion,
        evidenceId: evidence?.id ?? null,
        decision: body.decision,
        comment: body.comment ?? '',
        scopeChange: body.scopeChange ?? 'none',
      });
      this.store.resolveHuman(task.id, 'review');
      if (body.decision === 'accept') {
        const next = transitionTask(task.state, task.wait_reason, 'accept', task.autonomy_policy);
        this.endRun(task.id, 'succeeded', 'accept');
        this.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason });
        this.onSessionSettled(task.id);
        this.store.audit('task.accept', '验收通过', { taskId: task.id });
        return { status: 200, body: this.project(task.id) };
      }
      if (body.decision === 'partial') {
        const next = transitionTask(task.state, task.wait_reason, 'partial', task.autonomy_policy);
        this.endRun(task.id, 'succeeded', 'partial');
        this.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason });
        this.store.audit('task.partial', '部分完成', { taskId: task.id });
        return { status: 200, body: this.project(task.id) };
      }
      if ((body.scopeChange ?? 'none') === 'expand') {
        await this.beginScopeUpgrade(task, body.comment ?? '扩大范围');
        this.store.audit('task.reject_expand', '扩范围打回', { taskId: task.id });
        return { status: 200, body: this.project(task.id) };
      }
      const reworked = this.startRework(task);
      await this.dispatch(task.id, reworked.lease_epoch);
      return { status: 200, body: this.project(task.id) };
    });
  }

  private async decideP1(ref: string, deliveryVersion: number, body: DeliveryDecisionBody, key: string | undefined, context: P1DecisionContext) {
    let task!: TaskRow;
    let evidenceId: string | null = null;
    const saved = context.decisions.commit(this.store.database, context.caller, key, body, () => {
      task = this.store.mustTaskByRef(ref);
      const delivery = this.store.artifacts(task.id).find((item) => item.delivery_version === deliveryVersion &&
        (item.kind === 'coding_delivery' || item.kind === 'report'));
      if (!delivery) throw new RdError(ErrorCodes.not_found, '交付版本不存在');
      evidenceId = delivery.evidence_id;
      const { responsible_user_id } = task as TaskRow & { responsible_user_id?: string | null };
      return { taskId: task.id, projectId: task.project_id, deliveryVersion, evidenceId, responsibleUserId: responsible_user_id ?? null };
    }, (_target, at, operationId) => {
      this.assertVersion(task, body.expectedVersion);
      if (task.state !== 'review' || task.delivery_version !== deliveryVersion) {
        throw new RdError(ErrorCodes.version_conflict, '当前交付版本不能验收', { currentVersion: task.version });
      }
      if (task.autonomy_policy === 'v2_publish' && body.decision === 'partial') throw new RdError(ErrorCodes.conflict, 'v2 会话不支持部分完成');
      if (body.decision === 'reject') {
        if (body.scopeChange === 'expand') throw new RdError(ErrorCodes.validation, '扩大范围需要新的授权，不能作为普通返工提交');
        if (this.killSwitch() || this.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '员工或环境当前不能返工');
        this.assertCurrentTaskAuthorization(task);
      }
      if (body.decision === 'partial') {
        const evidence = this.store.latestEvidence(task.id);
        const checks = evidence?.id === evidenceId && evidence ? JSON.parse(evidence.checks_json) as Array<{ result: string }> : [];
        if (!checks.some((check) => check.result === 'unverified')) throw new RdError(ErrorCodes.unauthorized_action, '没有未验证项，不能标记部分完成');
      }
      this.store.addInput(task.id, 'review', body.comment ?? body.decision);
      if (!context.growth && task.autonomy_policy === 'v2_publish' && body.decision === 'reject' && body.comment?.trim()) {
        this.rememberReview(task, body.comment);
      }
      const decisionId = this.store.insertReview({
        taskId: task.id, deliveryVersion, evidenceId, decision: body.decision,
        comment: body.comment ?? '', scopeChange: body.scopeChange ?? 'none', decidedBy: context.caller.subjectId, decidedAt: at,
      });
      if (body.recurringMemoryRevisionIds?.length) {
        if (!context.growth || body.decision !== 'reject') throw new RdError(ErrorCodes.validation, '只有退回时可登记已应用的同类返工经验');
        context.growth.recordRecurrences(context.caller, decisionId, body.recurringMemoryRevisionIds);
      }
      this.store.resolveHuman(task.id, 'review');
      if (body.decision === 'reject') {
        if (!operationId) throw new RdError(ErrorCodes.conflict, '返工决定缺少操作号');
        this.startRework(task, true, { operationId, decisionId });
      } else {
        const next = transitionTask(task.state, task.wait_reason, body.decision, task.autonomy_policy);
        this.endRun(task.id, 'succeeded', body.decision);
        this.store.patchTask(task.id, body.expectedVersion, { state: next.state, wait_reason: next.waitReason });
      }
      return { decisionId, response: this.project(task.id) };
    });
    if (!saved.replay && saved.operationId) await context.decisions.dispatchAfterCommit(saved.operationId);
    if (!saved.replay && body.decision !== 'reject') await this.releaseTaskSandboxes(task.id, true);
    return { status: 200, body: saved.body };
  }

  private startRework(task: TaskRow, inTransaction = false, binding?: { operationId: string; decisionId: string }, endedRun?: RunRow): TaskRow {
    const next = transitionTask(task.state, task.wait_reason, endedRun ? 'resume' : 'rework', task.autonomy_policy);
    const pending = binding ? transitionTask(next.state, next.waitReason, 'block', task.autonomy_policy) : next;
    const epoch = this.store.bumpEpoch(task.id);
    const previous = endedRun ?? this.endRun(task.id, 'failed', 'rework');
    const open = runOpenFor('rework');
    const budget = inheritBudget(budgetOf(this.store.mustTask(task.id)));
    const run = this.store.insertRun({ taskId: task.id, parentRunId: previous.id, trigger: open.trigger ?? 'rework' });
    const priorReviewNode = this.store.nodeByType(task.id, 'await_review').id;
    this.store.appendNodes(task.id, priorReviewNode, ['execute', 'verify', 'publish', 'await_review'], 'active');
    this.store.patchNode(priorReviewNode, { status: 'succeeded', ended_at: new Date().toISOString() });
    this.store.patchTask(task.id, this.store.mustTask(task.id).version, {
      state: pending.state, wait_reason: pending.waitReason, delivery_version: task.delivery_version + 1,
      checkpoint: 'execute', budget_json: JSON.stringify(budget),
    });
    this.renewAuthorization(this.store.mustTask(task.id), run.id, inTransaction);
    this.store.event({ taskId: task.id, runId: run.id, type: 'run.opened', payload: {
      runId: run.id, parentRunId: previous.id, trigger: 'rework', summary: '按原授权返工', ...(binding && { ...binding, epoch }),
    } });
    this.store.audit('task.rework', '纯纠错打回', { taskId: task.id });
    return this.store.mustTask(task.id);
  }

  /** Upgrade queued intents from the previous P1 format before their first dispatch. Historical uncertain writes stay in reconciliation. */
  bindLegacyQueuedRework(command: Extract<ExecutionCommand, { kind: 'rework' }>): void {
    const db = this.store.database;
    if (!db.raw.isTransaction) throw new RdError(ErrorCodes.conflict, '返工绑定需要待派发事务');
    if (reworkBinding(db, command)) return;
    const intent = db.get(`SELECT 1 FROM p1_rework_commands c
      JOIN p1_delivery_decision_requests d ON d.decision_id=c.decision_id
      WHERE c.operation_id=? AND c.state='queued' AND c.receipt_json IS NULL AND c.request_hash=?
        AND d.project_id=? AND d.task_id=? AND d.decision_id=? AND d.delivery_version=?`,
      command.operationId, requestHash(command), command.projectId, command.taskId, command.payload.decisionId, command.deliveryVersion);
    const task = this.store.mustTask(command.taskId);
    const last = this.store.listRuns(task.id).at(-1);
    if (!intent || task.project_id !== command.projectId || task.state !== 'waiting' || task.wait_reason !== 'resource' ||
      task.stopping || task.delivery_version !== command.deliveryVersion || !last?.ended_at || last.end_reason !== 'rework') {
      throw new RdError(ErrorCodes.conflict, '旧返工指令与当前任务状态不匹配');
    }
    requireReworkAuthority(db, new SqliteProjectAccess(db), command);
    this.assertEpoch(task.id, task.lease_epoch);
    this.assertCurrentTaskAuthorization(task);
    this.startRework(task, true, { operationId: command.operationId, decisionId: command.payload.decisionId }, last);
  }

  isDrivingTask(taskId: string): boolean {
    return this.drives.has(taskId);
  }

  /** Claim the transaction-bound run. A restart can resume an acknowledged run only before its first attempt. */
  async wakeP1Rework(command: ExecutionCommand): Promise<void> {
    if (command.kind !== 'rework') throw new RdError(ErrorCodes.validation, '操作类型不匹配');
    const db = this.store.database;
    const epoch = db.tx(() => {
      const binding = reworkBinding(db, command);
      if (!binding) throw new RdError(ErrorCodes.conflict, '未找到返工决定对应的运行');
      const task = this.store.mustTask(command.taskId);
      const run = this.store.mustRun(binding.runId);
      if (task.lease_epoch !== binding.epoch || task.stopping || run.ended_at ||
        task.delivery_version !== command.deliveryVersion + 1 || this.store.openRun(task.id).id !== run.id) return;
      const woken = db.get("SELECT id FROM run_events WHERE task_id=? AND run_id=? AND type='p1.rework.woken'", task.id, run.id);
      const waitingForLock = woken && task.state === 'waiting' && task.wait_reason === 'resource' && task.checkpoint === 'execute' &&
        db.get("SELECT 1 FROM attempts WHERE run_id=? AND status='exited' AND end_reason='lock'", run.id) &&
        !db.get("SELECT 1 FROM attempts WHERE run_id=? AND (status<>'exited' OR COALESCE(end_reason,'')<>'lock')", run.id);
      if (woken) {
        if (this.drives.has(task.id) || (!waitingForLock && (task.state !== 'running' || task.checkpoint !== 'execute' ||
          db.get('SELECT 1 FROM attempts WHERE run_id=? LIMIT 1', run.id)))) return;
      } else if (task.state !== 'waiting' || task.wait_reason !== 'resource') return;
      requireReworkAuthority(db, new SqliteProjectAccess(db), command);
      this.assertEpoch(task.id, binding.epoch);
      this.assertCurrentTaskAuthorization(task);
      if (task.task_kind !== 'review' && !this.store.acquireWriteLock(task.id, run.id)) return;
      if (!woken || waitingForLock) {
        const next = transitionTask(task.state, task.wait_reason, 'resume', task.autonomy_policy);
        this.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason });
        if (waitingForLock) this.store.resolveHuman(task.id, 'resource');
      }
      if (!woken) {
        this.store.event({ taskId: task.id, runId: run.id, type: 'p1.rework.woken', payload: {
          operationId: command.operationId, decisionId: command.payload.decisionId, epoch: binding.epoch,
        } });
      }
      return binding.epoch;
    });
    if (epoch !== undefined) await this.dispatch(command.taskId, epoch);
  }

  private reworkFromInbound(task: TaskRow, text: string): TaskRow {
    if (task.state !== 'review' || this.killSwitch() || this.store.mustEmployee(task.employee_id).state !== 'ready') throw new RdError(ErrorCodes.not_ready, '当前不能返工');
    this.assertCurrentTaskAuthorization(task);
    const evidence = this.store.latestEvidence(task.id);
    this.store.addInput(task.id, 'review', text);
    this.store.insertReview({ taskId: task.id, deliveryVersion: task.delivery_version, evidenceId: evidence?.id ?? null, decision: 'reject', comment: text, scopeChange: 'none' });
    this.store.resolveHuman(task.id, 'review');
    return this.startRework(task, true);
  }

  async replayPublish(ref: string, key: string | undefined) {
    return this.idempotent(key, { ref, op: 'publish' }, async () => {
      const task = this.store.mustTaskByRef(ref);
      if (task.autonomy_policy === 'v2_publish') throw new RdError(ErrorCodes.unauthorized_action, 'v2 发布对账暂不可用');
      if (this.killSwitch() || !['verifying', 'review'].includes(task.state)) throw new RdError(ErrorCodes.unauthorized_action, '当前不能发布对账');
      const evidence = this.store.latestEvidence(task.id);
      if (!evidence) throw new RdError(ErrorCodes.conflict, '还没有可对账的证据');
      const plan = this.currentPlan(task);
      const result = await this.reconcilePublish(task, plan, evidence);
      return { status: 200, body: { mr: result, runId: this.store.listRuns(task.id).at(-1)?.id ?? null } };
    });
  }

  eventsAfter(ref: string, afterId: number) {
    const task = this.store.mustTaskByRef(ref);
    return this.store.eventsAfter(task.id, afterId).map((event) => ({
      id: event.id,
      type: event.type,
      payload: JSON.parse(event.payload_json) as unknown,
    }));
  }

  // ---------------------------------------------------------------- v3 界面聚合与改正（复核 F7/F10/F15）

  /**
   * 工作台一次读取（复核 F7）：把会话、员工、项目、连接、值守与“等你处理”聚合成一个响应，
   * 并带每名有在途工作项的员工的终端末 4 行。只读；任何子读取失败都只影响对应字段。
   */
  async overview(projectIds?: readonly string[]) {
    const [employees, projects, triggers] = await Promise.all([
      this.listEmployees(projectIds), this.listProjects(projectIds),
      Promise.resolve(projectIds === undefined ? this.listTriggers() : { triggers: [] }),
    ]);
    const inbox = this.listSessions('inbox', projectIds);
    const active = this.listSessions('active', projectIds);
    const recent = this.listSessions('recent', projectIds);
    const pending = this.pending(projectIds);
    const terminals: Record<string, { sessionId: string; publicNumber: string; tail: string[] }> = {};
    const overview = {
      killSwitch: this.killSwitch(),
      sessions: { inbox: inbox.tasks, active: active.tasks, recent: recent.tasks },
      employees: employees.employees, projects: projects.projects, triggers: triggers.triggers,
      pending: { count: pending.count, items: pending.items.slice(0, 5) }, terminals,
    };
    if (projectIds !== undefined) return { ...overview, runtime: undefined, sandbox: undefined, model: undefined, publisher: undefined };
    for (const employee of employees.employees) {
      const session = [...inbox.tasks, ...active.tasks].find((item) => item.employee.id === employee.id);
      if (!session) continue;
      const sandbox = this.store.v3.sandboxesForTask(session.id).find((item) => item.purpose === 'work');
      if (!sandbox) continue;
      terminals[employee.id] = {
        sessionId: session.id, publicNumber: session.publicNumber,
        tail: this.store.v3.sandboxOutput(sandbox.id).slice(-4).map((row) => `${row.stream === 'cmd' ? '$ ' : ''}${row.text}`),
      };
    }
    return {
      ...overview,
      ...this.runtimeStatus(),
      model: this.view.model,
    };
  }

  runtimeStatus() {
    const sandbox = this.sandboxProvider?.describe();
    return {
      runtime: { id: this.runtime.id, simulated: this.runtime.id === 'fake' },
      sandbox: sandbox ? { id: sandbox.id, isolation: sandbox.isolation, network: sandbox.network } : null,
      publisher: this.view.publisher,
    };
  }

  /** 分析工作项的页面观察留存（复核 F10）：文字只作数据返回，截图给 artifact 引用。 */
  listObservations(ref: string) {
    const task = this.store.mustTaskByRef(ref);
    return {
      observations: this.store.v3.observationsForTask(task.id).map((row) => ({
        id: row.id, systemId: row.system_id, url: row.url, capturedAt: row.captured_at,
        textDigest: row.text_digest, textBytes: row.text_bytes, screenshotArtifactId: row.screenshot_artifact_id, successful: Boolean(row.text_path),
        // 失败观察没有页面文字（text_path 为空），不能按路径读文件。
        text: row.text_path ? readFileSync(row.text_path, 'utf8') : '',
      })),
    };
  }

  /**
   * 创建后 1 分钟内改正工作项类型（FR-5.4，复核 F15）：只允许 v3 工作项、尚未公示计划、
   * 且类型映射后的`taskKind`与当前一致或可安全转换；改类型只影响之后的理解与执行。
   */
  async changeWorkKind(ref: string, body: { expectedVersion: number; workKind: 'code' | 'review' | 'analysis'; mergeRequestIid?: number }, key: string | undefined) {
    return this.idempotent(key, { op: 'session.work_kind', ref, ...body }, async () => {
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      if (Date.now() - Date.parse(task.created_at) > 60_000) throw new RdError(ErrorCodes.conflict, '只能在创建后 1 分钟内改正工作项类型');
      if (!['understanding', 'queued', 'waiting', 'running', 'review'].includes(task.state)) throw new RdError(ErrorCodes.conflict, '工作项已结束，不能改正类型');
      // 计划已公示时改正类型会作废旧计划：清空计划并回到理解阶段重新公示，避免用旧类型继续执行。
      const discardPlan = Boolean(task.plan_version_id);
      const binding = task.runtime_binding_json ? JSON.parse(task.runtime_binding_json) as { workspaceBackend?: string } : null;
      if (binding?.workspaceBackend !== 'sandbox') throw new RdError(ErrorCodes.validation, '只有 v3 工作项可以改正类型');
      const workKind = body.workKind;
      // 评审绑定的是 MR 头提交而不是项目基线，原地改正需要换基线并重新导入沙箱；
      // 因此涉及评审的改正一律拒绝，改为新建评审工作项。
      if (workKind === 'review' || task.work_kind === 'review') {
        throw new RdError(ErrorCodes.conflict, '评审工作项绑定的是 MR 头提交，不能与其他类型互相改正；请新建一个评审工作项');
      }
      // 改正类型后仍必须落在员工能力范围内（能力交集，不能靠改类型扩权）。
      const requiredSkill = workKind === 'code' ? 'code' : 'observe';
      if (!parseEmployeeSkills(this.store.mustEmployee(task.employee_id).skills_json).includes(requiredSkill)) {
        throw new RdError(ErrorCodes.not_ready, `员工不具备${requiredSkill === 'code' ? '开发' : '观察分析'}能力，不能改正为该类型`);
      }
      if (workKind === 'analysis' && !this.store.v3.systemsForProject(task.project_id).some((system) => system.kind === 'monitor' || system.kind === 'log')) {
        throw new RdError(ErrorCodes.not_ready, '项目没有登记监控或日志系统，无法开始分析', { reason: 'no_registered_systems' });
      }
      const updated = this.store.systemPatch(task.id, {
        work_kind: workKind, task_kind: workKind === 'code' ? 'coding' : 'review',
        ...(discardPlan ? { plan_version_id: null, state: 'understanding', wait_reason: null, checkpoint: 'understand' } : {}),
      });
      this.store.event({ taskId: task.id, runId: null, type: 'session.work_kind_changed', payload: { summary: `工作项类型已改为${workKind === 'code' ? '开发' : '分析'}`, workKind } });
      this.store.audit('task.work_kind', `工作项类型改为 ${workKind}`, { taskId: task.id });
      return { status: 200, body: this.project(updated.id) };
    });
  }

  connections() {
    return {
      productName: process.env.PRODUCT_NAME || '星伴',
      gitlab: {
        mode: this.view.publisher === 'gitlab' ? 'real' : 'fake',
        configured: this.view.publisher === 'gitlab',
        baseUrl: this.view.gitlab.baseUrl || null,
        projectId: this.view.gitlab.projectId || null,
        tokenPresent: this.view.gitlab.tokenPresent,
        httpRemoteConfigured: this.view.gitlab.httpRemoteConfigured,
        probe: this.view.publisher === 'gitlab' ? 'configured' : 'fake',
      },
      github: {
        mode: this.view.publisher === 'github' ? 'real' : 'fake',
        configured: this.view.publisher === 'github',
        baseUrl: this.view.github?.baseUrl || null,
        repo: this.view.github?.repo || null,
        tokenPresent: Boolean(this.view.github?.tokenPresent),
        httpRemoteConfigured: Boolean(this.view.github?.httpRemoteConfigured),
        probe: this.view.publisher === 'github' ? 'configured' : 'fake',
      },
      modelProxy: {
        configured: this.view.model?.baseConfigured === true,
        mode: this.view.runtime,
        name: this.view.model?.name ?? null,
        apiKeyPresent: this.view.model?.apiKeyPresent === true,
      },
      environment: { id: 'env_local', status: 'ready' },
      wps: { connected: false, simulated: true, status: 'WPS 未连接' },
      knowledge: { provider: 'agentkit', configured: this.view.knowledge?.configured === true },
      killSwitch: this.killSwitch(),
      runtime: this.view.runtime,
      reserved: { rbac: 'reserved', im: 'reserved', team: 'reserved' },
    };
  }

  async setKillSwitch(enabled: boolean, key: string | undefined) {
    return this.idempotent(key, { op: 'kill_switch', enabled }, async () => {
      this.store.setSetting('kill_switch', enabled);
      if (enabled) {
        const active = this.store.tasksIn(['queued', 'understanding', 'running', 'verifying', 'waiting'])
          .filter((task) => task.autonomy_policy === 'v2_publish'
            ? task.state !== 'waiting' || Boolean(task.parent_task_id) || this.store.children(task.id).length > 0 ||
              this.store.executions.forSession(task.id).some((handle) => !canStartReplacementExecution(handle.state))
            : ['understanding', 'running', 'verifying'].includes(task.state))
          .sort((a, b) => Number(Boolean(b.parent_task_id)) - Number(Boolean(a.parent_task_id)));
        for (const id of new Set(active.map((task) => task.root_task_id ?? task.id))) this.fenceTreeRoot(id);
        for (const task of active) {
          if (task.state === 'waiting' && task.wait_reason !== 'question' && task.wait_reason !== 'gate') continue;
          this.store.bumpEpoch(task.id);
          this.store.stopAttempts(task.id, 'kill_switch');
          this.store.releaseSlot(task.id);
          const next = transitionTask(task.state, task.wait_reason, 'pause', task.autonomy_policy);
          const run = this.store.listRuns(task.id).find((item) => item.ended_at === null);
          if (run) this.store.patchRun(run.id, { status: 'paused', ended_at: null, end_reason: 'kill_switch' });
          this.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, stopping: 1 });
        }
        for (const task of active) await this.interrupt(task.id);
        // 紧急停用：逐个回收沙箱并等待确认；未确认的保持写锁并显示为停止未完成（技术方案 9.3）。
        for (const task of active) await this.scheduleSandboxRelease(task.id);
        for (const item of active) {
          const current = this.store.mustTask(item.id);
          if (current.state !== 'stopped') continue;
          const unconfirmed = this.replacementBlocked(current);
          this.store.systemPatch(current.id, { stopping: unconfirmed ? 1 : 0 });
          if (!unconfirmed) this.releaseConfirmedTreeLock(current);
        }
      }
      this.store.audit('kill_switch', enabled ? '紧急停用' : '解除紧急停用', {});
      return { status: 200, body: { killSwitch: enabled } };
    });
  }

  audit(taskId?: string) {
    return { items: this.store.listAudit(taskId) };
  }

  private async drive(taskId: string, epoch: number): Promise<void> {
    if (this.store.mustTask(taskId).lease_epoch !== epoch) return;
    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    const started = Date.now();
    const budget = budgetOf(this.store.mustTask(taskId));
    const remaining = budget.maxWallMs - budget.spentMs;
    const timer = setTimeout(() => { this.budgetAborts.set(taskId, 'wall_ms'); controller.abort(); }, Math.max(1, remaining));
    try {
      this.budgetAborts.delete(taskId);
      if (remaining <= 0) {
        this.budgetAborts.set(taskId, 'wall_ms');
        throw new Error('budget.exhausted');
      }
      await this.driveSteps(taskId, epoch);
    } catch (error) {
      let task = this.store.mustTask(taskId);
      if (task.lease_epoch !== epoch || !['understanding', 'running', 'verifying'].includes(task.state)) return;
      if (this.shuttingDown && this.store.executions.forSession(taskId).some((handle) => handle.runner_kind === 'cloud' && !canStartReplacementExecution(handle.state))) return;
      if (error instanceof RemoteOutcomeUnknown) {
        this.store.event({ taskId, runId: null, type: 'runner.connection_lost',
          payload: { summary: '运行器连接中断，等待租约与停止确认' } });
        return;
      }
      if (this.store.executions.forSession(taskId).some((handle) => handle.runner_kind === 'cloud' && !canStartReplacementExecution(handle.state))) {
        const stoppingEpoch = this.store.bumpEpoch(taskId);
        try { await this.interrupt(taskId); } catch { /* An unknown stop outcome retains the execution lock. */ }
        task = this.store.mustTask(taskId);
        if (task.lease_epoch !== stoppingEpoch || !['understanding', 'running', 'verifying'].includes(task.state)) return;
      }
      // A budget gate is only valid after the execution has been confirmed stopped. If a remote
      // run's stop is still unconfirmed after `interrupt()`, fall through to the existing failure
      // path (task failed, stopping retained) instead of opening a gate.
      if (this.store.executions.forSession(taskId).some((handle) => handle.runner_kind === 'cloud' && !canStartReplacementExecution(handle.state))) {
        this.budgetAborts.delete(taskId);
      }
      // Budget exhaustion is handled only after the execution has been confirmed stopped.
      const budgetDimension = task.autonomy_policy === 'v2_publish' ? this.budgetAborts.get(taskId) : undefined;
      this.budgetAborts.delete(taskId);
      let budgetExhausted = false;
      if (budgetDimension) {
        const currentBudget = budgetOf(this.store.mustTask(taskId));
        const rule = currentGatePolicy(this.store).rules.find((item) => item.id === 'budget_exceed');
        const maxExtensions = typeof rule?.params.maxExtensions === 'number' && Number.isFinite(rule.params.maxExtensions) ? rule.params.maxExtensions : 0;
        budgetExhausted = rule?.level === 'forbid' || (currentBudget.budgetExtensions ?? 0) >= maxExtensions;
        if (!budgetExhausted) {
          this.store.stopAttempts(taskId, 'budget_exceeded');
          const activeNode = this.store.nodes(taskId).find((node) => node.status === 'active');
          if (activeNode) this.store.patchNode(activeNode.id, { status: 'waiting', ended_at: null });
          const open = this.store.listRuns(taskId).find((item) => item.ended_at === null);
          if (open) {
            const phase = task.checkpoint.startsWith('verify') ? 'verify' as const : 'execute' as const;
            try {
              openPlatformGate({
                store: this.store, task, runId: open.id,
                action: { kind: 'budget', dimension: budgetDimension, limit: nextBudgetLimit(currentBudget, budgetDimension) },
                ruleIds: ['budget_exceed'], phase,
                checkpoint: () => this.checkpoint(this.store.mustTask(taskId), open.id, 'before_gate', phase === 'verify' ? 3 : 2),
              });
              return;
            } catch { budgetExhausted = true; }
          }
        }
      }
      this.store.stopAttempts(taskId, 'runtime_failure');
      this.store.releaseSlot(taskId);
      // 失败关闭也要回收工作沙箱；候选检测拒绝时保留沙箱供返工（技术方案 7.1）。
      // 未确认时保持 release_unconfirmed 并保留写锁，由调度器重试。
      const keepForRework = this.store.artifacts(taskId).some((item) => item.kind === 'candidate_rejected');
      if (!keepForRework) void this.scheduleSandboxRelease(taskId).catch(() => undefined);
      const next = transitionTask(task.state, task.wait_reason, 'runtime_fail', task.autonomy_policy);
      const code = budgetExhausted ? 'budget_exhausted' : controller.signal.aborted ? 'execution_timeout' : error instanceof IntegrationConflict ? 'integration_conflict' : error instanceof RdError || error instanceof ReviewReportError || error instanceof RuntimeFailure ? error.code : 'execution_failed';
      // Y1-10: a task binding to older platform rules cannot be retried in place, because the
      // retried attempt would run under different platform rules than the frozen plan.
      const needsNewSession = code === 'runtime_task_configuration_changed';
      const failure = { code, message: budgetExhausted ? '预算已耗尽，需要新会话授权' : controller.signal.aborted ? '执行超过剩余预算，已停止' : error instanceof IntegrationConflict ? '子会话集成存在冲突' : error instanceof ReviewReportError || error instanceof RuntimeFailure || error instanceof ObservationFailure || error instanceof AnalysisReportFailure ? error.message : '执行失败；已保留上下文，可修复配置后重试', retryable: budgetExhausted || needsNewSession ? false : !controller.signal.aborted, recoveryAction: budgetExhausted || needsNewSession ? 'new_session' : 'retry', checkpoint: task.checkpoint,
        ...(error instanceof IntegrationConflict ? { paths: error.paths } : {}) };
      this.endRun(taskId, 'failed', code);
      const failed = this.store.systemPatch(taskId, { state: next.state, wait_reason: next.waitReason, failure_json: JSON.stringify(failure),
        stopping: this.replacementBlocked(task) ? 1 : 0 });
      if (!this.replacementBlocked(failed)) this.releaseConfirmedTreeLock(failed);
      this.onSessionSettled(taskId);
      this.store.event({ taskId, runId: null, type: 'task.updated', payload: { summary: failure.message, code } });
    } finally {
      clearTimeout(timer);
      if (this.controllers.get(taskId) === controller) this.controllers.delete(taskId);
      const fresh = this.store.mustTask(taskId);
      const spent = budgetOf(fresh);
      spent.spentMs += Date.now() - started;
      const settled = this.store.systemPatch(taskId, { budget_json: JSON.stringify(spent) });
      if (settled.source_kind === 'im_wps' && settled.state === 'waiting') {
        if (settled.wait_reason === 'gate') {
          const gate = this.store.gates(taskId).find((item) => item.state === 'pending' && item.epoch === settled.lease_epoch);
          if (gate) this.store.automation.enqueue(settled, 'gate.opened', gate.id, '需要人工确认', { gateId: gate.id });
        } else if (settled.wait_reason === 'question') {
          const human = this.store.openHumanOf(taskId, 'question');
          if (human) this.store.automation.enqueue(settled, 'question.asked', String(settled.version), '需要澄清', JSON.parse(human.payload_json) as unknown);
        }
      }
    }
  }

  /** Accumulates server-metered model cost and aborts the attempt when its cost budget is exceeded. */
  private meterModelCost(taskId: string, modelCostMilli: number): void {
    const task = this.store.mustTask(taskId);
    if (task.autonomy_policy !== 'v2_publish') return;
    const budget = budgetOf(task);
    budget.spentModelCostMilli = (budget.spentModelCostMilli ?? 0) + Math.max(0, Math.round(modelCostMilli));
    budget.costUnknown = false;
    this.store.systemPatch(taskId, { budget_json: JSON.stringify(budget) });
    if (!this.budgetAborts.has(taskId) && budgetExceeded(budget).includes('model_cost')) {
      this.budgetAborts.set(taskId, 'model_cost');
      this.controllers.get(taskId)?.abort();
    }
  }

  private snapshot(task: TaskRow, plan?: PlanRow): AttemptContext['snapshot'] {
    const project = this.projectSnapshot(task);
    const environment = (project as ProjectRow & { environment?: EnvironmentDefinition }).environment ?? this.environment();
    const currentEnvironment = this.environment();
    const authorization = task.autonomy_policy === 'v2_publish' && plan?.authorization_json ? AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json)) : undefined;
    const previousReport = task.task_kind === 'review' ? this.store.artifacts(task.id).find((item) => item.kind === 'report' && item.base_sha === task.base_sha && item.delivery_version < task.delivery_version) : undefined;
    return {
      // Published v2 plans are authorized for execution, not v1 confirmations.
      goal: plan?.goal ?? task.goal, planHash: plan?.plan_hash ?? null, planConfirmed: plan?.status === 'confirmed' || (task.autonomy_policy === 'v2_publish' && plan?.status === 'published'),
      allowedPaths: authorization?.allowedPaths ?? (plan ? JSON.parse(plan.allowed_paths_json) as string[] : task.child_scope_json ? JSON.parse(task.child_scope_json) as string[] : []), answers: this.store.answers(task.id),
      delivery: plan ? plan.delivery as DeliveryKind : null, publicNumber: task.public_number,
      taskKind: task.task_kind, workKind: task.work_kind, baseSha: task.base_sha ?? undefined,
      configBinding: task.runtime_binding_json ? JSON.parse(task.runtime_binding_json) as RuntimeBinding : undefined,
      plan: plan ? { goal: plan.goal, context: JSON.parse(plan.context_json) as Record<string, unknown>, stages: JSON.parse(plan.stages_json) as PlanDraft['stages'],
        acceptance: JSON.parse(plan.acceptance_json) as string[], allowedPaths: JSON.parse(plan.allowed_paths_json) as string[],
        forbidden: JSON.parse(plan.forbidden_json) as string[], delivery: plan.delivery as DeliveryKind,
        acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as PlanDraft['acceptanceChecks'],
        children: (JSON.parse(plan.extras_json) as { children?: ChildSessionRequest[] }).children ?? [] } : undefined,
      notes: this.store.inputs(task.id).filter((item) => ['note', 'approved_scope', 'source_report', 'gate_rejected'].includes(item.kind)), rework: this.store.inputs(task.id).filter((item) => item.kind === 'review'),
      previousReport: previousReport ? { source: 'untrusted_previous_report', deliveryVersion: previousReport.delivery_version, reportHash: previousReport.sha256, report: JSON.parse(previousReport.data_json) as ReviewReport } : undefined,
      failureEvidence: { evidence: this.store.latestEvidence(task.id) ?? null, failure: task.failure_json ? JSON.parse(task.failure_json) as unknown : null },
      memories: (JSON.parse(task.memory_set_json) as FrozenMemory[]).map(({ id, revision, text }) => ({ id, revision, text })),
      skills: (JSON.parse(task.skill_set_json) as FrozenSkill[]).map((item) => this.skillCatalog.load(item)),
      // v3 分析 / 发布：把登记系统（只含 id、类别、名称）放进任务输入，模型才能选择 systemId。
      ...(task.work_kind === 'analysis' || task.work_kind === 'release' ? {
        systems: this.store.v3.systemsForProject(task.project_id)
          .filter((system) => system.kind === 'monitor' || system.kind === 'log')
          .map((system) => ({ id: system.id, kind: system.kind, name: system.name })),
      } : {}),
      // v3 发布：非生产发布环境清单（只含 id、名称、目标分支）；生产目标不出现。
      ...(task.work_kind === 'release' ? {
        deployTargets: this.store.v3.deployTargets(task.project_id)
          .map((row) => deployTargetOf(row))
          .filter((target) => target.class === 'nonprod')
          .map((target) => ({ id: target.id, name: target.name, ref: target.trigger.ref })),
      } : {}),
      // K1 只读知识：命中项作为不可信数据进入任务输入（不能改变权限与闸门）。
      knowledge: this.knowledgeHits(task),
      ...((() => {
        const ct = (JSON.parse(project.settings_json || '{}') as { conventionsText?: unknown }).conventionsText;
        return typeof ct === 'string' && ct.trim() ? { conventionsText: ct.trim() } : {};
      })()),
      environmentCapabilities: environment.capabilities.filter((capability) => currentEnvironment.capabilities.includes(capability) && (!authorization || authorization.capabilities.includes(capability)) &&
        (!task.read_only_reason || !['edit_code', 'run_tests', 'publish_branch', 'create_mr'].includes(capability))),
      ...(task.autonomy_policy === 'v2_publish' ? { publisherCapabilities: task.trial || task.read_only_reason || task.parent_task_id ? [] : environment.capabilities.filter((capability) => currentEnvironment.capabilities.includes(capability)) } : {}),
      protectedPaths: [...new Set([...JSON.parse(project.protected_paths_json) as string[], ...environment.protectedPaths, ...currentEnvironment.protectedPaths, ...(authorization?.protectedPaths ?? [])])],
      commands: environment.dependencyPolicy === 'approved_commands' && currentEnvironment.dependencyPolicy === 'approved_commands' ? (JSON.parse(project.commands_json) as ProjectCommand[]).filter((command) => !authorization || authorization.commands.includes(command.id)) : [],
      ...(task.autonomy_policy === 'v2_publish' ? {
        autonomyPolicy: task.autonomy_policy,
        authorization,
        gateDecisions: {
          approved: this.store.gates(task.id).filter((gate) => gate.epoch === task.lease_epoch && ['approved', 'approved_with_changes'].includes(gate.state) &&
            (JSON.parse(gate.summary_json) as { ruleIds: GateRuleId[] }).ruleIds.every((ruleId) =>
              currentGatePolicy(this.store).rules.find((rule) => rule.id === ruleId)?.level !== 'forbid')).map((gate) => gate.action_digest),
          rejected: this.store.gates(task.id).filter((gate) => gate.epoch === task.lease_epoch && gate.state === 'rejected').map((gate) => gate.action_digest),
        },
        migrationDirs: (JSON.parse(project.settings_json) as { migrationDirs?: string[] }).migrationDirs ?? [],
      } : {}),
    };
  }

  private checkpoint(task: TaskRow, runId: string, kind: Checkpoint['kind'], stageIndex: number, hash?: string): void {
    if (task.autonomy_policy !== 'v2_publish') return;
    const planHashValue = hash ?? this.currentPlan(task).plan_hash;
    const head = task.workspace_path && task.home_path ? gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path) : null;
    const digest = head === null ? sha256('no-workspace') : this.workspace.digest(task.workspace_path!, task.home_path!);
    this.store.insertCheckpoint(task.id, runId, task.lease_epoch, kind, head, digest, planHashValue, stageIndex);
  }

  private renewAuthorization(task: TaskRow, runId: string, inTransaction = false): void {
    if (task.autonomy_policy !== 'v2_publish' || !task.plan_version_id) return;
    const plan = this.currentPlan(task);
    if (!plan.authorization_json) return;
    const previous = AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json));
    if (previous.epoch === task.lease_epoch) return;
    const env = this.environment();
    const authorization = AuthorizationSnapshot.parse({ ...previous, epoch: task.lease_epoch,
      capabilities: previous.capabilities.filter((capability) => env.capabilities.includes(capability)),
      protectedPaths: [...new Set([...previous.protectedPaths, ...env.protectedPaths])],
      commands: env.dependencyPolicy === 'approved_commands' ? previous.commands : [], approvedGateIds: [] });
    const revise = () => {
      const revised = this.store.insertPlan({ taskId: task.id, goal: plan.goal, context: JSON.parse(plan.context_json) as unknown,
        stages: JSON.parse(plan.stages_json) as unknown, acceptance: JSON.parse(plan.acceptance_json) as unknown,
        acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as unknown, allowedPaths: JSON.parse(plan.allowed_paths_json) as unknown,
        forbidden: JSON.parse(plan.forbidden_json) as unknown, delivery: plan.delivery, planHash: plan.plan_hash,
        status: 'published', authorization, extras: JSON.parse(plan.extras_json) as unknown });
      this.store.systemPatch(task.id, { plan_version_id: revised.id });
      this.store.event({ taskId: task.id, runId, type: 'plan.revised', payload: { fromPlanId: plan.id, toPlanId: revised.id, planHash: plan.plan_hash, reason: 'epoch_renewed' } });
    };
    if (inTransaction) revise(); else this.store.atomic(revise);
  }

  private gate(task: TaskRow, runId: string, allowVerifying = false) {
    return gateForAttempt({ store: this.store, taskId: task.id, runId, epoch: task.lease_epoch, allowVerifying,
      checkpoint: () => this.checkpoint(this.store.mustTask(task.id), runId, 'before_gate', allowVerifying ? 3 : 2),
      fence: () => this.assertEpoch(task.id, task.lease_epoch) });
  }

  private async driveSteps(taskId: string, epoch: number): Promise<void> {
    for (let step = 0; step < 12; step += 1) {
      const task = this.store.mustTask(taskId);
      if (task.lease_epoch !== epoch) return;
      if (task.state === 'understanding') {
        await this.runUnderstand(task);
        continue;
      }
      if (task.state === 'running') {
        const node = this.store.nodes(task.id).find((item) => item.status === 'active');
        if (!node) return;
        if (node.type === 'prepare_workspace') {
          await this.prepare(task, node.id);
          continue;
        }
        if (node.type === 'execute') {
          const deferred = await this.runExecute(task, node.id);
          if (deferred) return;
          continue;
        }
        if (node.type === 'await_children') {
          const children = this.store.children(task.id);
          if (!children.length || !aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason }))).settled) return;
          transitionTask(task.state, task.wait_reason, 'children_settled', task.autonomy_policy);
          this.store.atomic(() => {
            this.store.patchNode(node.id, { status: 'succeeded', ended_at: new Date().toISOString() });
            this.store.patchNode(this.store.nodeByType(task.id, 'integrate').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
          });
          continue;
        }
        if (node.type === 'integrate') {
          this.integrateChildren(task, node.id);
          continue;
        }
        return;
      }
      if (task.state === 'verifying') {
        await this.runVerify(task);
        continue;
      }
      return;
    }
  }

  private async runUnderstand(task: TaskRow): Promise<void> {
    const run = this.store.openRun(task.id);
    const node = this.store.nodeByType(task.id, 'understand');
    const runner = task.autonomy_policy === 'v2_publish' && task.selected_runner === 'cloud' ? this.remoteRunner : this.localRunner;
    const resumable = runner.kind === 'cloud' ? this.resumableHandle(task, node.id) : undefined;
    const attempt = resumable ? this.store.mustAttempt(resumable.attempt_id) : this.store.insertAttempt({
      taskId: task.id, runId: run.id, nodeId: node.id, kind: 'agent', epoch: task.lease_epoch,
      ...(task.autonomy_policy === 'v2_publish' ? { location: runner.kind, runnerId: runner.id } : {}) });
    this.store.systemPatch(task.id, { checkpoint: 'understand' });
    const project = this.projectSnapshot(task);
    const place = this.workspace.readView({ repoPath: this.childInputRepository(task, project), publicNumber: task.public_number, baseSha: task.base_sha! });
    const rememberEnabled = await this.canRemember(task);
    // v3：理解阶段只读访问沙箱；提供方不可用时在模型回合前失败关闭。
    const sandbox = await this.attemptSandbox(task);
    const review = await this.reviewRuntime(task);
    const context: AttemptContext = {
      attemptId: attempt.id,
      taskId: task.id,
      runId: run.id,
      epoch: task.lease_epoch,
      nodeType: 'understand',
      cwd: place.cwd, home: place.home,
      deadlineAt: new Date(Date.now() + Math.max(1, budgetOf(task).maxWallMs - budgetOf(task).spentMs)).toISOString(),
      signal: this.controllers.get(task.id)?.signal,
      meter: (input) => this.meterModelCost(task.id, input.modelCostMilli),
      modelBudgetBlocked: () => this.budgetAborts.get(task.id) === 'model_cost',
      gatePolicy: currentGatePolicy(this.store),
      onLoadReceipt: (receipt) => { this.assertEpoch(task.id, task.lease_epoch); this.store.saveRuntimeReceipt(task.id, attempt.id, receipt); },
      ...(rememberEnabled ? { remember: (text: string, scope: 'project' | 'employee', callId: string) => this.remember(task, run.id, text, scope, callId) } : {}),
      snapshot: this.snapshot(this.store.mustTask(task.id)),
      fence: (epoch) => this.assertEpoch(task.id, epoch),
      ...(task.work_kind === 'analysis' || task.work_kind === 'release' ? { observe: this.observeRuntime(task) } : {}),
      ...(review ? { review } : {}),
    };
    if (sandbox) this.attachSandboxContext(context, sandbox);
    if (runner.kind === 'local') {
      context.snapshot.repoMap = await buildRepoMap(context.workspaceBackend ?? localWorkspaceBackend(context));
      context.fence(context.epoch);
      context.signal?.throwIfAborted();
    }
    this.attachTeamToolkit(context, task);
    this.attachReleaseToolkit(context, task);
    const result = resumable ? await this.remoteRunner.resume(context, resumable.id)
      : await (task.autonomy_policy === 'v2_publish' ? runner : this.runtime).run(context);
    this.assertEpoch(task.id, task.lease_epoch);
    if (result.type === 'ask') {
      const trustedRuntime = runner.kind === 'cloud' ? this.remoteRunner.client instanceof FakeRemoteClient : this.runtime instanceof FakeRuntime;
      const questions = result.questions.slice(0, 3).map((question) =>
        (trustedRuntime ? platformQuestion(question) : undefined) ?? untrustedQuestion(question));
      this.store.finishAttempt(attempt.id, 'exited', 'ask');
      this.store.patchNode(node.id, { status: 'waiting', ended_at: null });
      this.enterWait(task.id, 'ask');
      this.store.openHuman(task.id, 'question', { title: '需要你澄清', questions });
      this.store.event({ taskId: task.id, runId: run.id, type: 'question.asked', payload: { questions, runId: run.id, summary: '提出澄清问题' } });
      this.store.event({ taskId: task.id, runId: run.id, type: 'request.opened', payload: { type: 'question', summary: '需要你澄清' } });
      return;
    }
    if (result.type !== 'plan') throw new RdError(ErrorCodes.unauthorized_action, '理解阶段不能改代码或提交交付');
    this.store.finishAttempt(attempt.id, 'exited', 'plan');
    let draft = result.plan;
    if (task.parent_task_id) {
      if (draft.children?.length) throw new RdError(ErrorCodes.unauthorized_action, '子会话不能继续拆分');
      const scope = JSON.parse(task.child_scope_json ?? '[]') as string[];
      if (draft.allowedPaths.some((path) => !pathWithin(path.endsWith('/**') ? path.slice(0, -3) : path, scope))) {
        throw new RdError(ErrorCodes.unauthorized_action, '子会话计划超出分配范围');
      }
      draft = { ...draft, delivery: 'diff' };
    } else if (draft.children?.length) {
      try {
        validateChildSessions({ allowedPaths: draft.allowedPaths, depth: 0, isChild: false }, draft.children);
        const project = this.store.mustProject(task.project_id);
        if ((JSON.parse(project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true &&
          draft.children.some((child) => child.runnerPref === 'cloud')) throw new Error('cloud_not_allowed');
        if (task.read_only_reason) throw new Error('assumptions_not_confirmed');
      } catch {
        this.store.event({ taskId: task.id, runId: run.id, type: 'plan.children_rejected', payload: { summary: '子会话范围或运行器不符合约束，继续单线程执行' } });
        draft = { ...draft, children: [] };
      }
    }
    // X4 fix: unmatchable acceptance mappings are rejected here for non-DSH/API paths as well;
    // the DSH tool gateway rejects them earlier so the model can correct the plan in-turn.
    const mappingProblem = acceptanceMappingProblem(draft.acceptance, draft.acceptanceChecks,
      (this.snapshot(task).commands ?? []).map((command) => command.id));
    if (mappingProblem) throw new RdError(ErrorCodes.validation, mappingProblem);
    const plan = this.insertDraft(task, draft);
    this.store.patchNode(node.id, { status: 'succeeded', ended_at: new Date().toISOString() });
    const awaitNode = this.store.nodeByType(task.id, 'await_plan_approval');
    if (task.autonomy_policy === 'v2_publish') {
      const binding = task.runtime_binding_json ? JSON.parse(task.runtime_binding_json) as RuntimeBinding : null;
      if (!binding) throw new RdError(ErrorCodes.not_ready, '员工配置尚未编译');
      const configuration = await loadEmployeeConfiguration(binding.bundlePath);
      if (configuration.manifest.bundleHash !== binding.bundleHash) throw new RdError(ErrorCodes.unauthorized_action, '员工配置摘要不一致');
      const snapshot = this.snapshot(task, plan);
      const budget = budgetOf(task);
      const parent = task.parent_task_id ? this.store.mustTask(task.parent_task_id) : undefined;
      const parentPlan = parent?.plan_version_id ? this.store.getPlan(parent.plan_version_id) : undefined;
      const parentAuthorization = parentPlan?.authorization_json ? AuthorizationSnapshot.parse(JSON.parse(parentPlan.authorization_json)) : undefined;
      // Agent capabilities are separate from platform publisher authority.
      const proposed = AuthorizationSnapshot.parse({
        schemaVersion: 1, taskKind: task.task_kind, planHash: plan.plan_hash, epoch: task.lease_epoch,
        capabilities: snapshotCapabilities(task.task_kind, configuration.template.capabilityCeiling, snapshot.environmentCapabilities ?? [],
          ...(parentAuthorization ? [parentAuthorization.capabilities] : [])),
        allowedPaths: draft.allowedPaths, protectedPaths: snapshot.protectedPaths ?? [],
        commands: task.task_kind === 'review' ? [] : (snapshot.commands ?? []).map((command) => command.id)
          .filter((id) => !parentAuthorization || parentAuthorization.commands.includes(id)),
        networkAllow: [], budget: { maxWallMs: budget.maxWallMs, maxModelCostMilli: budget.maxModelCostMilli ?? 0, maxRetries: budget.maxVerifyFails },
        gatePolicyVersion: currentGatePolicy(this.store).version, approvedGateIds: [],
      });
      const authorization = task.read_only_reason === 'question_timeout' ? degradeSnapshotReadOnly(proposed, 'question_timeout') : proposed;
      const extras = { riskyActions: draft.riskyActions ?? [], assumptions: draft.assumptions ?? [], apiChanges: draft.apiChanges ?? [], children: draft.children ?? [] };
      const childIds: string[] = [];
      this.store.atomic(() => {
        this.store.publishPlan(plan.id, authorization, extras);
        this.store.patchNode(awaitNode.id, { status: 'skipped', ended_at: new Date().toISOString() });
        const next = transitionTask(task.state, task.wait_reason, 'publish_plan', task.autonomy_policy);
        this.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, plan_version_id: plan.id });
        this.checkpoint(this.store.mustTask(task.id), run.id, 'plan_published', 0, plan.plan_hash);
        this.store.event({ taskId: task.id, runId: run.id, type: 'plan.published', payload: { planId: plan.id, planHash: plan.plan_hash, summary: '计划已公示，按计划执行', riskyActions: extras.riskyActions, assumptions: extras.assumptions } });
        if (extras.children.length) {
          this.store.convertToTree(task.id);
          const share = Math.max(1, Math.floor((budget.maxWallMs - budget.spentMs) / (extras.children.length + 1)));
          const cost = Math.floor((budget.maxModelCostMilli ?? 0) / (extras.children.length + 1));
          this.store.systemPatch(task.id, { budget_json: JSON.stringify({ ...budget, maxWallMs: budget.spentMs + share, maxModelCostMilli: cost }) });
          const projectSnapshot = this.projectSnapshot(task);
          const frozenEnvironment = (projectSnapshot as ProjectRow & { environment?: EnvironmentDefinition }).environment ?? this.environment();
          const employee = { ...this.store.mustEmployee(task.employee_id), active_revision_id: task.revision_id };
          const rootKnowledge = this.store.knowledgeSnapshots.forTask(task.id);
          if (!rootKnowledge) throw new RdError(ErrorCodes.conflict, '根会话知识快照缺失');
          const prepared: PreparedSession = { employee, project: projectSnapshot, environment: frozenEnvironment, configuration,
            baseSha: task.base_sha!, knowledge: rootKnowledge.snapshot };
          for (const child of extras.children) {
            const body: InsertSessionBody = { goal: child.goal, employeeId: task.employee_id, projectId: task.project_id,
              taskKind: task.task_kind, ...(this.p1Active ? { workKind: 'code' as const } : {}), requestId: `child:${task.id}:${child.childKey}` };
            const inserted = this.insertPreparedSession(body, body, prepared, { assignment: { employeeId: task.employee_id, via: 'explicit' },
              runnerPref: this.p1Active ? 'local' : child.runnerPref, sourceKind: 'parent', sourceRef: { dependsOn: JSON.stringify(child.dependsOn) },
              ...(this.p1Active ? { p1Start: { traceId: task.trace_id } } : {}),
              parentTaskId: task.id, rootTaskId: task.root_task_id ?? task.id, childKey: child.childKey, childScope: child.allowedPaths,
              trial: Boolean(task.trial), budget: { maxWallMs: share, maxModelCostMilli: cost, maxRetries: budget.maxVerifyFails } });
            if (this.p1Active) {
              p1RunAuthority(this.store.database, task.id, run.id);
              bindP1Child(this.store.database, task, run.id, inserted, this.store.openRun(inserted.id).id, child);
            }
            childIds.push(inserted.id);
          }
          this.store.event({ taskId: task.id, runId: run.id, type: 'children.created', payload: { count: childIds.length, summary: '已创建并行子会话' } });
        }
        if (task.read_only_reason === 'question_timeout' && task.task_kind === 'coding') {
          const question = platformQuestion(CONFIRM_ASSUMPTIONS_QUESTION)!;
          this.store.patchNode(node.id, { status: 'waiting', ended_at: null });
          const waiting = transitionTask(next.state, next.waitReason, 'ask', task.autonomy_policy);
          this.store.systemPatch(task.id, { state: waiting.state, wait_reason: waiting.waitReason });
          this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
          this.store.openHuman(task.id, 'question', { title: '确认超时假设', questions: [question] });
          this.store.event({ taskId: task.id, runId: run.id, type: 'question.asked', payload: { questions: [question], summary: '写入前需要确认假设' } });
          this.store.event({ taskId: task.id, runId: run.id, type: 'request.opened', payload: { type: 'question', summary: '确认超时假设' } });
        } else {
          this.store.patchNode(this.store.nodeByType(task.id, 'prepare_workspace').id, { status: 'active', started_at: new Date().toISOString() });
        }
      });
      if (childIds.length) {
        if (this.p1Active) await this.reconcileP1Children();
        else {
          await Promise.all(childIds.map((id) => this.dispatch(id, this.store.mustTask(id).lease_epoch)));
          await this.dispatchQueued();
        }
      }
      return;
    }
    this.store.patchNode(awaitNode.id, { status: 'waiting', started_at: new Date().toISOString(), ended_at: null });
    this.enterWait(task.id, 'draft_plan', { plan_version_id: plan.id });
    this.store.openHuman(task.id, 'plan', { title: '确认执行计划', planId: plan.id });
    this.store.event({ taskId: task.id, runId: run.id, type: 'plan.drafted', payload: { planId: plan.id, planHash: plan.plan_hash, summary: '已提出执行计划' } });
    this.store.event({ taskId: task.id, runId: run.id, type: 'request.opened', payload: { type: 'plan', summary: '确认执行计划' } });
  }

  private async prepare(task: TaskRow, nodeId: string): Promise<void> {
    const project = this.projectSnapshot(task);
    const run = this.store.openRun(task.id);
    this.store.systemPatch(task.id, { checkpoint: 'prepare' });
    const attempt = this.store.insertAttempt({ taskId: task.id, runId: run.id, nodeId, kind: 'worker', epoch: task.lease_epoch });
    if (task.task_kind !== 'review' && !this.store.acquireWriteLock(task.id, attempt.id)) {
      this.store.finishAttempt(attempt.id, 'exited', 'lock');
      this.enterWait(task.id, 'block');
      this.store.openHuman(task.id, 'resource', { title: '项目写锁被占用', message: '同一项目同时只允许一个写任务' });
      return;
    }
    const repoPath = this.childInputRepository(task, project);
    const place = task.task_kind === 'review' ? this.workspace.readView({ repoPath, publicNumber: task.public_number, baseSha: task.base_sha! }) : this.workspace.prepare({ repoPath, publicNumber: task.public_number, branch: task.branch, baseSha: task.base_sha! });
    this.store.atomic(() => {
      this.store.finishAttempt(attempt.id, 'exited', 'prepared');
      this.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
      this.store.patchNode(this.store.nodeByType(task.id, this.store.children(task.id).length ? 'await_children' : 'execute').id,
        { status: 'active', started_at: new Date().toISOString(), ended_at: null });
      this.store.systemPatch(task.id, { workspace_path: place.cwd, home_path: place.home, base_sha: place.baseSha });
      this.checkpoint(this.store.mustTask(task.id), run.id, 'stage_done', 1);
      this.store.event({ taskId: task.id, runId: run.id, type: 'timeline.step', payload: { summary: '已准备隔离工作区', stage: 'prepare', runId: run.id } });
    });
  }

  private async runExecute(task: TaskRow, nodeId: string): Promise<boolean> {
    const fresh = this.store.mustTask(task.id);
    const run = this.store.openRun(fresh.id);
    const plan = this.currentPlan(fresh);
    const runner = fresh.autonomy_policy === 'v2_publish' && fresh.selected_runner === 'cloud' ? this.remoteRunner : this.localRunner;
    const resumable = runner.kind === 'cloud' ? this.resumableHandle(fresh, nodeId) : undefined;
    const attempt = resumable ? this.store.mustAttempt(resumable.attempt_id) : this.store.insertAttempt({
      taskId: fresh.id, runId: run.id, nodeId, kind: 'agent', epoch: fresh.lease_epoch,
      ...(fresh.autonomy_policy === 'v2_publish' ? { location: runner.kind, runnerId: runner.id } : {}) });
    if (fresh.task_kind !== 'review' && !this.store.acquireWriteLock(fresh.id, attempt.id)) {
      this.store.finishAttempt(attempt.id, 'exited', 'lock');
      this.enterWait(fresh.id, 'block');
      this.store.openHuman(fresh.id, 'resource', { title: '项目写锁被占用', message: '同一项目同时只允许一个写任务' });
      return true;
    }
    this.store.systemPatch(fresh.id, { checkpoint: 'execute' });
    const rememberEnabled = await this.canRemember(fresh);
    // v3：执行阶段的文件写入与命令都在沙箱内；提供方不可用时在模型回合前失败关闭。
    const reworkSeed = this.reworkSandboxSeed(fresh, run);
    const sandbox = await this.attemptSandbox(fresh, reworkSeed);
    const review = await this.reviewRuntime(fresh);
    const context: AttemptContext = {
      attemptId: attempt.id,
      taskId: fresh.id,
      runId: run.id,
      epoch: fresh.lease_epoch,
      nodeType: 'execute',
      cwd: fresh.workspace_path,
      home: fresh.home_path,
      deadlineAt: new Date(Date.now() + Math.max(1, budgetOf(fresh).maxWallMs - budgetOf(fresh).spentMs)).toISOString(),
      signal: this.controllers.get(fresh.id)?.signal,
      meter: (input) => this.meterModelCost(fresh.id, input.modelCostMilli),
      modelBudgetBlocked: () => this.budgetAborts.get(fresh.id) === 'model_cost',
      gatePolicy: currentGatePolicy(this.store),
      onLoadReceipt: (receipt) => { this.assertEpoch(fresh.id, fresh.lease_epoch); this.store.saveRuntimeReceipt(fresh.id, attempt.id, receipt); },
      ...(rememberEnabled ? { remember: (text: string, scope: 'project' | 'employee', callId: string) => this.remember(fresh, run.id, text, scope, callId) } : {}),
      snapshot: this.snapshot(fresh, plan),
      fence: (epoch) => this.assertEpoch(fresh.id, epoch),
      ...(fresh.autonomy_policy === 'v2_publish' ? { gate: this.gate(fresh, run.id) } : {}),
      ...(fresh.work_kind === 'analysis' || fresh.work_kind === 'release' ? { observe: this.observeRuntime(fresh) } : {}),
      ...(review ? { review } : {}),
    };
    if (sandbox) this.attachSandboxContext(context, sandbox);
    this.attachTeamToolkit(context, task);
    this.attachReleaseToolkit(context, fresh);
    const result = resumable ? await this.remoteRunner.resume(context, resumable.id)
      : await (fresh.autonomy_policy === 'v2_publish' ? runner : this.runtime).run(context);
    this.assertEpoch(fresh.id, fresh.lease_epoch);
    if (result.type === 'deferred') return true;
    if (result.type === 'submit_release') {
      // 发布记录：平台核对目标、提交与回看观察；没有成功观察时记录只能是异常。
      this.store.finishAttempt(attempt.id, 'exited', 'submit_release');
      this.checkpoint(fresh, run.id, 'stage_done', 2);
      this.finishRelease(fresh, result.record, run.id, nodeId);
      return true;
    }
    if (result.type === 'gate_pending') {
      this.store.finishAttempt(attempt.id, 'exited', 'gate');
      this.store.patchNode(nodeId, { status: 'waiting', ended_at: null });
      this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
      const next = transitionTask(fresh.state, fresh.wait_reason, 'gate_open', fresh.autonomy_policy);
      this.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason });
      this.store.event({ taskId: fresh.id, runId: run.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: result.gateId } });
      return true;
    }
    if (result.type === 'submit_analysis') {
      // 分析报告先落草稿，由 `verifyReport` 做平台引用与可信度校验后才成为交付。
      if (fresh.work_kind !== 'analysis') throw new RdError(ErrorCodes.unauthorized_action, '只有分析类工作项可以提交分析报告');
      this.store.finishAttempt(attempt.id, 'exited', 'submit_analysis');
      this.checkpoint(fresh, run.id, 'stage_done', 2);
      this.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
      this.store.putArtifact({ taskId: fresh.id, deliveryVersion: fresh.delivery_version || 1, kind: 'report_draft', path: '', sha256: '', baseSha: fresh.base_sha!, data: result.report });
      this.store.patchNode(this.store.nodeByType(fresh.id, 'verify').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
      this.store.systemPatch(fresh.id, { state: 'verifying', wait_reason: null, checkpoint: 'verify' });
      this.store.event({ taskId: fresh.id, runId: run.id, type: 'timeline.step', payload: { summary: '已提交分析报告，等待平台校验', stage: 'execute', runId: run.id } });
      return false;
    }
    if (result.type === 'submit_report' && fresh.task_kind === 'review' && fresh.work_kind !== 'release') {
      this.store.finishAttempt(attempt.id, 'exited', 'submit_report');
      this.checkpoint(fresh, run.id, 'stage_done', 2);
      this.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
      this.store.putArtifact({ taskId: fresh.id, deliveryVersion: fresh.delivery_version || 1, kind: 'report_draft', path: '', sha256: '', baseSha: fresh.base_sha!, data: result.report });
      this.store.patchNode(this.store.nodeByType(fresh.id, 'verify').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
      this.store.systemPatch(fresh.id, { state: 'verifying', wait_reason: null, checkpoint: 'verify' });
      return false;
    }
    if (fresh.task_kind === 'review' || result.type !== 'submit_delivery') throw new RdError(ErrorCodes.unauthorized_action, '执行节点必须提交交付意图');
    // v3：候选从沙箱导出，校验摘要后导入控制面工作区；发布路径（验证、发布器）保持不变。
    let actualSha: string;
    if (sandbox) {
      const exported = await sandbox.provider.exportCandidate(sandbox.sandboxId, fresh.base_sha!);
      if (contentHash(readFileSync(exported.bundlePath)) !== exported.digest) throw new RdError(ErrorCodes.validation, '候选摘要校验失败');
      if (exported.headSha !== result.claimedSha) throw new RdError(ErrorCodes.validation, '提交与沙箱内实际提交不匹配');
      actualSha = importCandidate({ path: exported.bundlePath, digest: exported.digest, cwd: fresh.workspace_path!, home: fresh.home_path!,
        expectedCurrent: reworkSeed?.sha ?? fresh.base_sha! });
    } else {
      actualSha = gitOk(fresh.workspace_path!, ['rev-parse', 'HEAD'], fresh.home_path!);
    }
    if (actualSha !== result.claimedSha) throw new RdError(ErrorCodes.validation, '提交与实际工作区不匹配');
    this.store.putArtifact({ taskId: fresh.id, deliveryVersion: fresh.delivery_version || 1, kind: 'candidate', path: '', sha256: '', baseSha: fresh.base_sha!, data: { claimedSha: result.claimedSha } });
    this.store.finishAttempt(attempt.id, 'exited', 'submit_delivery');
    this.checkpoint(fresh, run.id, 'stage_done', 2);
    this.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString(), output: { claimedSha: result.claimedSha, changedPaths: result.changedPaths } });
    this.store.patchNode(this.store.nodeByType(fresh.id, 'verify').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
    const next = transitionTask(this.store.mustTask(fresh.id).state, this.store.mustTask(fresh.id).wait_reason, 'start_verify', fresh.autonomy_policy);
    this.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason, checkpoint: 'verify' });
    this.store.event({ taskId: fresh.id, runId: run.id, type: 'timeline.step', payload: { summary: '已提交交付意图，等待平台验证', stage: 'execute', runId: run.id } });
    this.store.event({ taskId: fresh.id, runId: run.id, type: 'verify.started', payload: { claimedSha: result.claimedSha, summary: '开始平台验证' } });
    return false;
  }

  private async runVerify(task: TaskRow): Promise<void> {
    const fresh = this.store.mustTask(task.id);
    const plan = this.currentPlan(fresh);
    const project = this.projectSnapshot(fresh);
    const run = this.store.openRun(fresh.id);
    const node = this.store.nodeByType(fresh.id, 'verify');
    const attempt = this.store.insertAttempt({ taskId: fresh.id, runId: run.id, nodeId: node.id, kind: 'verify', epoch: fresh.lease_epoch });
    if (!fresh.workspace_path || !fresh.home_path || !fresh.base_sha) {
      throw new RdError(ErrorCodes.conflict, '工作区缺失，不能验证');
    }
    this.store.systemPatch(fresh.id, { checkpoint: 'verify' });
    if (fresh.task_kind === 'review') {
      try { await this.verifyReport(fresh, plan, node.id, attempt.id); this.checkpoint(fresh, run.id, 'verify_done', 3); }
      catch (error) {
        if (!(error instanceof ReviewReportError)) throw error;
        this.assertEpoch(fresh.id, fresh.lease_epoch);
        this.checkpoint(fresh, run.id, 'verify_done', 3);
        const budget = inheritBudget(budgetOf(this.store.mustTask(fresh.id)));
        budget.verifyFails += 1;
        this.store.finishAttempt(attempt.id, 'exited', error.code);
        this.store.systemPatch(fresh.id, { budget_json: JSON.stringify(budget), checkpoint: 'execute', failure_json: JSON.stringify({ code: error.code, message: error.message, retryable: true, recoveryAction: 'retry' }) });
        if (budget.verifyFails >= budget.maxVerifyFails) throw error;
        this.store.patchNode(node.id, { status: 'pending', ended_at: null });
        this.store.patchNode(this.store.nodeByType(fresh.id, 'execute').id, { status: 'active', ended_at: null });
        this.store.systemPatch(fresh.id, { state: 'running', wait_reason: null });
      }
      return;
    }
    const candidate = this.store.artifacts(fresh.id).find((item) => item.kind === 'candidate');
    const claimedSha = candidate ? (JSON.parse(candidate.data_json) as { claimedSha: string }).claimedSha : undefined;
    const attemptSnapshot = this.snapshot(fresh, plan);
    let result: VerifyResult;
    if (this.sandboxBackendOf(fresh) === 'sandbox') {
      // v3：检测点二（候选导入时，权威检测点）→ 独立验证沙箱执行项目命令；控制面本机不运行候选代码。
      if (!claimedSha) throw new RdError(ErrorCodes.conflict, '候选缺失，不能验证');
      if (fresh.autonomy_policy === 'v2_publish') {
        try {
          openCandidateGates({ repoPath: fresh.workspace_path, home: fresh.home_path, baseSha: fresh.base_sha, candidateSha: claimedSha,
            allowedPaths: JSON.parse(plan.allowed_paths_json) as string[], protectedPaths: attemptSnapshot.protectedPaths,
            migrationDirs: attemptSnapshot.migrationDirs, policy: currentGatePolicy(this.store),
            gate: this.gate(fresh, run.id, true) });
        } catch (error) {
          if (error instanceof GatePendingError) {
            this.store.patchNode(node.id, { status: 'waiting', ended_at: null });
            this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
            const next = transitionTask(fresh.state, fresh.wait_reason, 'gate_open', fresh.autonomy_policy);
            this.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason });
            this.store.event({ taskId: fresh.id, runId: run.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: error.gateId } });
            return;
          }
          if (error instanceof RdError && error.code === ErrorCodes.unauthorized_action) {
            // 拒绝后候选作废（保留拒绝记录），沙箱不在此处回收，供返工。
            this.store.putArtifact({ taskId: fresh.id, deliveryVersion: fresh.delivery_version || 1, kind: 'candidate_rejected', path: '',
              sha256: '', baseSha: fresh.base_sha!, data: { claimedSha, reason: error.message } });
            this.store.event({ taskId: fresh.id, runId: run.id, type: 'candidate.rejected', payload: { claimedSha, summary: '候选被拒绝，候选作废；沙箱保留供返工' } });
            this.store.audit('candidate.rejected', '候选检测未获批准，候选作废，沙箱保留供返工', { taskId: fresh.id });
          }
          throw error;
        }
      }
      const provider = this.sandboxProvider;
      if (!provider) throw new RdError(ErrorCodes.not_ready, '验证沙箱提供方不可用，不能验证', { reason: 'sandbox_provider_not_configured' });
      const bundle = exportBundle(fresh.workspace_path, fresh.home_path, this.workspace.dataDir, claimedSha);
      let verifySandboxId: string | undefined;
      const sandboxResult = await runSandboxVerification({
        provider, taskId: fresh.id, employeeId: fresh.employee_id, epoch: fresh.lease_epoch,
        egress: this.sandboxEgress(project), limits: SANDBOX_LIMITS,
        baseSha: fresh.base_sha, candidateSha: claimedSha, bundle,
        commands: attemptSnapshot.commands ?? [], acceptance: JSON.parse(plan.acceptance_json) as string[],
        acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as PlanDraft['acceptanceChecks'],
        allowedPaths: JSON.parse(plan.allowed_paths_json) as string[], protectedPaths: attemptSnapshot.protectedPaths,
        controlPlane: { cwd: fresh.workspace_path, home: fresh.home_path },
        signal: this.controllers.get(fresh.id)?.signal,
        hooks: {
          onAcquired: (handle) => {
            verifySandboxId = this.store.v3.insertSandbox({ id: handle.sandboxId, taskId: fresh.id, employeeId: fresh.employee_id, purpose: 'verify',
              provider: provider.id, remoteRef: handle.remoteRef, state: 'acquiring', imageRef: provider.describe().id, baseSha: fresh.base_sha! }).id;
            this.recordReworkSandbox(fresh.id, fresh.lease_epoch, verifySandboxId);
          },
          onReady: (sandboxId) => { this.store.v3.updateSandbox(sandboxId, { state: 'ready' }); },
          onImportFailed: (sandboxId) => { this.store.v3.updateSandbox(sandboxId, { state: 'failed', releasedAt: new Date().toISOString() }); },
          onReleased: (sandboxId, confirmed) => {
            this.store.v3.updateSandbox(sandboxId, { state: confirmed ? 'released' : 'release_unconfirmed', releasedAt: confirmed ? new Date().toISOString() : null });
          },
        },
      });
      result = sandboxResult;
      this.assertEpoch(fresh.id, fresh.lease_epoch);
      const sandboxRunner = describeSandboxVerifyRunner(provider);
      this.store.audit('verify.runner', `项目命令执行单元 ${sandboxRunner.id}@${sandboxRunner.version}（${sandboxResult.unavailable ? '提供方不可用，未回退本机' : '独立验证沙箱'}）`, { taskId: fresh.id });
      if (verifySandboxId) {
        this.store.event({ taskId: fresh.id, runId: run.id, type: 'sandbox.verified', payload: {
          sandboxId: verifySandboxId, passed: sandboxResult.passed, released: sandboxResult.released,
          summary: sandboxResult.unavailable ? '验证沙箱不可用，验证失败关闭' : sandboxResult.passed ? '验证沙箱通过' : '验证沙箱未通过' } });
      }
    } else {
      // Authoritative mass-deletion detection on the candidate commit, before independent verification runs.
      if (fresh.autonomy_policy === 'v2_publish') {
        const candidateSha = claimedSha ?? gitOk(fresh.workspace_path, ['rev-parse', 'HEAD'], fresh.home_path);
        const deletion = deletionStats(deletionEntriesFromCommit({ repoPath: fresh.workspace_path, home: fresh.home_path, baseSha: fresh.base_sha, candidateSha }));
        const rules = deletionGateRules(deletion, currentGatePolicy(this.store), attemptSnapshot.protectedPaths ?? []);
        if (rules.length && deletion.files.length) {
          try {
            this.gate(fresh, run.id, true)({ action: { kind: 'delete_paths', paths: deletion.files, deletedLines: deletion.deletedLines }, ruleIds: rules });
          } catch (error) {
            if (!(error instanceof GatePendingError)) throw error;
            this.store.patchNode(node.id, { status: 'waiting', ended_at: null });
            this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
            const next = transitionTask(fresh.state, fresh.wait_reason, 'gate_open', fresh.autonomy_policy);
            this.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason });
            this.store.event({ taskId: fresh.id, runId: run.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: error.gateId } });
            return;
          }
        }
      }
      result = await verifyCandidate({ repoPath: project.repo_path, worktree: fresh.workspace_path, home: fresh.home_path,
        baseSha: fresh.base_sha, claimedSha, allowedPaths: JSON.parse(plan.allowed_paths_json) as string[],
        protectedPaths: attemptSnapshot.protectedPaths, acceptance: JSON.parse(plan.acceptance_json) as string[],
        acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as PlanDraft['acceptanceChecks'],
        commands: attemptSnapshot.commands, cacheRoot: join(this.workspace.dataDir, 'dependency-cache', project.id), environmentVersion: attemptSnapshot.configBinding?.environmentVersion, testCommands: JSON.parse(project.test_commands_json) as string[],
        signal: this.controllers.get(fresh.id)?.signal });
      this.assertEpoch(fresh.id, fresh.lease_epoch);
      // X5: record which execution unit served the verification. The runner description is not part
      // of the evidence contract yet (X6); it is only written to the server-side audit log.
      const selectedRunner = describeSelectedRunner();
      this.store.audit('verify.runner', `项目命令执行单元 ${selectedRunner.id}@${selectedRunner.version}`, { taskId: fresh.id });
    }
    const deliveryVersion = fresh.delivery_version > 0 ? fresh.delivery_version : 1;
    const evidence = this.store.insertEvidence({
      taskId: fresh.id,
      deliveryVersion,
      planVersionId: plan.id,
      commitSha: result.commitSha,
      baseSha: result.baseSha,
      tests: result.tests,
      rangeCheck: result.rangeCheck,
      checks: result.checks,
      replayCmd: result.replayCmd,
      passed: result.passed,
    });
    this.store.putArtifact({ taskId: fresh.id, evidenceId: evidence.id, deliveryVersion, kind: 'coding_diff', path: '', sha256: evidence.commit_sha, baseSha: evidence.base_sha, data: result.codingArtifacts });
    if (result.dependencyCache) this.store.putArtifact({ taskId: fresh.id, evidenceId: evidence.id, deliveryVersion, kind: 'dependency_cache', path: '', sha256: result.dependencyCache.restore.key, baseSha: fresh.base_sha, data: result.dependencyCache });
    this.store.finishAttempt(attempt.id, 'exited', result.passed ? 'pass' : 'fail');
    this.checkpoint(fresh, run.id, 'verify_done', 3);
    this.store.event({
      taskId: fresh.id,
      runId: run.id,
      type: 'verify.finished',
      payload: {
        sha: result.commitSha,
        rangeCheck: result.rangeCheck,
        tests: result.tests,
        passed: result.passed,
        evidenceId: evidence.id,
        summary: result.passed ? '平台验证通过' : '平台验证未通过',
      },
    });
    if (!result.passed) {
      const budget = inheritBudget(budgetOf(fresh));
      budget.verifyFails += 1;
      const auto = budget.verifyFails < budget.maxVerifyFails;
      this.store.systemPatch(fresh.id, { budget_json: JSON.stringify(budget), delivery_version: deliveryVersion });
      if (auto) {
        const next = transitionTask('verifying', null, 'verify_retry', fresh.autonomy_policy);
        this.store.patchNode(node.id, { status: 'pending', ended_at: null });
        // Enterprise rework edits the rejected aggregate in the root sandbox. Its old
        // children describe the first delivery, not the newer candidate being repaired.
        const treeDelivery = (!this.p1Active || deliveryVersion === 1) && this.store.children(fresh.id).length > 0;
        this.store.patchNode(this.store.nodeByType(fresh.id, treeDelivery ? 'integrate' : 'execute').id,
          { status: 'active', started_at: new Date().toISOString(), ended_at: null });
        this.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason, checkpoint: 'execute' });
        return;
      }
      const failed = transitionTask('verifying', null, 'verify_fail', fresh.autonomy_policy);
      this.store.patchNode(node.id, { status: 'failed', ended_at: new Date().toISOString() });
      this.endRun(fresh.id, 'failed', 'verify');
      this.store.releaseSlot(fresh.id);
      // Y1-8: record a platform failure code so the home failure summary says "验证未通过" with
      // fixed copy instead of the generic sentence. Retry stays available (retryable: true).
      this.store.systemPatch(fresh.id, { state: failed.state, wait_reason: failed.waitReason,
        failure_json: JSON.stringify({ code: 'verification_failed', message: '平台验证未通过；已保留证据供人工核对',
          retryable: true, recoveryAction: 'retry', checkpoint: fresh.checkpoint }) });
      this.onSessionSettled(fresh.id);
      this.store.audit('task.verify_failed', '验证失败，已交给人', { taskId: fresh.id });
      return;
    }
    let mr: PublishResult | null = null;
    if (plan.delivery === 'push' || plan.delivery === 'merge_request') {
      if (fresh.autonomy_policy === 'v2_publish') {
        try {
          this.gate(fresh, run.id, true)({ action: { kind: 'push', branch: fresh.branch }, ruleIds: ['push_branch'] });
        } catch (error) {
          if (!(error instanceof GatePendingError)) throw error;
          this.store.patchNode(node.id, { status: 'waiting', ended_at: null });
          this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
          const next = transitionTask('verifying', null, 'gate_open', fresh.autonomy_policy);
          this.store.systemPatch(fresh.id, { state: next.state, wait_reason: next.waitReason });
          this.store.event({ taskId: fresh.id, runId: run.id, type: 'task.updated', payload: { summary: '等待人工确认', gateId: error.gateId } });
          return;
        }
      }
      if (fresh.autonomy_policy === 'v2_publish') {
        try {
          mr = await this.reconcilePublish(fresh, plan, evidence);
        } catch (error) {
          // R2: an unknown publish outcome is a dedicated wait state, not an execution failure.
          if (!(error instanceof RdError) || error.details?.outcome !== 'unknown') throw error;
          this.enterPublishWait(fresh.id, typeof error.details.operation === 'string' ? error.details.operation : 'publish');
          return;
        }
      } else {
        mr = await this.reconcilePublish(fresh, plan, evidence);
      }
    }
    this.store.atomic(() => this.finishCodingDelivery(fresh, plan, evidence, run, node, mr, deliveryVersion));
  }

  /** Shared delivery tail: frozen artifacts, nodes, Run, review hand-off. `publishedAlready` is used after an out-of-band publish confirmation. */
  private finishCodingDelivery(fresh: TaskRow, plan: PlanRow, evidence: EvidenceRow, run: RunRow, node: NodeRow,
    mr: PublishResult | null, deliveryVersion: number, publishedAlready = false): void {
    const frozenEvidence = this.evidenceJson(evidence);
    const abandonedChildren = this.store.children(fresh.id).filter((child) => child.state === 'cancelled')
      .map((child) => ({ childKey: child.child_key, goal: child.goal }));
    this.store.putArtifact({ taskId: fresh.id, evidenceId: evidence.id, deliveryVersion, kind: 'coding_delivery', path: '', sha256: evidence.commit_sha, baseSha: fresh.base_sha!,
      data: { mr, evidence: frozenEvidence, codingArtifacts: frozenEvidence.codingArtifacts, ...(abandonedChildren.length ? { abandonedChildren } : {}) } });
    this.store.patchNode(node.id, { status: 'succeeded', ended_at: new Date().toISOString() });
    const publish = this.store.nodeByType(fresh.id, 'publish');
    this.store.patchNode(publish.id, { status: plan.delivery === 'diff' ? 'skipped' : 'succeeded', ended_at: new Date().toISOString() });
    const review = this.store.nodeByType(fresh.id, 'await_review');
    this.store.patchNode(review.id, { status: 'waiting', started_at: new Date().toISOString(), ended_at: null });
    const passed = publishedAlready
      ? { state: 'review' as TaskState, waitReason: 'review' as WaitReason }
      : transitionTask(this.store.mustTask(fresh.id).state, null, 'verify_pass', fresh.autonomy_policy);
    const runRow = this.store.openRun(fresh.id);
    this.store.patchRun(runRow.id, { status: 'waiting', ended_at: null });
    this.store.releaseSlot(fresh.id);
    this.store.systemPatch(fresh.id, { state: passed.state, wait_reason: passed.waitReason, delivery_version: deliveryVersion });
    if (fresh.parent_task_id) {
      const done = transitionTask(passed.state, passed.waitReason, 'mark_done', fresh.autonomy_policy);
      this.store.patchNode(review.id, { status: 'succeeded', ended_at: new Date().toISOString() });
      this.store.patchRun(runRow.id, { status: 'succeeded', ended_at: new Date().toISOString(), end_reason: 'handed_to_parent' });
      this.store.systemPatch(fresh.id, { state: done.state, wait_reason: done.waitReason });
      this.store.audit('session.handed_to_parent', '已将验证通过的候选交回父会话', { taskId: fresh.id });
      this.store.event({ taskId: fresh.id, runId: run.id, type: 'session.handed_to_parent', payload: { summary: '已交回父会话', evidenceId: evidence.id } });
      this.onSessionSettled(fresh.id);
      return;
    }
    this.store.openHuman(fresh.id, 'review', { title: '待验收', evidenceId: evidence.id });
    if (mr) {
      this.store.event({
        taskId: fresh.id,
        runId: run.id,
        type: 'mr.updated',
        payload: { iid: mr.iid, url: mr.url, simulated: mr.simulated, sha: mr.sha, summary: mr.simulated ? '已记录模拟 MR' : '已创建或更新 MR' },
      });
    }
    this.store.event({ taskId: fresh.id, runId: run.id, type: 'request.opened', payload: { type: 'review', evidenceId: evidence.id, summary: '待验收' } });
  }

  private async verifyReport(task: TaskRow, plan: PlanRow, nodeId: string, attemptId: string) {
    if (task.work_kind === 'analysis') {
      await this.verifyAnalysisReport(task, plan, nodeId, attemptId);
      return;
    }
    // v3 评审工作项（沙箱后端）：平台验证 + 分级报告 + 发布评论；v2 只读评审保持原语义。
    const v3Review = this.sandboxBackendOf(task) === 'sandbox' && task.work_kind === 'review';
    const draft = this.store.artifacts(task.id).find((item) => item.kind === 'report_draft');
    if (!draft || !task.base_sha || !task.workspace_path || !task.home_path) throw new Error('report.missing');
    if (gitOk(task.workspace_path, ['status', '--porcelain'], task.home_path) || gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path) !== task.base_sha) throw new Error('report.workspace_modified');
    const context = JSON.parse(plan.context_json) as { requiredSectionIds?: unknown };
    const requiredSectionIds = Array.isArray(context.requiredSectionIds) && context.requiredSectionIds.every((value) => typeof value === 'string') ? context.requiredSectionIds as string[] : undefined;
    if (!requiredSectionIds?.length) throw new RdError(ErrorCodes.validation, '评审计划缺少必需覆盖章节');
    this.store.systemPatch(task.id, { checkpoint: 'execute' });
    const platform = v3Review ? await this.verifyReviewPlatform(task) : undefined;
    const result = await verifyReviewReport({
      report: JSON.parse(draft.data_json) as ReviewReport, repoPath: task.workspace_path, baseSha: task.base_sha, home: task.home_path,
      requiredSectionIds, requireFindingLevels: v3Review,
    });
    this.assertEpoch(task.id, task.lease_epoch);
    const deliveryVersion = task.delivery_version || 1;
    const evidence = this.store.insertEvidence({ taskId: task.id, deliveryVersion, planVersionId: plan.id, commitSha: task.base_sha, baseSha: task.base_sha,
      tests: platform?.tests ?? [], rangeCheck: 'pass', checks: [...(platform?.checks ?? []), ...result.checks],
      replayCmd: platform ? '(平台在独立验证沙箱运行项目验证命令)' : '(只读审查，不执行仓库命令)', passed: true });
    const directory = join(this.workspace.dataDir, 'artifacts', task.public_number, `v${deliveryVersion}`);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, 'review.json');
    writeFileSync(path, JSON.stringify(result.report, null, 2), { mode: 0o600 });
    writeFileSync(join(directory, 'review.md'), renderReviewReport(result.report), { mode: 0o600 });
    this.store.putArtifact({ taskId: task.id, evidenceId: evidence.id, deliveryVersion, kind: 'report', path, sha256: result.reportHash, baseSha: task.base_sha, data: result.report });
    this.store.finishAttempt(attemptId, 'exited', 'report_integrity_pass');
    this.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
    this.store.patchNode(this.store.nodeByType(task.id, 'publish').id, { status: 'skipped', ended_at: new Date().toISOString() });
    const reviewNode = this.store.nodeByType(task.id, 'await_review');
    this.store.patchNode(reviewNode.id, { status: 'waiting', started_at: new Date().toISOString() });
    this.store.patchRun(this.store.openRun(task.id).id, { status: 'waiting', ended_at: null });
    this.store.releaseSlot(task.id);
    if (v3Review) {
      // 评论发布期间保持 `verifying`；结果不明先只读回读，再只补缺失的（技术方案 7.2 第 5 步）。
      const target = this.parseReviewTarget(task.target_json ? JSON.parse(task.target_json) : null);
      let comments: number;
      try {
        comments = await this.publishReviewComments(task, target, result.report, deliveryVersion);
      } catch (error) {
        if (error instanceof RdError && error.details?.outcome === 'unknown') {
          this.enterPublishWait(task.id, 'post_review');
          return;
        }
        throw error;
      }
      // 评审类默认不需要人审：评论发出后到 done，保留可写返工意见的入口。
      this.store.systemPatch(task.id, { state: 'review', wait_reason: 'review', delivery_version: deliveryVersion, failure_json: null });
      this.store.patchNode(reviewNode.id, { status: 'succeeded', ended_at: new Date().toISOString() });
      this.store.resolveHuman(task.id, 'review');
      const done = transitionTask('review', 'review', 'mark_done', task.autonomy_policy);
      this.store.systemPatch(task.id, { state: done.state, wait_reason: done.waitReason });
      this.store.event({ taskId: task.id, runId: null, type: 'review.published',
        payload: { iid: target.iid, comments, summary: `已以员工账号发出 ${comments} 条评审意见` } });
      this.store.audit('review.published', `评审意见已发到 MR !${target.iid}`, { taskId: task.id });
      this.onSessionSettled(task.id);
      return;
    }
    this.store.systemPatch(task.id, { state: 'review', wait_reason: 'review', delivery_version: deliveryVersion, failure_json: null });
    this.store.openHuman(task.id, 'review', { title: '审查报告待验收', evidenceId: evidence.id });
    this.store.event({ taskId: task.id, runId: this.store.openRun(task.id).id, type: 'request.opened', payload: { type: 'review', evidenceId: evidence.id, summary: '报告证据完整性通过，语义结论待验收' } });
  }

  /**
   * 评审的平台验证（PRD FR-6.7 / 技术方案 7.2 第 2 条）：在独立的验证沙箱对冻结的
   * MR 头提交运行项目 test 命令，结果作为证据提供给员工。提供方不可用即失败关闭。
   */
  private async verifyReviewPlatform(task: TaskRow): Promise<{ tests: unknown[]; checks: ReviewCheck[] }> {
    const project = this.projectSnapshot(task);
    const commands = JSON.parse(project.commands_json) as ProjectCommand[];
    if (!commands.some((command) => command.kind === 'test')) {
      return { tests: [], checks: [{ text: '平台验证', result: 'unverified', basis: '项目未配置验证命令；评审结论只基于只读代码证据' }] };
    }
    const provider = this.sandboxProvider;
    if (!provider) throw new RdError(ErrorCodes.not_ready, '验证沙箱提供方不可用，评审不能验证', { reason: 'sandbox_provider_not_configured' });
    if (!task.base_sha || !task.workspace_path || !task.home_path) throw new RdError(ErrorCodes.conflict, '工作区缺失，不能验证');
    const bundle = exportBundle(task.workspace_path, task.home_path, this.workspace.dataDir, task.base_sha);
    const result = await runSandboxVerification({
      provider, taskId: task.id, employeeId: task.employee_id, epoch: task.lease_epoch,
      egress: this.sandboxEgress(project), limits: SANDBOX_LIMITS,
      baseSha: task.base_sha, candidateSha: task.base_sha, bundle, commands,
      acceptance: [], acceptanceChecks: [], allowedPaths: ['**'], protectedPaths: [],
      controlPlane: { cwd: task.workspace_path, home: task.home_path },
      signal: this.controllers.get(task.id)?.signal,
      hooks: {
        onAcquired: (handle) => { this.store.v3.insertSandbox({ id: handle.sandboxId, taskId: task.id, employeeId: task.employee_id, purpose: 'verify',
          provider: provider.id, remoteRef: handle.remoteRef, state: 'acquiring', imageRef: provider.describe().id, baseSha: task.base_sha! });
          this.recordReworkSandbox(task.id, task.lease_epoch, handle.sandboxId); },
        onReady: (sandboxId) => { this.store.v3.updateSandbox(sandboxId, { state: 'ready' }); },
        onImportFailed: (sandboxId) => { this.store.v3.updateSandbox(sandboxId, { state: 'failed', releasedAt: new Date().toISOString() }); },
        onReleased: (sandboxId, confirmed) => {
          this.store.v3.updateSandbox(sandboxId, { state: confirmed ? 'released' : 'release_unconfirmed', releasedAt: confirmed ? new Date().toISOString() : null });
        },
      },
    });
    this.assertEpoch(task.id, task.lease_epoch);
    if (result.unavailable) throw new RdError(ErrorCodes.not_ready, '验证沙箱不可用，评审未通过', { reason: 'sandbox_provider_unavailable' });
    const runner = describeSandboxVerifyRunner(provider);
    this.store.audit('verify.runner', `项目命令执行单元 ${runner.id}@${runner.version}（评审：独立验证沙箱）`, { taskId: task.id });
    const testIds = new Set(commands.filter((command) => command.kind === 'test').map((command) => command.id));
    const tests = result.tests.filter((record) => testIds.has(record.commandId));
    const testsPassed = tests.length > 0 && tests.every((test) => test.status === 'pass') && result.checks.at(-1)?.result === 'pass';
    return {
      tests: result.tests,
      checks: [{
        text: '平台在独立验证沙箱对 MR 头提交运行项目验证命令',
        result: tests.some((test) => test.status === 'fail') ? 'fail' : testsPassed ? 'pass' : 'unverified',
        basis: '命令结果只证明执行过的检查；评审语义结论仍需人工验收',
      }, ...result.checks],
    };
  }

  /**
   * 发布评审意见：先按平台 `mr_comments` 幂等记录补发缺失的评论（同一 finding key 不重复），
   * 结果不明抛 `conflict{outcome:'unknown'}`，由 waiting/publish 的只读核对补齐。
   */
  private async publishReviewComments(task: TaskRow, target: { iid: number; headSha?: string }, report: ReviewReport, deliveryVersion: number): Promise<number> {
    const codeHost = this.codeHost;
    if (!codeHost) throw new RdError(ErrorCodes.not_ready, '代码托管提供方不可用，不能发布评审意见', { reason: 'code_host_not_configured' });
    const project = this.projectSnapshot(task);
    const projectRef = codeHostProjectRef(project);
    const notes = reviewNotes({ publicNumber: task.public_number, deliveryVersion, report });
    const existing = new Set(this.store.v3.mrComments(task.id, deliveryVersion).map((row) => row.finding_key));
    const missing = notes.filter((note) => !existing.has(note.key));
    const opKey = this.reviewCommentsOpKey(task.id, deliveryVersion);
    this.store.upsertOp({ taskId: task.id, kind: 'review_comments', key: opKey, requestHash: requestHash({ taskId: task.id, deliveryVersion, keys: notes.map((note) => note.key).sort() }), state: 'pending', result: null });
    try {
      const posted = missing.length ? await codeHost.postReview(projectRef, target.iid, target.headSha!, missing, this.reviewAccount(task)) : [];
      for (const note of posted) this.store.v3.insertMrComment({ taskId: task.id, deliveryVersion, findingKey: note.key, remoteNoteId: note.noteId });
      this.store.updateOp(opKey, 'done', { operation: 'post_review', comments: notes.length });
      return notes.length;
    } catch (error) {
      const unknown = error instanceof RdError && error.details?.outcome === 'unknown';
      this.store.updateOp(opKey, unknown ? 'unknown' : 'failed', { operation: 'post_review' });
      throw error;
    }
  }

  /** 分析工作项的必需系统：项目下全部 monitor / log 记录 + 告警来源的 systemId（技术方案 7.3 第 1 条）。 */
  private requiredSystemIds(task: TaskRow): string[] {
    const project = this.store.mustProject(task.project_id);
    const ids = this.store.v3.systemsForProject(project.id)
      .filter((system) => system.kind === 'monitor' || system.kind === 'log').map((system) => system.id);
    const target = task.target_json ? JSON.parse(task.target_json) as WorkTarget : null;
    if (target?.type === 'alert' && target.systemId && !ids.includes(target.systemId)) ids.push(target.systemId);
    return ids;
  }

  /**
   * 分析报告的平台校验（技术方案 7.3）：引用必须是平台留存的观察 / 固定基线的代码位置 /
   * 平台读到过的变更；可信度不高于平台上限；`unreadSystems` 由平台填写；全部必需系统
   * 都失败时工作项失败并写“没有结论”。
   */
  private async verifyAnalysisReport(task: TaskRow, plan: PlanRow, nodeId: string, attemptId: string): Promise<void> {
    const draft = this.store.artifacts(task.id).find((item) => item.kind === 'report_draft');
    if (!draft) throw new Error('report.missing');
    const parsed = AnalysisReport.safeParse(JSON.parse(draft.data_json));
    if (!parsed.success) throw new AnalysisReportFailure('validation', `分析报告字段不合法：${parsed.error.issues.map((issue) => issue.message).join('；')}`);
    const report = parsed.data;
    this.store.systemPatch(task.id, { checkpoint: 'execute' });
    const requiredSystems = this.requiredSystemIds(task);
    if (requiredSystems.length === 0) throw new AnalysisReportFailure('validation', '项目没有登记监控 / 日志系统，没有可分析的必需系统');
    const observations = this.observations.successfulObservationIds(task.id);
    const changes = this.recentChangeRefs.get(task.id) ?? new Set<string>();
    const issues = analysisReportIssues(report, { observations, changes });
    if (issues.length) throw new AnalysisReportFailure('validation', `分析报告引用校验未通过（${issues.join('、')}）：已确认结论只能引用平台留存的观察、固定基线的代码位置或平台读到过的变更`);
    const readSystems = this.observations.readSystems(task.id);
    const ceiling = confidenceCeiling({ requiredSystems, readSystems, claims: report.claims });
    const confidenceRank = { low: 0, medium: 1, high: 2 } as const;
    if (confidenceRank[report.confidence] > confidenceRank[ceiling]) throw new AnalysisReportFailure('validation', `分析结论可信度 ${report.confidence} 超过平台上限 ${ceiling}`);
    // 全部必需系统都读取失败：工作项失败并写固定文案（不产出“没有依据的结论”）。
    if (!readSystems.some((systemId) => requiredSystems.includes(systemId))) {
      throw new AnalysisReportFailure('observe_unavailable', OBSERVE_UNAVAILABLE_MESSAGE);
    }
    const platformReport: AnalysisReport = { ...report, unreadSystems: requiredSystems.filter((systemId) => !readSystems.includes(systemId)) };
    const deliveryVersion = task.delivery_version || 1;
    const evidence = this.store.insertEvidence({
      taskId: task.id, deliveryVersion, planVersionId: plan.id, commitSha: task.base_sha!, baseSha: task.base_sha!,
      tests: [], rangeCheck: 'pass', checks: [], replayCmd: '(只读分析，不执行仓库命令)', passed: true,
    });
    const directory = join(this.workspace.dataDir, 'artifacts', task.public_number, `v${deliveryVersion}`);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, 'analysis.json');
    const serialized = JSON.stringify(platformReport, null, 2);
    writeFileSync(path, serialized, { mode: 0o600 });
    writeFileSync(join(directory, 'analysis.md'), renderAnalysisReport(platformReport), { mode: 0o600 });
    this.store.putArtifact({ taskId: task.id, evidenceId: evidence.id, deliveryVersion, kind: 'report', path, sha256: contentHash(serialized), baseSha: task.base_sha!, data: platformReport });
    this.store.finishAttempt(attemptId, 'exited', 'analysis_report_integrity_pass');
    this.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
    this.store.patchNode(this.store.nodeByType(task.id, 'publish').id, { status: 'skipped', ended_at: new Date().toISOString() });
    this.store.patchNode(this.store.nodeByType(task.id, 'await_review').id, { status: 'waiting', started_at: new Date().toISOString() });
    this.store.patchRun(this.store.openRun(task.id).id, { status: 'waiting', ended_at: null });
    this.store.releaseSlot(task.id);
    this.store.systemPatch(task.id, { state: 'review', wait_reason: 'review', delivery_version: deliveryVersion, failure_json: null });
    this.store.openHuman(task.id, 'review', { title: '分析报告待验收', evidenceId: evidence.id });
    this.store.event({ taskId: task.id, runId: this.store.openRun(task.id).id, type: 'request.opened', payload: { type: 'review', evidenceId: evidence.id, summary: '分析报告引用与可信度通过平台校验，结论待验收' } });
  }

  /** Publish authorization shared by the normal verify path and the publish reconciliation path. */
  private assertPlanAuthorization(task: TaskRow, plan: PlanRow, evidence: EvidenceRow): void {
    const current = this.store.mustTask(task.id);
    if (current.autonomy_policy === 'v2_publish') {
      if (plan.status !== 'published' || current.plan_version_id !== plan.id || evidence.plan_version_id !== plan.id || !plan.authorization_json) {
        throw new RdError(ErrorCodes.plan_not_confirmed, '公示计划已失效');
      }
      const authorization = AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json));
      if (authorization.planHash !== plan.plan_hash || authorization.epoch !== current.lease_epoch) {
        throw new RdError(ErrorCodes.unauthorized_action, '授权哈希或租约与计划不一致');
      }
      const level = currentGatePolicy(this.store).rules.find((rule) => rule.id === 'push_branch')?.level;
      if (!level || level === 'forbid') throw new RdError(ErrorCodes.unauthorized_action, '推送已被策略禁止');
      if (level === 'confirm') {
        const digest = gateActionDigest({ kind: 'push', branch: current.branch });
        const approved = this.store.gates(task.id).find((gate) => gate.epoch === current.lease_epoch &&
          gate.action_digest === digest && ['approved', 'approved_with_changes'].includes(gate.state) &&
          (JSON.parse(gate.summary_json) as { ruleIds: GateRuleId[] }).ruleIds.includes('push_branch'));
        if (!approved) throw new RdError(ErrorCodes.unauthorized_action, '推送尚未确认');
      }
    } else {
      if (plan.status !== 'confirmed') throw new RdError(ErrorCodes.plan_not_confirmed, '计划未确认，不能推送');
      const approval = this.store.activeApproval(task.id);
      if (!approval || approval.plan_hash !== plan.plan_hash) throw new RdError(ErrorCodes.unauthorized_action, '授权哈希与计划不一致');
    }
  }

  /** The exact publish request and live fence used by both `reconcilePublish` and the R2 reconcile path. */
  /** Pure construction of the publish request; read-only inspection uses it without the writable guard. */
  private buildPublishRequest(task: TaskRow, plan: PlanRow, evidence: EvidenceRow, guard?: () => void): PublishRequest {
    const fresh = this.store.mustTask(task.id);
    if (!fresh.workspace_path) throw new RdError(ErrorCodes.conflict, '没有工作区，不能推送');
    const project = this.projectSnapshot(fresh);
    let previousReview: PublishRequest['previousReview'];
    if (plan.delivery === 'merge_request' && evidence.delivery_version > 1 && this.store.database.get(
      "SELECT 1 FROM run_events WHERE task_id=? AND run_id=? AND type='run.opened' AND json_extract(payload_json,'$.operationId') IS NOT NULL",
      fresh.id, this.store.openRun(fresh.id).id,
    )) {
      const prior = this.store.artifacts(fresh.id).find(a => a.kind === 'coding_delivery' && a.delivery_version === evidence.delivery_version - 1);
      const mr = prior && JSON.parse(prior.data_json).mr as PublishResult | null;
      if (!prior || !mr || typeof mr.url !== 'string' || !mr.url || !mr.iid || mr.sha !== prior.sha256) {
        throw new RdError(ErrorCodes.conflict, '找不到上一交付版本的冻结评审记录');
      }
      previousReview = { iid: mr.iid, url: mr.url, sha: mr.sha };
    }
    return {
      ...(previousReview ? { previousReview } : {}),
      ...(guard ? { guard } : {}),
      signal: this.controllers.get(task.id)?.signal,
      taskId: fresh.id,
      publicNumber: fresh.public_number,
      branch: fresh.branch,
      sha: evidence.commit_sha,
      title: fresh.title,
      // 平台生成的验证记录（方案第 7 章）：只用证据字段，确定性，便于 R2 对账比较。
      description: publishDescription({
        publicNumber: fresh.public_number,
        planHash: plan.plan_hash,
        baseSha: evidence.base_sha,
        commitSha: evidence.commit_sha,
        rangeCheck: evidence.range_check,
        passed: evidence.passed === 1,
        testsJson: evidence.tests_json,
        checksJson: evidence.checks_json,
        evidenceId: evidence.id,
      }),
      delivery: plan.delivery as DeliveryKind,
      targetBranch: project.base_branch,
      repoPath: project.repo_path,
      cwd: fresh.workspace_path,
    };
  }

  private publishRequest(task: TaskRow, plan: PlanRow, evidence: EvidenceRow, authorize?: () => void): { request: PublishRequest; guard: () => void } {
    const guard = () => {
      authorize?.();
      this.assertEpoch(task.id, task.lease_epoch);
      this.assertDelivery(task, plan.delivery as DeliveryKind);
      const current = this.store.mustTask(task.id);
      if (this.p1Active) this.assertP1PublishActor(current);
      if (this.p1Active && this.publisher.mode !== 'fake') {
        if (this.sandboxBackendOf(current) !== 'sandbox') throw new RdError(ErrorCodes.unauthorized_action, '此交付未绑定独立工作沙箱');
        this.assertP1Repository(this.projectSnapshot(current));
        this.assertP1Repository(this.store.mustProject(current.project_id));
      }
      if (!['verifying', 'review'].includes(current.state) || this.store.mustEmployee(current.employee_id).state !== 'ready') throw new RdError(ErrorCodes.unauthorized_action, '当前任务不可发布');
      if (this.store.latestEvidence(task.id)?.id !== evidence.id || (current.delivery_version || 1) !== evidence.delivery_version) throw new RdError(ErrorCodes.fenced, '交付已有新版本，旧证据不可发布');
      this.assertPlanAuthorization(task, plan, evidence);
    };
    guard();
    return { request: this.buildPublishRequest(task, plan, evidence, guard), guard };
  }

  private async reconcilePublish(task: TaskRow, plan: PlanRow, evidence: EvidenceRow, authorize?: () => void): Promise<PublishResult> {
    if (task.trial || task.read_only_reason) throw new RdError(ErrorCodes.unauthorized_action, '试运行或只读假设会话不能发布');
    this.assertDelivery(task, plan.delivery as DeliveryKind);
    if (plan.delivery !== 'push' && plan.delivery !== 'merge_request') {
      throw new RdError(ErrorCodes.unauthorized_action, '计划未授权推送');
    }
    this.assertPlanAuthorization(task, plan, evidence);
    if (evidence.passed !== 1 || evidence.range_check !== 'pass') {
      throw new RdError(ErrorCodes.unauthorized_action, '验证未通过，不能推送');
    }
    const tests = JSON.parse(evidence.tests_json) as Array<{ unknown: number; failed: number; exitCode: number | null }>;
    if (tests.some((test) => test.unknown > 0 || test.failed > 0 || test.exitCode !== 0)) {
      throw new RdError(ErrorCodes.unauthorized_action, '存在未执行或失败的检查，不能推送');
    }
    const fresh = this.store.mustTask(task.id);
    const { request, guard } = this.publishRequest(task, plan, evidence, authorize);
    const pushKey = `push:${fresh.branch}:${evidence.commit_sha}`;
    const pushHash = requestHash({ key: pushKey, sha: evidence.commit_sha });
    const seenPush = this.store.getOp(pushKey);
    if (seenPush?.state !== 'done') {
      this.store.upsertOp({ taskId: fresh.id, kind: 'push', key: pushKey, requestHash: pushHash, state: 'pending', result: null });
    }
    const publish = async () => {
      try {
        const result = await this.publisher.publish(request);
        try { guard(); } catch (error) {
          if (this.p1Active) throw new RdError(ErrorCodes.conflict, '发布回执需要核对', { outcome: 'unknown', operation: 'verify_push' });
          throw error;
        }
        return result;
      }
      catch (error) {
        const unknown = error instanceof RdError && error.details?.outcome === 'unknown';
        this.store.upsertOp({ taskId: fresh.id, kind: 'push', key: pushKey, requestHash: pushHash, state: unknown ? 'unknown' : 'failed', result: { operation: error instanceof RdError ? error.details?.operation ?? 'publish' : 'publish' } });
        if (plan.delivery === 'merge_request') this.store.upsertOp({ taskId: fresh.id, kind: 'create_mr', key: `create_mr:${fresh.branch}`, requestHash: requestHash({ branch: fresh.branch }), state: unknown ? 'unknown' : 'failed', result: null });
        throw error;
      }
    };
    if (plan.delivery === 'push') {
      const result = await publish();
      this.store.upsertOp({ taskId: fresh.id, kind: 'push', key: pushKey, requestHash: pushHash, state: 'done', result });
      return result;
    }
    const mrKey = `create_mr:${fresh.branch}`;
    const existing = this.store.getOp(mrKey);
    if (existing?.state === 'done' && existing.result_json && (JSON.parse(existing.result_json) as PublishResult).sha === evidence.commit_sha) return JSON.parse(existing.result_json) as PublishResult;
    this.store.upsertOp({ taskId: fresh.id, kind: 'create_mr', key: mrKey, requestHash: requestHash({ branch: fresh.branch }), state: 'pending', result: null });
    const result = await publish();
    this.store.atomic(() => {
      this.store.upsertOp({ taskId: fresh.id, kind: 'push', key: pushKey, requestHash: pushHash, state: 'done', result: { pushed: true, sha: evidence.commit_sha } });
      this.store.upsertOp({ taskId: fresh.id, kind: 'create_mr', key: mrKey, requestHash: requestHash({ branch: fresh.branch }), state: 'done', result });
    });
    return result;
  }

  // ---------------------------------------------------------------------------
  // R2 发布结果核对（设计 §3.4 C/D）
  // ---------------------------------------------------------------------------

  /** 手动入口：POST /api/sessions/:id/publish/reconcile（需要 Idempotency-Key）。 */
  async reconcilePublishSession(ref: string, body: ReconcilePublishBody, key: string | undefined) {
    return this.idempotent(key, { op: 'publish.reconcile', ref, ...body }, async () => {
      const task = this.store.mustTaskByRef(ref);
      this.assertVersion(task, body.expectedVersion);
      const outcome = task.work_kind === 'review' ? await this.reconcileReviewComments(task, 'manual') : await this.reconcileUnknownPublish(task, 'manual');
      return { status: 200, body: { ...this.getSession(task.id), outcome } };
    });
  }

  async reconcileP1PublishSession(ref: string, body: ReconcilePublishBody, key: string | undefined, authorize: () => void) {
    authorize();
    const task = this.store.mustTaskByRef(ref);
    if (!key) throw new RdError(ErrorCodes.validation, '缺少 Idempotency-Key');
    const opKey = 'manual:' + task.id + ':' + key;
    const digest = requestHash({ taskId: task.id, ...body });
    const db = this.store.database;
    const prior = db.get<{ request_hash: string; result_json: string }>(
      "SELECT request_hash,result_json FROM external_ops WHERE idempotency_key=? AND kind='p1_publish_reconcile' AND task_id=?", opKey, task.id);
    if (prior && prior.request_hash !== digest) throw new RdError(ErrorCodes.idempotency_conflict, '核对请求已变化');
    type Intent = { runId: string; epoch: number; evidenceId: string; outcome?: PublishReconcileOutcome };
    let intent: Intent;
    if (prior) {
      intent = JSON.parse(prior.result_json) as Intent;
      if (intent.outcome) return { status: 200, body: { outcome: intent.outcome } };
    } else {
      this.assertVersion(task, body.expectedVersion);
      const run = this.boundP1Run(task);
      const evidence = this.store.latestEvidence(task.id);
      if (!run || !evidence || task.state !== 'waiting' || task.wait_reason !== 'publish') throw new RdError(ErrorCodes.conflict, '当前没有待核对的发布');
      intent = { runId: run.id, epoch: task.lease_epoch, evidenceId: evidence.id };
      this.store.upsertOp({ taskId: task.id, kind: 'p1_publish_reconcile', key: opKey, requestHash: digest, state: 'pending', result: intent });
    }
    const run = this.store.mustRun(intent.runId);
    let outcome: PublishReconcileOutcome;
    if (db.get("SELECT 1 FROM artifacts WHERE task_id=? AND evidence_id=? AND kind='coding_delivery'", task.id, intent.evidenceId) &&
      db.get("SELECT 1 FROM run_events WHERE run_id=? AND type IN ('request.opened','session.handed_to_parent') AND json_extract(payload_json,'$.evidenceId')=?", run.id, intent.evidenceId)) {
      outcome = 'published';
    } else if (run.end_reason === 'publish_conflict') {
      outcome = 'conflict';
    } else {
      if (this.boundP1Run(task)?.id !== run.id || task.lease_epoch !== intent.epoch || this.store.latestEvidence(task.id)?.id !== intent.evidenceId) {
        throw new RdError(ErrorCodes.fenced, '核对的交付版本已变化');
      }
      outcome = await this.reconcileUnknownPublish(task, 'manual', new Date(), authorize);
    }
    authorize();
    this.store.updateOp(opKey, 'done', { ...intent, outcome });
    return { status: 200, body: { outcome } };
  }

  /** 自动核对：对到期的 waiting/publish 会话做只读核对（Scheduler 在 reconcileExecutions 之后调用）。 */
  async reconcilePublishes(now: Date, p1Only = false): Promise<void> {
    const failures: unknown[] = [];
    for (const task of this.store.tasksIn(['waiting'])) {
      if (task.autonomy_policy !== 'v2_publish' || task.wait_reason !== 'publish') continue;
      try {
        if (p1Only && !this.boundP1Run(task)) continue;
        const view = this.publishReconcileView(task);
        if (!view || view.autoExhausted || view.attempts >= PUBLISH_RECONCILE_MAX_ATTEMPTS) continue;
        if (view.nextAt && Date.parse(view.nextAt) > now.getTime()) continue;
        if (this.publishReconciles.has(task.id)) continue;
        if (task.work_kind === 'review') await this.reconcileReviewComments(task, 'auto', now);
        else await this.reconcileUnknownPublish(task, 'auto', now);
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
  }

  /**
   * 评审评论结果不明时的只读核对（技术方案 7.2 第 5 步）：用 `listOwnNotes` 回读自己的
   * 去重标记，只补发缺失的评论；补齐后评审完成（`review:review:mark_done`）。
   * 读取或写入仍不明时按退避重试，达到上限后只保留手动入口。
   */
  private async reconcileReviewComments(task: TaskRow, reason: 'auto' | 'manual', now = new Date()): Promise<PublishReconcileOutcome> {
    const running = this.publishReconciles.get(task.id);
    if (running) await running.catch(() => undefined);
    const work = this.runReviewReconcile(task, reason, now);
    this.publishReconciles.set(task.id, work);
    try { return await work; } finally { if (this.publishReconciles.get(task.id) === work) this.publishReconciles.delete(task.id); }
  }

  private async runReviewReconcile(task: TaskRow, reason: 'auto' | 'manual', now: Date): Promise<PublishReconcileOutcome> {
    const fresh = this.store.mustTask(task.id);
    if (fresh.work_kind !== 'review' || fresh.state !== 'waiting' || fresh.wait_reason !== 'publish') {
      throw new RdError(ErrorCodes.conflict, '当前会话不在评审意见待核对状态');
    }
    const codeHost = this.codeHost;
    if (!codeHost) throw new RdError(ErrorCodes.not_ready, '代码托管提供方不可用，不能核对评审意见', { reason: 'code_host_not_configured' });
    const target = this.parseReviewTarget(fresh.target_json ? JSON.parse(fresh.target_json) : null);
    const reportArtifact = this.store.artifacts(fresh.id).find((item) => item.kind === 'report');
    if (!reportArtifact) throw new RdError(ErrorCodes.conflict, '评审报告缺失，不能核对评论');
    const deliveryVersion = fresh.delivery_version || 1;
    const report = JSON.parse(reportArtifact.data_json) as ReviewReport;
    const notes = reviewNotes({ publicNumber: fresh.public_number, deliveryVersion, report });
    const project = this.projectSnapshot(fresh);
    const projectRef = codeHostProjectRef(project);
    const account = this.reviewAccount(fresh);
    const opKey = this.reviewCommentsOpKey(fresh.id, deliveryVersion);
    const op = this.store.getOp(opKey);
    const record = publishReconcileRecord(op?.result_json ?? null);
    let own: Array<{ noteId: string; marker: string }>;
    try {
      own = await codeHost.listOwnNotes(projectRef, target.iid, account);
    } catch {
      return this.recordPublishReconcileAttempt(fresh, opKey, op?.state ?? 'unknown', record, now, reason);
    }
    const markers = new Set(own.map((note) => note.marker));
    const missing = notes.filter((note) => !markers.has(extractReviewMarker(note.body) ?? ''));
    // 回读到的评论也要落平台幂等记录（只补缺失，不重复发）。
    const keyByMarker = new Map(notes.map((note) => [extractReviewMarker(note.body) ?? '', note.key]));
    for (const ownNote of own) {
      const key = keyByMarker.get(ownNote.marker);
      if (key) this.store.v3.insertMrComment({ taskId: fresh.id, deliveryVersion, findingKey: key, remoteNoteId: ownNote.noteId });
    }
    try {
      const posted = missing.length ? await codeHost.postReview(projectRef, target.iid, target.headSha!, missing, account) : [];
      for (const note of posted) this.store.v3.insertMrComment({ taskId: fresh.id, deliveryVersion, findingKey: note.key, remoteNoteId: note.noteId });
    } catch (error) {
      const unknown = error instanceof RdError && error.details?.outcome === 'unknown';
      this.store.updateOp(opKey, unknown ? 'unknown' : 'failed', { operation: 'post_review' });
      if (unknown) return this.recordPublishReconcileAttempt(fresh, opKey, 'unknown', record, now, reason);
      throw error;
    }
    this.store.atomic(() => {
      const current = this.store.mustTask(fresh.id);
      this.assertEpoch(current.id, current.lease_epoch);
      this.store.updateOp(opKey, 'done', { operation: 'post_review', comments: notes.length });
      this.store.resolveHuman(current.id, 'publish');
      this.store.patchNode(this.store.nodeByType(current.id, 'await_review').id, { status: 'succeeded', ended_at: new Date().toISOString() });
      // waiting/publish → review → done；评审类默认不需要人审。
      this.store.systemPatch(current.id, { state: 'review', wait_reason: 'review', delivery_version: deliveryVersion, failure_json: null });
      const done = transitionTask('review', 'review', 'mark_done', current.autonomy_policy);
      this.store.systemPatch(current.id, { state: done.state, wait_reason: done.waitReason });
      this.store.event({ taskId: current.id, runId: null, type: 'review.published',
        payload: { iid: target.iid, comments: notes.length, summary: '评审意见已回读补齐' } });
      this.store.audit('review.published', `评审意见已补发到 MR !${target.iid}`, { taskId: current.id });
      this.onSessionSettled(current.id);
    });
    return 'published';
  }

  /** 同一会话同时只允许一个核对；手动与自动入口共用。 */
  private async reconcileUnknownPublish(task: TaskRow, reason: 'auto' | 'manual', now = new Date(), authorize?: () => void): Promise<PublishReconcileOutcome> {
    const running = this.publishReconciles.get(task.id);
    if (running) { const outcome = await running; authorize?.(); return outcome; }
    const work = this.runPublishReconcile(task, reason, now, authorize);
    this.publishReconciles.set(task.id, work);
    try { return await work; } finally { if (this.publishReconciles.get(task.id) === work) this.publishReconciles.delete(task.id); }
  }

  private async runPublishReconcile(task: TaskRow, reason: 'auto' | 'manual', now: Date, authorize?: () => void): Promise<PublishReconcileOutcome> {
    const fresh = this.store.mustTask(task.id);
    // 前置校验：任一不满足都抛 conflict，且不改状态。
    if (fresh.autonomy_policy !== 'v2_publish' || fresh.state !== 'waiting' || fresh.wait_reason !== 'publish') {
      throw new RdError(ErrorCodes.conflict, '当前会话不在发布待核对状态');
    }
    const plan = this.currentPlan(fresh);
    const evidence = this.store.latestEvidence(fresh.id);
    if (!evidence) throw new RdError(ErrorCodes.conflict, '没有可核对的发布证据');
    if ((fresh.delivery_version || 1) !== evidence.delivery_version) throw new RdError(ErrorCodes.conflict, '交付版本已变化，不能自动核对');
    const pushKey = `push:${fresh.branch}:${evidence.commit_sha}`;
    const op = this.store.getOp(pushKey);
    if (!op || !['unknown', 'pending'].includes(op.state)) throw new RdError(ErrorCodes.conflict, '没有待核对的推送记录');
    this.assertPlanAuthorization(fresh, plan, evidence);
    const check = () => {
      authorize?.();
      if (this.p1Active) {
        const run = this.boundP1Run(fresh);
        if (!run) throw new RdError(ErrorCodes.fenced, '当前运行缺少企业授权记录');
        p1RunAuthority(this.store.database, fresh.id, run.id);
        this.assertP1Repository(this.projectSnapshot(fresh));
        this.assertP1Repository(this.store.mustProject(fresh.project_id));
        const current = this.store.mustTask(fresh.id);
        if (current.lease_epoch !== fresh.lease_epoch || this.store.latestEvidence(fresh.id)?.id !== evidence.id ||
          current.state !== fresh.state || current.wait_reason !== fresh.wait_reason) throw new RdError(ErrorCodes.fenced, '发布上下文已变化');
        this.assertPlanAuthorization(fresh, plan, evidence);
      }
    };
    check();
    const record = publishReconcileRecord(op.result_json);
    // 只读请求：不调用可写 guard；读取失败按退避重试，绝不因此写远端。
    const request = this.buildPublishRequest(fresh, plan, evidence);
    const checkedAt = now;
    let observed: PublishObservation;
    try { observed = await this.publisher.inspect(request); }
    catch { check(); return this.recordPublishReconcileAttempt(fresh, pushKey, op.state, record, checkedAt, reason); }
    check();
    if (request.previousReview && (observed.mr?.iid !== request.previousReview.iid || observed.mr.url !== request.previousReview.url ||
      (observed.branchSha !== request.previousReview.sha && observed.branchSha !== evidence.commit_sha))) {
      return this.failPublishConflict(fresh, pushKey, record, observed, checkedAt);
    }
    const priorShas = this.store.externalOps(fresh.id, 'push').filter((item) => item.state === 'done')
      .map((item) => /^push:.*:([0-9a-f]{40,64})$/.exec(item.idempotency_key)?.[1])
      .filter((sha): sha is string => Boolean(sha));
    const verdict = classifyPublish({ delivery: plan.delivery as 'push' | 'merge_request', expectedSha: evidence.commit_sha,
      expectedDescription: request.description, priorShas, observed });
    if (this.p1Active && verdict === 'published' && plan.delivery === 'merge_request' && !observed.mr?.url) {
      return this.recordPublishReconcileAttempt(fresh, pushKey, op.state, record, checkedAt, reason);
    }
    if (verdict === 'published') return this.confirmPublish(fresh, plan, evidence, pushKey, record, observed);
    if (verdict === 'conflict') return this.failPublishConflict(fresh, pushKey, record, observed, checkedAt);
    return this.retryPublish(fresh, plan, evidence, pushKey, op.state, record, checkedAt, reason, authorize);
  }

  /** published：记录已确认的远端结果，走交付收尾（不再跑 verify），进入待审。 */
  private confirmPublish(fresh: TaskRow, plan: PlanRow, evidence: EvidenceRow, pushKey: string,
    record: PublishReconcileRecord, observed: PublishObservation): PublishReconcileOutcome {
    this.assertEpoch(fresh.id, fresh.lease_epoch);
    // Record the remote operation and move the session in one transaction: a crash must not leave
    // waiting/publish with a finished push record that the next reconcile would reject forever.
    this.store.atomic(() => this.confirmPublishInTransaction(fresh, plan, evidence, pushKey, record, observed));
    return 'published';
  }

  private confirmPublishInTransaction(fresh: TaskRow, plan: PlanRow, evidence: EvidenceRow, pushKey: string,
    record: PublishReconcileRecord, observed: PublishObservation): void {
    const current = this.store.mustTask(fresh.id);
    const mrKey = `create_mr:${fresh.branch}`;
    const priorMrOp = this.store.getOp(mrKey);
    let priorMr: Partial<PublishResult> | null = null;
    if (priorMrOp?.result_json) {
      try { priorMr = JSON.parse(priorMrOp.result_json) as Partial<PublishResult>; } catch { priorMr = null; }
    }
    const iid = plan.delivery === 'merge_request' ? observed.mr?.iid ?? null : null;
    const url = observed.mr?.url ?? (priorMr && priorMr.iid === iid && typeof priorMr.url === 'string' ? priorMr.url : null);
    const mr: PublishResult = { simulated: this.publisher.mode === 'fake', pushed: true, iid, url: iid ? url : null, sha: evidence.commit_sha };
    this.store.updateOp(pushKey, 'done', plan.delivery === 'push' ? mr : { pushed: true, sha: evidence.commit_sha });
    if (plan.delivery === 'merge_request') {
      // 结果写入观察到的 MR 信息；观察不到的 URL 保留原值（可能为 null），不猜测。
      this.store.updateOp(mrKey, 'done', { ...mr, ...(observed.mr ? { description: observed.mr.description, state: observed.mr.state } : {}) });
    }
    const confirmed = transitionTask(current.state, current.wait_reason, 'publish_confirmed', current.autonomy_policy);
    this.store.systemPatch(current.id, { state: confirmed.state, wait_reason: confirmed.waitReason });
    this.store.resolveHuman(current.id, 'publish');
    const run = this.store.openRun(current.id);
    this.store.event({ taskId: current.id, runId: run.id, type: 'publish.confirmed',
      payload: { operation: record.operation, sha: shortShaOf(evidence.commit_sha), summary: '发布结果已确认' } });
    this.finishCodingDelivery(current, plan, evidence, run, this.store.nodeByType(current.id, 'verify'), mr, evidence.delivery_version, true);
  }

  /** conflict：远端被他人改动/任务 MR 已关闭或多个 MR。只记录，不推送、不改 MR。 */
  private failPublishConflict(fresh: TaskRow, pushKey: string, record: PublishReconcileRecord,
    observed: PublishObservation, checkedAt: Date): PublishReconcileOutcome {
    this.assertEpoch(fresh.id, fresh.lease_epoch);
    this.store.atomic(() => this.failPublishConflictInTransaction(fresh, pushKey, record, observed, checkedAt));
    return 'conflict';
  }

  private failPublishConflictInTransaction(fresh: TaskRow, pushKey: string, record: PublishReconcileRecord,
    observed: PublishObservation, checkedAt: Date): void {
    const current = this.store.mustTask(fresh.id);
    const reason = observed.multipleOpenMrs ? 'multiple_mrs'
      : observed.mr && observed.mr.state !== 'opened' ? 'mr_closed' : 'remote_diverged';
    const message = reason === 'multiple_mrs' ? '远端存在多个任务 MR，平台未覆盖；请人工处理后新开会话'
      : reason === 'mr_closed' ? '任务 MR 已关闭、合并或锁定，平台未覆盖；请人工处理后新开会话'
        : '远端分支已被他人改动，平台未覆盖；请人工处理后新开会话';
    this.store.updateOp(pushKey, 'failed', { operation: record.operation, reason });
    this.store.resolveHuman(current.id, 'publish');
    const nowIso = checkedAt.toISOString();
    this.store.patchNode(this.store.nodeByType(current.id, 'publish').id, { status: 'failed', ended_at: nowIso });
    const run = this.store.listRuns(current.id).find((item) => item.ended_at === null);
    if (run) this.store.patchRun(run.id, { status: 'failed', ended_at: nowIso, end_reason: 'publish_conflict' });
    this.store.releaseSlot(current.id);
    const failed = transitionTask(current.state, current.wait_reason, 'publish_conflict', current.autonomy_policy);
    this.store.systemPatch(current.id, { state: failed.state, wait_reason: failed.waitReason,
      failure_json: JSON.stringify({ code: 'publish_conflict', message, retryable: false, recoveryAction: 'manual', checkpoint: current.checkpoint }) });
    this.store.event({ taskId: current.id, runId: run?.id ?? null, type: 'publish.conflict', payload: { summary: message, reason } });
    this.store.audit('publish.conflict', '发布核对发现远端冲突，未覆盖远端', { taskId: current.id });
    this.onSessionSettled(current.id);
  }

  /** absent/partial：紧急停用或员工未就绪时只读核对并顺延；否则用同一份证据补发（不重跑验证、不递增 epoch）。 */
  private async retryPublish(fresh: TaskRow, plan: PlanRow, evidence: EvidenceRow, pushKey: string, opState: string,
    record: PublishReconcileRecord, checkedAt: Date, reason: 'auto' | 'manual', authorize?: () => void): Promise<PublishReconcileOutcome> {
    if (this.killSwitch() || this.store.mustEmployee(fresh.employee_id).state !== 'ready') {
      return this.recordPublishReconcileAttempt(fresh, pushKey, opState, record, checkedAt, reason);
    }
    this.assertEpoch(fresh.id, fresh.lease_epoch);
    const verifying = transitionTask(fresh.state, fresh.wait_reason, 'publish_retry', fresh.autonomy_policy);
    this.store.systemPatch(fresh.id, { state: verifying.state, wait_reason: verifying.waitReason });
    this.store.resolveHuman(fresh.id, 'publish');
    let mr: PublishResult;
    try {
      // 直接复用 reconcilePublish：同一证据、同一份授权与推送闸门，不调用 verifyCandidate，不递增 epoch。
      mr = await this.reconcilePublish(this.store.mustTask(fresh.id), plan, evidence, authorize);
    } catch (error) {
      if (error instanceof RdError && error.details?.outcome === 'unknown') {
        this.enterPublishWait(fresh.id, typeof error.details.operation === 'string' ? error.details.operation : 'publish');
        if (this.p1Active) return this.recordPublishReconcileAttempt(fresh, pushKey, 'unknown', record, checkedAt, reason);
        return 'still_unknown';
      }
      this.failPublishRetry(fresh.id, error);
      throw error;
    }
    const current = this.store.mustTask(fresh.id);
    this.store.atomic(() => this.finishCodingDelivery(current, plan, evidence, this.store.openRun(current.id),
      this.store.nodeByType(current.id, 'verify'), mr, evidence.delivery_version));
    return 'retried';
  }

  /** 补发时遇到明确的拒绝/异常：按现有失败语义收尾，避免会话卡在 verifying。 */
  private failPublishRetry(taskId: string, error: unknown): void {
    const current = this.store.mustTask(taskId);
    if (current.state !== 'verifying') return;
    const code = error instanceof RdError ? error.code : 'execution_failed';
    this.store.releaseSlot(taskId);
    const run = this.store.listRuns(taskId).find((item) => item.ended_at === null);
    if (run) this.store.patchRun(run.id, { status: 'failed', ended_at: new Date().toISOString(), end_reason: 'publish_retry_failed' });
    const failed = transitionTask(current.state, null, 'runtime_fail', current.autonomy_policy);
    this.store.systemPatch(taskId, { state: failed.state, wait_reason: failed.waitReason,
      failure_json: JSON.stringify({ code, message: '发布补发失败；已保留验证证据，可重试', retryable: true, recoveryAction: 'retry', checkpoint: current.checkpoint }) });
    this.onSessionSettled(taskId);
    this.store.event({ taskId, runId: run?.id ?? null, type: 'task.updated', payload: { summary: '发布补发失败', code } });
  }

  /** 仍未确认（读取失败、紧急停用、员工未就绪）：写入退避记录，达到上限后只保留手动入口。 */
  private recordPublishReconcileAttempt(fresh: TaskRow, pushKey: string, opState: string,
    record: PublishReconcileRecord, checkedAt: Date, reason: 'auto' | 'manual'): PublishReconcileOutcome {
    const attempts = record.reconcile.attempts + 1;
    const exhausted = attempts >= PUBLISH_RECONCILE_MAX_ATTEMPTS && !record.reconcile.autoExhausted;
    const nextAt = attempts >= PUBLISH_RECONCILE_MAX_ATTEMPTS
      ? null : new Date(checkedAt.getTime() + PUBLISH_RECONCILE_BACKOFF_MS[attempts - 1]!).toISOString();
    this.store.updateOp(pushKey, opState, {
      operation: record.operation,
      reconcile: { attempts, nextAt, lastCheckedAt: checkedAt.toISOString(), autoExhausted: record.reconcile.autoExhausted || exhausted },
    });
    if (exhausted) {
      this.store.event({ taskId: fresh.id, runId: null, type: 'publish.auto_reconcile_exhausted',
        payload: { attempts, summary: '自动核对已达上限，请到 Web 手动核对' } });
      this.store.audit('publish.auto_reconcile_exhausted', reason === 'auto' ? '发布自动核对达到上限' : '发布手动核对达到上限', { taskId: fresh.id });
    }
    return 'still_unknown';
  }

  /** 进入 waiting/publish：节点与 Run 等待、释放槽位、人工待办、事件与 WPS 卡片。 */
  private enterPublishWait(taskId: string, operation: string): void {
    const task = this.store.mustTask(taskId);
    const evidence = this.store.latestEvidence(taskId);
    const now = new Date();
    if (evidence) {
      // 评审评论与推送使用各自的幂等记录键；结果不明时都先只读核对。
      const opKey = task.work_kind === 'review'
        ? this.reviewCommentsOpKey(task.id, evidence.delivery_version)
        : `push:${task.branch}:${evidence.commit_sha}`;
      const existing = this.store.getOp(opKey);
      this.store.updateOp(opKey, existing?.state ?? 'unknown', {
        operation,
        reconcile: { attempts: 0, nextAt: new Date(now.getTime() + PUBLISH_RECONCILE_BACKOFF_MS[0]).toISOString(), lastCheckedAt: null, autoExhausted: false },
      });
    }
    this.store.patchNode(this.store.nodeByType(taskId, 'verify').id, { status: 'succeeded', ended_at: now.toISOString() });
    this.store.patchNode(this.store.nodeByType(taskId, 'publish').id, { status: 'waiting', ended_at: null });
    const run = this.store.listRuns(taskId).find((item) => item.ended_at === null);
    if (run) this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
    this.store.releaseSlot(taskId);
    const next = transitionTask(task.state, task.wait_reason, 'publish_unknown', task.autonomy_policy);
    this.store.systemPatch(taskId, { state: next.state, wait_reason: next.waitReason });
    this.store.openHuman(taskId, 'publish', { title: '发布结果待核对', operation, sha: evidence?.commit_sha ?? null });
    // 只记录操作、分支与短 SHA；绝不记录远端错误文本。
    this.store.event({ taskId, runId: run?.id ?? null, type: 'publish.unknown',
      payload: { operation, branch: task.branch, sha: shortShaOf(evidence?.commit_sha) } });
    this.store.event({ taskId, runId: run?.id ?? null, type: 'request.opened', payload: { type: 'publish', summary: '发布结果待核对' } });
    const current = this.store.mustTask(taskId);
    if (current.source_kind === 'im_wps') this.store.automation.enqueue(current, 'publish.unknown', String(current.version), '发布结果待核对');
  }

  /** getSession 的 publishReconcile 视图：只在 waiting/publish 时非空。 */
  private publishReconcileView(task: TaskRow): { operation: string; attempts: number; nextAt: string | null; lastCheckedAt: string | null; autoExhausted: boolean } | null {
    if (task.autonomy_policy !== 'v2_publish' || task.state !== 'waiting' || task.wait_reason !== 'publish') return null;
    const evidence = this.store.latestEvidence(task.id);
    if (!evidence) return null;
    const op = this.store.getOp(task.work_kind === 'review'
      ? this.reviewCommentsOpKey(task.id, task.delivery_version || 1)
      : `push:${task.branch}:${evidence.commit_sha}`);
    const record = publishReconcileRecord(op?.result_json ?? null);
    return { operation: record.operation, ...record.reconcile };
  }

  /** 重启检测：verifying 会话存在待确认的推送 / 评审评论记录。 */
  private interruptedPublishOp(task: TaskRow): boolean {
    const evidence = this.store.latestEvidence(task.id);
    if (!evidence) return false;
    const op = this.store.getOp(task.work_kind === 'review'
      ? this.reviewCommentsOpKey(task.id, task.delivery_version || 1)
      : `push:${task.branch}:${evidence.commit_sha}`);
    return Boolean(op && (op.state === 'pending' || op.state === 'unknown'));
  }

  private async beginScopeUpgrade(task: TaskRow, comment: string): Promise<void> {
    const current = this.store.mustTask(task.id);
    const next = transitionTask(current.state, current.wait_reason, 'scope_upgrade', current.autonomy_policy);
    const scopeEpoch = this.store.bumpEpoch(current.id);
    await this.interrupt(current.id);
    if (this.store.mustTask(current.id).lease_epoch !== scopeEpoch) throw new RdError(ErrorCodes.fenced, '范围升级已被新操作取代');
    this.store.stopAttempts(current.id, 'scope_upgrade');
    for (const node of this.store.nodes(current.id)) {
      if (node.status === 'active' || node.status === 'waiting') this.store.patchNode(node.id, { status: 'cancelled', ended_at: new Date().toISOString() });
    }
    const previous = this.endRun(current.id, 'failed', 'scope_upgrade');
    this.store.supersedeApprovals(current.id);
    const plan = this.currentPlan(current);
    this.store.supersedePlan(plan.id);
    const open = runOpenFor('scope_upgrade');
    const run = this.store.insertRun({ taskId: current.id, parentRunId: previous.id, trigger: open.trigger ?? 'scope_upgrade' });
    const draft = this.insertDraft(current, {
      goal: `${plan.goal}\n\n补充：${comment}`,
      context: JSON.parse(plan.context_json) as Record<string, unknown>,
      stages: JSON.parse(plan.stages_json) as PlanDraft['stages'],
      acceptance: JSON.parse(plan.acceptance_json) as string[],
      acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as AcceptanceCheck[],
      allowedPaths: JSON.parse(plan.allowed_paths_json) as string[],
      forbidden: JSON.parse(plan.forbidden_json) as string[],
      delivery: plan.delivery as DeliveryKind,
    });
    const anchor = this.store.nodes(current.id).filter((node) => node.type === 'await_review').at(-1) ?? this.store.nodeByType(current.id, 'await_plan_approval');
    this.store.appendNodes(current.id, anchor.id, ['await_plan_approval', 'execute', 'verify', 'publish', 'await_review'], 'waiting');
    this.store.releaseSlot(current.id);
    this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
    this.store.patchTask(current.id, this.store.mustTask(current.id).version, {
      state: next.state,
      wait_reason: next.waitReason,
      plan_version_id: draft.id,
      budget_json: JSON.stringify(inheritBudget(budgetOf(current))),
    });
    this.store.openHuman(current.id, 'plan', { title: '确认升级后的计划', planId: draft.id });
    this.store.event({
      taskId: current.id,
      runId: run.id,
      type: 'run.opened',
      payload: { runId: run.id, parentRunId: previous.id, trigger: 'scope_upgrade', summary: '范围升级，需要重新确认计划' },
    });
  }

  private insertDraft(task: TaskRow, draft: PlanDraft): PlanRow {
    this.assertDelivery(task, draft.delivery);
    // v3 只读类型：分析交付分析报告，发布交付发布记录，评审交付评审报告。三者都不得申请
    // 写入权限；只有评审报告用 `requiredSectionIds` 声明必需覆盖章节。
    if (task.task_kind === 'review') {
      const readOnlyDelivery: DeliveryKind = task.work_kind === 'analysis' ? 'analysis_report'
        : task.work_kind === 'release' ? 'release_record' : 'report';
      if (draft.delivery !== readOnlyDelivery || draft.allowedPaths.length > 0) throw new RdError(ErrorCodes.unauthorized_action, '只读任务计划不得申请写入权限');
      if (task.work_kind !== 'analysis' && task.work_kind !== 'release' &&
        (!Array.isArray(draft.context.requiredSectionIds) || draft.context.requiredSectionIds.length === 0)) throw new RdError(ErrorCodes.validation, '评审计划必须列出必需覆盖章节');
    }
    if (task.task_kind === 'coding' && draft.delivery === 'report') throw new RdError(ErrorCodes.validation, '编码任务交付类型不匹配');
    const hash = planHash(draft);
    return this.store.insertPlan({
      taskId: task.id,
      goal: draft.goal,
      context: draft.context,
      stages: draft.stages,
      acceptance: draft.acceptance,
      acceptanceChecks: draft.acceptanceChecks,
      allowedPaths: draft.allowedPaths,
      forbidden: draft.forbidden,
      delivery: draft.delivery,
      planHash: hash,
      status: 'draft',
    });
  }

  private enterWait(taskId: string, event: 'ask' | 'draft_plan' | 'block', extra?: Record<string, string | number | null>): void {
    const task = this.store.mustTask(taskId);
    const next = transitionTask(task.state, task.wait_reason, event, task.autonomy_policy);
    const run = this.store.openRun(taskId);
    this.store.patchRun(run.id, { status: 'waiting', ended_at: null });
    this.store.releaseSlot(taskId);
    this.store.systemPatch(taskId, { state: next.state, wait_reason: next.waitReason, ...(extra ?? {}) });
  }

  private endRun(taskId: string, status: string, reason: string) {
    const run = this.store.listRuns(taskId).filter((item) => item.ended_at === null).at(-1);
    if (!run) throw new RdError(ErrorCodes.conflict, '没有可结束的 Run');
    return this.store.patchRun(run.id, { status, ended_at: new Date().toISOString(), end_reason: reason });
  }

  private onSessionSettled(taskId: string): void {
    const task = this.store.mustTask(taskId);
    // 终态（完成 / 部分完成 / 取消）回收沙箱；失败与停止保留沙箱供返工。
    if (['done', 'partial', 'cancelled'].includes(task.state)) void this.scheduleSandboxRelease(taskId);
    if (task.parent_task_id) {
      const parent = this.store.mustTask(task.parent_task_id);
      const children = this.store.children(parent.id);
      const aggregate = aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason })));
      this.store.event({ taskId: parent.id, runId: this.store.listRuns(parent.id).at(-1)?.id ?? null,
        type: 'children.updated', payload: { childId: task.id, state: task.state, needsAttention: aggregate.needsAttention,
          summary: aggregate.needsAttention ? `需要你处理（子会话 ${task.public_number}）` : '子会话状态已更新' } });
      if (this.background) void (this.p1Active ? this.reconcileP1Children() : this.dispatchQueued());
      if (aggregate.settled && parent.state === 'running' && !parent.stopping && !this.drives.has(parent.id)) {
        if (!this.p1Active || this.store.listRuns(task.id).some(run => p1ChildBinding(this.store.database, task.id, run.id))) {
          void this.dispatch(parent.id, parent.lease_epoch);
        }
      }
    }
    if (task.state === 'failed') this.store.automation.enqueue(task, 'session.failed', String(task.version), '会话执行失败');
    if (!task.trigger_id || !['failed', 'done'].includes(task.state)) return;
    const trigger = this.store.automation.getTrigger(task.trigger_id);
    if (!trigger) return;
    const failures = task.state === 'done' ? 0 : trigger.consecutive_failures + 1;
    const autoPause = task.state === 'failed' && failures >= trigger.consecutive_failure_limit && ['enabled', 'trial'].includes(trigger.state);
    const approved = trigger.approved_version === trigger.version ? trigger.version + 1 : trigger.approved_version;
    const updated = this.store.automation.patchTrigger(trigger.id, trigger.version, {
      consecutive_failures: failures, approved_version: approved,
      ...(autoPause ? { state: transitionTrigger(trigger.state, 'auto_pause'), state_reason: 'consecutive_failures' } : {}),
    });
    if (autoPause) {
      this.store.automation.triggerEvent(trigger.id, 'trigger.auto_paused', { reason: 'consecutive_failures', count: failures });
      this.store.event({ taskId, runId: null, type: 'trigger.auto_paused', payload: { summary: '规则因连续失败自动暂停' } });
      this.store.audit('trigger.auto_pause', '规则因连续失败自动暂停', { taskId, employeeId: updated.employee_id });
    }
  }

  private fenceTreeRoot(rootId: string): void {
    const root = this.store.mustTask(rootId);
    if (!this.store.children(rootId).length || root.stopping || !['queued', 'understanding', 'running', 'verifying', 'waiting'].includes(root.state)) return;
    this.store.bumpEpoch(rootId);
    this.controllers.get(rootId)?.abort();
    this.store.systemPatch(rootId, { stopping: 1 });
  }

  private integrateChildren(task: TaskRow, nodeId: string): void {
    if (!task.workspace_path || !task.home_path || !task.base_sha) throw new RdError(ErrorCodes.conflict, '父会话工作区缺失');
    const children = this.store.children(task.id);
    if (this.p1Active && children.some(child => child.state !== 'done')) {
      throw new RdError(ErrorCodes.conflict, '子任务尚未全部交付，无法发布父任务');
    }
    if (!children.length || !aggregateChildren(children.map((child) => ({ state: child.state, waitReason: child.wait_reason }))).settled) {
      throw new RdError(ErrorCodes.conflict, '子会话尚未全部完成或放弃');
    }
    const done = children.filter((child) => child.state === 'done');
    const pending = [...done]; const integrated = new Set(children.filter((child) => child.state === 'cancelled').map((child) => child.child_key));
    const ordered: TaskRow[] = [];
    while (pending.length) {
      const index = pending.findIndex((child) => {
        const encoded = (JSON.parse(child.source_ref_json) as { dependsOn?: string }).dependsOn;
        return (encoded ? JSON.parse(encoded) as string[] : []).every((key) => integrated.has(key));
      });
      if (index < 0) throw new RdError(ErrorCodes.validation, '子会话依赖无法集成');
      const [child] = pending.splice(index, 1);
      ordered.push(child!); integrated.add(child!.child_key);
    }
    for (const child of ordered) {
      const evidence = this.store.latestEvidence(child.id);
      if (!child.workspace_path || !evidence?.passed) throw new RdError(ErrorCodes.conflict, '子会话缺少可信验证结果');
      if (this.p1Active) {
        const proof = p1IntegrationProof(this.store.database, child, this.store.openRun(task.id).id);
        if (!proof || proof.sha !== evidence.commit_sha || proof.repo !== child.workspace_path || evidence.base_sha !== child.base_sha) {
          throw new RdError(ErrorCodes.conflict, '子会话缺少独立验证回执');
        }
      } else if (evidence.base_sha !== task.base_sha) throw new RdError(ErrorCodes.conflict, '子会话缺少可信验证结果');
      this.integrationHook?.({ parentWorkspace: task.workspace_path, home: task.home_path, childKey: child.child_key ?? '' });
      gitOk(task.workspace_path, ['fetch', '--no-tags', '--', child.workspace_path, evidence.commit_sha], task.home_path);
      if (gitOk(task.workspace_path, ['rev-parse', 'FETCH_HEAD^{commit}'], task.home_path) !== evidence.commit_sha) throw new Error('integration.sha_mismatch');
      const merge = git(task.workspace_path, ['merge', '--no-ff', '-m', `integrate ${child.child_key}`, 'FETCH_HEAD'], task.home_path);
      if (merge.status !== 0) {
        const paths = git(task.workspace_path, ['diff', '--name-only', '--diff-filter=U'], task.home_path).stdout.trim().split('\n').filter(Boolean);
        git(task.workspace_path, ['merge', '--abort'], task.home_path);
        if (paths.length) throw new IntegrationConflict(paths);
        throw new Error('integration.failed');
      }
    }
    const sha = gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path);
    const baseSha = task.base_sha;
    this.store.atomic(() => {
      this.store.putArtifact({ taskId: task.id, deliveryVersion: task.delivery_version || 1, kind: 'candidate', path: '',
        sha256: '', baseSha, data: { claimedSha: sha } });
      const abandoned = children.filter((child) => child.state === 'cancelled').map((child) => child.child_key);
      this.store.event({ taskId: task.id, runId: this.store.openRun(task.id).id, type: 'children.integrated',
        payload: { sha, abandoned, summary: abandoned.length ? '已集成完成的子会话，部分子任务已放弃' : '已集成子会话候选' } });
      this.store.patchNode(nodeId, { status: 'succeeded', ended_at: new Date().toISOString() });
      this.store.patchNode(this.store.nodeByType(task.id, 'verify').id, { status: 'active', started_at: new Date().toISOString(), ended_at: null });
      const next = transitionTask(task.state, task.wait_reason, 'start_verify', task.autonomy_policy);
      this.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, checkpoint: 'verify' });
    });
  }

  private currentPlan(task: TaskRow): PlanRow {
    const plan = task.plan_version_id ? this.store.getPlan(task.plan_version_id) : this.store.latestPlan(task.id);
    if (!plan) throw new RdError(ErrorCodes.conflict, '还没有计划');
    return plan;
  }

  private resumableHandle(task: TaskRow, nodeId: string) {
    const handle = this.store.executions.last(task.id);
    if (!handle || handle.runner_kind !== 'cloud' || handle.epoch !== task.lease_epoch) return undefined;
    const attempt = this.store.mustAttempt(handle.attempt_id);
    if (attempt.node_id !== nodeId || attempt.status !== 'running') return undefined;
    if (['submitting', 'accepted', 'running', 'succeeded'].includes(handle.state)) return handle;
    throw new RdError(ErrorCodes.conflict, '原执行尚未确认停止');
  }

  private assertVersion(task: TaskRow, expected: number): void {
    if (task.version !== expected) {
      throw new RdError(ErrorCodes.version_conflict, '任务已被更新，请刷新后重试', { currentVersion: task.version });
    }
  }

  private assertDelivery(task: TaskRow, delivery: DeliveryKind): void {
    if ((task.trial || task.read_only_reason) && (delivery === 'push' || delivery === 'merge_request')) throw new RdError(ErrorCodes.unauthorized_action, '试运行或只读假设会话不能发布');
    // v3：分析类交付分析报告，发布类交付发布记录，评审类交付评审报告；都必须是只读类型。
    if (task.task_kind === 'review' && (task.work_kind === 'analysis' ? delivery !== 'analysis_report'
      : task.work_kind === 'release' ? delivery !== 'release_record' : delivery !== 'report')) throw new RdError(ErrorCodes.unauthorized_action, '只读任务禁止代码发布');
    const environment = (this.projectSnapshot(task) as ProjectRow & { environment?: EnvironmentDefinition }).environment ?? this.environment();
    const current = this.environment();
    if ((delivery === 'push' || delivery === 'merge_request') && (!environment.capabilities.includes('publish_branch') || !current.capabilities.includes('publish_branch'))) throw new RdError(ErrorCodes.unauthorized_action, '任务环境未授权推送分支');
    if (delivery === 'merge_request' && (!environment.capabilities.includes('create_mr') || !current.capabilities.includes('create_mr'))) throw new RdError(ErrorCodes.unauthorized_action, '任务环境未授权创建 MR');
  }

  private assertCurrentTaskAuthorization(task: TaskRow): void {
    if (task.trigger_id && this.store.automation.getTrigger(task.trigger_id)?.state === 'disabled') {
      throw new RdError(ErrorCodes.not_ready, '来源规则已停用，自动授权已撤回');
    }
    const current = this.environment();
    const required: AgentCapability[] = task.task_kind === 'review'
      ? (task.work_kind === 'analysis' ? ['read_code', 'submit_report', 'observe_systems'] : ['read_code', 'submit_report'])
      : ['read_code', 'edit_code', 'run_tests'];
    if (!required.every((capability) => current.capabilities.includes(capability)) || (task.task_kind === 'coding' && current.dependencyPolicy !== 'approved_commands')) throw new RdError(ErrorCodes.not_ready, '当前环境授权已收紧，任务不能继续');
  }

  private assertEpoch(taskId: string, epoch: number): void {
    const task = this.store.mustTask(taskId);
    if (this.p1Active && task.parent_task_id) {
      const parent = this.store.mustTask(task.parent_task_id);
      if (parent.stopping || !['understanding', 'running', 'verifying'].includes(parent.state)) {
        throw new RdError(ErrorCodes.fenced, '父任务已暂停或结束');
      }
      p1RunAuthority(this.store.database, task.id, this.store.openRun(task.id).id);
    }
    this.assertCurrentTaskAuthorization(task);
    if (task.lease_epoch !== epoch || this.killSwitch() || this.store.mustEmployee(task.employee_id).state !== 'ready' || this.controllers.get(taskId)?.signal.aborted) throw new RdError(ErrorCodes.fenced, '租约已失效', { epoch: task.lease_epoch });
  }

  private killSwitch(): boolean {
    return this.store.getSetting('kill_switch') === true;
  }

  private storeId(): string {
    return `tsk_${randomUUID().slice(0, 8)}`;
  }

  private async idempotent<T>(key: string | undefined, body: unknown, fn: () => Promise<{ status: number; body: T }>, persisted: (value: T) => unknown = (value) => value): Promise<{ status: number; body: T }> {
    if (!key) throw new RdError(ErrorCodes.validation, '缺少 Idempotency-Key');
    const hash = requestHash(body);
    const existing = this.store.getIdem(key);
    if (existing) {
      if (existing.request_hash !== hash) {
        throw new RdError(ErrorCodes.idempotency_conflict, '相同 Idempotency-Key 的请求内容不同');
      }
      if (existing.response_json && existing.status) {
        return { status: existing.status, body: JSON.parse(existing.response_json) as T };
      }
      throw new RdError(ErrorCodes.idempotency_conflict, '相同 Idempotency-Key 正在处理');
    }
    try {
      this.store.insertIdem(key, hash);
    } catch {
      throw new RdError(ErrorCodes.idempotency_conflict, '相同 Idempotency-Key 正在处理');
    }
    try {
      const result = await fn();
      this.store.completeIdem(key, result.status, persisted(result.body));
      return result;
    } catch (error) {
      this.store.deleteIdem(key);
      throw error;
    }
  }

  private employeeJson(employee: EmployeeRow, allowedProjects?: readonly string[]) {
    const configuration = this.configurations.get(employee.id);
    const projectIds = this.store.employeeProjects(employee.id).filter((id) => allowedProjects === undefined || allowedProjects.includes(id));
    const projectId = allowedProjects === undefined ? employee.project_id : employee.project_id && projectIds.includes(employee.project_id) ? employee.project_id : (projectIds[0] ?? null);
    const project = projectId ? this.store.getProject(projectId) : undefined;
    const environment = this.environment();
    const commands = project ? JSON.parse(project.commands_json) as ProjectCommand[] : [];
    const skills = parseEmployeeSkills(employee.skills_json);
    const ready = employee.state === 'ready';
    const readReady = ready && environment.capabilities.includes('read_code');
    const testsReady = ready && environment.capabilities.includes('run_tests') && environment.dependencyPolicy === 'approved_commands' && commands.some((command) => command.kind === 'test' && command.required);
    const publisherReady = ready && environment.capabilities.includes('create_mr') && this.view.publisher === 'gitlab';
    const readiness: ReadinessCheck[] = [
      { code: 'configuration', status: configuration ? 'ready' : 'blocked', message: configuration ? '岗位与技能版本已校验' : '配置包尚不可用', retryable: true },
      { code: 'repository', status: project ? 'ready' : 'blocked', message: project ? '已绑定本地仓库' : '未绑定仓库', retryable: true },
      { code: 'sandbox', status: this.runtime.id === 'fake' ? 'unchecked' : sandboxAvailable() ? 'ready' : 'unsupported', message: this.runtime.id === 'fake' ? '模拟执行环境' : sandboxPlatform() === 'linux-bwrap' ? 'Linux bubblewrap' : 'macOS Seatbelt', retryable: false },
      { code: 'model', status: this.modelRouteConfigured() ? 'ready' : 'unchecked', message: this.modelRouteConfigured() ? '模型路由已配置，实际调用以任务回执为准' : '模型路由未配置', retryable: true },
      { code: 'tests', status: testsReady ? 'ready' : 'blocked', message: testsReady ? '已配置必需测试命令，结果以平台复跑为准' : '缺少必需命令或环境执行授权', retryable: true },
      { code: 'publisher', status: publisherReady ? 'ready' : this.publisher.mode === 'fake' ? 'unchecked' : 'blocked', message: publisherReady ? 'GitLab凭证已配置，真实结果以发布对账为准' : '未配置真实GitLab发布，当前仅模拟', retryable: true },
    ];
    return {
      id: employee.id,
      name: employee.name,
      templateId: employee.template_id,
      state: employee.state,
      projectId,
      projectIds,
      defaultRunner: employee.default_runner,
      color: employee.color,
      bio: employee.bio,
      environmentId: employee.environment_id,
      scopeText: employee.scope_text,
      // v3 员工档案：职责只说明分工，能力范围决定上限（技能文本不授予权限）。
      responsibility: employee.responsibility,
      skills,
      skillLabel: skillLabel(skills),
      version: employee.version,
      caps: { readCode: readReady ? 'ready' : 'missing', editCode: readReady && environment.capabilities.includes('edit_code') ? 'ready' : 'missing', runTests: testsReady ? 'ready' : 'missing', submitReport: readReady && environment.capabilities.includes('submit_report') ? 'ready' : 'missing', deliverMr: publisherReady ? 'ready' : 'missing' },
      readiness,
      setup: employee.setup_json ? JSON.parse(employee.setup_json) as unknown : null,
      configuration: allowedProjects === undefined && configuration ? { manifest: configuration.manifest, roleDocs: configuration.prompts, skills: configuration.skills.map((item) => ({ ...item.manifest, content: item.content, loaded: false, used: false })) } : null,
      activeTaskCount: this.store.listTasks(['understanding', 'waiting', 'running', 'verifying', 'review', 'stopped'], { projectIds: allowedProjects, employeeId: employee.id })
        .filter((task) => task.employee_id === employee.id).length,
    };
  }

  private evidenceJson(evidence: EvidenceRow) {
    const coding = this.store.mustTask(evidence.task_id).task_kind === 'coding';
    const snapshot = coding ? this.store.artifacts(evidence.task_id).find((item) => item.kind === 'coding_diff' && item.evidence_id === evidence.id) : undefined;
    const codingArtifacts = coding ? persistedCodingArtifacts(snapshot ? JSON.parse(snapshot.data_json) as unknown : undefined, evidence.base_sha, evidence.commit_sha) : undefined;
    return { id: evidence.id, deliveryVersion: evidence.delivery_version, planVersionId: evidence.plan_version_id, commitSha: evidence.commit_sha, baseSha: evidence.base_sha,
      rangeCheck: evidence.range_check, tests: persistedTestEvidence(JSON.parse(evidence.tests_json)), checks: JSON.parse(evidence.checks_json) as unknown, replayCmd: evidence.replay_cmd, passed: evidence.passed === 1,
      ...(codingArtifacts ? { codingArtifacts } : {}) };
  }

  private frozenCodingDelivery(dataJson: string, baseSha: string, commitSha: string) {
    const data = JSON.parse(dataJson) as Record<string, unknown>;
    const evidence = data.evidence as (Record<string, unknown> & { baseSha: string; commitSha: string; tests: unknown }) | undefined;
    const codingArtifacts = persistedCodingArtifacts(data.codingArtifacts ?? evidence?.codingArtifacts, baseSha, commitSha);
    const bound = evidence?.baseSha === baseSha && evidence?.commitSha === commitSha;
    const verifiedArtifacts = bound ? codingArtifacts : persistedCodingArtifacts({}, baseSha, commitSha);
    return { ...data, codingArtifacts: verifiedArtifacts,
      ...(evidence ? { evidence: { ...evidence, tests: persistedTestEvidence(evidence.tests), codingArtifacts: verifiedArtifacts } } : {}) };
  }

  /**
   * X8: coarse progress for the read-only view. `checkpoint.stageIndex` counts internal nodes
   * (prepare=1, execute=2), not plan stage indexes, and one execution node covers every plan stage,
   * so the platform exposes one phase instead of ticking steps. Never model-reported.
   */
  private planProgress(task: TaskRow, current: NodeRow | null): PlanProgress | null {
    if (['review', 'done', 'partial', 'failed', 'stopped', 'cancelled'].includes(task.state)) return null;
    const byNode: Record<string, SessionPhase> = {
      understand: 'understanding', await_plan_approval: 'understanding',
      prepare_workspace: 'executing', execute: 'executing', await_children: 'executing', integrate: 'executing',
      verify: 'verifying', publish: 'publishing',
    };
    const fromNode = current ? byNode[current.type] : undefined;
    if (fromNode) return { phase: fromNode };
    if (task.wait_reason === 'publish') return { phase: 'publishing' };
    const byCheckpoint: Record<string, SessionPhase> = {
      understand: 'understanding', plan: 'understanding', prepare: 'executing',
      execute: 'executing', verify: 'verifying', publish: 'publishing',
    };
    const fromCheckpoint = byCheckpoint[task.checkpoint];
    if (fromCheckpoint) return { phase: fromCheckpoint };
    switch (task.state) {
      case 'understanding': return { phase: 'understanding' };
      case 'running': return { phase: 'executing' };
      case 'verifying': return { phase: 'verifying' };
      default: return null;
    }
  }

  /**
   * X8: one-line "needs you" text for the session list, computed in the list query. Only
   * platform-generated fields: gate rule names, the first question's title prefix (60 chars),
   * a fixed failure copy per failure code and the fixed publish copy.
   */
  private sessionAttention(task: TaskRow): SessionAttention | null {
    if (task.state === 'waiting' && task.wait_reason === 'gate') {
      const gate = this.store.gates(task.id).find((row) => row.state === 'pending');
      const names = gate ? this.gateRuleNames(gate) : [];
      return { kind: 'gate', text: names.length ? names.join('、') : '需要你确认的高风险操作' };
    }
    if (task.state === 'waiting' && task.wait_reason === 'question') {
      const open = this.store.openHumanOf(task.id, 'question');
      const questions = open ? (JSON.parse(open.payload_json) as { questions?: Question[] }).questions ?? [] : [];
      return { kind: 'question', text: attentionQuestionText(questions[0]?.prompt) ?? '需要你回答的阻塞问题' };
    }
    if (task.state === 'waiting' && task.wait_reason === 'publish') return { kind: 'publish', text: '发布结果待核对' };
    if (task.state === 'review') return { kind: 'review', text: `交付 v${task.delivery_version} 待你审阅` };
    if (task.state === 'failed') {
      const code = task.failure_json ? (JSON.parse(task.failure_json) as { code?: string }).code : undefined;
      return { kind: 'failed', text: failureAttentionText(code) };
    }
    return null;
  }

  /** Platform-owned Chinese rule names for the pending gate (never model text). */
  private gateRuleNames(gate: GateRow): string[] {
    const summary = JSON.parse(gate.summary_json) as { ruleIds?: GateRuleId[] };
    const ids = summary.ruleIds?.length ? summary.ruleIds : [gate.rule_id];
    return ids.map((id) => gateRuleLabels[id]).filter(Boolean);
  }

  private taskCard(task: TaskRow) {
    const full = this.project(task.id);
    return full.task;
  }

  private sessionActions(task: TaskRow): string[] {
    // R2: waiting/publish 只允许取消或手动核对（不能 pause/message）。
    if (task.state === 'waiting' && task.wait_reason === 'publish') return ['cancel', 'reconcile_publish'];
    const actions: string[] = [];
    if (!['done', 'partial', 'cancelled'].includes(task.state)) actions.push('cancel', 'message');
    if (task.trigger_id && this.store.automation.getTrigger(task.trigger_id)?.state === 'disabled') {
      if (task.state === 'review') actions.push('accept');
      return actions;
    }
    if (['queued', 'understanding', 'running', 'verifying'].includes(task.state)) actions.push('pause');
    if (task.state === 'stopped' || (task.state === 'waiting' && task.wait_reason === 'resource')) actions.push('resume');
    if (task.state === 'failed') {
      const failure = task.failure_json ? JSON.parse(task.failure_json) as { retryable?: boolean } : null;
      if (failure?.retryable !== false) actions.push('retry');
    }
    if (task.state === 'waiting' && task.wait_reason === 'question') actions.push('answer');
    if (task.state === 'waiting' && task.wait_reason === 'gate') actions.push('decide_gate');
    if (task.state === 'review') actions.push('accept', 'reject');
    return actions;
  }

  private project(taskId: string) {
    const task = this.store.mustTask(taskId);
    const runs = this.store.listRuns(task.id);
    const run = runs.filter((item) => item.ended_at === null).at(-1) ?? runs.at(-1);
    const nodes = this.store.nodes(task.id);
    const current = nodes.find((node) => node.status === 'active' || node.status === 'waiting') ?? null;
    const plan = task.plan_version_id ? this.store.getPlan(task.plan_version_id) : this.store.latestPlan(task.id);
    const question = this.store.openHumanOf(task.id, 'question');
    const questions = question ? (JSON.parse(question.payload_json) as { questions?: Question[] }).questions ?? [] : [];
    const pendingRow = this.store.pending().find((item) => item.task_id === task.id);
    const evidence = this.store.latestEvidence(task.id);
    const mrOp = this.store.getOp(`create_mr:${task.branch}`);
    const mr = mrOp?.state === 'done' && mrOp.result_json ? JSON.parse(mrOp.result_json) as PublishResult : null;
    const receipt = this.store.latestRuntimeReceipt(task.id) as RuntimeLoadReceipt | null;
    const binding = task.runtime_binding_json ? JSON.parse(task.runtime_binding_json) as RuntimeBinding : null;
    const artifacts = this.store.artifacts(task.id);
    const reviews = this.store.reviews(task.id);
    // X2 F4 read-only view addition: bind timeline events and deliveries to their own evidence/version.
    const evidenceById = new Map(this.store.listEvidence(task.id).map((row) => [row.id, row]));
    const reportArtifact = artifacts.find((item) => item.kind === 'report');
    const employee = this.store.mustEmployee(task.employee_id);
    const project = this.store.mustProject(task.project_id);
    return {
      ...(task.autonomy_policy === 'v2_publish' ? { allowedActions: this.sessionActions(task) } : {}),
      ...(task.autonomy_policy === 'v2_publish' ? { publishReconcile: this.publishReconcileView(task) } : {}),
      task: {
        id: task.id,
        publicNumber: task.public_number,
        title: task.title,
        kind: task.task_kind, baseSha: task.base_sha,
        // v3 只读字段：工作项类型与目标；v2 会话的 target 为 null。
        workKind: task.work_kind,
        target: task.target_json ? JSON.parse(task.target_json) as WorkTarget : null,
        configuration: binding ? { revisionId: binding.revisionId, bundleHash: binding.bundleHash, environmentId: employee.environment_id, environmentVersion: Number(binding.environmentVersion ?? 1), projectVersion: this.projectSnapshot(task).version, profileVersion: binding.profileVersion, engineVersion: receipt?.engineVersion, loaded: Boolean(receipt), simulated: this.runtime.id === 'fake' } : null,
        goal: task.goal,
        state: task.state as TaskState,
        waitReason: task.wait_reason as WaitReason | null,
        employeeId: task.employee_id,
        employeeName: employee.name,
        projectId: task.project_id,
        projectName: project.name,
        planVersion: plan?.version ?? null,
        planVersionId: plan?.id ?? null,
        deliveryVersion: task.delivery_version,
        version: task.version,
        updatedAt: task.updated_at,
        location: task.selected_runner === 'cloud' ? '模拟云端' : this.view.runtime === 'fake' ? '本机 · FakeRuntime' : '本机 · DSH',
        runner: task.selected_runner, queueReason: task.queue_reason, parentId: task.parent_task_id, childKey: task.child_key,
        runId: run?.id ?? null,
        runStatus: run?.status ?? null,
        parentRunId: run?.parent_run_id ?? null,
        branch: task.branch,
        stopping: task.stopping === 1,
        currentNode: current ? { id: current.id, type: current.type, status: current.status } : null,
        budget: budgetOf(task),
      },
      plan: plan ? {
        id: plan.id,
        version: plan.version,
        status: plan.status,
        progress: this.planProgress(task, current),
        planHash: plan.plan_hash,
        goal: plan.goal,
        context: JSON.parse(plan.context_json) as Record<string, unknown>,
        acceptanceChecks: JSON.parse(plan.acceptance_checks_json) as AcceptanceCheck[],
        stages: JSON.parse(plan.stages_json) as unknown,
        acceptance: JSON.parse(plan.acceptance_json) as string[],
        allowedPaths: JSON.parse(plan.allowed_paths_json) as string[],
        forbidden: JSON.parse(plan.forbidden_json) as string[],
        delivery: plan.delivery,
      } : null,
      notes: this.store.inputs(task.id).map((item) => ({ ...item, createdAt: item.at })),
      failure: task.failure_json ? JSON.parse(task.failure_json) as { code: string; message: string; retryable: boolean; recoveryAction: string } : null,
      runtimeReceipt: receipt,
      report: reportArtifact ? JSON.parse(reportArtifact.data_json) as ReviewReport : null,
      deliveries: artifacts.filter((item) => ['report', 'coding_delivery'].includes(item.kind)).map((item) => {
        const review = reviews.find((entry) => entry.delivery_version === item.delivery_version);
        const rework = reviews.find((entry) => entry.delivery_version === item.delivery_version && entry.decision === 'reject');
        const submittedAt = (item.evidence_id ? evidenceById.get(item.evidence_id)?.created_at : undefined) ?? null;
        return {
          version: item.delivery_version,
          kind: item.kind === 'report' ? 'report' : 'coding',
          status: ({ accept: 'accepted', reject: 'rejected', partial: 'partial' } as Record<string, string>)[review?.decision ?? ''] ?? 'submitted',
          baseSha: item.base_sha,
          reportHash: item.sha256,
          submittedAt,
          reworkComment: rework?.comment?.trim() ? rework.comment : null,
          report: item.kind === 'report' ? JSON.parse(item.data_json) as ReviewReport : null,
          ...(item.kind === 'report' ? {} : this.frozenCodingDelivery(item.data_json, item.base_sha, item.sha256)),
        };
      }),
      questions,
      answers: this.store.answers(task.id),
      timeline: this.store.eventsAfter(task.id, 0).map((event) => {
        const payload = JSON.parse(event.payload_json) as { summary?: string; evidenceId?: string };
        const deliveryVersion = event.type === 'verify.finished' && typeof payload.evidenceId === 'string'
          ? evidenceById.get(payload.evidenceId)?.delivery_version : undefined;
        return { eventId: event.id, type: event.type, summary: payload.summary ?? event.type, at: event.at,
          ...(deliveryVersion === undefined ? {} : { deliveryVersion }) };
      }),
      evidence: evidence ? this.evidenceJson(evidence) : null,
      mr: mr ? { iid: mr.iid, url: mr.url, simulated: mr.simulated, sha: mr.sha } : null,
      pending: pendingRow ? { type: pendingRow.type, title: (JSON.parse(pendingRow.payload_json) as { title?: string }).title ?? pendingRow.title } : null,
    };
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
