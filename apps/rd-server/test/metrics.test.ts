import { describe, expect, it } from 'vitest';
import { MetricsView } from '@starmeta-ai/contracts/rd';
import { openDatabase } from '../src/db';
import { computeMetrics } from '../src/metrics';
import { Store } from '../src/store';

const now = new Date('2026-12-01T00:00:00.000Z');
const boundary = '2026-11-24T00:00:00.000Z';
const prior = '2026-11-23T23:59:59.999Z';
const instant = '2026-11-28T12:00:00.000Z';

describe('P0-B1 metrics', () => {
  it('keeps acceptance, first review, rework, intervention, and cost tied to their evidence', () => {
    const db = openDatabase(':memory:');
    try {
      const store = new Store(db);
      const measure = (employeeId?: string) => MetricsView.parse(computeMetrics(store, { days: 7, now, employeeId }));
      const task = (id: string, employee = 'emp', parent: string | null = null, costUnknown = false) => {
        db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
          created_at,updated_at,parent_task_id,root_task_id) VALUES (?,?,?,?,?,'project','done',?,?,?,?,?,?,?)`,
        id, `W-${id}`, id, id, employee, `branch-${id}`, id, JSON.stringify({ spentMs: 100, spentModelCostMilli: 10, costUnknown }),
        prior, instant, parent, parent);
      };
      let reviewId = 0;
      const review = (taskId: string, decision: string, at: string) => db.run(
        "INSERT INTO reviews (id,task_id,delivery_version,decision,scope_change,decided_by,decided_at) VALUES (?,?,1,?,'none','human',?)",
        String(++reviewId), taskId, decision, at,
      );

      expect(measure('emp')).toMatchObject({ sampleSize: { reviewed: 0, accepted: 0 }, acceptedCount: 0,
        firstPassRate: null, averageReworkRounds: null, noInterventionRate: null, weeklyWallMs: 0, modelCostMilli: 0 });

      for (const id of ['a', 'b', 'c', 'd']) task(id);
      review('a', 'reject', prior);
      review('a', 'reject', boundary);
      review('a', 'accept', instant);
      review('b', 'accept', boundary);
      review('c', 'accept', instant);
      review('d', 'accept', instant);
      expect(measure('emp')).toMatchObject({ sampleSize: { reviewed: 4, accepted: 4 }, firstPassRate: null, noInterventionRate: null });

      task('e');
      task('f');
      task('child', 'member', 'd', true);
      task('other', 'someone', null, true);
      review('e', 'accept', now.toISOString());
      review('f', 'partial', boundary);
      review('f', 'accept', '2026-12-01T00:00:00.001Z');
      review('child', 'accept', instant);
      review('other', 'accept', prior);
      review('other', 'accept', instant);
      db.run("INSERT INTO human_requests VALUES ('q','c','question','resolved','{}',?,?)", boundary, instant);
      db.run("INSERT INTO human_requests VALUES ('rev','e','review','resolved','{}',?,?)", boundary, instant);
      db.run(`INSERT INTO gates(id, session_id, rule_id, epoch, plan_hash, action_digest, action_json, summary_json, state, created_at)
        VALUES ('g','child','dependency_change',1,'plan','digest','{}','{}','approved',?)`, boundary);

      expect(measure('emp')).toMatchObject({
        sampleSize: { reviewed: 6, accepted: 5 }, acceptedCount: 5,
        firstPassRate: 4 / 6, averageReworkRounds: 2 / 5, noInterventionRate: 3 / 5,
        weeklyWallMs: 600, modelCostMilli: 60,
      });
      expect(measure('member')).toMatchObject({ acceptedCount: 0, sampleSize: { reviewed: 0, accepted: 0 }, modelCostMilli: 0, weeklyWallMs: 100 });
      expect(measure()).toMatchObject({ acceptedCount: 6, weeklyWallMs: null, weeklyWallLimitMs: null, modelCostMilli: null });
      expect(computeMetrics(store, { projectId: 'unknown', days: 7, now }).sampleSize).toEqual({ reviewed: 0, accepted: 0 });
    } finally { db.raw.close(); }
  });
});
