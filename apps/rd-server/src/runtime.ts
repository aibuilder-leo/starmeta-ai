import { ErrorCodes, RdError, WPS_CONTEXT_HEADING, type DesktopReceipt, type QuestionAnswer, type ParallelPlan, type AnalysisMode, type AnalysisReport, type DeliveryKind, type TaskKind, type WorkKind, type ReviewReport, type ReleaseRecord, type RuntimeBinding, type RuntimeLoadReceipt, type ProjectCommand, type AcceptanceCheck, type AgentCapability, type GateAction, type GatePolicy, type GateRuleId, type AuthorizationSnapshot, type AutonomyPolicy, type ChildSessionRequest, type KnowledgeHit } from '@starmeta-ai/contracts/rd';
import { gitOk } from './git';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedRepositoryPath, readRepositoryFile, writeRepositoryFile, type WorkspaceBackend } from './runtime-files';
import type { RepoMap } from './repo-map';
import { DEFAULT_EXEC_TIMEOUT_MS, type SandboxProvider } from './providers/sandbox';
import type { SandboxOutputSink } from './sandbox-output';
import type { ObserveRuntime } from './observations';
import type { ReleaseToolkit } from './release';
import { matchGlob } from './verify';
import { DELIVERY_QUESTION, SCOPE_QUESTION } from './platform-questions';

const RUNTIME_FAILURE_MESSAGES = {
  runtime_max_tokens: '模型输出达到令牌上限，未形成有效交付；可调整配置后重新开始',
  runtime_model_throttled: '模型服务达到限流阈值，请稍后重试',
  runtime_model_upstream: '模型服务调用失败；请检查模型连接与授权配置',
  runtime_model_budget: '模型调用次数达到本次运行上限',
  runtime_missing_finish: '模型回合结束，但未提交结构化交付',
  runtime_cancelled: '运行已取消',
  runtime_timeout: '运行达到配置的超时时间',
  runtime_child_exited: '运行单元提前退出',
  runtime_turn_blocked: '模型回合受阻，未形成有效交付',
  runtime_context_exceeded: '任务上下文超过模型上限；可拆分工作项或改用更大窗口的模型',
  // Y1-10: platform prompt / model route changed after the session was bound; the frozen task
  // binding no longer matches, so the old session must not silently resume. Recovery is a new
  // session (never an automatic retry with different platform rules).
  runtime_task_configuration_changed: '平台规则已升级，请新开会话',
} as const;
export type RuntimeFailureCode = keyof typeof RUNTIME_FAILURE_MESSAGES;
export interface ModelUsageSummary {
  calls: number;
  promptTokensMax: number;
  promptTokensTotal: number;
  completionTokensTotal: number;
  /** Calls whose provider stream carried no usage frame; totals exclude them. */
  unknownUsageCalls: number;
}
export interface ContextCompaction { kind: 'prune' | 'summary'; freedTokens?: number }
/** Only fixed, non-sensitive diagnostics cross the runtime/control-plane boundary. */
export class RuntimeFailure extends Error {
  constructor(readonly code: RuntimeFailureCode) { super(RUNTIME_FAILURE_MESSAGES[code]); this.name = 'RuntimeFailure'; }
}
export class GatePendingError extends Error {
  constructor(readonly gateId: string) { super('已提交人工确认，本轮结束'); this.name = 'GatePendingError'; }
}

export interface Question {
  id: string;
  prompt: string;
  options: Array<{ id: string; label: string; recommended?: boolean }>;
  noAssume?: boolean;
}

export interface PlanDraft {
  goal: string;
  context: Record<string, unknown>;
  stages: Array<{ name: string; detail: string }>;
  acceptance: string[];
  allowedPaths: string[];
  forbidden: string[];
  delivery: DeliveryKind;
  acceptanceChecks?: AcceptanceCheck[];
  riskyActions?: { ruleId: GateRuleId; detail: string }[];
  assumptions?: string[];
  apiChanges?: string[];
  children?: ChildSessionRequest[];
  parallel?: ParallelPlan;
}

/**
 * v3 工具网关的沙箱句柄：`starmate_exec` 与沙箱文件后端共用。没有它时执行类工具
 * 直接失败（提供方不可用即失败，不回退到本机无隔离执行）。
 */
export interface SandboxAttemptHandle {
  sandboxId: string;
  provider: SandboxProvider;
  /** 已脱敏、已入库并可广播的输出管道。 */
  output: SandboxOutputSink;
}

