import { describe, expect, it } from 'vitest';
import { removeTestDir, tempServer } from './helpers';

/**
 * Regression for the W2 wiring defect: one DSH attempt reports `loaded` first and
 * `model_input` once the first model call starts. The store must keep the newest
 * observation for that attempt instead of ignoring the later, stronger receipt.
 */
describe('runtime load receipts', () => {
  it('keeps the latest observation per attempt and orders attempts by insertion', async () => {
    const opened = tempServer();
    try {
      const store = opened.cp.store;
      store.saveRuntimeReceipt('task_receipt', 'attempt_1', { verification: 'loaded', promptHash: null });
      store.saveRuntimeReceipt('task_receipt', 'attempt_1', { verification: 'model_input', promptHash: 'sha256:first' });
      expect(store.latestRuntimeReceipt('task_receipt')).toMatchObject({ verification: 'model_input', promptHash: 'sha256:first' });

      store.saveRuntimeReceipt('task_receipt', 'attempt_2', { verification: 'loaded', promptHash: null });
      expect(store.latestRuntimeReceipt('task_receipt')).toMatchObject({ verification: 'loaded' });

      store.saveRuntimeReceipt('task_receipt', 'attempt_2', { verification: 'model_input', promptHash: 'sha256:second' });
      expect(store.latestRuntimeReceipt('task_receipt')).toMatchObject({ verification: 'model_input', promptHash: 'sha256:second' });
    } finally {
      await opened.release();
      removeTestDir(opened.dir);
    }
  });
});
