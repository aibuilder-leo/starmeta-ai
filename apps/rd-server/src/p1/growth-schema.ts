import type { Db } from '../db';

/** v13 检索前置条件（不含来源可信部分）。v15 在此基础上追加复盘来源。 */
export const ELIGIBLE_BASE = `m.state='active' AND m.purge_pending=0 AND m.origin_project_id IS NOT NULL
  AND (m.scope='employee' OR (m.scope='project' AND m.scope_ref=m.origin_project_id))`;

/** v13 的来源可信条件：手写，或存在审阅来源。 */
export const TRUSTED_SOURCE_V13 = `(m.source_kind='manual' OR EXISTS(SELECT 1 FROM memory_sources s WHERE s.memory_id=m.id AND s.project_id=m.origin_project_id))`;

const ELIGIBLE_V13 = `${ELIGIBLE_BASE}
  AND ${TRUSTED_SOURCE_V13}`;

// FTS5 unicode61 indexes paths and terms. The separate Han column gives CJK phrases two-character search terms.
/** FTS 索引行的 SQL。v13 与 v15 复用同一段，只是 `eligible` 的来源条件不同。 */
export function indexRowsSql(eligible: string, predicate: string): string {
  return indexRowsBody(eligible, predicate);
}

function indexRows(predicate: string): string {
  return indexRowsBody(ELIGIBLE_V13, predicate);
}

function indexRowsBody(eligible: string, predicate: string): string {
  const han = (index: string) => `unicode(substr(m.text,${index},1)) BETWEEN 13312 AND 19903
    OR unicode(substr(m.text,${index},1)) BETWEEN 19968 AND 40959
    OR unicode(substr(m.text,${index},1)) BETWEEN 63744 AND 64255
    OR unicode(substr(m.text,${index},1)) BETWEEN 131072 AND 205743`;
  return `
    INSERT INTO p1_memory_search(memory_id, body, han, paths)
    SELECT m.id,m.text,
      COALESCE((
        WITH RECURSIVE chars(i) AS (
          SELECT 1 WHERE length(m.text)>1 UNION ALL SELECT i+1 FROM chars WHERE i+1<length(m.text)
        )
        SELECT group_concat(substr(m.text,i,2),' ') FROM chars WHERE (${han('i')}) AND (${han('i+1')})
      ),''),
      COALESCE((
        SELECT group_concat(c.path,' ') FROM memory_sources s
        JOIN p1_delivery_comments c ON c.review_id=s.review_id AND c.task_id=s.source_task_id
          AND c.project_id=s.project_id AND c.delivery_version=s.delivery_version
        WHERE s.memory_id=m.id
      ),'')
    FROM memories m WHERE ${eligible} AND (${predicate});
  `;
}

