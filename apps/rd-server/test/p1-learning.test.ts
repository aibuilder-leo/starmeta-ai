import { CallerContext, ErrorCodes, GrowthLearningPage, type GrowthLearningDecision } from '@starmeta-ai/contracts/rd';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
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
import { registerP1LearningRoutes } from '../src/p1/learning-http';
import { migrateProjectAccess, SqliteProjectAccess } from '../src/p1/project-access';
import { migrateP1Retrospective } from '../src/p1/retrospective-schema';

const owner = CallerContext.parse(fixture.callers.owner);
const member = CallerContext.parse(fixture.callers.member);
const viewer = CallerContext.parse(fixture.callers.viewer);
const outsider = CallerContext.parse(fixture.callers.outside);
const projectId = fixture.task.projectId;
const employeeId = 'emp_growth_learning';
const target = { projectId, employeeId };
const base = 'a'.repeat(40);
const earlier = '2026-10-01T00:00:00.000Z';
const created = '2026-11-30T00:00:00.000Z';
const happened = '2026-12-03T10:00:00.000Z';
const later = '2026-12-04T10:00:00.000Z';
const now = '2026-12-25T10:00:00.000Z';
const comment = '遗漏了同一文件重复导入的检查。';
const stores: Db[] = [];
afterEach(() => { for (const db of stores.splice(0)) db.raw.close(); });

