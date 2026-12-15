import { fixtureConfirmation } from './fixture-confirmation';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openServer } from '../src/boot';

/**
 * 一条可本地跑的主线：创建员工 → 派活 → 澄清 → 确认计划 → 执行 → 平台验证 → 待验收。
 * 使用 FakeRuntime 与本地假 publisher，不读取 GitLab 令牌。
 */
const dir = mkdtempSync(join(tmpdir(), 'starmate-e2e-'));
const opened = openServer(dir, { fakeCloud: true });
try {
  const employee = await opened.cp.createEmployee({
    requestId: 'e2e_emp',
    name: '阿程',
    templateId: 'backend-engineer',
    scopeText: '工单平台后端',
    projectId: 'prj_demo',
    environmentId: 'env_local',
  }, 'e2e_emp');
  if (employee.body.employee.state !== 'ready') throw new Error(`员工未就绪：${employee.body.employee.state}`);
  const created = await opened.cp.createTask({
    goal: '修复 CSV 导出中文乱码，补一个回归测试',
    employeeId: employee.body.employee.id,
    projectId: 'prj_demo',
    requestId: 'e2e_task',
  }, 'e2e_task');
  const taskId = created.body.task.id;
  const runId = created.body.task.runId;
  if (created.body.task.state !== 'waiting' || created.body.task.waitReason !== 'question') {
    throw new Error(`派活后应等待澄清，实际 ${created.body.task.state}/${created.body.task.waitReason}`);
  }
  const answered = await opened.cp.answer(taskId, {
    expectedVersion: created.body.task.version,
    answers: [{ questionId: 'q_delivery', optionId: 'merge_request' }],
  }, 'e2e_answer');
  if (answered.body.task.runId !== runId || answered.body.task.waitReason !== 'plan') {
    throw new Error('回答问题后 Run 变化或没有进入确认计划');
  }
  const started = await opened.cp.start(taskId, {
    expectedVersion: answered.body.task.version,
    planVersionId: answered.body.plan?.id ?? '',
  }, 'e2e_start');
  if (started.body.task.runId !== runId) throw new Error('确认计划后 Run 被换掉了');
  if (started.body.task.state !== 'review') throw new Error(`执行后应待验收，实际 ${started.body.task.state}`);
  if (!started.body.evidence?.passed) throw new Error('平台验证未通过');
  if (started.body.mr?.simulated !== true) throw new Error('未配置 GitLab 时应得到模拟 MR');
  const accepted = await opened.cp.decide(taskId, started.body.task.deliveryVersion, {
    expectedVersion: started.body.task.version,
    decision: 'accept',
    ...fixtureConfirmation(started.body.evidence),
    comment: '可以合入，仍由人在 GitLab 合并',
  }, 'e2e_accept');
  if (accepted.body.task.state !== 'done') throw new Error(`验收后应为已完成，实际 ${accepted.body.task.state}`);
  await opened.cp.updateEnvironment('env_local', { expectedVersion: 1, capabilities: ['read_code', 'edit_code', 'run_tests', 'submit_report'] }, 'e2e_v2_env');
  const session = await opened.cp.createSession({ requestId: 'e2e_v2', goal: '【依赖】升级依赖并完成验证', runnerPref: 'auto' }, 'e2e_v2');
  const waiting = opened.cp.getSession(session.body.task.id);
  const gate = waiting.session.gates[0];
  if (waiting.session.plan?.status !== 'published' || waiting.task.waitReason !== 'gate' || gate?.ruleId !== 'dependency_change') throw new Error('v2 未公示计划或进入依赖闸门');
  const approved = await opened.cp.decideGate(waiting.task.id, gate.id, { expectedVersion: waiting.task.version, decision: 'approve' }, 'e2e_v2_approve');
  if (approved.body.task.state !== 'review' || approved.body.plan?.delivery !== 'diff' ||
    !approved.body.evidence?.passed || !approved.body.evidence.codingArtifacts?.files.some((file) => file.path === 'package.json')) throw new Error('v2 闸门批准后未形成已验证 diff 交付');
  const ruleResponse = await opened.app.inject({ method: 'POST', url: '/api/triggers',
    headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'e2e-trigger' }, payload: {
      requestId: 'e2e-trigger', name: '合成 API 规则', spec: { kind: 'api' }, taskKind: 'review',
      employeeId: employee.body.employee.id, projectId: 'prj_demo', goalTemplate: '自动审查 {{text}}',
      budget: { maxWallMs: 120000, maxModelCostMilli: 0, maxRetries: 3 },
    } });
  if (ruleResponse.statusCode !== 201) throw new Error(`规则创建失败：${ruleResponse.statusCode}`);
  const rule = ruleResponse.json() as { trigger: { id: string; version: number }; apiToken: string };
  const enabled = await opened.app.inject({ method: 'POST', url: `/api/triggers/${rule.trigger.id}/state`,
    headers: { authorization: 'Bearer dev-session', 'idempotency-key': 'e2e-enable' },
    payload: { expectedVersion: rule.trigger.version, event: 'enable' } });
  if (enabled.statusCode !== 200) throw new Error('规则启用失败');
  const fire = () => opened.app.inject({ method: 'POST', url: `/api/v1/inbound/${rule.trigger.id}`,
    headers: { authorization: `Bearer ${rule.apiToken}` }, payload: { externalId: 'e2e-event', text: '合成输入' } });
  const first = await fire(); const second = await fire();
  const firstBody = first.json() as { outcome: string; sessionId?: string };
  const secondBody = second.json() as { outcome: string; sessionId?: string };
  if (first.statusCode !== 200 || firstBody.outcome !== 'created' || !firstBody.sessionId || secondBody.sessionId !== firstBody.sessionId || secondBody.outcome !== 'created') throw new Error('API 规则触发或去重失败');
  const project = opened.cp.listProjects().projects[0]!;
  await opened.cp.updateProjectCloud(project.id, { expectedVersion: project.version, allowed: true, acknowledgeUpload: true }, 'e2e-cloud');
  const tree = await opened.cp.createSession({ requestId: 'e2e-tree', goal: '【并行】验证并行子会话',
    employeeId: employee.body.employee.id, projectId: project.id, runnerPref: 'local' }, 'e2e-tree');
  const treeView = opened.cp.getSession(tree.body.task.id);
  if (treeView.task.state !== 'review' || treeView.session.children?.length !== 2 ||
    !treeView.session.children.every((child) => child.state === 'done') || !treeView.evidence?.passed ||
    treeView.evidence.codingArtifacts?.files.length !== 2) throw new Error('并行子会话未完成本地集成验证');
  // X1（第二轮）把记忆缺省值改为“确认后生效”；本段继续验证项目显式关闭确认时
  // “明确的项目约定直接生效并注入下一会话”的既有行为，因此先显式写入 requireConfirm:false。
  const memoryProject = opened.cp.store.mustProject(project.id);
  opened.cp.store.updateProject(project.id, memoryProject.version, { settings: {
    ...(JSON.parse(memoryProject.settings_json) as Record<string, unknown>), memory: { requireConfirm: false } } });
  const memorySource = await opened.cp.createSession({ requestId: 'e2e-memory-source', goal: '验证记忆生成', runnerPref: 'local' }, 'e2e-memory-source');
  const sourceView = opened.cp.getSession(memorySource.body.task.id);
  await opened.cp.decide(sourceView.task.id, sourceView.task.deliveryVersion,
    { expectedVersion: sourceView.task.version, decision: 'reject', comment: '仅修正本版用例。\n项目约定：以后先验证边界输入' }, 'e2e-memory-rework');
  const learned = opened.cp.listMemories().memories.find((item) => item.text === '以后先验证边界输入');
  if (!learned) throw new Error('返工意见没有生成记忆');
  const nextSession = await opened.cp.createSession({ requestId: 'e2e-memory-next', goal: '验证冻结记忆', runnerPref: 'local' }, 'e2e-memory-next');
  if (!opened.cp.getSession(nextSession.body.task.id).session.memories.some((item) => item.id === learned.id)) throw new Error('下一会话没有冻结记忆');
  process.stdout.write([
    'e2e ok',
    `employee=${employee.body.employee.id}`,
    `task=${started.body.task.publicNumber}`,
    `run=${runId}`,
    `state=${accepted.body.task.state}`,
    `mr=${started.body.mr?.url}`,
    `v2=${approved.body.task.publicNumber}`,
    `auto=${firstBody.sessionId}`,
    `tree=${treeView.task.publicNumber}`,
    `memory=${learned.id}`,
  ].join(' ') + '\n');
} finally {
  await opened.release();
}
