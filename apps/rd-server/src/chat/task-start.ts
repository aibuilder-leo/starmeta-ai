import { z } from 'zod';
import { ReportSource } from '@starmeta-ai/contracts/rd';
import { acceptedReport } from './report-source';
import { DeliveryBaseline, ErrorCodes, GroupTeam, MeetingActionRef, ONBOARDING_GOAL, ONBOARDING_SKILLS, requestHash, RdError, TASK_CARD_QUESTION_LIMIT, type CreateSessionBody, type TaskCard } from '@starmeta-ai/contracts/rd';
import type { Store, TaskRow } from '../store';
import { sanitizeEvidenceText } from '../evidence-text';
import { parseEmployeeSkills } from '../control-plane/shared';
import { bindIntake, IntakeRef } from '../intake/claims';
import { bindGoalStep } from '../goals/guard';
import { assertGroupDispatch } from './group-dispatch';
import { availableAction } from './meeting-notes';

const actor = z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('local') }),
  z.strictObject({ kind: z.literal('user'), issuer: z.string().min(1), subjectId: z.string().min(1) })]);
export const CardSource = z.strictObject({
  reportSource: ReportSource.optional(),
  cardId: z.string().min(1), stage: z.enum(['design','build','analysis']), buildEmployeeId: z.string().nullable(), designEmployeeId: z.string().nullable(),
  reviewEmployeeId: z.string().nullable(), startedBy: actor, title: z.string().max(80), acceptance: z.array(z.string().max(200)).max(6),
  baseline: DeliveryBaseline.optional(), designTaskId: z.string().optional(), diffOnly: z.literal(true).optional(), groupTeam: GroupTeam.optional(),
  meetingAction: MeetingActionRef.optional(), intakeRef: IntakeRef.optional(),
  repositoryQuestion: z.string().min(1).max(TASK_CARD_QUESTION_LIMIT).optional(),
  latestBranch: z.literal(true).optional(),
});
export type CardSource = z.infer<typeof CardSource>;

export function groupTeamOf(task: Pick<TaskRow, 'source_kind' | 'source_ref_json'>) {
  if (task.source_kind === 'task_card') return CardSource.parse(JSON.parse(task.source_ref_json)).groupTeam;
}

/** Keep the 4000-character request separate from the frozen criteria. Redact each value before JSON encoding. */
export function groupRequirementOf(task: Pick<TaskRow, 'source_kind' | 'source_ref_json' | 'goal'>) {
  if (task.source_kind !== 'task_card') return;
  const card = CardSource.parse(JSON.parse(task.source_ref_json));
  if (!card.groupTeam) return;
  const clean = (text: string) => sanitizeEvidenceText(text, { maxBytes: 65536 });
  return { goal: clean(task.goal), acceptance: card.acceptance.map(item => clean(item).text) };
}

/** This restriction is frozen by the card owner, never inferred from a prompt or a model plan. */
export function isDiffOnlyCard(task: Pick<TaskRow, 'task_kind' | 'source_kind' | 'source_ref_json'>): boolean {
  if (task.task_kind !== 'coding' || task.source_kind !== 'task_card') return false;
  const source = CardSource.parse(JSON.parse(task.source_ref_json));
  if (source.stage !== 'build') throw new RdError(ErrorCodes.conflict, '开发任务与任务卡阶段不一致');
  return source.diffOnly === true;
}

export type CardActor = CardSource['startedBy'];
export type DispatchCard = (body: CreateSessionBody & { projectId: string }, source: CardSource) => Promise<{ task: { id: string } }>;

// Only the onboarding endpoints mint this source. Preserve its shape for retries and frozen sessions.
const onboardingPrefix = 'trial-';
export function isOnboardingCard(source?: CardSource) {
  return source?.stage === 'analysis' && source.cardId.startsWith(onboardingPrefix) && source.title === ONBOARDING_GOAL;
}

// Both entry points must check the named employee. An onboarding report from a substitute is not evidence.
export function onboardingSession(projectId: string, employeeId: string, requestId: string, startedBy: CardActor) {
  const cardId = onboardingPrefix + requestHash([projectId,employeeId,startedBy,requestId]);
  const body = { requestId:cardId,workKind:'analysis',goal:ONBOARDING_GOAL,projectId,employeeId,
    memberEmployeeIds:[],runnerPref:'auto' } satisfies CreateSessionBody;
  const source: CardSource = { cardId,startedBy,stage:'analysis',designEmployeeId:employeeId,
    buildEmployeeId:null,reviewEmployeeId:null,title:ONBOARDING_GOAL,acceptance:['报告只读检查结果与缺口'] };
  return { body,source };
}