function harness() {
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
  const learning = new P1Learning(db, access, () => now);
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

describe('live learning proposals', () => {
  it('counts root tasks once, preserves later successful rework and proposes both exclusion and regression exercises', () => {
    const { db, task, decided, view } = harness();
    decided(task('first'));
    decided('first', 2);
    decided(task('child', { root: 'first' }));
    decided(task('other', { employee: 'tester' }));
    decided(task('old'));
    decided(task('trial'));
    decided(task('future'), 1, comment, 'reject', '2026-12-26T00:00:00.000Z');
    db.run('UPDATE tasks SET created_at=? WHERE id=?', earlier, 'old');
    db.run('UPDATE tasks SET trial=1 WHERE id=?', 'trial');
    expect(view().items).toEqual([]);
    decided(task('second'));
    decided('first', 3, '已修复', 'accept', later);
    const page = view();
    expect(page).toMatchObject({ ...target, templateId: 'fullstack-engineer', canManage: true, truncated: false });
    expect(page.items).toHaveLength(1);
    const [item] = page.items;
    expect(item).toMatchObject({ state: 'draft', signal: 'review', version: 1, changed: false,
      priority: 'normal', taskCount: 2, resolvedCount: 1, method: { trigger: expect.stringContaining('订单') } });
    expect(item!.evidence.map(row => row.kind)).toEqual(['rejected', 'rejected', 'accepted']);
    expect(item!.evidence.map(row => row.sourceId)).toEqual(expect.arrayContaining(['first-v2', 'first-v3', 'second-v1']));
    expect(item!.cases.map(row => row.kind)).toEqual(['positive', 'negative', 'regression']);
    expect(item!.cases[2]!.goal).toContain('回归');
    expect(view()).toEqual(page);
    expect(db.all('SELECT * FROM p1_learning_reviews')).toEqual([]);
  });
});

describe('attribution and source integrity', () => {
  it('keeps roles, assignments, projects and authorization-bound reviews separate', () => {
    const { db, task, decided, view, learning } = harness();
    for (const [name, role, rev] of [['previous', 'test-engineer', 1], ['current', 'fullstack-engineer', 2]] as const) {
      db.run(`INSERT INTO employee_revisions(id,employee_id,rev,template_version,compiled_at,manifest_json)
        VALUES (?,?,?,'v1',?,?)`, name, employeeId, rev, earlier, JSON.stringify({ templateId: role }));
    }
    decided(task('first', { revision: 'current' }));
    decided(task('other-role', { revision: 'previous' }));
    decided(task('elsewhere', { project: fixture.projects.find(p => p.projectId !== projectId)!.projectId }));
    decided(task('missing-decision'));
    db.run('DELETE FROM p1_delivery_decision_requests WHERE task_id=?', 'missing-decision');
    for (const employee of ['tester', 'reviewer']) {
      decided(task(employee + '1', { employee }));
      decided(task(employee + '2', { employee }));
      const proposal = learning.page(owner, { projectId, employeeId: employee }).items[0]!;
      expect(proposal.method.checks[1]).toContain(employee === 'tester' ? '健康版本' : '审查结论');
    }
    expect(view().items).toEqual([]);
    decided(task('second'));
    expect(view().items[0]!.evidence).toContainEqual(expect.objectContaining({ taskId: 'first', employeeRevisionId: 'current' }));
    db.run('UPDATE employee_projects SET created_at=? WHERE project_id=? AND employee_id=?', later, projectId, employeeId);
    expect(view().items).toEqual([]);
  });

  it('adapts the same signal to the role and limits an architect to an evidence-backed design', () => {
    const { task, decided, learning } = harness();
    const drafts = [employeeId, 'tester', 'reviewer', 'architect'].map(employee => {
      for (const suffix of ['-a', '-b']) {
        decided(task(employee + suffix, { employee }), 1, '接口新增必填字段导致旧客户端不兼容');
      }
      return learning.page(owner, { projectId, employeeId: employee }).items[0]!;
    });
    expect(drafts[0]!.method.trigger).toContain('兼容');
    expect(drafts[1]!.method.steps.join('')).toContain('测试文件');
    expect(drafts[2]!.method.steps.join('')).toContain('只读');
    expect(drafts[3]!.method.steps.join('')).toContain('迁移');
    expect(drafts[3]!.method.checks.join('')).toContain('固定基线');
    expect(new Set(drafts.map(item => item.cases[0]!.goal)).size).toBe(4);
  });

  it('keeps repeated rejections for review when selected memories are unrelated without double counting labels', () => {
    const { db, feedback, view } = readyToReview();
    db.run('UPDATE p1_delivery_decision_requests SET remediation_minutes=6');
    const before = view();
    feedback('first', 'unrelated', ['one', 'two']);
    feedback('second', 'unrelated', ['one', 'two']);
    const observed = view();
    expect(observed).toEqual(before);
    expect(observed.items).toMatchObject([{ signal: 'review', taskCount: 2, remediationMinutes: 12, remediationTaskCount: 2 }]);
    expect(observed.items[0]!.evidence).toHaveLength(2);
    expect(observed.items[0]!.evidence.every(row => !row.memoryId && !row.memoryRevision)).toBe(true);
    db.run("UPDATE memory_recurrences SET outcome='unknown' WHERE memory_id='second'");
    expect(view()).toEqual(before);
    db.run("UPDATE memory_recurrences SET outcome='same_cause' WHERE memory_id='second'");
    expect(view().items).toMatchObject([{ signal: 'recurrence', taskCount: 2, remediationMinutes: 12 }]);
    db.run("UPDATE memories SET purge_pending=1 WHERE id='second'");
    expect(view().items).toEqual([]);
  });

  it('requires two current, explicitly confirmed memory revisions and drops removed sources, even on a retry', () => {
    const { db, recurring, view, decide } = harness();
    recurring('one', 'two', 'three', 'four');
    db.run("UPDATE memory_recurrences SET outcome='unrelated' WHERE root_task_id='three'");
    db.run("UPDATE memory_recurrences SET outcome='unknown' WHERE root_task_id='four'");
    const [item] = view().items;
    expect(item).toMatchObject({ signal: 'recurrence', taskCount: 2, priority: 'high' });
    expect(item!.evidence.every(row => row.memoryId === 'mem' && row.memoryRevision === 1)).toBe(true);
    expect(decide(item!.id, 1, 'ready', 'ready-id').items[0]!.state).toBe('ready');
    db.run("UPDATE memories SET purge_pending=1 WHERE id='mem'");
    expect(view().items).toEqual([]);
    expect(decide(item!.id, 1, 'ready', 'ready-id').items).toEqual([]);
    db.run("UPDATE memories SET purge_pending=0,revision=2 WHERE id='mem'");
    expect(view().items).toEqual([]);
    db.run("UPDATE memories SET revision=1 WHERE id='mem'");
    db.run("DELETE FROM p1_growth_freezes WHERE task_id='two'");
    expect(view().items).toEqual([]);
  });

  it('prioritizes one substantiated false pass, withdraws revoked findings and filters infrastructure incidents', () => {
    const { task, decided, falsePass, view, decide } = harness();
    for (const id of ['network1', 'network2']) decided(task(id), 1, '验证沙箱不可用，请稍后重试');
    for (const id of ['a', 'b']) decided(task(id));
    decided(task('release'), 1, '已验收', 'accept');
    const delivery = { taskId: 'release', deliveryVersion: 1 };
    falsePass.mark(owner, { ...delivery, expectedVersion: 0, reason: '遗漏撤权后的跨项目读取检查', evidence: '合成测试身份仍可查看' }, 'mark');
    const page = view();
    expect(page.items.map(item => item.signal)).toEqual(['false_pass', 'review']);
    const [first] = page.items;
    expect(first).toMatchObject({ priority: 'urgent', taskCount: 1, resolvedCount: 0,
      evidence: [{ sourceId: 'release-v1', kind: 'false_pass', at: later }], method: { trigger: expect.stringContaining('身份') } });
    falsePass.revoke(owner, { ...delivery, expectedVersion: 1, reason: '测试身份选择错误' }, 'revoke');
    expect(view().items.map(item => item.signal)).toEqual(['review']);
    expect(() => decide(first!.id, 1, 'ready', 'old')).toThrow(expect.objectContaining({ code: ErrorCodes.version_conflict }));
  });
});

function verified(db: Db, taskId: string, id: string, passed: boolean, options: {
  at?: string; commit?: string; test?: Record<string, unknown>; extraTests?: Record<string, unknown>[]; noReceipt?: boolean;
} = {}) {
  const at = options.at ?? (passed ? later : happened);
  const sha = options.commit ?? (passed ? 'c' : 'b').repeat(40);
  const run = 'run-' + id;
  const verification = 'verify-' + id;
  db.run(`INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,started_at)
    VALUES (?,?,'workflow',1,'start','running',?)`, run, taskId, created);
  for (const [box, purpose, start] of [['work-' + id, 'work', created], [verification, 'verify', at]] as const) {
    db.run(`INSERT INTO sandboxes(id,task_id,employee_id,purpose,provider,state,base_sha,created_at,released_at)
      VALUES (?,?,?,?,'agentkit-e2b','released',?,?,?)`, box, taskId, employeeId, purpose, base, start, at);
  }
  const test = { commandId: 'check-1', status: passed ? 'pass' : 'fail', exitCode: passed ? 0 : 1, unknown: 0, notRun: 0,
    failed: passed ? 0 : 1, passed: passed ? 1 : 0, resultFormat: 'exit_code', log: { text: 'do-not-display-test-log' }, ...options.test };
  db.run(`INSERT INTO evidence(id,task_id,delivery_version,plan_version_id,commit_sha,base_sha,tests_json,
    range_check,checks_json,replay_cmd,passed,created_at) VALUES (?,?,1,?,?,?,?,'pass',?,'',?,?)`,
  id, taskId, 'plan-' + taskId, sha, base, JSON.stringify([test, ...(options.extraTests ?? [])]),
  JSON.stringify([{ text: comment, result: test.status }]), Number(passed), at);
  db.run(`INSERT INTO artifacts(id,task_id,evidence_id,delivery_version,kind,path,sha256,base_sha)
    VALUES (?,?,?,1,?,'fixture',?,?)`, 'artifact-' + id, taskId, id, passed ? 'coding_delivery' : 'coding_diff', sha, base);
  const event = (type: string, payload: object) => db.run(
    'INSERT INTO run_events(task_id,run_id,type,payload_json,at) VALUES (?,?,?,?,?)', taskId, run, type, JSON.stringify(payload), at);
  if (!options.noReceipt) event('sandbox.verified', { sandboxId: verification, passed, released: true });
  event('verify.finished', { evidenceId: id, sha, passed });
}

describe('automatic repair signals', () => {
  it('keeps the passing repair despite an optional failure but never substitutes a pass for the failing bound check', () => {
    const { db, task, view } = harness();
    const optionalFailure = { commandId: 'optional-check', status: 'fail', exitCode: 1, unknown: 0, notRun: 0,
      failed: 1, passed: 0, resultFormat: 'exit_code' };
    const optionalPass = { ...optionalFailure, status: 'pass', exitCode: 0, failed: 0, passed: 1 };
    for (const id of ['one', 'two']) verified(db, task(id), id + '-failed', false);
    verified(db, 'one', 'valid-repair', true, { extraTests: [optionalFailure] });
    verified(db, 'two', 'wrong-repair', true, {
      test: { ...optionalFailure, commandId: 'check-1' }, extraTests: [optionalPass],
    });
    verified(db, task('peer'), 'valid-control', true, { extraTests: [optionalFailure] });
    verified(db, task('unrelated'), 'optional-failure-only', false, {
      test: { ...optionalPass, commandId: 'check-1' }, extraTests: [optionalFailure],
    });
    const { items } = view();
    expect(items).toMatchObject([{ signal: 'verification', taskCount: 2, resolvedCount: 1 }]);
    expect(items[0]!.evidence.filter(row => row.kind === 'passed')).toMatchObject([{ taskId: 'one', sourceId: 'valid-repair' }]);
    expect(items[0]!.evidence.filter(row => row.kind === 'control')).toMatchObject([{ taskId: 'peer', sourceId: 'valid-control' }]);
  });

  it('requires independent receipts, linked plan checks and different candidates for repairs', () => {
    const { db, task, view } = harness();
    verified(db, task('one'), 'v1', false);
    verified(db, 'one', 'v2', false);
    verified(db, 'one', 'v3', true);
    db.run("UPDATE evidence SET stale=1 WHERE id IN ('v1','v2')");
    verified(db, task('sim'), 'simulated', false, { test: { simulated: true } });
    verified(db, task('skip'), 'skipped', false, { test: { notRun: 1 } });
    verified(db, task('missing'), 'missing-command', false, { test: { exitCode: 127 } });
    verified(db, task('failed'), 'runner', false, { test: { reason: 'runner_unavailable' } });
    verified(db, task('other'), 'other-check', false, { test: { commandId: 'unrelated' } });
    verified(db, task('missing-proof'), 'no-proof', false, { noReceipt: true });
    expect(view().items).toEqual([]);
    verified(db, task('two'), 'f1', false);
    verified(db, 'two', 'f2', true, { commit: 'b'.repeat(40) });
    const page = view();
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ signal: 'verification', priority: 'high', taskCount: 2, resolvedCount: 1 });
    const proofs = page.items[0]!.evidence;
    expect(proofs.map(row => row.kind)).toEqual(['failed', 'failed', 'passed']);
    expect(proofs[2]).toMatchObject({ taskId: 'one', sourceId: 'v3', baseSha: base, commitSha: 'c'.repeat(40), planVersionId: 'plan-one' });
    expect(JSON.stringify(page)).not.toContain('do-not-display-test-log');
    verified(db, task('healthy'), 'control', true);
    const withControl = view().items[0]!;
    expect(withControl).toMatchObject({ taskCount: 2, resolvedCount: 1 });
    expect(withControl.evidence.filter(row => row.kind === 'control')).toEqual([
      expect.objectContaining({ taskId: 'healthy', sourceId: 'control', planVersionId: 'plan-healthy' }),
    ]);
    expect(withControl.cases[2]!.goal).toContain('T-healthy');
    expect(withControl.method.steps[0]).toContain('T-one');
    db.run("UPDATE artifacts SET base_sha=? WHERE evidence_id='f1'", 'd'.repeat(40));
    expect(view().items).toEqual([]);
  });
});

