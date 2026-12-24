import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CallerContext, ErrorCodes, KstaffPeriod, KstaffSchedule, RdError, previousKstaffPeriod, requestHash,
  type KstaffScheduleUpdate } from '@starmeta-ai/contracts/rd';
import type { KstaffOptions } from './kstaff-client';
import { KstaffDelivery } from './kstaff-delivery';
import { prepareKstaff } from './kstaff-preview';
import { reportPeriod } from './kstaff-reports';
import { RateLimited } from './limits';
import { log } from './log';
import { recordP1Audit } from './p1/project-access';
import type { Store } from './store';

const key = 'kstaff.schedule';
const storedPlan = z.strictObject({ scope: z.string(), owner: CallerContext, plan: KstaffSchedule });
type StoredPlan = z.infer<typeof storedPlan>;
const periods = KstaffPeriod.options;
const day = 86_400_000;
const offset = 8 * 3_600_000;

export function nextReportAt(type: KstaffPeriod, time: string, after: Date) {
  const local = new Date(after.getTime() + offset);
  local.setUTCHours(Number(time.slice(0, 2)), Number(time.slice(3)), 0, 0);
  if (type === 'weekly') local.setUTCDate(local.getUTCDate() - (local.getUTCDay() + 6) % 7);
  if (type === 'monthly') local.setUTCDate(1);
  if (local.getTime() - offset <= after.getTime()) {
    if (type === 'monthly') local.setUTCMonth(local.getUTCMonth() + 1);
    else local.setUTCDate(local.getUTCDate() + (type === 'daily' ? 1 : 7));
  }
  return new Date(local.getTime() - offset).toISOString();
}

export class KstaffReporting {
  readonly delivery: KstaffDelivery;
  private readonly scope: string;
  private running?: Promise<void>;
  private stopping = false;
  private retryAfter = 0;

  constructor(private readonly store: Store, readonly options: KstaffOptions, private readonly isAdmin: (caller: CallerContext) => boolean) {
    this.delivery = new KstaffDelivery(store, options);
    this.scope = requestHash([options.client.origin, options.product]);
  }

  private read() {
    const value = this.store.getSetting(key);
    if (!value) return null;
    const stored = storedPlan.parse(value);
    return stored.scope === this.scope ? stored : null;
  }

  view(): KstaffSchedule {
    const state = this.read();
    if (state) {
      const { owner, plan } = state;
      if (!plan.paused && periods.some(t => plan.times[t]) && !this.isAdmin(owner))
        return { ...plan, paused: '原管理员已无权限，请由平台管理员重新确认排期。' };
      return plan;
    }
    const empty = { daily: null, weekly: null, monthly: null };
    return { version: this.scope, paused: null, times: { ...empty }, next: { ...empty }, last: { ...empty } };
  }

  save(input: KstaffScheduleUpdate, owner: CallerContext, now = new Date()) {
    if (owner.kind !== 'user' || !this.isAdmin(owner)) throw new RdError(ErrorCodes.forbidden, '只有平台管理员可以保存排期。');
    const plan = this.view();
    if (input.expectedVersion !== plan.version) throw new RdError(ErrorCodes.version_conflict, '工号或排期已变化，请重新预览。');
    const enabled = periods.filter(type => input.times[type]);
    if (enabled.length && this.store.getSetting('kill_switch') === true) throw new RdError(ErrorCodes.not_ready, '平台已停用。');
    for (const type of periods) {
      const time = input.times[type];
      if (plan.paused || time !== plan.times[type]) plan.next[type] = time ? nextReportAt(type, time, now) : null;
    }
    plan.times = input.times;
    plan.paused = null;
    plan.version = requestHash([this.scope, randomUUID()]);
    this.store.atomic(() => {
      this.store.setSetting(key, { scope: this.scope, owner, plan });
      recordP1Audit(this.store.database, owner, { projectId: null, targetType: 'platform', targetId: 'kstaff',
        action: 'kstaff.schedule', summary: enabled.length ? '星伴自动上报 ' + enabled.map(t => t + ' ' + plan.times[t]).join(' / ') : '关闭星伴自动上报' },
      now.toISOString());
    });
    return plan;
  }

