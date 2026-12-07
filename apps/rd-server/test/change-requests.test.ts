import { describe, expect, it } from 'vitest';
import { MetricsView } from '@starmeta-ai/contracts/rd';
import { ensureChangeRequestTable } from '../src/change-request-store';
import { openDatabase } from '../src/db';
import { computeMetrics } from '../src/metrics';
import { Store } from '../src/store';
import { removeTestDir, tempServer } from './helpers';

const now = new Date('2026-12-01T00:00:00.000Z');
const instant = '2026-11-28T12:00:00.000Z';

describe('T19 change request state', () => {
  it('counts accepted deliveries as merged only after the code host confirms it', () => {
    const db = openDatabase(':memory:');
    try {
      const store = new Store(db);
      ensureChangeRequestTable(db);
      for (const id of ['a', 'b', 'c']) {
        db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at)
          VALUES (?,?,?,?,'emp','project','done',?,?,'{}',?,?)`, id, 'W-' + id, id, id, 'starmate/' + id, id, instant, instant);
        db.run("INSERT INTO reviews (id,task_id,delivery_version,decision,scope_change,decided_by,decided_at) VALUES (?,?,1,'accept','none','human',?)", 'r' + id, id, instant);
      }
      for (const id of ['a', 'b']) db.run(`INSERT INTO external_ops(op_id,task_id,kind,request_hash,idempotency_key,state,result_json,created_at,updated_at)
        VALUES (?,?,'create_mr','h',?,'done','{}',?,?)`, 'op' + id, id, 'create_mr:starmate/' + id, instant, instant);
      expect(MetricsView.parse(computeMetrics(store, { days: 7, now }))).toMatchObject({ acceptedCount: 1, mergedCount: 0, acceptedAwaitingMerge: 2, sampleSize: { accepted: 3 } });
      db.run("INSERT INTO change_request_states(task_id,iid,state,checked_at) VALUES ('a',1,'merged',?)", instant);
      db.run("INSERT INTO change_request_states(task_id,iid,state,checked_at) VALUES ('b',2,'closed',?)", instant);
      expect(computeMetrics(store, { days: 7, now })).toMatchObject({ acceptedCount: 2, mergedCount: 1, acceptedAwaitingMerge: 0 });
    } finally { db.raw.close(); }
  });

  it('records unknown when a candidate cannot be read back and throttles the scheduler sync', async () => {
    const server = tempServer();
    try {
      await server.ready;
      const db = server.cp.store.database;
      db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at)
        VALUES ('t1','W-1','t','t','emp','prj_demo','done','starmate/W-1','t','{}',?,?)`, instant, instant);
      db.run("INSERT INTO reviews (id,task_id,delivery_version,decision,scope_change,decided_by,decided_at) VALUES ('r1','t1',1,'accept','none','human',?)", instant);
      db.run(`INSERT INTO external_ops(op_id,task_id,kind,request_hash,idempotency_key,state,result_json,created_at,updated_at)
        VALUES ('o1','t1','create_mr','h','create_mr:starmate/W-1','done','{}',?,?)`, instant, instant);
      expect(await server.cp.syncChangeRequests(now)).toBe(1);
      expect(db.get('SELECT state FROM change_request_states WHERE task_id=?', 't1')).toEqual({ state: 'unknown' });
      expect(await server.cp.syncChangeRequests(new Date(now.getTime() + 60_000))).toBe(0);
      expect(await server.cp.syncChangeRequests(new Date(now.getTime() + 11 * 60_000))).toBe(1);
    } finally {
      await server.release();
      removeTestDir(server.dir);
    }
  });
});
