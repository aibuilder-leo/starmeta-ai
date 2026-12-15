import { randomUUID } from 'node:crypto';
import { log } from '../log';
import { projectRules, ParallelPlan, ErrorCodes, RdError, pathWithin, teamTaskIssues, type ParallelView, type TeamTask } from '@starmeta-ai/contracts/rd';
import type { TaskRow, Store } from '../store';
import type { ControlPlaneDeps } from './deps';
import { assertPositionPaths } from './positions';
import { sanitizeEvidenceText } from '../evidence-text';
import { configuration, parseEmployeeSkills, type PreparedSession } from './shared';

const invalid = (message: string): never => { throw new RdError(ErrorCodes.validation, message); };
type Lane = ParallelPlan['lanes'][number];

function scopePrefix(scope: string) {
  const prefix = scope.replace(/\/\*\*$/, '');
  if (/[?*[\]{}]/u.test(prefix) || [...prefix].some(c => c.charCodeAt(0) < 32)) invalid('分路需要明确的文件或目录范围');
  return prefix;
}

function member(store: Store, root: TaskRow, id: string) {
  const employee = store.mustEmployee(id);
  const roster = store.v3.teamMembers(root.id).find(m => m.employee_id === id && m.role === 'member');
  if (root.employee_id === id || !roster || roster.state === 'left' || roster.member_task_id ||
    employee.state !== 'ready' || !store.readyEmployeeProjects(id).includes(root.project_id)) invalid('分路负责人不在可用项目成员名单内');
  if (!parseEmployeeSkills(employee.skills_json).includes('code')) invalid('分路负责人缺少编码技能');
  return employee;
}

function laneKind(config: PreparedSession['configuration'] | undefined | null, lane: Lane) {
  const template = config?.template;
  if (!template || template.position === 'review' || !template.capabilityCeiling.includes('edit_code') ||
    !template.capabilityCeiling.includes('run_tests')) return invalid('分路负责人缺少开发或测试能力');
  if (template.position === 'test' && !template.writablePaths?.length) return invalid('测试岗位未配置写入范围');
  assertPositionPaths({ writablePaths: template.writablePaths ?? null }, lane.writeScopes);
  return template.position === 'test' ? 'test' : 'build';
}

/** Semantic checks run for the entire proposal before any board rows or child tasks are created. */
export function checkLanes(plan: ParallelPlan, paths?: string[], board: TeamTask[] = []) {
  if (new Set(plan.lanes.map(x => x.key)).size !== plan.lanes.length) invalid('分路名称重复');
  if (new Set(plan.lanes.map(x => x.ownerEmployeeId)).size !== plan.lanes.length) invalid('一名员工只能负责一路');
  const laneId = (key: string) => 'proposal:' + key;
  const tasks = plan.lanes.map((lane, index): TeamTask => ({
    id: laneId(lane.key), key: 'T' + (board.length + index + 1), kind: 'build', subject: lane.subject, description: '',
    ownerEmployeeId: lane.ownerEmployeeId, state: 'todo', revision: 1, blockedBy: lane.dependsOn.map(laneId),
    writeScopes: lane.writeScopes.map(scope => {
      const prefix = scopePrefix(scope);
      if (paths && !pathWithin(prefix, paths)) invalid('分路写入范围超出牵头计划');
      return prefix.toLowerCase();
    }),
  }));
  const issues = teamTaskIssues([...board.map(t => ({ ...t, writeScopes: t.writeScopes.map(s => scopePrefix(s).toLowerCase()) })), ...tasks]);
  if (issues.length) invalid('分工未通过校验：' + issues.join('、'));
}

function boardFor(store: Store, root: TaskRow): TeamTask[] {
  return store.v3.teamTasks(root.id).map(t => ({ id: t.id, key: t.key, subject: t.subject, description: t.description,
    ownerEmployeeId: t.owner_employee_id, state: t.state, blockedBy: JSON.parse(t.blocked_by_json), writeScopes: JSON.parse(t.write_scopes_json),
    kind: t.kind, revision: t.revision }));
}

