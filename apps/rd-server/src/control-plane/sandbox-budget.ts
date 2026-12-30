import { setTimeout as delay } from 'node:timers/promises';
import { ErrorCodes, RdError } from '@starmeta-ai/contracts/rd';
import { runSandboxVerification } from '../command-runners';
import type { ControlPlaneDeps } from './deps';
import type { Store } from '../store';

export const capacityReason = '项目沙箱已达上限，等待空闲位置';
export function projectSandboxLimit() {
  const raw = process.env.STARMATE_MAX_PROJECT_SANDBOXES ?? '6';
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw Error('STARMATE_MAX_PROJECT_SANDBOXES must be a positive integer');
  return Number(raw);
}

const inFlight = new WeakMap<Store, Map<string, string>>();
function pending(store: Store) {
  let map = inFlight.get(store);
  if (!map) { map = new Map(); inFlight.set(store, map); }
  return map;
}

/** Count unreconciled leases as in use. A verifier needs independent capacity even when all lanes are busy. */
export function hasRoom(deps: ControlPlaneDeps, projectId: string, id?: string, verify = false) {
  const active = deps.store.database.all<{ task_id: string; purpose: string; state: string }>(
    "SELECT s.task_id,s.purpose,s.state FROM sandboxes s LEFT JOIN tasks t ON t.id=s.task_id WHERE (t.project_id=? OR t.id IS NULL) AND s.state IN ('ready','acquiring','releasing','release_unconfirmed')", projectId);
  const slots = new Set(active.map(row => row.purpose + ':' + row.task_id));
  let extra = active.length - slots.size;
  if (deps.store.getSetting('web-check:lease:' + projectId)) slots.add('verify:web-check');
  // One serial verification slot per shadow trial, including unconfirmed releases after a restart.
  if (deps.store.database.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='p1_trial_runs'")) {
    const rows = deps.store.database.all<{ id: string }>(`
      SELECT r.id FROM p1_trial_runs r WHERE r.project_id=? AND (r.state='running' OR EXISTS(
        SELECT 1 FROM p1_trial_leases l WHERE l.run_id=r.id AND l.released_at IS NULL))`, projectId);
    for (const row of rows) slots.add('trial:' + row.id);
  }
  for (const [key, project] of pending(deps.store)) if (project === projectId) slots.add(key);
  if (!verify) {
    // A sibling may be dispatched in this same tick but not have entered provider.acquire yet.
    for (const taskId of deps.drives.keys()) {
      if (taskId === id) continue;
      const task = deps.store.getTask(taskId);
      if (task?.project_id === projectId && task.runtime_binding_json && JSON.parse(task.runtime_binding_json).workspaceBackend === 'sandbox')
        slots.add('work:' + task.id);
    }
    if (id && slots.has('work:' + id)) {
      // Only an existing usable work lease may be reused. An unconfirmed release still consumes capacity.
      return active.some(row => row.task_id === id && row.purpose === 'work' && ['acquiring','ready'].includes(row.state));
    }
    if (projectSandboxLimit() > 1 && ![...slots].some(k => k.startsWith('verify:'))) extra++;
  }
  return slots.size + extra < projectSandboxLimit();
}

export async function withWorkSlot<T>(deps: ControlPlaneDeps, projectId: string, taskId: string, run: () => Promise<T>) {
  const key = 'work:' + taskId;
  const reservations = pending(deps.store);
  if (reservations.has(key) || !hasRoom(deps, projectId, taskId)) throw new RdError(ErrorCodes.not_ready, capacityReason);
  reservations.set(key, projectId);
  try { return await run(); } finally { reservations.delete(key); }
}

export async function verifyInProject(deps: ControlPlaneDeps, projectId: string, request: Parameters<typeof runSandboxVerification>[0]) {
  const key = 'verify:' + request.taskId;
  const reservations = pending(deps.store);
  let notified = false;
  const until = Date.now() + Math.min(request.limits?.wallMs ?? 60000, 60000);
  while (reservations.has(key) || !hasRoom(deps, projectId, request.taskId, true)) {
    if (!notified) {
      deps.store.event({ taskId: request.taskId, runId: null, type: 'session.queued', payload: { summary: capacityReason } });
      notified = true;
    }
    if (deps.state.shuttingDown || Date.now() >= until || projectSandboxLimit() === 1) throw new RdError(ErrorCodes.not_ready, capacityReason);
    await delay(250, undefined, { signal: request.signal });
  }
  request.signal?.throwIfAborted();
  reservations.set(key, projectId);
  try { return await runSandboxVerification(request); } finally { reservations.delete(key); }
}
