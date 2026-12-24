import { InboundEnvelope, MISSED_SCHEDULE_GRACE_MS, nextCronSlot, scheduleSlotKey, type TriggerSpec } from '@starmeta-ai/contracts/rd';
import type { P1HttpOptions } from './p1/http';
import type { ControlPlane } from './control-plane';
import { OutboxWorker, type OutboxChannel } from './outbox';
import { errorSummary, log } from './log';

export class SchedulerTickError extends Error {
  constructor(readonly failures: unknown[]) { super(`${failures.length} scheduler task(s) failed`); this.name = 'SchedulerTickError'; }
}

export interface SchedulerHealth { running: boolean; lastTickAt: string | null; lastSuccessAt: string | null; consecutiveFailures: number }

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private active: Promise<void> | undefined;
  private readonly outbox: OutboxWorker;
  private lastTickAt: Date | null = null;
  private lastSuccessAt: Date | null = null;
  private consecutiveFailures = 0;
  private readonly recovery = new Map<string, { run: (now: Date) => void | Promise<void>; last?: number }>();

  registerRecovery(name: string, run: (now: Date) => void | Promise<void>) {
    this.recovery.set(name, { run });
  }
  heartbeats(bootedAt: number, now: number) {
    return Object.fromEntries([...this.recovery].map(([name, job]) => [name, {
      ok: job.last === undefined ? now - bootedAt < 120_000 : now - job.last < 300_000,
      detail: job.last === undefined ? 'first_tick_pending' : new Date(job.last).toISOString(),
    }]));
  }

  constructor(private readonly cp: ControlPlane, private readonly questionTimeoutMs = 30 * 60_000, channels: OutboxChannel[] = [],
    outboxTimeoutMs = 15_000, private readonly p1?: Pick<P1HttpOptions, 'taskActions'>) {
    this.outbox = new OutboxWorker(cp.store.automation, channels, outboxTimeoutMs);
  }

  start(): void {
    if (this.timer) return;
    // 启动时先对账一次（技术方案 9.2），再进入周期调度。
    void this.tick(new Date()).catch(() => undefined);
    this.timer = setInterval(() => { void this.tick(new Date()).catch(() => undefined); }, 15_000);
    this.timer.unref();
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.active?.catch(() => undefined);
  }
  health(): SchedulerHealth {
    return { running: Boolean(this.timer), lastTickAt: this.lastTickAt?.toISOString() ?? null,
      lastSuccessAt: this.lastSuccessAt?.toISOString() ?? null, consecutiveFailures: this.consecutiveFailures };
  }
  async tick(now: Date): Promise<void> {
    if (this.active) return this.active;
    this.active = this.run(now);
    try {
      await this.active;
      this.lastSuccessAt = new Date();
      if (this.consecutiveFailures) log.info('scheduler_recovered', { previousFailures: this.consecutiveFailures });
      this.consecutiveFailures = 0;
    } catch (error) {
      this.consecutiveFailures += 1;
      const failures = error instanceof SchedulerTickError ? error.failures : [error];
      log.error('scheduler_tick_failed', { consecutiveFailures: this.consecutiveFailures, failures: failures.map(errorSummary) });
      throw failures[0];
    } finally {
      this.lastTickAt = new Date();
      this.active = undefined;
    }
  }
  private async run(now: Date): Promise<void> {
    const failures: unknown[] = [];
    for (const job of this.recovery.values()) {
      try { await job.run(now); job.last = Date.now(); } catch (error) { failures.push(error); }
    }
    if (this.p1) {
      for (const maintain of [
        () => this.cp.reconcileSandboxes(now, true), () => this.cp.reclaimOrphanSandboxes(true),
        () => this.cp.recoverP1InterruptedWork(), () => this.cp.autoRetryFailedP1(now, this.p1?.taskActions),
        () => this.cp.finalizeMemoryPurges(),
        () => this.cp.runDailyBackup(now), () => this.cp.reconcilePublishes(now, true), () => this.outbox.tick(now),
      ]) {
        try { await maintain(); } catch (error) { failures.push(error); }
      }
      void this.cp.syncChangeRequests(now).catch((error: unknown) => log.warn('change_request_sync_failed', { error: errorSummary(error) }));
      if (failures.length) throw new SchedulerTickError(failures);
      return;
    }
    try { await this.cp.reconcileExecutions(now); } catch (error) { failures.push(error); }
    // R2：发布结果不明的会话按退避只读核对远端。
    try { await this.cp.reconcilePublishes(now); } catch (error) { failures.push(error); }
    // 合并状态核对逐条读远端，放到后台执行，不拖慢定时派活等后续步骤。
    void this.cp.syncChangeRequests(now).catch((error: unknown) => log.warn('change_request_sync_failed', { error: errorSummary(error) }));
    // v3 沙箱对账：对 `acquiring` / `releasing` / `release_unconfirmed` 调用提供方 reconcile，
    // 未确认的回收按退避持续重试；工作项已终态但沙箱未 `released` 的发起孤儿回收（技术方案 9.2）。
    try { await this.cp.reconcileSandboxes(now); } catch (error) { failures.push(error); }
    try { await this.cp.reclaimOrphanSandboxes(); } catch (error) { failures.push(error); }
    // v3 登录状态巡检：每 10 分钟对在用的系统读取一次登录状态并写 `system_logins`（技术方案 9.2）。
    try { await this.cp.patrolSystemLogins(now); } catch (error) { failures.push(error); }
    try { await this.cp.finalizeMemoryPurges(); } catch (error) { failures.push(error); }
    try { await this.cp.autoRetryFailedP1(now); } catch (error) { failures.push(error); }
    // v3 值守：连续失败达到上限的职责自动暂停，由人恢复（FR-7.6）。
    try { await this.cp.patrolTriggerFailures(); } catch (error) { failures.push(error); }
    // 每日备份（技术方案 9.1）：一致快照 + 完整性校验 + 保留 7 份。
    try { await this.cp.runDailyBackup(now); } catch (error) { failures.push(error); }
    try { await this.cp.dispatchQueued(); } catch (error) { failures.push(error); }
    for (const trigger of this.cp.store.automation.triggers()) {
      try {
        if (trigger.kind !== 'schedule' || trigger.state !== 'enabled') continue;
        const spec = JSON.parse(trigger.spec_json) as TriggerSpec;
        if (spec.kind !== 'schedule') continue;
        if (!trigger.next_run_at) {
          this.cp.store.automation.updateSchedule(trigger.id, null, nextCronSlot(spec.cron, now, spec.timeZone)?.toISOString() ?? null);
          continue;
        }
        const slot = new Date(trigger.next_run_at);
        if (now.getTime() < slot.getTime()) continue;
        const key = scheduleSlotKey(trigger.id, slot);
        // 错过的定时不补跑（FR-7.8）：只记一次跳过，直接排到下一个时间点。
        if (now.getTime() - slot.getTime() > MISSED_SCHEDULE_GRACE_MS) {
          this.cp.recordMissedSlot(trigger, key, slot);
          this.cp.store.automation.updateSchedule(trigger.id, trigger.next_run_at, nextCronSlot(spec.cron, now, spec.timeZone)?.toISOString() ?? null);
          continue;
        }
        const envelope = InboundEnvelope.parse({ source: 'schedule', dedupeKey: key, occurredAt: slot.toISOString(),
          actor: { kind: 'system', externalId: 'scheduler' }, text: '', refs: { scheduledAt: slot.toISOString() }, triggerId: trigger.id });
        await this.cp.ingestEnvelope(envelope, trigger.id, { slotKey: key, now });
        this.cp.store.automation.updateSchedule(trigger.id, trigger.next_run_at, nextCronSlot(spec.cron, now, spec.timeZone)?.toISOString() ?? null);
      } catch (error) {
        this.cp.store.automation.triggerEvent(trigger.id, 'trigger.scheduler_error', { reason: 'dispatch_failed' });
        this.cp.store.audit('trigger.scheduler_error', '定时规则处理失败', { employeeId: trigger.employee_id });
        failures.push(error);
      }
    }
    try { await this.cp.timeoutQuestions(now, this.questionTimeoutMs); } catch (error) { failures.push(error); }
    try { await this.outbox.tick(now); } catch (error) { failures.push(error); }
    if (failures.length) throw new SchedulerTickError(failures);
  }
}
