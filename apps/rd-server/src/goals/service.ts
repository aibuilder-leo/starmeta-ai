import { randomUUID } from 'node:crypto';
import { ErrorCodes, GoalCenter, RdError, requestHash, type DelegatedGoal, type DiscoveryLink, type GoalBrief, type GoalCommand } from '@starmeta-ai/contracts/rd';
import type { CardActor } from '../chat/task-start';
import { MinuteLimit } from '../limits';
import { assertPersonalTextSafe } from '../personal/discovery';
import { GoalAccess, type GoalContext } from './access';
import { dispatchStep } from './dispatch';
import { registerGoalGuard } from './guard';
import { outcomeSignal } from './feedback';
import { relevantLessons } from './lessons';
import { planGoal, validateSteps, type PlanningRounds } from './planner';
import { currentWork, nextStep, reconcile, reportAfter, retrospective, sameWork } from './progress';
import { activeStates, conflict, deny, GoalStore, iso, record, watching, type RecordGoal } from './store';

type Draft = Extract<GoalCommand,{action:'draft'}>;
const waiting = (reason:string):never => { throw new RdError(ErrorCodes.not_ready,reason); };
const invalid = (reason:string):never => { throw new RdError(ErrorCodes.validation,reason); };
const due = (brief:GoalBrief) => brief.dueAt ? Date.parse(brief.dueAt) : Infinity;
const deadline = (brief:GoalBrief, now:number) => {
  if (due(brief)<=now) invalid('截止时间必须晚于现在。');
};

export class GoalService {
  private readonly store:GoalStore;
  private readonly access:GoalAccess;
  private readonly quota = new MinuteLimit(8);
  private readonly unguard:()=>void;
  private readonly disconnect?:()=>void;
  private readonly pending = new Map<string,Promise<void>>();
  private readonly planning = new Map<string,{digest:string;promise:Promise<DelegatedGoal>}>();
  private closed = false;

  constructor(private readonly context:GoalContext, private readonly rounds:PlanningRounds) {
    this.store = new GoalStore(context.cp.store.database);
    this.access = new GoalAccess(context);
    this.unguard = registerGoalGuard(this.store.db,id=>this.authority(id));
    this.disconnect=context.discovery?.connectOutcomes((actor,project)=>
      this.learned(actor,project).map(outcomeSignal));
  }

  private enabled() { return !this.closed && this.context.cp.store.getSetting('kill_switch')!==true; }
  private authority(id:string) {
    if (!this.enabled()) return;
    const job = this.store.find(id);
    if (!job || !watching(job.goal.state) || !job.goal.confirmedAt ||
      due(job.goal.brief)<=Date.now() || !this.access.current(job)) return;
    // An older report may have been disputed while a new task was being prepared.
    if (!job.goal.brief.galaxy && !sameWork(job.goal.work,currentWork(this.context,job.goal,Date.now()).current)) return;
    return job;
  }
  available(actor:CardActor) {return !!this.access.options(actor).length;}
  private owned(actor:CardActor) {
    return this.store.list(actor).filter(j=>this.access.current(j));
  }
  private learned(actor:CardActor,project:string) {
    if (!this.enabled() || this.rounds.simulated) return [];
    return this.store.learned(actor,project).flatMap(job=>{
      const g=job.goal;
      if (g.simulated || !this.access.current(job)) return [];
      const {problem,current}=currentWork(this.context,g,Date.now());
      return !problem && sameWork(g.work,current) ? [g] : [];
    });
  }
  discoveryLinks(actor:CardActor,reports:string[]) {
    return this.owned(actor).flatMap<DiscoveryLink>(({goal:g})=>{
      const {origin,projectId}=g.brief;
      if (origin?.kind!=='discovery'||!reports.includes(origin.reportId)||g.state==='revoked'||g.state==='stopped') return [];
      return [{kind:'goal',goalId:g.id,state:g.state,reportId:origin.reportId,ideaId:origin.ideaId,projectId}];
    });
  }
  center(actor:CardActor) {
    const projects = this.access.options(actor);
    const goals = this.owned(actor).map(j=>j.goal);
    return GoalCenter.parse({projects,goals,simulated:this.rounds.simulated});
  }
  unread(actor:CardActor) {
    return this.owned(actor).filter(j=>j.goal.unread).length;
  }
  history(actor:CardActor,id:string,version:number) {
    const job=this.store.find(id,actor);
    if (!job || !this.access.current(job) || version>job.goal.version) return deny();
    return this.store.history(id,version);
  }
  private audit(job:RecordGoal, action:string) {
    this.context.cp.store.audit('goal.'+action,job.goal.id+' v'+job.goal.version,{});
  }

