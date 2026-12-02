import { z } from 'zod';
import { GitCommitSha, RepositoryPath } from './evidence';
import { ErrorCodes, RdError } from './errors';
import type { Budget } from './budget';

export const GateLevel = z.enum(['allow', 'publish', 'confirm', 'forbid']);
export type GateLevel = z.infer<typeof GateLevel>;
export const gateLevelRank = (level: GateLevel): number => GateLevel.options.indexOf(level);
export const isAtLeastAsStrict = (candidate: GateLevel, baseline: GateLevel): boolean => gateLevelRank(candidate) >= gateLevelRank(baseline);

export const GateRuleId = z.enum(['dependency_change', 'ci_config', 'db_migration', 'mass_delete', 'out_of_scope', 'network_egress', 'first_cloud_run', 'first_coding_trigger', 'budget_exceed', 'push_branch', 'nonprod_release']);
export type GateRuleId = z.infer<typeof GateRuleId>;
export const GateRule = z.object({
  id: GateRuleId, level: GateLevel, params: z.record(z.string(), z.unknown()).default({}),
}).strict();
export type GateRule = z.infer<typeof GateRule>;
export const GatePolicy = z.object({ version: z.string().min(1), rules: z.array(GateRule).min(1) }).strict().superRefine((value, ctx) => {
  const ids = new Set<string>();
  value.rules.forEach((rule, index) => {
    if (ids.has(rule.id)) ctx.addIssue({ code: 'custom', path: ['rules', index, 'id'], message: 'Duplicate rule ID' });
    ids.add(rule.id);
  });
});
export type GatePolicy = z.infer<typeof GatePolicy>;

export const DEFAULT_GATE_POLICY = Object.freeze({
  version: 'v3-default-1',
  rules: Object.freeze(GateRuleId.options.map((id) => Object.freeze({
    id, level: id === 'push_branch' ? 'publish' as const : 'confirm' as const,
    params: Object.freeze(id === 'mass_delete' ? { maxFiles: 5, maxLines: 300 }
      : id === 'budget_exceed' ? { maxExtensions: 2 } : {}),
  }))),
});
export function defaultGatePolicy(): GatePolicy {
  return GatePolicy.parse(DEFAULT_GATE_POLICY);
}

/** 只允许调低的数值参数：基线为数字时，候选缺失、非有限、负数或调高都算放宽。 */
const TIGHTEN_ONLY_PARAMS: Record<string, readonly string[]> = {
  mass_delete: ['maxFiles', 'maxLines'],
  budget_exceed: ['maxExtensions'],
};
/**
 * 旧存储策略可能没有新参数。缺失时按平台默认值作为上限，避免升级前保存的策略被放宽
 * （例如写入 maxExtensions:9）。预算默认最多追加 2 次。
 */
const MISSING_PARAM_CEILING: Record<string, number> = {
  'mass_delete:maxFiles': 5, 'mass_delete:maxLines': 300, 'budget_exceed:maxExtensions': 2,
};

export function validatePolicyTightening(baseline: GatePolicy, candidate: GatePolicy): {
  ok: true;
} | { ok: false; issues: { ruleId: string; reason: 'missing' | 'loosened' | 'unknown_rule' | 'param_loosened' }[] } {
  const issues: { ruleId: string; reason: 'missing' | 'loosened' | 'unknown_rule' | 'param_loosened' }[] = [];
  for (const rule of baseline.rules) {
    const next = candidate.rules.find((item) => item.id === rule.id);
    if (!next) { issues.push({ ruleId: rule.id, reason: 'missing' }); continue; }
    if (!isAtLeastAsStrict(next.level, rule.level)) issues.push({ ruleId: rule.id, reason: 'loosened' });
    for (const key of TIGHTEN_ONLY_PARAMS[rule.id] ?? []) {
      const ceiling = typeof rule.params[key] === 'number' ? rule.params[key] as number : MISSING_PARAM_CEILING[`${rule.id}:${key}`];
      const newValue = next.params[key];
      if (ceiling !== undefined && (typeof newValue !== 'number' || !Number.isFinite(newValue) || newValue < 0 || newValue > ceiling)) {
        issues.push({ ruleId: rule.id, reason: 'param_loosened' });
        break;
      }
    }
  }
  for (const rule of candidate.rules) {
    if (!GateRuleId.safeParse(rule.id).success) issues.push({ ruleId: rule.id, reason: 'unknown_rule' });
  }
  return issues.length ? { ok: false, issues } : { ok: true };
}

