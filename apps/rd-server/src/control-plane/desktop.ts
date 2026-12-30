import { ErrorCodes, RdError, type Checkpoint, type DesktopCodingCall, type DesktopMap, type DesktopReceipt, type DesktopRun } from '@starmeta-ai/contracts/rd';
import { boundMap, desktopHistory } from '../desktop/pilot';
import { digest, routes } from '../desktop/recipes';
import type { TaskRow } from '../store';
import type { VerifyResult } from '../verify';
import type { ControlPlaneDeps } from './deps';
import { assertEpoch } from './authority';
import { budgetOf, currentPlan, killSwitch } from './shared';

const unavailable = (message: string) => new RdError(ErrorCodes.not_ready, message);

export function desktopReceipt(deps: ControlPlaneDeps, task: TaskRow, attempt: string, stage: DesktopCodingCall['stage']) {
  return (receipt: DesktopReceipt) => {
    assertEpoch(deps, task.id, task.lease_epoch);
    const data = { stage, attempt, receipt };
    deps.store.putArtifact({ taskId: task.id, kind: 'desktop_call', deliveryVersion: task.delivery_version || 1, path: '',
      sha256: digest(JSON.stringify(data)), baseSha: task.base_sha!, data });
  };
}

async function measure(deps: ControlPlaneDeps, task: TaskRow, map: DesktopMap, sha?: string) {
  const pilot = deps.desktop;
  const signal = deps.controllers.get(task.id)?.signal;
  if (!pilot || !signal || task.selected_runner !== 'local'
    || (sha && (!task.workspace_path || currentPlan(deps, task).delivery !== 'diff')))
    throw unavailable('桌面试点不可用或交付范围已变化，不得跳过验收');
  const runId = deps.store.openRun(task.id).id;
  const event = (summary: string) => deps.store.event({ taskId: task.id, runId, type: 'timeline.step',
    payload: { runId, stage: sha ? 'verify' : 'prepare', summary } });
  const budget = budgetOf(task);
  const active = () => {
    assertEpoch(deps, task.id, task.lease_epoch);
    return !killSwitch(deps) && !deps.state.shuttingDown;
  };
  active();
  event(sha ? '小审正在新窗口独立验收 ' + sha.slice(0, 8) : '星伴正在 Studio 定位并复现原问题');
  const answer = deps.store.answers(task.id).findLast(item => item.questionId === 'q_studio_path');
  const goal = answer && 'text' in answer ? task.goal + '\n用户补充的复现条件（仅供定位）\n' + answer.text : task.goal;
  const record = await pilot.execute({ task, goal, active, signal,
    ...(sha ? { candidate: { sha, exhausted: budget.verifyFails + 1 >= budget.maxVerifyFails } } : {}) }, map);
  assertEpoch(deps, task.id, task.lease_epoch);
  deps.store.putArtifact({ taskId: task.id, kind: 'desktop_run', deliveryVersion: task.delivery_version || 1, path: '',
    sha256: digest(JSON.stringify(record)), baseSha: map.calibration.sha, data: record });
  const labels = { reproduced: '已自主复现', not_reproduced: '原问题未复现，暂停开发', blocked: '桌面验收受阻',
    rework: '独立验收失败，反例已重现，自动退回开发', exhausted: '已达返工上限', pass: '桌面独立验收通过' };
  event(labels[record.status] + ' · ' + record.reason.slice(0, 160));
  if (!sha && record.status === 'blocked') throw unavailable(labels[record.status] + '。' + record.reason);
  return record;
}

