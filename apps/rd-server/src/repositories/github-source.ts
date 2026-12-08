import { z } from 'zod';
import type { Db } from '../db';

const sourceEvent = z.object({
  action: z.literal('opened'),
  repository: z.object({ id: z.number().int().positive(), full_name: z.string().min(1).max(200) }),
  installation: z.object({ id: z.number().int().positive() }).optional(),
  sender: z.object({ type: z.literal('User'), login: z.string().min(1).max(100) }),
});
const opened = z.object({ number: z.number().int().positive(), title: z.string().min(1), created_at: z.iso.datetime() });

/** Idempotent repository intake. An external event has no authority to start work. */
export function receiveGithubSource(db: Db, event: string, payload: unknown): number {
  if (event !== 'issues' && event !== 'pull_request') return 0;
  const envelope = sourceEvent.safeParse(payload);
  if (!envelope.success) return 0;
  const kind = event === 'issues' ? 'issue' : 'pull_request';
  const work = opened.safeParse((payload as Record<string, unknown>)[kind]);
  if (!work.success) return 0;
  const { repository, installation, sender } = envelope.data;
  return Number(db.run(
    'INSERT INTO github_source_events(project_id,kind,number,title,actor,received_at) ' +
    'SELECT c.project_id,?,?,?,?,? FROM repository_connections c ' +
    'JOIN github_source_subscriptions s ON s.project_id=c.project_id AND s.enabled=1 ' +
    'WHERE c.provider_repo_id=? AND LOWER(c.repository)=LOWER(?) AND julianday(?)>=julianday(s.enabled_since) ' +
    "AND (c.source='github-token' OR (c.source='github-app' AND c.installation_id=?)) " +
    'ON CONFLICT(project_id, kind, number) DO NOTHING',
    kind, work.data.number, work.data.title.slice(0, 240), sender.login, new Date().toISOString(),
    String(repository.id), repository.full_name, work.data.created_at, installation?.id ?? null).changes);
}

export function githubSource(db: Db, projectId: string, remote: string) {
  const subscription = db.get<{ enabled: number; checked_at: string | null; last_check_failed: number }>(
    'SELECT enabled, checked_at, last_check_failed FROM github_source_subscriptions WHERE project_id=?', projectId);
  const events = db.all<{ kind: 'issue' | 'pull_request'; number: number; title: string; actor: string; receivedAt: string }>(
    'SELECT kind,number,title,actor,received_at AS receivedAt FROM github_source_events WHERE project_id=? ORDER BY received_at DESC, number DESC LIMIT 30', projectId);
  return { enabled: subscription?.enabled === 1, checkedAt: subscription?.checked_at ?? null, pollFailed: subscription?.last_check_failed === 1,
    events: events.map(event => ({ ...event, url: remote.slice(0, -4) + (event.kind === 'issue' ? '/issues/' : '/pull/') + event.number })) };
}

export function setGithubSource(db: Db, projectId: string, enabled: boolean, now = new Date().toISOString()) {
  db.run('INSERT INTO github_source_subscriptions(project_id,enabled,enabled_since,cursor_at) VALUES (?,?,?,?) ' +
    'ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled,enabled_since=excluded.enabled_since,cursor_at=excluded.cursor_at,' +
    'checked_at=NULL,last_check_failed=0 WHERE github_source_subscriptions.enabled<>excluded.enabled', projectId, enabled ? 1 : 0, now, now);
}
