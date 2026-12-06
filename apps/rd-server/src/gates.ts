import { ErrorCodes, GateAction, GatePolicy, RdError, classifyWrite, defaultGatePolicy, deletionCovered, deletionGateRules, deletionStats, gateActionDigest, transitionTask, type GateRuleId } from '@starmeta-ai/contracts/rd';
import { deletionEntriesFromCommit } from './deletion';
import { gitOk } from './git';
import { GatePendingError } from './runtime';
import { matchGlob } from './verify';
import type { Store, TaskRow } from './store';

/** Platform-owned Chinese rule names (WPS cards and the X8 list attention summary reuse them). */
export const gateRuleLabels: Record<GateRuleId, string> = {
  dependency_change: '变更依赖', ci_config: '修改构建或部署配置', db_migration: '修改数据库迁移',
  mass_delete: '大量删除', out_of_scope: '修改计划外文件', network_egress: '访问外部网络',
  first_cloud_run: '首次云端运行', first_coding_trigger: '首次自动编码', budget_exceed: '超出预算', push_branch: '推送任务分支',
  // v3：触发非生产发布（S4）。清单外与生产环境在契约层直接拒绝，不进入闸门。
  nonprod_release: '触发非生产发布',
};

export type GatePhase = 'execute' | 'verify';

export function currentGatePolicy(store: Store): GatePolicy {
  const stored = store.getSetting('gate_policy');
  return stored === null ? defaultGatePolicy() : GatePolicy.parse(stored);
}

function scopeOf(action: GateAction): string[] {
  return action.kind === 'write_paths' || action.kind === 'delete_paths' ? action.paths
    : action.kind === 'command' ? [action.commandId] : action.kind === 'push' ? [action.branch]
      : action.kind === 'budget' ? [action.dimension] : action.kind === 'release' ? [action.targetId] : [];
}

function summaryOf(ruleIds: GateRuleId[], action: GateAction, phase: GatePhase, what: string) {
  const rules = ruleIds.map((id) => gateRuleLabels[id] ?? id).join('、');
  const why = `命中闸门规则「${rules}」，${phase === 'verify' ? '验证阶段' : '执行阶段'}需要人工确认`;
  return { ruleIds, what, why, scope: scopeOf(action), consequence: '未批准前不会执行该操作', phase };
}

/** Inserting a gate, its human request, checkpoint and events. Callers own the transaction. */
function insertPlatformGate(input: {
  store: Store; task: TaskRow; runId: string; epoch: number; action: GateAction;
  ruleIds: GateRuleId[]; phase: GatePhase; checkpoint: () => void; what: string;
}) {
  const plan = input.task.plan_version_id ? input.store.mustPlan(input.task.plan_version_id) : null;
  if (!plan) throw new RdError(ErrorCodes.unauthorized_action, '计划尚未公示');
  const digest = gateActionDigest(input.action);
  const created = input.store.insertGate({
    taskId: input.task.id, ruleId: input.ruleIds[0]!, epoch: input.epoch, planHash: plan.plan_hash, digest,
    action: input.action, summary: summaryOf(input.ruleIds, input.action, input.phase, input.what),
  });
  input.store.openHuman(input.task.id, 'gate', { title: `需要你确认：${input.what}`, gateId: created.id });
  input.checkpoint();
  input.store.event({ taskId: input.task.id, runId: input.runId, type: 'gate.opened', payload: { gateId: created.id, ruleIds: input.ruleIds, summary: '需要人工确认' } });
  input.store.event({ taskId: input.task.id, runId: input.runId, type: 'request.opened', payload: { type: 'gate', gateId: created.id, summary: '需要人工确认' } });
  return created;
}

/**
 * Open a platform-side gate (budget exhaustion) without throwing. The task moves to
 * waiting/gate, the Run waits and the execution slot is released. Used by `drive()`
 * after the execution has been confirmed stopped.
 */
