import { reviewLesson } from '../review-lesson';
import { randomUUID } from 'node:crypto';
import { loadEmployeeConfiguration, TEMPLATE_ROOTS } from '../agent-config';
import { sanitizeEvidenceText } from '../evidence-text';
import { skillContentHash } from '../skill-catalog';
import type { MemoryRow } from '../knowledge-store';
import { canReadEmployeeProject } from '../p1/employee-project-permissions';
import {
  ErrorCodes, canStartReplacementExecution, initialMemoryState, memoryToMarkdown, sha256, RdError,
  requestHash, type CreateMemoryBody, type CorrectMemoryBody, type MemoryScope, type LocalMemoryList, type LocalMemoryListQuery,
  type InstallSkillBody, type KnowledgeHit, type KnowledgeSnapshot, type RuntimeBinding,
} from '@starmeta-ai/contracts/rd';
import type { ProjectRow, TaskRow } from '../store';
import { FakeRemoteClient } from '../runners/fake-remote';
import {
  knowledgeBindingAllowsSnapshot, knowledgeQuery, retrieveKnowledge,
} from '../knowledge/service';
import * as shared from './shared';
import * as authority from './authority';
import type { ControlPlaneDeps } from './deps';
import { meetingKnowledgeEnabled, searchMeetingKnowledge, withMeetingKnowledge } from '../knowledge/meetings';

function currentBinding(deps: ControlPlaneDeps, projectId: string) {
  return shared.projectKnowledge(deps.store.mustProject(projectId).settings_json, deps.state.p1Active ? projectId : undefined);
}

export async function knowledgeForSession(deps: ControlPlaneDeps, project: ProjectRow, body: shared.InsertSessionBody, session?: shared.SessionInsertOptions): Promise<KnowledgeSnapshot> {
    const binding = currentBinding(deps, project.id);
    if (session?.rootTaskId) {
      const root = deps.store.knowledgeSnapshots.forTask(session.rootTaskId);
      if (!root || root.projectId !== project.id) throw new RdError(ErrorCodes.conflict, '根会话知识快照缺失');
      if (!knowledgeBindingAllowsSnapshot(root.snapshot, binding)) {
        throw new RdError(ErrorCodes.conflict, '知识库绑定已变更，请新开会话');
      }
      return root.snapshot;
    }
    const result = await retrieveKnowledge({ binding, client: deps.knowledge,
      query: knowledgeQuery(body.goal, body.taskKind ?? 'coding', project.name),
      createdAt: new Date().toISOString() });
    if (!knowledgeBindingAllowsSnapshot(result, currentBinding(deps, project.id))) {
      throw new RdError(ErrorCodes.conflict, '知识库绑定已变更，请新开会话');
    }
    return withMeetingKnowledge(result, body.goal, searchMeetingKnowledge(deps.store.database, project.id, body.goal));
}

function memoryText(deps: ControlPlaneDeps, text: string, max = 500): string {
  const sanitized = sanitizeEvidenceText(text.trim(), { maxBytes: max * 4, paths: [deps.workspace.dataDir] }).text.trim().slice(0, max);
  if (!sanitized) throw new RdError(ErrorCodes.validation, '内容不能为空');
  return sanitized;
}

function assertMemoryScope(deps: ControlPlaneDeps, scope: MemoryScope, scopeRef: string | null): void {
  if (scope === 'global' && scopeRef !== null) throw new RdError(ErrorCodes.validation, '全局记忆不需要范围');
  if (scope !== 'global' && !scopeRef) throw new RdError(ErrorCodes.validation, '请选择范围');
  if (scope === 'project' && scopeRef) deps.store.mustProject(scopeRef);
  if (scope === 'employee' && scopeRef) deps.store.mustEmployee(scopeRef);
}

const selectionWindowDays = 30;