function readyToReview() {
  const data = harness();
  data.decided(data.task('one'));
  data.decided(data.task('two'));
  const item = data.view().items[0]!;
  const proposal = { employeeId, proposalId: item.id };
  const ready = { projectId, action: 'ready' as const, expectedVersion: 1 };
  return { ...data, item, proposal, ready };
}

describe('owner-only preparation for independent assessment', () => {
  const seal = { projectId, expectedVersion: 2, action: 'seal' as const, kind: 'negative' as const, expectedRevision: 0,
    goal: '仅修改导出表格的新列标题', expected: '不运行写入场景，确认原列数据保持不变。' };

  it('checks the exact active revision on public goals without recording uses or consulting expected answers', () => {
    const { db, learning, recurring, view, decide } = harness();
    recurring('first', 'second');
    const draft = view().items[0]!;
    const proposal = { employeeId, proposalId: draft.id };
    learning.decide(owner, proposal, { projectId, expectedVersion: 1, action: 'edit', method: draft.method, cases: [
      { kind: 'positive', goal: '测试同一文件重复导入', expected: '避免重复写入' },
      { kind: 'regression', goal: '检查导入后的列表', expected: '保留排序' },
      { kind: 'negative', goal: '仅修改导入弹窗按钮的颜色', expected: '保持业务逻辑' },
      { kind: 'positive', goal: 'Deduplicate uploads', expected: '重复导入规则' },
      { kind: 'negative', goal: '头像裁剪页面换色', expected: '与重复导入无关' },
    ] }, 'edit');
    decide(draft.id, 2, 'ready', 'approve');
    const query = { ...proposal, projectId, expectedVersion: 3 };
    const expected = { memoryId: 'mem', revision: 1, cases: [
      { caseNumber: 1, kind: 'positive', selected: true },
      { caseNumber: 3, kind: 'negative', selected: true },
      { caseNumber: 4, kind: 'positive', selected: false },
      { caseNumber: 5, kind: 'negative', selected: false },
    ] };
    const totalChanges = () => db.get('SELECT total_changes() AS writes');
    const snapshot = totalChanges();
    const read = () => learning.practice.read(owner, query);
    expect(read().localRecall).toEqual(expected);
    expect(totalChanges()).toEqual(snapshot);
    expect(() => learning.practice.read(member, query)).toThrow();
    const sealed = learning.practice.decide(owner, proposal, { ...seal, expectedVersion: 3, goal: '提交另一批导入文件' }, 'seal');
    expect(sealed.localRecall).toEqual(expected);
    expect(read().localRecall).toEqual(expected);
    expect(JSON.stringify(read())).not.toContain('导入');
    db.run("UPDATE memories SET revision=2 WHERE id='mem'");
    expect(read).toThrow(expect.objectContaining({ code: 'version_conflict' }));
  });

  it('keeps the task and answer out of all proposals, responses and audits, with revision-safe updates', () => {
    const { db, item, proposal, learning, ready, view } = readyToReview();
    const save = () => learning.practice.decide(owner, proposal, seal, 'seal');
    expect(save).toThrow();
    learning.decide(owner, proposal, ready, 'accept');
    const target = { ...proposal, projectId, expectedVersion: 2 };
    expect(learning.practice.read(owner, target).pairs).toEqual([]);
    expect(learning.practice.read(owner, target).localRecall).toBeUndefined();
    for (const actor of [member, viewer, outsider]) {
      expect(() => learning.practice.read(actor, target)).toThrow();
      expect(() => learning.practice.decide(actor, proposal, seal, 'private')).toThrow();
    }
    expect(() => learning.practice.decide(owner, proposal, { ...seal, goal: item.cases[0]!.goal }, 'invalid')).toThrow();
    expect(() => learning.practice.decide(owner, proposal, { ...seal, expected: 'password=sample_value' }, 'secret')).toThrow();
    const saved = save();
    expect(saved.slots[1]).toMatchObject({ kind: 'negative', revision: 1, sealed: true });
    expect(save()).toEqual(saved);
    expect(() => learning.practice.decide(owner, proposal, { ...seal, goal: '用例已变化' }, 'seal')).toThrow(
      expect.objectContaining({ code: ErrorCodes.idempotency_conflict }));
    expect(() => learning.practice.decide(owner, proposal, seal, 'stale')).toThrow(expect.objectContaining({ code: ErrorCodes.version_conflict }));
    expect(() => learning.practice.decide(owner, proposal, { ...seal, kind: 'positive' }, 'dup')).toThrow();
    const records = JSON.stringify([saved, view(), learning.page(member, { employeeId, projectId }), db.all('SELECT * FROM audit_log')]);
    expect(records).not.toContain(seal.goal);
    expect(records).not.toContain(seal.expected);
    expect(db.all('SELECT * FROM p1_practice_checks')).toHaveLength(1);
    const withdrawn = learning.practice.decide(owner, proposal, { projectId, expectedVersion: 2, action: 'withdraw',
      kind: 'negative', expectedRevision: 1 }, 'withdraw');
    expect(withdrawn.slots[1]).toMatchObject({ revision: 2, sealed: false });
    expect(save()).toEqual(withdrawn);
    db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, owner.subjectId);
    expect(save).toThrow();
  });

  it('pairs only actual different candidates on one plan and invalidates the check if the paired evidence disappears', () => {
    const { db, task, view, learning, decide } = harness();
    verified(db, task('one'), 'v1', false);
    verified(db, 'one', 'v2', true);
    verified(db, task('two'), 'v3', false);
    verified(db, task('three'), 'other', true);
    const proposalId = view().items[0]!.id;
    decide(proposalId, 1, 'ready', 'prepare');
    const save = () => learning.practice.decide(owner, { employeeId, proposalId }, seal, 'seal');
    const result = save();
    expect(result.pairs).toMatchObject([{ taskId: 'one', planVersionId: 'plan-one', baseSha: base,
      failed: { evidenceId: 'v1' }, repaired: { evidenceId: 'v2' } }]);
    expect(JSON.parse(db.get<{ pairs_json: string }>('SELECT pairs_json FROM p1_practice_checks')!.pairs_json)).toEqual(result.pairs);
    db.run("UPDATE evidence SET stale=1 WHERE id='v2'");
    expect(save).toThrow(expect.objectContaining({ code: ErrorCodes.version_conflict }));
  });

  it('requires a fresh authorized proposal and key on the sealed-check HTTP endpoint', async () => {
    const { item, learning, decide } = readyToReview();
    const app = Fastify();
    try {
      app.setErrorHandler((_problem, _req, reply) => reply.code(400).send({ error: 'invalid' }));
      registerP1LearningRoutes(app, learning, () => owner);
      decide(item.id, 1, 'ready', 'ready');
      const url = '/api/employees/' + employeeId + '/growth/learning/' + item.id + '/preparation';
      const post = { method: 'POST' as const, url, payload: seal };
      expect((await app.inject(post)).statusCode).toBe(400);
      const response = await app.inject({ ...post, headers: { 'idempotency-key': 'test-seal' } });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain(seal.goal);
      const read = await app.inject({ method: 'GET', url, query: { projectId, expectedVersion: '2' } });
      expect(read.json()).toEqual(response.json());
      expect(read.headers['cache-control']).toContain('no-store');
    } finally { await app.close(); }
  });
});