  private async draft(actor:CardActor, command:Draft, active:()=>boolean) {
    const {brief,requestId} = command;
    const digest = requestHash(brief);
    const old = this.store.request(actor,requestId);
    if (old) {
      if (old.digest!==digest) return conflict();
      if (!this.access.current(old)) return deny();
      return old.goal;
    }
    const key=requestHash([actor,requestId]);
    const existing=this.planning.get(key);
    if (existing) return existing.digest===digest ? existing.promise : conflict();
    const promise=this.generate(actor,brief,requestId,digest,active);
    this.planning.set(key,{digest,promise});
    try { return await promise; } finally { this.planning.delete(key); }
  }

  private async generate(actor:CardActor, brief:GoalBrief, request:string, digest:string, active:()=>boolean) {
    assertPersonalTextSafe([brief.objective,brief.criterion,brief.metric?.label,brief.metric?.unit].join('\n'));
    deadline(brief,Date.now());
    const grant = this.access.authorize(actor,brief);
    this.access.adoption(actor,brief);
    if (brief.galaxy && !grant.project.galaxy?.enabled) return waiting('请先恢复自动接单。');
    if (grant.grant && brief.dueAt && due(brief)>Date.parse(grant.grant.expiresAt))
      return invalid('目标截止时间不能超过项目接单授权期限。');
    this.quota.take(requestHash(actor));
    const stillAllowed = () => {
      try {
        const fresh = this.access.authorize(actor,brief);
        return active() && this.enabled() && fresh.stamp===grant.stamp && fresh.binding===grant.binding;
      } catch {return false;}
    };
    const prior = relevantLessons(brief,this.learned(actor,brief.projectId));
    const lessons = prior.map(g=>g.review!.lesson);
    const plan = await planGoal(brief,grant.employee.analyze,lessons,this.rounds,stillAllowed);
    if (!stillAllowed()) return deny();
    if (prior.length) {
      const fresh=this.learned(actor,brief.projectId);
      if (prior.some(g=>!fresh.some(p=>p.id===g.id && p.review?.learnedAt===g.review?.learnedAt &&
        p.review?.lesson===g.review?.lesson))) return conflict('参考经验已变化，请重新生成计划。');
      const first=prior[0]!;
      if (!brief.galaxy) plan.recheck={source:first.id,learnedAt:first.review!.learnedAt!,
        previous:first.brief.criterion,delivery:first.work.at(-1)?.delivery};
    }
    this.access.adoption(actor,brief);
    const now = Date.now();
    deadline(brief,now);
    const g:DelegatedGoal = {id:randomUUID(),version:1,revision:1,brief,plan,grant:grant.grant,
      employee:grant.employee.name,employeeRevision:grant.employeeRevision,project:grant.project.name,
      state:'draft',simulated:this.rounds.simulated,createdAt:iso(now),confirmedAt:null,
      checkedAt:null,nextAt:null,unread:false,message:'核对计划和授权后再确认委托。',work:[],events:[],
      measurement:null,review:null};
    g.work=currentWork(this.context,g,now).current;
    record(g,'plan',brief.origin?'已从采纳的建议生成计划，尚未开工。':'已生成计划，尚未开工。',now,false);
    const job = {actor,goal:g,stamp:grant.stamp,binding:grant.binding,digest,reportAt:null,failures:0};
    this.store.create(job,request);
    this.audit(job,'draft');
    return g;
  }

