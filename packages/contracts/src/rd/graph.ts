import { ErrorCodes, RdError } from './errors';

export const AllowedEdgeKind = 'dependsOn' as const;
export const ForbiddenEdgeKinds = ['parallel_with', 'integrates_into', 'after'] as const;

export interface GraphEdge {
  from: string;
  to: string;
  /** 省略时视为 dependsOn。出现其他 kind 一律拒绝。 */
  kind?: string;
}

export function assertEdgeKind(edge: { kind?: string }): void {
  if (edge.kind !== undefined && edge.kind !== AllowedEdgeKind) {
    throw new RdError(ErrorCodes.illegal_edge, `图边只允许 dependsOn，拒绝 ${edge.kind}`, { kind: edge.kind });
  }
}

/** `to` dependsOn `from`。有环则拒绝。 */
export function assertAcyclic(edges: GraphEdge[]): void {
  for (const edge of edges) assertEdgeKind(edge);
  const adj = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const edge of edges) {
    nodes.add(edge.from);
    nodes.add(edge.to);
    const list = adj.get(edge.from) ?? [];
    list.push(edge.to);
    adj.set(edge.from, list);
  }
  const color = new Map<string, 0 | 1 | 2>();
  const visit = (id: string) => {
    const mark = color.get(id) ?? 0;
    if (mark === 1) throw new RdError(ErrorCodes.illegal_edge, '依赖图存在环', { node: id });
    if (mark === 2) return;
    color.set(id, 1);
    for (const next of adj.get(id) ?? []) visit(next);
    color.set(id, 2);
  };
  for (const id of nodes) visit(id);
}

export interface SubtaskRequest {
  clientKey: string;
  role: 'analyze' | 'implement' | 'integrate' | 'test' | 'review' | 'manager';
  title: string;
  writable?: boolean;
  dependsOn?: string[];
  /** 调用方若显式带边类型，只接受 dependsOn。 */
  edgeKind?: string;
}

const ROLE_OK = new Set(['analyze', 'implement', 'integrate', 'test', 'review']);

/**
 * M2 预埋：只校验 dependsOn 子图，不提供小组产品。
 * review 不能要写权限；worker 不能再委派；未知边类型拒绝。
 */
export function validateSubtasks(items: SubtaskRequest[], opts?: { maxDepth?: number; callerRole?: string }): void {
  if (opts?.callerRole && opts.callerRole !== 'manager') {
    throw new RdError(ErrorCodes.unauthorized_action, '只有 manager 可以委派子任务', { callerRole: opts.callerRole });
  }
  const maxDepth = opts?.maxDepth ?? 4;
  const keys = new Set(items.map((item) => item.clientKey));
  if (keys.size !== items.length) {
    throw new RdError(ErrorCodes.validation, '子任务 clientKey 重复');
  }
  const edges: GraphEdge[] = [];
  for (const item of items) {
    if (item.edgeKind !== undefined && item.edgeKind !== AllowedEdgeKind) {
      throw new RdError(ErrorCodes.unauthorized_action, `未知边类型 ${item.edgeKind}`, { kind: item.edgeKind });
    }
    if (!ROLE_OK.has(item.role)) {
      throw new RdError(ErrorCodes.unauthorized_action, 'worker 不能再委派', { role: item.role });
    }
    if (item.role === 'review' && item.writable) {
      throw new RdError(ErrorCodes.unauthorized_action, '评审角色不能请求写权限');
    }
    for (const dep of item.dependsOn ?? []) {
      if (!keys.has(dep)) throw new RdError(ErrorCodes.validation, `dependsOn 引用不存在：${dep}`);
      edges.push({ from: dep, to: item.clientKey, kind: 'dependsOn' });
    }
  }
  assertAcyclic(edges);
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const walk = (key: string): number => {
    const cached = depth.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) throw new RdError(ErrorCodes.illegal_edge, '依赖图存在环', { node: key });
    visiting.add(key);
    const item = items.find((row) => row.clientKey === key);
    const deps = item?.dependsOn ?? [];
    const next = deps.length === 0 ? 1 : 1 + Math.max(...deps.map(walk));
    visiting.delete(key);
    if (next > maxDepth) throw new RdError(ErrorCodes.unauthorized_action, `子图深度超过 ${maxDepth}`, { depth: next });
    depth.set(key, next);
    return next;
  };
  for (const item of items) walk(item.clientKey);
}

export const BRANCH_PATTERN = /^starmate\/T-[A-Za-z0-9-]+$/;

export function assertTaskBranch(branch: string): void {
  if (!BRANCH_PATTERN.test(branch)) {
    throw new RdError(ErrorCodes.unauthorized_action, '只能推送 starmate/T-* 任务分支', { branch });
  }
}
