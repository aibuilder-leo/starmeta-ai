import { MetricsView } from '@starmeta-ai/contracts/rd';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateAuth } from '../src/auth/repository';
import { openDatabase, type Db } from '../src/db';
import { computeMetrics } from '../src/metrics';
import { migrateP1FalsePass } from '../src/p1/false-pass';
import { Store } from '../src/store';

const now = new Date('2026-12-05T00:00:00.000Z');
const inWindow = '2026-12-02T00:00:00.000Z';
const earliest = '2026-11-28T00:00:00.000Z';
const prior = '2026-11-27T23:59:59.999Z';
const databases: Db[] = [];

afterEach(() => { for (const db of databases.splice(0)) db.raw.close(); });

function fixture() {
  const db = openDatabase(':memory:');
  databases.push(db);
  db.tx(() => { migrateAuth(db); migrateP1FalsePass(db); });
  for (const project of ['project-a', 'project-b']) {
    db.run(`INSERT INTO projects (id, name, display_http_url, base_branch, repo_path, test_commands_json, protected_paths_json)
      VALUES (?, ?, 'local://fixture', 'main', '/fixture', '[]', '[]')`, project, project);
  }
  function task(id: string, project: 'project-a' | 'project-b', options: { parent?: string; unknown?: boolean; updatedAt?: string } = {}) {
    db.run(`INSERT INTO tasks (id, public_number, title, goal, employee_id, project_id, state, branch, trace_id, budget_json,
      created_at, updated_at, parent_task_id, root_task_id) VALUES (?, ?, ?, ?, 'employee', ?, 'done', ?, ?, ?, ?, ?, ?, ?)`,
    id, `W-${id}`, id, id, project, 'fixture/' + id, 'trace-' + id,
    JSON.stringify({ spentMs: 100, spentModelCostMilli: options.unknown ? 9999 : 10, costUnknown: options.unknown === true }),
    prior, options.updatedAt ?? inWindow, options.parent ?? null, options.parent ?? null);
  }
  function review(id: string, decision: 'accept' | 'reject' | 'partial', at = inWindow, deliveryVersion = 1) {
    const reviewId = `review-${id}-${deliveryVersion}-${decision}-${at}`;
    db.run(`INSERT INTO reviews (id, task_id, delivery_version, decision, scope_change, decided_by, decided_at)
      VALUES (?, ?, ?, ?, 'none', 'synthetic-human', ?)`, reviewId, id, deliveryVersion, decision, at);
    return reviewId;
  }
  function marker(project: string, id: string, active: boolean, acceptance: string, deliveryVersion = 1) {
    db.run(`INSERT INTO p1_false_pass_marks (project_id, task_id, delivery_version, acceptance_review_id, active, version)
      VALUES (?, ?, ?, ?, ?, 1)`, project, id, deliveryVersion, acceptance, Number(active));
  }

  for (const id of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) task(id, 'project-a');
  task('a-child', 'project-a', { parent: 'a3' });
  task('a-old', 'project-a', { updatedAt: prior });
  task('b1', 'project-b', { unknown: true });
  task('b2', 'project-b');
  // A corrupt historical relationship in an invisible project must not affect the visible denominator or intervention evidence.
  task('b-child', 'project-b', { parent: 'a4' });
  review('a1', 'reject', prior);
  marker('project-a', 'a1', true, review('a1', 'accept', earliest, 2), 2);
  marker('project-a', 'a2', false, review('a2', 'accept'));
  review('a3', 'accept');
  review('a4', 'accept');
  review('a5', 'accept', now.toISOString());
  review('a6', 'reject');
  marker('project-a', 'a-child', true, review('a-child', 'accept'));
  marker('project-a', 'a-old', true, review('a-old', 'accept', prior));
  marker('project-b', 'b1', true, review('b1', 'accept'));
  review('b2', 'partial');
  review('b-child', 'accept');
  db.run(`INSERT INTO human_requests (id, task_id, type, status, payload_json, created_at) VALUES
    ('question-a', 'a-child', 'question', 'resolved', '{}', ?), ('question-b', 'b-child', 'question', 'resolved', '{}', ?)`, earliest, earliest);
  db.run(`INSERT INTO gates (id, session_id, rule_id, epoch, plan_hash, action_digest, action_json, summary_json, state, created_at)
    VALUES ('gate-b', 'b-child', 'dependency_change', 1, 'plan', 'digest', '{}', '{}', 'approved', ?)`, earliest);
  return new Store(db);
}

describe('A5 metrics project scope', () => {
  it('aggregates only the authorized SQL cohort, its costs, and active marked versions in the acceptance window', () => {
    const store = fixture();
    const a = computeMetrics(store, { days: 7, employeeId: 'employee', now, authorizedProjectIds: ['project-a'] });
    expect(a).toMatchObject({
      sampleSize: { reviewed: 6, accepted: 5 }, acceptedCount: 5, firstPassRate: 4 / 6, averageReworkRounds: 1 / 5,
      noInterventionRate: 4 / 5, modelCostMilli: 60, weeklyWallMs: null, weeklyWallLimitMs: null,
      falsePass: {
        workItemCount: 2, deliveryVersionCount: 2, truncated: false,
        deliveries: [{ projectId: 'project-a', taskId: 'a-child', rootTaskId: 'a3', deliveryVersion: 1, acceptedAt: inWindow },
          { projectId: 'project-a', taskId: 'a1', rootTaskId: 'a1', deliveryVersion: 2, acceptedAt: earliest }],
      },
    });
    expect(JSON.stringify(a)).not.toContain('project-b');

    const b = computeMetrics(store, { days: 7, now, authorizedProjectIds: ['project-b'] });
    expect(b).toMatchObject({ sampleSize: { reviewed: 2, accepted: 1 }, firstPassRate: null,
      noInterventionRate: null, modelCostMilli: null, falsePass: { workItemCount: 1, deliveryVersionCount: 1 } });

    const combined = computeMetrics(store, { days: 7, now, authorizedProjectIds: ['project-a', 'project-b', 'project-a'] });
    expect(combined).toMatchObject({ sampleSize: { reviewed: 8, accepted: 6 }, noInterventionRate: 5 / 6,
      modelCostMilli: null, falsePass: { workItemCount: 3, deliveryVersionCount: 3 } });
  });

  it('intersects explicit project filters and preserves unscoped callers and their strict legacy response', () => {
    const store = fixture();
    const empty = { sampleSize: { reviewed: 0, accepted: 0 }, modelCostMilli: 0,
      falsePass: { workItemCount: 0, deliveryVersionCount: 0, deliveries: [], truncated: false } };
    expect(computeMetrics(store, { days: 7, now, authorizedProjectIds: [] })).toMatchObject(empty);
    expect(computeMetrics(store, { days: 7, now, projectId: 'project-b', authorizedProjectIds: ['project-a'] })).toMatchObject(empty);
    expect(computeMetrics(store, { days: 7, now, projectId: 'project-a', authorizedProjectIds: ['project-a', 'project-b'] }))
      .toMatchObject({ sampleSize: { reviewed: 6, accepted: 5 }, modelCostMilli: 60, falsePass: { deliveryVersionCount: 2 } });
    const legacy = MetricsView.parse(computeMetrics(store, { days: 7, now, employeeId: 'employee' }));
    expect(legacy).toMatchObject({ sampleSize: { reviewed: 8, accepted: 6 }, modelCostMilli: null, weeklyWallMs: 1000 });
    expect(legacy).not.toHaveProperty('falsePass');
  });
});