describe('proposal reviews', () => {
  it('requires owner decisions, invalidates readiness after editing, supports dismissal and preserves an audit trail', () => {
    const { db, item, proposal, learning, ready, decide, view } = readyToReview();
    const action = () => learning.decide(owner, proposal, ready, 'accept');
    expect(action().items[0]).toMatchObject({ state: 'ready', version: 2 });
    const pinned = db.get<{ draft_json: string }>('SELECT draft_json FROM p1_learning_reviews WHERE version=2');
    expect(JSON.parse(pinned!.draft_json)).toEqual({ method: item.method, cases: item.cases });
    expect(action()).toEqual(view());
    expect(() => decide(item.id, 1, 'dismiss', 'accept')).toThrow(expect.objectContaining({ code: ErrorCodes.idempotency_conflict }));
    expect(() => decide(item.id, 1, 'dismiss', 'stale')).toThrow(expect.objectContaining({ code: ErrorCodes.version_conflict }));
    expect(() => decide(item.id, 2, 'ready', 'again')).toThrow(expect.objectContaining({ code: ErrorCodes.illegal_transition }));
    const patch = { projectId, action: 'edit' as const, expectedVersion: 2,
      method: { ...item.method, trigger: '只在批量写入订单时' }, cases: item.cases };
    const edit = learning.decide(owner, proposal, patch, 'modify');
    expect(edit.items[0]).toMatchObject({ state: 'draft', version: 3, method: patch.method });
    expect(db.get('SELECT draft_json FROM p1_learning_reviews WHERE version=2')).toEqual(pinned);
    expect(decide(item.id, 3, 'dismiss', 'ignore').items[0]).toMatchObject({ state: 'dismissed', version: 4 });
    expect(() => decide(item.id, 4, 'ready', 'skipped')).toThrow(expect.objectContaining({ code: ErrorCodes.illegal_transition }));
    expect(decide(item.id, 4, 'reopen', 'reopen').items[0]).toMatchObject({ state: 'draft', version: 5, method: patch.method });
    expect(action()).toEqual(view());
    expect(db.all("SELECT action FROM audit_log WHERE target_type='learning' ORDER BY id").map(row => (row as { action: string }).action))
      .toEqual(['growth.learning.ready', 'growth.learning.edit', 'growth.learning.dismiss', 'growth.learning.reopen']);
    expect(db.all('SELECT * FROM p1_learning_reviews')).toHaveLength(4);
    expect(db.all('SELECT * FROM memories')).toEqual([]);
    expect(db.all('SELECT * FROM tasks')).toHaveLength(2);
    expect(db.all('SELECT * FROM employee_revisions')).toEqual([]);
  });

  it('checks scope on every operation including retries and revocation', () => {
    const { db, item, proposal, ready, learning, view, decide } = readyToReview();
    for (const actor of [member, viewer]) {
      expect(learning.page(actor, target)).toMatchObject({ canManage: false, items: [item] });
      expect(() => learning.decide(actor, proposal, ready, 'accept')).toThrow(expect.objectContaining({ code: ErrorCodes.forbidden }));
    }
    expect(() => learning.page(outsider, target)).toThrow();
    expect(() => learning.decide(outsider, proposal, ready, 'accept')).toThrow();
    expect(() => learning.decide(owner, proposal, { ...ready, action: 'edit', cases: item.cases,
      method: { ...item.method, trigger: 'password=sample_value' } }, 'leak')).toThrow(expect.objectContaining({ code: ErrorCodes.validation }));
    expect(db.all('SELECT * FROM p1_learning_reviews')).toEqual([]);
    const retry = () => decide(item.id, 1, 'ready', 'accept');
    retry();
    db.run("UPDATE employee_project_permissions SET can_read=0 WHERE employee_id=? AND project_id=?", employeeId, projectId);
    expect(view).toThrow();
    expect(retry).toThrow();
    db.run('UPDATE employee_project_permissions SET can_read=1 WHERE employee_id=? AND project_id=?', employeeId, projectId);
    db.run("UPDATE employee_projects SET status='suspended' WHERE employee_id=? AND project_id=?", employeeId, projectId);
    expect(view).toThrow();
    db.run("UPDATE employee_projects SET status='ready' WHERE employee_id=? AND project_id=?", employeeId, projectId);
    db.run("UPDATE employees SET state='disabled' WHERE id=?", employeeId);
    expect(view).toThrow();
    db.run("UPDATE employees SET state='ready' WHERE id=?", employeeId);
    db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?', projectId, owner.subjectId);
    expect(retry).toThrow();
    expect(view).toThrow();
  });

  it('replaces reviewed drafts on new evidence and active employee revision changes', () => {
    const { db, item, task, decided, view, decide } = readyToReview();
    decide(item.id, 1, 'ready', 'first');
    decided(task('extra'));
    const updated = view().items[0]!;
    expect(updated).toMatchObject({ state: 'draft', version: 2, changed: true, taskCount: 3 });
    expect(updated.id).not.toEqual(item.id);
    expect(() => decide(item.id, 2, 'dismiss', 'wrong')).toThrow(expect.objectContaining({ code: ErrorCodes.version_conflict }));
    expect(decide(updated.id, 2, 'ready', 'second').items[0]).toMatchObject({ changed: false, version: 3, state: 'ready' });
    db.run("UPDATE employees SET active_revision_id='new' WHERE id=?", employeeId);
    expect(view().items[0]).toMatchObject({ changed: true, version: 3, state: 'draft' });
  });

  it('validates the complete HTTP boundary and declines actions missing an idempotency key', async () => {
    const { db, learning, ready, item, view } = readyToReview();
    const app = Fastify();
    try {
      app.setErrorHandler((_error, _req, reply) => reply.code(400).send({ error: 'invalid' }));
      registerP1LearningRoutes(app, learning, () => owner);
      const url = '/api/employees/' + employeeId + '/growth/learning';
      const get = await app.inject({ method: 'GET', url, query: { projectId } });
      expect(get.statusCode).toBe(200);
      expect(get.headers['cache-control']).toContain('no-store');
      expect(GrowthLearningPage.parse(get.json())).toEqual(view());
      const post = { method: 'POST' as const, url: url + '/' + item.id, payload: ready };
      expect((await app.inject(post)).statusCode).toBe(400);
      const headers = { 'idempotency-key': 'id1' };
      expect((await app.inject({ ...post, headers, payload: { ...ready, evidence: [] } })).statusCode).toBe(400);
      expect(db.all('SELECT * FROM p1_learning_reviews')).toEqual([]);
      const saved = await app.inject({ ...post, headers });
      expect(saved.statusCode).toBe(200);
      expect(GrowthLearningPage.parse(saved.json()).items[0]!.state).toBe('ready');
    } finally { await app.close(); }
  });
});