export function openPlatformGate(input: {
  store: Store; task: TaskRow; runId: string; action: GateAction; ruleIds: GateRuleId[];
  phase: GatePhase; checkpoint: () => void;
}) {
  return input.store.atomic(() => {
    const task = input.store.mustTask(input.task.id);
    const gate = insertPlatformGate({
      store: input.store, task, runId: input.runId, epoch: task.lease_epoch, action: input.action,
      ruleIds: input.ruleIds, phase: input.phase, checkpoint: input.checkpoint, what: gateRuleLabels[input.ruleIds[0]!],
    });
    const next = transitionTask(task.state, task.wait_reason, 'gate_open', task.autonomy_policy);
    input.store.patchTask(task.id, task.version, { state: next.state, wait_reason: next.waitReason });
    input.store.patchRun(input.runId, { status: 'waiting', ended_at: null });
    input.store.releaseSlot(task.id);
    input.store.event({ taskId: task.id, runId: input.runId, type: 'task.updated', payload: { summary: '等待人工确认', gateId: gate.id } });
    return gate;
  });
}

export function gateForAttempt(input: {
  store: Store; taskId: string; runId: string; epoch: number; checkpoint: () => void;
  fence: () => void; allowVerifying?: boolean;
}): (request: { action: GateAction; ruleIds: GateRuleId[] }) => 'allow' {
  return ({ action: rawAction, ruleIds }) => {
    input.fence();
    const task = input.store.mustTask(input.taskId);
    if (task.lease_epoch !== input.epoch) throw new RdError(ErrorCodes.fenced, '租约已失效');
    const gates = input.store.gates(task.id);
    if ((task.state !== 'running' && !(input.allowVerifying && task.state === 'verifying')) || gates.some((gate) => gate.state === 'pending')) {
      throw new RdError(ErrorCodes.unauthorized_action, '等待确认期间不能执行副作用');
    }
    const action = GateAction.parse(rawAction);
    const digest = gateActionDigest(action);
    const existing = gates.find((gate) => gate.epoch === input.epoch && gate.action_digest === digest);
    if (existing?.state === 'rejected' || existing?.state === 'superseded') throw new RdError(ErrorCodes.unauthorized_action, '该操作已被拒绝，请改用其他方案');
    const policy = currentGatePolicy(input.store);
    const rules = ruleIds.map((id) => {
      const rule = policy.rules.find((item) => item.id === id);
      if (!rule) throw new RdError(ErrorCodes.unauthorized_action, '闸门规则缺失');
      return rule;
    });
    if (rules.some((rule) => rule.level === 'forbid')) throw new RdError(ErrorCodes.unauthorized_action, '操作已被策略禁止');
    for (const rule of rules.filter((item) => item.level === 'publish')) {
      input.store.event({ taskId: task.id, runId: input.runId, type: 'gate.published', payload: { ruleId: rule.id, summary: `公示：${gateRuleLabels[rule.id]}` } });
    }
    const confirmations = rules.filter((rule) => rule.level === 'confirm');
    if (!confirmations.length) return 'allow';
    // A previously approved delete range covers a smaller deletion without asking again.
    if (action.kind === 'delete_paths') {
      for (const gate of gates) {
        if (gate.epoch !== input.epoch || !['approved', 'approved_with_changes'].includes(gate.state)) continue;
        if (!(JSON.parse(gate.summary_json) as { ruleIds?: GateRuleId[] }).ruleIds?.includes('mass_delete')) continue;
        const approved = GateAction.safeParse(JSON.parse(gate.action_json));
        if (!approved.success || approved.data.kind !== 'delete_paths') continue;
        if (deletionCovered(
          { paths: approved.data.paths, deletedLines: approved.data.deletedLines },
          { paths: action.paths, deletedLines: action.deletedLines },
        )) return 'allow';
      }
    }
    if (existing?.state === 'approved' || existing?.state === 'approved_with_changes') {
      const approvedRules = (JSON.parse(existing.summary_json) as { ruleIds: GateRuleId[] }).ruleIds;
      if (confirmations.every((rule) => approvedRules.includes(rule.id))) return 'allow';
      throw new RdError(ErrorCodes.unauthorized_action, '闸门规则已改变，需要重新授权');
    }
    const phase: GatePhase = input.allowVerifying ? 'verify' : 'execute';
    const gate = input.store.atomic(() => insertPlatformGate({
      store: input.store, task, runId: input.runId, epoch: input.epoch, action, ruleIds, phase,
      checkpoint: input.checkpoint, what: gateRuleLabels[confirmations[0]!.id],
    }));
    throw new GatePendingError(gate.id);
  };
}