export async function startFromCard(card: TaskCard, startedBy: CardActor, dispatch: DispatchCard) {
  const selected = (stage: string) => card.assignments.find(a => a.stage === stage)?.employeeId ?? null;
  const build = selected('build'), design = selected('design'), review = selected('review');
  if (card.workType === 'analysis') {
    if (!design || card.needsDesign || build || review) throw new RdError(ErrorCodes.assignment_invalid, '请重新选择只读分析员工');
    const question = card.repositoryAnalysis ? card.requestText! : card.title;
    const source: CardSource = { cardId: card.id, stage: 'analysis', buildEmployeeId: null, designEmployeeId: design,
      ...(card.latestBranch ? {latestBranch:true} : {}),
      ...(question !== card.title ? { repositoryQuestion: question } : {}),
      reviewEmployeeId: null, startedBy, title: card.title, acceptance: card.acceptance, ...(card.meetingAction ? { meetingAction: card.meetingAction } : {}) };
    if (card.reportSource) source.reportSource=card.reportSource;
    const result = await dispatch({ requestId: 'card:' + card.id + ':analysis', goal: question + '\n\n验收：\n' + card.acceptance.join('\n'),
      projectId: card.projectId, workKind: 'analysis', employeeId: design, memberEmployeeIds: [], runnerPref: 'auto' }, source);
    return { startedTaskId: result.task.id, startedPlan: { mode: 'analysis' as const, designTaskId: null, buildTaskId: null, pending: null } };
  }
  if (!build || (card.needsDesign && !design) || build === review) throw new RdError(ErrorCodes.assignment_invalid, '开发、方案或评审分工无效');
  const stage = card.needsDesign ? 'design' : 'build';
  const source: CardSource = { cardId: card.id, stage, buildEmployeeId: build, designEmployeeId: design, reviewEmployeeId: review,
    startedBy, title: card.title, acceptance: card.acceptance, ...(card.meetingAction ? { meetingAction: card.meetingAction } : {}), ...(card.baseline ? { baseline: card.baseline } : {}), ...(card.diffOnly ? { diffOnly: true as const } : {}) };
  const goal = (card.needsDesign ? '方案设计：' + card.title + '\n请只读阅读代码与项目约定，给出数据与接口变更、影响范围、迁移与回滚、风险及验收建议。在报告结论与建议中按实际涉及的内容分行标注数据、接口、前端、迁移、回滚、验收，标注后用中文冒号，代码用反引号。方案通过后交由开发员工实施。' : card.baseline || card.reportSource ? card.requestText ?? card.title : card.title) +
    '\n\n验收：\n' + card.acceptance.map(text => '- ' + text).join('\n');
  const members = [...new Set([...(card.needsDesign ? [build] : []), ...(review ? [review] : [])])];
  if (card.reportSource) {
    source.reportSource=card.reportSource;
    source.repositoryQuestion=card.requestText!;
  }
  const result = await dispatch({ requestId: 'card:' + card.id + ':' + stage, goal, projectId: card.projectId,
    workKind: card.needsDesign ? 'analysis' : 'code', employeeId: card.needsDesign ? design! : build, memberEmployeeIds: members, runnerPref: 'auto' }, source);
  const id = result.task.id;
  return { startedTaskId: id, startedPlan: { mode: card.needsDesign ? 'design_first' as const : 'build' as const,
    designTaskId: card.needsDesign ? id : null, buildTaskId: card.needsDesign ? null : id, pending: card.needsDesign ? { buildEmployeeId: build, reviewEmployeeId: review } : null } };
}

