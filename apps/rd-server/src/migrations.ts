import type { Db } from './db';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { snapshotDatabases } from './backup';

/** Forward-only additions for the RD configuration/report contract; legacy rows remain coding tasks. */
export function migrateRdConfiguration(db: Db): void {
  const columns: Record<string, Record<string, string>> = {
    employees: { request_id: 'TEXT', request_hash: 'TEXT' },
    employee_revisions: { bundle_path: 'TEXT', manifest_json: 'TEXT' },
    projects: { version: 'INTEGER NOT NULL DEFAULT 1', commands_json: "TEXT NOT NULL DEFAULT '[]'", settings_json: "TEXT NOT NULL DEFAULT '{}'" },
    tasks: {
      task_kind: "TEXT NOT NULL DEFAULT 'coding'", request_id: 'TEXT', request_hash: 'TEXT',
      project_snapshot_json: 'TEXT', runtime_binding_json: 'TEXT', failure_json: 'TEXT', analysis_mode: 'TEXT',
      checkpoint: "TEXT NOT NULL DEFAULT 'understand'",
    },
    artifacts: { delivery_version: 'INTEGER NOT NULL DEFAULT 0', base_sha: 'TEXT', data_json: 'TEXT' },
    plan_versions: { acceptance_checks_json: "TEXT NOT NULL DEFAULT '[]'" },
  };
  db.tx(() => {
    const legacy = !db.get('SELECT version FROM schema_migrations WHERE version = 2');
    for (const [table, definitions] of Object.entries(columns)) {
      const existing = new Set(db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name));
      for (const [name, definition] of Object.entries(definitions)) {
        if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
      }
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS employees_request_id ON employees(request_id) WHERE request_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS tasks_request_id ON tasks(request_id) WHERE request_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS task_inputs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_inputs_task ON task_inputs(task_id, id);
      CREATE TABLE IF NOT EXISTS runtime_receipts (
        attempt_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO schema_migrations(version) VALUES (2);
    `);
    if (legacy) {
      for (const project of db.all<{ id: string; test_commands_json: string }>('SELECT id,test_commands_json FROM projects')) {
        const commands = (JSON.parse(project.test_commands_json) as string[]).map((command, index) => ({ id: `test-${index + 1}`, kind: 'test', command, cwd: '.', required: true, timeoutMs: 30000, resultFormat: 'starmate' }));
        db.run('UPDATE projects SET commands_json = ? WHERE id = ?', JSON.stringify(commands), project.id);
      }
      db.exec(`UPDATE tasks SET checkpoint = CASE WHEN state = 'verifying' THEN 'verify' WHEN plan_version_id IS NOT NULL AND workspace_path IS NOT NULL THEN 'execute' WHEN state = 'running' THEN 'prepare' ELSE 'understand' END;
        UPDATE employees SET state = 'needs_setup' WHERE state = 'ready' AND NOT EXISTS (SELECT 1 FROM employee_revisions r WHERE r.id = employees.active_revision_id AND r.bundle_path IS NOT NULL);`);
    }
  });
}

export function migrateV2Sessions(db: Db): void {
  if (db.get('SELECT version FROM schema_migrations WHERE version = 3')) return;
  const database = db.all<{ name: string; file: string }>('PRAGMA database_list').find((entry) => entry.name === 'main')?.file;
  if (database && (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n || db.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees')!.n)) {
    const backups = join(dirname(database), 'backups');
    mkdirSync(backups, { recursive: true });
    const target = join(backups, `pre-v3-${Date.now()}.sqlite`);
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  }
  const columns: Record<string, Record<string, string>> = {
    tasks: {
      parent_task_id: 'TEXT', root_task_id: 'TEXT', child_key: 'TEXT', child_scope_json: 'TEXT',
      source_kind: "TEXT NOT NULL DEFAULT 'web'", source_ref_json: "TEXT NOT NULL DEFAULT '{}'",
      inbound_event_id: 'TEXT', trigger_id: 'TEXT', trial: 'INTEGER NOT NULL DEFAULT 0',
      runner_pref: "TEXT NOT NULL DEFAULT 'auto'", autonomy_policy: "TEXT NOT NULL DEFAULT 'v1_confirm'",
      memory_set_hash: 'TEXT', skill_set_hash: 'TEXT',
    },
    plan_versions: { authorization_json: 'TEXT', extras_json: "TEXT NOT NULL DEFAULT '{}'" },
    employees: { default_runner: "TEXT NOT NULL DEFAULT 'auto'", bio: "TEXT NOT NULL DEFAULT ''", color: 'TEXT' },
  };
  db.tx(() => {
    for (const [table, definitions] of Object.entries(columns)) {
      const existing = new Set(db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name));
      for (const [name, definition] of Object.entries(definitions)) {
        if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
      }
    }
    db.exec(`
      CREATE TABLE employee_projects (employee_id TEXT NOT NULL, project_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(employee_id, project_id));
      INSERT INTO employee_projects(employee_id, project_id, created_at) SELECT id, project_id, created_at FROM employees WHERE project_id IS NOT NULL;
      CREATE TABLE gates (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, rule_id TEXT NOT NULL, epoch INTEGER NOT NULL,
        plan_hash TEXT NOT NULL, action_digest TEXT NOT NULL, action_json TEXT NOT NULL, summary_json TEXT NOT NULL,
        state TEXT NOT NULL, decision_note TEXT, decided_by TEXT, decided_via TEXT, created_at TEXT NOT NULL, decided_at TEXT,
        UNIQUE(session_id, epoch, action_digest)
      );
      CREATE INDEX gates_session_state ON gates(session_id, state);
      CREATE TABLE checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, run_id TEXT NOT NULL,
        epoch INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, head_sha TEXT,
        workspace_digest TEXT NOT NULL, plan_hash TEXT NOT NULL, stage_index INTEGER NOT NULL,
        created_at TEXT NOT NULL, UNIQUE(session_id, seq)
      );
      INSERT INTO schema_migrations(version) VALUES (3);
    `);
  });
}

export function migrateV3Triggers(db: Db): void {
  if (db.get('SELECT version FROM schema_migrations WHERE version = 4')) return;
  const database = db.all<{ name: string; file: string }>('PRAGMA database_list').find((entry) => entry.name === 'main')?.file;
  if (database && (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n || db.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees')!.n)) {
    const backups = join(dirname(database), 'backups');
    mkdirSync(backups, { recursive: true });
    const target = join(backups, `pre-v4-${Date.now()}.sqlite`);
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  }
  db.tx(() => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN read_only_reason TEXT;
      ALTER TABLE task_answers ADD COLUMN assumed INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE inbound_events (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE, occurred_at TEXT NOT NULL,
        received_at TEXT NOT NULL, actor_json TEXT NOT NULL, text_digest TEXT NOT NULL, refs_json TEXT NOT NULL,
        project_hint TEXT, employee_hint TEXT, trigger_id TEXT, outcome TEXT, session_id TEXT, reason TEXT
      );
      CREATE TABLE triggers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, spec_json TEXT NOT NULL, task_kind TEXT NOT NULL,
        employee_id TEXT NOT NULL, project_id TEXT NOT NULL, goal_template TEXT NOT NULL, runner_pref TEXT NOT NULL,
        budget_json TEXT NOT NULL, daily_limit INTEGER NOT NULL, max_concurrency INTEGER NOT NULL,
        consecutive_failure_limit INTEGER NOT NULL, state TEXT NOT NULL, state_reason TEXT, next_run_at TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0, api_token_hash TEXT, approved_version INTEGER,
        version INTEGER NOT NULL DEFAULT 1, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE trigger_runs (
        id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL, inbound_event_id TEXT NOT NULL, slot_key TEXT,
        session_id TEXT, outcome TEXT NOT NULL CHECK(outcome IN ('created','appended','reworked','skipped_limit',
          'skipped_concurrency','skipped_dedupe','skipped_disabled','skipped_killswitch')),
        trial INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL, UNIQUE(trigger_id, inbound_event_id)
      );
      CREATE INDEX trigger_runs_trigger_at ON trigger_runs(trigger_id, at);
      CREATE INDEX tasks_trigger_state ON tasks(trigger_id, state);
      CREATE TABLE trigger_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, trigger_id TEXT NOT NULL, type TEXT NOT NULL,
        payload_json TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE INDEX trigger_events_trigger ON trigger_events(trigger_id, id);
      CREATE TABLE outbox (
        id TEXT PRIMARY KEY, channel TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL,
        target_json TEXT NOT NULL, payload_json TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT,
        last_error TEXT, external_ref TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX outbox_due ON outbox(state, next_attempt_at);
      INSERT INTO schema_migrations(version) VALUES (4);
    `);
  });
}

