import { CallerContext, type GrowthLearningDecision } from '@starmeta-ai/contracts/rd';
import { afterEach } from 'vitest';
import fixture from '../../../packages/contracts/test/fixtures/rd-p1-contract-fixtures.json';
import { migrateAuth } from '../src/auth/repository';
import { openDatabase, type Db } from '../src/db';
import { migrateP1DeliveryComments } from '../src/p1/delivery-comments';
import { migrateP1DeliveryDecisions, P1DeliveryDecisions } from '../src/p1/delivery-decisions';
import { ensureEmployeeProjectPermissions } from '../src/p1/employee-project-permissions';
import { migrateP1FalsePass, P1FalsePass } from '../src/p1/false-pass';
import { migrateGrowthFeedback } from '../src/p1/growth-feedback';
import { migrateP1Growth } from '../src/p1/growth-schema';
import { migrateP1Learning, P1Learning } from '../src/p1/learning';
import { migrateGrowthTrials } from '../src/p1/trial-schema';
import type { TrialResources } from '../src/p1/trial-verifier';
import { migrateProjectAccess, SqliteProjectAccess } from '../src/p1/project-access';
import { migrateP1Retrospective } from '../src/p1/retrospective-schema';

export const owner = CallerContext.parse(fixture.callers.owner);
export const member = CallerContext.parse(fixture.callers.member);
export const viewer = CallerContext.parse(fixture.callers.viewer);
export const outsider = CallerContext.parse(fixture.callers.outside);
export const projectId = fixture.task.projectId;
export const employeeId = 'emp_growth_learning';
export const target = { projectId, employeeId };
export const base = 'a'.repeat(40);
export const earlier = '2026-10-01T00:00:00.000Z';
export const created = '2026-11-30T00:00:00.000Z';
export const happened = '2026-12-03T10:00:00.000Z';
export const later = '2026-12-04T10:00:00.000Z';
export const now = '2026-12-25T10:00:00.000Z';
export const comment = '遗漏了同一文件重复导入的检查。';
const stores: Db[] = [];
afterEach(() => { for (const db of stores.splice(0)) db.raw.close(); });

