import { afterEach, expect, it } from 'vitest';
import { migrateAuth } from '../src/auth';
import { openDatabase, type Db } from '../src/db';
import { migrateP1FalsePass } from '../src/p1/false-pass';
import { migrateP1Handoffs } from '../src/p1/handoffs';
import { migrateProjectAccess } from '../src/p1/project-access';
import { listPersonalTasks, personalEvidence, personalTask } from '../src/personal/evidence';
import { Store } from '../src/store';

const time = '2026-12-16T02:00:00Z';
const base = 'a'.repeat(40);
const commit = 'b'.repeat(40);
const databases: Db[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.raw.close(); });

function fixture() {
  const db = openDatabase(':memory:');
  databases.push(db);
  db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
    VALUES ('p','测试','local://fixture','main','/fixture','[]','[]')`);
  function add(id: string, projectId = 'p') {
    db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,
      created_at,updated_at,delivery_version) VALUES (?,?,'导入异常','private goal','employee',?,'review',?,'trace','{}',?,?,1)`,
    id, 'W-' + id, projectId, id, time, time);
  }
  add('1');
  const store = new Store(db, () => time);
  const read = () => personalEvidence(db, 'p', '1')!;
  function publish(version: number, checks: unknown, candidate = commit, kind = 'coding_delivery') {
    const e = store.insertEvidence({ taskId: '1', deliveryVersion: version, planVersionId: 'p1',
      commitSha: candidate, baseSha: base, tests: [], rangeCheck: 'pass', checks, replayCmd: 'private command', passed: true });
    store.putArtifact({ taskId: '1', deliveryVersion: version, evidenceId: e.id, kind, path: '/private/path', sha256: commit,
      baseSha: base, data: { description: 'private artifact' } });
    return e.id;
  }
  function review(version: number, evidenceId: string, decision: string, comment = '', manual = false) {
    return store.insertReview({ taskId: '1', deliveryVersion: version, evidenceId, decision, comment, scopeChange: 'none',
      ...(manual ? { manualConfirmation: { evidenceId, checkIndexes: [0] } } : {}) });
  }
  return { db, add, read, publish, review };
}

it('limits the selector and all single-task reads to the same project and top-level work', () => {
  const { db, add } = fixture();
  add('other', 'q'); add('child'); add('trial');
  db.run("UPDATE tasks SET parent_task_id='1' WHERE id='child'");
  db.run("UPDATE tasks SET trial=1 WHERE id='trial'");
  db.run("UPDATE tasks SET title='导入 token=fixture-value' WHERE id='1'");
  expect(listPersonalTasks(db, 'p')).toEqual([personalTask(db, 'p', '1')]);
  expect(JSON.stringify(listPersonalTasks(db, 'p'))).not.toContain('fixture-value');
  for (const id of ['other', 'child', 'trial']) {
    expect(personalTask(db, 'p', id)).toBeUndefined();
    expect(personalEvidence(db, 'p', id)).toBeUndefined();
  }
  for (let i = 2; i <= 65; i++) add(String(i));
  expect(listPersonalTasks(db, 'p')).toHaveLength(60);
});

it('keeps a failed check visible ahead of an unverified one and does not imply release', () => {
  const { read, publish } = fixture();
  publish(1, [{ text: '损坏的文件', result: 'fail' }, { text: '大文件', result: 'unverified' }]);
  expect(read().replyDraft).toMatch(/还没验收。.*2 项.*损坏的文件.*没通过/);
  expect(read().checks).toContain('【未验证】大文件');
});

it('separates accepting a report from verifying its effects', () => {
  const { db, read, publish, review } = fixture();
  const report = publish(1, [], base, 'report');
  review(1, report, 'accept');
  db.run("UPDATE tasks SET state='done' WHERE id='1'");
  expect(read().replyDraft).toContain('报告已验收。线上效果还要单独核实');
});

it('retains the last rejection until the new version is actually delivered, with a private retest and response draft', () => {
  const { db, read, publish, review } = fixture();
  const first = publish(1, [{ text: '导入空文件', result: 'unverified' }]);
  review(1, first, 'reject', '重试出现重复记录 token=fixture-value');
  db.run("UPDATE tasks SET delivery_version=2,state='running' WHERE id='1'");
  const rework = read();
  expect(rework.status).toBe('rejected');
  expect(rework.deliveryVersion).toBe(1);
  expect(rework.summary).toContain('第 1 版已退回');
  expect(rework.summary).toContain('第 2 版尚未交付');
  expect(rework.checks).toEqual([]);
  expect(rework.replyDraft).toContain('重试出现重复记录');
  expect(read().fingerprint).toBe(rework.fingerprint);
  const second = publish(2, [{ text: '断网重试', result: 'unverified' }]);
  db.run("UPDATE tasks SET state='review' WHERE id='1'");
  expect(read().status).toBe('needs_review');
  expect(read().deliveryVersion).toBe(2);
  expect(read().retestDraft).toContain('重试出现重复记录');
  expect(read().retestDraft).toContain('断网重试');
  review(2, second, 'partial');
  db.run("UPDATE tasks SET state='partial' WHERE id='1'");
  const partial = read();
  expect(partial.status).toBe('partial');
  expect(partial.fingerprint).not.toBe(rework.fingerprint);
  expect(partial.checks).toEqual(['【未验证】断网重试']);
  expect(JSON.stringify([rework, partial])).not.toMatch(/fixture-value|private|导入空文件/);
});