describe('learning evidence lifecycle', () => {
  it('exposes only verifiable plan and candidate references, drops deleted work and invalidates prior reviews', () => {
    const { item, db, view, decide } = readyToReview();
    const source = item.evidence.find(row => row.taskId === 'one')!;
    expect(source).toMatchObject({ baseSha: base, commitSha: 'b'.repeat(40), planVersionId: 'plan-one' });
    decide(item.id, 1, 'ready', 'accept');
    db.run("UPDATE evidence SET plan_version_id='plan-two' WHERE id='review-evidence-one-v1'");
    const updated = view().items[0]!;
    expect(updated.evidence.find(row => row.taskId === 'one')).not.toHaveProperty('planVersionId');
    expect(updated).toMatchObject({ changed: true, state: 'draft' });
    db.run("UPDATE tasks SET deleted_at=? WHERE id='one'", later);
    expect(view().items).toEqual([]);
    expect(decide(item.id, 1, 'ready', 'accept').items).toEqual([]);
  });

  it('rechecks redaction when the environment changes between learning requests', () => {
    const { task, decided, view } = harness();
    const previous = process.env.RD_LEARNING_TEST_SECRET;
    const phrase = 'deduplication sample/47';
    try {
      for (const id of ['a', 'b']) decided(task(id), 1, '补齐导入检查 ' + encodeURIComponent(phrase));
      expect(view().items).toHaveLength(1);
      process.env.RD_LEARNING_TEST_SECRET = phrase;
      expect(view().items).toEqual([]);
      process.env.RD_LEARNING_TEST_SECRET = 'another synthetic phrase';
      expect(view().items).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.RD_LEARNING_TEST_SECRET;
      else process.env.RD_LEARNING_TEST_SECRET = previous;
    }
  });

  it('bounds the candidate list and never groups unrelated redacted secrets as the same text', () => {
    const { task, decided, view, db } = harness();
    for (const id of ['first', 'second']) decided(task(id), 1, '不得记录 password=' + id);
    expect(view().items).toEqual([]);
    for (let i = 0; i < 31; i++) {
      for (const suffix of ['a', 'b']) {
        const taskId = task(String(i) + suffix);
        db.run('UPDATE tasks SET title=? WHERE id=?', '清理订单 /home/test/private-data', taskId);
        decided(taskId, 1, '缺少正常值的对照检查 ' + i);
      }
    }
    const page = view();
    expect(page.items).toHaveLength(30);
    expect(page.truncated).toBe(true);
    expect(JSON.stringify(page)).not.toContain('private-data');
    expect(view().items.map(item => item.id)).toEqual(page.items.map(item => item.id));
  });
});

