import { describe, expect, it } from 'vitest';
import { RETROSPECTIVE_PROMPT_VERSION } from '../src/p1/retrospective-prompt';
import { DeliveryEventV1, sha256 } from '@starmeta-ai/contracts/rd';
import { migrateAuth } from '../src/auth/repository';
import { openDatabase, type Db } from '../src/db';
import { migrateP1DeliveryComments } from '../src/p1/delivery-comments';
import { migrateP1DeliveryDecisions } from '../src/p1/delivery-decisions';
import { migrateP1Growth, P1Growth } from '../src/p1/growth';
import { migrateProjectAccess, SqliteProjectAccess } from '../src/p1/project-access';
import { ensureEmployeeProjectPermissions } from '../src/p1/employee-project-permissions';
import { migrateP1FailureRetrospectives, migrateP1Retrospective, migrateP1TaskLearnings } from '../src/p1/retrospective-schema';
import { FakeRetrospectiveRuntime, P1Retrospectives } from '../src/p1/retrospective';
import { failureRetrospectiveViews, recordFailureRetrospectiveEvent } from '../src/p1/failure-retrospective';
import { employeeStats } from '../src/control-plane/employee-stats';
import { onSessionSettled } from '../src/control-plane/sessions';
import type { ControlPlaneDeps } from '../src/control-plane/deps';
import { Store } from '../src/store';
import { KnowledgeStore } from '../src/knowledge-store';
import type { AgentkitMemory } from '../src/knowledge/agentkit-memory';
import { buildRetrospectiveRound } from '../src/p1/retrospective-prompt';

const at = '2026-12-10T01:00:00.000Z';
const enabledAt = '2026-12-10T00:00:00.000Z';
const baseSha = '1'.repeat(40);
const commitSha = '2'.repeat(40);
const reviewer = 'reviewer-id';

interface SeedOptions { enabled?: boolean; decision?: 'accept' | 'reject' }

function seed(options: SeedOptions = {}) {
  const db = openDatabase(':memory:');
  db.tx(() => {
    migrateAuth(db);
    migrateProjectAccess(db);
    migrateP1DeliveryDecisions(db);
    migrateP1DeliveryComments(db);
    migrateP1Growth(db);
    migrateP1Retrospective(db);
    migrateP1TaskLearnings(db);
  });
  db.run("INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)", reviewer, 'https://id.example.test', reviewer, 'Reviewer');
  db.run("INSERT INTO auth_users(id,issuer,sub,display_name) VALUES ('owner-id','https://id.example.test','owner-sub','Owner')");
  db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json,settings_json)
    VALUES ('prj_1','Demo','https://repo.example.invalid','main','fixture','[]','[]',?)`,
  JSON.stringify({ retrospective: { enabled: options.enabled !== false, enabledAt: options.enabled === false ? null : enabledAt } }));
  db.run(`INSERT INTO employees(id,name,template_id,state,caps_json,created_at,updated_at)
    VALUES ('emp_1','员工','fullstack-engineer','ready','{}',?,?)`, at, at);
  db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at,responsible_user_id,root_task_id)
    VALUES ('task_1','T-1','复盘夹具','修复健康检查的超时重试【依赖】','emp_1','prj_1','review','branch-1','trace-1','{}',?,?,'owner-id',NULL)`, at, at);
  db.run(`INSERT INTO plan_versions(id,task_id,version,goal,context_json,stages_json,acceptance_json,allowed_paths_json,
      forbidden_json,delivery,plan_hash,status,acceptance_checks_json)
    VALUES ('plan_1','task_1',1,'修复健康检查','{}',?,'[]','["src/**"]','[]','diff',?, 'published','[]')`,
  JSON.stringify([{ name: '实现重试', detail: '补齐超时分支' }]), sha256('plan'));
  db.run(`INSERT INTO evidence(id,task_id,delivery_version,plan_version_id,commit_sha,base_sha,tests_json,range_check,checks_json,replay_cmd,passed,created_at)
    VALUES ('ev_1','task_1',1,'plan_1',?,?,'[]','pass','[]','fixture',1,?)`, commitSha, baseSha, at);
  const decision = options.decision ?? 'reject';
  db.run(`INSERT INTO reviews(id,task_id,delivery_version,evidence_id,decision,comment,scope_change,decided_by,decided_at)
    VALUES ('rev_1','task_1',1,'ev_1',?,?,'none',?,?)`,
  decision, decision === 'reject' ? '请在边界测试覆盖超时重试。' : '通过。', reviewer, at);
  db.run(`INSERT INTO p1_delivery_decision_requests(actor_kind,actor_issuer,actor_subject,project_id,task_id,delivery_version,
      idempotency_key,request_hash,decision_id,response_json)
    VALUES ('user','https://id.example.test',?,'prj_1','task_1',1,'key-1','hash','rev_1','{}')`, reviewer);
  db.run(`INSERT INTO p1_delivery_comments(id,project_id,task_id,delivery_version,base_sha,commit_sha,path,side,line,text,
      author_user_id,created_at,review_id,idempotency_key,request_hash)
    VALUES ('c_1','prj_1','task_1',1,?,?, 'src/a.ts','new',12,'超时分支没有测试','${reviewer}',?, 'rev_1','c-key','c-hash')`,
  baseSha, commitSha, at);
  db.run(`INSERT INTO artifacts(id,task_id,evidence_id,delivery_version,kind,path,sha256,base_sha,data_json)
    VALUES ('delivery_1','task_1','ev_1',1,'coding_delivery','',?,?,?)`,
  commitSha, baseSha, JSON.stringify({ codingArtifacts: { status: 'available', files: [
    { path: 'src/a.ts', additions: 12, deletions: 3, binary: false }, { path: 'assets/logo.png', additions: null, deletions: null, binary: true },
  ] } }));
  const event = DeliveryEventV1.parse({
    schemaVersion: 1, eventId: 'evt_1', kind: decision === 'accept' ? 'delivery.accepted' : 'delivery.rejected',
    projectId: 'prj_1', taskId: 'task_1', deliveryVersion: 1, responsibleUserId: 'owner-id',
    actor: { kind: 'user', subjectId: reviewer }, traceId: 'trace-1', occurredAt: at, payload: { decisionId: 'rev_1' },
  });
  db.run('INSERT INTO p1_domain_events(event_id,project_id,task_id,kind,envelope_json) VALUES (?,?,?,?,?)',
    event.eventId, event.projectId, event.taskId, event.kind, JSON.stringify(event));
  new Store(db, () => at).bindEmployeeProject('emp_1', 'prj_1');
  return db;
}