it('requires the exact reviewed candidate and manual receipt, never a newer unlinked test', () => {
  const { db, read, publish, review } = fixture();
  const e = publish(1, [{ text: '人工核对', result: 'unverified' }]);
  const id = review(1, e, 'accept', '', true);
  db.run("UPDATE tasks SET state='done' WHERE id='1'");
  const accepted = read();
  expect(accepted.status).toBe('accepted');
  expect(accepted.checks).toEqual(['【已人工核对】人工核对']);
  publish(2, [{ text: '无关结果', result: 'fail' }]);
  expect(read()).toEqual(accepted);
  db.run("UPDATE run_events SET payload_json='{}' WHERE type='delivery.manual_checked'");
  expect(read().status).toBe('unknown');
  db.run(`UPDATE evidence SET checks_json='[{"text":"检查成功","result":"pass"}]' WHERE id=?`, e);
  db.run('UPDATE reviews SET evidence_id=NULL WHERE id=?', id);
  expect(read().status).toBe('unknown');
  db.run('UPDATE reviews SET evidence_id=? WHERE id=?', e, id);
  db.run("UPDATE artifacts SET sha256=? WHERE delivery_version=1", 'c'.repeat(40));
  expect(read().status).toBe('unknown');
  expect(read().checks).toEqual([]);
});

it('distinguishes an automatic review completion, a blocked task and missing evidence from an acceptance', () => {
  const { db, read, publish, review } = fixture();
  db.run("UPDATE tasks SET work_kind='review',state='done' WHERE id='1'");
  const e = publish(1, [], base, 'report');
  expect(read().status).toBe('unknown');
  expect(read().summary).toContain('评审流程结束');
  db.run("UPDATE tasks SET state='waiting', wait_reason='publish' WHERE id='1'");
  expect(read().status).toBe('blocked');
  expect(read().summary).toContain('发布结果待核对');
  db.run("UPDATE tasks SET state='done', wait_reason=NULL WHERE id='1'");
  review(1, e, 'accept');
  db.run("UPDATE evidence SET checks_json='malformed'");
  expect(read().status).toBe('unknown');
  db.run("DELETE FROM evidence");
  expect(read().status).toBe('unknown');
});

it('does not promote empty or failed coding checks, even if an acceptance was recorded', () => {
  const { db, read, publish, review } = fixture();
  const e = publish(1, []);
  review(1, e, 'accept');
  db.run("UPDATE tasks SET state='done' WHERE id='1'");
  expect(read().status).toBe('unknown');
  const checks = Array.from({ length: 18 }, () => ({ text: '自动检查', result: 'pass' }));
  checks.push({ text: '数据不一致 密码：hidden-value', result: 'fail' });
  db.run('UPDATE evidence SET checks_json=? WHERE id=?', JSON.stringify(checks), e);
  const result = read();
  expect(result.status).toBe('unknown');
  expect(result.checks).toHaveLength(16);
  expect(result.checks[0]).toContain('数据不一致');
  expect(result.retestDraft).toContain('数据不一致');
  expect(JSON.stringify(result)).not.toContain('hidden-value');
});

it('reopens a disputed acceptance and distinguishes pending handoff from actual transfer without copying notes', () => {
  const { db, read, publish, review } = fixture();
  migrateAuth(db); migrateProjectAccess(db); migrateP1FalsePass(db); migrateP1Handoffs(db);
  for (const id of ['sender','recipient']) db.run("INSERT INTO auth_users VALUES (?, 'https://identity.invalid', ?, ?)", id, id, id);
  db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES('p','sender','owner'),('p','recipient','member')");
  const e = publish(1, [{ text: '文件导入', result: 'pass' }]);
  const decision = review(1, e, 'accept');
  db.run("UPDATE tasks SET state='done', responsible_user_id='sender' WHERE id='1'");
  expect(read().status).toBe('accepted');
  db.run("INSERT INTO p1_false_pass_marks VALUES('p','1',1,?,1,1)", decision);
  expect(read().status).toBe('disputed');
  db.run("INSERT INTO p1_work_handoffs VALUES('h','1','sender','recipient','sender','hash','private note',?,NULL,'pending')", time);
  const pending = read();
  expect(pending.handoff).toContain('待确认');
  const unavailable = () => {
    const proof = read();
    expect(proof.handoff).toContain('暂不可接收');
    expect(proof.replyDraft).toContain(proof.handoff);
    expect(proof.fingerprint).not.toBe(pending.fingerprint);
    expect(JSON.stringify(proof)).not.toMatch(/private|sender|recipient/);
  };
  db.run("UPDATE p1_project_members SET role='viewer' WHERE user_id='recipient'");
  unavailable();
  db.run("DELETE FROM p1_project_members WHERE user_id='recipient'");
  unavailable();
  db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES('p','recipient','member')");
  db.run("UPDATE p1_project_members SET role='member' WHERE user_id='sender'");
  unavailable();
  db.run("UPDATE p1_project_members SET role='owner' WHERE user_id='sender'");
  db.run("UPDATE tasks SET responsible_user_id=NULL WHERE id='1'");
  unavailable();
  db.run("UPDATE tasks SET responsible_user_id='sender' WHERE id='1'");
  expect(read().fingerprint).toBe(pending.fingerprint);
  db.run("UPDATE p1_work_handoffs SET state='accepted'");
  db.run("UPDATE tasks SET responsible_user_id='recipient' WHERE id='1'");
  expect(read().handoff).toContain('负责人已更新');
  expect(read().fingerprint).not.toBe(pending.fingerprint);
  expect(JSON.stringify(read())).not.toContain('private');
  db.run("UPDATE p1_false_pass_marks SET active=0");
  expect(read().status).toBe('accepted');
});