/** Local-only employee profile. Leave the management list and durable lifetime counters untouched. */
function profileMemories(deps: ControlPlaneDeps, employeeId: string, filter: LocalMemoryListQuery) {
  const { scope, scopeRef } = filter;
  const db = deps.store.database;
  if (deps.state.p1Active || deps.store.getEmployee(employeeId)?.state !== 'ready' ||
      !scopeRef || (scope !== 'project' && (scope !== 'employee' || employeeId !== scopeRef))) {
    throw new RdError(ErrorCodes.not_found, '员工或项目不可见');
  }
  const projects = deps.store.readyEmployeeProjects(employeeId)
    .filter(id => (scope === 'employee' || id === scopeRef) && canReadEmployeeProject(db, employeeId, id));
  if (!projects.length) {
    throw new RdError(ErrorCodes.not_found, '员工或项目不可见');
  }
  const now = new Date();
  const since = new Date(now.getTime() - selectionWindowDays * 86_400_000).toISOString();
  // Employee lessons require a matching source task. Personal notes without a
  // project remain visible but cannot be credited to any project's work.
  const rows = db.all<MemoryRow & { selected: number; latest: string | null }>(`
    SELECT m.*,COUNT(t.id) AS selected,MAX(CASE WHEN t.id IS NOT NULL THEN u.at END) AS latest
    FROM memories m
    LEFT JOIN tasks src ON src.id=m.source_session_id AND src.project_id IN (SELECT value FROM json_each(?))
      AND ((m.scope='employee' AND src.employee_id=m.scope_ref) OR (m.scope='project' AND src.project_id=m.scope_ref))
    LEFT JOIN memory_uses u ON u.memory_id=m.id AND u.revision=m.revision
    LEFT JOIN tasks t ON t.id=u.session_id AND t.employee_id=?
      AND t.project_id=CASE WHEN m.scope='project' THEN m.scope_ref ELSE src.project_id END
      AND t.parent_task_id IS NULL AND COALESCE(t.root_task_id,t.id)=t.id AND COALESCE(t.trial,0)=0
      AND t.created_at BETWEEN ? AND ? AND u.at BETWEEN t.created_at AND ?
    WHERE m.scope=? AND m.scope_ref=? AND m.state IN ('active','proposed') AND m.purge_pending=0
      AND ((m.source_session_id IS NULL AND m.source_kind='manual') OR src.id IS NOT NULL)
    GROUP BY m.id ORDER BY m.created_at DESC,m.id`,
  JSON.stringify(projects), employeeId, since, now.toISOString(), now.toISOString(), scope, scopeRef);
  return rows.map(row => ({ ...row, use_count: row.selected, last_used_at: row.latest }));
}

export function listMemories(deps: ControlPlaneDeps, filter: LocalMemoryListQuery = {}): LocalMemoryList {
  const employeeId = filter.selectionEmployeeId;
  const rows = employeeId === undefined ? deps.store.knowledge.memories() : profileMemories(deps, employeeId, filter);
  const memories = rows.filter((row) =>
    (!filter.scope || row.scope === filter.scope) && (!filter.scopeRef || row.scope_ref === filter.scopeRef) &&
    (!filter.state || row.state === filter.state) && (!filter.q || row.text.toLowerCase().includes(filter.q.toLowerCase())))
    .map((row) => deps.store.knowledge.memoryJson(row));
  return employeeId === undefined ? { memories } : { memories, selection: { employeeId, windowDays: selectionWindowDays } };
}

export function knowledgeView(deps: ControlPlaneDeps, taskId: string) {
  const stored = deps.store.knowledgeSnapshots.forTask(taskId);
  if (!stored) return null;
  if (deps.state.p1Active && (stored.projectId !== deps.store.mustTask(taskId).project_id ||
    !knowledgeBindingAllowsSnapshot(stored.snapshot, currentBinding(deps, stored.projectId)))) return null;
  const { status, provider, knowledgeBaseId, queryHash, hits, meetings, reason, snapshotHash, createdAt } = stored.snapshot;
  return { snapshotId: stored.id, status, provider, knowledgeBaseId, queryHash, hits,
    ...(meetings && meetingKnowledgeEnabled() ? { meetings } : {}),
    ...(reason ? { reason } : {}), snapshotHash, createdAt };
}

export function knowledgeHits(deps: ControlPlaneDeps, task: TaskRow): KnowledgeHit[] {
  const stored = deps.store.knowledgeSnapshots.forTask(task.id);
  if (!stored) return [];
  if (stored.projectId !== task.project_id || !knowledgeBindingAllowsSnapshot(stored.snapshot, currentBinding(deps, task.project_id))) {
    throw new RdError(ErrorCodes.conflict, '知识库绑定已变更，请新开会话');
  }
  return [...(meetingKnowledgeEnabled() ? stored.snapshot.meetings?.hits ?? [] : []), ...stored.snapshot.hits];
}

