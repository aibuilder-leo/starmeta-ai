import { ErrorCodes, RdError } from './errors';
import { pathWithin } from './gate';
import { assertAcyclic } from './graph';
import type { ChildSessionRequest } from './child-session';
import type { TaskState, WaitReason } from './states';
export { ChildSessionRequest } from './child-session';

const plainPath = (path: string) => path.endsWith('/**') ? path.slice(0, -3) : path.replace(/\/+$/, '');
export function validateChildSessions(parent: { allowedPaths: string[]; depth: number; isChild: boolean }, children: ChildSessionRequest[], opts = { maxChildren: 4 }): void {
  if (parent.isChild || children.length === 0 || children.length > opts.maxChildren) throw new RdError(ErrorCodes.validation, 'Invalid child session count or depth');
  const keys = new Set(children.map((child) => child.childKey));
  if (keys.size !== children.length) throw new RdError(ErrorCodes.validation, 'Duplicate child key');
  const edges: { from: string; to: string }[] = [];
  for (const child of children) {
    for (const dep of child.dependsOn) {
      if (!keys.has(dep)) throw new RdError(ErrorCodes.validation, 'Unknown child dependency');
      edges.push({ from: dep, to: child.childKey });
    }
    for (const path of child.allowedPaths) {
      if (!pathWithin(plainPath(path), parent.allowedPaths)) throw new RdError(ErrorCodes.validation, 'Child path outside parent scope');
    }
  }
  assertAcyclic(edges);
  for (let i = 0; i < children.length; i++) {
    for (let j = i + 1; j < children.length; j++) {
      for (const a of children[i]!.allowedPaths) for (const b of children[j]!.allowedPaths) {
        if (pathWithin(plainPath(a), [b]) || pathWithin(plainPath(b), [a])) throw new RdError(ErrorCodes.validation, 'Child paths overlap');
      }
    }
  }
}
export function aggregateChildren(states: { state: TaskState; waitReason: WaitReason | null }[]): { settled: boolean; needsAttention: boolean } {
  return {
    settled: states.every(({ state }) => state === 'done' || state === 'cancelled'),
    needsAttention: states.some(({ state }) => state === 'waiting' || state === 'failed' || state === 'stopped'),
  };
}
