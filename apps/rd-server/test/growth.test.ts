import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CallerContext, DeliveryEventV1, sha256, type ExecutionCommand, type ExecutionReceipt, type GrowthTimelinePage } from '@starmeta-ai/contracts/rd';
import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import fixture from '../../../packages/contracts/test/fixtures/rd-p1-contract-fixtures.json';
import { migrateAuth } from '../src/auth/repository';
import { openDatabase, type Db } from '../src/db';
import { reviewLesson } from '../src/review-lesson';
import { AgentkitMemory } from '../src/knowledge/agentkit-memory';
import { KnowledgeStore } from '../src/knowledge-store';
import { migrateP1DeliveryComments } from '../src/p1/delivery-comments';
import { migrateP1DeliveryDecisions, P1DeliveryDecisions } from '../src/p1/delivery-decisions';
import { migrateP1Growth, P1Growth } from '../src/p1/growth';
import { independentVerificationSql, migrateGrowthFeedback, readGrowthEvidence } from '../src/p1/growth-feedback';
import { migrateP1Retrospective } from '../src/p1/retrospective-schema';
import { registerP1GrowthRoutes } from '../src/p1/growth-http';
import { ensureEmployeeProjectPermissions } from '../src/p1/employee-project-permissions';
import { P1GrowthWriteback, type GrowthTargetBinding } from '../src/p1/growth-writeback';
import type { ExecutionPort } from '../src/p1/ports';
import { migrateProjectAccess, SqliteProjectAccess } from '../src/p1/project-access';

const alpha = fixture.task.projectId;
const beta = fixture.projects[1]!.projectId;
const task = fixture.task.taskId;
const employeeId = 'emp_growth';
const at = fixture.event.occurredAt;
const earlier = '2026-12-01T09:00:00.000Z';
const baseSha = fixture.anchorRequest.anchor.baseSha;
const commitSha = fixture.anchorRequest.anchor.commitSha;
const patchText = 'diff --git a/AGENTS.md b/AGENTS.md\n+Require timeout coverage.\n';
const patchDigest = sha256(patchText);
const owner = CallerContext.parse(fixture.callers.owner);
const member = CallerContext.parse(fixture.callers.member);
const approver = CallerContext.parse(fixture.callers.approver);
const outsider = CallerContext.parse(fixture.callers.outside);

function seed(path = ':memory:') {
  const db = openDatabase(path);
  db.tx(() => {
    migrateAuth(db);
    migrateProjectAccess(db);
    migrateP1DeliveryDecisions(db);
    migrateP1DeliveryComments(db);
  });
  for (const user of Object.values(fixture.callers)) {
    db.run('INSERT INTO auth_users(id,issuer,sub,display_name) VALUES (?,?,?,?)', user.subjectId, user.issuer, user.subjectId, user.subjectId);
  }
  db.run(`
    INSERT INTO employees(id,name,template_id,state,caps_json,created_at,updated_at)
    VALUES (?,?,'fullstack-engineer','ready','{}',?,?)`, employeeId, employeeId, at, at);
  for (const project of fixture.projects) {
    db.run(`
      INSERT INTO projects(id,name,display_http_url,base_branch,repo_path,test_commands_json,protected_paths_json)
      VALUES (?,?,'https://repo.example.invalid','main','fixture','[]','[]')`, project.projectId, project.projectId);
    db.run('INSERT INTO employee_projects(employee_id,project_id,created_at) VALUES (?,?,?)', employeeId, project.projectId, at);
    for (const person of project.members) {
      db.run('INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,?)', project.projectId, person.userId, person.role);
    }
  }
  addTask(db, task);
  db.run(`
    INSERT INTO evidence(id,task_id,delivery_version,plan_version_id,commit_sha,base_sha,tests_json,range_check,checks_json,replay_cmd,passed,created_at)
    VALUES ('ev_growth',?,1,'plan',?,?,'[]','pass','[]','fixture',1,?)`, task, commitSha, baseSha, at);
  return { db, access: new SqliteProjectAccess(db), knowledge: new KnowledgeStore(db, () => at) };
}

function addTask(db: Db, id: string, projectId = alpha, root: string | null = null) {
  db.run(`
    INSERT INTO tasks(id,public_number,title,goal,employee_id,project_id,state,branch,trace_id,budget_json,created_at,updated_at,responsible_user_id,root_task_id)
    VALUES (?,?,?, ?,?,?,'review',?,'trace','{}',?,?,?,?)`,
  id, 'T-' + id, id, id, employeeId, projectId, 'branch-' + id, earlier, earlier,
  projectId === alpha ? member.subjectId : outsider.subjectId, root);
}

function addReview(db: Db, id: string, options: { taskId?: string; version?: number; decision?: string; comment?: string; evidenceId?: string } = {}) {
  const taskId = options.taskId ?? task;
  const version = options.version ?? ((db.get<{ last: number | null }>('SELECT MAX(delivery_version) AS last FROM reviews WHERE task_id=?', taskId)?.last ?? 0) + 1);
  db.run(`
    INSERT INTO reviews(id,task_id,delivery_version,evidence_id,decision,comment,scope_change,decided_by,decided_at)
    VALUES (?,?,?,?,?,?,'none',?,?)`,
  id, taskId, version, options.evidenceId ?? null, options.decision ?? 'reject',
  options.comment ?? '项目约定：请在边界测试覆盖超时重试。', member.subjectId, at);
}

function addPlan(db: Db, planId: string, taskId: string, status: 'published' | 'draft', criterion: string) {
  db.run(`
    INSERT INTO plan_versions(id,task_id,version,goal,context_json,stages_json,acceptance_json,allowed_paths_json,
      forbidden_json,delivery,plan_hash,status,acceptance_checks_json)
    VALUES (?,?,1,?,'{}','[]',?,'[]','[]','fixture',?,?,?)`,
  planId, taskId, criterion, JSON.stringify([criterion]), sha256(criterion), status,
  JSON.stringify([{ text: criterion, commandIds: ['check_1'], required: true }]));
}

function addEvent(db: Db, eventId: string, id: string, kind: 'delivery.accepted' | 'delivery.rejected' = 'delivery.rejected',
  options: { failed?: boolean; authority?: boolean; projectId?: string; criterion?: string } = {}) {
  const review = db.get<{ task_id: string; delivery_version: number; evidence_id: string | null }>(
    'SELECT task_id,delivery_version,evidence_id FROM reviews WHERE id=?', id)!;
  const { task_id: taskId, delivery_version: deliveryVersion } = review;
  const projectId = options.projectId ?? alpha;
  let proofId = review.evidence_id;
  if (!proofId) {
    proofId = 'evidence_' + id;
    const planId = 'plan_' + id;
    if (options.criterion) addPlan(db, planId, taskId, 'published', options.criterion);
    db.run(`
      INSERT INTO evidence(id,task_id,delivery_version,plan_version_id,commit_sha,base_sha,tests_json,range_check,checks_json,replay_cmd,passed,created_at)
      VALUES (?,?,?,?,?,?,?,'pass',?,'fixture',?,?)`, proofId, taskId, deliveryVersion, planId, commitSha, baseSha,
    JSON.stringify([{ commandId: 'check_1', status: options.failed ? 'fail' : 'pass' }]),
    JSON.stringify(options.criterion ? [{ text: options.criterion, result: 'pass' }] : []), options.failed ? 0 : 1, at);
    db.run('UPDATE reviews SET evidence_id=? WHERE id=?', proofId, id);
  }
  db.run(`
    INSERT OR IGNORE INTO artifacts(id,task_id,evidence_id,delivery_version,kind,path,sha256,base_sha)
    VALUES (?,?,?,?,'coding_delivery','',?,?)`, 'delivery_' + id, taskId, proofId, deliveryVersion, commitSha, baseSha);
  if (options.authority !== false) db.run(`
    INSERT OR IGNORE INTO p1_delivery_decision_requests(actor_kind,actor_issuer,actor_subject,project_id,task_id,delivery_version,
      idempotency_key,request_hash,decision_id,response_json)
    VALUES ('user',?,?,?,?,?,?,?,?, '{}')`, member.issuer, member.subjectId, alpha, taskId, deliveryVersion, 'key_' + id, 'fixture', id);
  const event = DeliveryEventV1.parse({ ...fixture.event, kind, eventId, projectId, taskId, deliveryVersion, payload: { decisionId: id } });
  db.run('INSERT INTO p1_domain_events(event_id,project_id,task_id,kind,envelope_json) VALUES (?,?,?,?,?)',
    eventId, projectId, taskId, kind, JSON.stringify(event));
}

function harness(path?: string) {
  const seeded = seed(path);
  seeded.db.tx(() => { migrateP1Growth(seeded.db); migrateP1Retrospective(seeded.db); migrateGrowthFeedback(seeded.db); });
  return { ...seeded, growth: new P1Growth(seeded.db, seeded.access, () => at) };
}

