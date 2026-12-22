import type { ManualConfirmation } from '@starmeta-ai/contracts/rd';
import {
  ErrorCodes,
  RdError,
  SINGLE_WORKFLOW,
  assertAcyclic,
  Checkpoint,
  type AnalysisMode,
  type AutonomyPolicy,
  type GateAction,
  type GateRuleId,
  type GateState,
  type EmployeeState,
  type RunTrigger,
  type TaskState,
  type SessionListQuery,
  type WaitReason,
  type TaskKind,
  type QuestionAnswer,
  type ProjectCommand,
  type WorkKind,
} from '@starmeta-ai/contracts/rd';
import type { EmployeeModels } from './employee-models';
import type { Db } from './db';
import { AutomationStore } from './automation-store';
import { ExecutionStore } from './execution-store';
import { KnowledgeStore } from './knowledge-store';
import { V3Store } from './v3-store';
import { KnowledgeSnapshotStore } from './knowledge-snapshot-store';

export interface EmployeeRow {
  owner_user_id: string | null;
  default_runner: string;
  bio: string;
  color: string | null;
  request_id: string | null;
  request_hash: string | null;
  id: string;
  name: string;
  avatar: string | null;
  template_id: string;
  active_revision_id: string | null;
  state: EmployeeState;
  scope_text: string;
  responsibility: string;
  skills_json: string;
  project_id: string | null;
  environment_id: string | null;
  version: number;
  setup_json: string | null;
  caps_json: string;
  created_at: string;
  updated_at: string;
}

export interface ProjectRow {
  version: number;
  commands_json: string;
  settings_json: string;
  id: string;
  gitlab_id: string | null;
  name: string;
  display_http_url: string;
  base_branch: string;
  repo_path: string;
  test_commands_json: string;
  protected_paths_json: string;
  conventions_ref: string | null;
  write_lock_holder_task_id: string | null;
  write_lock_attempt_id: string | null;
}

export interface TaskRow {
  queue_reason: string | null;
  selected_runner: 'local' | 'cloud' | null;
  resume_node: string | null;
  read_only_reason: string | null;
  parent_task_id: string | null;
  root_task_id: string | null;
  child_key: string | null;
  child_scope_json: string | null;
  source_kind: string;
  source_ref_json: string;
  inbound_event_id: string | null;
  trigger_id: string | null;
  trial: number;
  runner_pref: string;
  autonomy_policy: AutonomyPolicy;
  memory_set_hash: string | null;
  skill_set_hash: string | null;
  memory_set_json: string;
  skill_set_json: string;
  task_kind: TaskKind;
  work_kind: WorkKind;
  analysis_mode: AnalysisMode | null;
  target_json: string | null;
  derived_from: string | null;
  request_id: string | null;
  request_hash: string | null;
  project_snapshot_json: string | null;
  runtime_binding_json: string | null;
  failure_json: string | null;
  checkpoint: string;
  id: string;
  public_number: string;
  title: string;
  goal: string;
  employee_id: string;
  project_id: string;
  revision_id: string | null;
  state: TaskState;
  wait_reason: WaitReason | null;
  plan_version_id: string | null;
  delivery_version: number;
  base_sha: string | null;
  branch: string;
  trace_id: string;
  budget_json: string;
  version: number;
  lease_epoch: number;
  lease_owner: string | null;
  lease_until: string | null;
  workspace_path: string | null;
  home_path: string | null;
  stopping: number;
  created_at: string;
  updated_at: string;
  archived_at?: string | null;
  archived_by?: string | null;
  deleted_at?: string | null;
  deleted_by?: string | null;
  group_dissolved_at?: string | null;
  group_dissolved_by?: string | null;
}

export interface PlanRow {
  authorization_json: string | null;
  extras_json: string;
  acceptance_checks_json: string;
  id: string;
  task_id: string;
  version: number;
  goal: string;
  context_json: string;
  stages_json: string;
  acceptance_json: string;
  allowed_paths_json: string;
  forbidden_json: string;
  delivery: string;
  plan_hash: string;
  status: string;
  confirmed_at: string | null;
  confirmed_by: string | null;
}

export interface GateRow {
  id: string; session_id: string; rule_id: GateRuleId; epoch: number; plan_hash: string;
  action_digest: string; action_json: string; summary_json: string; state: GateState;
  decision_note: string | null; decided_by: string | null; decided_via: string | null;
  created_at: string; decided_at: string | null;
}

export interface NodeRow {
  id: string;
  instance_id: string;
  type: string;
  status: string;
  attempt_seq: number;
  started_at: string | null;
  ended_at: string | null;
}

export interface RunRow {
  id: string;
  task_id: string;
  workflow_instance_id: string;
  parent_run_id: string | null;
  seq: number;
  trigger: string;
  status: string;
  end_reason: string | null;
  started_at: string;
  ended_at: string | null;
}

export interface AttemptRow {
  id: string;
  task_id: string;
  run_id: string;
  node_id: string;
  seq: number;
  kind: string;
  location: 'local' | 'cloud';
  runner_id: string | null;
  epoch: number;
  status: string;
  end_reason: string | null;
  started_at: string;
  ended_at: string | null;
}

export interface EventRow {
  id: number;
  task_id: string;
  run_id: string | null;
  type: string;
  payload_json: string;
  at: string;
}

export interface HumanRow {
  id: string;
  task_id: string;
  type: string;
  status: string;
  payload_json: string;
  created_at: string;
  resolved_at: string | null;
}

export interface EvidenceRow {
  id: string;
  task_id: string;
  delivery_version: number;
  plan_version_id: string;
  commit_sha: string;
  base_sha: string;
  tests_json: string;
  range_check: string;
  checks_json: string;
  replay_cmd: string;
  passed: number;
  created_at: string;
}

export interface ApprovalRow {
  id: string;
  task_id: string;
  plan_version_id: string;
  plan_hash: string;
  status: string;
  created_at: string;
}

const TASK_FIELDS = new Set([
  'state', 'wait_reason', 'plan_version_id', 'delivery_version', 'base_sha', 'budget_json',
  'lease_epoch', 'lease_owner', 'lease_until', 'workspace_path', 'home_path', 'stopping', 'revision_id',
  'task_kind', 'project_snapshot_json', 'runtime_binding_json', 'failure_json', 'checkpoint',
  'root_task_id', 'autonomy_policy', 'runner_pref', 'source_kind', 'source_ref_json',
  'inbound_event_id', 'trigger_id', 'trial', 'read_only_reason',
  'parent_task_id', 'child_key', 'child_scope_json',
  'queue_reason', 'selected_runner', 'resume_node',
  'memory_set_json', 'memory_set_hash', 'skill_set_json', 'skill_set_hash',
  'work_kind', 'analysis_mode', 'target_json', 'derived_from',
  'archived_at', 'archived_by', 'deleted_at', 'deleted_by', 'group_dissolved_at', 'group_dissolved_by',
]);

export class Store {
  employeeModels?: EmployeeModels;
  readonly automation: AutomationStore;
  readonly executions: ExecutionStore;
  readonly knowledge: KnowledgeStore;
  readonly v3: V3Store;
  readonly knowledgeSnapshots: KnowledgeSnapshotStore;

  constructor(private readonly db: Db, private readonly now: () => string = () => new Date().toISOString()) {
    this.automation = new AutomationStore(db, now);
    this.executions = new ExecutionStore(db, now);
    this.knowledge = new KnowledgeStore(db, now);
    this.v3 = new V3Store(db, now);
    this.knowledgeSnapshots = new KnowledgeSnapshotStore(db);
  }