  // Keep network latency out of the control-plane scheduler. Drain the one active run before closing SQLite.
  tick(now: Date) {
    if (this.stopping || this.running || this.delivery.sending || now.getTime() < this.retryAfter) return;
    const state = this.read();
    if (!state || state.plan.paused || this.store.getSetting('kill_switch') === true) return;
    const type = periods.find(t => state.plan.next[t] && state.plan.next[t]! <= now.toISOString());
    if (!type) return;
    this.running = this.run(state, type, now)
      .catch(() => log.error('kstaff_schedule_failed', { periodType: type }))
      .finally(() => { this.running = undefined; });
    return this.running;
  }

  async stop() {
    this.stopping = true;
    await this.running;
  }

  private async run(state: StoredPlan, type: KstaffPeriod, now: Date) {
    const { owner, plan } = state;
    const slot = new Date(plan.next[type]!);
    const query = { periodType: type, period: previousKstaffPeriod(type, slot) };
    const period = reportPeriod(query, now).start;
    const actor: CallerContext = { kind: 'service', subjectId: 'kstaff-scheduler', issuer: 'starmate', traceId: randomUUID() };
    const current = () => !this.stopping && this.read()?.plan.version === plan.version && this.store.getSetting('kill_switch') !== true;
    const finish = (status: 'success' | 'attention' | 'skipped', message: string, pause = false) => {
      if (!current()) return;
      if (pause) plan.paused = message;
      plan.last[type] = { at: now.toISOString(), period, status, message };
      plan.next[type] = nextReportAt(type, plan.times[type]!, now);
      this.store.atomic(() => {
        this.store.setSetting(key, state);
        recordP1Audit(this.store.database, actor, { projectId: null, targetType: 'platform', targetId: 'kstaff',
          action: 'kstaff.scheduled.' + status, summary: `星伴 ${type} ${period} ${message}` }, now.toISOString());
      });
    };
    const authorize = () => {
      if (!current()) throw new RdError(ErrorCodes.not_ready, '排期已变更或暂停。');
      if (!this.isAdmin(owner)) throw new RdError(ErrorCodes.forbidden, '保存排期的账号已无平台管理权限。');
    };
    try {
      authorize();
      if (now.getTime() - slot.getTime() >= day) return finish('attention', '已错过排期，请查漏后手动补报。');
      const prepared = prepareKstaff(this.store, query, this.options, now);
      if (prepared.preview.blocked) return finish('skipped', prepared.preview.blocked);
      // One write per tick. A receipt, an uncertain response or a legacy submission always wins over the timer.
      const item = prepared.items.find(i => i.payload && !i.view.blocked && (!i.journal || i.journal.retryAfterLimit));
      if (item) {
        await this.delivery.send(prepared, { ...query, kind: item.view.kind, action: 'submit',
          confirmation: item.view.confirmation }, actor, authorize);
        authorize();
      }
      const items = item ? prepareKstaff(this.store, query, this.options, now).items : prepared.items;
      if (items.some(i => i.payload && !i.view.blocked && !i.journal)) return;
      const required = items.filter(i => i.view.kind !== 'growth' || i.legacy || i.payload || i.journal);
      const confirmed = required.filter(i => i.view.receipt?.status === 'success' && !i.view.changed && !i.view.blocked).length;
      if (confirmed !== required.length) return finish('attention', `${confirmed} 项已入库，其余记录请核对回执。`);
      finish('success', `${confirmed} 项已入库。` + (required.length < items.length ? '无新增经验，已跳过成长记录。' : ''));
    } catch (error) {
      if (!current()) return;
      if (error instanceof RateLimited) { this.retryAfter = now.getTime() + error.retryAfter * 1000; return; }
      if (error instanceof RdError && error.code === ErrorCodes.conflict) return;
      if (error instanceof RdError && error.code === ErrorCodes.forbidden)
        return finish('attention', '自动上报已暂停，请核对管理员和工号授权后重新保存。', true);
      finish('attention', '本期未能确认全部入库，请查看报告和回执。');
    }
  }
}
