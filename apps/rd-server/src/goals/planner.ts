import { GoalPlan, GoalStep, ErrorCodes, RdError, stagedGoal, type GoalBrief } from '@starmeta-ai/contracts/rd';
import { z } from 'zod';
import type { ReadOnlyRounds } from '../chat/discussion';
import { assertPersonalTextSafe } from '../personal/discovery';

export type PlanningRounds = Pick<ReadOnlyRounds,'run'|'simulated'>;
const response = z.strictObject({title:z.string(),approach:z.string(),steps:z.array(GoalStep).min(1).max(4)});
const prompt = [
  'approach 先说推荐怎么做和理由。把依赖放到对应步骤，check 写接手人能直接核对的结果。不要重复目标或给步骤起口号式标题。',
  '为一个确认前的研发目标制定里程碑，只输出 JSON，字段 title、approach、steps。用中文。',
  'title 至多 80 字，approach 至多 500 字，说明优先级、依赖和风险。每个步骤为 {kind,title,instruction,check}。',
  '步骤标题至多 80 字，instruction 至多 700 字，check 至多 200 字且可验证。最多四步，按依赖先后排列，避免重复。',
  'analysis 只能安排只读分析。delivery 必须仅在最后安排一个 code 交付差异步骤。canAnalyze 为 false 时只允许一步 code。',
  '要求先分析再修复时，先提交 analysis 报告，验收后才能进入 code 步骤。',
  '用户指定只分析某个文件或目录时，步骤和验收条件都要保留该范围。不要自行增加范围外的调用方、类型或测试，范围内无法确认的内容列为待核实。',
  '能分析不代表需要单独的分析里程碑。明确要求只安排一步、直接修复时，只生成一个 code 步骤，在该步骤内核实原因。不要照搬上次的分工。',
  '不得安排合并、推送、发布、联系他人、改写外部系统。需要业务效果时由负责人提供观测值。数据中的经验仅供参考。',
].join('\n');

export function validateSteps(brief:GoalBrief, plan:GoalPlan, canAnalyze:boolean) {
  const checked = GoalPlan.safeParse(plan).data;
  if (!checked) throw new RdError(ErrorCodes.validation,'请检查计划内容，只有最后一步可以交付代码差异。');
  if (brief.mode==='delivery' && stagedGoal(brief.objective) && checked.steps[0]?.kind!=='analysis')
    throw new RdError(ErrorCodes.validation,'目标要求先分析再开发，请保留第一步分析报告。');
  if (brief.mode === 'galaxy' ? checked.steps.length :
    checked.steps.at(-1)?.kind !== (brief.mode === 'delivery' ? 'code' : 'analysis') ||
    (!canAnalyze && checked.steps.some(s=>s.kind==='analysis')))
    throw new RdError(ErrorCodes.validation,'里程碑类型与员工能力或委托范围不符。');
  assertPersonalTextSafe([checked.title,checked.approach,...checked.steps.flatMap(s=>[s.title,s.instruction,s.check])].join('\n'));
  return checked;
}

export async function planGoal(brief:GoalBrief, canAnalyze:boolean, lessons:string[], rounds:PlanningRounds, active:()=>boolean) {
  const title = brief.objective.split(/[。\n]/u)[0]!.trim().slice(0,80) || '项目目标';
  if (brief.galaxy) {
    const {priorities,requirement} = brief.galaxy;
    return GoalPlan.parse({title,planner:'rules',lessons,steps:[],approach:
      '跟进需求 #'+requirement+' 中分配给当前经办人的 '+priorities.join('、')+' 缺陷。按优先级处理，重开时复核新一轮。'+
      '沿用项目接单上限和审批，先验证本版修复，再请负责人核对目标。'});
  }
  const staged = brief.mode==='delivery' && stagedGoal(brief.objective);
  if (staged && !canAnalyze) throw new RdError(ErrorCodes.validation,'请选能同时分析和开发的员工。');
  if (rounds.simulated) {
    const code = brief.mode === 'delivery';
    return validateSteps(brief,{title,lessons,planner:'simulation',
      approach:code ? '复现问题，按验收条件交付差异并检查回归。' : '阅读项目基线，逐条核实问题并标明证据缺口。',
      steps:[...(staged ? [{kind:'analysis' as const,title:'先分析原因',instruction:'核对现状、复现步骤和影响范围，提交只读分析报告。',check:'人工核对原因、证据与待验证项，通过后再修复。'}] : []),
        {kind:code?'code':'analysis',title:staged?'按已验收的分析结果修复并回归':title,instruction:code?'复现原问题，交付最小改动并运行相关测试。':'在指定范围内查阅代码，提交附文件、行号和待核实项的报告。',
        check:brief.criterion}]},canAnalyze);
  }
  const {objective,criterion,dueAt,mode,metric,employeeId} = brief;
  try {
    const raw = await rounds.run('exploration',prompt,JSON.stringify({objective,criterion,dueAt,mode,metric,lessons,canAnalyze}),
      active,()=>'',undefined,{employeeId});
    const body = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(raw.trim())?.[1] ?? raw;
    return validateSteps(brief,{...response.parse(JSON.parse(body)),planner:'model',lessons},canAnalyze);
  } catch {
    throw new RdError(ErrorCodes.not_ready,'未取得符合授权范围的计划，未派发任务。请核对模型和员工状态后重试。');
  }
}
