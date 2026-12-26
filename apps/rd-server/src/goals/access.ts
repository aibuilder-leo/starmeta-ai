import { randomUUID } from 'node:crypto';
import { requestHash, type CallerContext, type GoalBrief, type GoalOptions } from '@starmeta-ai/contracts/rd';
import type { CardActor } from '../chat/task-start';
import type { ControlPlane } from '../control-plane';
import { parseEmployeeSkills } from '../control-plane/shared';
import type { GlobalDiscovery } from '../discovery/agent';
import type { ProjectExplorations } from '../exploration/agent';
import { activeRule, autoSwitch, grantHash } from '../intake/claims';
import type { ProjectIntake } from '../intake/service';
import { employeeProjectPermission } from '../p1/employee-project-permissions';
import type { P1HttpOptions } from '../p1/http';
import { deny, type RecordGoal } from './store';

export type GoalContext = {
  cp:ControlPlane; p1?:Pick<P1HttpOptions,'access'|'start'>; intake:ReadonlyMap<string,ProjectIntake>;
  discovery?:Pick<GlobalDiscovery,'currentReport'|'connectOutcomes'>; explorations?:Pick<ProjectExplorations,'view'>;
};
export const principal = (actor:CardActor): CallerContext | undefined =>
  actor.kind === 'user' ? {...actor,traceId:randomUUID()} : undefined;

export class GoalAccess {
  constructor(readonly context:GoalContext) {}
  private owner(actor:CardActor, projectId:string) {
    const {p1} = this.context;
    const caller = principal(actor);
    return !p1 ? actor.kind === 'local' : !!caller && !!p1.start &&
      p1.access.allows(caller,'manage_project',{kind:'project',projectId}) &&
      p1.access.allows(caller,'dispatch',{kind:'project',projectId});
  }

  project(actor:CardActor, projectId:string): GoalOptions | undefined {
    const {cp:{store},p1,intake} = this.context;
    const project = store.getProject(projectId);
    if (!project || !this.owner(actor,projectId)) return;
    const caller = principal(actor);
    // All goal steps use workKind, including local read-only sessions, and need an approved checkout.
    if (JSON.parse(project.settings_json).cloudAllowed!==true) return;
    const employees = store.listEmployees([projectId]).flatMap(e => {
      if (e.state !== 'ready' || !e.active_revision_id || !store.readyEmployeeProjects(e.id).includes(projectId) ||
        (caller && !p1!.access.allows(caller,'dispatch',{kind:'employee',projectId,resourceId:e.id}))) return [];
      const permission = caller ? employeeProjectPermission(store.database,e.id,projectId) :
        {read:true,write:true,test:true};
      const skills = parseEmployeeSkills(e.skills_json);
      const analyze = permission.read && (skills.includes('observe') || e.template_id === 'architect');
      const code = permission.read && permission.write && permission.test && skills.includes('code');
      return code || analyze ? [{ id:e.id,name:e.name,analyze,code }] : [];
    });
    const result:GoalOptions = {projectId,name:project.name,employees};
    const agent = intake.get(projectId);
    if (agent?.available({actor,caller,active:()=>true})) {
      const binding = agent.binding();
      try {
        const rule = activeRule(store.database,binding);
        const {requirement,assignee} = agent.profile.galaxy;
        if (rule.mode === 'auto' && rule.repairPaths) result.galaxy = {
          requirement,assignee,grantVersion:binding.version,employeeId:rule.employeeId,expiresAt:rule.expiresAt,
          goalOnly:!!rule.goalOnly,enabled:autoSwitch(store.database,binding.id).enabled,
        };
      } catch { /* A missing or expired grant never appears as an option. */ }
    }
    return result;
  }

  options(actor:CardActor) {
    const caller = principal(actor);
    if (!!caller !== !!this.context.p1) return [];
    const scope = caller ? this.context.p1!.access.visibleProjectIds(caller) : undefined;
    return this.context.cp.store.listProjects(scope).flatMap(p => this.project(actor,p.id) ?? []);
  }

  // Check the owner's actual adoption twice. Cross-project reports never enter the task context.
  adoption(actor:CardActor, brief:GoalBrief) {
    const {origin,projectId} = brief;
    if (!origin) return;
    if (origin.kind === 'discovery') {
      const report = this.context.discovery?.currentReport(actor);
      const idea = report?.ideas.find(i=>i.id === origin.ideaId);
      if (report?.id !== origin.reportId || idea?.decision?.verdict !== 'adopt' ||
        !report.signals.some(s => s.projectId === projectId && idea.evidence.includes(s.id)))
        deny('请在当前探索报告采纳建议，并选择它所引用的项目。');
    } else {
      const viewer = {projectId,active:()=>true,issuer:actor.kind === 'local' ? '' : actor.issuer,
        user:actor.kind === 'local' ? 'local' : actor.subjectId};
      const report = this.context.explorations?.view(viewer).reports[0];
      if (report?.id !== origin.reportId || !report.ideas.some(i=>i.id === origin.ideaId && i.decision?.choice === 'adopt'))
        deny('项目专项建议尚未采纳或已失效。');
    }
  }

  authorize(actor:CardActor, brief:GoalBrief) {
    const {cp:{store},intake} = this.context;
    const {projectId,employeeId,galaxy} = brief;
    const project = this.project(actor,projectId) ?? deny();
    const employee = project.employees.find(e=>e.id===employeeId);
    if (!employee || !(brief.mode==='analysis' ? employee.analyze : employee.code)) return deny();
    const stamp = grantHash(store.database,projectId,actor,employeeId);
    const employeeRevision = store.mustEmployee(employeeId).active_revision_id!;
    const basic = {project,employee,employeeRevision,stamp:requestHash([stamp,store.getSetting('environment_local')??null])};
    if (!galaxy) return {...basic,binding:null,grant:undefined};
    const info = project.galaxy;
    const agent = intake.get(projectId);
    if (!info || !agent || info.employeeId!==employeeId || info.grantVersion!==galaxy.grantVersion ||
      info.requirement!==galaxy.requirement) return deny('缺陷目标需要有效的自动修复授权，员工和需求必须一致。');
    const rule = activeRule(store.database,agent.binding());
    return {...basic,binding:agent.id,grant:{assignee:info.assignee,expiresAt:info.expiresAt,
      goalOnly:info.goalOnly,repairPaths:rule.repairPaths!,submitReview:!!rule.repairTarget}};
  }

  current(job:RecordGoal) {
    try {
      const current = this.authorize(job.actor,job.goal.brief);
      return current.stamp === job.stamp && current.binding === job.binding &&
        current.employeeRevision === job.goal.employeeRevision;
    } catch { return false; }
  }
}