/** Called inside the same transaction that freezes the work item, before a run is dispatched. */
export function bindCardTeam(store: Store, task: TaskRow, source: CardSource) {
  if (source.reportSource) {
    const {source:report,referenceOnly}=acceptedReport(store,task.project_id,source.reportSource);
    if (report.baseSha!==source.reportSource.baseSha || (report.action==='verify' ? source.stage!=='analysis'
      : source.stage!=='build' || !source.diffOnly)) throw new RdError(ErrorCodes.conflict,'跟进方式与来源报告不符');
    store.addInput(task.id,'source_report',JSON.stringify({...report,referenceOnly}));
  }
  bindGoalStep(store.database,task,source);
  if (source.intakeRef) bindIntake(store.database, task, source, source.intakeRef);
  const delegates = source.groupTeam?.delegates ?? [];
  // 同一行动项可能有多张任务卡，在建任务的事务里保证只启动一个。方案转开发沿用同一条。
  if (source.meetingAction && !source.designTaskId) availableAction(store.database, task.project_id, source.meetingAction.id, source.startedBy.kind === 'user' ? source.startedBy.subjectId : 'local');
  if (source.groupTeam) {
    if (source.designTaskId || (source.stage === 'analysis' ? delegates.length > 0 || source.groupTeam.assistantTask || source.diffOnly : Boolean(source.designEmployeeId)) ||
        delegates.some(d => d.employeeId === task.employee_id || d.employeeId === source.reviewEmployeeId))
      throw new RdError(ErrorCodes.assignment_invalid, '群组分工与任务不一致');
    assertGroupDispatch(store, source, task.id);
  }
  for (const [id, skill] of [[source.buildEmployeeId,'code'],[source.reviewEmployeeId,'review'],[source.stage !== 'build' ? source.designEmployeeId : null,'observe']] as const) {
    if (!id) continue;
    const employee = store.mustEmployee(id);
    const skills = parseEmployeeSkills(employee.skills_json);
    const qualified = skills.includes(skill) || (skill === 'observe' && (employee.template_id === 'architect' ||
      ((isOnboardingCard(source) || source.intakeRef) && skills.some(item => ONBOARDING_SKILLS.includes(item)))));
    if (employee.state !== 'ready' || !store.readyEmployeeProjects(id).includes(task.project_id) || !qualified)
      throw new RdError(ErrorCodes.assignment_invalid, '员工状态、能力或负责项目已变化');
  }
  if (source.stage === 'analysis') {
    if (task.work_kind !== 'analysis' || task.employee_id !== source.designEmployeeId || source.buildEmployeeId ||
      source.reviewEmployeeId || source.designTaskId) throw new RdError(ErrorCodes.assignment_invalid, '只读分析分工无效');
    store.database.run('INSERT INTO card_analysis_tasks(card_id,project_id,task_id) VALUES(?,?,?)', source.cardId, task.project_id, task.id);
  } else {
    if (!source.buildEmployeeId || source.buildEmployeeId === source.reviewEmployeeId) throw new RdError(ErrorCodes.assignment_invalid, '开发与交叉检查须由不同员工负责');
    if (store.database.get('SELECT 1 FROM card_stage_tasks WHERE card_id=? AND stage=?', source.cardId, source.stage))
      throw new RdError(ErrorCodes.conflict, '此阶段的工作项已经创建');
    store.database.run('INSERT INTO card_stage_tasks(card_id,stage,project_id,task_id) VALUES(?,?,?,?)', source.cardId, source.stage, task.project_id, task.id);
  }
  store.systemPatch(task.id, { source_kind: 'task_card', source_ref_json: JSON.stringify(source), ...(source.designTaskId ? { derived_from: source.designTaskId } : {}) });
  const reviewer = source.stage === 'build' && source.reviewEmployeeId ? store.mustEmployee(source.reviewEmployeeId) : null;
  const revisions = delegates.map(({ employeeId }) => {
    const employee = store.mustEmployee(employeeId);
    if (employee.state !== 'ready' || !employee.active_revision_id || !store.readyEmployeeProjects(employeeId).includes(task.project_id) ||
        !parseEmployeeSkills(employee.skills_json).includes('code'))
      throw new RdError(ErrorCodes.assignment_invalid, '组员配置或授权已变化');
    store.database.run('INSERT INTO session_team_selection VALUES(?,?)', task.id, employeeId);
    return { employeeId, revisionId: employee.active_revision_id };
  });
  const members = [...delegates.map(d => d.employeeId), ...(reviewer ? [reviewer.id] : [])];
  for (const id of [task.employee_id, ...members]) {
    const lead = id === task.employee_id;
    store.database.run('INSERT INTO team_members(root_task_id,employee_id,role,state,joined_at) VALUES(?,?,?,?,?)', task.id, id, lead ? 'lead' : 'member', lead ? 'working' : 'invited', new Date().toISOString());
  }
  for (const member of members) store.employeeModels?.freeze(task.id, member);
  store.event({ taskId: task.id, runId: null, type: 'team.auto_created', payload: {
    ...(revisions.length ? { delegateRevisions: revisions } : {}),
    ...(reviewer && reviewer.active_revision_id ? { reviewRevisionId: reviewer.active_revision_id } : {}),
    summary: source.groupTeam ? '群内任务已启动，主 Agent 负责分工和交付' :
      '⚡ 任务启动，已自动建群 · 共享上下文：已确认的需求与验收条件、项目约定、' + store.mustProject(task.project_id).name + ' 代码库',
  } });
}
