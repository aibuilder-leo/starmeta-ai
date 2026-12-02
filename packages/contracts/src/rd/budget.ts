import { z } from 'zod';

/**
 * 会话预算模型（存于 `tasks.budget_json`）。
 * 单独成模块是为了让 `gate-policy.ts` 可以在不触碰 `hash.ts`（node:crypto）的情况下引用类型，
 * 保持 `browser` 契约入口不依赖 Node 模块。`hash.ts` 原样再导出，公共 API 不变。
 */
export interface Budget {
  maxWallMs: number;
  maxVerifyFails: number;
  spentMs: number;
  verifyFails: number;
  costUnknown: boolean;
  humanRetries: number;
  /** 首次创建时的 maxWallMs，作为预算追加的固定步长；老数据缺省时按 maxWallMs 处理。 */
  baseWallMs?: number;
  /** 模型费用上限（毫），0 或未定义表示未计量。已有于 budget_json。 */
  maxModelCostMilli?: number;
  /** 首次创建时的 maxModelCostMilli，作为费用追加的固定步长。 */
  baseModelCostMilli?: number;
  /** 已花费的模型费用（毫）。 */
  spentModelCostMilli?: number;
  /** 已批准的预算追加次数。 */
  budgetExtensions?: number;
}

export function initialBudget(partial?: Partial<Budget>): Budget {
  const maxWallMs = partial?.maxWallMs ?? 2 * 60 * 60 * 1000;
  const maxModelCostMilli = partial?.maxModelCostMilli;
  const budget: Budget = {
    maxWallMs,
    maxVerifyFails: partial?.maxVerifyFails ?? 3,
    spentMs: partial?.spentMs ?? 0,
    verifyFails: partial?.verifyFails ?? 0,
    costUnknown: partial?.costUnknown ?? true,
    humanRetries: partial?.humanRetries ?? 0,
    baseWallMs: partial?.baseWallMs ?? maxWallMs,
  };
  if (maxModelCostMilli !== undefined) budget.maxModelCostMilli = maxModelCostMilli;
  const baseModelCostMilli = partial?.baseModelCostMilli ?? maxModelCostMilli;
  if (baseModelCostMilli !== undefined) budget.baseModelCostMilli = baseModelCostMilli;
  if (partial?.spentModelCostMilli !== undefined) budget.spentModelCostMilli = partial.spentModelCostMilli;
  if (partial?.budgetExtensions !== undefined) budget.budgetExtensions = partial.budgetExtensions;
  return budget;
}

/** 等待、暂停、同一 Run 的新 Attempt、以及带 parentRunId 的新 Run 都继承累计值。 */
export function inheritBudget(budget: Budget): Budget {
  return { ...budget };
}

/**
 * 员工主动工作预算（PRD 11 参数初值：每名员工每周 60 小时、同时进行 2 个工作项）。
 * 修改默认值需要用户确认；预算用尽后触发的工作项被跳过，不排队补跑。
 */
export const EmployeeBudget = z.object({
  /** 每周累计运行时长上限（毫秒）。 */
  weeklyWallMs: z.number().int().positive().default(60 * 60 * 60 * 1000),
  /** 同时进行的工作项上限。 */
  maxConcurrentWorkItems: z.number().int().min(1).max(20).default(2),
}).strict();
export type EmployeeBudget = z.infer<typeof EmployeeBudget>;

/** PRD 11 参数初值；设置项缺失时使用。 */
export const DEFAULT_EMPLOYEE_BUDGET: EmployeeBudget = { weeklyWallMs: 60 * 60 * 60 * 1000, maxConcurrentWorkItems: 2 };

export function isWeeklyBudgetExceeded(spentWallMs: number, budget: EmployeeBudget = DEFAULT_EMPLOYEE_BUDGET): boolean {
  return spentWallMs >= budget.weeklyWallMs;
}