export async function reproduce(deps: ControlPlaneDeps, task: TaskRow) {
  const map = boundMap(deps.store, task.id);
  if (!map) return;
  const view = await deps.desktop?.view(task.project_id);
  if (view?.stale || view?.approved?.revision !== map.revision || task.selected_runner !== 'local')
    throw unavailable('桌面授权已失效，请重新核定范围');
  if (!desktopHistory(deps.store, task.id).some(r => r.status === 'reproduced' && r.revision === map.revision)) {
    const record = await measure(deps, task, map);
    if (record.status === 'not_reproduced') {
      if (task.plan_version_id) throw unavailable('未复现，不能开始写入');
      return {
        id: 'q_studio_path', noAssume: true,
        prompt: '当前提交 ' + record.sha.slice(0, 8) + ' 未复现。' + record.reason + '。请补充可复现的入口、筛选或编辑状态，或再次尝试原步骤。',
        options: [{ id: 'retry', label: '在新窗口重试原步骤' }],
      };
    }
  }
}

// A blocked desktop receipt can survive a crash before the verification
// checkpoint is written. Only replay the submitted, unchanged candidate.
export function interruptedDesktop(deps: ControlPlaneDeps, task: TaskRow, latest: Checkpoint) {
  if (latest.kind !== 'stage_done' || latest.stageIndex !== 2 || !latest.headSha) return false;
  const map = boundMap(deps.store, task.id);
  if (!map) return false;
  const record = desktopHistory(deps.store, task.id).at(-1);
  if (record?.status !== 'blocked' || record.sha !== latest.headSha || record.revision !== map.revision) return false;
  const candidate = deps.store.artifacts(task.id).find(a => a.kind === 'candidate' || a.kind === 'candidate_rejected');
  if (candidate?.kind !== 'candidate' || candidate.delivery_version !== (task.delivery_version || 1)
    || candidate.base_sha !== task.base_sha || JSON.parse(candidate.data_json).claimedSha !== latest.headSha
    || !task.workspace_path || !task.home_path || deps.workspace.digest(task.workspace_path, task.home_path) !== latest.workspaceDigest)
    throw new RdError(ErrorCodes.conflict, '受阻的桌面候选已变化，无法按原提交恢复验收');
  return true;
}

export function desktopFeedback(deps: ControlPlaneDeps, task: TaskRow) {
  const run = desktopHistory(deps.store, task.id).findLast(r => ['reproduced', 'rework', 'exhausted'].includes(r.status));
  const map = boundMap(deps.store, task.id);
  if (!run || !map) return;
  const checks = run.proofs[0]?.checks.filter(c => c.outcome === 'fail') ?? [];
  return { phase: run.status, sha: run.sha, reason: run.reason, revision: map.revision, dsh: map.calibration.dsh,
    source: [...new Set(['src/client/theme.mjs', 'src/client/dsh/mount.mjs', ...checks.map(c => routes[c.id].source)])],
    failures: checks.map(c => ({
      expected: routes[c.id].expected, steps: c.steps.map(s => s.action + ' → ' + s.observed),
    })) };
}

export async function checkDesktop(deps: ControlPlaneDeps, task: TaskRow, result: VerifyResult) {
  const map = boundMap(deps.store, task.id);
  if (!map) return;
  if (!result.passed) {
    const unavailable = result.tests.some(test => test.reason === 'sandbox_policy_denied'
      || test.reason === 'runner_unavailable' || ['unknown', 'timeout', 'cancelled'].includes(test.status));
    const basis = unavailable ? '验证环境受阻，不消耗代码返工次数' : '平台检查未通过，未启动桌面候选';
    result.checks.push({ text: 'Studio 桌面验收', result: 'unverified', basis });
    return unavailable ? basis : undefined;
  }
  const record: DesktopRun = await measure(deps, task, map, result.commitSha);
  if (record.status === 'blocked') {
    // Save the independent clone's results and checkpoint this exact SHA before
    // pausing. Recovery repeats verification, never a new developer turn.
    result.passed = false;
    result.checks.push({ text: 'Studio 桌面验收', result: 'unverified', basis: record.reason });
    return record.reason;
  }
  for (const check of record.proofs[0]!.checks) {
    result.checks.push({ text: check.id + ' · ' + routes[check.id].title,
      result: check.outcome === 'pass' ? 'pass' : 'fail', basis: check.actual + ' · ' + record.id });
  }
  result.passed = record.status === 'pass';
}