export interface CandidateGateRequest {
  /** 控制面工作区（已导入候选提交的固定基线仓库）。 */
  repoPath: string;
  home: string;
  baseSha: string;
  candidateSha: string;
  allowedPaths: string[];
  protectedPaths?: string[];
  migrationDirs?: string[];
  policy: GatePolicy;
  /** `gateForAttempt(..., allowVerifying=true)` 的闸门函数。未批准时抛 `GatePendingError`。 */
  gate: (request: { action: GateAction; ruleIds: GateRuleId[] }) => 'allow';
}

export interface CandidateGateResult {
  changedPaths: string[];
  /** 本次检测点二实际请求确认的规则（已批准过的不重复询问，也不重复计入）。 */
  requestedRules: GateRuleId[];
}

/**
 * 检测点二：候选导入时的权威检测（技术方案 7.1）。
 *
 * 模型可以用 `starmate_exec` 在沙箱里绕过写入时检测（例如 `sed` 改 `package.json`），
 * 因此对“基线 → 候选”的完整 diff 运行与写入时**同一套**分类函数：
 * - 逐路径调用闸门，动作与写入时一致（`write_paths` + 该路径命中的规则），写入时已批准
 *   过的同一规则同一范围不会再问一次（`gateForAttempt` 的既有批准范围判断）；
 * - 删除量用 `deletionStats` / `deletionGateRules`，与写入时共用度量函数。
 *
 * 命中且未批准时抛出 `GatePendingError`（调用方转 `waiting/gate`）；拒绝时抛
 * `RdError(unauthorized_action)`，调用方将该候选作废并保留沙箱供返工。
 */
export function openCandidateGates(input: CandidateGateRequest): CandidateGateResult {
  const changedPaths = gitOk(input.repoPath, ['diff', '--no-renames', '--name-only', '-z', `${input.baseSha}..${input.candidateSha}`], input.home)
    .split('\0').filter(Boolean);
  const requested = new Set<GateRuleId>();
  const isInScope = (path: string): boolean => input.allowedPaths.some((pattern) => matchGlob(path, pattern));
  for (const path of changedPaths) {
    const ruleIds = classifyWrite([path], { allowedPaths: input.allowedPaths, migrationDirs: input.migrationDirs, isInScope });
    if (!ruleIds.length) continue;
    input.gate({ action: { kind: 'write_paths', paths: [path] }, ruleIds });
    for (const ruleId of ruleIds) requested.add(ruleId);
  }
  if (changedPaths.length) {
    const deletion = deletionStats(deletionEntriesFromCommit({ repoPath: input.repoPath, home: input.home, baseSha: input.baseSha, candidateSha: input.candidateSha }));
    if (deletion.files.length) {
      const ruleIds = deletionGateRules(deletion, input.policy, input.protectedPaths ?? []);
      if (ruleIds.length) {
        input.gate({ action: { kind: 'delete_paths', paths: deletion.files, deletedLines: deletion.deletedLines }, ruleIds });
        for (const ruleId of ruleIds) requested.add(ruleId);
      }
    }
  }
  return { changedPaths, requestedRules: [...requested] };
}

// mass_delete, network_egress and budget_exceed detection points are implemented per
// docs/design/rd-v2-r1-r2-dev-design.md §2.1–§2.3 (network egress currently has no channel).
