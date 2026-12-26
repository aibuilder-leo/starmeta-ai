import type { Db } from '../db';
import { migrateEmployeeAssignments } from '../migrations';
import { migrateAuth } from '../auth';
import { migrateP1DeliveryDecisions } from './delivery-decisions';
import { migrateP1DeliveryComments } from './delivery-comments';
import { migrateP1FalsePass } from './false-pass';
import { migrateP1Growth } from './growth';
import { migrateGrowthFeedback } from './growth-feedback';
import { migrateP1Learning } from './learning';
import { migrateGrowthTrials } from './trial-schema';
import { migrateP1Handoffs } from './handoffs';
import { migrateP1FailureRetrospectives, migrateP1Retrospective, migrateP1TaskLearnings } from './retrospective-schema';
import { migrateP1IntegrationRequests } from './integrations-http';
import type { P1BatchVersion, P1MigrationBatch, P1MigrationFragment } from './migrations';
import { migrateProjectAccess } from './project-access';
import { migrateP1StartRequests } from './start-requests';
import { migrateP1GateDecisions } from './gate-decisions';

const aFragments: Record<P1BatchVersion, P1MigrationFragment> = {
  11(db) {
    migrateAuth(db);
    migrateProjectAccess(db);
    migrateP1DeliveryDecisions(db);
    migrateP1StartRequests(db);
    migrateP1GateDecisions(db);
  },
  12(db) {
    migrateP1DeliveryComments(db);
    migrateP1FalsePass(db);
    migrateP1IntegrationRequests(db);
  },
  13: migrateP1Growth,
  14: migrateP1Handoffs,
  15: migrateP1Retrospective,
  16: migrateP1TaskLearnings,
  17(db) {
    migrateEmployeeAssignments(db);
    // A local identity has no mapping to an authenticated enterprise user.
    db.exec("UPDATE employees SET owner_user_id=NULL WHERE owner_user_id='local'");
  },
  18: migrateP1FailureRetrospectives,
  19(db) {
    migrateGrowthFeedback(db);
    migrateP1Learning(db);
    db.exec(`
      CREATE INDEX IF NOT EXISTS p1_conflicts_by_candidate ON p1_task_learnings(project_id, memory_id)
        WHERE state='pending_conflict';
      CREATE INDEX IF NOT EXISTS p1_conflicts_by_previous ON p1_task_learnings(project_id, conflict_memory_id)
        WHERE state='pending_conflict';
    `);
  },
  20: migrateGrowthTrials,
};

export interface P1MigrationPlan {
  batches: readonly P1MigrationBatch[];
  beforeBatch(db: Db, version: P1BatchVersion): void;
}

/** Schema preparation for a private preview copy, which the regular server rejects. */
export function migrateP1PreviewA(db: Db): void {
  if (!db.raw.isTransaction || !db.get('SELECT 1 FROM p1_preview_snapshot WHERE singleton=1 AND format_version=1')) {
    throw new Error('p1_preview_snapshot_required');
  }
  for (const version of [11, 12, 13] as const) aFragments[version](db);
  if (db.get<{ version: number }>('SELECT MAX(version) AS version FROM schema_migrations')?.version !== 10) {
    throw new Error('p1_preview_schema_invalid');
  }
}

/** The integrated bootstrap supplies B's actual registered fragments and backup function. */
export function p1MigrationPlan(through: P1BatchVersion, bFragments: Readonly<Partial<Record<P1BatchVersion, P1MigrationFragment>>>,
  beforeBatch: P1MigrationPlan['beforeBatch']): P1MigrationPlan {
  const versions = ([11, 12, 13, 14, 15, 16, 17, 18, 19, 20] as const).filter((version) => version <= through);
  if (versions.at(-1) !== through || typeof beforeBatch !== 'function') throw new Error('p1_migration_plan_invalid');
  const batches = versions.map((version) => {
    const b = bFragments[version];
    if (typeof b !== 'function') throw new Error('p1_migration_fragment_missing');
    return { version, a: aFragments[version], b };
  });
  return { batches, beforeBatch };
}