export function migrateV4Runners(db: Db): void {
  if (db.get('SELECT version FROM schema_migrations WHERE version = 5')) return;
  const database = db.all<{ name: string; file: string }>('PRAGMA database_list').find((entry) => entry.name === 'main')?.file;
  if (database && (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n || db.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees')!.n)) {
    const backups = join(dirname(database), 'backups');
    mkdirSync(backups, { recursive: true });
    const target = join(backups, `pre-v5-${Date.now()}.sqlite`);
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  }
  db.tx(() => {
    db.exec(`
      ALTER TABLE attempts ADD COLUMN runner_id TEXT;
      ALTER TABLE tasks ADD COLUMN queue_reason TEXT;
      ALTER TABLE tasks ADD COLUMN selected_runner TEXT;
      ALTER TABLE tasks ADD COLUMN resume_node TEXT;
      CREATE TABLE execution_handles (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        runner_id TEXT NOT NULL, runner_kind TEXT NOT NULL, epoch INTEGER NOT NULL, submission_id TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL, remote_ref TEXT, lease_until TEXT, cursor INTEGER NOT NULL DEFAULT 0,
        result_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX execution_handles_session ON execution_handles(session_id, created_at);
      CREATE INDEX execution_handles_state ON execution_handles(state, lease_until);
      CREATE TABLE execution_requests (
        handle_id TEXT PRIMARY KEY, spec_json TEXT NOT NULL, input_json TEXT NOT NULL,
        source_bundle_path TEXT NOT NULL, source_head TEXT NOT NULL
      );
      INSERT INTO schema_migrations(version) VALUES (5);
    `);
  });
}

export function migrateV5Knowledge(db: Db): void {
  if (db.get('SELECT version FROM schema_migrations WHERE version = 6')) return;
  const database = db.all<{ name: string; file: string }>('PRAGMA database_list').find((entry) => entry.name === 'main')?.file;
  if (database && (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n || db.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees')!.n)) {
    const backups = join(dirname(database), 'backups');
    mkdirSync(backups, { recursive: true });
    const target = join(backups, `pre-v6-${Date.now()}.sqlite`);
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  }
  db.tx(() => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN memory_set_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE tasks ADD COLUMN skill_set_json TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE execution_requests ADD COLUMN input_redacted INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_ref TEXT, text TEXT NOT NULL, state TEXT NOT NULL,
        revision INTEGER NOT NULL, version INTEGER NOT NULL, source_kind TEXT NOT NULL, source_session_id TEXT,
        source_quote TEXT, use_count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT, purge_pending INTEGER NOT NULL DEFAULT 0,
        request_id TEXT UNIQUE, request_hash TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE memory_revisions (
        memory_id TEXT NOT NULL, revision INTEGER NOT NULL, text TEXT NOT NULL, scope TEXT NOT NULL, scope_ref TEXT,
        reason TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(memory_id, revision)
      );
      CREATE TABLE memory_uses (
        memory_id TEXT NOT NULL, revision INTEGER NOT NULL, session_id TEXT NOT NULL, at TEXT NOT NULL,
        UNIQUE(memory_id, session_id)
      );
      CREATE TABLE memory_remember_calls (
        request_key TEXT PRIMARY KEY, run_id TEXT NOT NULL, memory_id TEXT NOT NULL
      );
      CREATE TABLE memory_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT NOT NULL, event TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE skill_installs (
        id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version TEXT NOT NULL, content_hash TEXT NOT NULL,
        scope TEXT NOT NULL, scope_ref TEXT, source TEXT NOT NULL, state TEXT NOT NULL, installed_at TEXT NOT NULL,
        removed_at TEXT, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL
      );
      CREATE TABLE local_skills (
        id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
        category TEXT NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL, source_session_id TEXT NOT NULL,
        state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version_no INTEGER NOT NULL
      );
      INSERT INTO schema_migrations(version) VALUES (6);
    `);
  });
}

export function migrateV6KnowledgeSnapshots(db: Db): void {
  if (db.get('SELECT version FROM schema_migrations WHERE version = 7')) return;
  const database = db.all<{ name: string; file: string }>('PRAGMA database_list').find((entry) => entry.name === 'main')?.file;
  if (database && (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n || db.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees')!.n)) {
    const backups = join(dirname(database), 'backups');
    mkdirSync(backups, { recursive: true });
    const target = join(backups, `pre-v7-${Date.now()}.sqlite`);
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  }
  db.tx(() => {
    db.exec(`
      CREATE TABLE knowledge_snapshots (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL,
        snapshot_json TEXT NOT NULL, snapshot_hash TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX knowledge_snapshots_project ON knowledge_snapshots(project_id, created_at);
      INSERT INTO schema_migrations(version) VALUES (7);
    `);
  });
}

/**
 * v8 常驻研发员工：工作项、员工职责与值守增列，工位/沙箱/输出/系统/发布/观察/团队/评论新表。
 * 只增列和新表，不改已有列的含义；旧 `task_kind='review'` 的行回填为 `work_kind='review'`，其余为 `code`。
 */
export function migrateV7Resident(db: Db): void {
  if (db.get('SELECT version FROM schema_migrations WHERE version = 8')) return;
  const database = db.all<{ name: string; file: string }>('PRAGMA database_list').find((entry) => entry.name === 'main')?.file;
  if (database && (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n || db.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees')!.n)) {
    const backups = join(dirname(database), 'backups');
    mkdirSync(backups, { recursive: true });
    const target = join(backups, `pre-v8-${Date.now()}.sqlite`);
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  }
  db.tx(() => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN work_kind TEXT NOT NULL DEFAULT 'code';
      ALTER TABLE tasks ADD COLUMN target_json TEXT;
      ALTER TABLE tasks ADD COLUMN derived_from TEXT;
      ALTER TABLE employees ADD COLUMN responsibility TEXT NOT NULL DEFAULT '';
      ALTER TABLE employees ADD COLUMN skills_json TEXT NOT NULL DEFAULT '["code","review"]';
      ALTER TABLE triggers ADD COLUMN work_kind TEXT;
      ALTER TABLE triggers ADD COLUMN mode TEXT NOT NULL DEFAULT 'act';
      ALTER TABLE triggers ADD COLUMN duty INTEGER NOT NULL DEFAULT 1;
      UPDATE tasks SET work_kind = CASE WHEN task_kind = 'review' THEN 'review' ELSE 'code' END;
      CREATE TABLE workstations (
        employee_id TEXT PRIMARY KEY, provider TEXT NOT NULL, remote_ref TEXT NOT NULL, state TEXT NOT NULL,
        spec_json TEXT NOT NULL DEFAULT '{}', last_seen_at TEXT, failure_code TEXT, version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE sandboxes (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, employee_id TEXT NOT NULL, purpose TEXT NOT NULL,
        provider TEXT NOT NULL, remote_ref TEXT, state TEXT NOT NULL, image_ref TEXT, base_sha TEXT,
        created_at TEXT NOT NULL, released_at TEXT, output_bytes INTEGER NOT NULL DEFAULT 0,
        output_truncated INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE sandbox_output (
        sandbox_id TEXT NOT NULL, seq INTEGER NOT NULL, stream TEXT NOT NULL, text TEXT NOT NULL,
        at TEXT NOT NULL, PRIMARY KEY(sandbox_id, seq)
      );
      CREATE TABLE project_systems (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL,
        environment TEXT NOT NULL, account_label TEXT NOT NULL, how_to TEXT NOT NULL,
        read_only_confirmed INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE system_logins (
        system_id TEXT NOT NULL, employee_id TEXT NOT NULL, state TEXT NOT NULL, checked_at TEXT NOT NULL,
        PRIMARY KEY(system_id, employee_id)
      );
      CREATE TABLE deploy_targets (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, class TEXT NOT NULL,
        trigger_json TEXT NOT NULL, watch_json TEXT NOT NULL, auto_approve INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1, UNIQUE(project_id, name)
      );
      CREATE TABLE observations (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, system_id TEXT NOT NULL, url TEXT NOT NULL,
        captured_at TEXT NOT NULL, screenshot_artifact_id TEXT, text_digest TEXT NOT NULL, text_bytes INTEGER NOT NULL,
        text_path TEXT NOT NULL
      );
      CREATE TABLE releases (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, target_id TEXT NOT NULL, sha TEXT NOT NULL,
        op_key TEXT NOT NULL UNIQUE, state TEXT NOT NULL, pipeline_id TEXT, observed_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE team_members (
        root_task_id TEXT NOT NULL, employee_id TEXT NOT NULL, role TEXT NOT NULL, member_task_id TEXT,
        state TEXT NOT NULL, joined_at TEXT NOT NULL, left_at TEXT,
        PRIMARY KEY(root_task_id, employee_id)
      );
      CREATE TABLE team_tasks (
        id TEXT PRIMARY KEY, root_task_id TEXT NOT NULL, key TEXT NOT NULL, subject TEXT NOT NULL,
        description TEXT NOT NULL, owner_employee_id TEXT, state TEXT NOT NULL,
        blocked_by_json TEXT NOT NULL DEFAULT '[]', write_scopes_json TEXT NOT NULL DEFAULT '[]',
        kind TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        UNIQUE(root_task_id, key)
      );
      CREATE TABLE team_handoffs (
        id TEXT PRIMARY KEY, root_task_id TEXT NOT NULL, from_employee_id TEXT NOT NULL,
        to_employee_id TEXT NOT NULL, text TEXT NOT NULL, ref TEXT, at TEXT NOT NULL
      );
      CREATE TABLE mr_comments (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, delivery_version INTEGER NOT NULL,
        finding_key TEXT NOT NULL, remote_note_id TEXT NOT NULL,
        UNIQUE(task_id, delivery_version, finding_key)
      );
      CREATE INDEX sandboxes_task_created ON sandboxes(task_id, created_at);
      CREATE INDEX sandboxes_state_created ON sandboxes(state, created_at);
      CREATE INDEX project_systems_project_created ON project_systems(project_id, created_at);
      CREATE INDEX observations_task_captured ON observations(task_id, captured_at);
      CREATE INDEX releases_task_created ON releases(task_id, created_at);
      CREATE INDEX team_handoffs_root_at ON team_handoffs(root_task_id, at);
      INSERT INTO schema_migrations(version) VALUES (8);
    `);
  });
}


/**
 * v9 值守（S2–S3）：`trigger_runs.outcome` 增加“触发前检查”的跳过原因
 * （员工离线 / 员工同时进行上限 / 错过的定时 / 同一事由已有提案）。
 * SQLite 不能直接改 CHECK 约束，按“建新表 → 复制 → 改名”重建；只增语义，不改已有行。
 */
export function migrateV8Duties(db: Db): void {
  if (db.get('SELECT version FROM schema_migrations WHERE version = 9')) return;
  const database = db.all<{ name: string; file: string }>('PRAGMA database_list').find((entry) => entry.name === 'main')?.file;
  if (database && (db.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n || db.get<{ n: number }>('SELECT COUNT(*) AS n FROM employees')!.n)) {
    const backups = join(dirname(database), 'backups');
    mkdirSync(backups, { recursive: true });
    const target = join(backups, `pre-v9-${Date.now()}.sqlite`);
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  }
  db.tx(() => {
    db.exec(`
      CREATE TABLE trigger_runs_next (
        id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL, inbound_event_id TEXT NOT NULL, slot_key TEXT,
        session_id TEXT, outcome TEXT NOT NULL CHECK(outcome IN ('created','appended','reworked','skipped_limit',
          'skipped_concurrency','skipped_dedupe','skipped_disabled','skipped_killswitch','skipped_employee_offline',
          'skipped_employee_limit','skipped_missed','skipped_proposal_duplicate')),
        trial INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL, UNIQUE(trigger_id, inbound_event_id)
      );
      INSERT INTO trigger_runs_next(id,trigger_id,inbound_event_id,slot_key,session_id,outcome,trial,at)
        SELECT id,trigger_id,inbound_event_id,slot_key,session_id,outcome,trial,at FROM trigger_runs;
      DROP TABLE trigger_runs;
      ALTER TABLE trigger_runs_next RENAME TO trigger_runs;
      CREATE UNIQUE INDEX IF NOT EXISTS trigger_runs_inbound ON trigger_runs(trigger_id, inbound_event_id);
      CREATE INDEX IF NOT EXISTS trigger_runs_trigger_at ON trigger_runs(trigger_id, at);
      INSERT INTO schema_migrations(version) VALUES (9);
    `);
  });
}

/** v10 指标与履历的查询索引，保留现有记录。 */
export function migrateMetrics(db: Db): void {
  if (db.get('SELECT version FROM schema_migrations WHERE version = 10')) return;
  const database = db.all<{ name: string; file: string }>('PRAGMA database_list').find((entry) => entry.name === 'main')?.file;
  if (database && db.get<{ present: number }>('SELECT EXISTS(SELECT 1 FROM tasks) OR EXISTS(SELECT 1 FROM employees) AS present')?.present) {
    const backups = join(dirname(database), 'backups');
    mkdirSync(backups, { recursive: true });
    const target = join(backups, `pre-v10-${Date.now()}.sqlite`);
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  }
  db.tx(() => {
    db.exec(`
      CREATE INDEX reviews_decided_at ON reviews(decided_at);
      CREATE INDEX reviews_task_id ON reviews(task_id);
      CREATE INDEX tasks_employee_history ON tasks(employee_id, updated_at DESC, id DESC);
      CREATE INDEX tasks_team_root ON tasks(root_task_id);
      CREATE INDEX human_requests_task_type ON human_requests(task_id, type);
      INSERT INTO schema_migrations(version) VALUES (10);
    `);
  });
}

/** 任务与任务群生命周期。归档/删除只写生命周期字段，保留任务、运行记录和审计链。 */
export function migrateTaskLifecycle(db: Db): void {
  const columns = new Set(db.all<{ name: string }>("PRAGMA table_info('tasks')").map((row) => row.name));
  db.tx(() => {
    if (!columns.has('archived_at')) db.exec('ALTER TABLE tasks ADD COLUMN archived_at TEXT');
    if (!columns.has('archived_by')) db.exec('ALTER TABLE tasks ADD COLUMN archived_by TEXT');
    if (!columns.has('deleted_at')) db.exec('ALTER TABLE tasks ADD COLUMN deleted_at TEXT');
    if (!columns.has('deleted_by')) db.exec('ALTER TABLE tasks ADD COLUMN deleted_by TEXT');
    if (!columns.has('group_dissolved_at')) db.exec('ALTER TABLE tasks ADD COLUMN group_dissolved_at TEXT');
    if (!columns.has('group_dissolved_by')) db.exec('ALTER TABLE tasks ADD COLUMN group_dissolved_by TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS tasks_lifecycle ON tasks(archived_at, deleted_at, updated_at DESC)');
  });
}

/** Additive to the shared schema, including databases with enterprise migrations 11–13.
 * Existing option answers have no corresponding text row. */
export function migrateQuestionAnswers(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS task_answer_texts (
    answer_id TEXT PRIMARY KEY REFERENCES task_answers(id) ON DELETE CASCADE,
    text TEXT NOT NULL
  )`);
}

// Shared by local v10 and writable P1 v17. Legacy created_by was always "local",
// including enterprise hires. Keep these rows under their existing project authority.
export function migrateEmployeeAssignments(db: Db): void {
  if (!db.raw.isTransaction) throw new Error('Employee migration requires a transaction');
  if (!db.get("SELECT 1 FROM pragma_table_info('employees') WHERE name='owner_user_id'")) {
    db.exec('ALTER TABLE employees ADD COLUMN owner_user_id TEXT');
  }
  if (!db.get("SELECT 1 FROM pragma_table_info('employee_projects') WHERE name='status'")) {
    db.exec("ALTER TABLE employee_projects ADD COLUMN status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('ready','needs_setup','suspended'))");
  }
  if (!db.get("SELECT 1 FROM pragma_table_info('employee_projects') WHERE name='message'")) {
    db.exec("ALTER TABLE employee_projects ADD COLUMN message TEXT NOT NULL DEFAULT ''");
  }
  db.exec('CREATE INDEX IF NOT EXISTS employees_by_owner ON employees(owner_user_id) WHERE owner_user_id IS NOT NULL');
}

export function migrateLocalEmployeeAssignments(db: Db, existing: boolean): void {
  if (db.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name='employees_by_owner'")) return;
  const path = db.get<{ file: string }>("SELECT file FROM pragma_database_list WHERE name='main'")?.file;
  if (path && existing) {
    const backups = join(dirname(path), 'backups');
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    snapshotDatabases(db, dirname(path), backups, `pre-employee-access-${randomUUID()}.sqlite`);
  }
  db.tx(() => migrateEmployeeAssignments(db));
}
