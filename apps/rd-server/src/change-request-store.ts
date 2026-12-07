import type { Db } from './db';

export type ChangeRequestState = 'open' | 'merged' | 'closed' | 'unknown';

const ready = new WeakMap<Db, boolean>();
/** 建表（只读快照库上不建表，返回 false，调用方按“没有核对结果”处理）。 */
export function ensureChangeRequestTable(db: Db): boolean {
  const known = ready.get(db);
  if (known !== undefined) return known;
  let available = Boolean(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='change_request_states'"));
  if (!available) {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS change_request_states (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id), iid INTEGER, state TEXT NOT NULL CHECK(state IN ('open','merged','closed','unknown')),
        checked_at TEXT NOT NULL)`);
      available = true;
    } catch { available = false; }
  }
  ready.set(db, available);
  return available;
}

export function changeRequestStateOf(db: Db, taskId: string): { state: ChangeRequestState; checkedAt: string } | undefined {
  if (!ensureChangeRequestTable(db)) return undefined;
  const row = db.get<{ state: ChangeRequestState; checked_at: string }>('SELECT state, checked_at FROM change_request_states WHERE task_id=?', taskId);
  return row ? { state: row.state, checkedAt: row.checked_at } : undefined;
}