/**
 * v3 评审工具 `starmate_mr_read` 的数据：创建时冻结的 MR、diff，以及平台在验证沙箱
 * 对头提交跑出的验证结果（没有则为 `not_run`）。只读，不含凭证。
 */
export interface ReviewRuntime {
  inlineSide?: 'RIGHT';
  mergeRequest: {
    iid: number;
    title: string;
    description: string | null;
    sourceBranch: string;
    targetBranch: string;
    headSha: string;
    state: string;
    author: string;
  };
  diff: { files: Array<{ path: string; additions: number | null; deletions: number | null; patch: string; truncated: boolean }> };
  verification: { status: 'not_run' | 'passed' | 'failed' | 'unavailable'; tests: unknown[]; evidenceId: string | null };
}

export interface ToolActivity {
  tool: 'read' | 'search' | 'write' | 'command';
  path?: string;
  commandId?: string;
  exitCode?: number | null;
  failed?: boolean;
}

export interface AttemptContext {
  attemptId: string;
  taskId: string;
  runId: string;
  epoch: number;
  nodeType: string;
  cwd: string | null;
  home: string | null;
  /** v3：文件工具指向的后端；缺省时保持本机工作区行为。 */
  workspaceBackend?: WorkspaceBackend;
  /** v3：工作沙箱句柄；缺省时 `starmate_exec` 拒绝执行。 */
  sandbox?: SandboxAttemptHandle;
  /** v3：页面观察工具的运行期句柄（分析 / 发布回看）；缺省时观察工具不注册。 */
  observe?: ObserveRuntime;
  /** v3 评审：冻结的 MR、diff 与平台验证结果；缺省时 `starmate_mr_read` 不注册。 */
  review?: ReviewRuntime;
  /** v3 发布：平台发布权威句柄；缺省时 `starmate_release_request` / `starmate_pipeline_status` 不注册。 */
  release?: ReleaseToolkit;
  deadlineAt?: string;
  /** From the task's confirmed execution budget, never model input. */
  attemptTimeoutMs?: number;
  signal?: AbortSignal;
  onLoadReceipt?: (receipt: RuntimeLoadReceipt) => void | Promise<void>;
  remember?: (text: string, scope: 'project' | 'employee', callId: string) => unknown;
  /** 工具活动的非敏感摘要（T17）：只含工具类别、仓库相对路径、命令 ID 与退出码，不含文件内容和命令输出。 */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Per-attempt model usage totals (numbers only), reported once when the attempt ends. */
  onModelUsage?: (usage: ModelUsageSummary) => void;
  onDesktopReceipt?: (receipt: DesktopReceipt) => void;
  /** DSH replaced older context with a pruned or summarized form; never carries the summary text. */
  onContextCompacted?: (event: ContextCompaction) => void;
  /** Parent-owned cost meter. Prices come from server configuration, never from model output. */
  meter?: (input: { modelCostMilli: number }) => void;
  /** True after the platform aborted this attempt for exceeding its model-cost budget. */
  modelBudgetBlocked?: () => boolean;
  /** Gate policy frozen for this attempt. Absent makes the write-time deletion detector fail closed. */
  gatePolicy?: GatePolicy;
  gate?: (request: { action: GateAction; ruleIds: GateRuleId[] }) => 'allow';
  /** Server-side validation of a group lead's proposed paths, before ending the planning turn. */
  resolveDelegation?: (draft: PlanDraft) => ParallelPlan;
  snapshot: {
    delegation?: { members: Array<{ childKey: string; subject: string; testPaths?: string[] }>; canAddLead: boolean };
    goal: string;
    planHash: string | null;
    planConfirmed: boolean;
    allowedPaths: string[];
    answers: QuestionAnswer[];
    delivery: DeliveryKind | null;
    publicNumber: string;
    taskKind?: TaskKind;
    /** v3 工作项类型；未设置时按 v2 的 `taskKind` 推断。 */
    workKind?: WorkKind;
    analysisMode?: AnalysisMode;
    /** Set by the server for a frozen onboarding card, never inferred from the user's goal. */
    onboarding?: true;
    intake?: true;
    intakeRepair?: true;
    desktopPilot?: true;
    baseSha?: string;
    configBinding?: RuntimeBinding;
    plan?: PlanDraft;
    notes?: unknown[];
    rework?: unknown[];
    previousReport?: { source: 'untrusted_previous_report'; deliveryVersion: number; reportHash: string; report: ReviewReport };
    failureEvidence?: unknown;
    positionWritablePaths?: string[];
    protectedPaths?: string[];
    commands?: ProjectCommand[];
    conventionsText?: string;
    environmentCapabilities?: AgentCapability[];
    publisherCapabilities?: AgentCapability[];
    autonomyPolicy?: AutonomyPolicy;
    authorization?: AuthorizationSnapshot;
    gateDecisions?: { approved: string[]; rejected: string[] };
    migrationDirs?: string[];
    memories?: Array<{ id: string; revision: number; text: string }>;
    skills?: Array<{ skillId: string; version: string; contentHash: string; source: 'catalog' | 'local'; content: string }>;
    /** v3 分析 / 发布：本项目已登记的监控 / 日志系统（只含 id、类别、名称），供模型选择 systemId。 */
    systems?: Array<{ id: string; kind: string; name: string }>;
    /** 告警发起的排查：平台写入的告警编号与已登记的来源系统（外部数据，只用于定位）。 */
    alert?: { alertId: string; systemId?: string; systemName?: string };
    /** v3 发布：本项目的非生产发布环境清单（只含 id、名称、目标分支），供模型选择 targetId。 */
    deployTargets?: Array<{ id: string; name: string; ref: string }>;
    /** K1 只读知识库快照（不可信来源，只作数据）。 */
    knowledge?: KnowledgeHit[];
    repoMap?: RepoMap;
  };
  fence: (epoch: number) => void;
}