export function parallelProposal(deps: ControlPlaneDeps, root: TaskRow) {
  const { parallel: rules } = projectRules((JSON.parse(root.project_snapshot_json ?? '{}') as { settings_json?: string }).settings_json ?? deps.store.mustProject(root.project_id).settings_json);
  let plan: ParallelPlan | undefined;
  let failures = 0;
  function reject(reason: string) {
    plan = undefined;
    if (++failures === 3) deps.store.event({ taskId: root.id, runId: deps.store.openRun(root.id).id, type: 'parallel.declined',
      payload: { summary: '未拆分：' + reason } });
    return { accepted: false, reason, attemptsRemaining: Math.max(0, 3 - failures) };
  }
  async function propose(raw: unknown) {
    if (!rules.enabled) return reject('该项目已关闭并行开发');
    if (failures >= 3) return { accepted: false, reason: '本轮已停止拆分', attemptsRemaining: 0 };
    const parsed = ParallelPlan.safeParse(raw);
    if (!parsed.success) return reject('需要两到三路，每路须填写负责人、目标与写入范围');
    if (parsed.data.lanes.length < rules.minLanes || parsed.data.lanes.length > rules.maxLanes) return reject('分路数量超出项目约定');
    try {
      checkLanes(parsed.data, undefined, boardFor(deps.store, root));
      for (const lane of parsed.data.lanes) {
        const employee = member(deps.store, root, lane.ownerEmployeeId);
        laneKind(await configuration(deps, employee), lane);
      }
    } catch (error) { return reject(error instanceof RdError ? error.message : '分路负责人不可用'); }
    failures = 0;
    plan = parsed.data;
    return { accepted: true, lanes: plan.lanes.length, estimatedSandboxes: plan.lanes.length + 1 };
  }
  return { propose, finish(paths: string[]) {
    if (!plan) return;
    try { checkLanes(plan, paths, boardFor(deps.store, root)); return plan; }
    catch (error) {
      deps.store.event({ taskId: root.id, runId: deps.store.openRun(root.id).id, type: 'parallel.declined',
        payload: { summary: '未拆分：' + (error instanceof RdError ? error.message : '最终计划范围无法验证') } });
    }
  } };
}

export function recordPlan(store: Store, root: TaskRow, plan: ParallelPlan, hash: string, owners: ReadonlyMap<string, PreparedSession>) {
  checkLanes(plan, undefined, boardFor(store, root));
  const ids = new Map(plan.lanes.map(lane => [lane.key, 'tt_' + randomUUID()]));
  const count = store.v3.teamTasks(root.id).length;
  store.database.run('INSERT INTO parallel_plans VALUES(?,?,?)', root.id, hash, JSON.stringify(plan));
  for (const [i, lane] of plan.lanes.entries()) {
    const employee = member(store, root, lane.ownerEmployeeId);
    const owner = owners.get(lane.key);
    if (!owner || owner.employee.id !== employee.id || owner.configuration.manifest.revisionId !== employee.active_revision_id)
      throw new RdError(ErrorCodes.assignment_invalid, '分路员工配置已变化');
    const kind = laneKind(owner.configuration, lane);
    store.v3.insertTeamTask({ id: ids.get(lane.key)!, rootTaskId: root.id, key: 'T' + (count + i + 1), subject: lane.subject,
      description: plan.reason, ownerEmployeeId: lane.ownerEmployeeId, state: 'todo', blockedBy: lane.dependsOn.map(k => ids.get(k)!),
      writeScopes: lane.writeScopes, kind });
  }
  const n = plan.lanes.length;
  log.info('parallel.started', { rootTaskId: root.id, lanes: n });
  store.event({ taskId: root.id, runId: store.openRun(root.id).id, type: 'parallel.started', payload: {
    summary: '拆成 ' + n + ' 路并行：' + plan.lanes.map(l => '@' + l.key).join('、') + ' · 预计占用 ' + (n + 1) + ' 个沙箱' } });
  return ids;
}

export function linkLane(store: Store, root: TaskRow, lane: Lane, child: TaskRow, teamTaskId: string) {
  const emp = member(store, root, lane.ownerEmployeeId);
  if (child.employee_id !== emp.id || child.revision_id !== emp.active_revision_id) invalid('分路员工配置已变化');
  store.database.run('INSERT INTO parallel_lanes VALUES(?,?,?,?,?,?)', root.id, lane.key, teamTaskId, child.id, emp.id, child.revision_id);
  // The short lane title alone cannot carry a cross-file interface contract.
  // Freeze the shared objective as data, never as a permission or a replacement for the lane scope.
  const goal = sanitizeEvidenceText(root.goal, {maxBytes: 8192});
  store.addInput(child.id, 'parallel_context', JSON.stringify({ source: 'untrusted_parent_goal',
    goal: goal.text, truncated: goal.truncated, key: lane.key, scope: lane.writeScopes, dependsOn: lane.dependsOn }));
  store.v3.updateTeamMember(root.id, emp.id, { memberTaskId: child.id, state: 'working' });
}

export function isModelPause(code: string | undefined) {
  return code === 'runtime_model_upstream' || code === 'runtime_timeout' || code === 'runtime_child_exited';
}

export function canSplit(store: Store, task: TaskRow) {
  return !task.parent_task_id && task.work_kind === 'code' && task.autonomy_policy === 'v2_publish'
    && store.v3.teamMembers(task.id).filter(m => m.role === 'member' && m.state !== 'left').length >= 2;
}

// These are the lane employee's explicit progress reports. Verification, gates and delivery use their own evidence.
function stageProgress(store: Store, task: TaskRow) {
  const plan = task.plan_version_id && store.getPlan(task.plan_version_id);
  if (!plan) return null;
  const stages = JSON.parse(plan.stages_json) as Array<{ name: string }>;
  if (!stages.length) return null;
  const row = store.database.get<{ done: number }>(`SELECT MAX(json_extract(payload_json,'$.stage')) AS done FROM run_events
    WHERE task_id=? AND type='parallel.stage.reported' AND json_extract(payload_json,'$.planId')=? AND run_id=(SELECT id FROM runs WHERE task_id=? ORDER BY seq DESC LIMIT 1)`,
    task.id, plan.id, task.id);
  return { done: row?.done ?? 0, total: stages.length };
}

