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
