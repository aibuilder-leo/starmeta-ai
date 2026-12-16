import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { VERIFIED_SANDBOX_PAIR } from '../src/verified-inputs';

it('requires a distinct Pod for native work and rejects mismatched delivery records', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE sandboxes (purpose TEXT, id TEXT, provider TEXT, remote_ref TEXT,
      employee_id TEXT, base_sha TEXT, created_at TEXT);
      INSERT INTO sandboxes VALUES
        ('work','native-1','ksadk-e2b','native-1','emp','base','2026-01-01'),
        ('verify','sbx_2','agentkit-e2b','starmate-sbx-sbx-2','emp','base','2026-01-02');`);
    const match = db.prepare(`SELECT 1 FROM sandboxes w, sandboxes s
      WHERE w.purpose='work' AND s.purpose='verify' AND ${VERIFIED_SANDBOX_PAIR}`);
    expect(match.get()).toBeDefined();
    for (const change of [
      "provider='ksadk-e2b'", "provider='fake'", "remote_ref='sbx_2'", "remote_ref='starmate-sbx-sbx-3'",
      "employee_id='other'", "base_sha='other'", "created_at='2025-12-31'", "id='native-1'",
    ]) {
      db.exec(`SAVEPOINT bad; UPDATE sandboxes SET ${change} WHERE purpose='verify'`);
      expect(match.get(), change).toBeUndefined();
      db.exec('ROLLBACK TO bad; RELEASE bad');
    }
    db.exec("UPDATE sandboxes SET provider='agentkit-e2b' WHERE purpose='work'");
    expect(match.get()).toBeDefined();
    db.exec("UPDATE sandboxes SET provider='ksadk-e2b' WHERE purpose='verify'");
    expect(match.get()).toBeUndefined();
  } finally { db.close(); }
});
