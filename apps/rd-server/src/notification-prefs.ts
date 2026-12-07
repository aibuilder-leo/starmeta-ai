import { z } from 'zod';
import type { Db } from './db';

/** 通知偏好（T20）：按账号保存；本地开发模式只有一个本机账号。 */
export const NotificationPrefs = z.strictObject({
  enabled: z.boolean(), gate: z.boolean(), review: z.boolean(), failed: z.boolean(), question: z.boolean(),
});
export type NotificationPrefs = z.infer<typeof NotificationPrefs>;
export const defaultNotificationPrefs: NotificationPrefs = { enabled: false, gate: true, review: true, failed: true, question: true };

function ensure(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS notification_prefs (
    user_key TEXT PRIMARY KEY, prefs_json TEXT NOT NULL, updated_at TEXT NOT NULL)`);
}

export function readNotificationPrefs(db: Db, userKey: string): NotificationPrefs {
  ensure(db);
  const row = db.get<{ prefs_json: string }>('SELECT prefs_json FROM notification_prefs WHERE user_key=?', userKey);
  if (!row) return defaultNotificationPrefs;
  const parsed = NotificationPrefs.safeParse(JSON.parse(row.prefs_json));
  return parsed.success ? parsed.data : defaultNotificationPrefs;
}

export function writeNotificationPrefs(db: Db, userKey: string, input: unknown): NotificationPrefs {
  ensure(db);
  const prefs = NotificationPrefs.parse(input);
  db.run(`INSERT INTO notification_prefs(user_key, prefs_json, updated_at) VALUES (?,?,?)
    ON CONFLICT(user_key) DO UPDATE SET prefs_json=excluded.prefs_json, updated_at=excluded.updated_at`, userKey, JSON.stringify(prefs), new Date().toISOString());
  return prefs;
}