export type RuntimeResult =
  | { type: 'ask'; questions: Question[] }
  | { type: 'plan'; plan: PlanDraft }
  | { type: 'submit_delivery'; claimedSha: string; changedPaths: string[] }
  | { type: 'submit_report'; report: ReviewReport }
  | { type: 'submit_analysis'; report: AnalysisReport }
  | { type: 'submit_release'; record: ReleaseRecord }
  | { type: 'deferred' }
  | { type: 'gate_pending'; gateId: string };

export interface AgentRuntime {
  readonly workTimeoutMs?: number;
  readonly id: 'fake' | 'dsh';
  run(ctx: AttemptContext): Promise<RuntimeResult>;
  stop?(taskId: string): Promise<void>;
  close?(): Promise<void>;
  probe?(binding: RuntimeBinding, cwd: string): Promise<RuntimeLoadReceipt>;
}

/** 脚本化运行时：理解阶段只提问或出计划，确认后才写工作区。 */
export class FakeRuntime implements AgentRuntime {
  readonly id = 'fake' as const;
  plantFailure = false;
  deferExecute = false;

  async run(ctx: AttemptContext): Promise<RuntimeResult> {
    try {
      ctx.fence(ctx.epoch);
      if (ctx.snapshot.autonomyPolicy === 'v2_publish' && this.scenarioGoal(ctx).includes('【记住】')) {
        ctx.remember?.('遵循本次用户明确的修改要求', 'project', 'fake');
      }
      if (ctx.nodeType === 'understand') return await this.understand(ctx);
      // Await inside the try so a gate opened during an async execute becomes gate_pending here.
      if (ctx.nodeType === 'execute') return await this.execute(ctx);
      throw new RdError(ErrorCodes.unauthorized_action, `运行时不接受节点 ${ctx.nodeType}`);
    } catch (error) {
      if (error instanceof GatePendingError) return { type: 'gate_pending', gateId: error.gateId };
      throw error;
    }
  }

  private scenarioGoal(ctx: AttemptContext): string {
    return ctx.snapshot.goal.split(`\n\n${WPS_CONTEXT_HEADING}\n`, 1)[0] ?? '';
  }

