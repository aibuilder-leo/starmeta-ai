import { expect, it } from 'vitest';
import { TaskCard, TaskCardGenerate, TaskCardAdjust, TaskCardModelOutput, TaskCardStart } from '../src/rd/browser';

const original = { expectedVersion: 2, assignments: [{ stage: 'build', employeeId: 'dev' }] };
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

it('仓库只读分析只接受可直接作为标题的问题，不能同时请求设计转开发', () => {
  const request = { requestId: 'read', repositoryAnalysis: true, text: '分析一下当前这个代码库' };
  expect(TaskCardGenerate.parse(request)).toEqual(request);
  for (const extra of [{ text: undefined }, { text: '字'.repeat(81) }, { designFirst: true }])
    expect(TaskCardGenerate.safeParse({ ...request, ...extra }).success).toBe(false);
});
