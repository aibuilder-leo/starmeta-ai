import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Db, openDatabase } from '../src/db';
import {
  migrateRdConfiguration, migrateV2Sessions, migrateV3Triggers, migrateV4Runners, migrateV5Knowledge,
  migrateV6KnowledgeSnapshots, migrateV7Resident, migrateV8Duties,
} from '../src/migrations';
import { SCHEMA } from '../src/schema';
import { Store } from '../src/store';
import { removeTestDir } from './helpers';

const CURRENT_SCHEMA_VERSIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const RESIDENT_TABLES = [
  'workstations', 'sandboxes', 'sandbox_output', 'project_systems', 'system_logins', 'deploy_targets',
  'observations', 'releases', 'team_members', 'team_tasks', 'team_handoffs', 'mr_comments',
];
const RESIDENT_INDEXES = [
  'sandboxes_task_created', 'sandboxes_state_created', 'project_systems_project_created',
  'observations_task_captured', 'releases_task_created', 'team_handoffs_root_at',
];

/** 用 v1 基线 + v2–v6 迁移造一个已写入旧数据的 v6 数据库文件。 */
function createV6Database(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'v3-migration-'));
  const path = join(dir, 'starmate.sqlite');
  const raw = new DatabaseSync(path);
  const db = new Db(raw);
  try {
    db.exec(SCHEMA);
    db.exec('INSERT INTO schema_migrations(version) VALUES (1)');
    migrateRdConfiguration(db);
    migrateV2Sessions(db);
    migrateV3Triggers(db);
    migrateV4Runners(db);
    migrateV5Knowledge(db);
    db.run("INSERT INTO employees(id,name,template_id,state,project_id,version,caps_json,created_at,updated_at) VALUES ('emp_legacy','旧员工','fullstack-engineer','ready','prj_demo',1,'{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
    db.run("INSERT INTO employee_projects(employee_id,project_id,created_at) VALUES ('emp_legacy','prj_demo','2026-01-01T00:00:00Z')");
    db.run("INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json) VALUES ('prj_demo','演示项目','https://example.test/prj_demo','main','/tmp/seed-repo','[]','[]')");
    db.run("INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,task_kind,created_at,updated_at) VALUES ('task_review','T-1001','评审合成 MR','评审这个 MR','emp_legacy','prj_demo','review','starmate/T-1001','trace-review','{}','review','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
    db.run("INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,task_kind,created_at,updated_at) VALUES ('task_coding','T-1002','实现合成功能','实现一个功能','emp_legacy','prj_demo','understanding','starmate/T-1002','trace-coding','{}','coding','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')");
    db.run(`INSERT INTO triggers(id,name,kind,spec_json,task_kind,employee_id,project_id,goal_template,runner_pref,
      budget_json,daily_limit,max_concurrency,consecutive_failure_limit,state,request_id,request_hash,created_at,updated_at)
      VALUES ('trg_legacy','旧值守','schedule','{"kind":"schedule"}','coding','emp_legacy','prj_demo','处理：{{text}}','auto',
      '{"maxWallMs":120000,"maxModelCostMilli":0,"maxRetries":3}',10,2,3,'draft','req_trg_legacy','hash_trg_legacy',
      '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')`);
  } finally {
    raw.close();
  }
  return { dir, path };
}

const v7Backups = (dir: string) => readdirSync(join(dir, 'backups')).filter((name) => name.startsWith('pre-v7-'));

describe('legacy v6 database migrations', () => {
  it('preserves old option answers when installing free-text storage and after reopening the database', () => {
    const { dir, path } = createV6Database();
    try {
      const legacy = new DatabaseSync(path);
      try {
        legacy.prepare('INSERT INTO task_answers(id,task_id,question_id,option_id,created_at) VALUES (?,?,?,?,?)')
          .run('legacy-answer', 'task_coding', 'q', 'legacy-option', '2026-01-01T00:00:00Z');
      } finally { legacy.close(); }
      const store = new Store(openDatabase(path));
      const option = { questionId: 'q', optionId: 'legacy-option' };
      const text = { questionId: 'q2', text: '另一个问题的回答' };
      try {
        expect(store.answers('task_coding')).toEqual([option]);
        store.atomic(() => store.saveAnswers('task_coding', [text]));
      } finally { store.close(); }
      const reopened = new Store(openDatabase(path));
      try { expect(reopened.answers('task_coding')).toEqual([option, text]); } finally { reopened.close(); }
    } finally { removeTestDir(dir); }
  });

  it('upgrades a populated v6 database, backfills work_kind and creates all resident tables and indexes', () => {
    const { dir, path } = createV6Database();
    try {
      const db = openDatabase(path);
      try {
        expect(db.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version').map((row) => row.version))
          .toEqual(CURRENT_SCHEMA_VERSIONS);
        expect(db.all('SELECT id, task_kind, work_kind, target_json, derived_from FROM tasks ORDER BY id')).toEqual([
          { id: 'task_coding', task_kind: 'coding', work_kind: 'code', target_json: null, derived_from: null },
          { id: 'task_review', task_kind: 'review', work_kind: 'review', target_json: null, derived_from: null },
        ]);
        expect(db.get("SELECT responsibility, skills_json FROM employees WHERE id = 'emp_legacy'"))
          .toEqual({ responsibility: '', skills_json: '["code","review"]' });
        expect(db.get("SELECT owner_user_id FROM employees WHERE id='emp_legacy'")).toEqual({ owner_user_id: null });
        expect(db.get("SELECT project_id,status,message FROM employee_projects WHERE employee_id='emp_legacy'"))
          .toEqual({ project_id: 'prj_demo', status: 'ready', message: '' });
        const snapshots = readdirSync(join(dir, 'backups')).filter(name => /^pre-employee-access-[\da-f-]+\.sqlite$/.test(name));
        expect(snapshots).toHaveLength(1);
        const snapshot = new DatabaseSync(join(dir, 'backups', snapshots[0]!), { readOnly: true });
        try {
          expect(snapshot.prepare("SELECT 1 FROM pragma_table_info('employees') WHERE name='owner_user_id'").get()).toBeUndefined();
          expect(snapshot.prepare("SELECT project_id FROM employee_projects WHERE employee_id='emp_legacy'").get()).toEqual({ project_id: 'prj_demo' });
        } finally { snapshot.close(); }
        expect(db.get("SELECT work_kind, mode, duty FROM triggers WHERE id = 'trg_legacy'"))
          .toEqual({ work_kind: null, mode: 'act', duty: 1 });
        const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name);
        expect(tables).toEqual(expect.arrayContaining(RESIDENT_TABLES));
        const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'").map((row) => row.name);
        expect(indexes).toEqual(expect.arrayContaining(RESIDENT_INDEXES));
        const backups = v7Backups(dir);
        expect(backups).toHaveLength(1);
        expect(statSync(join(dir, 'backups', backups[0]!)).size).toBeGreaterThan(0);
        const backup = new DatabaseSync(join(dir, 'backups', backups[0]!), { readOnly: true });
        try {
          expect(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'workstations'").get()).toBeUndefined();
          expect(backup.prepare("SELECT task_kind FROM tasks WHERE id = 'task_review'").get()).toEqual({ task_kind: 'review' });
        } finally { backup.close(); }
      } finally { db.raw.close(); }
    } finally { removeTestDir(dir); }
  });

  it('is idempotent across repeated opens and keeps the single pre-v7 backup', () => {
    const { dir, path } = createV6Database();
    try {
      const first = openDatabase(path);
      expect(first.get('SELECT version FROM schema_migrations WHERE version = 7')).toEqual({ version: 7 });
      first.raw.close();
      const second = openDatabase(path);
      try {
        expect(second.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version').map((row) => row.version))
          .toEqual(CURRENT_SCHEMA_VERSIONS);
        expect(second.get("SELECT work_kind FROM tasks WHERE id = 'task_review'")).toEqual({ work_kind: 'review' });
        expect(v7Backups(dir)).toHaveLength(1);
      } finally { second.raw.close(); }
    } finally { removeTestDir(dir); }
  });

  it('refuses to open a database written by a newer server version', () => {
    const { dir, path } = createV6Database();
    try {
      const raw = new DatabaseSync(path);
      try { raw.prepare('INSERT INTO schema_migrations(version) VALUES (?)').run(CURRENT_SCHEMA_VERSIONS.at(-1)! + 1); }
      finally { raw.close(); }
      expect(() => openDatabase(path)).toThrow('Database schema version is newer than this server');
    } finally { removeTestDir(dir); }
  });

  it('keeps legacy employees and tasks readable through Store', () => {
    const { dir, path } = createV6Database();
    try {
      const db = openDatabase(path);
      try {
        const store = new Store(db);
        expect(store.mustEmployee('emp_legacy')).toMatchObject({ id: 'emp_legacy', name: '旧员工', state: 'ready' });
        expect(store.mustTask('task_review')).toMatchObject({ id: 'task_review', task_kind: 'review', state: 'review' });
        expect(store.mustTask('task_coding')).toMatchObject({ id: 'task_coding', task_kind: 'coding', state: 'understanding' });
      } finally { db.raw.close(); }
    } finally { removeTestDir(dir); }
  });
});

describe('v10 metrics and history indexes', () => {
  it('upgrades a populated v9 database without rewriting existing rows', () => {
    const { dir, path } = createV6Database();
    const review = {
      id: 'review_legacy', task_id: 'task_review', delivery_version: 1, decision: 'accept',
      comment: '既有评审', scope_change: 'none', decided_by: 'human', decided_at: '2026-01-01T03:00:00Z',
    };
    const request = {
      id: 'request_legacy', task_id: 'task_coding', type: 'question', status: 'open',
      payload_json: '{}', created_at: '2026-01-01T04:00:00Z',
    };
    const readReviews = 'SELECT id, task_id, delivery_version, decision, comment, scope_change, decided_by, decided_at FROM reviews';
    const readRequests = 'SELECT id, task_id, type, status, payload_json, created_at FROM human_requests';
    try {
      const old = new Db(new DatabaseSync(path));
      try {
        migrateV6KnowledgeSnapshots(old);
        migrateV7Resident(old);
        migrateV8Duties(old);
        expect(old.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version').map((row) => row.version))
          .toEqual(CURRENT_SCHEMA_VERSIONS.slice(0, -1));
        old.run('INSERT INTO reviews(id, task_id, delivery_version, decision, comment, scope_change, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          review.id, review.task_id, review.delivery_version, review.decision, review.comment, review.scope_change, review.decided_by, review.decided_at);
        old.run('INSERT INTO human_requests(id, task_id, type, status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          request.id, request.task_id, request.type, request.status, request.payload_json, request.created_at);
      } finally { old.raw.close(); }

      const upgraded = openDatabase(path);
      try {
        expect(upgraded.get('SELECT MAX(version) AS version FROM schema_migrations')).toEqual({ version: 10 });
        expect(upgraded.all(readReviews)).toEqual([review]);
        expect(upgraded.all(readRequests)).toEqual([request]);
        expect(upgraded.get("SELECT id, work_kind, employee_id FROM tasks WHERE id = 'task_review'"))
          .toEqual({ id: 'task_review', work_kind: 'review', employee_id: 'emp_legacy' });
        expect(upgraded.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'").map((row) => row.name))
          .toEqual(expect.arrayContaining(['reviews_decided_at', 'reviews_task_id', 'tasks_employee_history', 'tasks_team_root', 'human_requests_task_type']));
        const history = upgraded.all<{ name: string; desc: number; key: number }>('PRAGMA index_xinfo(tasks_employee_history)');
        expect(history.filter((column) => column.key === 1).map(({ name, desc }) => [name, desc]))
          .toEqual([['employee_id', 0], ['updated_at', 1], ['id', 1]]);
      } finally { upgraded.raw.close(); }

      const backups = readdirSync(join(dir, 'backups')).filter((name) => name.startsWith('pre-v10-'));
      expect(backups).toHaveLength(1);
      const backup = new DatabaseSync(join(dir, 'backups', backups[0]!), { readOnly: true });
      try {
        expect(backup.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({ version: 9 });
        expect(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'tasks_employee_history'").get()).toBeUndefined();
        expect(backup.prepare(readReviews).all()).toEqual([review]);
        expect(backup.prepare(readRequests).all()).toEqual([request]);
      } finally { backup.close(); }
    } finally { removeTestDir(dir); }
  });
});
