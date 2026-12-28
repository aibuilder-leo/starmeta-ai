import { CardSource } from '../chat/task-start';
import { deliveryBaselineRepo } from './delivery-baseline';
import { laneInputRepository } from './lane-inputs';
import { bindWorkOutput } from './work-output';
import { hasRoom, withWorkSlot } from './sandbox-budget';
import { p1ChildBinding, p1ChildSource } from '../p1/child-execution';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { git, gitOk } from '../git';
import { sanitizeEvidenceText } from '../evidence-text';
import {
  ErrorCodes, canStartReplacementExecution, RdError, type SandboxView,
} from '@starmeta-ai/contracts/rd';
import type { AttemptContext } from '../runtime';
import type { ProjectRow, RunRow, TaskRow } from '../store';
import { SANDBOX_LIMITS, type SandboxProvider, type SandboxReconcileState } from '../providers/sandbox';
import { createSandboxOutput } from '../sandbox-output';
import { sandboxWorkspaceBackend } from '../runtime-files';
import type { SandboxRow } from '../v3-store';
import { exportBundle } from '../runners/bundle';
import * as shared from './shared';
import * as authority from './authority';
import type { ControlPlaneDeps } from './deps';

/** `GET /api/sessions/:id/sandboxes/:sid/diff` 的单次返回上限；超出部分只标记省略。 */
const SANDBOX_DIFF_MAX_BYTES = 64 * 1024;

export async function releaseAllSandboxes(deps: ControlPlaneDeps, p1Only = false): Promise<void> {
  const provider = deps.sandboxProvider;
  if (!provider) return;
  for (const sandbox of deps.store.v3.sandboxesInStates(['acquiring', 'ready', 'releasing', 'release_unconfirmed'])) {
    if (p1Only && !isP1Sandbox(deps, sandbox, provider)) continue;
    await releaseSandboxWithProvider(deps, provider, sandbox).catch(() => undefined);
  }
  await settleSandboxReleases(deps);
}

export function releaseConfirmedTreeLock(deps: ControlPlaneDeps, task: TaskRow): void {
  if (deps.state.p1Active && task.state === 'waiting' && task.wait_reason === 'resource' &&
    deps.store.database.get(`SELECT 1 FROM run_events e JOIN runs r ON r.id=e.run_id AND r.ended_at IS NULL
        WHERE e.task_id=? AND e.type IN ('p1.restart.interrupted','p1.action.revoked') AND json_extract(e.payload_json,'$.epoch')=?`, task.id, task.lease_epoch)) return;
  const handles = deps.store.executions.forSession(task.id);
  for (const handle of handles.filter((item) => canStartReplacementExecution(item.state))) {
    const attempt = deps.store.mustAttempt(handle.attempt_id);
    if (attempt.status === 'stopping') deps.store.finishAttempt(attempt.id, 'stopped', 'remote_confirmed');
  }
  if (handles.every((item) => canStartReplacementExecution(item.state))) {
    deps.store.systemPatch(task.id, { stopping: 0 });
  }
  const root = task.root_task_id ?? task.id;
  const parent = deps.store.mustTask(root);
  if (['stopped', 'failed', 'cancelled', 'done'].includes(parent.state) && !replacementBlocked(deps, parent)) {
    if (parent.stopping) deps.store.systemPatch(root, { stopping: 0 });
    deps.store.releaseSlot(root);
  }
}

export function replacementBlocked(deps: ControlPlaneDeps, task: TaskRow): boolean {
  const sessions = task.parent_task_id ? [task] : deps.store.tree(task.id);
  // 沙箱回收未确认时保持写锁（技术方案 5.1：停止未确认不释放锁）。
  if (sessions.some((session) => deps.store.v3.sandboxesForTask(session.id)
    .some((sandbox) => sandbox.state === 'releasing' || sandbox.state === 'release_unconfirmed'))) return true;
  return sessions.some((session) => deps.store.executions.forSession(session.id).some((handle) => !canStartReplacementExecution(handle.state)));
}

