import { DelegatedGoal, ErrorCodes, RdError, requestHash, type GoalEvent, type GoalState } from '@starmeta-ai/contracts/rd';
import type { CardActor } from '../chat/task-start';
import type { Db } from '../db';

export const iso = (now = Date.now()) => new Date(now).toISOString();
export const deny = (message = '请核对目标、员工、项目和当前授权。'): never => {
  throw new RdError(ErrorCodes.forbidden, message);
};
export const conflict = (message = '目标已经变化，请刷新后重试。'): never => {
  throw new RdError(ErrorCodes.version_conflict, message);
};
export const activeStates = ['active','risk','blocked','ready','achieved','rechecking'];
export const watching = (state: GoalState) => activeStates.includes(state);

type Row = {
  id: string; actor: string; stamp: string; binding: string | null; digest: string;
  data: string; version: number; report_at: number | null; failures: number;
};
export type RecordGoal = {
  actor: CardActor; stamp: string; binding: string | null; digest: string;
  goal: DelegatedGoal; reportAt: number | null; failures: number;
};
const decode = (row: Row): RecordGoal => ({
  actor: JSON.parse(row.actor), stamp:row.stamp, binding:row.binding, digest:row.digest,
  goal:DelegatedGoal.parse(JSON.parse(row.data)), reportAt:row.report_at, failures:row.failures,
});

export function record(goal: DelegatedGoal, kind: GoalEvent['kind'], message: string, now: number, notify = true) {
  goal.events = [{kind, message, at:iso(now), revision:goal.revision}, ...goal.events].slice(0,80);
  if (notify) goal.unread = true;
}

// Additive tables live beside the task ledger. A goal and its first task bind in one database.
export class GoalStore {
  constructor(readonly db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS goal_mandates (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, actor TEXT NOT NULL, project TEXT NOT NULL,
      request TEXT NOT NULL, digest TEXT NOT NULL, stamp TEXT NOT NULL, binding TEXT,
      version INTEGER NOT NULL, data TEXT NOT NULL, due INTEGER, report_at INTEGER,
      failures INTEGER NOT NULL DEFAULT 0, UNIQUE(owner,request));
      CREATE INDEX IF NOT EXISTS goal_due ON goal_mandates(due) WHERE due IS NOT NULL;
      CREATE INDEX IF NOT EXISTS goal_binding ON goal_mandates(binding) WHERE binding IS NOT NULL;
      CREATE TABLE IF NOT EXISTS goal_history (
        goal TEXT NOT NULL, version INTEGER NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(goal,version));
      CREATE TABLE IF NOT EXISTS goal_tasks (
        goal TEXT NOT NULL, position INTEGER NOT NULL, task TEXT NOT NULL UNIQUE, card TEXT NOT NULL UNIQUE,
        PRIMARY KEY(goal,position));`);
  }

  find(id: string, actor?: CardActor) {
    const row = this.db.get<Row>('SELECT * FROM goal_mandates WHERE id=?' + (actor ? ' AND owner=?' : ''),
      id, ...(actor ? [requestHash(actor)] : []));
    return row && decode(row);
  }
  request(actor: CardActor, request: string) {
    const row = this.db.get<Row>('SELECT * FROM goal_mandates WHERE owner=? AND request=?',requestHash(actor),request);
    return row && decode(row);
  }
  history(id:string,version:number) {
    const row=this.db.get<{at:string;data:string}>('SELECT at,data FROM goal_history WHERE goal=? AND version=?',id,version);
    if (!row) return deny();
    const goal=DelegatedGoal.parse(JSON.parse(row.data));
    if (goal.id!==id || goal.version!==version) return deny();
    return {at:row.at,goal};
  }
  list(actor: CardActor) {
    return this.db.all<Row>('SELECT * FROM goal_mandates WHERE owner=? ORDER BY rowid DESC',requestHash(actor)).map(decode);
  }
  learned(actor:CardActor,project:string) {
    return this.db.all<Row>(`SELECT * FROM goal_mandates WHERE owner=? AND project=?
      AND json_extract(data,'$.state')='achieved' AND json_extract(data,'$.review.learnedAt') IS NOT NULL
      ORDER BY json_extract(data,'$.review.learnedAt') DESC,rowid DESC`,requestHash(actor),project).map(decode);
  }
  due(now: number) {
    return this.db.all<{ id:string }>('SELECT id FROM goal_mandates WHERE due<=? ORDER BY due,rowid LIMIT 12',now);
  }
  create(job: RecordGoal, request: string) {
    const {goal:g, actor} = job;
    const json = JSON.stringify(DelegatedGoal.parse(g));
    this.db.tx(() => {
      if (!this.db.run(`INSERT OR IGNORE INTO goal_mandates
        (id,owner,actor,project,request,digest,stamp,binding,version,data)
        VALUES(?,?,?,?,?,?,?,?,?,?)`,g.id,requestHash(actor),JSON.stringify(actor),g.brief.projectId,
      request,job.digest,job.stamp,job.binding,g.version,json).changes) conflict();
      this.db.run('INSERT INTO goal_history VALUES(?,?,?,?)',g.id,g.version,g.createdAt,json);
    });
  }

  // Quiet polls move the next deadline without invalidating a person's open confirmation dialog.
  save(job: RecordGoal, changed = true) {
    const {goal:g} = job;
    const expected = g.version;
    if (changed) g.version++;
    const json = JSON.stringify(DelegatedGoal.parse(g));
    this.db.tx(() => {
      if (!this.db.run(`UPDATE goal_mandates SET version=?,data=?,due=?,report_at=?,failures=?
        WHERE id=? AND version=?`,g.version,json,g.nextAt ? Date.parse(g.nextAt) : null,job.reportAt,
      job.failures,g.id,expected).changes) conflict();
      if (changed) this.db.run('INSERT INTO goal_history VALUES(?,?,?,?)',g.id,g.version,iso(),json);
    });
  }
}
