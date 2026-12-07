import type { Db } from './db';

export type ChangeRequestState = 'open' | 'merged' | 'closed' | 'unknown';

const ready = new WeakSet<Db>();
export function ensureChangeRequestTable(db: Db): void {
  if (ready.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS change_request_states (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id), iid INTEGER, state TEXT NOT NULL CHECK(state IN ('open','merged','closed','unknown')),
    checked_at TEXT NOT NULL)`);
  ready.add(db);
}

export function changeRequestStateOf(db: Db, taskId: string): { state: ChangeRequestState; checkedAt: string } | undefined {
  ensureChangeRequestTable(db);
  const row = db.get<{ state: ChangeRequestState; checked_at: string }>('SELECT state, checked_at FROM change_request_states WHERE task_id=?', taskId);
  return row ? { state: row.state, checkedAt: row.checked_at } : undefined;
}

