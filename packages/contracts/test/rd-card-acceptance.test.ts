import { expect, it } from 'vitest';
import { requestsReadOnly, suggestsCodeAnalysis, analysisThenBuild, requestsLatestBranch } from '../src/rd/browser';
import { requestsDiffOnly, TaskCard, TaskCardGenerate, TaskCardAdjust, TaskCardModelOutput, TaskCardStart } from '../src/rd/browser';

it('recognizes explicit limits on delivery without treating ordinary PR requests as limits', () => {
  for (const text of ['只交付代码差异', '修完别推送', '只给 diff', '请不要提 PR', '仅输出补丁', '先不 push']) {
    expect(requestsDiffOnly(text)).toBe(true);
  }
  for (const text of ['请创建 PR', '修复差异计算', '不需要修改启动逻辑']) expect(requestsDiffOnly(text)).toBe(false);
});

const original = { expectedVersion: 2, assignments: [{ stage: 'build', employeeId: 'dev' }] };

it('distinguishes explicit work limits, version requests and a two-stage handoff', () => {
  for (const text of ['只给修复建议，不要修改代码', '先看看项目，别动代码', '只分析为什么登录失败']) {
    expect(requestsReadOnly(text)).toBe(true);
    expect(suggestsCodeAnalysis(text)).toBe(true);
  }
  expect(requestsReadOnly('修复导入，不要修改代码格式')).toBe(false);
  expect(requestsReadOnly('修改日志提示，不要修改登录逻辑')).toBe(false);
  expect(requestsReadOnly('先分析登录故障原因，再修复并补上回归测试')).toBe(false);
  expect(analysisThenBuild('先分析登录故障原因，再修复并补上回归测试')).toBe(true);
  expect(requestsLatestBranch('要看最新版本的 GitHub 主分支代码')).toBe(true);
  expect(requestsLatestBranch('请核对 GitHub main 上的代码')).toBe(true);
  expect(requestsLatestBranch('请看上游 src/main.ts')).toBe(false);
  expect(suggestsCodeAnalysis('你看看这个项目还有哪些需要提升的？')).toBe(true);
  expect(suggestsCodeAnalysis('从 main 最新提交开始实现功能')).toBe(false);
  expect(requestsDiffOnly('按第二个方案做，别推到远端')).toBe(true);
});

it('binds one follow-up to a draft revision and never accepts a bulk change or implicit copy', () => {
  const turnId = '23cdb279-7743-413e-a55f-f392c7665d03';
  const apply = { expectedVersion: 1, followUp: {turnId, action:'apply', criterion:'只检查 iOS 端'} };
  expect(TaskCardAdjust.parse(apply)).toEqual(apply);
  expect(TaskCardAdjust.safeParse({ ...apply, diffOnly: false }).success).toBe(false);
  expect(TaskCardAdjust.safeParse({ ...apply, followUp: {turnId, action:'apply'} }).success).toBe(false);
  expect(TaskCardAdjust.safeParse({ ...apply, followUp: {turnId, action:'discuss'} }).success).toBe(true);
  expect(TaskCardAdjust.safeParse({ ...apply, followUp: {turnId:'unknown', action:'discuss'} }).success).toBe(false);
});
const model = { title: '汇总退款', acceptance: ['空数组为 0'], workType: 'feature', signals: [],
  needsDesign: false, reasons: ['无需改接口'], assignments: original.assignments };

it('keeps legacy adjustments and model output compatible without delegating delivery scope', () => {
  expect(TaskCardAdjust.parse(original)).toEqual(original);
  expect(TaskCardModelOutput.parse(model)).toEqual(model);
  for (const diffOnly of [true, false]) {
    expect(TaskCardModelOutput.safeParse({ ...model, diffOnly }).success).toBe(false);
    expect(TaskCardStart.safeParse({ expectedVersion: 2, requestId: 'start', diffOnly }).success).toBe(false);
  }
  for (const extra of [{ delivery: 'push' }, { diffOnly: 'false' }, { title: '替换标题' }, { requestText: '篡改原文' }]) {
    expect(TaskCardAdjust.safeParse({ ...original, ...extra }).success).toBe(false);
  }
});

it('允许同版草稿提供新的服务端候选，客户端不能指定候选名单', () => {
  const eligibleEmployeeIds = { design: [], build: ['dev'], review: ['new-reviewer'] };
  const card = { ...model, id:'card', chatId:'11111111-1111-4111-8111-111111111111', projectId:'project',
    assignments:[{stage:'build',employeeId:'dev',problem:null}], version:2, state:'proposed',
    paused:null, startedTaskId:null, startedPlan:null, designHandoff:null, requestText:null, simulated:true,
    createdAt:'2026-01-01T00:00:00Z', updatedAt:'2026-01-01T00:00:00Z' };
  expect(TaskCard.parse(card)).toEqual(card);
  expect(TaskCard.parse({ ...card, eligibleEmployeeIds })).toEqual({ ...card, eligibleEmployeeIds });
  expect(TaskCardAdjust.safeParse({ ...original, eligibleEmployeeIds }).success).toBe(false);
});

it('allows one to six bounded, non-blank criteria in both proposals and edits', () => {
  const edit = { expectedVersion: 2, acceptance: [' 去重结果为 500 分 '], diffOnly: true };
  expect(TaskCardAdjust.parse(edit)).toEqual({ ...edit, acceptance: ['去重结果为 500 分'] });
  expect(TaskCardAdjust.parse({ ...edit, acceptance: Array(6).fill('字'.repeat(200)) }).acceptance).toHaveLength(6);
  for (const acceptance of [[], ['  '], ['a', ''], ['字'.repeat(201)], Array(7).fill('a'), [1]]) {
    expect(TaskCardAdjust.safeParse({ ...edit, acceptance }).success).toBe(false);
    expect(TaskCardModelOutput.safeParse({ ...model, acceptance }).success).toBe(false);
  }
});

it('仓库只读分析允许详细问题，保留验收空间，不能同时请求设计转开发', () => {
  const request = { requestId: 'read', repositoryAnalysis: true, text: '分析一下当前这个代码库' };
  expect(TaskCardGenerate.parse(request)).toEqual(request);
  const question = { ...request, text: '字'.repeat(2000), preferredEmployeeId: 'analyst' };
  expect(TaskCardGenerate.parse(question)).toEqual(question);
  for (const extra of [{ text: undefined }, { text: '字'.repeat(2001) }, { designFirst: true }])
    expect(TaskCardGenerate.safeParse({ ...request, ...extra }).success).toBe(false);
});

it('指定员工需要单独的需求正文，不从私聊、会议或历史基线中推断', () => {
  const request = { requestId:'draft', preferredEmployeeId:'dev', text:'修复重复导入' };
  expect(TaskCardGenerate.parse(request)).toEqual(request);
  for (const extra of [{text:undefined}, {preferredEmployeeId:' '}, {meetingActionId:'action'}, {designFirst:true},
    {baseline:{taskId:'task',deliveryVersion:1,evidenceId:'v1'}}])
    expect(TaskCardGenerate.safeParse({...request, ...extra}).success).toBe(false);
});