function learned(growth: P1Growth, db: Db) {
  addReview(db, 'learned', { evidenceId: 'ev_growth' });
  addEvent(db, 'event_learned', 'learned');
  const result = growth.replayReview('event_learned');
  if (result.status !== 'processed' || !result.memoryId) throw new Error('Missing synthetic lesson');
  return growth.updateMemory(approver, { projectId: alpha, memoryId: result.memoryId, expectedVersion: 1, action: 'confirm' });
}

function writebackHarness(db: Db, access: SqliteProjectAccess) {
  let target: GrowthTargetBinding = { provider: 'github', repositoryId: 'sandbox-repository', baseSha };
  const prepare = (command: ExecutionCommand): ExecutionReceipt => ({ operationId: command.operationId, traceId: command.traceId,
    updatedAt: at, state: 'succeeded', result: { baseSha, commitSha, patchDigest, previewRef: 'private-preview-ref' } });
  const publish = (operationId: string): ExecutionReceipt => ({ operationId, traceId: 'trace_publish', updatedAt: at,
    state: 'succeeded', result: { provider: 'github', repositoryId: 'sandbox-repository', externalRef: 'pull_42', commitSha } });
  const execution = {
    dispatch: vi.fn<ExecutionPort['dispatch']>().mockImplementation(async (command) =>
      command.kind === 'prepare_memory' ? prepare(command) : publish(command.operationId)),
    reconcile: vi.fn<ExecutionPort['reconcile']>().mockImplementation(async (operationId) => publish(operationId)),
  };
  return { execution, writeback: new P1GrowthWriteback(db, access, execution, { currentTarget: () => target, now: () => at }),
    changeTarget: (next: GrowthTargetBinding) => { target = next; } };
}