function harness(responses: Array<string | Error> = [], options: SeedOptions = {}) {
  const db = seed(options);
  const runtime = new FakeRetrospectiveRuntime(responses);
  const events: Array<{ taskId: string; type: string; payload: unknown }> = [];
  const clock = { at: '2026-12-10T02:00:00.000Z' };
  const retrospectives = new P1Retrospectives(db, runtime, { now: () => clock.at, emitEvent: (event) => events.push(event) });
  return { db, runtime, events, retrospectives, clock };
}

const rows = (db: Db, table: string) => db.all<{ state: string; reason_code: string | null; attempts: number }>(
  `SELECT state,reason_code,attempts FROM ${table}`);

const supported = { category: 'coding', evidence: ['decision'], futureValue: { score: 0.9, why: '可复用' } };
const caller = { kind: 'user', issuer: 'https://id.example.test', subjectId: 'owner-id', traceId: 'check' } as const;

describe('P1 retrospective (F4)', () => {
  it('queues an accepted or rejected decision and writes proposed lessons plus lineage', async () => {
    const { db, runtime, events, retrospectives } = harness([
      JSON.stringify({ lessons: [
        { text: '超时分支必须补边界测试', scope: 'project', ...supported },
        { text: '先写失败用例再修', scope: 'employee', ...supported },
      ] }),
    ]);
    try {
      expect(retrospectives.enqueue()).toEqual({ queued: 1, skipped: 0 });
      expect(await retrospectives.drain()).toEqual({ processed: 1 });
      const memories = db.all<{ text: string; state: string; scope: string; origin_project_id: string }>(
        'SELECT text,state,scope,origin_project_id FROM memories ORDER BY id');
      expect(memories).toHaveLength(2);
      expect(memories.every((row) => row.state === 'proposed' && row.origin_project_id === 'prj_1')).toBe(true);
      expect(memories.map((row) => row.scope).sort()).toEqual(['employee', 'project']);
      expect(db.all('SELECT * FROM p1_retrospective_sources')).toHaveLength(2);
      expect(rows(db, 'p1_retrospectives')).toMatchObject([{ state: 'succeeded' }]);
      expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM p1_growth_activity WHERE kind='lesson.retrospective'")?.n).toBe(2);
      expect(events.map((event) => event.type)).toEqual(['retrospective.proposed']);
      expect(events[0]?.payload).toMatchObject({ count: 2, promptVersion: RETROSPECTIVE_PROMPT_VERSION });
      // 员工范围的经验不进工作项“待确认经验”，但时间线能看到。
      expect(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM p1_retrospective_sources rs JOIN memories m ON m.id=rs.memory_id WHERE m.scope='employee'`)?.n).toBe(1);
      expect(runtime.inputs[0]).toContain('修复健康检查');
      expect(runtime.inputs[0]).toContain('超时分支没有测试');
      expect(runtime.inputs[0]).toContain('实现重试');
    } finally { db.raw.close(); }
  });

  it('is idempotent, skips when disabled or without a runtime, and never starts a model call', async () => {
    const { db, retrospectives } = harness([], { enabled: false });
    try {
      expect(retrospectives.enqueue()).toEqual({ queued: 0, skipped: 1 });
      expect(await retrospectives.drain()).toEqual({ processed: 0 });
      expect(retrospectives.enqueue().queued).toBe(0);
    } finally { db.raw.close(); }
    const withoutRuntime = seed();
    try {
      const noRuntime = new P1Retrospectives(withoutRuntime, undefined);
      expect(noRuntime.enqueue()).toEqual({ queued: 0, skipped: 1 });
      expect(rows(withoutRuntime, 'p1_retrospectives')).toMatchObject([{ state: 'skipped', reason_code: 'runtime_unavailable' }]);
    } finally { withoutRuntime.raw.close(); }
  });

  it('keeps proposals pending even when the project does not require confirmation', async () => {
    const { db, retrospectives } = harness([JSON.stringify({ lessons: [{ text: '复盘也要等确认', scope: 'project', ...supported }] })]);
    try {
      db.run('UPDATE projects SET settings_json=? WHERE id=?', JSON.stringify({ memory: { requireConfirm: false },
        retrospective: { enabled: true, enabledAt } }), 'prj_1');
      retrospectives.enqueue();
      await retrospectives.drain();
      expect(db.get("SELECT state FROM memories WHERE text='复盘也要等确认'")).toEqual({ state: 'proposed' });
    } finally { db.raw.close(); }
  });

  it('retries once and then fails closed without touching the task, delivery or review', async () => {
    const { db, retrospectives, clock } = harness([new Error('boom'), new Error('boom again')]);
    try {
      retrospectives.enqueue();
      await retrospectives.drain();
      expect(rows(db, 'p1_retrospectives')).toMatchObject([{ state: 'queued', attempts: 1 }]);
      clock.at = '2026-12-10T02:02:00.000Z';
      await retrospectives.drain();
      expect(rows(db, 'p1_retrospectives')).toMatchObject([{ state: 'failed', reason_code: 'runtime_failed', attempts: 2 }]);
      expect(db.get("SELECT state FROM tasks WHERE id='task_1'")).toEqual({ state: 'review' });
      expect(db.get("SELECT decision FROM reviews WHERE id='rev_1'")).toEqual({ decision: 'reject' });
    } finally { db.raw.close(); }
  });

  it('treats invalid or oversized output as invalid_output and only succeeds with zero lessons', async () => {
    const invalid = harness(['not json at all', 'still not json']);
    try {
      invalid.retrospectives.enqueue();
      await invalid.retrospectives.drain();
      expect(rows(invalid.db, 'p1_retrospectives')).toMatchObject([{ state: 'queued', reason_code: 'invalid_output' }]);
      invalid.clock.at = '2026-12-10T02:02:00.000Z';
      await invalid.retrospectives.drain();
      expect(rows(invalid.db, 'p1_retrospectives')).toMatchObject([{ state: 'failed', reason_code: 'invalid_output' }]);
      expect(invalid.db.get('SELECT COUNT(*) AS n FROM memories')).toEqual({ n: 0 });
    } finally { invalid.db.raw.close(); }
    const empty = harness(['{"lessons":[]}']);
    try {
      empty.retrospectives.enqueue();
      await empty.retrospectives.drain();
      expect(rows(empty.db, 'p1_retrospectives')).toMatchObject([{ state: 'succeeded' }]);
      expect(empty.events[0]?.payload).toMatchObject({ count: 0, summary: '员工复盘未提出新经验' });
    } finally { empty.db.raw.close(); }
    const tooMany = harness(['{"lessons":[{"text":"1","scope":"project"},{"text":"2","scope":"project"},{"text":"3","scope":"project"},{"text":"4","scope":"project"}]}']);
    try {
      tooMany.retrospectives.enqueue();
      await tooMany.retrospectives.drain();
      expect(rows(tooMany.db, 'p1_retrospectives')).toMatchObject([{ state: 'queued', reason_code: 'invalid_output' }]);
    } finally { tooMany.db.raw.close(); }
  });

  it('drops duplicate lessons and skips the write when the switch closes mid-run', async () => {
    const { db, retrospectives, events } = harness([
      JSON.stringify({ lessons: ['超时分支必须补边界测试', '  超时分支必须补边界测试  '].map(text => ({ text, scope: 'project', ...supported })) }),
    ]);
    try {
      db.run("INSERT INTO memories(id,scope,scope_ref,text,state,revision,version,source_kind,created_at,updated_at,origin_project_id) VALUES ('mem_old','project','prj_1','超时分支必须补边界测试','proposed',1,1,'manual',?,?,'prj_1')", at, at);
      retrospectives.enqueue();
      await retrospectives.drain();
      // 两条候选都与已有经验重复，全部丢弃：只留下原有那一条。
      expect(db.get('SELECT COUNT(*) AS n FROM memories')).toEqual({ n: 1 });
      expect(events[0]?.payload).toMatchObject({ count: 0 });
    } finally { db.raw.close(); }
    const closed = harness([JSON.stringify({ lessons: [{ text: '同时关闭也要丢弃', scope: 'project', ...supported }] })]);
    try {
      closed.retrospectives.enqueue();
      closed.db.run('UPDATE projects SET settings_json=? WHERE id=?', JSON.stringify({ retrospective: { enabled: false, enabledAt } }), 'prj_1');
      await closed.retrospectives.drain();
      expect(rows(closed.db, 'p1_retrospectives')).toMatchObject([{ state: 'skipped', reason_code: 'disabled' }]);
      expect(closed.db.get('SELECT COUNT(*) AS n FROM memories')).toEqual({ n: 0 });
      expect(closed.runtime.inputs).toEqual([]);
    } finally { closed.db.raw.close(); }
  });

  it.each(['suspended', 'opted_out_then_in', 'deleted', 'revoked'] as const)('does not send queued review data after %s', async reason => {
    const { db, retrospectives, runtime } = harness();
    try {
      retrospectives.enqueue();
      if (reason === 'suspended') db.run("UPDATE employee_projects SET status='suspended'");
      if (reason === 'deleted') db.run('UPDATE tasks SET deleted_at=?', at);
      if (reason === 'opted_out_then_in') db.run('UPDATE projects SET settings_json=?',
        JSON.stringify({ retrospective: { enabled: true, enabledAt: '2026-12-10T01:30:00.000Z' } }));
      if (reason === 'revoked') {
        ensureEmployeeProjectPermissions(db);
        db.run('UPDATE employee_project_permissions SET can_read=0');
      }
      await retrospectives.drain();
      expect(runtime.inputs).toEqual([]);
      expect(rows(db, 'p1_retrospectives')).toMatchObject([{ state: 'skipped', reason_code: 'disabled' }]);
    } finally { db.raw.close(); }
  });

  it('refuses to reclaim a lost lease after the attempt cap', async () => {
    const { db, retrospectives } = harness(['{"lessons":[]}']);
    try {
      retrospectives.enqueue();
      db.run(`UPDATE p1_retrospectives SET state='running', attempts=2, lease_until='2026-12-10T00:30:00.000Z'`);
      expect(await retrospectives.drain()).toEqual({ processed: 0 });
      expect(rows(db, 'p1_retrospectives')).toMatchObject([{ state: 'failed', reason_code: 'interrupted', attempts: 2 }]);
    } finally { db.raw.close(); }
  });

  it('keeps the assembled prompt within 16 KB and reports changed files without code content', async () => {
    const { db, runtime, retrospectives } = harness(['{"lessons":[]}']);
    try {
      const huge = '长'.repeat(4000);
      db.run('UPDATE tasks SET goal=? WHERE id=?', huge, 'task_1');
      db.run('UPDATE reviews SET comment=? WHERE id=?', huge, 'rev_1');
      retrospectives.enqueue();
      await retrospectives.drain();
      const prompt = runtime.inputs[0] ?? '';
      expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(16 * 1024);
      expect(prompt).toContain('src/a.ts');
      expect(prompt).toContain('binary');
      expect(prompt).not.toContain('const secret');
    } finally { db.raw.close(); }
  });


  it('keeps legacy and partial lessons out of memory and excludes other employees from the input', async () => {
    const { db, runtime, retrospectives, clock } = harness([JSON.stringify({ lessons: [
      { text: '旧版无凭据', scope: 'project' },
      { text: '不完整的依据', scope: 'employee', ...supported, evidence: [] },
      { text: '没有对应原文的冲突', scope: 'employee', ...supported, conflictsWith: 1 },
    ] })]);
    try {
      const store = new Store(db, () => clock.at);
      store.bindEmployeeProject('emp_1', 'prj_1');
      const other = store.knowledge.createMemory({ text: '别人的私有记录', scope: 'employee', scopeRef: 'emp_2', state: 'active', sourceKind: 'manual' });
      db.run("UPDATE memories SET origin_project_id='prj_1' WHERE id=?", other.id);
      retrospectives.enqueue();
      await retrospectives.drain();
      expect(runtime.inputs[0]).not.toContain(other.text);
      expect(db.all('SELECT * FROM p1_retrospective_sources')).toHaveLength(0);
      expect(db.all("SELECT id FROM memories WHERE state='proposed'")).toHaveLength(0);
      const notes = employeeStats({ store }, 'emp_1', 30, ['prj_1'], new Date(clock.at)).evolution.filter(item => item.type === 'noted');
      expect(notes).toHaveLength(2);
      expect(notes.every(item => !item.memory && item.futureScore === undefined && item.evidence?.length === 0)).toBe(true);
    } finally { db.raw.close(); }
  });

  it('excludes references dropped to keep a large prompt within its byte budget', () => {
    const { prompt, input } = buildRetrospectiveRound({ goal: '检查超时', decision: { kind: 'reject', comment: '补测试' }, plan: null,
      comments: Array.from({ length: 20 }, (_, i) => ({ path: 'main.ts', line: i, text: '长'.repeat(300) })),
      changedFiles: null, existingLessons: Array.from({ length: 20 }, (_, i) => '规则' + i + '字'.repeat(180)) });
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(16384);
    expect(prompt).toContain('补测试');
    expect(input.comments.length).toBeLessThan(20);
    expect(prompt).toContain('main.ts:' + (input.comments.length - 1) + ' ');
    expect(prompt).not.toContain('main.ts:' + input.comments.length + ' ');
    expect(prompt).not.toContain('规则' + input.existingLessons.length + '字');
  });

  it('T5: routes lessons by evidence, future value and conflict, and pauses when the model is unavailable', async () => {
    const lessons = JSON.stringify({ lessons: [
      { text: '超时分支必须补边界测试', scope: 'project', category: 'coding', evidence: ['comment:1', 'decision'], futureValue: { score: 0.9, why: '本项目所有超时逻辑都适用' }, conflictsWith: null },
      { text: '这次的变量名可以更短', scope: 'employee', category: 'coding', evidence: ['decision'], futureValue: { score: 0.3, why: '只和这次改动有关' }, conflictsWith: null },
      { text: '计划里写清不会动的范围', scope: 'employee', category: 'description', evidence: ['comment:99'], futureValue: { score: 0.8, why: '所有计划都适用' }, conflictsWith: null },
    ] });
    const { db, retrospectives, events, clock } = harness([new Error('model down'), lessons]);
    try {
      const existing = new KnowledgeStore(db, () => '2026-12-10T01:00:00.000Z').createMemory({ scope: 'project', scopeRef: 'prj_1', text: '超时分支不用单独测试', state: 'active', sourceKind: 'session_summary', sessionId: 'task_1' });
      db.run('UPDATE memories SET origin_project_id=? WHERE id=?', 'prj_1', existing.id);
      retrospectives.enqueue();
      await retrospectives.drain();
      expect(events.map((event) => event.type)).toEqual(['retrospective.paused']);
      expect(events[0]?.payload).toMatchObject({ reasonCode: 'runtime_failed' });
      expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM p1_task_learnings')?.n).toBe(0);
      clock.at = '2026-12-10T02:02:00.000Z';
      await retrospectives.drain();
      const learnings = db.all<{ category: string; text: string; state: string; future_score: number; memory_id: string | null; conflict_memory_id: string | null; evidence_json: string }>(
        'SELECT category,text,state,future_score,memory_id,conflict_memory_id,evidence_json FROM p1_task_learnings ORDER BY future_score DESC');
      expect(learnings.map((row) => [row.text, row.state])).toEqual([['超时分支必须补边界测试', 'remembered'], ['这次的变量名可以更短', 'noted']]);
      expect(JSON.parse(learnings[0]!.evidence_json)).toEqual(['comment:1', 'decision']);
      expect(learnings[0]!.memory_id).not.toBeNull();
      expect(learnings[1]!.memory_id).toBeNull();
      // 低于阈值与没有证据的经验都不生成记忆。
      expect(db.all<{ text: string }>("SELECT text FROM memories WHERE state='proposed'").map((row) => row.text)).toEqual(['超时分支必须补边界测试']);
    } finally { db.raw.close(); }
  });

  it('shows current memory states to the employee’s project and drops unrelated or withdrawn text', async () => {
    const { db, retrospectives, clock } = harness([JSON.stringify({ lessons: [
      { text: '超时分支要覆盖边界', scope: 'employee', category: 'coding', evidence: ['decision'], futureValue: { score: 0.9, why: '防止回归' }, conflictsWith: null },
      { text: '只记录本次改动', scope: 'project', category: 'coding', evidence: ['decision'], futureValue: { score: 0.2, why: '仅本次' }, conflictsWith: null },
    ] })]);
    try {
      const store = new Store(db, () => clock.at);
      store.bindEmployeeProject('emp_1', 'prj_1');
      const stats = () => employeeStats({ store }, 'emp_1', 30, ['prj_1'], new Date(clock.at)).evolution;
      retrospectives.enqueue();
      await retrospectives.drain();
      const lesson = db.get<{ id: string }>("SELECT id FROM memories WHERE state='proposed'")!;
      expect(stats()).toContainEqual(expect.objectContaining({ type: 'learn', memory: { id: lesson.id, state: 'proposed', version: 1 } }));
      const record = store.knowledge.changeMemory(store.knowledge.mustMemory(lesson.id), 'confirm');
      expect(stats().filter(item => item.type === 'learn')).toMatchObject([{ memory: { state: 'active' } }]);
      db.run("UPDATE memories SET text='纠正后的超时约定', revision=2, version=version+1 WHERE id=?", lesson.id);
      expect(stats().filter(item => item.type === 'learn')).toMatchObject([{ text: '纠正后的超时约定' }]);
      db.run(`INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json,settings_json)
        VALUES ('other','Other','https://repo.example.invalid/other','main','other','[]','[]','{}')`);
      const other = store.knowledge.createMemory({ scope: 'employee', scopeRef: 'emp_1', text: '其他项目的经验', state: 'active', sourceKind: 'session_summary' });
      db.run("UPDATE memories SET origin_project_id='other' WHERE id=?", other.id);
      expect(JSON.stringify(stats())).not.toContain(other.text);
      store.knowledge.changeMemory(store.knowledge.mustMemory(lesson.id), 'forget');
      expect(stats().some(item => item.type === 'noted')).toBe(true);
      expect(JSON.stringify(stats())).not.toContain(record.text);
      expect(JSON.stringify(stats())).not.toContain('纠正后的超时约定');
      db.run("UPDATE memories SET state='purged',text='' WHERE id=?", lesson.id);
      expect(JSON.stringify(stats())).not.toContain(record.text);
    } finally { db.raw.close(); }
  });

  it('T5: marks a lesson that contradicts an existing memory as pending conflict without changing the old memory', async () => {
    const { db, retrospectives } = harness([JSON.stringify({ lessons: [
      { text: '提交信息用英文', scope: 'project', category: 'description', evidence: ['decision'], futureValue: { score: 0.7, why: '团队约定' }, conflictsWith: 1 },
    ] })]);
    try {
      const existing = new KnowledgeStore(db, () => '2026-12-10T01:00:00.000Z').createMemory({ scope: 'project', scopeRef: 'prj_1', text: '提交信息写中文并说明原因', state: 'active', sourceKind: 'session_summary', sessionId: 'task_1' });
      db.run('UPDATE memories SET origin_project_id=? WHERE id=?', 'prj_1', existing.id);
      retrospectives.enqueue();
      await retrospectives.drain();
      const row = db.get<{ state: string; conflict_memory_id: string; memory_id: string }>('SELECT state,conflict_memory_id,memory_id FROM p1_task_learnings');
      expect(row).toMatchObject({ state: 'pending_conflict', conflict_memory_id: existing.id });
      expect(db.get('SELECT state FROM memories WHERE id=?', existing.id)).toEqual({ state: 'active' });
      expect(db.get('SELECT state FROM memories WHERE id=?', row!.memory_id)).toEqual({ state: 'proposed' });
      db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_1','owner-id','owner')");
      const growth = new P1Growth(db, new SqliteProjectAccess(db));
      const detail = () => growth.memoryDetails({ kind: 'user', issuer: 'https://id.example.test', subjectId: 'owner-id', traceId: 'check' },
        { projectId: 'prj_1', memoryId: row!.memory_id });
      expect(detail().requiresConflictReview).toBe(true);
      expect(JSON.stringify(detail())).not.toContain(existing.text);
      db.run("UPDATE memories SET state='forgotten' WHERE id=?", existing.id);
      expect(detail().requiresConflictReview).toBe(false);
    } finally { db.raw.close(); }
  });
});

describe('Versioned growth conflict decisions', () => {
  async function pending() {
    const { db, retrospectives, clock } = harness([JSON.stringify({ lessons: [
      { text: '提交信息写英文', scope: 'project', ...supported, conflictsWith: 1 },
      { text: '提交信息写双语', scope: 'project', ...supported, conflictsWith: 1 },
      { text: '我的提交信息写英文', scope: 'employee', ...supported, conflictsWith: 1 },
    ] })]);
    const now = () => clock.at;
    const store = new Store(db, now);
    store.bindEmployeeProject('emp_1', 'prj_1');
    const old = store.knowledge.createMemory({ scope: 'project', scopeRef: 'prj_1', text: '提交信息写中文', state: 'active', sourceKind: 'manual' });
    db.run("UPDATE memories SET origin_project_id='prj_1' WHERE id=?", old.id);
    db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_1','owner-id','owner')");
    retrospectives.enqueue();
    await retrospectives.drain();
    const calls: string[] = [];
    const cloud = {
      enabled: () => true, bindingHash: () => 'binding',
      async synchronize(_project: string, _previous: unknown, current: { id: string; state: string }, allowed: () => boolean) {
        expect(db.raw.isTransaction).toBe(false);
        expect(allowed()).toBe(true);
        calls.push(current.id);
        return current.state === 'forgotten' ? 'removal_requested' : 'submitted';
      },
    } as unknown as AgentkitMemory;
    const growth = new P1Growth(db, new SqliteProjectAccess(db), now, cloud);
    const scope = { projectId: 'prj_1', employeeId: 'emp_1' };
    const history = () => growth.growthHistory(caller, scope).items.filter(item => item.kind === 'lesson.retrospective');
    const byText = (text: string) => db.get<{ id: string }>('SELECT id FROM memories WHERE text=?', text)!.id;
    const input = { projectId: 'prj_1', memoryId: byText('提交信息写英文'), expectedVersion: 1,
      action: 'resolve_conflict', choice: 'replace', previousMemoryId: old.id, previousVersion: 1 } as const;
    return { db, growth, store, calls, old, input, history, byText, clock };
  }

  it('checks the employee assignment even for a direct memory ID or a repeated conflict decision', async () => {
    const { db, growth, input, byText } = await pending();
    try {
      db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_1',?,'approver')", reviewer);
      const approver = { ...caller, subjectId: reviewer };
      const ref = { projectId: input.projectId, memoryId: byText('我的提交信息写英文') };
      const decision = { ...input, ...ref, choice: 'keep' } as const;
      expect(growth.memoryDetails(approver, ref).requiresConflictReview).toBe(true);
      db.run("UPDATE employee_projects SET status='suspended'");
      expect(() => growth.memoryDetails(approver, ref)).toThrow();
      expect(() => growth.recurrence(approver, { ...ref, revision: 1 })).toThrow();
      expect(() => growth.decideMemory(approver, decision, 'scoped')).toThrow();
      // Project-scoped guidance remains accessible independently of one employee's assignment.
      expect(growth.memoryDetails(approver, input).scope).toBe('project');
      db.run("UPDATE employee_projects SET status='ready'");
      expect(growth.decideMemory(approver, decision, 'scoped').state).toBe('forgotten');
      db.run("UPDATE employee_projects SET status='suspended'");
      expect(() => growth.decideMemory(approver, decision, 'scoped')).toThrow();
    } finally { db.raw.close(); }
  });

  it('checks both versions and the original link before changing either memory, even during a retry', async () => {
    const { db, growth, store, input, old, history, calls, byText } = await pending();
    try {
      expect(history()).toHaveLength(3);
      expect(history().find(item => item.memoryId === input.memoryId)).toMatchObject({
        canConfirm: false, canForget: true, conflict: { id: old.id, version: 1, text: old.text, canReplace: true },
      });
      expect(() => growth.decideMemory(caller, { projectId: 'prj_1', memoryId: input.memoryId, expectedVersion: 1, action: 'confirm' }, 'direct')).toThrow(/对照/);
      for (const changed of [{ previousVersion: 2 }, { expectedVersion: 2 }, { previousMemoryId: input.memoryId }]) {
        expect(() => growth.decideMemory(caller, { ...input, ...changed }, 'stale')).toThrow(/变化/);
      }
      const personal = byText('我的提交信息写英文');
      expect(history().find(item => item.memoryId === personal)?.conflict?.canReplace).toBe(false);
      expect(() => growth.decideMemory(caller, { ...input, memoryId: personal }, 'scope')).toThrow(/范围/);
      const kept = await growth.decideAndSync(caller, { ...input, choice: 'keep' }, 'pick');
      expect(kept).toMatchObject({ id: input.memoryId, state: 'forgotten', version: 2 });
      expect(kept.replaced).toBeUndefined();
      expect(calls).toEqual([]);
      expect(store.knowledge.mustMemory(old.id)).toMatchObject({ state: 'active', version: 1 });
      expect(() => growth.decideMemory(caller, input, 'pick')).toThrow(/请求键/);
      db.run("DELETE FROM p1_project_members WHERE user_id='owner-id'");
      expect(() => growth.decideMemory(caller, { ...input, choice: 'keep' }, 'pick')).toThrow();
    } finally { db.raw.close(); }
  });

  it('rolls back both changes on failure and only syncs a committed pair once, even for sibling proposals', async () => {
    const { db, growth, store, calls, old, input, history, byText, clock } = await pending();
    try {
      const activity = () => db.all('SELECT * FROM p1_growth_activity');
      const before = activity();
      db.exec(`CREATE TRIGGER fail_activation BEFORE UPDATE OF state ON memories WHEN NEW.state='active'
        BEGIN SELECT RAISE(ABORT,'simulated indexing failure'); END`);
      await expect(growth.decideAndSync(caller, input, 'replace')).rejects.toThrow(/simulated/);
      expect(store.knowledge.mustMemory(old.id)).toMatchObject({ state: 'active', version: 1 });
      expect(store.knowledge.mustMemory(input.memoryId)).toMatchObject({ state: 'proposed', version: 1 });
      expect(activity()).toEqual(before);
      expect(calls).toEqual([]);
      db.exec('DROP TRIGGER fail_activation');
      const receipt = await growth.decideAndSync(caller, input, 'replace');
      expect(receipt).toMatchObject({ id: input.memoryId, state: 'active', version: 2, agentkit: 'submitted',
        replaced: { id: old.id, version: 2, state: 'forgotten', agentkit: 'removal_requested' } });
      expect(await growth.decideAndSync(caller, input, 'replace')).toEqual(receipt);
      expect(calls).toEqual([old.id, input.memoryId]);
      const sibling = byText('提交信息写双语');
      expect(history().find(item => item.memoryId === sibling)?.conflict?.id).toBe(input.memoryId);
      expect(employeeStats({ store }, 'emp_1', 30, ['prj_1'], new Date(clock.at)).evolution
        .find(item => item.memory?.id === sibling)?.conflict?.id).toBe(input.memoryId);
      expect(() => growth.decideMemory(caller, { ...input, memoryId: sibling }, 'older')).toThrow(/变化/);
      for (const [id, action] of [[sibling, 'confirm'], [old.id, 'restore']] as const) {
        expect(() => store.knowledge.changeMemory(store.knowledge.mustMemory(id), action)).toThrow(/对照/);
      }
    } finally { db.raw.close(); }
  });
});

function failureFixture(reasonCode = 'verification_failed', enabled = true) {
  const db = seed({ enabled });
  db.tx(() => migrateP1FailureRetrospectives(db));
  db.exec(`DELETE FROM p1_domain_events; DELETE FROM p1_delivery_comments; DELETE FROM p1_delivery_decision_requests;
    DELETE FROM reviews; DELETE FROM artifacts; DELETE FROM evidence;
    UPDATE tasks SET state='failed',delivery_version=0,plan_version_id='plan_1',checkpoint='verify' WHERE id='task_1';
    INSERT INTO workflow_instances(id,task_id,definition_id,status,created_at) VALUES ('wf','task_1','fixture','failed','${at}');
    INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,end_reason,started_at,ended_at)
      VALUES ('run_1','task_1','wf',1,'start','failed','verify','${at}','${at}');`);
  db.run('UPDATE tasks SET failure_json=? WHERE id=?', JSON.stringify({ code: reasonCode, message: 'failed', retryable: true }), 'task_1');
  const store = new Store(db, () => at);
  const event = store.event({ taskId: 'task_1', runId: 'run_1', type: 'verify.finished', payload: { passed: false, rangeCheck: 'pass',
    tests: [{ commandId: 'test-1', cmd: 'node --test', status: 'fail', exitCode: 1, resultFormat: 'exit_code', passed: 0, failed: 1, unknown: 0, notRun: 0,
      log: { status: 'available', text: 'AssertionError: boundary expected 1 actual 2\npassword=synthetic-secret', truncated: false, redacted: false } }] } });
  const ref = `test:${event.id}:0`;
  const snapshot = () => recordFailureRetrospectiveEvent(db, store.mustTask('task_1'), store.mustRun('run_1'));
  return { db, store, ref, snapshot };
}

function failureOutput(ref: string, extra: Record<string, unknown> = {}, category = 'execution_strategy') {
  return JSON.stringify({ analysis: { category, symptom: '边界断言失败', possibleCause: '可能缺少边界检查', confidence: 0.9,
    evidence: [ref], hypothesis: '待验证的新算法' }, lessons: [{ text: '连续边界断言失败时先核对测试契约', scope: 'project', category: 'execution',
    confidence: 0.9, basis: 'supported_prevention', evidence: [ref], futureValue: { score: 0.9, why: '可用于边界回归' }, conflictsWith: null, ...extra }] });
}

describe('terminal failure retrospective', () => {
  it('records exactly one failure source from the session settlement hook', () => {
    const { db, store } = failureFixture();
    try {
      const deps = { store, state: { p1Active: true } } as ControlPlaneDeps;
      onSessionSettled(deps, 'task_1');
      onSessionSettled(deps, 'task_1');
      expect(db.all("SELECT event_id FROM p1_domain_events WHERE kind='task.failed'")).toEqual([{ event_id: 'failure-retrospective:run_1' }]);
      expect(store.mustTask('task_1').state).toBe('failed');
    } finally { db.raw.close(); }
  });

  it('freezes one run, redacts evidence, creates only proposals, and exposes source without a delivery or review', async () => {
    const { db, store, ref, snapshot } = failureFixture();
    try {
      expect(snapshot()).toBe(true);
      expect(snapshot()).toBe(false);
      // A manual retry must not replace the failed run snapshot.
      db.run("UPDATE tasks SET state='running',goal='changed goal',failure_json=NULL WHERE id='task_1'");
      store.event({ taskId: 'task_1', runId: null, type: 'agent.action', payload: { summary: 'UNRELATED LATER ATTEMPT', tool: 'command', exitCode: 1 } });
      const runtime = new FakeRetrospectiveRuntime([failureOutput(ref)]);
      const retrospectives = new P1Retrospectives(db, runtime, { now: () => at });
      expect(retrospectives.enqueue()).toEqual({ queued: 1, skipped: 0 });
      expect(retrospectives.enqueue()).toEqual({ queued: 0, skipped: 0 });
      await retrospectives.drain();
      expect(runtime.inputs[0]).toContain('AssertionError');
      expect(runtime.inputs[0]).not.toContain('synthetic-secret');
      expect(runtime.inputs[0]).not.toContain('UNRELATED LATER ATTEMPT');
      expect(runtime.inputs[0]).not.toContain('changed goal');
      expect(db.get('SELECT decision,run_id,review_id,delivery_version,state FROM p1_retrospectives')).toEqual({ decision:'failure',run_id:'run_1',review_id:null,delivery_version:null,state:'succeeded' });
      expect(db.get('SELECT review_id,delivery_version FROM p1_retrospective_sources')).toEqual({ review_id:null,delivery_version:null });
      expect(db.get('SELECT confidence,basis FROM p1_task_learnings')).toEqual({confidence:0.9,basis:'supported_prevention'});
      expect(db.get('SELECT COUNT(*) AS n FROM reviews')).toEqual({ n:0 });
      expect(db.get('SELECT state FROM tasks')).toEqual({ state:'running' });
      expect(failureRetrospectiveViews(db, store.mustTask('task_1'))[0]).toMatchObject({ state:'succeeded',proposedCount:1,analysis:{ category:'execution_strategy',hypothesis:'待验证的新算法' } });
      const memory = db.get<{ id: string; state: string }>('SELECT id,state FROM memories')!;
      expect(memory.state).toBe('proposed');
      expect(db.get('SELECT COUNT(*) AS n FROM p1_memory_search')).toEqual({ n:0 });
      store.bindEmployeeProject('emp_1','prj_1');
      db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES ('prj_1','owner-id','owner')");
      const growth = new P1Growth(db, new SqliteProjectAccess(db));
      const caller = { kind:'user' as const, issuer:'https://id.example.test', subjectId:'owner-id', traceId:'confirm-failure' };
      growth.updateMemory(caller,{ projectId:'prj_1',memoryId:memory.id, expectedVersion:1,action:'confirm' });
      expect(db.get('SELECT memory_id FROM p1_memory_search WHERE memory_id=?', memory.id)).toEqual({ memory_id:memory.id });
      db.run(`INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at,responsible_user_id)
        VALUES ('task_next','T-2','边界测试','核对边界断言及测试契约','emp_1','prj_1','queued','branch-2','trace-2','{}',?,?,'owner-id')`, at, at);
      expect(growth.freezeTaskContext('task_next').memories).toContainEqual(expect.objectContaining({ id:memory.id,text:'连续边界断言失败时先核对测试契约' }));
      expect(employeeStats({store},'emp_1',30,['prj_1'],new Date(at)).evolution).toContainEqual(expect.objectContaining({failureRetrospective:true,confidence:0.9,category:'execution'}));
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
    } finally { db.raw.close(); }
  });

  it.each(['validation', 'execution_timeout', 'fenced'])('analyzes observed verification failures even when the terminal code is %s', async (reason) => {
    const { db, store, ref, snapshot } = failureFixture(reason);
    try {
      const second = store.event({ taskId: 'task_1', runId: 'run_1', type: 'verify.finished', payload: { passed: false, rangeCheck: 'pass', tests: [
        { commandId: 'test-2', cmd: 'node --test', resultFormat: 'exit_code', status: 'fail', exitCode: 1, passed: 0, failed: 1, unknown: 0, notRun: 0,
          log: { status: 'available', text: 'ok - earlier passing case\n'.repeat(120) + '\nAssertionError: soundField(1.5) expected 2 cells, actual 3\n# fail 1', truncated: false, redacted: false } },
      ] } });
      // Heavy agent activity must not crowd independent verification out of the snapshot.
      for (let i = 0; i < 130; i++) store.event({ taskId: 'task_1', runId: 'run_1', type: 'agent.action', payload: { summary: `read ${i}`, tool:'command', exitCode: 0 } });
      db.exec(`INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,end_reason,started_at,ended_at)
        VALUES ('run_other','task_1','wf',2,'start','failed','verify','${at}','${at}');`);
      store.event({ taskId: 'task_1', runId: 'run_other', type: 'verify.finished', payload: { passed: false, tests: [
        { commandId: 'other', cmd: 'other-run', status: 'fail', exitCode: 1 },
      ] } });
      expect(snapshot()).toBe(true);
      expect(snapshot()).toBe(false);
      const runtime = new FakeRetrospectiveRuntime([failureOutput(ref)]);
      const retrospectives = new P1Retrospectives(db, runtime, { now: () => at });
      expect(retrospectives.enqueue()).toEqual({ queued:1, skipped:0 });
      expect(retrospectives.enqueue()).toEqual({ queued:0, skipped:0 });
      expect(await retrospectives.drain()).toEqual({ processed:1 });
      expect(runtime.inputs).toHaveLength(1);
      expect(runtime.inputs[0]).toContain(`"reasonCode":"${reason}"`);
      expect(runtime.inputs[0]).toContain(ref);
      expect(runtime.inputs[0]).toContain(`test:${second.id}:0`);
      expect(runtime.inputs[0]).toContain('soundField(1.5) expected 2 cells, actual 3');
      expect(runtime.inputs[0]).not.toContain('other-run');
      expect(db.get('SELECT state FROM memories')).toEqual({ state:'proposed' });
    } finally { db.raw.close(); }
  });

  it('recognizes explicit failed case counts even when the command exits zero', async () => {
    const { db, store, snapshot } = failureFixture('validation');
    try {
      db.run("DELETE FROM run_events WHERE run_id='run_1'");
      const event = store.event({ taskId:'task_1', runId:'run_1', type:'verify.finished', payload:{ passed:false, tests:[
        { commandId:'test-1', cmd:'test', status:'fail', exitCode:0, resultFormat:'starmate', passed:8, failed:1, unknown:0, notRun:0 },
      ] } });
      expect(snapshot()).toBe(true);
      const runtime = new FakeRetrospectiveRuntime([failureOutput(`test:${event.id}:0`)]);
      const retrospectives = new P1Retrospectives(db, runtime, { now: () => at });
      expect(retrospectives.enqueue()).toEqual({ queued:1, skipped:0 });
      await retrospectives.drain();
      expect(runtime.inputs).toHaveLength(1);
      expect(runtime.inputs[0]).toContain('cases passed=8, failed=1');
      expect(db.get('SELECT state FROM memories')).toEqual({ state:'proposed' });
    } finally { db.raw.close(); }
  });

  it.each(['validation','execution_timeout','fenced'])('does not learn from %s alone or borrow failed tests from another run', async (reason) => {
    const { db, store, snapshot } = failureFixture(reason);
    try {
      db.exec(`INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,end_reason,started_at,ended_at)
        VALUES ('run_other','task_1','wf',2,'start','failed','verify','${at}','${at}');`);
      db.run("UPDATE run_events SET run_id='run_other' WHERE run_id='run_1'");
      store.event({ taskId:'task_1', runId:'run_1', type:'verify.finished', payload:{ passed:false, tests:[
        { commandId:'timeout', status:'timeout', exitCode:1, unknown:1, notRun:1 },
        { commandId:'unavailable', status:'unknown', exitCode:null, reason:'runner_unavailable', unknown:1, notRun:1 },
        { commandId:'missing', status:'fail', exitCode:127, resultFormat:'exit_code', passed:0, failed:1 },
        { commandId:'denied', status:'fail', exitCode:1, reason:'sandbox_policy_denied', resultFormat:'exit_code', passed:0, failed:1 },
      ] } });
      store.event({ taskId:'task_1', runId:'run_1', type:'agent.action', payload:{ summary:'search found no matches', tool:'command', exitCode:1 } });
      expect(snapshot()).toBe(true);
      const envelope = db.get<{ envelope_json:string }>("SELECT envelope_json FROM p1_domain_events WHERE kind='task.failed'")!;
      expect(JSON.parse(envelope.envelope_json).payload.failure).toMatchObject({ facts:[], goal:'' });
      const runtime = new FakeRetrospectiveRuntime([]);
      const retrospectives = new P1Retrospectives(db, runtime, { now: () => at });
      expect(retrospectives.enqueue()).toEqual({ queued:0, skipped:1 });
      expect(db.get('SELECT reason_code FROM p1_retrospectives')).toEqual({ reason_code:'insufficient_failure_evidence' });
      expect(await retrospectives.drain()).toEqual({ processed:0 });
      expect(runtime.inputs).toHaveLength(0);
    } finally { db.raw.close(); }
  });

  it('retains command-only retrospectives for corroborated execution failures', async () => {
    const { db, store, snapshot } = failureFixture('execution_failed');
    try {
      db.run("DELETE FROM run_events WHERE run_id='run_1'");
      const event = store.event({ taskId:'task_1', runId:'run_1', type:'agent.action', payload:{ summary:'local build failed', tool:'command', exitCode:1 } });
      expect(snapshot()).toBe(true);
      const runtime = new FakeRetrospectiveRuntime([failureOutput(`action:${event.id}`)]);
      const retrospectives = new P1Retrospectives(db, runtime, { now: () => at });
      expect(retrospectives.enqueue()).toEqual({ queued:1, skipped:0 });
      await retrospectives.drain();
      expect(runtime.inputs[0]).toContain('local build failed; exitCode=1');
      expect(db.get('SELECT state FROM memories')).toEqual({ state:'proposed' });
    } finally { db.raw.close(); }
  });

  it('allows diagnosis of an ambiguous failed verification without turning infrastructure into a lesson', async () => {
    const { db, store, snapshot } = failureFixture('validation');
    try {
      db.run("DELETE FROM run_events WHERE run_id='run_1'");
      const event = store.event({ taskId:'task_1', runId:'run_1', type:'verify.finished', payload:{ passed:false, tests:[
        { commandId:'test-1', cmd:'test', status:'fail', exitCode:1, resultFormat:'exit_code', passed:0, failed:1, unknown:0, notRun:0,
          log:{ status:'available', text:'Error: getaddrinfo EAI_AGAIN', truncated:false, redacted:false } },
      ] } });
      expect(snapshot()).toBe(true);
      const runtime = new FakeRetrospectiveRuntime([failureOutput(`test:${event.id}:0`, {}, 'infrastructure')]);
      const retrospectives = new P1Retrospectives(db, runtime, { now: () => at });
      expect(retrospectives.enqueue()).toEqual({ queued:1, skipped:0 });
      await retrospectives.drain();
      expect(runtime.inputs[0]).toContain('EAI_AGAIN');
      expect(db.get('SELECT state FROM p1_retrospectives')).toEqual({ state:'succeeded' });
      expect(db.get('SELECT COUNT(*) AS n FROM memories')).toEqual({ n:0 });
    } finally { db.raw.close(); }
  });

  it('skips infrastructure, disabled projects and non-terminal runs; uncertain or invented evidence produces no memory', async () => {
    for (const [reason, enabled, skipped] of [['execution_timeout',true,'insufficient_failure_evidence'],['verification_failed',false,'disabled']] as const) {
      const { db, snapshot } = failureFixture(reason, enabled);
      try {
        if (enabled) db.run("DELETE FROM run_events WHERE run_id='run_1'");
        snapshot();
        const runtime = new FakeRetrospectiveRuntime([]);
        const retrospectives = new P1Retrospectives(db, runtime, { now: () => at });
        expect(retrospectives.enqueue()).toEqual({ queued:0, skipped:1 });
        expect(db.get('SELECT reason_code FROM p1_retrospectives')).toEqual({ reason_code:skipped });
        expect(await retrospectives.drain()).toEqual({ processed:0 });
        expect(runtime.inputs).toHaveLength(0);
      } finally { db.raw.close(); }
    }
    for (const [extra, category] of [[{ confidence:0.3 },'execution_strategy'],[{ evidence:['test:missing'] },'execution_strategy'],[{},'infrastructure']] as const) {
      const { db, ref, snapshot } = failureFixture();
      try {
        db.run("UPDATE tasks SET state='running' WHERE id='task_1'"); expect(snapshot()).toBe(false);
        db.run("UPDATE tasks SET state='failed' WHERE id='task_1'"); expect(snapshot()).toBe(true);
        const retrospectives = new P1Retrospectives(db, new FakeRetrospectiveRuntime([failureOutput(ref, extra, category)]), { now: () => at });
        retrospectives.enqueue(); await retrospectives.drain();
        expect(db.get('SELECT state FROM p1_retrospectives')).toEqual({ state:'succeeded' });
        expect(db.get('SELECT COUNT(*) AS n FROM memories')).toEqual({ n:0 });
      } finally { db.raw.close(); }
    }
  });

  it('does not send previously queued failure evidence after the project opts out or opts in again', async () => {
    for (const settings of [{ enabled: false }, { enabled: true, enabledAt: '2099-01-01T00:00:00.000Z' }]) {
      const { db, snapshot } = failureFixture();
      try {
        expect(snapshot()).toBe(true);
        const runtime = new FakeRetrospectiveRuntime([]);
        const retrospectives = new P1Retrospectives(db, runtime, { now: () => at });
        expect(retrospectives.enqueue()).toEqual({ queued: 1, skipped: 0 });
        db.run("UPDATE projects SET settings_json=json_set(settings_json,'$.retrospective',json(?)) WHERE id='prj_1'", JSON.stringify(settings));
        expect(await retrospectives.drain()).toEqual({ processed: 1 });
        expect(runtime.inputs).toHaveLength(0);
        expect(db.get('SELECT state,reason_code FROM p1_retrospectives')).toEqual({ state: 'skipped', reason_code: 'disabled' });
      } finally { db.raw.close(); }
    }
  });

  it('migrates existing delivery retrospectives, proposal lineage and FTS triggers without data loss', async () => {
    const { db, retrospectives } = harness([JSON.stringify({ lessons: [{ text:'旧经验保留', scope:'project',category:'rule',evidence:['decision'],futureValue:{score:0.9,why:'规则'},conflictsWith:null }] })]);
    try {
      retrospectives.enqueue(); await retrospectives.drain();
      const before = ['p1_retrospectives','p1_retrospective_sources','p1_task_learnings'].map(table => db.all<Record<string, unknown>>(`SELECT * FROM ${table}`));
      db.tx(() => migrateP1FailureRetrospectives(db));
      expect(db.all('SELECT * FROM p1_retrospectives')).toEqual(before[0]!.map(row=>({...row,run_id:null,analysis_json:null})));
      expect(db.all('SELECT * FROM p1_retrospective_sources')).toEqual(before[1]);
      expect(db.all('SELECT * FROM p1_task_learnings')).toEqual(before[2]!.map(row=>({...row,confidence:null,basis:null})));
      expect(db.all('PRAGMA foreign_key_check')).toEqual([]);
      const id = db.get<{id:string}>('SELECT id FROM memories')!.id;
      const store = new Store(db, () => at); store.knowledge.changeMemory(store.knowledge.mustMemory(id), 'confirm');
      expect(db.get('SELECT memory_id FROM p1_memory_search WHERE memory_id=?', id)).toEqual({memory_id:id});
    } finally { db.raw.close(); }
  });
});