/** v3 契约字段任一出现即视为 v3 工作项；v2-lite 请求体不带这些字段。 */
export function requestedSandbox(body: shared.InsertSessionBody): boolean {
  return body.workKind !== undefined || body.target !== undefined || body.memberEmployeeIds !== undefined;
}

/**
 * 创建工作项前拉取沙箱并导入固定基线（技术方案 2.3 / 5.1）：提供方未装配或
 * `health().available=false` 时明确失败，绝不回退到本机无隔离执行。
 */
export async function acquireSessionSandbox(deps: ControlPlaneDeps, body: shared.InsertSessionBody, prepared: shared.PreparedSession, intakeBase?: string): Promise<shared.AcquiredSandbox | undefined> {
  if (!requestedSandbox(body)) return undefined;
  // 提案只由平台起草、不跑模型回合，不需要沙箱，也不写仓库（FR-6.27）。
  if (body.workKind === 'proposal') return undefined;
  // AC-V3-12：项目未确认“代码会检出到云端沙箱”时不能创建工作项；界面不能绕过。
  if ((JSON.parse(prepared.project.settings_json) as { cloudAllowed?: boolean }).cloudAllowed !== true) {
    throw new RdError(ErrorCodes.conflict, '项目未确认代码会检出到云端沙箱，不能创建会检出代码的工作项', { reason: 'cloud_upload_not_confirmed' });
  }
  const provider = deps.sandboxProvider;
  if (!provider) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，未创建工作项', { reason: 'sandbox_provider_not_configured' });
  const health = provider.health();
  if (!health.available) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，未创建工作项', { reason: health.reason ?? 'sandbox_provider_unavailable' });
  if (!hasRoom(deps, prepared.project.id)) return undefined;
  const taskId = shared.storeId();
  const sandboxId = await provisionSandbox(deps, { taskId, employeeId: prepared.employee.id, project: prepared.project,
    baseSha: prepared.baseSha, intakeBase, epoch: 1, ...(prepared.baselineRepo ? { sourceRepo: prepared.baselineRepo } : {}) });
  return { taskId, sandboxId, provider };
}

/** 拉取沙箱 → 记 `acquiring` 行 → 导入固定基线 → `ready`；任何一步失败都不回退本机后端。 */
export async function provisionSandbox(deps: ControlPlaneDeps, input: { taskId: string; employeeId: string; project: ProjectRow; baseSha: string; epoch: number; sourceRepo?: string; intakeBase?: string }): Promise<string> {
  const provider = deps.sandboxProvider;
  if (!provider) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，未创建工作项', { reason: 'sandbox_provider_not_configured' });
  const health = provider.health();
  if (!health.available) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，未创建工作项', { reason: health.reason ?? 'sandbox_provider_unavailable' });
  return withWorkSlot(deps, input.project.id, input.taskId, async () => {
  let handle: { sandboxId: string; remoteRef: string };
  try {
    handle = await provider.acquire({ taskId: input.taskId, employeeId: input.employeeId, purpose: 'work', epoch: input.epoch,
      egress: shared.sandboxEgress(input.project), limits: SANDBOX_LIMITS });
  } catch {
    throw new RdError(ErrorCodes.not_ready, '沙箱拉取失败，未创建工作项', { reason: 'sandbox_acquire_failed' });
  }
  const sandbox = deps.store.v3.insertSandbox({ id: handle.sandboxId, taskId: input.taskId, employeeId: input.employeeId, purpose: 'work',
    provider: provider.id, remoteRef: handle.remoteRef, state: 'acquiring', imageRef: provider.describe().id, baseSha: input.baseSha });
  recordReworkSandbox(deps, input.taskId, input.epoch, sandbox.id);
  try {
    // New sessions and teammates provision before their task row exists. Only the trusted
    // card source (or its frozen copy on retry) supplies a shallow history boundary.
    const boundary = provider.supportsShallowImport ? input.intakeBase : undefined;
    const bundle = exportBaselineBundle(deps, input.sourceRepo ?? input.project.repo_path, input.baseSha, handle.sandboxId, boundary);
    await provider.importBundle(handle.sandboxId, bundle.path, bundle.digest, input.baseSha, bundle.shallowBase);
    deps.store.v3.updateSandbox(handle.sandboxId, { state: 'ready' });
  } catch {
    await releaseSandboxWithProvider(deps, provider, sandbox);
    throw new RdError(ErrorCodes.not_ready, '沙箱基线导入失败，未创建工作项', { reason: 'sandbox_import_failed' });
  }
  return handle.sandboxId;
  });
}

