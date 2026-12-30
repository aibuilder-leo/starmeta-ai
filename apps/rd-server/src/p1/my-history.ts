import { MeetingSummary, type CallerContext, type MyHistoryQuery } from '@starmeta-ai/contracts/rd';
import type { Db } from '../db';
import type { SqliteProjectAccess } from './project-access';
import type { HistoryRead } from '../chat/history-tool';

export const localTime = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
export const midnight = (day: string) => Date.parse(day + 'T00:00:00+08:00');

type Row = { id: string; title: string; created_at: string; summary_json: string; total: number };

// Search the current summary, never a transcript, an assignee's view, or the optional knowledge index.
export function myNotes(db: Db, access: SqliteProjectAccess, caller: CallerContext,
  q: Extract<MyHistoryQuery, {kind:'notes'}>): HistoryRead | undefined {
  if (caller.kind !== 'user') return;
  const projects = access.visibleProjectIds(caller);
  const from = q.from ? new Date(midnight(q.from)).toISOString() : '';
  const until = q.to ? new Date(midnight(q.to) + 86400000).toISOString() : 'Z';
  const term = q.keyword ?? '';
  const rows = db.all<Row>(`SELECT n.id,n.title,n.created_at,n.summary_json,count(*) OVER() AS total
    FROM visible_meeting_notes n
    WHERE n.created_by=? AND n.project_id IN (SELECT value FROM json_each(?))
      AND n.created_at>=? AND n.created_at<?
      AND (?='' OR n.id=? OR instr(lower(n.title),lower(?)) OR EXISTS (
        SELECT 1 FROM json_tree(n.summary_json) WHERE type='text' AND instr(lower(value),lower(?))))
    ORDER BY n.created_at DESC,n.rowid DESC LIMIT 12`,
    caller.subjectId, JSON.stringify(projects), from, until, term, term, term, term);
  const ids = JSON.stringify(rows.map(row => row.id));
  const active = () => db.get<{n:number}>(`SELECT COUNT(*) AS n FROM visible_meeting_notes n
    WHERE n.created_by=? AND n.id IN (SELECT value FROM json_each(?))
      AND n.project_id IN (SELECT value FROM json_each(?))`,
    caller.subjectId, ids, JSON.stringify(access.visibleProjectIds(caller)))?.n === rows.length;
  if (!active()) return;
  return { active, data: { source:'本人保存的会议纪要', total:rows[0]?.total ?? 0,
    notes: rows.map(row => ({ title:row.title, savedAt:localTime(Date.parse(row.created_at)),
      ...MeetingSummary.parse(JSON.parse(row.summary_json)) })) } };
}