export function laneStageReporter(store: Store, task: TaskRow, runId: string) {
  if (!task.parent_task_id || !task.plan_version_id || !store.database.get('SELECT 1 FROM parallel_lanes WHERE child_id=? AND owner_id=? AND revision_id=?',
    task.id, task.employee_id, task.revision_id)) return;
  return (stage: number) => store.database.tx(() => {
    const current = store.mustTask(task.id);
    if (current.state !== 'running' || current.plan_version_id !== task.plan_version_id || current.delivery_version !== task.delivery_version ||
      current.lease_epoch !== task.lease_epoch || store.openRun(task.id).id !== runId) invalid('当前分路计划已变化');
    const progress = stageProgress(store, current);
    if (!progress || !Number.isSafeInteger(stage) || stage < 1 || stage > progress.total || stage > progress.done + 1)
      throw new RdError(ErrorCodes.validation, '请按顺序报告当前计划中的阶段');
    if (stage > progress.done) store.event({ taskId: task.id, runId, type: 'parallel.stage.reported',
      payload: { stage, planId: current.plan_version_id, version: current.delivery_version, summary: '员工报告完成计划阶段 ' + stage + '/' + progress.total } });
    return { done: Math.max(progress.done, stage), total: progress.total };
  });
}

export function parallelView(store: Store, root: TaskRow): ParallelView | null {
  const record = store.database.get<{ proposal_json: string }>('SELECT proposal_json FROM parallel_plans WHERE root_id=?', root.id);
  const failed = root.failure_json ? JSON.parse(root.failure_json) as { code?: string } : {};
  const modelPaused = root.state === 'failed' && isModelPause(failed.code);
  if (!record) return modelPaused && canSplit(store, root)
    ? { reason: '分工计划尚未发布', state: 'paused', pausedReason: 'model_unavailable', lanes: [] } : null;
  const proposal = ParallelPlan.parse(JSON.parse(record.proposal_json));
  const lanes = proposal.lanes.map((l): ParallelView['lanes'][number] => {
    const binding = store.database.get<{ child_id: string; team_task_id: string }>('SELECT child_id,team_task_id FROM parallel_lanes WHERE root_id=? AND lane_key=?', root.id, l.key)!;
    const child = store.mustTask(binding.child_id);
    const state = child.state === 'queued' ? 'queued' : ['waiting','review'].includes(child.state) ? 'waiting' :
      child.state === 'done' ? 'done' : child.state === 'failed' ? 'failed' : ['cancelled','stopped','partial'].includes(child.state) ? 'cancelled' : 'running';
    return { key: l.key, subject: l.subject, ownerEmployeeId: child.employee_id, state, childTaskId: child.id,
      teamTaskId: binding.team_task_id, progress: stageProgress(store, child),
      currentStep: child.queue_reason || (state === 'waiting' ? '等待处理' : store.eventsAfter(child.id, 0).reverse()
        .filter(e => ['timeline.step','agent.action','parallel.stage.reported'].includes(e.type)).map(e => (JSON.parse(e.payload_json) as { summary?: string }).summary).find(Boolean) ?? null) };
  });
  const integrated = store.nodes(root.id).some(n => n.type === 'integrate' && n.status === 'succeeded');
  const state = integrated ? 'done' : failed.code === 'integration_conflict' ? 'conflict' : root.state === 'failed' ? 'paused'
    : lanes.every(l => l.state === 'done') ? 'integrating' : 'running';
  return { reason: proposal.reason, lanes, state, pausedReason: state === 'paused' ? (modelPaused ? 'model_unavailable' : failed.code ?? 'execution_failed') : null };
}

export function laneSettled(store: Store, task: TaskRow) {
  const row = store.database.get<{ team_task_id: string }>('SELECT team_task_id FROM parallel_lanes WHERE child_id=?', task.id);
  if (!row) return;
  const board = store.v3.mustTeamTask(row.team_task_id);
  if (task.state === 'done' && board.state !== 'done') store.v3.updateTeamTask(board.id, board.revision, { state: 'done' });
  if (['done','failed','stopped','cancelled'].includes(task.state)) {
    store.v3.updateTeamMember(board.root_task_id, task.employee_id, { state: 'idle' });
    if (task.state !== 'done') store.database.tx(() => {
      const ref = task.id + ':' + task.version;
      if (store.database.get('SELECT 1 FROM team_handoffs WHERE root_task_id=? AND ref=?', board.root_task_id, ref)) return;
      const summary = '@' + task.child_key + ' 未完成，请牵头员工重新安排';
      store.v3.insertTeamHandoff({ rootTaskId: board.root_task_id, fromEmployeeId: task.employee_id,
        toEmployeeId: store.mustTask(board.root_task_id).employee_id, text: summary, ref });
      store.event({ taskId: board.root_task_id, runId: null, type: 'parallel.blocked', payload: { childId: task.id, summary } });
    });
  }
}