/** A fragment of v13. The batch runner owns the transaction and records the version. */
export function migrateP1Growth(db: Db): void {
  if (!db.raw.isTransaction) throw new Error('Growth migration requires the v13 batch transaction');
  db.exec(`
    ALTER TABLE memories ADD COLUMN origin_project_id TEXT REFERENCES projects(id);
    UPDATE memories SET origin_project_id=scope_ref WHERE scope='project' AND EXISTS(
      SELECT 1 FROM projects p WHERE p.id=memories.scope_ref
    );
    UPDATE memories SET origin_project_id=(
      SELECT t.project_id FROM tasks t JOIN projects p ON p.id=t.project_id
      WHERE t.id=memories.source_session_id AND t.employee_id=memories.scope_ref
    ) WHERE scope='employee';

    CREATE TABLE memory_sources (
      memory_id TEXT PRIMARY KEY REFERENCES memories(id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      source_task_id TEXT NOT NULL REFERENCES tasks(id),
      delivery_version INTEGER NOT NULL CHECK(delivery_version>0),
      review_id TEXT NOT NULL REFERENCES reviews(id),
      source_event_id TEXT NOT NULL REFERENCES p1_domain_events(event_id),
      source_kind TEXT NOT NULL CHECK(source_kind IN ('delivery.accepted','delivery.rejected')),
      source_comment_ids_json TEXT NOT NULL,
      evidence_ids_json TEXT NOT NULL,
      UNIQUE(source_task_id,delivery_version,review_id,source_kind)
    );
    CREATE TABLE p1_growth_consumed (
      event_id TEXT NOT NULL REFERENCES p1_domain_events(event_id),
      consumer TEXT NOT NULL,
      memory_id TEXT REFERENCES memories(id),
      outcome TEXT NOT NULL CHECK(outcome IN ('processed','legacy_link_required','invalid')),
      PRIMARY KEY(event_id,consumer)
    );
    CREATE TABLE p1_growth_freezes (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id),
      project_id TEXT NOT NULL REFERENCES projects(id),
      root_task_id TEXT NOT NULL REFERENCES tasks(id)
    );
    CREATE TABLE memory_recurrences (
      project_id TEXT NOT NULL REFERENCES projects(id),
      memory_id TEXT NOT NULL,
      memory_revision INTEGER NOT NULL,
      root_task_id TEXT NOT NULL REFERENCES tasks(id),
      review_id TEXT NOT NULL REFERENCES reviews(id),
      actor_user_id TEXT NOT NULL REFERENCES auth_users(id),
      FOREIGN KEY(memory_id,memory_revision) REFERENCES memory_revisions(memory_id,revision),
      PRIMARY KEY(project_id,memory_id,memory_revision,root_task_id,review_id)
    );
    CREATE TABLE memory_proposals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      memory_id TEXT NOT NULL,
      memory_revision INTEGER NOT NULL,
      source_task_id TEXT NOT NULL REFERENCES tasks(id),
      delivery_version INTEGER,
      provider TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      commit_sha TEXT,
      patch_digest TEXT,
      preview_ref TEXT,
      state TEXT NOT NULL CHECK(state IN ('generating','awaiting_review','rejected','publishing','published','needs_review','reconciliation_needed')),
      version INTEGER NOT NULL,
      proposal_version INTEGER NOT NULL,
      requested_by TEXT NOT NULL REFERENCES auth_users(id),
      requested_issuer TEXT NOT NULL,
      decision_by TEXT REFERENCES auth_users(id),
      approved_by TEXT REFERENCES auth_users(id),
      approved_issuer TEXT,
      approval_id TEXT,
      prepare_operation_id TEXT NOT NULL UNIQUE,
      publish_operation_id TEXT UNIQUE,
      external_ref TEXT,
      reason_code TEXT,
      request_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      decision_key TEXT,
      decision_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(approved_by IS NULL OR approved_by<>requested_by),
      UNIQUE(project_id,memory_id,requested_by,request_key),
      FOREIGN KEY(memory_id,memory_revision) REFERENCES memory_revisions(memory_id,revision)
    );
    CREATE UNIQUE INDEX p1_growth_active_proposal ON memory_proposals(project_id,memory_id,memory_revision,base_sha)
      WHERE state IN ('generating','awaiting_review','publishing','reconciliation_needed');
    CREATE TABLE p1_memory_proposal_operations (
      operation_id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL REFERENCES memory_proposals(id),
      command_json TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','accepted','running','succeeded','failed','unknown')),
      receipt_json TEXT,
      last_attempt_at TEXT,
      UNIQUE(proposal_id,operation_id)
    );
    CREATE INDEX p1_memory_proposal_pending ON p1_memory_proposal_operations(state,last_attempt_at,operation_id);
    CREATE TABLE p1_growth_activity (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      employee_id TEXT REFERENCES employees(id),
      memory_id TEXT NOT NULL REFERENCES memories(id),
      revision INTEGER NOT NULL,
      task_id TEXT REFERENCES tasks(id),
      kind TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX p1_growth_activity_cursor ON p1_growth_activity(project_id,employee_id,at,id);
    CREATE VIRTUAL TABLE p1_memory_search USING fts5(memory_id UNINDEXED,body,han,paths,tokenize='unicode61');
    INSERT INTO p1_memory_search(p1_memory_search,rank) VALUES ('secure-delete',1);
    ${indexRows('1')}
    CREATE TRIGGER p1_growth_index_insert AFTER INSERT ON memories BEGIN
      ${indexRows('m.id=NEW.id')}
    END;
    CREATE TRIGGER p1_growth_index_update AFTER UPDATE OF origin_project_id,state,text,scope,scope_ref,purge_pending ON memories BEGIN
      DELETE FROM p1_memory_search WHERE memory_id=OLD.id;
      ${indexRows('m.id=NEW.id')}
    END;
    CREATE TRIGGER p1_growth_index_delete AFTER DELETE ON memories BEGIN
      DELETE FROM p1_memory_search WHERE memory_id=OLD.id;
    END;
    CREATE TRIGGER p1_growth_index_source AFTER INSERT ON memory_sources BEGIN
      DELETE FROM p1_memory_search WHERE memory_id=NEW.memory_id;
      ${indexRows('m.id=NEW.memory_id')}
    END;
  `);
}
