import type { Db } from '../db';
import { ELIGIBLE_BASE, indexRowsSql } from './growth-schema';
import { TRUSTED_MEMORY_SOURCE } from './growth-support';

/** v15 的检索前置条件：在 v13 的基础上追加复盘来源。 */
const ELIGIBLE_V15 = `${ELIGIBLE_BASE}
  AND ${TRUSTED_MEMORY_SOURCE}`;

/**
 * A 片段：v15 两张复盘表，以及用新来源条件重建的 FTS 触发器。
 * 旧批次 v13 的迁移代码不改；这里只重建触发器，不回填数据（新表为空）。
 */
export function migrateP1Retrospective(db: Db): void {
  if (!db.raw.isTransaction) throw new Error('Retrospective migration requires the v15 batch transaction');
  db.exec(`
    CREATE TABLE p1_retrospectives (
      event_id TEXT PRIMARY KEY REFERENCES p1_domain_events(event_id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL REFERENCES tasks(id),
      delivery_version INTEGER NOT NULL CHECK (delivery_version > 0),
      review_id TEXT NOT NULL REFERENCES reviews(id),
      decision TEXT NOT NULL CHECK (decision IN ('accept','reject')),
      state TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed','skipped')),
      reason_code TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      lease_until TEXT,
      next_attempt_at TEXT,
      input_hash TEXT,
      memory_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (task_id, delivery_version, review_id)
    );
    CREATE INDEX p1_retrospectives_pending ON p1_retrospectives(state, next_attempt_at);

    CREATE TABLE p1_retrospective_sources (
      memory_id TEXT PRIMARY KEY REFERENCES memories(id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      source_task_id TEXT NOT NULL REFERENCES tasks(id),
      delivery_version INTEGER NOT NULL CHECK (delivery_version > 0),
      review_id TEXT NOT NULL REFERENCES reviews(id),
      source_event_id TEXT NOT NULL REFERENCES p1_retrospectives(event_id)
    );

    DROP TRIGGER p1_growth_index_insert;
    DROP TRIGGER p1_growth_index_update;
    DROP TRIGGER p1_growth_index_delete;
    DROP TRIGGER p1_growth_index_source;

    CREATE TRIGGER p1_growth_index_insert AFTER INSERT ON memories BEGIN
      ${indexRowsSql(ELIGIBLE_V15, 'm.id=NEW.id')}
    END;
    CREATE TRIGGER p1_growth_index_update AFTER UPDATE OF origin_project_id,state,text,scope,scope_ref,purge_pending ON memories BEGIN
      DELETE FROM p1_memory_search WHERE memory_id=OLD.id;
      ${indexRowsSql(ELIGIBLE_V15, 'm.id=NEW.id')}
    END;
    CREATE TRIGGER p1_growth_index_delete AFTER DELETE ON memories BEGIN
      DELETE FROM p1_memory_search WHERE memory_id=OLD.id;
    END;
    CREATE TRIGGER p1_growth_index_source AFTER INSERT ON memory_sources BEGIN
      DELETE FROM p1_memory_search WHERE memory_id=NEW.memory_id;
      ${indexRowsSql(ELIGIBLE_V15, 'm.id=NEW.memory_id')}
    END;
    CREATE TRIGGER p1_growth_index_retrospective_source AFTER INSERT ON p1_retrospective_sources BEGIN
      DELETE FROM p1_memory_search WHERE memory_id=NEW.memory_id;
      ${indexRowsSql(ELIGIBLE_V15, 'm.id=NEW.memory_id')}
    END;
  `);
}

/**
 * 任务级学习（T5）：每条复盘经验的类别、证据、对未来的帮助与冲突。
 * 帮助评分低于阈值的只记录（noted），不生成记忆；达到阈值的生成待确认记忆（remembered），
 * 与已有记忆矛盾的标为 pending_conflict，由人决定用新的还是保留原来的。
 */
export function migrateP1TaskLearnings(db: Db): void {
  if (!db.raw.isTransaction) throw new Error('Task learning migration requires the v16 batch transaction');
  db.exec(`
    CREATE TABLE p1_task_learnings (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES p1_retrospectives(event_id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL REFERENCES tasks(id),
      employee_id TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('rule','coding','description')),
      text TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      future_score REAL NOT NULL CHECK (future_score >= 0 AND future_score <= 1),
      future_why TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('noted','remembered','pending_conflict')),
      memory_id TEXT REFERENCES memories(id),
      conflict_memory_id TEXT REFERENCES memories(id),
      created_at TEXT NOT NULL
    );
    CREATE INDEX p1_task_learnings_employee ON p1_task_learnings(employee_id, created_at);
  `);
}