  async command(actor:CardActor, command:GoalCommand, active:()=>boolean=()=>true):Promise<DelegatedGoal> {
    if (!active() || this.closed) return deny();
    if (!this.enabled() && !['stop','pause','read','forget'].includes(command.action)) return waiting('平台已紧急停用。');
    if (command.action==='draft') return this.draft(actor,command,active);
    const job = this.store.find(command.id,actor);
    if (!job || !this.access.current(job)) return deny();
    const {goal:g} = job;
    if (g.version!==command.expectedVersion) return conflict();
    const now = Date.now();
    const requireState = (...states:string[]) => {
      if (!states.includes(g.state)) conflict('当前阶段不支持此操作。');
    };
    if (['measure','accept','learn'].includes(command.action)) {
      requireState(...activeStates);
      if (reconcile(this.context,job,now)) {
        this.store.save(job);
        return conflict('交付依据已变化，请核对最新结果。');
      }
    }
    switch (command.action) {
      case 'revise': {
        requireState('draft');
        if (g.brief.galaxy) return deny();
        const grant = this.access.authorize(actor,g.brief);
        if (command.recheck!==undefined) {
          if (!g.plan.recheck) return conflict('本计划没有可复用的经验。');
          if (command.recheck) assertPersonalTextSafe(command.recheck);
          g.plan.recheck.check=command.recheck??undefined;
        }
        g.plan=validateSteps(g.brief,{...g.plan,steps:command.steps},grant.employee.analyze);
        g.work=currentWork(this.context,g,now).current;
        g.revision++;
        record(g,'plan','已修改待确认的里程碑。',now,false);
        break;
      }
      case 'extend': {
        requireState(...activeStates,'paused','expired','draft');
        if (Date.parse(command.dueAt)<=Math.max(now,g.brief.dueAt ? due(g.brief) : 0) ||
          (g.grant && Date.parse(command.dueAt)>Date.parse(g.grant.expiresAt))) return invalid('请延长到授权期限以内的未来时间。');
        g.brief.dueAt=command.dueAt;
        g.revision++;
        record(g,'decision','截止时间已延长。',now,false);
        if (g.state==='expired') {g.state='paused';g.message='已延期，确认恢复后继续。';}
        if (watching(g.state)) g.nextAt=iso(now);
        break;
      }
      case 'confirm':
      case 'resume': {
        requireState(command.action==='confirm'?'draft':'paused');
        if (command.action==='confirm') {
          this.access.adoption(actor,g.brief);
          const check=g.plan.recheck;
          if (check?.check && !this.learned(actor,g.brief.projectId).some(p=>p.id===check.source &&
              p.review?.learnedAt===check.learnedAt && p.review.lesson===g.plan.lessons[0]))
            return conflict('来源经验已失效。请移除自检项或重新规划。');
          const origin=g.brief.origin;
          if (origin && this.owned(actor).some(({goal:other})=>other.id!==g.id &&
            !['draft','stopped','revoked'].includes(other.state) && other.brief.projectId===g.brief.projectId &&
            other.brief.origin?.ideaId===origin.ideaId && other.brief.origin.reportId===origin.reportId))
            return conflict('本项目已有这条建议的委托，请到目标中心查看。');
        }
        deadline(g.brief,now);
        if (g.simulated!==this.rounds.simulated) return conflict('运行环境已切换，请重新委托。');
        const grant = this.access.authorize(actor,g.brief);
        if (g.brief.galaxy && !grant.project.galaxy?.enabled) return waiting('请先恢复项目自动接单。');
        validateSteps(g.brief,g.plan,grant.employee.analyze);
        g.confirmedAt ??= iso(now);
        g.state='active';
        job.failures=0;
        job.reportAt=reportAfter(g,now);
        record(g,'decision',command.action==='confirm'?'已确认委托，按计划执行。':'已恢复目标。',now,false);
        reconcile(this.context,job,now);
        g.nextAt=iso(now);
        break;
      }
      case 'pause':
        requireState('active','blocked','ready','risk');
        g.state='paused'; g.nextAt=null;
        g.message='目标已暂停。已派任务及独立的项目接单规则不受影响。';
        record(g,'decision',g.message,now,false);
        break;
      case 'stop':
        if (g.state==='stopped') return conflict();
        g.state='stopped';g.nextAt=null;
        if (g.review) g.review.learnedAt=null;
        g.message='已结束目标跟进，原工作项及项目授权保留。';
        record(g,'decision',g.message,now,false);
        break;
      case 'check':
        requireState(...activeStates);
        job.failures=0;
        reconcile(this.context,job,now);
        if (g.nextAt) g.nextAt=iso(now);
        break;
      case 'measure':
        requireState('blocked','ready','achieved');
        if (!g.brief.metric || !g.work.length || g.work.some(w=>w.state!=='verified'))
          return waiting('请先核实所有交付，再登记本版业务指标。');
        assertPersonalTextSafe(command.source);
        g.measurement={value:command.value,source:command.source,at:iso(now)};
        record(g,'decision','负责人登记业务指标，数值为 '+command.value+g.brief.metric.unit+'。',now,false);
        if (g.state==='achieved') {g.review=null;g.state='active';}
        reconcile(this.context,job,now);
        break;
      case 'accept':
        requireState('ready');
        g.state='achieved';
        g.review=retrospective(g,now);
        g.message='已验收，继续留意交付变化及重开。';
        record(g,'review',g.review.summary,now,false);
        break;
      case 'learn':
      case 'forget':
        if (command.action==='forget') requireState('achieved','rechecking');
        else requireState('achieved');
        if (!g.review || !!g.review.learnedAt===(command.action==='learn')) return conflict();
        if (command.action==='learn' && command.lesson) {
          assertPersonalTextSafe(command.lesson);
          g.review.lesson=command.lesson;
        }
        g.review.learnedAt=command.action==='learn'?iso(now):null;
        record(g,'learning',g.review.learnedAt?'已确认经验。后续同类目标可参考，个人探索可引用核验统计。':'已停止复用这条经验。',now,false);
        break;
      case 'read': g.unread=false; break;
    }
    this.store.save(job);
    this.audit(job,command.action);
    return g;
  }