  atomic<T>(operation: () => T): T { return this.db.tx(operation); }

  /** 底层数据库句柄：只给平台维护任务（每日备份、完整性校验）使用，不暴露给模型工具。 */
  get database(): Db { return this.db; }

  close(): void {
    this.db.raw.close();
  }

  private id(prefix: string): string {
    const row = this.db.get<{ value: number }>('SELECT value FROM counters WHERE name = ?', prefix);
    const next = (row?.value ?? 0) + 1;
    if (row) this.db.run('UPDATE counters SET value = ? WHERE name = ?', next, prefix);
    else this.db.run('INSERT INTO counters(name, value) VALUES (?, ?)', prefix, next);
    return `${prefix}_${next.toString(36)}`;
  }

  nextPublicNumber(): string {
    const row = this.db.get<{ value: number }>('SELECT value FROM counters WHERE name = ?', 'public');
    const next = (row?.value ?? 1000) + 1;
    if (row) this.db.run('UPDATE counters SET value = ? WHERE name = ?', next, 'public');
    else this.db.run('INSERT INTO counters(name, value) VALUES (?, ?)', 'public', next);
    return `T-${next}`;
  }

  insertEmployee(input: {
    name: string;
    templateId: string;
    scopeText: string;
    projectId: string | null;
    ownerUserId?: string;
    environmentId: string;
    state: EmployeeState;
    setup: unknown;
    caps: unknown;
    requestId?: string;
    requestHash?: string;
  }): EmployeeRow {
    const now = this.now();
    const id = this.id('emp');
    const rev = this.id('rev');
    this.db.run(
      `INSERT INTO employees(id, owner_user_id, name, avatar, template_id, active_revision_id, state, scope_text, project_id, environment_id, version, setup_json, caps_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      id, input.ownerUserId ?? null, input.name, null, input.templateId, rev, input.state, input.scopeText, input.projectId, input.environmentId,
      JSON.stringify(input.setup), JSON.stringify(input.caps), now, now,
    );
    this.db.run(
      `INSERT INTO employee_revisions(id, employee_id, rev, template_version, preset_path, files_sha256, compiled_at)
       VALUES (?, ?, 1, 'v1', NULL, NULL, ?)`,
      rev, id, now,
    );
    if (input.requestId) this.db.run('UPDATE employees SET request_id = ?, request_hash = ? WHERE id = ?', input.requestId, input.requestHash ?? null, id);
    if (input.projectId !== null) this.db.run('INSERT INTO employee_projects(employee_id, project_id, created_at) VALUES (?, ?, ?)', id, input.projectId, now);
    return this.mustEmployee(id);
  }

  employeeProjects(id: string): string[] {
    return this.db.all<{ project_id: string }>('SELECT project_id FROM employee_projects WHERE employee_id = ? ORDER BY rowid', id).map((row) => row.project_id);
  }

  activeEmployeeProjects(id: string): string[] {
    return this.db.all<{ project_id: string }>("SELECT project_id FROM employee_projects WHERE employee_id=? AND status!='suspended' ORDER BY rowid", id).map(row => row.project_id);
  }

  readyEmployeeProjects(id: string): string[] {
    return this.db.all<{ project_id: string }>("SELECT project_id FROM employee_projects WHERE employee_id=? AND status='ready' ORDER BY rowid", id).map(row => row.project_id);
  }

  bindEmployeeProject(employeeId: string, projectId: string): void {
    this.db.run('INSERT OR IGNORE INTO employee_projects(employee_id, project_id, created_at) VALUES (?, ?, ?)', employeeId, projectId, this.now());
  }

  setEmployeeV2(id: string, input: { projectIds: string[]; defaultRunner: string; bio?: string; color?: string }): void {
    for (const projectId of input.projectIds) {
      this.db.run('INSERT OR IGNORE INTO employee_projects(employee_id, project_id, created_at) VALUES (?, ?, ?)', id, projectId, this.now());
    }
    this.db.run('UPDATE employees SET default_runner = ?, bio = ?, color = ? WHERE id = ?', input.defaultRunner, input.bio ?? '', input.color ?? null, id);
  }

  getEmployee(id: string): EmployeeRow | undefined {
    return this.db.get<EmployeeRow>('SELECT * FROM employees WHERE id = ?', id);
  }

  mustEmployee(id: string): EmployeeRow {
    const row = this.getEmployee(id);
    if (!row) throw new RdError(ErrorCodes.not_found, '员工不存在');
    return row;
  }

  listEmployees(projectIds?: readonly string[], ownerUserId?: string): EmployeeRow[] {
    if (projectIds !== undefined && ownerUserId) return this.db.all<EmployeeRow>(`
      SELECT e.* FROM employees e WHERE e.owner_user_id=? OR EXISTS (
        SELECT 1 FROM employee_projects ep WHERE ep.employee_id=e.id AND ep.project_id IN (SELECT value FROM json_each(?))
      ) ORDER BY e.created_at`, ownerUserId, JSON.stringify(projectIds));
    if (projectIds !== undefined) return this.db.all<EmployeeRow>('SELECT e.* FROM employees e WHERE EXISTS (SELECT 1 FROM employee_projects ep WHERE ep.employee_id=e.id AND ep.project_id IN (SELECT value FROM json_each(?))) ORDER BY e.created_at', JSON.stringify(projectIds));
    return this.db.all<EmployeeRow>('SELECT * FROM employees ORDER BY created_at');
  }

  patchEmployee(id: string, expectedVersion: number, fields: Record<string, string | number | null>): EmployeeRow {
    const keys = Object.keys(fields);
    const sql = `UPDATE employees SET ${keys.map((key) => `${key} = ?`).join(', ')}, version = version + 1, updated_at = ? WHERE id = ? AND version = ?`;
    const result = this.db.run(sql, ...keys.map((key) => fields[key] ?? null), this.now(), id, expectedVersion);
    if (result.changes === 0) {
      const current = this.getEmployee(id);
      if (!current) throw new RdError(ErrorCodes.not_found, '员工不存在');
      throw new RdError(ErrorCodes.version_conflict, '员工已被更新，请刷新后重试', { currentVersion: current.version });
    }
    return this.mustEmployee(id);
  }

  insertProject(input: {
    id: string;
    name: string;
    displayHttpUrl: string;
    baseBranch: string;
    repoPath: string;
    testCommands: string[];
    protectedPaths: string[];
    conventionsRef: string | null;
    gitlabId?: string | null;
    commands?: ProjectCommand[];
    settings?: Record<string, unknown>;
  }): void {
    if (this.getProject(input.id)) return;
    this.db.run(
      `INSERT INTO projects(id, gitlab_id, name, display_http_url, base_branch, repo_path, test_commands_json, protected_paths_json, conventions_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id, input.gitlabId ?? null, input.name, input.displayHttpUrl, input.baseBranch, input.repoPath,
      JSON.stringify(input.testCommands), JSON.stringify(input.protectedPaths), input.conventionsRef,
    );
    const commands = input.commands ?? input.testCommands.map((command, index) => ({ id: `test-${index + 1}`, kind: 'test', command, cwd: '.', required: true, timeoutMs: 30000, resultFormat: 'starmate' }));
    this.db.run('UPDATE projects SET commands_json = ?, settings_json = ? WHERE id = ?', JSON.stringify(commands), JSON.stringify(input.settings ?? {}), input.id);
  }

  updateProject(id: string, expectedVersion: number, input: { name?: string; baseBranch?: string; commands?: ProjectCommand[]; protectedPaths?: string[]; settings?: Record<string, unknown> }): ProjectRow {
    const current = this.mustProject(id);
    const result = this.db.run(
      'UPDATE projects SET name = ?, base_branch = ?, commands_json = ?, protected_paths_json = ?, settings_json = ?, version = version + 1 WHERE id = ? AND version = ?',
      input.name ?? current.name, input.baseBranch ?? current.base_branch, JSON.stringify(input.commands ?? JSON.parse(current.commands_json)),
      JSON.stringify(input.protectedPaths ?? JSON.parse(current.protected_paths_json)), JSON.stringify(input.settings ?? JSON.parse(current.settings_json)), id, expectedVersion,
    );
    if (!result.changes) throw new RdError(ErrorCodes.version_conflict, '项目配置已变化', { currentVersion: current.version });
    return this.mustProject(id);
  }

  getProject(id: string): ProjectRow | undefined {
    return this.db.get<ProjectRow>('SELECT * FROM projects WHERE id = ?', id);
  }

  mustProject(id: string): ProjectRow {
    const row = this.getProject(id);
    if (!row) throw new RdError(ErrorCodes.not_found, '项目不存在');
    return row;
  }

  listProjects(projectIds?: readonly string[]): ProjectRow[] {
    if (projectIds !== undefined) return this.db.all<ProjectRow>('SELECT * FROM projects WHERE id IN (SELECT value FROM json_each(?)) ORDER BY name', JSON.stringify(projectIds));
    return this.db.all<ProjectRow>('SELECT * FROM projects ORDER BY name');
  }

  insertTask(input: Omit<TaskRow, 'created_at' | 'updated_at' | 'version' | 'lease_epoch' | 'stopping' | 'lease_owner' | 'lease_until' | 'task_kind' | 'work_kind' | 'analysis_mode' | 'target_json' | 'derived_from' | 'request_id' | 'request_hash' | 'project_snapshot_json' | 'runtime_binding_json' | 'failure_json' | 'checkpoint' | 'parent_task_id' | 'root_task_id' | 'child_key' | 'child_scope_json' | 'source_kind' | 'source_ref_json' | 'inbound_event_id' | 'trigger_id' | 'trial' | 'runner_pref' | 'autonomy_policy' | 'memory_set_hash' | 'skill_set_hash' | 'memory_set_json' | 'skill_set_json' | 'read_only_reason' | 'queue_reason' | 'selected_runner' | 'resume_node'> & {
    version?: number;
    task_kind?: TaskKind;
    request_id?: string;
    request_hash?: string;
    project_snapshot_json?: string;
    modelSourceTaskId?: string;
  }): TaskRow {
    const now = this.now();
    this.db.run(
      `INSERT INTO tasks(id, public_number, title, goal, employee_id, project_id, revision_id, state, wait_reason, plan_version_id, delivery_version, base_sha, branch, trace_id, budget_json, version, lease_epoch, channel, knowledge_base_ids_json, triggers_json, workspace_path, home_path, stopping, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'web', '[]', '[]', ?, ?, 0, ?, ?)`,
      input.id, input.public_number, input.title, input.goal, input.employee_id, input.project_id, input.revision_id,
      input.state, input.wait_reason, input.plan_version_id, input.delivery_version, input.base_sha, input.branch,
      input.trace_id, input.budget_json, input.workspace_path, input.home_path, now, now,
    );
    this.db.run('UPDATE tasks SET task_kind = ?, request_id = ?, request_hash = ?, project_snapshot_json = ? WHERE id = ?', input.task_kind ?? 'coding', input.request_id ?? null, input.request_hash ?? null, input.project_snapshot_json ?? null, input.id);
    this.employeeModels?.freeze(input.id, input.employee_id, input.modelSourceTaskId);
    return this.mustTask(input.id);
  }

  getTask(id: string): TaskRow | undefined {
    return this.db.get<TaskRow>('SELECT * FROM tasks WHERE id = ?', id);
  }

  getTaskByRef(ref: string): TaskRow | undefined {
    return this.db.get<TaskRow>('SELECT * FROM tasks WHERE id = ? OR public_number = ? ORDER BY id = ? DESC LIMIT 1', ref, ref, ref);
  }

  mustTask(id: string): TaskRow {
    const row = this.getTask(id);
    if (!row) throw new RdError(ErrorCodes.not_found, '任务不存在');
    return row;
  }

  mustTaskByRef(ref: string): TaskRow {
    const row = this.getTaskByRef(ref);
    if (!row) throw new RdError(ErrorCodes.not_found, '任务不存在');
    return row;
  }

  listTasks(states: readonly TaskState[], { employeeId, before, limit, projectIds }: Omit<SessionListQuery, 'view'> & { projectIds?: readonly string[] | undefined } = {}): TaskRow[] {
    if (states.length === 0) return [];
    const marks = states.map(() => '?').join(', ');
    const clauses = [`state IN (${marks})`, 'archived_at IS NULL', 'deleted_at IS NULL'];
    const params: Array<string | number> = [...states];
    if (projectIds !== undefined) {
      clauses.push('project_id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(projectIds));
    }
    if (employeeId !== undefined) {
      clauses.push('employee_id = ?');
      params.push(employeeId);
    }
    if (before) {
      clauses.push('(updated_at, id) < (?, ?)');
      params.push(before.updatedAt, before.id);
    }
    if (limit !== undefined) params.push(limit);
    return this.db.all<TaskRow>(
      `SELECT * FROM tasks WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at DESC${limit === undefined ? '' : ', id DESC LIMIT ?'}`,
      ...params,
    );
  }

  tasksIn(states: TaskState[]): TaskRow[] {
    return this.listTasks(states);
  }

  children(taskId: string): TaskRow[] {
    return this.db.all('SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY created_at, rowid', taskId);
  }

  tree(taskId: string): TaskRow[] {
    const task = this.mustTask(taskId); const root = task.root_task_id ?? task.id;
    return this.db.all('SELECT * FROM tasks WHERE id = ? OR root_task_id = ? ORDER BY created_at, rowid', root, root);
  }

  /** Hint only. Subscribers must re-read after the transaction has finished. */
  onTaskChange?: (id: string) => void;

  patchTask(id: string, expectedVersion: number, fields: Record<string, string | number | null>): TaskRow {
    for (const key of Object.keys(fields)) {
      if (!TASK_FIELDS.has(key)) throw new Error(`拒绝写入任务字段 ${key}`);
    }
    const keys = Object.keys(fields);
    const sql = `UPDATE tasks SET ${keys.map((key) => `${key} = ?`).join(', ')}, version = version + 1, updated_at = ? WHERE id = ? AND version = ?`;
    const result = this.db.run(sql, ...keys.map((key) => fields[key] ?? null), this.now(), id, expectedVersion);
    if (result.changes === 0) {
      const current = this.getTask(id);
      if (!current) throw new RdError(ErrorCodes.not_found, '任务不存在');
      throw new RdError(ErrorCodes.version_conflict, '任务已被更新，请刷新后重试', { currentVersion: current.version });
    }
    this.onTaskChange?.(id);
    return this.mustTask(id);
  }

  systemPatch(id: string, fields: Record<string, string | number | null>): TaskRow {
    const current = this.mustTask(id);
    return this.patchTask(id, current.version, fields);
  }

  insertPlan(input: {
    taskId: string;
    goal: string;
    context: unknown;
    stages: unknown;
    acceptance: unknown;
    allowedPaths: unknown;
    forbidden: unknown;
    delivery: string;
    planHash: string;
    status: string;
    acceptanceChecks?: unknown;
    authorization?: unknown;
    extras?: unknown;
  }): PlanRow {
    const latest = this.latestPlan(input.taskId);
    const version = (latest?.version ?? 0) + 1;
    const id = this.id('pln');
    this.db.run(
      `INSERT INTO plan_versions(id, task_id, version, goal, context_json, stages_json, acceptance_json, allowed_paths_json, forbidden_json, delivery, plan_hash, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.taskId, version, input.goal, JSON.stringify(input.context), JSON.stringify(input.stages),
      JSON.stringify(input.acceptance), JSON.stringify(input.allowedPaths), JSON.stringify(input.forbidden),
      input.delivery, input.planHash, input.status,
    );
    this.db.run('UPDATE plan_versions SET acceptance_checks_json = ? WHERE id = ?', JSON.stringify(input.acceptanceChecks ?? []), id);
    if (input.authorization !== undefined || input.extras !== undefined) this.db.run('UPDATE plan_versions SET authorization_json = ?, extras_json = ? WHERE id = ?', input.authorization === undefined ? null : JSON.stringify(input.authorization), JSON.stringify(input.extras ?? {}), id);
    return this.mustPlan(id);
  }

  publishPlan(id: string, authorization: unknown, extras: unknown): PlanRow {
    this.db.run("UPDATE plan_versions SET status = 'published', authorization_json = ?, extras_json = ? WHERE id = ?", JSON.stringify(authorization), JSON.stringify(extras), id);
    return this.mustPlan(id);
  }

  insertGate(input: { taskId: string; ruleId: GateRuleId; epoch: number; planHash: string; digest: string; action: GateAction; summary: unknown }): GateRow {
    const id = this.id('gate');
    this.db.run("INSERT INTO gates(id, session_id, rule_id, epoch, plan_hash, action_digest, action_json, summary_json, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
      id, input.taskId, input.ruleId, input.epoch, input.planHash, input.digest, JSON.stringify(input.action), JSON.stringify(input.summary), this.now());
    return this.mustGate(id);
  }
  mustGate(id: string): GateRow {
    const gate = this.db.get<GateRow>('SELECT * FROM gates WHERE id = ?', id);
    if (!gate) throw new RdError(ErrorCodes.not_found, '闸门不存在');
    return gate;
  }
  gates(taskId: string): GateRow[] {
    return this.db.all<GateRow>('SELECT * FROM gates WHERE session_id = ? ORDER BY rowid DESC', taskId);
  }
  decideGate(id: string, state: GateState, note: string | undefined, via: string): void {
    this.db.run("UPDATE gates SET state = ?, decision_note = ?, decided_by = 'owner', decided_via = ?, decided_at = ? WHERE id = ? AND state = 'pending'", state, note ?? null, via, this.now(), id);
  }
  supersedeGates(taskId: string): void {
    this.db.run("UPDATE gates SET state = 'superseded', decided_at = ? WHERE session_id = ? AND state = 'pending'", this.now(), taskId);
    this.resolveHuman(taskId, 'gate');
  }
  insertCheckpoint(sessionId: string, runId: string, epoch: number, kind: Checkpoint['kind'], headSha: string | null, workspaceDigest: string, planHash: string, stageIndex: number): void {
    const seq = (this.db.get<{ n: number }>('SELECT COALESCE(MAX(seq), 0) AS n FROM checkpoints WHERE session_id = ?', sessionId)?.n ?? 0) + 1;
    const checkpoint = Checkpoint.parse({ sessionId, runId, epoch, seq, kind, headSha, workspaceDigest, planHash, stageIndex, createdAt: this.now() });
    this.db.run('INSERT INTO checkpoints(session_id, run_id, epoch, seq, kind, head_sha, workspace_digest, plan_hash, stage_index, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      checkpoint.sessionId, checkpoint.runId, checkpoint.epoch, checkpoint.seq, checkpoint.kind, checkpoint.headSha, checkpoint.workspaceDigest, checkpoint.planHash, checkpoint.stageIndex, checkpoint.createdAt);
  }
  checkpoints(sessionId: string) {
    return this.db.all<{ session_id: string; run_id: string; epoch: number; seq: number; kind: string; head_sha: string | null; workspace_digest: string; plan_hash: string; stage_index: number; created_at: string }>('SELECT * FROM checkpoints WHERE session_id = ? ORDER BY seq', sessionId)
      .map((row) => Checkpoint.parse({ sessionId: row.session_id, runId: row.run_id, epoch: row.epoch, seq: row.seq, kind: row.kind, headSha: row.head_sha, workspaceDigest: row.workspace_digest, planHash: row.plan_hash, stageIndex: row.stage_index, createdAt: row.created_at }));
  }

  getPlan(id: string): PlanRow | undefined {
    return this.db.get<PlanRow>('SELECT * FROM plan_versions WHERE id = ?', id);
  }

  mustPlan(id: string): PlanRow {
    const row = this.getPlan(id);
    if (!row) throw new RdError(ErrorCodes.not_found, '计划不存在');
    return row;
  }

  latestPlan(taskId: string): PlanRow | undefined {
    return this.db.get<PlanRow>('SELECT * FROM plan_versions WHERE task_id = ? ORDER BY version DESC LIMIT 1', taskId);
  }

  updatePlan(id: string, fields: {
    acceptance?: unknown;
    acceptanceChecks?: unknown;
    allowedPaths?: unknown;
    delivery?: string;
    planHash: string;
    status?: string;
    confirmedAt?: string | null;
  }): PlanRow {
    this.db.run(
      `UPDATE plan_versions SET acceptance_json = COALESCE(?, acceptance_json), allowed_paths_json = COALESCE(?, allowed_paths_json),
       delivery = COALESCE(?, delivery), plan_hash = ?, status = COALESCE(?, status), confirmed_at = COALESCE(?, confirmed_at), confirmed_by = CASE WHEN ? IS NULL THEN confirmed_by ELSE 'owner' END
       WHERE id = ?`,
      fields.acceptance === undefined ? null : JSON.stringify(fields.acceptance),
      fields.allowedPaths === undefined ? null : JSON.stringify(fields.allowedPaths),
      fields.delivery ?? null,
      fields.planHash,
      fields.status ?? null,
      fields.confirmedAt ?? null,
      fields.confirmedAt ?? null,
      id,
    );
    if (fields.acceptanceChecks !== undefined) this.db.run('UPDATE plan_versions SET acceptance_checks_json = ? WHERE id = ?', JSON.stringify(fields.acceptanceChecks), id);
    return this.mustPlan(id);
  }

  supersedePlan(id: string): void {
    this.db.run(`UPDATE plan_versions SET status = 'superseded' WHERE id = ?`, id);
  }

  insertApproval(input: { taskId: string; planVersionId: string; planHash: string }): ApprovalRow {
    const id = this.id('apr');
    const now = this.now();
    this.db.run(
      `INSERT INTO approvals(id, task_id, plan_version_id, plan_hash, kind, status, created_at) VALUES (?, ?, ?, ?, 'plan_confirm', 'active', ?)`,
      id, input.taskId, input.planVersionId, input.planHash, now,
    );
    return this.mustApproval(id);
  }

  mustApproval(id: string): ApprovalRow {
    const row = this.db.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', id);
    if (!row) throw new RdError(ErrorCodes.not_found, '审批不存在');
    return row;
  }

  activeApproval(taskId: string): ApprovalRow | undefined {
    return this.db.get<ApprovalRow>(`SELECT * FROM approvals WHERE task_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1`, taskId);
  }

  supersedeApprovals(taskId: string): void {
    this.db.run(`UPDATE approvals SET status = 'superseded' WHERE task_id = ? AND status = 'active'`, taskId);
  }

  countApprovals(taskId: string): number {
    const row = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM approvals WHERE task_id = ?', taskId);
    return row?.n ?? 0;
  }

  createWorkflow(taskId: string, types: readonly string[]): { instanceId: string; nodeIds: string[] } {
    const instanceId = this.id('wf');
    const now = this.now();
    this.db.run(
      `INSERT INTO workflow_instances(id, task_id, definition_id, status, created_at) VALUES (?, ?, ?, 'active', ?)`,
      instanceId, taskId, SINGLE_WORKFLOW, now,
    );
    const nodeIds = types.map((type, index) => {
      const id = this.id('nd');
      this.db.run(
        `INSERT INTO workflow_nodes(id, instance_id, type, status, attempt_seq, started_at) VALUES (?, ?, ?, ?, 0, ?)`,
        id, instanceId, type, index === 0 ? 'active' : 'pending', index === 0 ? now : null,
      );
      return id;
    });
    const edges = [];
    for (let index = 1; index < nodeIds.length; index += 1) {
      const from = nodeIds[index - 1];
      const to = nodeIds[index];
      if (!from || !to) continue;
      const edgeId = this.id('ed');
      this.db.run(
        `INSERT INTO workflow_edges(id, instance_id, from_node_id, to_node_id) VALUES (?, ?, ?, ?)`,
        edgeId, instanceId, from, to,
      );
      edges.push({ from, to, kind: 'dependsOn' });
    }
    assertAcyclic(edges);
    const first = nodeIds[0];
    if (first) this.db.run('UPDATE workflow_instances SET current_node_id = ? WHERE id = ?', first, instanceId);
    return { instanceId, nodeIds };
  }

  convertToTree(taskId: string): void {
    const instanceId = this.instanceId(taskId); const execute = this.nodeByType(taskId, 'execute');
    const verify = this.nodeByType(taskId, 'verify');
    if (execute.status !== 'pending' || verify.status !== 'pending') throw new RdError(ErrorCodes.conflict, '流程已开始，不能拆分');
    const integrationId = this.id('nd');
    this.db.run("UPDATE workflow_nodes SET type = 'await_children' WHERE id = ?", execute.id);
    this.db.run("INSERT INTO workflow_nodes(id,instance_id,type,status,attempt_seq) VALUES (?,?,'integrate','pending',0)", integrationId, instanceId);
    this.db.run('UPDATE workflow_edges SET from_node_id = ? WHERE instance_id = ? AND from_node_id = ? AND to_node_id = ?',
      integrationId, instanceId, execute.id, verify.id);
    this.db.run('INSERT INTO workflow_edges(id,instance_id,from_node_id,to_node_id) VALUES (?,?,?,?)',
      this.id('ed'), instanceId, execute.id, integrationId);
    const edges = this.db.all<{ from_node_id: string; to_node_id: string }>(
      'SELECT from_node_id,to_node_id FROM workflow_edges WHERE instance_id = ?', instanceId);
    assertAcyclic(edges.map((edge) => ({ from: edge.from_node_id, to: edge.to_node_id, kind: 'dependsOn' })));
  }

  instanceId(taskId: string): string {
    const row = this.db.get<{ id: string }>('SELECT id FROM workflow_instances WHERE task_id = ?', taskId);
    if (!row) throw new RdError(ErrorCodes.not_found, '流程不存在');
    return row.id;
  }

  nodes(taskId: string): NodeRow[] {
    return this.db.all<NodeRow>(
      `SELECT n.* FROM workflow_nodes n JOIN workflow_instances i ON i.id = n.instance_id WHERE i.task_id = ? ORDER BY n.rowid`,
      taskId,
    );
  }

  nodeByType(taskId: string, type: string): NodeRow {
    const rows = this.nodes(taskId).filter((node) => node.type === type);
    const open = rows.find((node) => node.status === 'active' || node.status === 'waiting' || node.status === 'pending');
    const row = open ?? rows[rows.length - 1];
    if (!row) throw new RdError(ErrorCodes.not_found, `节点不存在：${type}`);
    return row;
  }

  patchNode(id: string, fields: { status?: string; started_at?: string | null; ended_at?: string | null; output?: unknown }): void {
    const current = this.db.get<NodeRow>('SELECT * FROM workflow_nodes WHERE id = ?', id);
    if (!current) throw new RdError(ErrorCodes.not_found, '节点不存在');
    this.db.run(
      `UPDATE workflow_nodes SET status = ?, started_at = ?, ended_at = ?, output_json = COALESCE(?, output_json), attempt_seq = attempt_seq + ? WHERE id = ?`,
      fields.status ?? current.status,
      fields.started_at === undefined ? current.started_at : fields.started_at,
      fields.ended_at === undefined ? current.ended_at : fields.ended_at,
      fields.output === undefined ? null : JSON.stringify(fields.output),
      fields.status === 'active' ? 1 : 0,
      id,
    );
    if (fields.status === 'active' || fields.status === 'waiting') {
      const node = this.db.get<{ instance_id: string }>('SELECT instance_id FROM workflow_nodes WHERE id = ?', id);
      if (node) this.db.run('UPDATE workflow_instances SET current_node_id = ? WHERE id = ?', id, node.instance_id);
    }
  }

  appendNodes(taskId: string, afterNodeId: string, types: string[], firstStatus: string): string[] {
    const instanceId = this.instanceId(taskId);
    const ids: string[] = [];
    let previous = afterNodeId;
    types.forEach((type, index) => {
      const id = this.id('nd');
      const status = index === 0 ? firstStatus : 'pending';
      this.db.run(
        `INSERT INTO workflow_nodes(id, instance_id, type, status, attempt_seq, started_at) VALUES (?, ?, ?, ?, 0, ?)`,
        id, instanceId, type, status, status === 'pending' ? null : this.now(),
      );
      const edgeId = this.id('ed');
      this.db.run(
        `INSERT INTO workflow_edges(id, instance_id, from_node_id, to_node_id) VALUES (?, ?, ?, ?)`,
        edgeId, instanceId, previous, id,
      );
      ids.push(id);
      previous = id;
    });
    const edges = this.db.all<{ from_node_id: string; to_node_id: string }>('SELECT from_node_id, to_node_id FROM workflow_edges WHERE instance_id = ?', instanceId);
    assertAcyclic(edges.map((edge) => ({ from: edge.from_node_id, to: edge.to_node_id, kind: 'dependsOn' })));
    return ids;
  }

  insertRun(input: { taskId: string; parentRunId: string | null; trigger: RunTrigger }): RunRow {
    const seqRow = this.db.get<{ n: number }>('SELECT COALESCE(MAX(seq), 0) AS n FROM runs WHERE task_id = ?', input.taskId);
    const id = this.id('run');
    const now = this.now();
    this.db.run(
      `INSERT INTO runs(id, task_id, workflow_instance_id, parent_run_id, seq, trigger, status, started_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
      id, input.taskId, this.instanceId(input.taskId), input.parentRunId, (seqRow?.n ?? 0) + 1, input.trigger, now,
    );
    return this.mustRun(id);
  }

  mustRun(id: string): RunRow {
    const row = this.db.get<RunRow>('SELECT * FROM runs WHERE id = ?', id);
    if (!row) throw new RdError(ErrorCodes.not_found, 'Run 不存在');
    return row;
  }

  openRun(taskId: string): RunRow {
    const row = this.db.get<RunRow>(
      `SELECT * FROM runs WHERE task_id = ? AND ended_at IS NULL ORDER BY seq DESC LIMIT 1`,
      taskId,
    );
    if (!row) throw new RdError(ErrorCodes.conflict, '没有未结束的 Run');
    return row;
  }

  listRuns(taskId: string): RunRow[] {
    return this.db.all<RunRow>('SELECT * FROM runs WHERE task_id = ? ORDER BY seq', taskId);
  }

  patchRun(id: string, fields: { status?: string; ended_at?: string | null; end_reason?: string | null }): RunRow {
    const current = this.mustRun(id);
    this.db.run(
      'UPDATE runs SET status = ?, ended_at = ?, end_reason = ? WHERE id = ?',
      fields.status ?? current.status,
      fields.ended_at === undefined ? current.ended_at : fields.ended_at,
      fields.end_reason === undefined ? current.end_reason : fields.end_reason,
      id,
    );
    return this.mustRun(id);
  }

  insertAttempt(input: { taskId: string; runId: string; nodeId: string; kind: string; epoch: number; location?: 'local' | 'cloud'; runnerId?: string }): AttemptRow {
    const seqRow = this.db.get<{ n: number }>('SELECT COALESCE(MAX(seq), 0) AS n FROM attempts WHERE task_id = ?', input.taskId);
    const id = this.id('att');
    const now = this.now();
    this.db.run(
      `INSERT INTO attempts(id, task_id, run_id, node_id, seq, kind, location, runner_id, epoch, status, cost_json, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
      id, input.taskId, input.runId, input.nodeId, (seqRow?.n ?? 0) + 1, input.kind, input.location ?? 'local', input.runnerId ?? null,
      input.epoch, JSON.stringify({ spentMs: 0 }), now,
    );
    const session = this.id('ses');
    this.db.run(
      `INSERT INTO agent_sessions(id, attempt_id, runtime, session_id, home_path, resumable) VALUES (?, ?, 'fake', NULL, NULL, 0)`,
      session, id,
    );
    return this.mustAttempt(id);
  }

  mustAttempt(id: string): AttemptRow {
    const row = this.db.get<AttemptRow>('SELECT * FROM attempts WHERE id = ?', id);
    if (!row) throw new RdError(ErrorCodes.not_found, 'Attempt 不存在');
    return row;
  }

  finishAttempt(id: string, status: string, endReason: string): void {
    this.db.run('UPDATE attempts SET status = ?, end_reason = ?, ended_at = ? WHERE id = ?', status, endReason, this.now(), id);
  }

  markLostAttempts(runId?: string): number {
    const result = this.db.run(
      `UPDATE attempts SET status = 'lost', end_reason = 'server_restart', ended_at = ? WHERE location = 'local' AND status IN ('starting', 'running', 'stopping')
        AND (? IS NULL OR run_id=?)`,
      this.now(), runId ?? null, runId ?? null,
    );
    return result.changes;
  }

  stopAttempts(taskId: string, reason: string, runId?: string): void {
    this.db.run(
      `UPDATE attempts SET
        status = CASE WHEN location = 'cloud' AND EXISTS (SELECT 1 FROM execution_handles h WHERE h.attempt_id = attempts.id
          AND h.state NOT IN ('succeeded','failed','stopped_confirmed')) THEN 'stopping' ELSE 'stopped' END,
        end_reason = ?, ended_at = CASE WHEN location = 'cloud' AND EXISTS (SELECT 1 FROM execution_handles h
          WHERE h.attempt_id = attempts.id AND h.state NOT IN ('succeeded','failed','stopped_confirmed')) THEN NULL ELSE ? END
        WHERE task_id = ? AND (? IS NULL OR run_id=?) AND status IN ('starting', 'running', 'stopping')`,
      reason, this.now(), taskId, runId ?? null, runId ?? null,
    );
  }

  event(input: { taskId: string; runId: string | null; type: string; payload: unknown; nodeId?: string | null; attemptId?: string | null }): EventRow {
    const result = this.db.run(
      `INSERT INTO run_events(task_id, run_id, attempt_id, node_id, type, payload_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      input.taskId, input.runId, input.attemptId ?? null, input.nodeId ?? null, input.type, JSON.stringify(input.payload), this.now(),
    );
    const row = this.db.get<EventRow>('SELECT * FROM run_events WHERE id = ?', result.lastInsertRowid);
    if (!row) throw new RdError(ErrorCodes.conflict, '事件写入失败');
    const payload = input.payload as { gateId?: string; type?: string };
    const task = this.mustTask(input.taskId);
    const kind = input.type === 'gate.opened' && task.source_kind !== 'im_wps' ? 'gate.opened'
      : input.type === 'question.asked' && task.source_kind !== 'im_wps' ? 'question.asked'
        : input.type === 'request.opened' && payload.type === 'review' ? 'delivery.ready' : null;
    if (kind) {
      this.automation.enqueue(task, kind, kind === 'gate.opened' ? payload.gateId ?? String(task.version)
        : kind === 'delivery.ready' ? String(task.delivery_version) : String(task.version),
      kind === 'gate.opened' ? '需要人工确认' : kind === 'question.asked' ? '需要澄清' : '交付待审阅', input.payload);
    }
    return row;
  }

  eventsAfter(taskId: string, afterId: number): EventRow[] {
    return this.db.all<EventRow>('SELECT * FROM run_events WHERE task_id = ? AND id > ? ORDER BY id', taskId, afterId);
  }

  latestEventId(projectIds?: readonly string[]): number {
    if (projectIds !== undefined) return this.db.get<{ id: number }>('SELECT COALESCE(MAX(e.id),0) AS id FROM run_events e JOIN tasks t ON t.id=e.task_id WHERE t.project_id IN (SELECT value FROM json_each(?))', JSON.stringify(projectIds))?.id ?? 0;
    return this.db.get<{ id: number }>('SELECT COALESCE(MAX(id), 0) AS id FROM run_events')?.id ?? 0;
  }

  openHuman(taskId: string, type: string, payload: unknown): HumanRow {
    this.resolveHuman(taskId, type);
    const id = this.id('hr');
    const now = this.now();
    this.db.run(
      `INSERT INTO human_requests(id, task_id, type, status, payload_json, created_at) VALUES (?, ?, ?, 'open', ?, ?)`,
      id, taskId, type, JSON.stringify(payload), now,
    );
    return this.mustHuman(id);
  }

  mustHuman(id: string): HumanRow {
    const row = this.db.get<HumanRow>('SELECT * FROM human_requests WHERE id = ?', id);
    if (!row) throw new RdError(ErrorCodes.not_found, '待办不存在');
    return row;
  }

  resolveHuman(taskId: string, type?: string): void {
    if (type) {
      this.db.run(`UPDATE human_requests SET status = 'done', resolved_at = ? WHERE task_id = ? AND type = ? AND status = 'open'`, this.now(), taskId, type);
      return;
    }
    this.db.run(`UPDATE human_requests SET status = 'done', resolved_at = ? WHERE task_id = ? AND status = 'open'`, this.now(), taskId);
  }

  openHumanOf(taskId: string, type: string): HumanRow | undefined {
    return this.db.get<HumanRow>(`SELECT * FROM human_requests WHERE task_id = ? AND type = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1`, taskId, type);
  }

  pending(projectIds?: readonly string[]): Array<HumanRow & { title: string; public_number: string }> {
    const scope = projectIds === undefined ? '' : ' AND t.project_id IN (SELECT value FROM json_each(?))';
    return this.db.all(
      `SELECT h.*, t.title, t.public_number FROM human_requests h JOIN tasks t ON t.id = h.task_id
       WHERE h.status = 'open'${scope} ORDER BY h.created_at`,
      ...(projectIds === undefined ? [] : [JSON.stringify(projectIds)]),
    );
  }

  saveAnswers(taskId: string, answers: QuestionAnswer[], assumed = false): void {
    const now = this.now();
    for (const answer of answers) {
      const id = this.id('ans');
      this.db.run(
        `INSERT INTO task_answers(id, task_id, question_id, option_id, created_at, assumed) VALUES (?, ?, ?, ?, ?, ?)`,
        id, taskId, answer.questionId, 'optionId' in answer ? answer.optionId : '', now, assumed ? 1 : 0,
      );
      if ('text' in answer) this.db.run('INSERT INTO task_answer_texts(answer_id, text) VALUES (?, ?)', id, answer.text);
    }
  }

  answers(taskId: string): QuestionAnswer[] {
    const rows = this.db.all<{ question_id: string; option_id: string; text: string | null }>(
      `SELECT a.question_id, a.option_id, t.text FROM task_answers a LEFT JOIN task_answer_texts t ON t.answer_id = a.id
       WHERE a.task_id = ? ORDER BY a.created_at, a.rowid`, taskId);
    const latest = new Map<string, QuestionAnswer>();
    for (const row of rows) {
      latest.set(row.question_id, row.text === null ? { questionId: row.question_id, optionId: row.option_id } : { questionId: row.question_id, text: row.text });
    }
    return [...latest.values()];
  }

  insertEvidence(input: {
    taskId: string;
    deliveryVersion: number;
    planVersionId: string;
    commitSha: string;
    baseSha: string;
    tests: unknown;
    rangeCheck: string;
    checks: unknown;
    replayCmd: string;
    passed: boolean;
  }): EvidenceRow {
    const id = this.id('ev');
    const now = this.now();
    this.db.run(
      `INSERT INTO evidence(id, task_id, delivery_version, plan_version_id, commit_sha, base_sha, tests_json, range_check, checks_json, replay_cmd, passed, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.taskId, input.deliveryVersion, input.planVersionId, input.commitSha, input.baseSha,
      JSON.stringify(input.tests), input.rangeCheck, JSON.stringify(input.checks), input.replayCmd, input.passed ? 1 : 0, now,
    );
    const row = this.db.get<EvidenceRow>('SELECT * FROM evidence WHERE id = ?', id);
    if (!row) throw new RdError(ErrorCodes.conflict, '证据写入失败');
    return row;
  }

  latestEvidence(taskId: string): EvidenceRow | undefined {
    return this.db.get<EvidenceRow>('SELECT * FROM evidence WHERE task_id = ? ORDER BY rowid DESC LIMIT 1', taskId);
  }

  insertReview(input: { taskId: string; deliveryVersion: number; evidenceId: string | null; decision: string; comment: string; scopeChange: string; decidedBy?: string; decidedAt?: string; manualConfirmation?: ManualConfirmation | undefined }): string {
    const id = this.id('rv');
    this.db.run(
      `INSERT INTO reviews(id, task_id, delivery_version, evidence_id, decision, comment, scope_change, decided_by, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.taskId, input.deliveryVersion, input.evidenceId, input.decision, input.comment, input.scopeChange, input.decidedBy ?? 'owner', input.decidedAt ?? this.now(),
    );
    if (input.decision === 'accept' && input.manualConfirmation) {
      this.event({ taskId: input.taskId, runId: null, type: 'delivery.manual_checked',
        payload: { reviewId: id, deliveryVersion: input.deliveryVersion, confirmation: input.manualConfirmation,
          summary: '第 ' + input.deliveryVersion + ' 版已人工核对 ' + input.manualConfirmation.checkIndexes.length + ' 项' } });
    }
    return id;
  }

  reviews(taskId: string): Array<{ id: string; delivery_version: number; evidence_id: string | null; decision: string; comment: string; decided_at: string }> {
    return this.db.all('SELECT id,delivery_version,evidence_id,decision,comment,decided_at FROM reviews WHERE task_id = ? ORDER BY rowid DESC', taskId);
  }

  employeeByRequest(requestId: string): EmployeeRow | undefined {
    return this.db.get<EmployeeRow>('SELECT * FROM employees WHERE request_id = ?', requestId);
  }

  taskByRequest(requestId: string): TaskRow | undefined {
    return this.db.get<TaskRow>('SELECT * FROM tasks WHERE request_id = ?', requestId);
  }

  revision(id: string) {
    return this.db.get<{ id: string; employee_id: string; rev: number; template_version: string; preset_path: string | null; files_sha256: string | null; bundle_path: string | null; manifest_json: string | null; compiled_at: string }>('SELECT * FROM employee_revisions WHERE id = ?', id);
  }

  reserveRevision(employeeId: string): string {
    const id = this.id('rev');
    const count = this.db.get<{ n: number }>('SELECT COALESCE(MAX(rev),0) AS n FROM employee_revisions WHERE employee_id = ?', employeeId)?.n ?? 0;
    this.db.run('INSERT INTO employee_revisions(id, employee_id, rev, template_version, compiled_at) VALUES (?, ?, ?, ?, ?)', id, employeeId, count + 1, 'pending', this.now());
    return id;
  }

  completeRevision(id: string, input: { templateVersion: string; bundlePath: string; hash: string; manifest: unknown }): void {
    const current = this.revision(id);
    if (!current || current.bundle_path) throw new RdError(ErrorCodes.conflict, '配置版本不存在或已经冻结');
    this.db.run('UPDATE employee_revisions SET template_version = ?, bundle_path = ?, preset_path = ?, files_sha256 = ?, manifest_json = ?, compiled_at = ? WHERE id = ? AND bundle_path IS NULL', input.templateVersion, input.bundlePath, `${input.bundlePath}/preset.yml`, input.hash, JSON.stringify(input.manifest), this.now(), id);
  }

  addInput(taskId: string, kind: string, text: string): void {
    this.db.run('INSERT INTO task_inputs(task_id,kind,text,at) VALUES (?,?,?,?)', taskId, kind, text, this.now());
  }

  inputs(taskId: string): Array<{ id: number; kind: string; text: string; at: string }> {
    return this.db.all('SELECT id,kind,text,at FROM task_inputs WHERE task_id = ? ORDER BY id', taskId);
  }

  listEvidence(taskId: string): EvidenceRow[] {
    return this.db.all<EvidenceRow>('SELECT * FROM evidence WHERE task_id = ? ORDER BY rowid DESC', taskId);
  }

  putArtifact(input: { taskId: string; evidenceId?: string; deliveryVersion: number; kind: string; path: string; sha256: string; baseSha: string; data: unknown }) {
    const id = this.id('art');
    this.db.run('INSERT INTO artifacts(id,task_id,evidence_id,kind,path,content_type,sha256,delivery_version,base_sha,data_json) VALUES (?,?,?,?,?,?,?,?,?,?)', id, input.taskId, input.evidenceId ?? null, input.kind, input.path, 'application/json', input.sha256, input.deliveryVersion, input.baseSha, JSON.stringify(input.data));
    return id;
  }

  artifacts(taskId: string): Array<{ id: string; task_id: string; evidence_id: string | null; kind: string; path: string; sha256: string; delivery_version: number; base_sha: string; data_json: string }> {
    return this.db.all('SELECT * FROM artifacts WHERE task_id = ? ORDER BY rowid DESC', taskId);
  }

  saveRuntimeReceipt(taskId: string, attemptId: string, receipt: unknown): void {
    // One attempt reports several receipts (loaded, then model_input once the first model call
    // starts). Keep the newest verified observation instead of freezing the first one.
    this.db.run(`INSERT INTO runtime_receipts(attempt_id,task_id,receipt_json,at) VALUES (?,?,?,?)
      ON CONFLICT(attempt_id) DO UPDATE SET receipt_json = excluded.receipt_json, at = excluded.at`,
      attemptId, taskId, JSON.stringify(receipt), this.now());
  }

  latestRuntimeReceipt(taskId: string): unknown {
    const row = this.db.get<{ receipt_json: string }>('SELECT receipt_json FROM runtime_receipts WHERE task_id = ? ORDER BY rowid DESC LIMIT 1', taskId);
    return row ? JSON.parse(row.receipt_json) as unknown : null;
  }

  getOp(key: string): { state: string; result_json: string | null } | undefined {
    return this.db.get('SELECT state, result_json FROM external_ops WHERE idempotency_key = ?', key);
  }

  upsertOp(input: { taskId: string; kind: string; key: string; requestHash: string; state: string; result: unknown }): void {
    const existing = this.db.get<{ op_id: string }>('SELECT op_id FROM external_ops WHERE idempotency_key = ?', input.key);
    const now = this.now();
    if (!existing) {
      this.db.run(
        `INSERT INTO external_ops(op_id, task_id, kind, request_hash, idempotency_key, state, result_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        this.id('op'), input.taskId, input.kind, input.requestHash, input.key, input.state, JSON.stringify(input.result), now, now,
      );
      return;
    }
    this.db.run(
      'UPDATE external_ops SET state = ?, result_json = ?, updated_at = ? WHERE idempotency_key = ?',
      input.state, JSON.stringify(input.result), now, input.key,
    );
  }

  countOps(taskId: string, kind: string): number {
    const row = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM external_ops WHERE task_id = ? AND kind = ?', taskId, kind);
    return row?.n ?? 0;
  }

  /** R2 发布核对：按 kind 列出会话的外部操作（按创建顺序）。 */
  externalOps(taskId: string, kind: string): Array<{ idempotency_key: string; state: string; result_json: string | null }> {
    return this.db.all('SELECT idempotency_key, state, result_json FROM external_ops WHERE task_id = ? AND kind = ? ORDER BY rowid', taskId, kind);
  }

  /**
   * R2 发布核对：只更新已有外部操作的状态与结果（`external_ops.result_json.reconcile`）。
   * 不存在时返回 false，绝不新增发布记录。
   */
  updateOp(key: string, state: string, result: unknown): boolean {
    const existing = this.db.get<{ op_id: string }>('SELECT op_id FROM external_ops WHERE idempotency_key = ?', key);
    if (!existing) return false;
    this.db.run('UPDATE external_ops SET state = ?, result_json = ?, updated_at = ? WHERE idempotency_key = ?',
      state, JSON.stringify(result), this.now(), key);
    return true;
  }

  getIdem(key: string): { request_hash: string; status: number | null; response_json: string | null } | undefined {
    return this.db.get('SELECT request_hash, status, response_json FROM idempotency_keys WHERE key = ?', key);
  }

  insertIdem(key: string, hash: string): void {
    this.db.run('INSERT INTO idempotency_keys(key, request_hash, created_at) VALUES (?, ?, ?)', key, hash, this.now());
  }

  completeIdem(key: string, status: number, body: unknown): void {
    this.db.run('UPDATE idempotency_keys SET status = ?, response_json = ? WHERE key = ?', status, JSON.stringify(body), key);
  }

  deleteIdem(key: string): void {
    this.db.run('DELETE FROM idempotency_keys WHERE key = ?', key);
  }

  /** The data-directory lock guarantees no request from the old process is live. */
  clearIncompleteIdempotency(): void {
    this.db.run('DELETE FROM idempotency_keys WHERE status IS NULL AND response_json IS NULL');
  }

  audit(action: string, summary: string, refs: { taskId?: string | null; employeeId?: string | null }): void {
    this.db.run(
      'INSERT INTO audit_log(at, action, task_id, employee_id, summary) VALUES (?, ?, ?, ?, ?)',
      this.now(), action, refs.taskId ?? null, refs.employeeId ?? null, summary,
    );
  }

  listAudit(taskId?: string): Array<{ id: number; at: string; action: string; task_id: string | null; employee_id: string | null; summary: string }> {
    if (taskId) return this.db.all('SELECT * FROM audit_log WHERE task_id = ? ORDER BY id', taskId);
    return this.db.all('SELECT * FROM audit_log ORDER BY id DESC LIMIT 100');
  }

  getSetting(key: string): unknown {
    const row = this.db.get<{ value_json: string }>('SELECT value_json FROM settings WHERE key = ?', key);
    return row ? JSON.parse(row.value_json) as unknown : null;
  }

  setSetting(key: string, value: unknown): void {
    this.db.run(
      `INSERT INTO settings(key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      key, JSON.stringify(value),
    );
  }

  releaseSlot(taskId: string): void {
    this.db.run('UPDATE tasks SET lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?', this.now(), taskId);
    const task = this.mustTask(taskId);
    if (task.autonomy_policy === 'v2_publish') {
      const root = task.root_task_id ?? task.id;
      if (root !== taskId) return;
      const tree = this.tree(root);
      if (tree.some((item) => this.executions.forSession(item.id).some((handle) =>
        !['succeeded', 'failed', 'stopped_confirmed'].includes(handle.state)))) return;
      if (!['stopped', 'failed', 'cancelled', 'done'].includes(task.state) &&
        tree.some((item) => item.id !== root && !['done', 'cancelled'].includes(item.state))) return;
    }
    this.db.run(
      'UPDATE projects SET write_lock_holder_task_id = NULL, write_lock_attempt_id = NULL WHERE write_lock_holder_task_id = ?',
      taskId,
    );
  }

  acquireWriteLock(taskId: string, attemptId: string): boolean {
    const task = this.mustTask(taskId);
    const project = this.mustProject(task.project_id);
    const holder = task.autonomy_policy === 'v2_publish' ? task.root_task_id ?? taskId : taskId;
    if (project.write_lock_holder_task_id && project.write_lock_holder_task_id !== holder) return false;
    const until = new Date(Date.now() + 60_000).toISOString();
    this.db.run(
      'UPDATE projects SET write_lock_holder_task_id = ?, write_lock_attempt_id = ? WHERE id = ?',
      holder, attemptId, project.id,
    );
    this.db.run('UPDATE tasks SET lease_owner = ?, lease_until = ?, updated_at = ? WHERE id = ?', attemptId, until, this.now(), taskId);
    return true;
  }

  bumpEpoch(taskId: string): number {
    this.supersedeGates(taskId);
    this.db.run('UPDATE tasks SET lease_epoch = lease_epoch + 1, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?', this.now(), taskId);
    return this.mustTask(taskId).lease_epoch;
  }
}