describe('P1 A6 memory growth v13', () => {
  it('rebuilds only attributable legacy memories and rolls back a failed v13 fragment', () => {
    const { db, access, knowledge } = seed();
    try {
      const project = knowledge.createMemory({ scope: 'project', scopeRef: alpha, text: '鉴权缓存仅用于同一项目', state: 'active', sourceKind: 'manual' });
      const global = knowledge.createMemory({ scope: 'global', scopeRef: null, text: '鉴权缓存旧全局', state: 'active', sourceKind: 'manual' });
      const unknown = knowledge.createMemory({ scope: 'employee', scopeRef: employeeId, text: '鉴权缓存旧员工', state: 'active', sourceKind: 'manual' });
      const known = knowledge.createMemory({ scope: 'employee', scopeRef: employeeId, text: '鉴权缓存已知来源', state: 'active', sourceKind: 'manual', sessionId: task });
      expect(() => db.tx(() => { migrateP1Growth(db); throw new Error('peer_fragment_failure'); })).toThrow('peer_fragment_failure');
      expect(db.get("SELECT name FROM sqlite_master WHERE name='p1_memory_search'")).toBeUndefined();
      db.tx(() => { migrateP1Growth(db); migrateP1Retrospective(db); });
      const result = new P1Growth(db, access).recall(member, { projectId: alpha, employeeId, goal: '鉴权缓存' });
      expect(result.items.map(({ id }) => id)).toEqual(expect.arrayContaining([project.id, known.id]));
      expect(result.items.map(({ id }) => id)).not.toContain(global.id);
      expect(result.items.map(({ id }) => id)).not.toContain(unknown.id);
      expect(db.get<{ version: number }>('SELECT MAX(version) AS version FROM schema_migrations')?.version).toBe(10);
    } finally { db.raw.close(); }
  });

  it('drains committed reviews across SQLite restarts and excludes failed or foreign evidence', () => {
    const directory = mkdtempSync(join(tmpdir(), 'starmeta-growth-'));
    const path = join(directory, 'growth.sqlite');
    const { db, growth } = harness(path);
    try {
      addReview(db, 'wrong_project');
      addEvent(db, 'evt_wrong_project', 'wrong_project', 'delivery.rejected', { projectId: beta });
      addReview(db, 'unsigned');
      addEvent(db, 'evt_unsigned', 'unsigned', 'delivery.rejected', { authority: false });
      addReview(db, 'failed');
      addEvent(db, 'evt_failed', 'failed', 'delivery.rejected', { failed: true });
      addReview(db, 'valid', { comment: '项目约定：超时重试覆盖应保留。' });
      addEvent(db, 'evt_valid', 'valid');
      addEvent(db, 'evt_duplicate', 'valid');
      expect(growth.drainReviews(2)).toEqual({ processed: 0, proposed: 0, deferred: 0, invalid: 2, more: true });
    } finally { db.raw.close(); }

    const reopened = openDatabase(path);
    try {
      const resumed = new P1Growth(reopened, new SqliteProjectAccess(reopened), () => at);
      expect(resumed.drainReviews()).toEqual({ processed: 3, proposed: 1, deferred: 0, invalid: 0, more: false });
      expect(resumed.drainReviews()).toEqual({ processed: 0, proposed: 0, deferred: 0, invalid: 0, more: false });
      const { memory_id: memoryId } = reopened.get<{ memory_id: string }>(
        "SELECT memory_id FROM memory_sources WHERE evidence_ids_json='[\"evidence_valid\"]'")!;
      const input = { projectId: alpha, employeeId, goal: '超时重试' };
      expect(resumed.recall(member, input).items).toEqual([]);
      expect(resumed.visibleTaskProposals(task)).toMatchObject([{ id: memoryId }]);
      resumed.updateMemory(approver, { projectId: alpha, memoryId, expectedVersion: 1, action: 'confirm' });
      expect(resumed.visibleTaskProposals(task)).toEqual([]);
      expect(resumed.recall(member, input).items.map(({ id }) => id)).toEqual([memoryId]);
      expect(resumed.recall(outsider, { ...input, projectId: beta }).items).toEqual([]);
    } finally {
      reopened.raw.close();
      unlinkSync(path);
      rmdirSync(directory);
    }
  });

  it('commits once, ranks only existing approved revisions and stops recalling after revocation', async () => {
    const { db, access, knowledge } = harness();
    let saved = '';
    const call = vi.fn(async (action: string, params: Record<string, unknown>) => {
      if (action === 'CreateMemorySdk') {
        const data = params.Data as { Conversation: { Content: { Text: string }[] }[] };
        saved = data.Conversation[0]!.Content[0]!.Text;
        return { RequestId: 'ack', Code: 200 };
      }
      if (action === 'QueryMemorySdk') {
        return { Data: [{ Memories: [{ MemoryId: 'cloud', Memory: '不可信文本 ' + saved },
          { MemoryId: 'other', Memory: '伪造内容' }] }] };
      }
      throw new Error('no remote removal available');
    });
    const cloud = new AgentkitMemory({ call }, { [alpha]: { namespace: 'isolated',
      collectionId: '155e8739-8e94-4db6-a20b-a4ad01d246e5', sendTaskGoals: true, sendConfirmed: true } });
    const growth = new P1Growth(db, access, () => at, cloud);
    try {
      const text = '异常情况记录耗时';
      const input = { projectId: alpha, employeeId, text };
      expect(() => growth.propose(member, input, 'suggest')).toThrow();
      const proposed = growth.propose(owner, input, 'suggest');
      expect(growth.propose(owner, input, 'suggest')).toEqual(proposed);
      expect(() => growth.propose(owner, { ...input, text: '另一条' }, 'suggest')).toThrow();
      expect(growth.growthHistory(owner, { projectId: alpha, employeeId }).items)
        .toMatchObject([{ memoryId: proposed.id, state: 'proposed', canConfirm: true }]);
      expect(growth.prepareMemoryHints(beta, '任务', employeeId)).toBeUndefined();
      expect(call).not.toHaveBeenCalled();
      const confirm = { projectId: alpha, memoryId: proposed.id, expectedVersion: 1, action: 'confirm' as const };
      await expect(growth.decideAndSync(member, confirm, 'm')).rejects.toBeDefined();
      expect(call).not.toHaveBeenCalled();
      const receipt = await growth.decideAndSync(owner, confirm, 'm');
      expect(receipt.agentkit).toBe('submitted');
      expect(await growth.decideAndSync(owner, confirm, 'm')).toEqual(receipt);
      expect(call).toHaveBeenCalledOnce();
      expect(saved).toContain(text);
      ensureEmployeeProjectPermissions(db);
      db.run('UPDATE employee_project_permissions SET can_read=0 WHERE employee_id=? AND project_id=?', employeeId, alpha);
      expect(growth.prepareMemoryHints(alpha, '过载重试', employeeId)).toBeUndefined();
      expect(growth.recall(owner, { projectId: alpha, employeeId, goal: text }).items).toEqual([]);
      expect(call).toHaveBeenCalledOnce();
      db.run('UPDATE employee_project_permissions SET can_read=1 WHERE employee_id=? AND project_id=?', employeeId, alpha);
      expect(growth.recall(owner, { projectId: alpha, employeeId, goal: text }).items).toHaveLength(1);
      const hints = await growth.prepareMemoryHints(alpha, '过载重试', employeeId);
      expect(call).toHaveBeenCalledTimes(3);
      expect(call.mock.calls[0]![1].AgentUserId).toBe(call.mock.calls[1]![1].AgentUserId);
      expect(call.mock.calls[1]![1].AgentUserId).not.toBe(call.mock.calls[2]![1].AgentUserId);
      db.run("UPDATE tasks SET state='queued',goal=? WHERE id=?", '过载重试', task);
      const frozen = growth.freezeTaskContext(task, hints);
      expect(frozen.memories).toEqual([{ id: proposed.id, scope: 'project', text, revision: 1 }]);
      expect(JSON.stringify(frozen)).not.toContain('不可信文本');
      expect(knowledge.mustMemory(proposed.id).use_count).toBe(1);
      const check = { projectId: alpha, memoryId: proposed.id, expectedVersion: receipt.version };
      expect(growth.memoryDetails(owner, check).cloudSync).toMatchObject({ status: 'submitted', canVerify: true });
      expect(growth.memoryDetails(member, check).cloudSync?.canVerify).toBe(false);
      await expect(growth.verifyCloud(member, check)).rejects.toBeDefined();
      expect(call).toHaveBeenCalledTimes(3);
      expect((await growth.verifyCloud(owner, check)).result).toBe('recalled');
      expect(call.mock.calls.at(-1)![1].Query).toMatch(/^SMR[0-9a-f]{32}$/);
      const reloaded = new P1Growth(db, access, () => at, cloud);
      expect(reloaded.memoryDetails(owner, check).cloudSync).toMatchObject({ status: 'recalled', canVerify: false });
      const rebound = new P1Growth(db, access, () => at, new AgentkitMemory({ call }, { [alpha]: {
        namespace: 'replacement', collectionId: '155e8739-8e94-4db6-a20b-a4ad01d246e5', sendConfirmed: true, sendTaskGoals: true,
      } }));
      expect(rebound.memoryDetails(owner, check).cloudSync).toBeUndefined();
      await expect(rebound.verifyCloud(owner, check)).rejects.toBeDefined();
      expect((await reloaded.verifyCloud(owner, check)).result).toBe('recalled');
      expect(call).toHaveBeenCalledTimes(4);
      const forgotten = await growth.decideAndSync(owner, { ...confirm, action: 'forget', expectedVersion: 2 }, 'f');
      expect(forgotten).toMatchObject({ agentkit: 'unverified', state: 'forgotten' });
      expect(growth.memoryDetails(owner, check).cloudSync).toMatchObject({ status: 'unverified', canVerify: false });
      await expect(growth.verifyCloud(owner, check)).rejects.toBeDefined();
      addTask(db, 'new_work');
      db.run("UPDATE tasks SET state='queued',goal=? WHERE id='new_work'", '过载重试');
      expect(growth.freezeTaskContext('new_work', hints).memories).toEqual([]);
    } finally { db.raw.close(); }
  });

  it('preserves ordinary same-employee revisions and installed skill snapshots before growth migration', () => {
    const { db, knowledge } = seed();
    try {
      const context = { projectId: alpha, employeeId, templateId: 'fullstack-engineer' };
      const local = knowledge.createMemory({ scope: 'project', scopeRef: alpha, text: '拆分前的项目规范', state: 'active', sourceKind: 'manual' });
      const common = knowledge.createMemory({ scope: 'global', scopeRef: null, text: '通用测试规范', state: 'active', sourceKind: 'manual' });
      knowledge.createMemory({ scope: 'project', scopeRef: beta, text: '不适用的其他项目规范', state: 'active', sourceKind: 'manual' });
      const skill = knowledge.insertInstall({ skillId: 'frozen-check', version: '1.0.0', scope: 'global', scopeRef: null,
        contentHash: sha256('skill'), source: 'catalog', requestId: 'frozen-check', requestHash: sha256('check') });
      knowledge.freeze(task, context);
      const snapshot = (id: string) => db.get('SELECT memory_set_hash,memory_set_json,skill_set_hash,skill_set_json FROM tasks WHERE id=?', id);
      const original = snapshot(task);
      knowledge.revise(local, { scope: 'project', scopeRef: alpha, text: '拆分后的项目规范' });
      knowledge.removeInstall(skill.id);
      addTask(db, 'ordinary-child', alpha, task);
      knowledge.freeze('ordinary-child', { ...context, rootId: task });
      expect(knowledge.frozenMemories('ordinary-child').map(item => item.text)).toEqual([local.text, common.text]);
      expect(snapshot('ordinary-child')).toEqual(original);
      knowledge.freeze(task, context);
      expect(snapshot(task)).toEqual(original);
      knowledge.finalizePurge(knowledge.mustMemory(local.id));
      expect(knowledge.frozenMemories('ordinary-child').map(item => item.text)).toEqual(['[已清除]', common.text]);
    } finally { db.raw.close(); }
  });

  it('applies the same project and employee restrictions to delegated growth work through both freeze paths', () => {
    const { db, growth, knowledge } = harness();
    try {
      const worker = 'emp_delegate';
      const templateId = 'review-engineer';
      db.run("INSERT INTO employees(id,name,template_id,state,caps_json,created_at,updated_at) VALUES (?,?,?,'ready','{}',?,?)",
        worker, worker, templateId, at, at);
      db.run('INSERT INTO employee_projects(employee_id,project_id,created_at) VALUES (?,?,?)', worker, alpha, at);
      const own = knowledge.createMemory({ scope: 'employee', scopeRef: employeeId, text: '超时重试仅牵头员工', state: 'active', sourceKind: 'manual' });
      const shared = knowledge.createMemory({ scope: 'project', scopeRef: alpha, text: '超时重试项目经验', state: 'active', sourceKind: 'manual' });
      db.run('UPDATE memories SET origin_project_id=? WHERE id IN (?,?)', alpha, own.id, shared.id);
      const install = (skillId: string, scope: 'project' | 'engineer_config', scopeRef: string) => knowledge.insertInstall({
        skillId, scope, scopeRef, version: '1.0.0', contentHash: sha256(skillId), source: 'catalog', requestId: skillId, requestHash: sha256(skillId),
      });
      install('lead-only', 'engineer_config', 'fullstack-engineer');
      install('project-checks', 'project', alpha);
      db.run("UPDATE tasks SET state='queued',goal='超时重试' WHERE id=?", task);
      const root = growth.freezeTaskContext(task);
      expect(root.memories).toHaveLength(2);
      expect(root.skills).toHaveLength(2);
      for (const name of ['delegated', 'direct', 'revoked', 'mismatch', 'disabled', 'denied', 'unowned']) {
        addTask(db, name, alpha, task);
        db.run("UPDATE tasks SET state='queued',employee_id=? WHERE id=?", worker, name);
      }
      const context = { projectId: alpha, employeeId: worker, templateId, rootId: task };
      const expected = [{ id: shared.id, revision: 1, scope: 'project', text: shared.text }];
      knowledge.freeze('delegated', context);
      expect(growth.visibleTaskMemories('delegated')).toEqual(expected);
      const direct = growth.freezeTaskContext('direct');
      expect(direct.memories).toEqual(expected);
      expect(direct.skills.map(item => item.skillId)).toEqual(['project-checks']);
      expect(growth.freezeTaskContext('delegated')).toEqual(direct);
      expect(knowledge.uses(own.id)).toHaveLength(1);
      // A legacy root has no growth marker. It keeps its own selection format and the same delegation boundaries.
      addTask(db, 'legacy-root');
      addTask(db, 'legacy-child', alpha, 'legacy-root');
      db.run("UPDATE tasks SET employee_id=? WHERE id='legacy-child'", worker);
      knowledge.freeze('legacy-root', { projectId: alpha, employeeId, templateId: 'fullstack-engineer' });
      knowledge.freeze('legacy-child', { ...context, rootId: 'legacy-root' });
      expect(knowledge.frozenMemories('legacy-child')).toEqual(expected);
      expect(growth.visibleTaskMemories('legacy-child')).toEqual([]);
      expect(db.get("SELECT memory_set_hash,skill_set_hash FROM tasks WHERE id='legacy-child'"))
        .toEqual({ memory_set_hash: direct.memorySetHash, skill_set_hash: direct.skillSetHash });
      expect(() => knowledge.freeze('mismatch', { ...context, employeeId })).toThrow();
      ensureEmployeeProjectPermissions(db);
      db.run('UPDATE employee_project_permissions SET can_read=0 WHERE employee_id=?', worker);
      expect(() => knowledge.freeze('denied', context)).toThrow();
      expect(growth.visibleTaskMemories('delegated')).toEqual([]);
      expect(knowledge.frozenMemories('delegated')).toEqual([]);
      db.run('UPDATE employee_project_permissions SET can_read=1 WHERE employee_id=?', worker);
      db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?', alpha, member.subjectId);
      expect(() => growth.freezeTaskContext('unowned')).toThrow();
      expect(growth.visibleTaskMemories('direct')).toEqual([]);
      db.run("INSERT INTO p1_project_members(project_id,user_id,role) VALUES (?,?,'member')", alpha, member.subjectId);
      expect(growth.visibleTaskMemories('direct')).toEqual(expected);
      db.run("UPDATE employees SET state='disabled' WHERE id=?", worker);
      expect(() => knowledge.freeze('disabled', context)).toThrow();
      expect(growth.visibleTaskMemories('delegated')).toEqual([]);
      db.run("UPDATE employees SET state='ready' WHERE id=?", worker);
      db.run("UPDATE employee_projects SET status='suspended' WHERE employee_id=?", worker);
      expect(() => knowledge.freeze('revoked', context)).toThrow();
      expect(growth.visibleTaskMemories('direct')).toEqual([]);
    } finally { db.raw.close(); }
  });

  it('freezes only attributable relevant memory and keeps root revisions stable for children', () => {
    const { db, growth, knowledge } = harness();
    try {
      const active = (text: string, projectId = alpha, sourceKind: 'manual' | 'session_summary' = 'manual') => {
        const row = knowledge.createMemory({ scope: 'project', scopeRef: projectId, text, state: 'active', sourceKind });
        db.run('UPDATE memories SET origin_project_id=? WHERE id=?', projectId, row.id);
        return row;
      };
      const retained = active('超时重试要求记录每次延迟');
      active('超时重试的模型总结缺少审阅来源', alpha, 'session_summary');
      active('超时重试用于其他项目', beta);
      active('审计报表覆盖率');
      addPlan(db, 'draft_plan', task, 'draft', '审计报表');
      db.run("UPDATE tasks SET state='queued',goal=?,plan_version_id='draft_plan' WHERE id=?", '超时重试', task);
      expect(growth.visibleTaskMemories(task)).toEqual([]);
      const root = db.tx(() => growth.freezeTaskContext(task));
      expect(root.memories).toEqual([{ id: retained.id, revision: 1, scope: 'project', text: retained.text }]);
      expect(growth.recall(member, { projectId: alpha, employeeId, goal: '超时重试' }).hash).toBe(root.memorySetHash);
      growth.updateMemory(approver, { projectId: alpha, memoryId: retained.id, expectedVersion: 1, action: 'correct', text: '超时重试要求记录最大延迟' });
      expect(growth.freezeTaskContext(task)).toEqual(root);
      addTask(db, 'child_freeze', alpha, task);
      addTask(db, 'cross_freeze', beta, task);
      db.run("UPDATE tasks SET state='queued' WHERE id IN ('child_freeze','cross_freeze')");
      expect(growth.freezeTaskContext('child_freeze')).toEqual(root);
      expect(growth.visibleTaskMemories('child_freeze')).toEqual(root.memories);
      expect(growth.visibleTaskMemories('cross_freeze')).toEqual([]);
      expect(() => growth.freezeTaskContext('cross_freeze')).toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(() => knowledge.freeze('cross_freeze', { projectId: beta, employeeId, templateId: 'fullstack-engineer', rootId: task }))
        .toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(db.all('SELECT session_id,revision FROM memory_uses WHERE memory_id=? ORDER BY session_id', retained.id)).toEqual([
        { session_id: 'child_freeze', revision: 1 }, { session_id: task, revision: 1 },
      ]);
      knowledge.changeMemory(knowledge.mustMemory(retained.id), 'purge', true);
      expect(growth.visibleTaskMemories(task)).toEqual([]);
      expect(growth.visibleTaskMemories('child_freeze')).toEqual([]);
    } finally { db.raw.close(); }
  });

  it('keeps task-specific review notes out of project memory and extracts only the explicit rule', () => {
    const { db, growth, knowledge } = harness();
    try {
      const notes = '@阿程 请在 test/check.mjs 追加四条断言。目标 14 条通过，不推送。';
      addReview(db, 'single', { comment: notes });
      addEvent(db, 'evt_single', 'single');
      expect(growth.replayReview('evt_single')).toEqual({ status: 'processed', memoryId: null });
      expect(growth.replayReview('evt_single')).toEqual({ status: 'processed', memoryId: null });
      expect(knowledge.memories()).toHaveLength(0);
      expect(db.get<{comment:string}>("SELECT comment FROM reviews WHERE id='single'")?.comment).toBe(notes);

      const rule = '姓名归一化要保留普通空格与制表符。';
      addReview(db, 'marked', { comment: notes + '\r\n项目约定：' + rule + '\r\n本次先只交付差异。' });
      addEvent(db, 'evt_marked', 'marked');
      const record = growth.replayReview('evt_marked');
      expect(record).toMatchObject({ status: 'processed', memoryId: expect.any(String) });
      expect(growth.replayReview('evt_marked')).toEqual(record);
      expect(knowledge.memories()).toMatchObject([{ state: 'proposed', text: rule, source_kind: 'review_comment' }]);
      expect(growth.visibleTaskProposals(task)).toMatchObject([{ text: rule }]);
      expect(growth.visibleTaskMemories(task)).toEqual([]);
    } finally { db.raw.close(); }
  });

  it('only extracts rules outside code examples with matching fence type and length', () => {
    const rule = '用例需要标明预期。';
    const example = '````md\n项目约定：示例\n```\n~~~\n项目约定：仍在示例里\n````';
    expect(reviewLesson(example + '\n项目约定：' + rule)).toBe(rule);
    expect(reviewLesson('项目约定：' + rule + '\n~~~txt\n项目约定：示例\n~~~~')).toBe(rule);
    expect(reviewLesson('```js\n项目约定：不完整的示例')).toBeUndefined();
  });

  it('keeps scoped package ranges in rules without promoting links or mentions', () => {
    for (const spec of ['@scope/pkg@>=2','@scope/pkg@>=2 <3 || ^4','@scope/pkg@*','@scope/pkg@next']) {
      const rule = '统一使用 ' + spec + '。';
      expect(reviewLesson('项目约定：' + rule)).toBe(rule);
    }
    for (const input of ['@scope/pkg@>=2 @成员','user@example.org/team','https://docs.example.org/@scope/pkg',
      '@scope/pkg@https://docs.example.org/pkg.tgz','[内部说明](files/private)'])
      expect(reviewLesson('项目约定：请使用 ' + input)).toBeUndefined();
  });

  it('skips ambiguous, quoted, redacted or one-off review rules', () => {
    for (const text of [
      '项目约定：本次补齐 2 条断言', '项目约定：@测试员 明天交付', '项目约定：…', '项目约定：不得复制 [REDACTED] 内容',
      '项目约定：第一条\n项目约定：第二条', '项目约定：' + '长'.repeat(501),
      '> 项目约定：引用内容', '示例\n~~~\n项目约定：这是示例\n~~~',
      '项目约定：不得复制 /home/demo/work/inbox 的内容', '不采纳项目约定：先复跑',
    ]) expect(reviewLesson(text)).toBeUndefined();
    expect(reviewLesson('项目约定：统一使用 @scope/pkg 和 @scope/utils@2。')).toBe('统一使用 @scope/pkg 和 @scope/utils@2。');
    expect(reviewLesson('项目约定：@小研 升级 @scope/pkg')).toBeUndefined();
    expect(reviewLesson('项目约定:  金额使用整数分。')).toBe('金额使用整数分。');
  });

  it('deduplicates by event and review, records accepted no-result and safely links attributed legacy candidates', () => {
    const { db, growth, knowledge } = harness();
    try {
      addReview(db, 'reject_1', { evidenceId: 'ev_growth' });
      addEvent(db, 'evt_1', 'reject_1');
      addEvent(db, 'evt_dup', 'reject_1');
      const replay = growth.replayReview('evt_1');
      expect(replay).toMatchObject({ status: 'processed', memoryId: expect.any(String) });
      expect(growth.replayReview('evt_dup')).toEqual(replay);
      expect(growth.replayReview('evt_1')).toEqual(replay);
      expect(knowledge.memories()).toHaveLength(1);
      expect(knowledge.memories()[0]?.state).toBe('proposed');

      addReview(db, 'accept_1', { decision: 'accept' });
      addEvent(db, 'evt_nomatch', 'accept_1', 'delivery.accepted');
      expect(growth.replayReview('evt_nomatch'))
        .toEqual({ status: 'processed', memoryId: null });
      expect(growth.replayReview('evt_nomatch')).toEqual({ status: 'processed', memoryId: null });

      addReview(db, 'accept_2', { decision: 'accept' });
      addEvent(db, 'evt_evidence', 'accept_2', 'delivery.accepted', { criterion: '验证稳定的调用契约' });
      expect(growth.replayReview('evt_evidence'))
        .toMatchObject({ status: 'processed', memoryId: expect.any(String) });

      const text = '旧链路已记录重试行为。';
      const legacy = knowledge.createMemory({ scope: 'project', scopeRef: alpha, text, state: 'proposed',
        sourceKind: 'review_comment', sessionId: task, quote: text });
      addReview(db, 'reject_legacy', { comment: text });
      addEvent(db, 'evt_legacy', 'reject_legacy');
      expect(growth.replayReview('evt_legacy')).toEqual({ status: 'legacy_link_required' });
      expect(growth.replayReview('evt_legacy', { legacyMemoryId: legacy.id })).toEqual({ status: 'processed', memoryId: legacy.id });
      expect(knowledge.memories()).toHaveLength(3);
    } finally { db.raw.close(); }
  });

  it('indexes confirmed Chinese and path text, keeps historical cursors stable, and removes original text on forget and purge', () => {
    const { db, growth, knowledge } = harness();
    try {
      const memory = learned(growth, db);
      const target = { projectId: alpha, employeeId };
      expect(growth.recall(member, { ...target, goal: '边界测试超时' }).items.map(({ id }) => id)).toEqual([memory.id]);
      expect(growth.recall(outsider, { projectId: beta, employeeId, goal: '边界测试' }).items).toEqual([]);
      expect(growth.recall(member, { ...target, goal: '动画' }).items).toEqual([]);
      expect(() => growth.updateMemory(member, { projectId: alpha, memoryId: memory.id, expectedVersion: 2, action: 'forget' }))
        .toThrow(expect.objectContaining({ code: 'forbidden' }));
      const corrected = growth.updateMemory(owner, { projectId: alpha, memoryId: memory.id, expectedVersion: 2, action: 'correct', text: 'src/shallow.ts 使用增量缓存' });
      expect(growth.recall(member, { ...target, goal: '边界测试' }).items).toEqual([]);
      expect(growth.recall(member, { ...target, goal: '', paths: ['src/shallow.ts'] }).items).toMatchObject([{ id: memory.id, revision: 2 }]);
      const page = growth.growthHistory(member, { ...target, limit: 1 });
      const remainder = growth.growthHistory(member, { ...target, before: page.nextBefore! });
      expect(remainder.items.map(({ id }) => id)).not.toContain(page.items[0]?.id);
      expect([...page.items, ...remainder.items].map(({ kind }) => kind)).toEqual(expect.arrayContaining(['lesson.proposed', 'memory.confirm', 'memory.correct']));
      growth.updateMemory(owner, { projectId: alpha, memoryId: memory.id, expectedVersion: corrected.version!, action: 'forget' });
      expect(growth.recall(member, { ...target, goal: '增量缓存' }).items).toEqual([]);
      knowledge.finalizePurge(knowledge.mustMemory(memory.id));
      expect(db.get('SELECT body FROM p1_memory_search WHERE memory_id=?', memory.id)).toBeUndefined();
      expect(knowledge.mustMemory(memory.id).text).toBe('');
    } finally { db.raw.close(); }
  });

  it('restricts project lesson links to trusted, accessible source and intact same-revision root snapshots', () => {
    const { db, growth } = harness();
    try {
      const memory = learned(growth, db);
      const freeze = (id: string, root?: string) => {
        addTask(db, id, alpha, root);
        db.run("UPDATE tasks SET state='queued',goal='超时重试' WHERE id=?", id);
        growth.freezeTaskContext(id);
      };
      freeze('linked');
      freeze('sub', 'linked');
      addTask(db, 'unrelated');
      addTask(db, 'other', beta);
      for (const id of ['unrelated', 'other']) {
        db.run('INSERT INTO memory_uses(memory_id,revision,session_id,at) VALUES (?,1,?,?)', memory.id, id, at);
      }
      const trails = growth.visibleMemoryTrails(member, task);
      expect(trails).toMatchObject([{ memoryId: memory.id, revision: 1, source: { taskId: task }, recent: [{ taskId: 'linked' }] }]);
      expect(growth.visibleMemoryTrails(member, 'linked')).toEqual(trails);
      expect(growth.visibleMemoryTrails(member, 'unrelated')).toEqual([]);
      expect(growth.visibleMemoryTrails(outsider, task)).toEqual([]);
      db.run("UPDATE tasks SET memory_set_hash='untrusted' WHERE id='linked'");
      expect(growth.visibleMemoryTrails(member, 'linked')).toEqual([]);
      expect(growth.visibleMemoryTrails(member, task)[0]?.recent).toEqual([]);
      db.run('DELETE FROM memory_sources WHERE memory_id=?', memory.id);
      expect(growth.visibleMemoryTrails(member, task)).toEqual([]);
    } finally { db.raw.close(); }
  });

  it.each([undefined, 0, 25])('stores one optional remediation time per rejected review even without a selected memory (%s)', minutes => {
    const { db, access } = harness();
    try {
      const decisions = new P1DeliveryDecisions(db, access, { audit: () => {}, now: () => at });
      const submit = (remediationMinutes: number | undefined) =>
        decisions.commit(db, member, 'remediation', { decision: 'reject', expectedVersion: 1, comment: '补测空结果', remediationMinutes },
          () => ({ projectId: alpha, taskId: task, deliveryVersion: 1, evidenceId: 'ev_growth', responsibleUserId: member.subjectId }),
          () => {
            addReview(db, 'return', { evidenceId: 'ev_growth' });
            return { decisionId: 'return', response: { ok: true } };
          });
      expect(submit(minutes)).toMatchObject({ replay: false, body: { ok: true } });
      expect(submit(minutes)).toMatchObject({ replay: true, body: { ok: true } });
      expect(() => submit(minutes === undefined ? 0 : undefined)).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }));
      expect(db.all('SELECT decision_id,remediation_minutes FROM p1_delivery_decision_requests')).toEqual([
        { decision_id: 'return', remediation_minutes: minutes ?? null },
      ]);
      expect(db.all('SELECT * FROM memory_recurrences')).toEqual([]);
      expect(db.get<{ command_json: string }>('SELECT command_json FROM p1_rework_commands')?.command_json).not.toContain('remediationMinutes');
      expect(() => db.run('UPDATE p1_delivery_decision_requests SET remediation_minutes=1.5')).toThrow();
    } finally { db.raw.close(); }
  });

  it('preserves historical positive labels, leaves unmarked rejections unknown and repairs inflated selection counters on upgrade', () => {
    const { db, access, knowledge } = seed();
    try {
      db.tx(() => { migrateP1Growth(db); migrateP1Retrospective(db); });
      const growth = new P1Growth(db, access, () => at);
      const memory = learned(growth, db);
      for (const id of ['positive', 'unmarked', 'inherited']) {
        addTask(db, id, alpha, id === 'inherited' ? 'positive' : null);
        db.run("UPDATE tasks SET state='queued',goal='超时重试' WHERE id=?", id);
        growth.freezeTaskContext(id);
        if (id !== 'inherited') addReview(db, 'old-' + id, { taskId: id });
      }
      db.run(`INSERT INTO memory_recurrences(project_id,memory_id,memory_revision,root_task_id,review_id,actor_user_id)
        VALUES (?,?,1,'positive','old-positive',?)`, alpha, memory.id, member.subjectId);
      db.run('UPDATE memories SET use_count=3 WHERE id=?', memory.id);
      const before = growth.recurrence(member, { projectId: alpha, employeeId, memoryId: memory.id, revision: 1 });
      expect(before).toMatchObject({ selected: 2, reviewed: 2, numerator: 1, denominator: 1, unknown: 1 });
      expect(() => db.tx(() => { migrateGrowthFeedback(db); throw new Error('abort-upgrade'); })).toThrow('abort-upgrade');
      expect(knowledge.mustMemory(memory.id).use_count).toBe(3);
      db.tx(() => migrateGrowthFeedback(db));
      expect(db.get('SELECT remediation_minutes FROM p1_delivery_decision_requests')).toEqual({ remediation_minutes: null });
      expect(knowledge.mustMemory(memory.id).use_count).toBe(2);
      expect(db.all('SELECT outcome FROM memory_recurrences')).toEqual([{ outcome: 'same_cause' }]);
      expect(growth.recurrence(member, { projectId: alpha, employeeId, memoryId: memory.id, revision: 1 })).toEqual(before);
    } finally { db.raw.close(); }
  });

  it('requires a released independent verifier tied to the exact run, baseline, candidate and test outcome', () => {
    const { db } = harness();
    try {
      addReview(db, 'checked', { decision: 'accept' });
      addEvent(db, 'checked-event', 'checked', 'delivery.accepted', { criterion: '验收核心流程' });
      const commands = [
        { id: 'install', kind: 'prepare', required: false },
        { id: 'core', kind: 'test', required: true },
        { id: 'check_1', kind: 'test', required: false }, // Required by the published acceptance check.
        { id: 'compatibility', kind: 'test', required: false },
      ];
      db.run('UPDATE tasks SET base_sha=?,project_snapshot_json=? WHERE id=?',
        baseSha, JSON.stringify({ commands_json: JSON.stringify(commands) }), task);
      db.run("INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,started_at) VALUES ('run',?,'wf',1,'start','done',?)", task, earlier);
      const event = (type: string, data: object) => db.run(
        "INSERT INTO run_events(task_id,run_id,type,payload_json,at) VALUES (?,'run',?,?,?)", task, type, JSON.stringify(data), at);
      for (const purpose of ['verify', 'work']) {
        db.run(`INSERT INTO sandboxes(id,task_id,employee_id,purpose,provider,state,base_sha,created_at,released_at)
          VALUES (?,?,?,?,'fake','released',?,?,?)`, purpose, task, employeeId, purpose, baseSha, earlier, at);
      }
      const record = (passed: boolean) => {
        event('sandbox.verified', { sandboxId: 'verify', passed });
        event('verify.finished', { evidenceId: 'evidence_checked', sha: commitSha, passed });
      };
      const verified = () => readGrowthEvidence(db, { employeeId, projectIds: [alpha], windowDays: 30, now: new Date(at) }).verified;
      const pass = { commandId: 'core', status: 'pass', notRun: 0, unknown: 0, exitCode: 0, passed: 1, failed: 0 };
      const prepared = { ...pass, commandId: 'install' };
      const accepted = { ...pass, commandId: 'check_1' };
      const optionalFail = { ...pass, commandId: 'compatibility', status: 'fail', exitCode: 1, passed: 0, failed: 1 };
      const results = (...items: object[]) => db.run("UPDATE evidence SET tests_json=? WHERE id='evidence_checked'", JSON.stringify(items));
      const receipts = (result: 'either' | 'fail') => db.all(`SELECT t.id FROM (SELECT *,created_at AS start,? AS through FROM tasks) t
        WHERE EXISTS (${independentVerificationSql(result)})`, at);
      results(prepared, pass, accepted);
      record(true);
      expect(verified()).toBe(0);
      db.run("UPDATE sandboxes SET provider='agentkit-e2b'");
      expect(verified()).toBe(1);
      // The verifier allows a failed optional compatibility check alongside passing required work.
      results(prepared, pass, accepted, optionalFail);
      expect(verified()).toBe(1);
      expect(receipts('either')).toEqual([{ id: task }]);
      expect(receipts('fail')).toEqual([]);
      db.run("UPDATE run_events SET payload_json=json_set(payload_json,'$.passed',0) WHERE type='sandbox.verified'");
      expect(verified()).toBe(0);
      db.run("UPDATE run_events SET payload_json=json_set(payload_json,'$.passed',1) WHERE type='sandbox.verified'");
      db.run("UPDATE sandboxes SET released_at=NULL WHERE purpose='verify'");
      expect(verified()).toBe(0);
      db.run("UPDATE sandboxes SET released_at=? WHERE purpose='verify'", at);
      db.run("UPDATE artifacts SET sha256='unrelated'");
      expect(verified()).toBe(0);
      db.run('UPDATE artifacts SET sha256=?', commitSha);
      for (const invalid of [
        [optionalFail], [accepted, { ...optionalFail, commandId: 'core' }], [pass, { ...optionalFail, commandId: 'check_1' }],
        [pass, accepted, { ...optionalFail, commandId: 'install' }], [pass, accepted, { ...optionalFail, commandId: '' }],
        [pass, accepted, { ...optionalFail, simulated: true }],
        [{ ...pass, simulated: true }, accepted, optionalFail], [{ ...pass, notRun: 1 }, accepted, optionalFail],
        [{ ...pass, unknown: 1 }, accepted, optionalFail], [{ status: 'pass' }], [],
      ]) {
        results(...invalid);
        expect(verified()).toBe(0);
        expect(receipts('either')).toEqual([]);
      }
      results({ ...optionalFail, commandId: 'core' }, accepted);
      db.run("UPDATE evidence SET passed=0,stale=1 WHERE id='evidence_checked'");
      db.run("UPDATE artifacts SET kind='coding_diff'");
      record(false);
      expect(verified()).toBe(0);
      expect(receipts('either')).toEqual([{ id: task }]);
      expect(receipts('fail')).toEqual([{ id: task }]);
      results(pass, accepted);
      expect(receipts('either')).toEqual([]);
    } finally { db.raw.close(); }
  });

  it('keeps unjudged rejections separate and scopes root evidence to the employee, project, revision and window', () => {
    const { db, knowledge, growth } = harness();
    try {
      const memory = learned(growth, db);
      const rev = { memoryId: memory.id, revision: 1 };
      for (const id of ['explicit', 'legacy', 'different', 'later', 'pending']) {
        addTask(db, id);
        db.run("UPDATE tasks SET state='queued',goal='超时重试' WHERE id=?", id);
        growth.freezeTaskContext(id);
        if (id !== 'pending') {
          addReview(db, id, { taskId: id });
          addEvent(db, 'evt_' + id, id);
        }
      }
      db.tx(() => {
        growth.recordRecurrences(member, 'explicit', [{ ...rev, outcome: 'unknown' }]);
        growth.recordRecurrences(member, 'different', [{ ...rev, outcome: 'unrelated' }]);
        growth.recordRecurrences(member, 'later', [{ ...rev, outcome: 'same_cause' }]);
      });
      expect(() => db.tx(() => growth.recordRecurrences(member, 'different', [rev])))
        .toThrow(expect.objectContaining({ code: 'conflict' }));
      addReview(db, 'accepted', { taskId: 'later', decision: 'accept', version: 2 });
      addTask(db, 'child', alpha, 'later');
      db.run("UPDATE tasks SET state='queued',parent_task_id='later' WHERE id='child'");
      growth.freezeTaskContext('child');
      addReview(db, 'child_review', { taskId: 'child' });
      expect(knowledge.mustMemory(memory.id).use_count).toBe(5);
      addTask(db, 'elsewhere', beta);
      addTask(db, 'expired');
      db.run("UPDATE tasks SET created_at='2024-01-01T00:00:00Z' WHERE id='expired'");
      addTask(db, 'future');
      db.run("UPDATE tasks SET created_at='2028-01-01T00:00:00Z' WHERE id='future'");
      db.run("INSERT INTO runs(id,task_id,workflow_instance_id,seq,trigger,status,started_at) VALUES ('run','later','wf',1,'start','running',?)", at);
      for (const [id, payload] of [['pending', '{"tool":"read"}'], ['later', '{}'], ['later', '{"tool":"write"}'], ['later', '{"tool":"read"}']] as const) {
        db.run("INSERT INTO run_events(task_id,run_id,type,payload_json,at) VALUES (?,'run','agent.action',?,?)", id, payload, at);
      }
      const scope = { employeeId, projectIds: [alpha], windowDays: 30, now: new Date(at) };
      // The source task had a rejection without any selected revision.
      expect(readGrowthEvidence(db, scope)).toMatchObject({
        total: 6, selected: 5, executed: 1, verified: 0, reviewed: 5, rejected: 5, firstPassRate: 0,
        sameCause: 1, unknown: 2, unrelated: 1, unlinked: 1, byProject: [{ projectId: alpha, total: 6 }],
      });
      // Soft-deleted work remains auditable in historical totals, but is not a source for new learning proposals.
      const history = readGrowthEvidence(db, scope);
      db.run("UPDATE tasks SET deleted_at=? WHERE id='later'", at);
      expect(readGrowthEvidence(db, scope)).toEqual(history);
      expect(readGrowthEvidence(db, { ...scope, projectIds: [] })).toMatchObject({ total: 0, byProject: [] });
      expect(readGrowthEvidence(db, { ...scope, employeeId: 'other' })).toMatchObject({ total: 0, byProject: [] });
      expect(growth.recurrence(member, { projectId: alpha, employeeId, ...rev })).toEqual({
        windowDays: 30, selected: 5, executed: 1, verified: 0, reviewed: 4, unknown: 2, unrelated: 1,
        numerator: 1, denominator: 2, rate: null,
      });
      expect(growth.growthHistory(member, { projectId: alpha, employeeId }).items.filter(item => item.kind === 'memory.used')).toHaveLength(5);
      expect(growth.growthHistory(member, { projectId: alpha, employeeId }).items.filter(item => item.kind === 'lesson.recurred')).toHaveLength(1);
    } finally { db.raw.close(); }
  });

  it('requires a prior selection and counts distinct reviewed roots with the sample threshold', () => {
    const { db, growth } = harness();
    try {
      const memory = learned(growth, db);
      const rev = { memoryId: memory.id, revision: 1 };
      const stats = { projectId: alpha, ...rev };
      addReview(db, 'unapplied', { evidenceId: 'ev_growth', version: 1 });
      expect(() => db.tx(() => growth.recordRecurrences(member, 'unapplied', [rev])))
        .toThrow(expect.objectContaining({ code: 'validation' }));
      db.run('INSERT INTO memory_uses(memory_id,revision,session_id,at) VALUES (?,1,?,?)', memory.id, task, earlier);
      expect(() => db.tx(() => growth.recordRecurrences(member, 'unapplied', [rev])))
        .toThrow(expect.objectContaining({ code: 'validation' }));
      expect(growth.recurrence(member, stats)).toEqual({ windowDays: 30, selected: 0, executed: 0, verified: 0,
        reviewed: 0, unknown: 0, unrelated: 0, numerator: 0, denominator: 0, rate: null });
      const frozen = (id: string, root?: string) => {
        addTask(db, id, alpha, root);
        db.run("UPDATE tasks SET state='queued',goal='超时重试' WHERE id=?", id);
        growth.freezeTaskContext(id);
      };
      frozen('first');
      addReview(db, 'applied', { taskId: 'first' });
      addEvent(db, 'evt_applied', 'applied');
      db.tx(() => {
        growth.recordRecurrences(member, 'applied', [rev]);
        growth.recordRecurrences(member, 'applied', [rev]);
      });
      frozen('child', 'first');
      addReview(db, 'child_review', { taskId: 'child' });
      expect(growth.recurrence(member, stats)).toEqual({ windowDays: 30, selected: 1, executed: 0, verified: 0,
        reviewed: 1, unknown: 0, unrelated: 0, numerator: 1, denominator: 1, rate: null });
      for (const suffix of ['two', 'three', 'four', 'five']) {
        frozen(suffix);
        addReview(db, 'review_' + suffix, { taskId: suffix, decision: 'accept' });
      }
      expect(growth.recurrence(member, stats)).toEqual({ windowDays: 30, selected: 5, executed: 0, verified: 0,
        reviewed: 5, unknown: 0, unrelated: 0, numerator: 1, denominator: 5, rate: 0.2 });
      expect(() => growth.recurrence(outsider, stats)).toThrow(expect.objectContaining({ code: 'not_found' }));
    } finally { db.raw.close(); }
  });

  it('keeps preparation and publish IDs separate, rejects self-approval, and reconciles a lost publish without resending', async () => {
    const { db, growth, access } = harness();
    try {
      const memory = learned(growth, db);
      const { execution, writeback } = writebackHarness(db, access);
      const input = { projectId: alpha, memoryId: memory.id, memoryRevision: 1 };
      const started = writeback.request(owner, input, 'request');
      expect(writeback.request(owner, input, 'request')).toEqual(started);
      expect(() => writeback.request(owner, input, 'new_request')).toThrow(expect.objectContaining({ code: 'conflict' }));
      const preview = await writeback.advance(started.prepareOperationId);
      expect(preview).toMatchObject({ status: 'awaiting_review', baseSha, commitSha, patchDigest, externalRef: null, proposalVersion: 1 });
      const approve = { projectId: alpha, memoryId: memory.id, proposalId: preview.id, expectedVersion: preview.version, decision: 'approve' as const };
      expect(() => writeback.decide(owner, approve, 'self')).toThrow(expect.objectContaining({ code: 'forbidden' }));
      const pending = writeback.decide(approver, approve, 'peer');
      expect(writeback.decide(approver, approve, 'peer')).toEqual(pending);
      expect(pending.publishOperationId).not.toBe(started.prepareOperationId);
      execution.dispatch.mockRejectedValueOnce(new Error('simulated_lost_reply'));
      await expect(writeback.advance(pending.publishOperationId!)).resolves.toMatchObject({ status: 'reconciliation_needed', externalRef: null });
      const [, call] = execution.dispatch.mock.calls;
      expect(call?.[0]).toMatchObject({ kind: 'publish_memory', payload: { proposalId: pending.id, baseSha, commitSha, patchDigest,
        approvalId: expect.any(String), proposalVersion: 1, memoryRevision: 1 } });
      await expect(writeback.advance(pending.publishOperationId!)).resolves.toMatchObject({ status: 'published', externalRef: 'pull_42' });
      await writeback.advance(pending.publishOperationId!);
      expect(execution.dispatch).toHaveBeenCalledTimes(2);
      expect(execution.reconcile).toHaveBeenCalledExactlyOnceWith(pending.publishOperationId);
    } finally { db.raw.close(); }
  });

  it('blocks a preview location and queued publish as soon as memory deletion is pending', async () => {
    const { db, growth, access, knowledge } = harness();
    try {
      const memory = learned(growth, db);
      const { writeback, execution } = writebackHarness(db, access);
      const started = writeback.request(owner, { projectId: alpha, memoryId: memory.id, memoryRevision: 1 }, 'pending-purge');
      const preview = await writeback.advance(started.prepareOperationId);
      const ref = { projectId: alpha, memoryId: memory.id, proposalId: started.id };
      expect(writeback.read(owner, ref).previewRef).toBe('private-preview-ref');
      const approved = writeback.decide(approver, { ...ref, expectedVersion: preview.version, decision: 'approve' }, 'approve');
      knowledge.changeMemory(knowledge.mustMemory(memory.id), 'purge', true);
      expect(writeback.read(owner, ref).previewRef).toBeNull();
      await expect(writeback.advance(approved.publishOperationId!)).resolves.toMatchObject({
        status: 'needs_review', reasonCode: 'memory_changed', commitSha, patchDigest, previewRef: null,
      });
      expect(execution.dispatch).toHaveBeenCalledTimes(1);
    } finally { db.raw.close(); }
  });

  it('fails closed after base drift or revocation and preserves the frozen preview for re-review', async () => {
    const { db, growth, access } = harness();
    try {
      const memory = learned(growth, db);
      const { execution, writeback, changeTarget } = writebackHarness(db, access);
      const input = { projectId: alpha, memoryId: memory.id, memoryRevision: 1 };
      const started = writeback.request(owner, input, 'drift');
      const preview = await writeback.advance(started.prepareOperationId);
      const review = { projectId: alpha, memoryId: memory.id, proposalId: preview.id, expectedVersion: preview.version, decision: 'approve' as const };
      changeTarget({ provider: 'github', repositoryId: 'sandbox-repository', baseSha: 'e'.repeat(40) });
      expect(writeback.decide(approver, review, 'peer')).toMatchObject({ status: 'needs_review', reasonCode: 'baseline_changed', commitSha, patchDigest, publishOperationId: null });
      changeTarget({ provider: 'github', repositoryId: 'sandbox-repository', baseSha });
      const second = writeback.request(owner, input, 'revoke');
      const next = await writeback.advance(second.prepareOperationId);
      const approved = writeback.decide(approver, { ...review, proposalId: next.id, expectedVersion: next.version }, 'peer');
      db.run('DELETE FROM p1_project_members WHERE project_id=? AND user_id=?', alpha, approver.subjectId);
      await expect(writeback.advance(approved.publishOperationId!)).resolves.toMatchObject({
        status: 'needs_review', reasonCode: 'authorization_revoked', commitSha, patchDigest, externalRef: null,
      });
      expect(execution.dispatch).toHaveBeenCalledTimes(2);
    } finally { db.raw.close(); }
  });
});

