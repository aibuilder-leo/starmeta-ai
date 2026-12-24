import { ErrorCodes, RdError, kstaffNextAction, requestHash, type CallerContext, type KstaffAction, type KstaffQuery } from '@starmeta-ai/contracts/rd';
import type { prepareKstaff, Journal } from './kstaff-preview';
import type { KstaffOptions } from './kstaff-client';
import { RateLimited } from './limits';
import { recordP1Audit } from './p1/project-access';
import type { Store } from './store';

// Manual and scheduled submissions must share the same lock, journal, limits and receipt checks.
export class KstaffDelivery {
  private busy = false;
  get sending() { return this.busy; }

  constructor(private readonly store: Store, private readonly options: KstaffOptions,
    private readonly onDenied: (scheduled?: KstaffQuery) => void) {}

  async send(prepared: ReturnType<typeof prepareKstaff>, request: KstaffAction, caller: CallerContext, authorize: () => void) {
    authorize();
    const { store, options } = this;
    const { preview, items, product, scope } = prepared;
    const { kind, action, confirmation, ...query } = request;
    const scheduled = caller.kind === 'service';
    const connection = { store, onDenied: () => this.onDenied(scheduled ? { ...query, period: preview.start } : undefined) };
    const item = items.find(i => i.view.kind === kind);
    if (!product || (preview.blocked && action !== 'receipt') || !item) throw new RdError(ErrorCodes.not_ready, '请核对星伴工号和报送周期。');
    const { key, view, payload, digest, journal } = item;
    if (view.confirmation !== confirmation) throw new RdError(ErrorCodes.version_conflict, '报送内容或状态已变化，请重新预览。');
    if (action !== kstaffNextAction(view, preview.blocked))
      throw new RdError(ErrorCodes.conflict, '请重新核对本期回执及可用操作，避免重复上报。');
    const { employeeCode } = product;
    if (this.busy) throw new RdError(ErrorCodes.conflict, '星伴正在报送，请稍后重新预览。');
    const lastKey = 'kstaff.last.' + requestHash(employeeCode);
    const save = (entry: Journal, sending = false) => store.atomic(() => {
      if (sending) store.setSetting(lastKey, Date.parse(entry.receipt.at));
      const status = sending ? action : entry.receipt.status;
      store.setSetting(key, { ...entry, scope });
      recordP1Audit(store.database, caller, { projectId: null, targetType: 'platform',
        targetId: 'kstaff', action: 'kstaff.' + status,
        summary: `KStaff ${query.periodType} ${preview.start} ${kind} ${status} ${entry.receipt.recordId ?? ''}` }, new Date().toISOString());
    });
    this.busy = true;
    try {
      let current = journal;
      if (action !== 'receipt') {
        if (!payload) throw new RdError(ErrorCodes.conflict, '本期没有可报送的内容。');
        const now = Date.now();
        const last = Number(store.getSetting(lastKey));
        const remaining = Math.max(last + 1800, current ? Date.parse(current.receipt.at) + 31_000 : 0) - now;
        if (remaining > 0) throw new RateLimited(Math.ceil(remaining / 1000));
        const at = new Date(now).toISOString();
        // A crash or a timeout after POST does not prove rejection. Keep an explicit uncertain outcome.
        current = { digest, protected: view.requiresOverwrite, includesRate: item.includesRate, previous: item.previous,
          receipt: { at, status: 'unknown', recordId: null } };
        save(current, true);
        try {
          const recordId = await options.client.upload(payload, connection);
          current.receipt = { at, status: 'pending', recordId };
          if (scheduled) current.scheduledPolls = 0;
          save(current);
        } catch (error) {
          if (error instanceof RateLimited || (error instanceof RdError && error.code !== ErrorCodes.not_ready)) {
            current.receipt.status = 'failed';
            if (error instanceof RateLimited && scheduled) current.retryAfterLimit = true;
          }
          save(current);
          throw error;
        }
      }
      if (!current?.receipt.recordId || current.receipt.status !== 'pending')
        throw new RdError(ErrorCodes.conflict, '本期没有待核验的回执。');
      const recordId = current.receipt.recordId;
      // Only the scheduler resumes its own pending receipt after shutdown or a 429.
      const attempts = scheduled ? 4 - (current.scheduledPolls ?? 0) : action === 'receipt' ? 1 : 4;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (action !== 'receipt' || scheduled) await options.wait();
        const status = await options.client.receipt(employeeCode, recordId, { ...connection, guard: () => {
          authorize();
          if (store.getSetting('kill_switch') === true) throw new RdError(ErrorCodes.not_ready, '平台已停用。');
        } });
        if (status === 'pending') {
          if (scheduled) {
            current.scheduledPolls = (current.scheduledPolls ?? 0) + 1;
            store.setSetting(key, { ...current, scope });
          }
          continue;
        }
        current.receipt.status = status;
        if (status === 'success') delete current.previous;
        save(current);
        break;
      }
    } finally { this.busy = false; }
  }
}
