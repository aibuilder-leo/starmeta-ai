import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ErrorCodes, RdError, requestHash, type DeliveryBaseline, type DeliveryBaselineRef } from '@starmeta-ai/contracts/rd';
import { git, gitOk } from '../git';
import { exportBundle } from '../runners/bundle';
import type { EvidenceRow, Store, TaskRow } from '../store';
import type { Workspace } from '../workspace';
import { log } from '../log';

const ref = 'refs/heads/baseline';

function snapshotPath(workspace: Workspace, taskId: string, evidenceId: string) {
  return join(workspace.dataDir, 'delivery-baselines', requestHash([taskId, evidenceId]).slice('sha256:'.length));
}

function storedCommit(repo: string, dataDir: string) {
  if (!existsSync(repo)) return;
  const result = git(repo, ['rev-parse', '--verify', ref + '^{commit}'], dataDir);
  if (result.status === 0) return result.stdout.trim();
}

/** Keep only the verified commit and its history in a service-owned bare repository. */
function retain(workspace: Workspace, task: TaskRow, evidenceId: string, sha: string) {
  const repo = snapshotPath(workspace, task.id, evidenceId);
  if (storedCommit(repo, workspace.dataDir) === sha) return repo;
  if (existsSync(repo) || !task.workspace_path || !task.home_path) return;
  const root = join(workspace.dataDir, 'delivery-baselines');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(root, '.snapshot-'));
  try {
    gitOk(staging, ['init', '--bare', '--initial-branch=baseline'], workspace.dataDir);
    const bundle = exportBundle(task.workspace_path, task.home_path, staging, sha);
    gitOk(staging, ['bundle', 'unbundle', bundle.path], workspace.dataDir);
    gitOk(staging, ['update-ref', ref, sha], workspace.dataDir);
    rmSync(join(staging, 'execution-bundles'), { recursive: true, force: true });
    if (storedCommit(staging, workspace.dataDir) !== sha) throw new Error('delivery_baseline.commit_mismatch');
    try { renameSync(staging, repo); }
    catch (error) { if (storedCommit(repo, workspace.dataDir) !== sha) throw error; }
    return repo;
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

function retained(workspace: Workspace, task: TaskRow, evidenceId: string, sha: string) {
  try { return retain(workspace, task, evidenceId, sha); }
  catch {
    log.warn('delivery_baseline.unavailable', { taskId: task.id, evidenceId });
    return undefined;
  }
}

export function retainAcceptedBaseline(workspace: Workspace, task: TaskRow, evidence: EvidenceRow | undefined) {
  if (task.task_kind !== 'coding' || task.parent_task_id || evidence?.passed !== 1 || evidence.base_sha !== task.base_sha ||
      evidence.delivery_version !== task.delivery_version || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(evidence.commit_sha)) return;
  retained(workspace, task, evidence.id, evidence.commit_sha);
}

export function resolveDeliveryBaseline(store: Store, workspace: Workspace, projectId: string, input: DeliveryBaselineRef) {
  const source = store.mustTaskByRef(input.taskId);
  if (source.id !== input.taskId || source.project_id !== projectId || source.task_kind !== 'coding' || source.parent_task_id)
    throw new RdError(ErrorCodes.validation, '请选择同一项目中已验收的开发交付');
  const proof = store.database.get<{ sha: string }>(`
    SELECT e.commit_sha AS sha FROM reviews r
    JOIN evidence e ON e.id=r.evidence_id AND e.task_id=r.task_id AND e.delivery_version=r.delivery_version
    JOIN artifacts a ON a.evidence_id=e.id AND a.task_id=e.task_id AND a.delivery_version=e.delivery_version
    WHERE r.task_id=? AND r.delivery_version=? AND r.evidence_id=? AND r.decision='accept'
      AND e.passed=1 AND a.kind='coding_delivery' AND a.sha256=e.commit_sha AND a.base_sha=e.base_sha
      AND r.rowid=(SELECT MAX(rowid) FROM reviews WHERE task_id=r.task_id AND delivery_version=r.delivery_version)
    LIMIT 1`, source.id, input.deliveryVersion, input.evidenceId);
  if (!proof || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(proof.sha))
    throw new RdError(ErrorCodes.conflict, '该交付版本没有匹配的验收和验证证据');
  const repo = retained(workspace, source, input.evidenceId, proof.sha);
  if (!repo) throw new RdError(ErrorCodes.conflict, '无法恢复此交付的代码。请选择其他已验收版本。');
  const baseline: DeliveryBaseline = { ...input, taskNumber: source.public_number, commitSha: proof.sha };
  return { baseline, repo, employeeId: source.employee_id };
}

export function deliveryBaselineRepo(workspace: Workspace, baseline: DeliveryBaseline, expectedSha: string | null) {
  const path = snapshotPath(workspace, baseline.taskId, baseline.evidenceId);
  if (baseline.commitSha !== expectedSha || storedCommit(path, workspace.dataDir) !== expectedSha)
    throw new RdError(ErrorCodes.conflict, '无法恢复任务绑定的开发基线');
  return path;
}
