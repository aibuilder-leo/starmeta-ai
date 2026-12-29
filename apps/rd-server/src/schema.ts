/**
 * SQLite 单主机控制面。M1 不引入 Postgres / Redis / Temporal。
 *
 * 本文件保持 v1 基线；v2–v7 的增列与新表由 `migrations.ts` 的迁移函数创建。
 * v7（常驻研发员工）新增的表（工位、沙箱、输出、项目系统、系统登录、发布目标、观察、发布、
 * 团队与评论）和 `tasks`/`employees`/`triggers` 的增列都在 `migrateV7Resident` 中创建，不加入本基线。
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS github_mentions (
  project_id TEXT PRIMARY KEY REFERENCES projects(id), enabled INTEGER NOT NULL, bot TEXT NOT NULL, version INTEGER NOT NULL,
  repo_id TEXT NOT NULL, since TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS github_members (
  project_id TEXT NOT NULL REFERENCES projects(id), user_id TEXT NOT NULL, login TEXT COLLATE NOCASE NOT NULL, account_id TEXT NOT NULL, email_hash TEXT NOT NULL,
  PRIMARY KEY(project_id,user_id), UNIQUE(project_id,login), UNIQUE(project_id,account_id)
);
CREATE TABLE IF NOT EXISTS github_comments (
  project_id TEXT NOT NULL, event_key TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id), reply TEXT NOT NULL,
  PRIMARY KEY(project_id,event_key)
);
CREATE TABLE IF NOT EXISTS wps_approval_cards (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), version INTEGER NOT NULL, gate_id TEXT, delivery INTEGER,
  recipient TEXT NOT NULL, binding_version INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending'
);
CREATE TABLE IF NOT EXISTS employee_skill_decisions (
  employee_id TEXT NOT NULL REFERENCES employees(id), proposal_id TEXT NOT NULL,
  previous_id TEXT NOT NULL REFERENCES employee_revisions(id), adopted_id TEXT UNIQUE REFERENCES employee_revisions(id),
  action TEXT NOT NULL CHECK(action IN ('adopt','ignore','rollback')), actor TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY(employee_id,proposal_id)
);
CREATE TABLE IF NOT EXISTS chat_groups (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, created_by TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1, archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  request_id TEXT NOT NULL, input_hash TEXT NOT NULL, UNIQUE(created_by,request_id)
);
CREATE TABLE IF NOT EXISTS chat_group_members (
  group_id TEXT NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE, member_kind TEXT NOT NULL CHECK(member_kind IN ('employee','user')),
  member_id TEXT NOT NULL, PRIMARY KEY(group_id,member_kind,member_id)
);
CREATE INDEX IF NOT EXISTS group_member_lookup ON chat_group_members(member_kind,member_id);
CREATE TABLE IF NOT EXISTS chat_group_messages (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, group_id TEXT NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  author_kind TEXT NOT NULL CHECK(author_kind IN ('user','employee')), author_id TEXT NOT NULL, text TEXT NOT NULL,
  reply_to TEXT, state TEXT NOT NULL CHECK(state IN ('posted','running','failed')), request_id TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(group_id,request_id)
);
CREATE TABLE IF NOT EXISTS chat_group_sources (
  message_id TEXT PRIMARY KEY REFERENCES chat_group_messages(id) ON DELETE CASCADE,
  urls_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS group_messages_page ON chat_group_messages(group_id,seq);
CREATE TABLE IF NOT EXISTS group_teams (
  group_id TEXT PRIMARY KEY REFERENCES chat_groups(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('smart','manual')), lead_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS group_works (
  id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  group_version INTEGER NOT NULL, lead_id TEXT NOT NULL, author_id TEXT NOT NULL, request_id TEXT NOT NULL,
  input_hash TEXT NOT NULL, message_id TEXT UNIQUE NOT NULL REFERENCES chat_group_messages(id) ON DELETE CASCADE,
  plan_json TEXT NOT NULL, revisions_json TEXT NOT NULL, diff_only INTEGER NOT NULL,
  task_id TEXT UNIQUE REFERENCES tasks(id), UNIQUE(group_id,author_id,request_id)
);
CREATE INDEX IF NOT EXISTS group_works_page ON group_works(group_id);
CREATE TABLE IF NOT EXISTS meeting_notes (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, text TEXT NOT NULL,
  summary_json TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, simulated INTEGER NOT NULL,
  request_id TEXT NOT NULL, input_hash TEXT NOT NULL, UNIQUE(created_by,request_id)
);
CREATE INDEX IF NOT EXISTS meetings_by_project ON meeting_notes(project_id,created_at);
CREATE INDEX IF NOT EXISTS meeting_owner ON meeting_notes(project_id,created_by,created_at);
CREATE TABLE IF NOT EXISTS meeting_trash (
  note_id TEXT PRIMARY KEY REFERENCES meeting_notes(id) ON DELETE CASCADE, deleted_at TEXT NOT NULL
);
CREATE VIEW IF NOT EXISTS visible_meeting_notes AS
  SELECT n.rowid AS rowid,n.* FROM meeting_notes n WHERE NOT EXISTS(SELECT 1 FROM meeting_trash t WHERE t.note_id=n.id);
CREATE TABLE IF NOT EXISTS meeting_revisions (
  note_id TEXT NOT NULL REFERENCES meeting_notes(id) ON DELETE CASCADE, version INTEGER NOT NULL,
  review_json TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(note_id,version)
);
CREATE TABLE IF NOT EXISTS meeting_excerpts (
  id TEXT PRIMARY KEY, note_id TEXT NOT NULL REFERENCES meeting_notes(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, recipient TEXT NOT NULL, membership TEXT NOT NULL,
  excerpt TEXT NOT NULL, at TEXT NOT NULL, UNIQUE(note_id,recipient)
);
CREATE INDEX IF NOT EXISTS meeting_recipient ON meeting_excerpts(recipient,at);
CREATE TABLE IF NOT EXISTS delivery_signals (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, repository_id TEXT NOT NULL,
  sha TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, state TEXT NOT NULL,
  reference TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(project_id,repository_id,sha,kind,label)
);
CREATE TABLE IF NOT EXISTS meeting_actions (
  id TEXT PRIMARY KEY, note_id TEXT NOT NULL REFERENCES meeting_notes(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id),
  position INTEGER NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL, owner TEXT, due TEXT,
  state TEXT NOT NULL DEFAULT 'open', version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, UNIQUE(note_id,position)
);
CREATE TABLE IF NOT EXISTS meeting_tracking (
  action_id TEXT PRIMARY KEY REFERENCES meeting_actions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL, phase TEXT NOT NULL, deadline TEXT NOT NULL,
  evidence TEXT, reason TEXT, task_version TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS meeting_assignee ON meeting_tracking(user_id,phase);
CREATE TABLE IF NOT EXISTS meeting_note_sources (
  note_id TEXT PRIMARY KEY REFERENCES meeting_notes(id) ON DELETE CASCADE, kind TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meeting_knowledge (
  note_id TEXT NOT NULL REFERENCES meeting_notes(id) ON DELETE CASCADE,
  chunk TEXT NOT NULL, locator TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(note_id,chunk)
);
CREATE TABLE IF NOT EXISTS meeting_knowledge_terms (
  project_id TEXT NOT NULL, term TEXT NOT NULL, note_id TEXT NOT NULL, chunk TEXT NOT NULL,
  PRIMARY KEY(project_id,term,note_id,chunk),
  FOREIGN KEY(note_id,chunk) REFERENCES meeting_knowledge(note_id,chunk) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS meeting_terms_by_note ON meeting_knowledge_terms(note_id,chunk);
CREATE TABLE IF NOT EXISTS chat_group_meeting_sources (
  message_id TEXT PRIMARY KEY REFERENCES chat_group_messages(id) ON DELETE CASCADE, citations_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS counters (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS employees (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar TEXT,
  template_id TEXT NOT NULL,
  active_revision_id TEXT,
  state TEXT NOT NULL,
  scope_text TEXT NOT NULL DEFAULT '',
  project_id TEXT,
  environment_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  setup_json TEXT,
  caps_json TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'local',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS employee_revisions (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  template_version TEXT NOT NULL,
  preset_path TEXT,
  files_sha256 TEXT,
  compiled_at TEXT NOT NULL
);

-- A system-filtered revision can undo one surviving approval. Unmarked revisions receive no inferred link.
CREATE TABLE IF NOT EXISTS employee_skill_derivations (
  revision_id TEXT PRIMARY KEY NOT NULL REFERENCES employee_revisions(id),
  adopted_id TEXT NOT NULL REFERENCES employee_skill_decisions(adopted_id),
  CHECK (revision_id <> adopted_id)
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  gitlab_id TEXT,
  name TEXT NOT NULL,
  display_http_url TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  test_commands_json TEXT NOT NULL,
  protected_paths_json TEXT NOT NULL,
  conventions_ref TEXT,
  write_lock_holder_task_id TEXT,
  write_lock_attempt_id TEXT
);

CREATE TABLE IF NOT EXISTS repository_connections (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('github-token','github-app','ezone-token')),
  repository TEXT NOT NULL,
  remote TEXT NOT NULL,
  provider_repo_id TEXT,
  installation_id INTEGER,
  sealed_token TEXT,
  UNIQUE(actor, operation_key)
);

CREATE TABLE IF NOT EXISTS github_source_events (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('issue','pull_request')),
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  actor TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY(project_id, kind, number)
);

CREATE TABLE IF NOT EXISTS github_source_subscriptions (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  enabled_since TEXT NOT NULL,
  cursor_at TEXT NOT NULL,
  checked_at TEXT,
  last_check_failed INTEGER NOT NULL DEFAULT 0 CHECK (last_check_failed IN (0,1))
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  public_number TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  team_id TEXT,
  project_id TEXT NOT NULL,
  revision_id TEXT,
  state TEXT NOT NULL,
  wait_reason TEXT,
  plan_version_id TEXT,
  delivery_version INTEGER NOT NULL DEFAULT 0,
  base_sha TEXT,
  branch TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  lease_epoch INTEGER NOT NULL DEFAULT 1,
  lease_owner TEXT,
  lease_until TEXT,
  channel TEXT NOT NULL DEFAULT 'web',
  knowledge_base_ids_json TEXT NOT NULL DEFAULT '[]',
  triggers_json TEXT NOT NULL DEFAULT '[]',
  workspace_path TEXT,
  home_path TEXT,
  stopping INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL DEFAULT 'web',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, branch)
);

CREATE TABLE IF NOT EXISTS plan_versions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  goal TEXT NOT NULL,
  context_json TEXT NOT NULL,
  stages_json TEXT NOT NULL,
  acceptance_json TEXT NOT NULL,
  allowed_paths_json TEXT NOT NULL,
  forbidden_json TEXT NOT NULL,
  delivery TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  confirmed_at TEXT,
  confirmed_by TEXT,
  UNIQUE(task_id, version)
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  plan_version_id TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  diff_hash TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_instances (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE,
  definition_id TEXT NOT NULL,
  status TEXT NOT NULL,
  current_node_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_nodes (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  type TEXT NOT NULL,
  parent_node_id TEXT,
  status TEXT NOT NULL,
  attempt_seq INTEGER NOT NULL DEFAULT 0,
  input_json TEXT,
  output_json TEXT,
  started_at TEXT,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS workflow_edges (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  from_node_id TEXT NOT NULL,
  to_node_id TEXT NOT NULL,
  UNIQUE(instance_id, from_node_id, to_node_id)
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  workflow_instance_id TEXT NOT NULL,
  parent_run_id TEXT,
  seq INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  end_reason TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  role TEXT,
  location TEXT NOT NULL,
  pid INTEGER,
  pgid INTEGER,
  epoch INTEGER NOT NULL,
  status TEXT NOT NULL,
  end_reason TEXT,
  cost_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL UNIQUE,
  runtime TEXT NOT NULL,
  session_id TEXT,
  home_path TEXT,
  resumable INTEGER NOT NULL,
  last_checkpoint_at TEXT
);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  name TEXT NOT NULL,
  args_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  summary TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  run_id TEXT,
  attempt_id TEXT,
  node_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  delivery_version INTEGER NOT NULL,
  plan_version_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  tests_json TEXT NOT NULL,
  range_check TEXT NOT NULL,
  checks_json TEXT NOT NULL,
  replay_cmd TEXT NOT NULL,
  stale INTEGER NOT NULL DEFAULT 0,
  passed INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  evidence_id TEXT,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  content_type TEXT,
  sha256 TEXT
);

CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  delivery_version INTEGER NOT NULL,
  evidence_id TEXT,
  decision TEXT NOT NULL,
  comment TEXT,
  scope_change TEXT NOT NULL,
  decided_by TEXT NOT NULL,
  decided_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS external_ops (
  op_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS human_requests (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS task_answers (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  question_id TEXT NOT NULL,
  option_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  status INTEGER,
  response_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  task_id TEXT,
  employee_id TEXT,
  summary TEXT NOT NULL
);

-- 员工外部评测结果（T6）：由项目负责人写入，只做存储与展示，不影响权限。
CREATE TABLE IF NOT EXISTS employee_evaluations (
  id TEXT PRIMARY KEY,
  employee_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  task_id TEXT,
  score REAL NOT NULL CHECK (score >= 0 AND score <= 1),
  dimensions_json TEXT NOT NULL,
  note TEXT NOT NULL,
  created_by TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS employee_evaluations_by_employee ON employee_evaluations(employee_id, created_at);

CREATE TABLE IF NOT EXISTS task_positions (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id), revision_id TEXT NOT NULL, bundle_hash TEXT NOT NULL, policy_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_team_selection (
  root_id TEXT NOT NULL REFERENCES tasks(id), employee_id TEXT NOT NULL REFERENCES employees(id), PRIMARY KEY(root_id,employee_id)
);
CREATE TABLE IF NOT EXISTS parallel_plans (
  root_id TEXT PRIMARY KEY REFERENCES tasks(id), plan_hash TEXT NOT NULL, proposal_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS parallel_lanes (
  root_id TEXT NOT NULL REFERENCES parallel_plans(root_id), lane_key TEXT NOT NULL,
  team_task_id TEXT NOT NULL UNIQUE, child_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
  owner_id TEXT NOT NULL REFERENCES employees(id), revision_id TEXT NOT NULL,
  PRIMARY KEY(root_id,lane_key), UNIQUE(root_id,owner_id)
);
CREATE TABLE IF NOT EXISTS card_stage_tasks (
  card_id TEXT NOT NULL, stage TEXT NOT NULL CHECK (stage IN ('design','build')),
  project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
  PRIMARY KEY(card_id,stage)
);
-- Private Galaxy source, owner mandate and issue lifecycle. No credentials or WPS bodies.
CREATE TABLE IF NOT EXISTS intake_bindings (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), profile_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0, owner_json TEXT NOT NULL, rule_json TEXT, grant_hash TEXT,
  armed_at TEXT, captured_at TEXT, valid_until TEXT, last_sync TEXT, problem TEXT, enabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS intake_events (
  binding TEXT NOT NULL REFERENCES intake_bindings(id), event_key TEXT NOT NULL, object_key TEXT NOT NULL,
  kind TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(binding,event_key,object_key)
);
CREATE TABLE IF NOT EXISTS intake_items (
  binding TEXT NOT NULL REFERENCES intake_bindings(id), issue TEXT NOT NULL, round INTEGER NOT NULL,
  version INTEGER NOT NULL, detail_json TEXT, digest TEXT, captured_at TEXT, decision TEXT NOT NULL, reason TEXT NOT NULL,
  updated_at TEXT NOT NULL, PRIMARY KEY(binding,issue)
);
CREATE TABLE IF NOT EXISTS intake_claims (
  binding TEXT NOT NULL, issue TEXT NOT NULL, round INTEGER NOT NULL, grant_version INTEGER NOT NULL, digest TEXT NOT NULL, card_id TEXT NOT NULL UNIQUE,
  task_id TEXT UNIQUE NOT NULL REFERENCES tasks(id), accepted_at TEXT NOT NULL, branch_json TEXT,
  PRIMARY KEY(binding,issue,round), FOREIGN KEY(binding,issue) REFERENCES intake_items(binding,issue)
);
CREATE INDEX IF NOT EXISTS intake_claim_budget ON intake_claims(binding,accepted_at);
-- Only non-delivered, stopped source work may be resumed on the destination.
CREATE TABLE IF NOT EXISTS intake_recoveries (
  binding TEXT NOT NULL, issue TEXT NOT NULL, round INTEGER NOT NULL, digest TEXT NOT NULL,
  task_id TEXT NOT NULL UNIQUE, card_id TEXT NOT NULL UNIQUE, accepted_at TEXT NOT NULL,
  public_number TEXT NOT NULL, base_sha TEXT NOT NULL, grant_version INTEGER NOT NULL,
  PRIMARY KEY(binding,issue,round), FOREIGN KEY(binding,issue) REFERENCES intake_items(binding,issue)
);

CREATE TABLE IF NOT EXISTS card_analysis_tasks (
  card_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id)
);
CREATE TABLE IF NOT EXISTS design_handoffs (
  design_task_id TEXT PRIMARY KEY REFERENCES tasks(id), delivery_version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','done','paused')), build_task_id TEXT REFERENCES tasks(id),
  paused_reason TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS runs_task_seq ON runs(task_id, seq);
CREATE INDEX IF NOT EXISTS workflow_edges_to ON workflow_edges(instance_id, to_node_id);
CREATE INDEX IF NOT EXISTS tasks_state_updated ON tasks(state, updated_at);
CREATE INDEX IF NOT EXISTS tasks_employee_state ON tasks(employee_id, state);
CREATE INDEX IF NOT EXISTS human_requests_status ON human_requests(status, created_at);
CREATE INDEX IF NOT EXISTS run_events_task ON run_events(task_id, id);
CREATE INDEX IF NOT EXISTS attempts_task_status ON attempts(task_id, status);
CREATE INDEX IF NOT EXISTS external_ops_task ON external_ops(task_id, kind, state);
`;
