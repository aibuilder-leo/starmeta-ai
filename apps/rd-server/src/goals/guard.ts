import { requestHash, type DelegatedGoal, type GoalBrief } from '@starmeta-ai/contracts/rd';
import type { CardSource } from '../chat/task-start';
import type { Db } from '../db';
import type { Detail } from '../intake/galaxy';
import type { TaskRow } from '../store';
import { deny, watching, type RecordGoal } from './store';

// A disabled feature or an old on-disk mandate cannot authorize new actions.
type Guard = (id: string) => RecordGoal | undefined;
const guards = new WeakMap<Db,Guard>();
export function registerGoalGuard(db: Db, guard: Guard) {
  guards.set(db,guard);
  return () => { if (guards.get(db) === guard) guards.delete(db); };
}
export function inGoalScope(brief: GoalBrief, detail: Detail) {
  const scope = brief.galaxy;
  return scope && scope.requirement === detail.requirement && detail.assigned &&
    scope.priorities.some(p => p === detail.priority);
}
// Use one snapshot only for the synchronous inbox pass. Dispatch and insertion always check again.
export function goalCoverage(db: Db, binding: string, version: number) {
  const guard = guards.get(db);
  if (!guard) return ()=>false;
  const rows = db.all<{id:string}>('SELECT id FROM goal_mandates WHERE binding=? AND due IS NOT NULL',binding);
  const active=rows.flatMap(({id}) => {
    const g = guard(id)?.goal;
    return g && watching(g.state) && g.brief.galaxy?.grantVersion === version ? [g.brief] : [];
  });
  return (detail:Detail)=>active.some(brief=>inGoalScope(brief,detail));
}
export function coversIssue(db: Db, binding: string, version: number, detail: Detail) {
  return goalCoverage(db,binding,version)(detail);
}
export const goalCard = (g: DelegatedGoal, position: number) => 'milestone-' + g.id + '-' + position;

export function stepChecks(g:DelegatedGoal, position:number) {
  const step=g.plan.steps[position]!;
  if (position!==g.plan.steps.length-1) return [step.check];
  const extra=g.plan.recheck?.check;
  return [...new Set([step.check,g.brief.criterion,...(extra?[extra]:[])])];
}

// Run at the last synchronous boundary, including after repository and model preparation.
export function bindGoalStep(db: Db, task: TaskRow, source: CardSource) {
  if (!source.cardId.startsWith('milestone-')) return;
  const match = /^milestone-([a-f0-9-]{36})-([0-3])$/.exec(source.cardId);
  const job = match && guards.get(db)?.(match[1]!);
  if (!job || !match) return deny();
  const g = job.goal;
  const position = Number(match[2]);
  const step = g.plan.steps[position];
  if (!step || !['active','risk'].includes(g.state) || g.brief.projectId !== task.project_id ||
    g.brief.employeeId !== task.employee_id || g.employeeRevision !== task.revision_id ||
    requestHash(source.startedBy) !== requestHash(job.actor) || source.groupTeam || source.intakeRef ||
    source.title!==step.title || source.baseline || source.designTaskId || source.repositoryQuestion ||
    requestHash(source.acceptance)!==requestHash(stepChecks(g,position)) ||
    source.meetingAction || source.reviewEmployeeId || task.work_kind !== step.kind ||
    (step.kind === 'code' ? source.stage !== 'build' || !source.diffOnly : source.stage !== 'analysis') ||
    g.work.slice(0,position).some(w => w.state !== 'verified' && !(g.simulated && w.state === 'simulated' && w.accepted)) ||
    g.work[position]?.state !== 'planned' || g.work[position]?.taskId) return deny();
  if (!db.run('INSERT OR IGNORE INTO goal_tasks VALUES(?,?,?,?)',g.id,position,task.id,source.cardId).changes) deny();
}
