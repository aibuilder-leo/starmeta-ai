import { createHash } from 'node:crypto';

/** 规范化 JSON：对象键排序，数组保序。用于幂等请求哈希与计划哈希。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = sortValue(record[key]);
    return out;
  }
  return value;
}

export function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

export function requestHash(body: unknown): string {
  return sha256(canonicalJson(body));
}

export interface PlanHashInput {
  goal: string;
  context: unknown;
  stages: unknown;
  acceptance: unknown;
  acceptanceChecks?: unknown;
  allowedPaths: unknown;
  forbidden: unknown;
  delivery: string;
  children?: unknown[];
  parallel?: unknown;
}

/** 计划哈希忽略无关空白，只覆盖会改变授权的字段。 */
export function planHash(input: PlanHashInput): string {
  return sha256(canonicalJson({
    goal: input.goal,
    context: input.context,
    stages: input.stages,
    acceptance: input.acceptance,
    acceptanceChecks: input.acceptanceChecks ?? [],
    allowedPaths: input.allowedPaths,
    forbidden: input.forbidden,
    delivery: input.delivery,
    ...(input.parallel ? { parallel: input.parallel } : {}),
    ...(input.children?.length ? { children: input.children } : {}),
  }));
}

export type { Budget } from './budget';
export { initialBudget, inheritBudget } from './budget';