describe('P1 A6 growth HTTP plugin', () => {
  it('returns scoped revision summaries, current actions and the most recent visible work item', async () => {
    const { db, growth } = harness();
    const app = Fastify();
    registerP1GrowthRoutes(app, { growth }, (req) => req.headers['x-test-actor'] === 'member' ? member : approver);
    const history = async (actor: string) => {
      const response = await app.inject({ url: '/api/employees/' + employeeId + '/growth?projectId=' + alpha, headers: { 'x-test-actor': actor } });
      expect(response.statusCode).toBe(200);
      return response.json<GrowthTimelinePage>().items;
    };
    try {
      const original = '检查边界条件'.repeat(55);
      addReview(db, 'long_lesson', { comment: '项目约定：' + original, evidenceId: 'ev_growth' });
      addEvent(db, 'long_event', 'long_lesson');
      const created = growth.replayReview('long_event');
      if (created.status !== 'processed' || !created.memoryId) throw new Error('Expected the test lesson');
      const id = created.memoryId;
      expect(await history('approver')).toMatchObject([{ memoryId: id, summary: original.slice(0, 200), state: 'proposed',
        useCount: 0, sourceTaskPublicNumber: 'T-' + task, lastUsedTaskPublicNumber: null, canConfirm: true, canForget: true }]);
      expect(await history('member')).toMatchObject([{ canConfirm: false, canForget: false }]);
      expect(() => growth.decideMemory(member, { projectId: alpha, memoryId: id, action: 'confirm', expectedVersion: 1 }, 'invalid'))
        .toThrow(expect.objectContaining({ code: 'forbidden' }));
      growth.updateMemory(approver, { projectId: alpha, memoryId: id, action: 'confirm', expectedVersion: 1 });
      growth.updateMemory(approver, { projectId: alpha, memoryId: id, action: 'correct', expectedVersion: 2, text: '先检查请求边界，再验证结果。' });
      for (const [taskId, project, usedAt] of [['first', alpha, earlier], ['last', alpha, at], ['different-employee', alpha, at], ['private', beta, '2027-01-01T00:00:00Z']] as const) {
        addTask(db, taskId, project);
        db.run('INSERT INTO p1_growth_freezes(task_id,project_id,root_task_id) VALUES (?,?,?)', taskId, project, taskId);
        db.run('INSERT INTO memory_uses(memory_id,revision,session_id,at) VALUES (?,2,?,?)', id, taskId, usedAt);
      }
      db.run("UPDATE tasks SET employee_id='other' WHERE id='different-employee'");
      const items = await history('approver');
      expect(items.some(entry => entry.taskId === 'different-employee')).toBe(false);
      expect(items.find(entry => entry.kind === 'memory.used' && entry.taskId === 'first')).toMatchObject({
        taskPublicNumber: 'T-first', sourceTaskPublicNumber: 'T-' + task, lastUsedTaskPublicNumber: 'T-last',
      });
      expect(items.some(entry => entry.taskPublicNumber === 'T-private')).toBe(false);
      expect(items.find((entry) => entry.kind === 'memory.correct')).toMatchObject({ summary: '先检查请求边界，再验证结果。',
        revision: 2, state: 'active', useCount: 2, selectedRootCount: 2, lastUsedTaskPublicNumber: 'T-last', canConfirm: false, canForget: true });
      expect(items.find((entry) => entry.kind === 'lesson.proposed')).toMatchObject({ revision: 1, version: 3, selectedRootCount: 0,
        summary: original.slice(0, 200), canConfirm: false, canForget: false });
      const historical = { projectId: alpha, memoryId: id, employeeId, revision: 1 };
      const detail = await app.inject({ url: '/api/memories/' + id + '/growth?projectId=' + alpha + '&employeeId=' + employeeId + '&revision=1' });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().memory).toMatchObject({ revision: 2, text: '先检查请求边界，再验证结果。',
        selectedRevision: { revision: 1, text: original }, stats: { revision: 1 } });
      expect(() => growth.memoryDetails(outsider, historical)).toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(() => growth.memoryDetails(member, { ...historical, employeeId: 'outside_employee' })).toThrow(expect.objectContaining({ code: 'not_found' }));
      db.run('UPDATE memory_revisions SET scope_ref=? WHERE memory_id=? AND revision=1', beta, id);
      expect((await history('approver')).find((entry) => entry.kind === 'lesson.proposed')?.summary).toBeNull();
      expect(() => growth.memoryDetails(member, historical)).toThrow(expect.objectContaining({ code: 'not_found' }));
      db.run('UPDATE memories SET purge_pending=1 WHERE id=?', id);
      expect((await history('approver')).every((entry) => entry.summary === null && !entry.canConfirm && !entry.canForget)).toBe(true);
      expect(growth.memoryDetails(member, { ...historical, revision: 2 })).toMatchObject({
        text: null, selectedRevision: { revision: 2, text: null }, canRequestWriteback: false,
      });
    } finally { await app.close(); db.raw.close(); }
  });

  it('scopes history cursors and replays a memory action without creating a second decision', async () => {
    const { db, growth } = harness();
    const app = Fastify();
    registerP1GrowthRoutes(app, { growth }, (req) => req.headers['x-test-actor'] === 'outside' ? outsider : approver);
    app.setErrorHandler((error, _req, reply) => {
      const code = (error as { code?: string }).code;
      return reply.code(code === 'not_found' ? 404 : code === 'idempotency_conflict' ? 409 : 400).send({ code });
    });
    try {
      const reviewed = learned(growth, db);
      const history = '/api/employees/' + employeeId + '/growth';
      const first = await app.inject(history + '?projectId=' + alpha + '&limit=1');
      expect(first.statusCode).toBe(200);
      expect(first.headers['cache-control']).toBe('private, no-store');
      const { nextBefore } = first.json<{ nextBefore: string }>();
      expect(typeof nextBefore).toBe('string');
      const mismatch = await app.inject(history + '?projectId=' + beta + '&before=' + nextBefore);
      expect(mismatch.statusCode).toBe(400);
      expect((await app.inject({ url: history + '?projectId=' + alpha, headers: { 'x-test-actor': 'outside' } })).statusCode).toBe(404);

      addReview(db, 'domain_pending', { comment: '项目约定：需要二次确认这条经验。' });
      addEvent(db, 'evt_domain_pending', 'domain_pending');
      const replayed = growth.replayReview('evt_domain_pending');
      if (replayed.status !== 'processed' || !replayed.memoryId) throw new Error('Missing candidate');
      const url = '/api/memories/' + replayed.memoryId + '/growth/decision';
      const payload = { projectId: alpha, expectedVersion: 1, action: 'confirm' };
      const action = await app.inject({ method: 'POST', url, payload, headers: { 'idempotency-key': 'memory-action' } });
      const replay = await app.inject({ method: 'POST', url, payload, headers: { 'idempotency-key': 'memory-action' } });
      expect(action.statusCode).toBe(200);
      expect(replay.json()).toEqual(action.json());
      expect(replay.json()).toMatchObject({ version: 2, revision: 1, state: 'active' });
      const conflict = await app.inject({ method: 'POST', url, payload: { ...payload, action: 'forget' }, headers: { 'idempotency-key': 'memory-action' } });
      expect(conflict.statusCode).toBe(409);
      expect(db.all('SELECT id FROM memory_events WHERE memory_id=?', replayed.memoryId)).toHaveLength(1);
      const detail = await app.inject('/api/memories/' + reviewed.id + '/growth?projectId=' + alpha);
      expect(detail.json()).toMatchObject({ memory: { revision: 1, canForget: true, canConfirm: false }, writebackAvailable: false });
    } finally { await app.close(); db.raw.close(); }
  });

  it('keeps the private locator out of proposal responses and only approves a digest-verified preview', async () => {
    const { db, access, growth } = harness();
    const app = Fastify();
    const { writeback, execution } = writebackHarness(db, access);
    let retained = patchText + 'tampered';
    const readPreview = vi.fn(async () => retained);
    registerP1GrowthRoutes(app, { growth, writeback, readPreview }, (req) => req.headers['x-test-actor'] === 'owner' ? owner : approver);
    app.setErrorHandler((error, _req, reply) => {
      const code = (error as { code?: string }).code;
      return reply.code(code === 'not_ready' ? 409 : 400).send({ code });
    });
    try {
      const active = learned(growth, db);
      const base = '/api/memories/' + active.id + '/repository-proposals';
      const created = await app.inject({ method: 'POST', url: base,
        payload: { projectId: alpha, memoryRevision: 1 }, headers: { 'idempotency-key': 'proposal', 'x-test-actor': 'owner' } });
      expect(created.statusCode).toBe(202);
      const draft = created.json<{ id: string; prepareOperationId: string }>();
      const prepared = await writeback.advance(draft.prepareOperationId);
      const url = base + '/' + draft.id;
      const list = await app.inject(base + '?projectId=' + alpha);
      expect(list.json()).toMatchObject({ proposals: [{ status: 'awaiting_review', previewAvailable: true }] });
      expect(list.body).not.toContain('private-preview-ref');
      const review = { projectId: alpha, decision: 'approve', expectedVersion: prepared.version };
      const headers = { 'idempotency-key': 'peer' };
      expect((await app.inject({ method: 'POST', url: url + '/decision', payload: review, headers })).statusCode).toBe(409);
      expect(writeback.read(approver, { projectId: alpha, memoryId: active.id, proposalId: draft.id }).status).toBe('awaiting_review');
      retained = patchText;
      const preview = await app.inject(url + '/preview?projectId=' + alpha);
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ patch: patchText, patchDigest });
      const deciding = await app.inject({ method: 'POST', url: url + '/decision', payload: review, headers });
      expect(deciding.json()).toMatchObject({ status: 'publishing', externalRef: null });
      expect(execution.dispatch).toHaveBeenCalledTimes(1);
    } finally { await app.close(); db.raw.close(); }
  });
});