  private async understand(ctx: AttemptContext): Promise<RuntimeResult> {
    const v2 = ctx.snapshot.autonomyPolicy === 'v2_publish';
    const goal = this.scenarioGoal(ctx);
    if (v2 && goal.includes('【需要澄清】') && !ctx.snapshot.answers.some((answer) => answer.questionId === 'q_scope')) {
      return { type: 'ask', questions: [SCOPE_QUESTION] };
    }
    if (ctx.snapshot.workKind === 'analysis') {
      // 分析类：先观察页面（只读），再提交分析报告；不写仓库、不运行写入命令。
      return {
        type: 'plan',
        plan: {
          goal: ctx.snapshot.goal,
          context: { baseline: '仓库 HEAD', source: 'web', observationTools: ctx.snapshot.analysisMode === 'code_only' ? [] : ['starmate_observe_open', 'starmate_observe_act', 'starmate_observe_capture'] },
          stages: ctx.snapshot.analysisMode === 'code_only' ? [{ name: '分析', detail: '只读检查固定基线的代码与提交历史' }] : [{ name: '观察', detail: '逐个读取必需系统页面并留存观察' }, { name: '分析', detail: '把观察与近期变更关联成结论' }],
          acceptance: ['结论只引用平台留存的观察或代码位置', '可信度不超过平台上限'],
          allowedPaths: [], forbidden: ['修改代码', '运行写入命令', '提交或推送'], delivery: 'analysis_report',
        },
      };
    }
    if (ctx.snapshot.workKind === 'release') {
      // 发布类：只读核对目标与提交，发布由平台的 `starmate_release_request` 触发。
      return {
        type: 'plan',
        plan: {
          goal: ctx.snapshot.goal,
          context: { baseline: '仓库 HEAD', source: 'web', deployTargets: (ctx.snapshot.deployTargets ?? []).map((target) => target.id) },
          stages: [{ name: '核对', detail: '核对发布目标与已验证提交' }, { name: '发布', detail: '由平台触发流水线并回读结果' }, { name: '回看', detail: '发布后查看已登记系统' }],
          acceptance: ['只发布清单内的非生产目标', '只发布通过平台验证且在目标分支上的提交', '回看没有成功的观察时记录异常'],
          allowedPaths: [], forbidden: ['修改代码', '回滚', '触发清单外目标'], delivery: 'release_record',
        },
      };
    }
    if (ctx.snapshot.taskKind === 'review') {
      const source = readRepositoryFile(ctx, 'README.md', 1, 3);
      // V12 合成评审场景使用固定的两个产品 section；其余评审仍检查README入口。
      const v12Review = goal.includes('【阻塞发现】') || goal.includes('【坏行号】');
      const sectionIds = v12Review ? ['feature', 'validation'] : ['repository-basics'];
      return { type: 'plan', plan: { goal: ctx.snapshot.goal, context: { baseSha: ctx.snapshot.baseSha, requiredSectionIds: sectionIds, inspected: source.path, simulated: true }, stages: [{ name: '只读评审', detail: '合成运行时检查README入口，报告不代表真实产品覆盖评审' }], acceptance: ['合成报告引用固定基线文件行'], allowedPaths: [], forbidden: ['修改代码', '运行命令', '提交或推送'], delivery: 'report' } };
    }
    const skip = v2 || goal.includes('【跳过澄清】');
    if (ctx.snapshot.answers.length === 0 && !skip) return { type: 'ask', questions: [DELIVERY_QUESTION] };
    // v3：理解阶段的 `exec` 一律只读；输出进入计划上下文，模拟回归也能看到终端内容。
    const sandboxTerminal = ctx.sandbox ? await this.sandboxExec(ctx, 'git log --oneline -3', true) : undefined;
    const answer = ctx.snapshot.answers.find((item) => item.questionId === 'q_delivery');
    // The synthetic runtime cannot interpret prose as a choice to push or publish.
    const chosen = answer && ('optionId' in answer ? answer.optionId : 'diff');
    const strongest: DeliveryKind = ctx.snapshot.publisherCapabilities?.includes('publish_branch')
      ? ctx.snapshot.publisherCapabilities.includes('create_mr') ? 'merge_request' : 'push'
      : 'diff';
    const delivery: DeliveryKind = v2 ? strongest : chosen === 'diff' || chosen === 'push' || chosen === 'merge_request'
      ? chosen
      : 'merge_request';
    const delegation = ctx.snapshot.delegation;
    const assigned = delegation?.members.map(({ childKey, subject, testPaths }) => ({
      childKey, goal: subject, allowedPaths: [(testPaths ? 'test/' : 'src/') + childKey + '.spec.ts'],
      runnerPref: 'local' as const, dependsOn: [] as string[],
    }));
    if (assigned && delegation?.canAddLead && delegation.members.every(m => m.testPaths)) {
      for (const member of assigned) member.dependsOn.push('lead');
      assigned.push({ childKey: 'lead', goal: '实现需求中的业务改动', allowedPaths: ['src/lead.ts'], runnerPref: 'local', dependsOn: [] });
    }
    return {
      type: 'plan',
      plan: {
        goal: ctx.snapshot.goal,
        context: { baseline: '仓库 HEAD', source: 'web', ...(sandboxTerminal ? { sandboxTerminal: sandboxTerminal.output } : {}) },
        stages: [
          { name: '编码', detail: '只在允许路径内写下本任务说明' },
          { name: '测试', detail: '由平台在同一提交上复跑约定命令' },
        ],
        acceptance: ['改动不超出允许路径', '约定测试命令有结构化结果且失败数为 0', '未执行的检查不算通过'],
        allowedPaths: ctx.snapshot.positionWritablePaths?.length && !ctx.snapshot.allowedPaths.length ? ctx.snapshot.positionWritablePaths.slice(0, 1) : v2 && ctx.snapshot.allowedPaths.length ? ctx.snapshot.allowedPaths
          : ['src/**', 'test/**', ...(v2 && goal.includes('【依赖】') ? ['package.json'] : [])],
        forbidden: ['合并默认分支', '部署', '删除分支'],
        delivery,
        ...(v2 && goal.includes('【依赖】') ? { riskyActions: [{ ruleId: 'dependency_change' as const, detail: '升级依赖' }] } : {}),
        ...(assigned ? { children: assigned } : v2 && goal.includes('【并行】') ? { children: [
          { childKey: 'backend', goal: '实现后端子任务', allowedPaths: ['src/**'], runnerPref: 'local' as const, dependsOn: [] },
          { childKey: 'tests', goal: '实现测试子任务', allowedPaths: ['test/**'], runnerPref: 'auto' as const, dependsOn: [] },
        ] } : {}),
      },
    };
  }