export function getMemory(deps: ControlPlaneDeps, id: string) {
  const row = deps.store.knowledge.mustMemory(id);
  return { memory: deps.store.knowledge.memoryJson(row), revisions: deps.store.knowledge.revisions(id),
    uses: deps.store.knowledge.uses(id), events: deps.store.knowledge.events(id) };
}

export function createMemory(deps: ControlPlaneDeps, body: CreateMemoryBody, key?: string) {
  return shared.idempotent(deps, key, { op: 'memory.create', ...body }, async () => {
    const hash = requestHash(body); const old = deps.store.knowledge.memoryByRequest(body.requestId);
    if (old) {
      if (old.request_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同记忆');
      return { status: 200, body: getMemory(deps, old.id) };
    }
    assertMemoryScope(deps, body.scope, body.scopeRef ?? null);
    const row = deps.store.atomic(() => {
      const created = deps.store.knowledge.createMemory({ scope: body.scope, scopeRef: body.scopeRef ?? null,
        text: memoryText(deps, body.text), state: 'active', sourceKind: 'manual', requestId: body.requestId, requestHash: hash });
      deps.store.audit('memory.create', '创建记忆', {}); return created;
    });
    return { status: 201, body: getMemory(deps, row.id) };
  });
}

export function correctMemory(deps: ControlPlaneDeps, id: string, body: CorrectMemoryBody, key?: string) {
  return shared.idempotent(deps, key, { op: 'memory.correct', id, ...body }, async () => {
    const row = deps.store.knowledge.mustMemory(id);
    if (row.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '记忆已变化');
    const scope = body.scope ?? row.scope;
    const scopeRef = body.scopeRef === undefined ? (scope === 'global' ? null : row.scope_ref) : body.scopeRef;
    assertMemoryScope(deps, scope, scopeRef);
    deps.store.atomic(() => { deps.store.knowledge.revise(row, { text: memoryText(deps, body.text), scope, scopeRef });
      deps.store.audit('memory.correct', '纠正记忆', {}); });
    return { status: 200, body: getMemory(deps, id) };
  });
}

export function remember(deps: ControlPlaneDeps, task: TaskRow, runId: string, text: string, scope: 'project' | 'employee', callId: string) {
  authority.assertEpoch(deps, task.id, task.lease_epoch);
  const key = `${runId}:${callId}`;
  return deps.store.atomic(() => {
    const previous = deps.store.knowledge.rememberCall(key);
    if (previous) return { accepted: true, memoryId: previous };
    if (deps.store.knowledge.rememberCount(runId) >= 3) throw new RdError(ErrorCodes.unauthorized_action, '每个运行最多记住三条');
    const value = memoryText(deps, text);
    const project = deps.store.mustProject(task.project_id);
    const state = initialMemoryState(JSON.parse(project.settings_json) as { memory?: { requireConfirm?: boolean } });
    const created = deps.store.knowledge.createMemory({ scope, scopeRef: scope === 'project' ? task.project_id : task.employee_id,
      text: value, state, sourceKind: 'session_summary', sessionId: task.id });
    deps.store.knowledge.recordRemember(key, runId, created.id);
    deps.store.event({ taskId: task.id, runId, type: 'memory.remembered',
      payload: { memoryId: created.id, summary: state === 'active' ? `已记住：${value}` : '已记录待确认的项目约定' } });
    return { accepted: true, memoryId: created.id };
  });
}

export function rememberReview(deps: ControlPlaneDeps, task: TaskRow, text: string): void {
  const value = reviewLesson(text, [deps.workspace.dataDir]);
  if (!value) return;
  const settings = JSON.parse(deps.store.mustProject(task.project_id).settings_json) as { memory?: { requireConfirm?: boolean } };
  const state = initialMemoryState(settings);
  const created = deps.store.knowledge.createMemory({ scope: 'project', scopeRef: task.project_id, text: value,
    state, sourceKind: 'review_comment', sessionId: task.id, quote: value });
  deps.store.event({ taskId: task.id, runId: deps.store.listRuns(task.id).at(-1)?.id ?? null, type: 'memory.remembered',
    payload: { memoryId: created.id, summary: state === 'active' ? `已记住：${value}` : '已记录待确认的项目约定' } });
}

export async function canRemember(task: TaskRow): Promise<boolean> {
  if (task.autonomy_policy !== 'v2_publish') return false;
  if (!task.runtime_binding_json) throw new RdError(ErrorCodes.conflict, '会话工程师配置缺失');
  const binding = JSON.parse(task.runtime_binding_json) as RuntimeBinding;
  const configuration = await loadEmployeeConfiguration(binding.bundlePath);
  if (configuration.manifest.bundleHash !== binding.bundleHash || configuration.manifest.employeeId !== task.employee_id ||
    configuration.manifest.revisionId !== binding.revisionId) throw new RdError(ErrorCodes.conflict, '会话工程师配置不匹配');
  return configuration.template.toolCeiling.includes('starmate_remember');
}

export async function changeMemory(deps: ControlPlaneDeps, id: string, body: { expectedVersion: number; purge?: boolean }, event: 'forget' | 'restore' | 'confirm', key?: string) {
  return shared.idempotent<ReturnType<typeof getMemory> | { status: 'purge_pending'; affectedSessions: Array<{ id: string; publicNumber: string }> }>(deps, key, { op: `memory.${event}`, id, ...body }, async () => {
    const row = deps.store.knowledge.mustMemory(id);
    if (row.version !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '记忆已变化');
    if (event === 'forget' && body.purge) {
      if (row.state === 'purged' || row.purge_pending) throw new RdError(ErrorCodes.conflict, '记忆已清除或正在清除');
      const affected = deps.store.knowledge.tasksUsing(id).map((item) => deps.store.mustTask(item.id));
      const live = affected.filter((task) => ['understanding', 'running', 'verifying'].includes(task.state) ||
        deps.store.executions.forSession(task.id).some((handle) => !canStartReplacementExecution(handle.state)));
      if (live.length) {
        deps.store.atomic(() => {
          deps.store.knowledge.changeMemory(row, 'purge', true);
          for (const task of live.filter((item) => ['understanding', 'running', 'verifying'].includes(item.state))) {
            deps.store.bumpEpoch(task.id); deps.store.systemPatch(task.id, { stopping: 1 }); deps.controllers.get(task.id)?.abort();
          }
        });
        const roots = [...new Set(live.map((task) => task.root_task_id ?? task.id))];
        for (const root of roots) {
          const task = deps.store.mustTask(root);
          if (['queued', 'understanding', 'running', 'verifying', 'waiting'].includes(task.state) &&
            (task.state !== 'waiting' || ['gate', 'question'].includes(task.wait_reason ?? ''))) {
            await deps.lifecycle.stop(root, { expectedVersion: task.version, intent: 'pause' }, `purge-${randomUUID()}`);
          }
        }
        return { status: 202, body: { status: 'purge_pending', affectedSessions: affected.map((task) => ({ id: task.id, publicNumber: task.public_number })) } };
      }
      finalizeMemoryPurge(deps, row);
      await deps.memorySync.deleteMemory(id, row.scope, row.scope_ref);
      return { status: 200, body: getMemory(deps, id) };
    }
    deps.store.atomic(() => { deps.store.knowledge.changeMemory(row, event); deps.store.audit(`memory.${event}`, '更新记忆', {}); });
    const updated = deps.store.knowledge.mustMemory(id);
    const sync = event === 'confirm' || event === 'restore'
      ? await deps.memorySync.saveConfirmed(deps.store.knowledge.memoryJson(updated))
      : event === 'forget' ? await deps.memorySync.deleteMemory(id, updated.scope, updated.scope_ref) : undefined;
    return { status: 200, body: { ...getMemory(deps, id), ...(sync ? { sync } : {}) } };
  });
}

function finalizeMemoryPurge(deps: ControlPlaneDeps, row: MemoryRow): void {
  const client = deps.remoteRunner.client instanceof FakeRemoteClient ? deps.remoteRunner.client : new FakeRemoteClient(deps.workspace.dataDir);
  for (const request of deps.store.knowledge.requestsUsing(row.id)) {
    if (!canStartReplacementExecution(request.state as Parameters<typeof canStartReplacementExecution>[0])) throw new RdError(ErrorCodes.conflict, '执行尚未确认停止');
    if (request.remote_ref?.startsWith('sim_')) client.redactMemory(request.remote_ref, row.id);
  }
  for (const call of deps.store.knowledge.rememberedExecutions(row.id)) {
    if (call.remote_ref.startsWith('sim_')) client.redactRemember(call.remote_ref, call.request_key.slice(call.run_id.length + 1));
  }
  deps.store.atomic(() => { deps.store.knowledge.finalizePurge(row); deps.store.audit('memory.purge', '清除记忆原文', {}); });
}

export async function finalizeMemoryPurges(deps: ControlPlaneDeps): Promise<void> {
  for (const row of deps.store.knowledge.pending()) {
    const tasks = deps.store.knowledge.tasksUsing(row.id).map((item) => deps.store.mustTask(item.id));
    if (tasks.some((task) => deps.store.executions.forSession(task.id).some((handle) => !canStartReplacementExecution(handle.state)))) continue;
    finalizeMemoryPurge(deps, row);
  }
}

export function exportMemories(deps: ControlPlaneDeps, filter: { scope?: string; scopeRef?: string; format?: string }) {
  const items = listMemories(deps, filter).memories.filter((item) => item.state !== 'purged');
  if (filter.format === 'md') return { contentType: 'text/markdown; charset=utf-8', content: memoryToMarkdown(items) };
  if (filter.format && filter.format !== 'json') throw new RdError(ErrorCodes.validation, '导出格式无效');
  const scope = filter.scope && ['global', 'project', 'employee'].includes(filter.scope) ? filter.scope as MemoryScope : undefined;
  return { contentType: 'application/json; charset=utf-8', content: JSON.stringify({ schemaVersion: 1, exportedAt: new Date().toISOString(),
    ...(scope ? { scope } : {}), items }, null, 2) };
}

export function listSkillCatalog(deps: ControlPlaneDeps) {
  return { skills: deps.skillCatalog.list().map(({ package: _pkg, ...item }) => item) };
}

export function listInstalledSkills(deps: ControlPlaneDeps) {
  return { skills: deps.store.knowledge.installed().map((item) => ({ id: item.id, skillId: item.skill_id, version: item.version,
    contentHash: item.content_hash, scope: item.scope, scopeRef: item.scope_ref, source: item.source, installedAt: item.installed_at })) };
}

export function listLocalSkills(deps: ControlPlaneDeps) {
  return { skills: deps.store.knowledge.localSkills().map((row) => ({ id: row.id, skillId: row.skill_id, version: row.version,
    title: row.title, summary: row.summary, category: row.category, content: row.content, contentHash: row.content_hash,
    sourceSessionId: row.source_session_id, state: row.state, createdAt: row.created_at, updatedAt: row.updated_at, versionNo: row.version_no })) };
}

export async function installSkill(deps: ControlPlaneDeps, body: InstallSkillBody, key?: string) {
  return shared.idempotent(deps, key, { op: 'skill.install', ...body }, async () => {
    const hash = requestHash(body); const previous = deps.store.knowledge.installByRequest(body.requestId);
    if (previous) {
      if (previous.request_hash !== hash) throw new RdError(ErrorCodes.idempotency_conflict, 'requestId 已用于不同安装');
      return { status: 200, body: { install: listInstalledSkills(deps).skills.find((item) => item.id === previous.id) ?? null } };
    }
    if (body.scope === 'global' && body.scopeRef) throw new RdError(ErrorCodes.validation, '全局安装不需要范围');
    if (body.scope === 'project' && body.scopeRef) deps.store.mustProject(body.scopeRef);
    if (body.scope === 'engineer_config' && !Object.hasOwn(TEMPLATE_ROOTS, body.scopeRef ?? '')) throw new RdError(ErrorCodes.not_found, '岗位模板不存在');
    const local = deps.store.knowledge.localSkillVersion(body.skillId, body.version);
    const installed = local
      ? deps.skillCatalog.installLocal({ skillId: local.skill_id, version: local.version, content: local.content, contentHash: local.content_hash })
      : deps.skillCatalog.installCatalog(body.skillId, body.version);
    const row = deps.store.atomic(() => {
      const created = deps.store.knowledge.insertInstall({ skillId: body.skillId, version: body.version,
        contentHash: installed.manifest.contentHash!, scope: body.scope, scopeRef: body.scopeRef ?? null, source: installed.source,
        requestId: body.requestId, requestHash: hash });
      deps.store.audit('skill.install', '安装技能', {}); return created;
    });
    return { status: 201, body: { install: listInstalledSkills(deps).skills.find((item) => item.id === row.id) ?? null } };
  });
}

export async function removeSkill(deps: ControlPlaneDeps, id: string, key?: string) {
  return shared.idempotent(deps, key, { op: 'skill.remove', id }, async () => {
    deps.store.atomic(() => { deps.store.knowledge.removeInstall(id); deps.store.audit('skill.remove', '移除技能', {}); });
    return { status: 200, body: { removed: true } };
  });
}

export async function packageSkill(deps: ControlPlaneDeps, ref: string, key?: string) {
  return shared.idempotent(deps, key, { op: 'skill.package', ref }, async () => {
    const task = deps.store.mustTaskByRef(ref);
    if (task.autonomy_policy !== 'v2_publish' || !['review', 'done'].includes(task.state) || !task.delivery_version || !task.plan_version_id) {
      throw new RdError(ErrorCodes.conflict, '只有已交付的 v2 会话可以打包技能');
    }
    const plan = deps.store.mustPlan(task.plan_version_id);
    const stages = JSON.parse(plan.stages_json) as Array<{ name: string; detail: string }>;
    const acceptance = JSON.parse(plan.acceptance_json) as string[];
    const title = memoryText(deps, task.title, 120);
    const summary = memoryText(deps, task.goal, 300);
    const content = memoryText(deps, `# ${title}\n\n${summary}\n\n## 方法\n${stages.map((stage) => `- ${stage.name}: ${stage.detail}`).join('\n')}\n\n## 检查\n${acceptance.map((item) => `- ${item}`).join('\n')}`, 8000);
    const contentHash = skillContentHash([{ relativePath: 'SKILL.md', sha256: sha256(content) }]);
    const row = deps.store.atomic(() => {
      const created = deps.store.knowledge.insertLocal({ skillId: `local-${randomUUID()}`, version: '1.0.0',
        title, summary, category: 'other', content, contentHash, sourceSessionId: task.id });
      deps.store.audit('skill.package', '创建本地技能草稿', { taskId: task.id }); return created;
    });
    return { status: 201, body: { skill: listLocalSkills(deps).skills.find((item) => item.id === row.id) } };
  });
}

export async function editLocalSkill(deps: ControlPlaneDeps, id: string, body: { expectedVersion: number; title: string; summary: string; content: string }, key?: string) {
  return shared.idempotent(deps, key, { op: 'skill.edit', id, ...body }, async () => {
    const row = deps.store.knowledge.localSkill(id);
    if (!row) throw new RdError(ErrorCodes.not_found, '技能草稿不存在');
    if (row.version_no !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '草稿已变化');
    const content = memoryText(deps, body.content, 8000);
    deps.store.atomic(() => { deps.store.knowledge.editLocal(row, { title: memoryText(deps, body.title, 120),
      summary: memoryText(deps, body.summary, 300), content, contentHash: skillContentHash([{ relativePath: 'SKILL.md', sha256: sha256(content) }]) });
      deps.store.audit('skill.edit', '编辑本地技能草稿', {}); });
    return { status: 200, body: { skill: listLocalSkills(deps).skills.find((item) => item.id === id) } };
  });
}

export async function activateLocalSkill(deps: ControlPlaneDeps, id: string, body: { expectedVersion: number }, key?: string) {
  return shared.idempotent(deps, key, { op: 'skill.activate', id, ...body }, async () => {
    const row = deps.store.knowledge.localSkill(id);
    if (!row) throw new RdError(ErrorCodes.not_found, '技能草稿不存在');
    if (row.version_no !== body.expectedVersion) throw new RdError(ErrorCodes.version_conflict, '草稿已变化');
    deps.store.atomic(() => { deps.store.knowledge.activateLocal(row); deps.store.audit('skill.activate', '确认本地技能', {}); });
    return { status: 200, body: { skill: listLocalSkills(deps).skills.find((item) => item.id === id) } };
  });
}
