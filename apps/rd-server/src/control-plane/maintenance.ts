import { transitionTask } from '@starmeta-ai/contracts/rd';
import { runDailyBackup, type BackupManifest } from '../backup';
import { errorSummary, log } from '../log';
import * as sessions from './sessions';
import * as sandboxes from './sandboxes';
import * as deliveries from './deliveries';
import type { ControlPlaneDeps } from './deps';

export async function shutdown(deps: ControlPlaneDeps, skipLegacyWork = false) {
  deps.state.shuttingDown = true;
  for (const controller of deps.controllers.values()) controller.abort();
  await deps.runtime.close?.();
  await Promise.allSettled([...deps.drives.values()]);
  await deps.state.reconciling?.catch(() => undefined);
  // 关机回收全部沙箱；未确认的保留 `release_unconfirmed`，下次启动由调度器对账。
  await sandboxes.releaseAllSandboxes(deps, skipLegacyWork);
}

export function boot(deps: ControlPlaneDeps, skipLegacyWork = false): void {
  deps.state.p1Active = skipLegacyWork;
  for (const employee of deps.store.listEmployees().filter((item) => item.state === 'creating')) {
    deps.store.patchEmployee(employee.id, employee.version, { state: 'needs_setup', setup_json: JSON.stringify({ failedStep: 'interrupted', message: '服务重启中断初始化，请重试就绪检查' }) });
  }
  deps.store.clearIncompleteIdempotency();
  if (skipLegacyWork) {
    sessions.stageP1Restart(deps);
    return;
  }
  deps.store.markLostAttempts();
  deps.store.executions.settleLocalAfterRestart();
  for (const task of deps.store.tasksIn(['understanding', 'running', 'verifying'])) {
    const handle = deps.store.executions.last(task.id);
    if (task.autonomy_policy === 'v2_publish' && handle?.runner_kind === 'cloud' &&
      deps.store.mustAttempt(handle.attempt_id).status === 'running') continue;
    // R2: a restart in the middle of a publish becomes an explicit "publish unconfirmed" wait,
    // not a generic resource wait, so the remote state can be reconciled read-only.
    if (task.state === 'verifying' && task.autonomy_policy === 'v2_publish') {
      const interrupted = deliveries.interruptedPublishOp(deps, task);
      if (interrupted) { deliveries.enterPublishWait(deps, task.id, 'interrupted'); continue; }
    }
    const next = transitionTask(task.state, task.wait_reason, 'block', task.autonomy_policy);
    deps.store.releaseSlot(task.id);
    const run = deps.store.listRuns(task.id).find((item) => item.ended_at === null);
    if (run) deps.store.patchRun(run.id, { status: 'waiting', ended_at: null });
    deps.store.systemPatch(task.id, { state: next.state, wait_reason: next.waitReason, stopping: 0 });
    deps.store.openHuman(task.id, 'resource', { title: '进程重启，执行已中断', message: '等待中的任务不会自动恢复执行' });
    deps.store.event({
      taskId: task.id,
      runId: run?.id ?? null,
      type: 'attempt.lost',
      payload: { reason: 'server_restart', summary: '服务重启，执行没有自动恢复' },
    });
  }
}

/**
 * 每日备份（技术方案 9.1）：`VACUUM INTO` 一致快照 + 摘要清单 + 完整性校验，
 * 只保留最近 7 份。同一 UTC 日期只做一次；失败只记审计（不含路径与错误原文）。
 */
export async function runDailyBackupIfDue(deps: ControlPlaneDeps, now = new Date()): Promise<BackupManifest | null> {
  const day = now.toISOString().slice(0, 10);
  if (deps.state.lastBackupDay === day) return null;
  try {
    const mirrorDir = process.env.STARMATE_BACKUP_MIRROR_DIR?.trim() || undefined;
    const { manifest, mirrored, mirrorError } = runDailyBackup(deps.store.database, { dataDir: deps.workspace.dataDir, now: () => now, ...(mirrorDir ? { mirrorDir } : {}) });
    deps.state.lastBackupDay = day;
    deps.store.audit('backup.daily', mirrored ? '每日备份完成，已写入异地副本' : '每日备份完成', {});
    log.info('backup_completed', { file: manifest.file, bytes: manifest.bytes, mirrored });
    if (mirrorError) {
      deps.store.audit('backup.mirror_failed', '每日备份未能写入异地副本', {});
      log.error('backup_mirror_failed', { file: manifest.file, error: mirrorError });
    }
    return manifest;
  } catch (error) {
    deps.store.audit('backup.failed', '每日备份失败', {});
    log.error('backup_failed', { error: errorSummary(error) });
    return null;
  }
}