describe('learning priorities and stop conditions', () => {
  it('sums unique matching decisions, counts roots once, and keeps unknown estimates separate from recorded zero', () => {
    const { db, task, decided, feedback, view, decide } = harness();
    const minutes = (review: string, value: number) => db.run(
      'UPDATE p1_delivery_decision_requests SET remediation_minutes=? WHERE decision_id=?', value, review);
    const recorded = '必填字段未拦截全空格';
    const zero = '遗漏了旧客户端的接口兼容检查';
    const unknown = '遗漏了撤权后的跨项目读取检查';
    const frequent = '写入时过期版本覆盖了最新记录';
    const small = '重试上限没有生效';
    for (const [label, subject] of [['cost', recorded], ['zero', zero], ['unknown', unknown],
      ['frequent', frequent], ['small', small]] as const) {
      for (const suffix of ['1', '2']) decided(task(label + suffix), 1, subject);
    }
    decided(task('frequent3'), 1, frequent);
    minutes('cost1-v1', 17);
    minutes(decided('cost1', 2, recorded, 'reject', later), 4);
    minutes(decided('cost1', 3, '另一个退回原因', 'reject', later), 999);
    minutes('zero1-v1', 0);
    minutes('small1-v1', 8);
    minutes('small2-v1', 6);
    // The same rejection can carry feedback on multiple memories, without incurring multiple interventions.
    for (const memory of ['m1', 'm2']) feedback(memory, 'unknown', ['cost1'], recorded);
    const { items } = view();
    expect(items.map(row => [row.taskCount, row.remediationMinutes, row.remediationTaskCount])).toEqual([
      [3, null, 0], [2, 21, 1], [2, 14, 2], [2, 0, 1], [2, null, 0],
    ]);
    expect(items[1]!.method.stopWhen).toContain('空白');
    expect(items[3]!.method.stopWhen).toContain('旧版');
    expect(items[4]!.method.stopWhen).toContain('越权');
    expect(new Set(items.map(row => row.method.stopWhen)).size).toBe(5);
    decide(items[1]!.id, 1, 'ready', 'chosen');
    minutes('cost1-v1', 18);
    expect(view().items[1]).toMatchObject({ changed: true, state: 'draft', remediationMinutes: 22 });
  });

  it('ranks confirmed recurrences by their recorded cost without assigning estimates from unrelated reviews', () => {
    const { db, recurring, view } = harness();
    recurring('a', 'b', 'unrelated');
    db.run("UPDATE memory_recurrences SET outcome='unrelated' WHERE root_task_id='unrelated'");
    db.run(`UPDATE p1_delivery_decision_requests SET remediation_minutes=CASE task_id WHEN 'a' THEN 6 WHEN 'b' THEN 0 ELSE 200 END`);
    expect(view().items[0]).toMatchObject({ signal: 'recurrence', taskCount: 2, remediationMinutes: 6, remediationTaskCount: 2 });
  });

  it('requires an explicit stop condition for old reviews and redacts sensitive stop instructions', () => {
    const { db, learning, proposal, item, decide, view } = readyToReview();
    expect(item.method.stopWhen).toContain('重复');
    expect(item.method.stopWhen).toContain('停止');
    expect(item.method.stopWhen).toContain('上限');
    decide(item.id, 1, 'ready', 'old');
    const { trigger, exclude, steps, checks } = item.method;
    db.run('UPDATE p1_learning_reviews SET draft_json=?', JSON.stringify({
      method: { trigger, exclude, steps, checks }, cases: item.cases,
    }));
    expect(view().items[0]).toMatchObject({ state: 'draft', changed: true, method: { stopWhen: item.method.stopWhen } });
    const edit = { projectId, action: 'edit' as const, expectedVersion: 2, cases: item.cases };
    expect(() => learning.decide(owner, proposal, { ...edit, method: { ...item.method, stopWhen: 'password=example' } }, 'unsafe'))
      .toThrow(expect.objectContaining({ code: ErrorCodes.validation }));
    const stopWhen = '若合法输入被拒绝，立即停止并记录证据';
    learning.decide(owner, proposal, { ...edit, method: { ...item.method, stopWhen } }, 'edit');
    expect(view().items[0]).toMatchObject({ state: 'draft', version: 3, changed: false, method: { stopWhen } });
  });
});