/** v18: keep delivery lineage intact, but allow a failed Run to be the source instead of a review. */
export function migrateP1FailureRetrospectives(db: Db): void {
  if (!db.raw.isTransaction) throw new Error('Failure retrospective migration requires the v18 batch transaction');
  const triggers = db.all<{ name: string; sql: string }>(`SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN
    ('p1_growth_index_insert','p1_growth_index_update','p1_growth_index_delete','p1_growth_index_source','p1_growth_index_retrospective_source')`);
  for (const trigger of triggers) db.exec(`DROP TRIGGER ${trigger.name}`);
  db.exec(`
    ALTER TABLE p1_task_learnings RENAME TO p1_task_learnings_v16;
    ALTER TABLE p1_retrospective_sources RENAME TO p1_retrospective_sources_v15;
    ALTER TABLE p1_retrospectives RENAME TO p1_retrospectives_v15;
    CREATE TABLE p1_retrospectives (
      event_id TEXT PRIMARY KEY REFERENCES p1_domain_events(event_id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL REFERENCES tasks(id),
      delivery_version INTEGER CHECK (delivery_version > 0),
      review_id TEXT REFERENCES reviews(id),
      decision TEXT NOT NULL CHECK (decision IN ('accept','reject','failure')),
      state TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed','skipped')),
      reason_code TEXT, attempts INTEGER NOT NULL DEFAULT 0, lease_until TEXT, next_attempt_at TEXT,
      input_hash TEXT, memory_ids_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      run_id TEXT REFERENCES runs(id), analysis_json TEXT,
      CHECK ((decision='failure' AND run_id IS NOT NULL AND delivery_version IS NULL AND review_id IS NULL)
        OR (decision IN ('accept','reject') AND run_id IS NULL AND delivery_version IS NOT NULL AND review_id IS NOT NULL)),
      UNIQUE (task_id, delivery_version, review_id), UNIQUE (task_id, run_id)
    );
    CREATE TABLE p1_retrospective_sources (
      memory_id TEXT PRIMARY KEY REFERENCES memories(id), project_id TEXT NOT NULL REFERENCES projects(id),
      source_task_id TEXT NOT NULL REFERENCES tasks(id), delivery_version INTEGER CHECK (delivery_version > 0),
      review_id TEXT REFERENCES reviews(id), source_event_id TEXT NOT NULL REFERENCES p1_retrospectives(event_id),
      CHECK ((delivery_version IS NULL AND review_id IS NULL) OR (delivery_version IS NOT NULL AND review_id IS NOT NULL))
    );
    CREATE TABLE p1_task_learnings (
      id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES p1_retrospectives(event_id),
      project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT NOT NULL REFERENCES tasks(id), employee_id TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('rule','coding','description','execution')),
      text TEXT NOT NULL, evidence_json TEXT NOT NULL, future_score REAL NOT NULL CHECK (future_score >= 0 AND future_score <= 1),
      future_why TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('noted','remembered','pending_conflict')),
      memory_id TEXT REFERENCES memories(id), conflict_memory_id TEXT REFERENCES memories(id), created_at TEXT NOT NULL,
      confidence REAL CHECK (confidence >= 0 AND confidence <= 1),
      basis TEXT CHECK (basis IN ('observed_ineffective','supported_prevention')),
      CHECK ((confidence IS NULL AND basis IS NULL) OR (confidence IS NOT NULL AND basis IS NOT NULL))
    );
    INSERT INTO p1_retrospectives(event_id,project_id,task_id,delivery_version,review_id,decision,state,reason_code,attempts,
      lease_until,next_attempt_at,input_hash,memory_ids_json,created_at,updated_at)
      SELECT event_id,project_id,task_id,delivery_version,review_id,decision,state,reason_code,attempts,
      lease_until,next_attempt_at,input_hash,memory_ids_json,created_at,updated_at FROM p1_retrospectives_v15;
    INSERT INTO p1_retrospective_sources SELECT * FROM p1_retrospective_sources_v15;
    INSERT INTO p1_task_learnings(id,event_id,project_id,task_id,employee_id,category,text,evidence_json,future_score,future_why,
      state,memory_id,conflict_memory_id,created_at) SELECT id,event_id,project_id,task_id,employee_id,category,text,evidence_json,future_score,future_why,
      state,memory_id,conflict_memory_id,created_at FROM p1_task_learnings_v16;
    DROP TABLE p1_task_learnings_v16;
    DROP TABLE p1_retrospective_sources_v15;
    DROP TABLE p1_retrospectives_v15;
    CREATE INDEX p1_retrospectives_pending ON p1_retrospectives(state,next_attempt_at);
    CREATE INDEX p1_task_learnings_employee ON p1_task_learnings(employee_id,created_at);
  `);
  for (const trigger of triggers) db.exec(trigger.sql);
}