  tick(now:number) {
    if (this.closed || !this.enabled()) return;
    for (const {id} of this.store.due(now)) {
      if (this.pending.size>=4) break;
      if (this.pending.has(id)) continue;
      const run = this.advance(id,now).catch(()=>{
        const job = this.store.find(id);
        if (!job || !watching(job.goal.state)) return;
        job.failures++;
        const g = job.goal;
        g.state=job.failures>=3?'paused':'blocked';
        g.review=null;
        g.message=job.failures>=3 ? '连续三次推进失败，已暂停。请核对员工、仓库和执行环境后恢复。' :
          '本轮推进失败，保留已派任务，稍后重试。请检查授权及执行环境。';
        g.nextAt=g.state==='paused'?null:iso(now+60000);
        record(g,'risk',g.message,now);
        this.store.save(job);
        this.audit(job,'interrupted');
      }).finally(()=>this.pending.delete(id));
      this.pending.set(id,run);
    }
  }

  private async advance(id:string,now:number) {
    const job=this.store.find(id);
    if (!job || !watching(job.goal.state)) return;
    const g = job.goal;
    if (!this.access.current(job) || this.rounds.simulated!==g.simulated) {
      g.state='revoked';g.nextAt=null;g.review=null;
      g.message='原授权或执行环境已变化，停止自动推进。';
      record(g,'risk',g.message,now);
      this.store.save(job);
      return;
    }
    const changed = reconcile(this.context,job,now);
    this.store.save(job,changed);
    if (g.brief.galaxy && g.nextAt && now<due(g.brief)) this.context.intake.get(g.brief.projectId)?.tick(now);
    const position = nextStep(g);
    if (position<0) return;
    const check = () => {
      const latest = this.authority(id);
      if (!latest || latest.goal.version!==g.version || nextStep(latest.goal)!==position) return deny();
    };
    await dispatchStep(this.context,job,position,check);
    const current = this.store.find(id);
    if (!current || !watching(current.goal.state) || !this.access.current(current)) return;
    current.failures=0;
    this.store.save(current,reconcile(this.context,current,Math.max(now,Date.now())));
    this.audit(current,'dispatch');
  }

  async idle() {await Promise.allSettled([...this.pending.values()]);}
  async close() {
    this.closed=true;
    this.unguard();
    this.disconnect?.();
    await Promise.allSettled([...this.planning.values()].map(p=>p.promise));
    await this.idle();
  }
}
