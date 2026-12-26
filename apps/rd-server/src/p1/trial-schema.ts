import type { Db } from '../db';

// Deliberately separate the write-only exercise bank from immutable inputs, receipts and aggregate results.
// None of these tables is read by task dispatch or proposal generation.
export function migrateGrowthTrials(db: Db) {
  if (!db.raw.isTransaction) throw new Error('Growth trials require a batch transaction');
  const binding = 'project_id TEXT NOT NULL, employee_id TEXT NOT NULL, proposal_id TEXT NOT NULL, version INTEGER NOT NULL';
  const source = 'FOREIGN KEY(project_id,employee_id,proposal_id,version) REFERENCES p1_learning_reviews(project_id,employee_id,proposal_id,version)';
  db.exec(`
    CREATE TABLE p1_trial_runs (
      id TEXT PRIMARY KEY, ${binding},
      actor_id TEXT NOT NULL REFERENCES auth_users(id), actor_issuer TEXT NOT NULL,
      plan_hash TEXT NOT NULL, snapshot_json TEXT NOT NULL, fingerprint TEXT NOT NULL,
      candidate TEXT NOT NULL CHECK (candidate IN ('veto','contrast')),
      attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 2), retry_of TEXT REFERENCES p1_trial_runs(id),
      budget_seconds INTEGER NOT NULL CHECK (budget_seconds IN (60,120,180)),
      state TEXT NOT NULL CHECK (state IN ('running','failed','completed')),
      started_at TEXT NOT NULL, finished_at TEXT, elapsed_ms INTEGER NOT NULL DEFAULT 0,
      steps INTEGER NOT NULL DEFAULT 0 CHECK (steps BETWEEN 0 AND 9), failure TEXT, report_json TEXT,
      CHECK ((state='running')=(finished_at IS NULL)),
      CHECK ((state='completed')=(report_json IS NOT NULL)),
      CHECK ((state='failed')=(failure IS NOT NULL)),
      CHECK (state!='completed' OR steps=9),
      UNIQUE(project_id,employee_id,proposal_id,version,plan_hash,attempt),
      ${source}
    );
    CREATE UNIQUE INDEX p1_trial_running ON p1_trial_runs(project_id,employee_id) WHERE state='running';
    CREATE INDEX p1_trial_history ON p1_trial_runs(project_id,employee_id,proposal_id,version);
    CREATE TABLE p1_trial_actions (
      seq INTEGER PRIMARY KEY, ${binding},
      actor_id TEXT NOT NULL REFERENCES auth_users(id), actor_issuer TEXT NOT NULL,
      request_key TEXT NOT NULL, request_hash TEXT NOT NULL, at TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('seal','start','retry','cancel','observe','stop')),
      run_id TEXT REFERENCES p1_trial_runs(id), checks_json TEXT, percent INTEGER, final_counts TEXT, permission_epoch INTEGER NOT NULL,
      CHECK ((action='seal')=(checks_json IS NOT NULL)),
      CHECK ((action='observe')=(percent IS NOT NULL)),
      CHECK ((action='stop')=(final_counts IS NOT NULL)),
      CHECK ((action='seal')=(run_id IS NULL)),
      UNIQUE(project_id,employee_id,actor_id,actor_issuer,request_key),
      ${source}
    );
    CREATE INDEX p1_trial_actions_latest ON p1_trial_actions(project_id,employee_id,proposal_id,version,action,seq);
    CREATE TABLE p1_trial_inputs (
      run_id TEXT NOT NULL REFERENCES p1_trial_runs(id), position INTEGER NOT NULL,
      goal_hash TEXT NOT NULL, practice_hash TEXT NOT NULL, family_hash TEXT NOT NULL, kind TEXT NOT NULL,
      expected INTEGER NOT NULL CHECK(expected IN (0,1)), input_json TEXT NOT NULL,
      PRIMARY KEY(run_id,position), UNIQUE(run_id,goal_hash), UNIQUE(run_id,family_hash)
    );
    CREATE INDEX p1_trial_previous_goals ON p1_trial_inputs(goal_hash);
    CREATE INDEX p1_trial_previous_practice ON p1_trial_inputs(practice_hash);
    CREATE INDEX p1_trial_previous_families ON p1_trial_inputs(family_hash);
    CREATE TABLE p1_trial_leases (
      run_id TEXT NOT NULL REFERENCES p1_trial_runs(id), arm TEXT NOT NULL,
      sandbox_id TEXT NOT NULL UNIQUE, remote_ref TEXT NOT NULL UNIQUE,
      provider_hash TEXT NOT NULL, acquired_at TEXT NOT NULL, ready_at TEXT,
      verify_after TEXT, last_check_at TEXT, released_at TEXT,
      PRIMARY KEY(run_id,arm)
    );
    CREATE INDEX p1_trial_cleanup ON p1_trial_leases(released_at) WHERE released_at IS NULL;
    CREATE TABLE p1_trial_receipts (
      run_id TEXT NOT NULL, arm TEXT NOT NULL, repetition INTEGER NOT NULL,
      at TEXT NOT NULL, elapsed_ms INTEGER NOT NULL, receipt_json TEXT NOT NULL,
      PRIMARY KEY(run_id,arm,repetition),
      FOREIGN KEY(run_id,arm) REFERENCES p1_trial_leases(run_id,arm)
    );
  `);
}