/**
 * 当前运行环境没有受控出网通道：项目命令固定 `network: 'none'`，DSH 子进程只能连回环代理。
 * 因此在存在受控出网通道（本项目拒绝在未批准前新增）之前，`network_egress` 的实际效果等同 `forbid`。
 */
export const NETWORK_EGRESS_CHANNELS = [] as const;
export function networkEgressEnforcement(): 'os_denied' {
  return 'os_denied';
}

/**
 * 达到上限的预算维度。墙钟用 spentMs >= maxWallMs；费用仅在配置了上限
 * （maxModelCostMilli > 0）时判定，未配置即“未计量”，不判费用。
 */
export function budgetExceeded(budget: Budget): Array<'wall_ms' | 'model_cost'> {
  const exceeded: Array<'wall_ms' | 'model_cost'> = [];
  if (budget.spentMs >= budget.maxWallMs) exceeded.push('wall_ms');
  const maxModelCostMilli = budget.maxModelCostMilli ?? 0;
  if (maxModelCostMilli > 0 && (budget.spentModelCostMilli ?? 0) >= maxModelCostMilli) exceeded.push('model_cost');
  return exceeded;
}

/** 追加一次后的上限：当前上限 + 初始步长；缺 base 字段的老数据按当前上限作为步长（即再追加一倍）。 */
export function nextBudgetLimit(budget: Budget, dimension: 'wall_ms' | 'model_cost'): number {
  if (dimension === 'wall_ms') return budget.maxWallMs + (budget.baseWallMs ?? budget.maxWallMs);
  const limit = budget.maxModelCostMilli ?? 0;
  return limit + (budget.baseModelCostMilli ?? limit);
}

export const HARD_FORBIDDEN_ACTIONS = ['merge_mr', 'deploy', 'push_protected_branch', 'push_non_task_branch', 'delete_remote_branch', 'read_credentials', 'change_branch_protection'] as const;
export const GateStates = ['pending', 'approved', 'approved_with_changes', 'rejected', 'superseded'] as const;
export type GateState = (typeof GateStates)[number];
export function transitionGate(from: GateState, event: 'approve' | 'approve_with_changes' | 'reject' | 'supersede'): GateState {
  if (from !== 'pending') throw new RdError(ErrorCodes.illegal_transition, 'Gate is no longer pending');
  return { approve: 'approved', approve_with_changes: 'approved_with_changes', reject: 'rejected', supersede: 'superseded' }[event] as GateState;
}

const nonempty = z.string().min(1);
export const GateAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('write_paths'), paths: z.array(RepositoryPath).min(1) }).strict(),
  z.object({ kind: z.literal('delete_paths'), paths: z.array(RepositoryPath).min(1), deletedLines: z.number().int().nonnegative() }).strict(),
  z.object({ kind: z.literal('dependency'), manager: nonempty, changes: z.array(z.object({ name: nonempty, from: z.string().optional(), to: z.string().optional() }).strict()).min(1) }).strict(),
  z.object({ kind: z.literal('command'), commandId: nonempty, argv: z.array(z.string()) }).strict(),
  z.object({ kind: z.literal('network'), host: nonempty }).strict(),
  z.object({ kind: z.literal('cloud_run'), projectId: nonempty }).strict(),
  z.object({ kind: z.literal('trigger_enable'), triggerId: nonempty, triggerVersion: z.number().int().positive() }).strict(),
  z.object({ kind: z.literal('budget'), dimension: z.enum(['wall_ms', 'model_cost', 'retries']), limit: z.number() }).strict(),
  z.object({ kind: z.literal('push'), branch: nonempty }).strict(),
  // v3 发布（S4）：非生产发布的目标与提交；清单外与生产环境在进入闸门前就被拒绝。
  z.object({ kind: z.literal('release'), targetId: nonempty, sha: GitCommitSha }).strict(),
]);
export type GateAction = z.infer<typeof GateAction>;

export const GateDecisionBody = z.object({
  expectedVersion: z.number().int().positive(),
  decision: z.enum(['approve', 'approve_with_changes', 'reject']),
  note: z.string().max(2000).optional(),
}).strict().refine((v) => v.decision === 'approve' || Boolean(v.note?.trim()), { path: ['note'], message: 'A note is required' });
export type GateDecisionBody = z.infer<typeof GateDecisionBody>;