  private async execute(ctx: AttemptContext): Promise<RuntimeResult> {
    if (!ctx.snapshot.planConfirmed) {
      throw new RdError(ErrorCodes.plan_not_confirmed, '未确认计划前不得改业务代码');
    }
    if (!ctx.cwd || !ctx.home) throw new RdError(ErrorCodes.conflict, '工作区尚未准备');
    if (this.deferExecute) return { type: 'deferred' };
    ctx.fence(ctx.epoch);
    if (ctx.snapshot.workKind === 'analysis') {
      // 分析类：通过页面观察工具读取系统，再提交带平台引用 id 的分析报告。
      if (ctx.snapshot.analysisMode === 'code_only') {
        return { type: 'submit_analysis', report: {
          conclusion: '本次仅检查代码，线上表现未验证。', confidence: 'low',
          claims: [{ text: '无法从代码确定线上表现。', status: 'unconfirmed', evidence: [] }],
          notRuledOut: [], recommendation: '登记监控或日志后复核线上表现。', unreadSystems: [],
        } };
      }
      if (!ctx.observe) throw new Error('observe.unavailable');
      const goal = this.scenarioGoal(ctx);
      const observationIds: string[] = [];
      const systems = await ctx.observe.systems();
      if (!goal.includes('【全部失败】')) {
        for (const [index, system] of systems.entries()) {
          if (goal.includes('【未读】') && index === 0) continue;
          const page = await ctx.observe.open({ systemId: system.id, pathAndQuery: '/' });
          observationIds.push((await ctx.observe.capture({ pageId: page.pageId })).observationId);
        }
      }
      if (observationIds.length === 0) {
        // 登录过期 / 全部不可读：如实写明未读到，可信度低，不编造日志内容。
        return { type: 'submit_analysis', report: { conclusion: '没有可确认的结论：必需系统均未读取成功（登录过期或不可访问），未读到日志。', confidence: 'low', claims: [{ text: '没有任何成功的页面观察，无法确认结论。', status: 'unconfirmed', evidence: [] }], notRuledOut: ['全部必需系统均未读取成功'], recommendation: '待系统可用后重新分析。', unreadSystems: systems.map((system) => system.id) } };
      }
      const evidence: Array<{ type: 'observation'; observationId: string } | { type: 'change'; ref: string } | { type: 'code'; path: string; startLine: number; endLine: number; sha: string }> =
        goal.includes('【伪造引用】') ? [{ type: 'observation', observationId: 'obs_forged_platform_never_stored' }]
          : observationIds.slice(0, 3).map((observationId) => ({ type: 'observation', observationId }));
      if (!goal.includes('【伪造引用】')) {
        const recent = await ctx.observe.changesRecent({ hours: 24 });
        const first = recent[0];
        if (first) evidence.push({ type: 'change', ref: first.ref });
        if (ctx.snapshot.baseSha) evidence.push({ type: 'code', path: 'README.md', startLine: 1, endLine: 1, sha: ctx.snapshot.baseSha });
      }
      return { type: 'submit_analysis', report: { conclusion: '合成分析：延迟升高与上游超时相关。', confidence: goal.includes('【中可信】') ? 'medium' : 'high', claims: [{ text: '监控与日志显示上游超时。', status: 'confirmed', evidence }], notRuledOut: ['容量与依赖抖动未排除'], recommendation: '建议转入开发修复上游超时。', unreadSystems: [] } };
    }
    if (ctx.snapshot.workKind === 'release') {
      // 合成发布：用平台的发布工具请求第一个非生产目标；回看没有观察时记录只能是异常。
      if (!ctx.release) throw new Error('release.unavailable');
      const target = ctx.release.targets()[0];
      if (!target) throw new Error('发布环境清单为空');
      if (!ctx.snapshot.baseSha) throw new Error('固定基线缺失');
      const requested = await ctx.release.request({ targetId: target.id, sha: ctx.snapshot.baseSha });
      // 结果不明：不重试触发，等平台只读核对；本回合不提交发布记录。
      if (requested.outcomeUnknown) return { type: 'deferred' };
      const status = await ctx.release.status({ releaseId: requested.releaseId });
      return {
        type: 'submit_release',
        record: {
          targetId: target.id, targetName: target.name, sha: ctx.snapshot.baseSha,
          verifiedEvidenceId: 'synthetic_runtime', pipelineId: status.pipelineId ?? 'unknown', stages: [],
          watchObservationIds: [], outcome: 'anomaly', note: '合成运行时：发布后没有回看观察',
        },
      };
    }
    if (ctx.snapshot.taskKind === 'review') {
      const goal = this.scenarioGoal(ctx);
      // V12 合成评审场景：预埋缺陷 + 第一次引用不存在的行号，平台拒绝后按失败证据修正。
      if (goal.includes('【阻塞发现】') || goal.includes('【坏行号】')) {
        const baseSha = ctx.snapshot.baseSha;
        if (!baseSha) throw new Error('固定基线缺失');
        const failedBefore = Boolean((ctx.snapshot.failureEvidence as { failure?: unknown; evidence?: unknown } | undefined)?.failure || (ctx.snapshot.failureEvidence as { failure?: unknown; evidence?: unknown } | undefined)?.evidence);
        const badLine = goal.includes('【坏行号】') && !failedBefore;
        const line = badLine ? 9999 : 2;
        return { type: 'submit_report', report: { schemaVersion: 1, taskKind: 'review', baseSha, summary: '预埋缺陷：percent 没有参与计算，越界也没有抛错。',
          sections: [{ id: 'feature', title: '功能覆盖', status: 'covered', summary: '折扣计算缺失。', evidenceIds: ['code', 'req'] },
            { id: 'validation', title: '测试依据', status: 'covered', summary: '测试可复现失败；本轮未执行。', evidenceIds: ['tests'] }],
          findings: [{ id: 'f1', level: 'blocking', severity: 'P1', title: 'percent 未参与计算', description: 'applyDiscount 直接返回原价，REQ-2 的 80 未实现；越界参数也没有抛错。', requirementId: 'feature', evidenceIds: ['code', 'req'] }],
          evidence: [{ id: 'req', source: 'design', path: 'README.md', startLine: 1, endLine: 4, claim: '需求要求按百分比计算并校验越界' },
            { id: 'code', source: 'code', path: 'src/discount.mjs', startLine: line, endLine: line, claim: '实现返回原价' },
            { id: 'tests', source: 'test', path: 'test/check.mjs', startLine: 1, endLine: 1, claim: '测试断言 80 与越界抛错' }],
          limitations: ['未执行本轮测试；只做静态对照。'] } };
      }
      const source = readRepositoryFile(ctx, 'README.md', 1, 1);
      if (!ctx.snapshot.baseSha) throw new Error('固定基线缺失');
      const ids = (ctx.snapshot.plan?.context.requiredSectionIds ?? ['repository-basics']) as string[];
      return { type: 'submit_report', report: { schemaVersion: 1, taskKind: 'review', baseSha: ctx.snapshot.baseSha, summary: '合成只读报告：确认仓库说明入口可读，不代表真实产品覆盖评估。', sections: ids.map((id) => ({ id, title: id, status: 'partial', summary: '合成运行时仅检查README入口；实际产品与实现对照需真实评审。', evidenceIds: ['readme'] })), findings: [], evidence: [{ id: 'readme', source: 'scope', path: source.path, startLine: 1, endLine: 1, claim: '仓库说明入口存在' }], limitations: ['FakeRuntime合成结果', '未执行测试', '未评估真实业务功能'] } };
    }
    const paths: string[] = [];
    const rejected = ctx.snapshot.notes?.some((item) => (item as { kind?: string }).kind === 'gate_rejected');
    // 【慢】: the first execute attempt parks until the platform's wall-clock budget aborts it, so
    // the attempt fails with runtime_timeout and the control plane can open a budget gate. An
    // approved retry (gate decisions present) or a rejected attempt falls through to the normal
    // delivery path so the session can finish after the human decision.
    if (ctx.snapshot.autonomyPolicy === 'v2_publish' && this.scenarioGoal(ctx).includes('【慢】') && !rejected &&
      (ctx.snapshot.gateDecisions?.approved ?? []).length === 0) {
      const signal = ctx.signal;
      if (signal && !signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      throw new RuntimeFailure('runtime_timeout');
    }
    if (ctx.snapshot.autonomyPolicy === 'v2_publish' && !rejected) {
      if (this.scenarioGoal(ctx).includes('【删除提交】')) return this.bulkDeletion(ctx, 'direct');
      if (this.scenarioGoal(ctx).includes('【删除】')) return this.bulkDeletion(ctx, 'write');
      if (this.scenarioGoal(ctx).includes('【依赖】')) {
        let content: Record<string, unknown> = {};
        try { content = JSON.parse(readFileSync(checkedRepositoryPath(ctx, 'package.json'), 'utf8')) as Record<string, unknown>; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const dependencies = typeof content.dependencies === 'object' && content.dependencies !== null ? content.dependencies as Record<string, unknown> : {};
        const manifest = JSON.stringify({ ...content, dependencies: { ...dependencies, 'starmate-fixture': '1.0.0' } }, null, 2) + '\n';
        // 沙箱模式下写进沙箱工作区；写到控制面本机工作区会让返工导入候选时误判为本地改动。
        if (ctx.workspaceBackend) await ctx.workspaceBackend.writeFile('package.json', manifest);
        else writeRepositoryFile(ctx, 'package.json', manifest);
        paths.push('package.json');
      }
      if (this.scenarioGoal(ctx).includes('【越界】')) {
        if (ctx.workspaceBackend) await ctx.workspaceBackend.writeFile('docs/starmate-note.md', `# ${ctx.snapshot.publicNumber}\n`);
        else writeRepositoryFile(ctx, 'docs/starmate-note.md', `# ${ctx.snapshot.publicNumber}\n`);
        paths.push('docs/starmate-note.md');
      }
    }
    const candidates = ['src/starmate-note.txt', 'test/starmate-note.txt', ...ctx.snapshot.allowedPaths.flatMap(pattern => {
      if (!pattern.includes('*')) return [pattern];
      if (pattern.endsWith('/**') && !pattern.slice(0,-3).includes('*')) return [pattern.slice(0,-3) + '/starmate-note.txt'];
      return [];
    })];
    const path = ctx.workspaceBackend
      ? candidates.find((candidate) => ctx.snapshot.allowedPaths.some((pattern) => matchGlob(candidate, pattern)))
      : candidates.find((candidate) => {
        if (!ctx.snapshot.allowedPaths.some((pattern) => matchGlob(candidate, pattern))) return false;
        try { checkedRepositoryPath(ctx, candidate, true); return true; }
        catch (error) { if (error instanceof GatePendingError) throw error; return false; }
      });
    if (!path) throw new Error('没有允许的合成写入路径');
    const written = `task ${ctx.snapshot.publicNumber}\nattempt ${ctx.attemptId}\n${ctx.snapshot.plan?.goal ?? ctx.snapshot.goal}\n`;
    if (ctx.workspaceBackend) await ctx.workspaceBackend.writeFile(path, written);
    else writeRepositoryFile(ctx, path, written);
    paths.push(path);
    if (this.plantFailure) {
      if (ctx.workspaceBackend) await ctx.workspaceBackend.writeFile('src/FAIL', 'fail\n');
      else writeRepositoryFile(ctx, 'src/FAIL', 'fail\n');
      paths.push('src/FAIL');
    }
    // 模拟的工具活动，让本地开发也能看到分组后的过程记录（T17）。
    for (const read of ['README.md', 'package.json']) ctx.onToolActivity?.({ tool: 'read', path: read });
    ctx.onToolActivity?.({ tool: 'search', path: 'src' });
    for (const item of paths) ctx.onToolActivity?.({ tool: 'write', path: item });
    // v3：执行阶段的 `exec` 让模拟回归也能看到终端输出（沙箱内不启动真实进程）。
    if (ctx.sandbox) {
      await this.sandboxExec(ctx, 'npm test', false);
      ctx.onToolActivity?.({ tool: 'command', exitCode: 0 });
    }
    // v3 候选提交必须落在沙箱工作区（控制面随后用 `exportCandidate` 摘要校验）；
    // 模拟提供方给出本地检查点根，真实提供方没有本地路径时退回本机工作区（V13 实现）。
    const sandboxRepo = ctx.sandbox?.provider.workspacePath?.(ctx.sandbox.sandboxId);
    const sandboxHome = ctx.sandbox?.provider.sandboxHome?.(ctx.sandbox.sandboxId);
    const repo = sandboxRepo ?? ctx.cwd;
    const home = sandboxHome ?? ctx.home;
    if (!repo || !home) throw new RdError(ErrorCodes.conflict, '工作区尚未准备');
    gitOk(repo, ['add', '--', ...paths], home);
    gitOk(repo, ['commit', '-m', `starmate: ${ctx.snapshot.publicNumber} ${ctx.attemptId}`], home);
    const claimedSha = gitOk(repo, ['rev-parse', 'HEAD'], home);
    return { type: 'submit_delivery', claimedSha, changedPaths: paths };
  }

  /** v3 脚本化 `exec`：只经提供方回放，不启动真实进程；输出经沙箱输出管道入库并广播。 */
  private async sandboxExec(ctx: AttemptContext, command: string, readOnly: boolean): Promise<{ exitCode: number | null; status: string; durationMs: number; output: string; readOnly: boolean }> {
    const sandbox = ctx.sandbox;
    if (!sandbox) throw new Error('sandbox.unavailable');
    const result = await sandbox.provider.exec(sandbox.sandboxId, {
      shell: command, cwd: '.', timeoutMs: DEFAULT_EXEC_TIMEOUT_MS, readOnly, signal: ctx.signal,
    }, (chunk) => { sandbox.output.emit(chunk.stream, chunk.text); });
    return { ...result, output: sandbox.output.modelOutput(), readOnly };
  }

  /** Synthetic bulk files committed by the test fixture: src/bulk/file-1.txt, file-2.txt, ... */
  private bulkFiles(ctx: AttemptContext): string[] {
    if (!ctx.cwd) return [];
    let names: string[];
    try { names = readdirSync(join(ctx.cwd, 'src', 'bulk')).filter((name) => /^file-\d+\.txt$/.test(name)); } catch { return []; }
    return names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((name) => `src/bulk/${name}`);
  }

  /**
   * Synthetic mass-deletion scenarios (R1 service tests only; both are v2-only):
   * - `write`: empties every bulk file through writeRepositoryFile, so the write-time detector can
   *   open `mass_delete` before a file is touched and the turn ends as gate_pending.
   * - `direct`: empties the files with the filesystem and commits them, simulating a future
   *   deletion channel that bypasses write-time detection so the verify-phase detector is exercised.
   */
  private bulkDeletion(ctx: AttemptContext, mode: 'write' | 'direct'): RuntimeResult {
    const paths = this.bulkFiles(ctx);
    if (!paths.length || !ctx.cwd || !ctx.home) throw new Error('合成删除场景缺少 src/bulk/file-*.txt');
    for (const path of paths) {
      if (mode === 'write') writeRepositoryFile(ctx, path, '');
      else writeFileSync(join(ctx.cwd, path), '');
    }
    ctx.fence(ctx.epoch); ctx.signal?.throwIfAborted();
    gitOk(ctx.cwd, ['add', '--', ...paths], ctx.home);
    gitOk(ctx.cwd, ['commit', '-m', `starmate: ${ctx.snapshot.publicNumber} ${ctx.attemptId}`], ctx.home);
    return { type: 'submit_delivery', claimedSha: gitOk(ctx.cwd, ['rev-parse', 'HEAD'], ctx.home), changedPaths: paths };
  }
}
