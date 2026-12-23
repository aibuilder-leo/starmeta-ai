import { memoryTrails } from '../memory-trail';
import { failureRetrospectiveViews } from '../p1/failure-retrospective';
import type { FrozenMemory, FrozenSkill } from '../knowledge-store';
import { AuthorizationSnapshot, GateAction } from '@starmeta-ai/contracts/rd';
import * as team from './team';
import { parallelView } from './parallel';
import { designView } from './design-stage';
import * as sandboxes from './sandboxes';
import { currentWorkOutput } from './work-output';
import * as overview from './overview';
import * as memory from './memory';
import type { ControlPlaneDeps } from './deps';

export function getSession(deps: ControlPlaneDeps, ref: string) {
  const task = deps.store.mustTaskByRef(ref);
  const plan = task.plan_version_id ? deps.store.getPlan(task.plan_version_id) : undefined;
  const projection = overview.project(deps, task.id);
  return { ...projection, session: {
    autonomyPolicy: task.autonomy_policy, sourceKind: task.source_kind, sourceRef: JSON.parse(task.source_ref_json) as unknown,
    triggerId: task.trigger_id, triggerName: task.trigger_id ? deps.store.automation.getTrigger(task.trigger_id)?.name ?? null : null, trial: Boolean(task.trial),
    runnerPref: task.runner_pref, parentId: task.parent_task_id, rootId: task.root_task_id ?? task.id,
    runner: task.selected_runner, queueReason: task.queue_reason,
    memoryTrails: deps.state.p1Active ? [] : memoryTrails(deps.store.database, task.project_id, task.id),
    failureRetrospectives: deps.state.p1Active ? failureRetrospectiveViews(deps.store.database, task) : [],
    memories: JSON.parse(task.memory_set_json) as FrozenMemory[],
    proposedMemories: deps.store.knowledge.memories()
      .filter((row) => row.source_session_id === task.id && row.state === 'proposed' && !row.purge_pending)
      .map((row) => ({ id: row.id, text: row.text, version: row.version, scope: row.scope })),
    skills: JSON.parse(task.skill_set_json) as FrozenSkill[],
    knowledge: memory.knowledgeView(deps, task.id),
    parent: task.parent_task_id ? { id: task.parent_task_id, publicNumber: deps.store.mustTask(task.parent_task_id).public_number } : null,
    childKey: task.child_key,
    children: deps.store.children(task.id).map((child) => ({ id: child.id, publicNumber: child.public_number,
      childKey: child.child_key, goal: child.goal, state: child.state, waitReason: child.wait_reason,
      runner: child.selected_runner, runnerPref: child.runner_pref, queueReason: child.queue_reason })),
    executionHandles: deps.store.executions.forSession(task.id).map((handle) => ({
      id: handle.id, runnerId: handle.runner_id, runnerKind: handle.runner_kind, state: handle.state,
      epoch: handle.epoch, leaseUntil: handle.lease_until, cursor: handle.cursor,
      createdAt: handle.created_at, updatedAt: handle.updated_at,
    })),
    sandboxes: deps.store.v3.sandboxesForTask(task.id).map((sandbox) => sandboxes.sandboxView(sandbox)),
    workOutput: currentWorkOutput(deps.store, task.id, projection.task.runId),
    team: team.teamView(deps, task.id),
    parallel: parallelView(deps.store, task),
    taskCard: designView(deps.store, task),
    plan: plan ? { status: plan.status, extras: JSON.parse(plan.extras_json) as unknown,
      authorization: plan.authorization_json ? AuthorizationSnapshot.parse(JSON.parse(plan.authorization_json)) : null } : null,
    gates: deps.store.gates(task.id).map((gate) => ({
      id: gate.id, sessionId: gate.session_id, ruleId: gate.rule_id, epoch: gate.epoch, planHash: gate.plan_hash,
      actionDigest: gate.action_digest, action: GateAction.parse(JSON.parse(gate.action_json)), summary: JSON.parse(gate.summary_json) as unknown,
      state: gate.state, decisionNote: gate.decision_note, decidedBy: gate.decided_by, decidedVia: gate.decided_via,
      createdAt: gate.created_at, decidedAt: gate.decided_at,
    })),
    checkpoints: deps.store.checkpoints(task.id),
  } };
}
