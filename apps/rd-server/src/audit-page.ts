import type { AuditPage, AuditQuery } from '@starmeta-ai/contracts/rd';
import type { Db } from './db';

export function readAuditPage(db: Db, query: AuditQuery, projectIds?: readonly string[]): AuditPage {
  const predicates: string[] = [];
  const params: Array<string | number> = [];
  let select = 'a.id,a.at,a.action,a.summary,a.task_id,a.employee_id';
  let from = 'audit_log a';

  if (projectIds !== undefined) {
    select = `a.id,a.at,a.action,a.summary,COALESCE(a.project_id,t.project_id) AS projectId,
      COALESCE(a.actor_kind,'legacy_unknown') AS actorKind,a.actor_subject_id AS actorId,a.trace_id AS traceId`;
    from += ' LEFT JOIN tasks t ON t.id=a.task_id';
    predicates.push('(a.project_id IS NULL OR t.project_id IS NULL OR a.project_id=t.project_id)',
      'COALESCE(a.project_id,t.project_id) IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(projectIds));
  }
  if (query.taskId !== undefined) {
    predicates.push('a.task_id=?');
    params.push(query.taskId);
  }
  if (query.action !== undefined) {
    predicates.push('a.action=?');
    params.push(query.action);
  }
  if (query.since !== undefined) {
    predicates.push('julianday(a.at)>=julianday(?)');
    params.push(query.since);
  }
  const until = query.before?.until;
  if (until !== undefined) {
    predicates.push('julianday(a.at)<julianday(?)');
    params.push(until);
  }
  // The local single-task view historically reads oldest first. All other views read newest first.
  const ascending = projectIds === undefined && query.taskId !== undefined;
  if (query.before && 'id' in query.before) {
    predicates.push(ascending ? 'a.id>?' : 'a.id<?');
    params.push(query.before.id);
  }
  const where = predicates.length ? ' WHERE ' + predicates.join(' AND ') : '';
  const rows = db.all<AuditPage['items'][number]>(
    `SELECT ${select} FROM ${from}${where} ORDER BY a.id ${ascending ? 'ASC' : 'DESC'} LIMIT ?`, ...params, query.limit + 1);
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return { items, nextBefore: last && rows.length > query.limit ? JSON.stringify({ id: last.id, until }) : null };
}