export function harness(resources?: TrialResources, clock: () => string = () => now) {
  const db = openDatabase(':memory:');
  stores.push(db);
  db.tx(() => {
    migrateAuth(db);
    migrateProjectAccess(db);
    migrateP1DeliveryDecisions(db);
    migrateP1DeliveryComments(db);
    migrateP1FalsePass(db);
    migrateP1Growth(db);
    migrateP1Retrospective(db);
    migrateGrowthFeedback(db);
    migrateP1Learning(db);
    migrateGrowthTrials(db);
  });
  for (const user of Object.values(fixture.callers)) {
    db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', user.subjectId, user.issuer, user.subjectId, user.subjectId);
  }
  for (const [id, template] of [[employeeId, 'fullstack-engineer'], ['tester', 'test-engineer'], ['reviewer', 'review-engineer'], ['architect', 'architect']] as const) {
    db.run(`INSERT INTO employees(id,name,template_id,state,caps_json,created_at,updated_at) VALUES (?,?,?,'ready','{}',?,?)`,
      id, id, template, earlier, earlier);
  }
  for (const project of fixture.projects) {
    db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
      VALUES (?,?,'https://repo.example.invalid','main','fixture','[]','[]')`, project.projectId, project.projectId);
    for (const person of project.members) {
      db.run('INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,?)', project.projectId, person.userId, person.role);
    }
    for (const id of [employeeId, 'tester', 'reviewer', 'architect']) {
      db.run('INSERT INTO employee_projects(employee_id,project_id,created_at) VALUES (?,?,?)', id, project.projectId, earlier);
    }
  }
  ensureEmployeeProjectPermissions(db);
  const access = new SqliteProjectAccess(db);
  const learning = new P1Learning(db, access, clock, resources);
  const falsePass = new P1FalsePass(db, access, () => later);
  function task(id: string, options: { project?: string; employee?: string; root?: string; revision?: string } = {}) {
    const project = options.project ?? projectId;
    db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
      created_at,updated_at,responsible_user_id,root_task_id,parent_task_id,base_sha,revision_id)
      VALUES (?,?,?, ?,?,?,'review',?,'trace','{}',?,?,?,?,?,?,?)`,
    id, 'T-' + id, '订单导入校验', '修复重复导入', options.employee ?? employeeId, project, 'branch-' + id,
    created, created, project === projectId ? member.subjectId : outsider.subjectId, options.root ?? null, options.root ?? null, base, options.revision ?? null);
    db.run(`INSERT INTO plan_versions(id,task_id,version,goal,context_json,stages_json,acceptance_json,allowed_paths_json,
      forbidden_json,delivery,plan_hash,status,acceptance_checks_json)
      VALUES (?,?,1,?,'{}','[]',?,'[]','[]','fixture','digest','published',?)`, 'plan-' + id, id, comment, JSON.stringify([comment]),
    JSON.stringify([{ text: comment, required: true, commandIds: ['check-1'] }]));
    return id;
  }
  function decided(taskId: string, version = 1, text = comment, decision: 'reject' | 'accept' = 'reject', at = happened) {
    const taskProject = db.get<{ project_id: string }>('SELECT project_id FROM tasks WHERE id=?', taskId)!.project_id;
    const caller = taskProject === projectId ? member : outsider;
    const id = taskId + '-v' + version;
    const evidenceId = 'review-evidence-' + id;
    db.run(`INSERT INTO evidence(id,task_id,delivery_version,plan_version_id,commit_sha,base_sha,tests_json,
      range_check,checks_json,replay_cmd,passed,created_at) VALUES (?,?,?,?,?,?,'[]','pass','[]','',1,?)`,
    evidenceId, taskId, version, 'plan-' + taskId, 'b'.repeat(40), base, at);
    new P1DeliveryDecisions(db, access, { audit: () => {}, now: () => at }).commit(db, caller, 'decide-' + id,
      { expectedVersion: 1, decision, comment: text },
      () => ({ projectId: taskProject, taskId, deliveryVersion: version, responsibleUserId: caller.subjectId, evidenceId }),
      () => {
        db.run(`INSERT INTO reviews(id,task_id,delivery_version,evidence_id,decision,comment,scope_change,decided_by,decided_at)
          VALUES (?,?,?,?,?,?,'none',?,?)`, id, taskId, version, evidenceId, decision, text, caller.subjectId, at);
        return { decisionId: id, response: {} };
      });
    return id;
  }
  function feedback(memory: string, outcome: 'same_cause' | 'unrelated' | 'unknown', tasks: string[], text = comment) {
    db.run(`INSERT INTO memories(id,scope,scope_ref,text,state,revision,version,source_kind,origin_project_id,created_at,updated_at)
      VALUES (?,'project',?,?,'active',1,1,'manual',?,?,?)`, memory, projectId, text, projectId, earlier, earlier);
    db.run(`INSERT INTO memory_revisions(memory_id,revision,text,scope,scope_ref,reason,actor,at)
      VALUES (?,1,?,'project',?,'test','owner',?)`, memory, text, projectId, earlier);
    for (const id of tasks) {
      db.run('INSERT INTO memory_uses(memory_id,revision,session_id,at) VALUES (?,1,?,?)', memory, id, created);
      db.run('INSERT OR IGNORE INTO p1_growth_freezes(task_id,project_id,root_task_id) VALUES (?,?,?)', id, projectId, id);
      db.run(`INSERT INTO memory_recurrences(project_id,memory_id,memory_revision,root_task_id,review_id,actor_user_id,outcome)
        VALUES (?,?,1,?,?,?,?)`, projectId, memory, id, id + '-v1', member.subjectId, outcome);
    }
  }
  function recurring(...tasks: string[]) {
    for (const id of tasks) decided(task(id), 1, '同一批订单二次处理再次出现异常 ' + id);
    feedback('mem', 'same_cause', tasks);
  }
  const view = () => learning.page(owner, target);
  const decide = (id: string, version: number, action: Exclude<GrowthLearningDecision['action'], 'edit'>, key: string) =>
    learning.decide(owner, { employeeId, proposalId: id }, { projectId, expectedVersion: version, action }, key);
  return { db, learning, access, falsePass, task, decided, recurring, feedback, view, decide };
}