/** 基线 bundle 由控制面导出并绑定摘要；沙箱只按摘要检出固定基线。 */
function exportBaselineBundle(deps: ControlPlaneDeps, repoPath: string, baseSha: string, sandboxId: string, boundary?: string) {
  const home = join(deps.workspace.dataDir, 'sandbox-homes', `baseline-${sandboxId}`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return exportBundle(repoPath, home, deps.workspace.dataDir, baseSha, boundary);
}

/** 工作项是否显式绑定沙箱后端；缺失即本机后端（v2/v2-lite 旧行不受影响）。 */
export function childInputRepository(deps: ControlPlaneDeps, task: TaskRow, project: ProjectRow): string {
  if (task.source_kind === 'task_card') {
    const source = CardSource.parse(JSON.parse(task.source_ref_json));
    if (source.latestBranch && source.stage === 'analysis' && task.work_kind === 'analysis')
      return shared.projectSnapshot(deps, task).repo_path;
    if (source.baseline) return deliveryBaselineRepo(deps.workspace, source.baseline, task.base_sha);
  }
  if (deps.state.p1Active) return (task.parent_task_id ? p1ChildSource(deps.store.database, task) : undefined) ?? project.repo_path;
  return laneInputRepository(deps, task) ?? project.repo_path;
}

export function sandboxBackendOf(task: TaskRow): 'sandbox' | 'local' {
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
export async function attemptSandbox(deps: ControlPlaneDeps, task: TaskRow, seed?: { sha: string; repo: string }): Promise<{ sandboxId: string; provider: SandboxProvider } | undefined> {
  if (sandboxBackendOf(task) !== 'sandbox') return undefined;
  if (deps.state.p1Active && task.parent_task_id) {
    authority.assertEpoch(deps, task.id, task.lease_epoch);
    authority.assertP1StartEnvironment(deps, deps.store.mustProject(task.project_id));
  }
  const provider = deps.sandboxProvider;
  if (!provider) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，不能执行', { reason: 'sandbox_provider_not_configured' });
  const health = provider.health();
  if (!health.available) throw new RdError(ErrorCodes.not_ready, '沙箱提供方不可用，不能执行', { reason: health.reason ?? 'sandbox_provider_unavailable' });
  const existing = deps.store.v3.sandboxesForTask(task.id).find((row) => row.purpose === 'work' && ['acquiring', 'ready'].includes(row.state));
  if (existing && existing.provider !== provider.id) throw new RdError(ErrorCodes.not_ready, '工作沙箱提供方已更换，需先回收原实例');
  if (existing && (!seed || existing.base_sha === seed.sha)) {
    recordReworkSandbox(deps, task.id, task.lease_epoch, existing.id);
    return { sandboxId: existing.id, provider };
  }
  if (existing) {
    await releaseSandboxWithProvider(deps, provider, existing);
    if (deps.store.v3.mustSandbox(existing.id).state !== 'released') throw new RdError(ErrorCodes.not_ready, '上一版工作沙箱尚未确认回收');
  }
  const project = deps.store.mustProject(task.project_id);
  if (!task.base_sha) throw new RdError(ErrorCodes.conflict, '固定基线缺失，不能拉取沙箱');
  const sandboxId = await provisionSandbox(deps, { taskId: task.id, employeeId: task.employee_id, project,
    intakeBase: authority.intakeForTask(task)?.baseSha,
    baseSha: seed?.sha ?? task.base_sha, epoch: task.lease_epoch, sourceRepo: seed?.repo ?? childInputRepository(deps, task, project) });
  deps.store.event({ taskId: task.id, runId: null, type: 'sandbox.acquired', payload: { sandboxId, summary: '已重新拉取工作沙箱' } });
  return { sandboxId, provider };
}

/** A bound rework edits the frozen rejected delivery. The original task base remains the policy and verification baseline. */
export function reworkSandboxSeed(deps: ControlPlaneDeps, task: TaskRow, run: RunRow): { sha: string; repo: string } | undefined {
  if (deps.state.p1Active && run.trigger === 'retry' && task.workspace_path && task.home_path) {
    const sha = p1RetrySeedSha(deps, task, run.id);
    if (gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path) !== sha ||
        gitOk(task.workspace_path, ['status', '--porcelain'], task.home_path)) {
      throw new RdError(ErrorCodes.fenced, '重试工作区与冻结候选不一致');
    }
    return { sha, repo: task.workspace_path };
  }
  if (deps.state.p1Active && run.trigger === 'start' && task.workspace_path && task.home_path && sandboxBackendOf(task) === 'sandbox') {
    const failed = failedP1Candidate(deps, task, run.id);
    if (failed) {
      if (gitOk(task.workspace_path, ['rev-parse', 'HEAD'], task.home_path) !== failed.sha ||
          gitOk(task.workspace_path, ['status', '--porcelain'], task.home_path)) {
        throw new RdError(ErrorCodes.fenced, '工作区与本次验证失败的候选不一致');
      }
      return { sha: failed.sha, repo: task.workspace_path };
    }
  }
  if (task.work_kind !== 'code' || task.delivery_version < 2 || sandboxBackendOf(task) !== 'sandbox') return;
  const opening = deps.store.database.get<{ decisionId: string }>(
    "SELECT json_extract(payload_json,'$.decisionId') AS decisionId FROM run_events WHERE run_id=? AND type='run.opened' AND json_extract(payload_json,'$.operationId') IS NOT NULL",
    run.id);
  // 本地模式的返工不经企业返工操作，没有 decisionId；取上一版最近一次退回作为返工依据。
  const decisionId = opening?.decisionId ?? (deps.state.p1Active ? undefined : deps.store.database.get<{ id: string }>(
    "SELECT id FROM reviews WHERE task_id=? AND delivery_version=? AND decision='reject' ORDER BY rowid DESC LIMIT 1",
    task.id, task.delivery_version - 1)?.id);
  if (!decisionId) return;
  const proof = deps.store.database.get<{ sha: string }>(`
      SELECT e.commit_sha AS sha FROM reviews r
      JOIN evidence e ON e.id=r.evidence_id AND e.task_id=r.task_id AND e.delivery_version=r.delivery_version
      JOIN artifacts a ON a.evidence_id=e.id AND a.task_id=r.task_id AND a.delivery_version=r.delivery_version
      WHERE r.id=? AND r.task_id=? AND r.delivery_version=? AND r.decision='reject' AND e.passed=1
        AND a.kind='coding_delivery' AND a.sha256=e.commit_sha AND a.base_sha=e.base_sha AND e.base_sha=?`,
    decisionId, task.id, task.delivery_version - 1, task.base_sha);
  // A verification retry within this same run continues its last platform-tested candidate.
  const retry = deps.store.database.get<{ sha: string }>(`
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
export function attachSandboxContext(deps: ControlPlaneDeps, context: AttemptContext, sandbox: { sandboxId: string; provider: SandboxProvider }): void {
  bindWorkOutput(deps.store, context.taskId, context.runId, sandbox.sandboxId);
  const output = createSandboxOutput({ sandboxId: sandbox.sandboxId, store: deps.store, paths: [deps.workspace.dataDir] });
  context.sandbox = { sandboxId: sandbox.sandboxId, provider: sandbox.provider, output };
  context.workspaceBackend = sandboxWorkspaceBackend(context, sandbox.provider, sandbox.sandboxId);
  // 模拟提供方的沙箱是本机 Git 工作区：FakeRuntime 的提交与 `git log` 必须落在沙箱内，
  // 才能得到真实的候选提交与 diff。真实提供方不暴露本机路径，保持控制面工作区不变。
  const local = shared.sandboxLocalWorkspace(sandbox.provider, sandbox.sandboxId);
  if (local) { context.cwd = local.cwd; context.home = local.home; }
}

export function sandboxView(sandbox: SandboxRow): SandboxView {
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

function sandboxOf(deps: ControlPlaneDeps, sessionRef: string, sandboxId: string): { task: TaskRow; sandbox: SandboxRow } {
  const task = deps.store.mustTaskByRef(sessionRef);
  const sandbox = deps.store.v3.mustSandbox(sandboxId);
  if (sandbox.task_id !== task.id) throw new RdError(ErrorCodes.not_found, '沙箱不存在');
  return { task, sandbox };
}

/** 分页读取留存输出（`after` 为上一页最后一条的 seq）。 */
export function sandboxOutputView(deps: ControlPlaneDeps, sessionRef: string, sandboxId: string, afterSeq = 0) {
  const { sandbox } = sandboxOf(deps, sessionRef, sandboxId);
  const chunks = deps.store.v3.sandboxOutput(sandbox.id, Number.isFinite(afterSeq) ? Math.max(0, Math.trunc(afterSeq)) : 0);
  return {
    sandbox: sandboxView(sandbox),
    chunks: chunks.map((row) => ({ sandboxId: row.sandbox_id, seq: row.seq, stream: row.stream, text: row.text, at: row.at })),
    stats: deps.store.v3.sandboxOutputStats(sandbox.id),
  };
}

/** 相对固定基线的改动：有界、脱敏；读取失败即不可用，不返回缓存的旧内容。 */
export function sandboxDiff(deps: ControlPlaneDeps, sessionRef: string, sandboxId: string) {
  const { task, sandbox } = sandboxOf(deps, sessionRef, sandboxId);
  if (!task.workspace_path || !task.home_path || !task.base_sha) throw new RdError(ErrorCodes.conflict, '工作区尚未准备');
  const baseSha = task.base_sha;
  const raw = gitOk(task.workspace_path, ['diff', '--no-color', '--unified=3', baseSha], task.home_path);
  const sanitized = sanitizeEvidenceText(raw, { maxBytes: SANDBOX_DIFF_MAX_BYTES, paths: [deps.workspace.dataDir] });
  const numstat = gitOk(task.workspace_path, ['diff', '--numstat', baseSha], task.home_path);
  const files = numstat.split('\n').filter(Boolean).slice(0, 200).map((line) => {
    const [additions, deletions, ...rest] = line.split('\t');
    return { path: rest.join('\t'), additions: additions === '-' ? 0 : Number(additions) || 0,
      deletions: deletions === '-' ? 0 : Number(deletions) || 0, binary: additions === '-' };
  });
  return { sandbox: sandboxView(sandbox), baseSha, files, patch: sanitized.text,
    redacted: sanitized.redacted, truncated: sanitized.truncated };
}

/** 串行化每个工作项的沙箱回收；停止路径与调度器共享同一个 Promise。 */
export function scheduleSandboxRelease(deps: ControlPlaneDeps, taskId: string): Promise<void> {
  const previous = deps.sandboxReleases.get(taskId) ?? Promise.resolve();
  const work = previous.catch(() => undefined).then(() => releaseTaskSandboxes(deps, taskId));
  deps.sandboxReleases.set(taskId, work);
  void work.catch(() => undefined).finally(() => {
    if (deps.sandboxReleases.get(taskId) === work) deps.sandboxReleases.delete(taskId);
  });
  return work;
}

export function recordReworkSandbox(deps: ControlPlaneDeps, taskId: string, epoch: number, sandboxId: string): void {
  const claim = deps.store.database.get<{ run_id: string }>(`
      SELECT run_id FROM run_events WHERE task_id=? AND type='p1.rework.woken'
      AND json_extract(payload_json,'$.epoch')=? AND NOT EXISTS (
        SELECT 1 FROM run_events WHERE task_id=? AND type='p1.rework.sandbox' AND json_extract(payload_json,'$.sandboxId')=?)`,
  taskId, epoch, taskId, sandboxId);
  if (claim) deps.store.event({ taskId, runId: claim.run_id, type: 'p1.rework.sandbox', payload: { sandboxId, epoch } });
}

/** Never infer release of a foreign instance from a different backend's 404 after a restart or rollback. */
function owner(provider: SandboxProvider, sandbox: SandboxRow): SandboxProvider | undefined {
  if (sandbox.provider === provider.id) return provider;
  if (sandbox.provider === provider.verificationProvider?.id) return provider.verificationProvider;
  return undefined;
}

function isP1Sandbox(deps: ControlPlaneDeps, sandbox: SandboxRow, provider: SandboxProvider): boolean {
  if (!owner(provider, sandbox)) return false;
  const child = deps.store.getTask(sandbox.task_id);
  if (child?.parent_task_id && deps.store.listRuns(child.id).some(run => p1ChildBinding(deps.store.database, child.id, run.id))) return true;
  return Boolean(deps.store.database.get(`SELECT 1 FROM run_events WHERE task_id=?
      AND (type='p1.start.spec' OR (type='p1.rework.sandbox' AND json_extract(payload_json,'$.sandboxId')=?))`, sandbox.task_id, sandbox.id));
}

export async function releaseTaskSandboxes(deps: ControlPlaneDeps, taskId: string, p1Only = false): Promise<void> {
  const provider = deps.sandboxProvider;
  if (!provider) return;
  for (const sandbox of deps.store.v3.sandboxesForTask(taskId).filter((row) => !['released', 'failed'].includes(row.state))) {
    if (p1Only && !isP1Sandbox(deps, sandbox, provider)) continue;
    await releaseSandboxWithProvider(deps, provider, sandbox);
  }
  const task = deps.store.getTask(taskId);
  if (task) releaseConfirmedTreeLock(deps, task);
}

/** 回收一个沙箱：未确认时保持 `release_unconfirmed` 与写锁，由调度器退避重试。 */
export async function releaseSandboxWithProvider(deps: ControlPlaneDeps, provider: SandboxProvider, sandbox: SandboxRow): Promise<void> {
  if (!sandbox.remote_ref) {
    deps.store.v3.updateSandbox(sandbox.id, { state: 'failed', releasedAt: new Date().toISOString() });
    return;
  }
  deps.store.v3.updateSandbox(sandbox.id, { state: 'releasing' });
  let confirmed: boolean;
  try {
    confirmed = (await owner(provider, sandbox)?.release(sandbox.id))?.confirmed === true;
  } catch {
    confirmed = false;
  }
  if (confirmed) {
    deps.store.v3.updateSandbox(sandbox.id, { state: 'released', releasedAt: new Date().toISOString() });
    deps.sandboxReleaseRetries.delete(sandbox.id);
    // 回收确认后释放该工作项的写锁；未确认时保持锁，由调度器退避重试（技术方案 5.1 / 9.3）。
    const task = deps.store.getTask(sandbox.task_id);
    if (task) releaseConfirmedTreeLock(deps, task);
    return;
  }
  deps.store.v3.updateSandbox(sandbox.id, { state: 'release_unconfirmed' });
  const attempts = (deps.sandboxReleaseRetries.get(sandbox.id)?.attempts ?? 0) + 1;
  const backoff = Math.min(60_000 * 2 ** (attempts - 1), 15 * 60_000);
  deps.sandboxReleaseRetries.set(sandbox.id, { attempts, nextAt: Date.now() + backoff });
}

/** 等待本进程内所有沙箱回收结束（停止、关机与测试用）。 */
export async function settleSandboxReleases(deps: ControlPlaneDeps): Promise<void> {
  await Promise.allSettled([...deps.sandboxReleases.values()]);
}

/**
 * 沙箱对账（技术方案 9.2）：启动时与每分钟对 `acquiring` / `releasing` /
 * `release_unconfirmed` 调用提供方 `reconcile`；回收未确认的按退避持续重试。
 */
export async function reconcileSandboxes(deps: ControlPlaneDeps, now = new Date(), p1Only = false): Promise<void> {
  const provider = deps.sandboxProvider;
  if (!provider) return;
  const failures: unknown[] = [];
  for (const sandbox of deps.store.v3.sandboxesInStates(['acquiring', 'releasing', 'release_unconfirmed'])) {
    if (p1Only && !isP1Sandbox(deps, sandbox, provider)) continue;
    // Work sandboxes are recorded before their task is inserted. Only acquisition can still be in progress.
    if (sandbox.state === 'acquiring' && !deps.store.getTask(sandbox.task_id)) continue;
    const retry = deps.sandboxReleaseRetries.get(sandbox.id);
    if (retry && now.getTime() < retry.nextAt) continue;
    let state: SandboxReconcileState;
    try {
      state = sandbox.remote_ref ? (await owner(provider, sandbox)?.reconcile(sandbox.remote_ref)) ?? 'unknown' : 'unknown';
    } catch {
      state = 'unknown';
    }
    try {
      if (sandbox.state === 'acquiring') {
        if (state === 'alive') deps.store.v3.updateSandbox(sandbox.id, { state: 'ready' });
        else if (state === 'gone') deps.store.v3.updateSandbox(sandbox.id, { state: 'failed', releasedAt: now.toISOString() });
        continue;
      }
      if (state === 'gone') {
        deps.store.v3.updateSandbox(sandbox.id, { state: 'released', releasedAt: now.toISOString() });
        deps.sandboxReleaseRetries.delete(sandbox.id);
        const task = deps.store.getTask(sandbox.task_id);
        if (task) releaseConfirmedTreeLock(deps, task);
        continue;
      }
      await releaseSandboxWithProvider(deps, provider, deps.store.v3.mustSandbox(sandbox.id));
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
}

/** 孤儿沙箱：工作项已终态但沙箱未 `released` 的，发起回收。 */
export async function reclaimOrphanSandboxes(deps: ControlPlaneDeps, p1Only = false): Promise<void> {
  const provider = deps.sandboxProvider;
  if (!provider) return;
  for (const sandbox of deps.store.v3.sandboxesInStates(['acquiring', 'ready', 'releasing', 'release_unconfirmed'])) {
    if (p1Only && !isP1Sandbox(deps, sandbox, provider)) continue;
    const task = deps.store.getTask(sandbox.task_id);
    if (!task || !['done', 'partial', 'cancelled'].includes(task.state)) continue;
    if (deps.sandboxReleaseRetries.has(sandbox.id)) continue;
    await releaseSandboxWithProvider(deps, provider, sandbox);
  }
}

export function failedP1Candidate(deps: ControlPlaneDeps, task: TaskRow, runId: string): { id: string; sha: string } | undefined {
  return deps.store.database.get<{ id: string; sha: string }>(`SELECT e.id, e.commit_sha AS sha FROM run_events v
      JOIN evidence e ON e.id=json_extract(v.payload_json,'$.evidenceId') AND e.task_id=v.task_id AND e.commit_sha=json_extract(v.payload_json,'$.sha')
      WHERE v.task_id=? AND v.run_id=? AND v.type='verify.finished' AND e.passed=0 AND e.delivery_version=? AND e.base_sha=?
      ORDER BY v.id DESC LIMIT 1`, task.id, runId, task.delivery_version || 1, task.base_sha);
}

export function p1RetrySeedSha(deps: ControlPlaneDeps, task: TaskRow, runId: string): string {
  const db = deps.store.database;
  const binding = db.get<{ source_evidence_id: string | null }>(
    "SELECT source_evidence_id FROM p1_task_actions WHERE task_id=? AND run_id=? AND kind='retry'", task.id, runId);
  if (!binding || !task.base_sha) throw new RdError(ErrorCodes.fenced, '缺少本次重试的候选绑定');
  // A further automatic repair in this run continues its own, most recently verified candidate.
  const recent = failedP1Candidate(deps, task, runId);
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
